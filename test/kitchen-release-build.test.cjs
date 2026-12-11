const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, join } = require('node:path');
const { test } = require('node:test');
const { load } = require('js-yaml');

test('SVM release verifier archives the pinned workspace from its nested working directory', t => {
  const root = join(__dirname, '..');
  const workflow = load(readFileSync(join(root, '.github/workflows/release-kitchen-svm.yml'), 'utf8'));
  const build = workflow.jobs.preflight.steps.find(step => step.run?.includes('solana-verify build '));
  const archive = build.run.slice(build.run.indexOf('git -C "$GITHUB_WORKSPACE" archive '), build.run.indexOf('solana-verify build '));
  const output = mkdtempSync(join(tmpdir(), 'kitchen-svm-export-'));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  const commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const exportWorkspace = (output, script = archive, env = {}) => spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
    cwd: join(root, build['working-directory']),
    env: { ...process.env, GITHUB_WORKSPACE: root, COMMIT: commit, EXPORT: output, ...env },
    encoding: 'utf8',
  });
  const complete = exportWorkspace(output);
  assert.equal(complete.status, 0, complete.stderr);

  for (const path of ['Cargo.toml', 'Cargo.lock', 'Anchor.toml', 'programs/kitchen/Cargo.toml', 'programs/kitchen/src/lib.rs']) {
    const pinned = execFileSync('git', ['-C', root, 'show', `${commit}:svm/${path}`]);
    assert.deepEqual(readFileSync(join(output, path)), pinned, path);
  }

  const emptyOutput = mkdtempSync(join(output, 'empty-'));
  const emptyTar = join(output, 'empty.tar');
  execFileSync('tar', ['-cf', emptyTar, '-T', '/dev/null']);
  const empty = exportWorkspace(emptyOutput, `git() { cat "$EMPTY_TAR"; }\n${archive}`, { EMPTY_TAR: emptyTar });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /Missing or empty SVM export file: Cargo\.toml/);
});

const script = require.resolve('../.github/scripts/kitchen-release-preflight.mjs');

test('planning uses the approved reachable package baseline and never changes refs', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'kitchen-plan-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  // Actions sets these for the test run itself; planning applies main's rules only when GITHUB_REF is unset.
  for (const key of ['GITHUB_REF', 'GITHUB_SHA']) delete env[key];
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  const tree = git('write-tree');
  const root = git('commit-tree', tree, '-m', 'chore: import');
  const unrelated = git('commit-tree', tree, '-m', 'chore: unrelated root');
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd, env, input: 'fixture\n', encoding: 'utf8',
  }).trim();
  git('update-ref', 'HEAD', root);
  const source = 'evm/src/Fixture.sol';
  git('update-index', '--add', '--cacheinfo', `100644,${blob},${source}`);
  const fix = git('commit-tree', git('write-tree'), '-p', root, '-m', 'fix: Kitchen change');
  git('update-index', '--add', '--cacheinfo', `100644,${blob},docs/fixture.md`);
  const next = git('commit-tree', git('write-tree'), '-p', fix, '-m', 'feat: unrelated docs');
  git('update-ref', 'HEAD', next);

  const tag = (name, commit) => git('update-ref', `refs/tags/${name}`, commit);
  const plan = (pkg, baseline, mode = 'plan', variables = {}) => {
    const before = git('show-ref');
    const result = spawnSync(process.execPath, [script, mode, baseline], {
      cwd, env: { ...env, RELEASE_PACKAGE: pkg, ...variables }, encoding: 'utf8',
    });
    assert.equal(git('show-ref'), before);
    return result;
  };
  const reject = (pkg, baseline, error) => {
    const result = plan(pkg, baseline);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, error);
  };
  tag('kitchen-evm-v1.4.0', root);
  tag('kitchen-svm-v1.0.0', root);
  reject('kitchen-evm', '1.4.0', /below.*1\.5\.0/);
  reject('kitchen-svm', '1.0.0', /below.*1\.1\.0/);
  reject('kitchen-evm', '1.5.0', /not reachable/);
  tag('kitchen-evm-v1.5.0', unrelated);
  reject('kitchen-evm', '1.5.0', /not reachable/);
  tag('kitchen-evm-v1.5.0', root);
  tag('kitchen-svm-v1.1.0', root);
  const output = plan('kitchen-evm', '1.5.0');
  assert.equal(output.status, 0, output.stderr);
  assert.deepEqual(JSON.parse(output.stdout), { baseline: '1.5.0', version: '1.5.1', commit: next });
  const notes = plan('kitchen-evm', '1.5.0', 'notes');
  assert.equal(notes.status, 0, notes.stderr);
  assert.match(notes.stdout, /Kitchen change/);
  assert.doesNotMatch(notes.stdout, /unrelated docs/);
  const noRelease = plan('kitchen-svm', '1.1.0');
  assert.equal(noRelease.status, 0, noRelease.stderr);
  assert.equal(JSON.parse(noRelease.stdout).version, null);
  const vars = { GITHUB_REF: 'refs/heads/releases/kitchen-evm/1.5.x', DEFAULT_BRANCH: 'main',
    GITHUB_REPOSITORY: 'eco-incorp/kitchen', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: next };
  assert.equal(JSON.parse(plan('kitchen-evm', '1.5.0', 'plan', vars).stdout).version, '1.5.1');
  assert.match(plan('kitchen-evm', '1.5.0', 'plan', {
    ...vars, GITHUB_REF: 'refs/heads/releases/kitchen-evm/1.6.x',
  }).stderr, /not on the releases\/kitchen-evm\/1\.6\.x maintenance line/);
  for (const ref of ['refs/heads/topic', 'refs/heads/releases/kitchen-svm/1.5.x', 'refs/heads/releases/kitchen-evm/1.5',
    'refs/heads/releases/kitchen-evm/01.5.x', 'refs/tags/kitchen-evm-v1.5.0']) {
    assert.match(plan('kitchen-evm', '1.5.0', 'plan', { ...vars, GITHUB_REF: ref }).stderr, /only from main or releases/);
  }
  assert.match(plan('kitchen-evm', '1.5.0', 'plan', {
    ...vars, GITHUB_SHA: root,
  }).stderr, /dispatch commit/);
  tag('kitchen-evm-v1.5.2', unrelated);
  assert.match(plan('kitchen-evm', '1.5.0', 'plan', vars).stderr, /latest tag on the maintenance line/);
  // A patch from main that would land below a published maintenance patch fails; main must cut a minor.
  reject('kitchen-evm', '1.5.0', /1\.5\.1 is not above kitchen-evm-v1\.5\.2/);
  git('update-ref', '-d', 'refs/tags/kitchen-evm-v1.5.2');
  // Prerelease tags bound the line but never choose the baseline: 1.5.1 ships after 1.5.1-rc.1, never below 1.5.4-rc.1.
  tag('kitchen-evm-v1.5.1-rc.1', unrelated);
  assert.equal(JSON.parse(plan('kitchen-evm', '1.5.0', 'plan', vars).stdout).version, '1.5.1');
  assert.equal(JSON.parse(plan('kitchen-evm', '1.5.0').stdout).version, '1.5.1');
  git('update-ref', '-d', 'refs/tags/kitchen-evm-v1.5.1-rc.1');
  tag('kitchen-evm-v1.5.4-rc.1', unrelated);
  assert.match(plan('kitchen-evm', '1.5.0', 'plan', vars).stderr, /1\.5\.1 is not above kitchen-evm-v1\.5\.4-rc\.1/);
  reject('kitchen-evm', '1.5.0', /1\.5\.1 is not above kitchen-evm-v1\.5\.4-rc\.1/);
  git('update-ref', '-d', 'refs/tags/kitchen-evm-v1.5.4-rc.1');
  git('update-index', '--add', '--cacheinfo', `100644,${blob},evm/src/Feature.sol`);
  const feature = git('commit-tree', git('write-tree'), '-p', next, '-m', 'feat: Kitchen feature');
  git('update-ref', 'HEAD', feature);
  assert.match(plan('kitchen-evm', '1.5.0', 'plan', { ...vars, GITHUB_SHA: feature }).stderr,
    /takes only patch releases.*need a minor release/);
  assert.equal(JSON.parse(plan('kitchen-evm', '1.5.0', 'plan', { ...vars, GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: feature }).stdout).version, '1.6.0');
  git('update-ref', 'HEAD', next);
  tag('kitchen-evm-v1.5.1', unrelated);
  reject('kitchen-evm', '1.5.0', /already exists/);
  tag('kitchen-evm-v1.6.0', next);
  reject('kitchen-evm', '1.5.0', /latest reachable/);
});

test('SVM assembly rejects a mismatched IDL or empty SBF and binds both local files', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-assembly-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { validateRelease } = await import('../.github/scripts/release-artifacts.mjs');
  const programId = 'SauceYLdWyabKFwtevSAgsSDoMjCoTKtx1HTb63eJot';
  const idl = join(dir, 'kitchen-idl.json');
  const sbf = join(dir, 'kitchen.so');
  const pkg = 'kitchen-svm', ver = '1.1.1', commit = 'a'.repeat(40);
  const env = {
    ...process.env, RELEASE_PACKAGE: pkg, VERSION: ver, COMMIT: commit,
    SOLANA_VERSION: 'v3.1.14', BUILDER: 'fixture', SOLANA_VERIFY_VERSION: '0.5.2',
    VERIFY_IMAGE: `example/image@sha256:${'b'.repeat(64)}`,
  };
  const run = (hash = 'c'.repeat(64)) => spawnSync(process.execPath, [script, 'assemble', dir, programId], {
    env: { ...env, EXECUTABLE_HASH: hash }, encoding: 'utf8',
  });
  writeFileSync(idl, JSON.stringify({ address: '11111111111111111111111111111111', instructions: [{}] }));
  assert.match(run().stderr, /Kitchen IDL identity mismatch/);
  writeFileSync(idl, JSON.stringify({ address: programId, instructions: [{}] }));
  writeFileSync(sbf, '');
  assert.match(run().stderr, /Empty artifact: kitchen\.so/);
  writeFileSync(sbf, 'synthetic SBF');
  assert.match(run('').stderr, /Missing or invalid verifiable SBF provenance/);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const validate = () => validateRelease(dir, pkg, ver, ['kitchen.so', 'kitchen-idl.json']);
  assert.equal(validate().addresses.programs.kitchen.programId, programId);
  assert.equal(validate().manifest.commit, commit);
  assert.equal(validate().manifest.sourceTag, `${pkg}-v${ver}`);
  assert.equal(validate().manifest.addressesSha256, createHash('sha256').update(readFileSync(join(dir, 'addresses.json'))).digest('hex'));
  assert.equal(validate().manifest.toolchain.verifiableBuild.mountPath, 'svm');
  assert.ok(!Object.hasOwn(validate().manifest.toolchain.verifiableBuild, 'libraryName'), 'a workspace build names no library');
  assert.equal(validate().manifest.toolchain.verifiableBuild.executableHash, 'c'.repeat(64));
  writeFileSync(sbf, 'tampered SBF');
  assert.throws(validate, /digest mismatch: kitchen\.so/);
});

test('EVM assembly derives content addresses and binds the committed Pot profile', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-assembly-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { validateRelease } = await import('../.github/scripts/release-artifacts.mjs');
  const pkg = 'kitchen-evm', ver = '1.5.1', commit = 'a'.repeat(40);
  const bundle = {
    package: pkg, version: ver, commit,
    contracts: {
      Router: { bytecode: '0x6001', abi: [] },
      Kitchen: { bytecode: '0x6002', abi: [] },
      Pot: { abi: [{ type: 'constructor', inputs: [] }] },
    },
  };
  const writeBundle = () => writeFileSync(join(dir, 'abis.json'), JSON.stringify(bundle));
  const profile = 'pot-profile.json';
  writeFileSync(join(dir, profile), readFileSync(join(__dirname, '../evm/release-artifacts', profile)));
  const run = () => spawnSync(process.execPath, [script, 'assemble', dir], {
    env: { ...process.env, RELEASE_PACKAGE: pkg, VERSION: ver, COMMIT: commit }, encoding: 'utf8',
  });
  writeBundle();
  const wrongConstructor = run();
  assert.equal(wrongConstructor.status, 1);
  assert.match(wrongConstructor.stderr, /Unexpected CREATE3 Pot constructor/);
  bundle.contracts.Pot.abi[0].inputs = ['address', 'address', 'bytes32', 'bool', 'address'].map(type => ({ type }));
  writeBundle();
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const validate = () => validateRelease(dir, pkg, ver, ['abis.json', profile]);
  const { manifest, addresses } = validate();
  assert.equal(manifest.sourceTag, `${pkg}-v${ver}`);
  assert.equal(manifest.addressesSha256, createHash('sha256').update(readFileSync(join(dir, 'addresses.json'))).digest('hex'));
  assert.equal(manifest.routerAddressing, 'content');
  assert.equal(addresses.pot.fixedRouter, addresses.contracts.router.address);
  assert.equal(addresses.pot.potProfileHash, manifest.potProfile.profileHash);
  bundle.contracts.Router.bytecode = '0x6003';
  writeBundle();
  assert.throws(validate, /digest mismatch: abis\.json/);
});

const releaseFixture = async (t, setup = {}) => {
  const { publishKitchen } = await import('../.github/scripts/kitchen-release-publish.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-publish-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const commit = 'a'.repeat(40), baselineRef = 'b'.repeat(40), moved = 'd'.repeat(40);
  const evm = setup.evm === true;
  const pkg = evm ? 'kitchen-evm' : 'kitchen-svm', [base, version, top] = evm ? ['1.5.0', '1.5.1', '1.6.0'] : ['1.1.0', '1.1.1', '1.2.0'];
  const tag = `${pkg}-v${version}`, name = `@eco-incorp/${pkg}`;
  const baseline = `refs/tags/${pkg}-v${base}`, tagRef = `refs/tags/${tag}`;
  const higher = `refs/tags/${pkg}-v${top}`, higherRef = 'e'.repeat(40);
  const registry = 'https://npm.pkg.github.com';
  const identity = { package: pkg, version, commit };
  const files = [...(evm ? ['abis.json', 'pot-profile.json'] : ['kitchen.so', 'kitchen-idl.json']), 'addresses.json', 'manifest.json'];
  const digest = (algorithm, bytes, encoding = 'hex') => createHash(algorithm).update(bytes).digest(encoding);
  if (evm) {
    // The real assembler writes a valid CREATE3 release: content addresses, the committed Pot profile and its manifest.
    const constructor = ['address', 'address', 'bytes32', 'bool', 'address'].map(type => ({ type }));
    writeFileSync(join(dir, 'abis.json'), JSON.stringify({ ...identity, contracts: { Router: { bytecode: '0x6001', abi: [] },
      Kitchen: { bytecode: '0x6002', abi: [] }, Pot: { abi: [{ type: 'constructor', inputs: constructor }] } } }));
    copyFileSync(join(__dirname, '../evm/release-artifacts/pot-profile.json'), join(dir, 'pot-profile.json'));
    const assembled = spawnSync(process.execPath, [script, 'assemble', dir], {
      env: { ...process.env, RELEASE_PACKAGE: pkg, VERSION: version, COMMIT: commit }, encoding: 'utf8',
    });
    assert.equal(assembled.status, 0, assembled.stderr);
  } else {
    const artifacts = files.slice(0, 2).map(name => {
      writeFileSync(join(dir, name), name);
      return { name, sha256: digest('sha256', name) };
    });
    const addresses = JSON.stringify(identity);
    writeFileSync(join(dir, 'addresses.json'), addresses);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
      ...identity, sourceTag: tag, addressesSha256: digest('sha256', addresses), artifacts, ...setup.manifest,
    }) + '\n');
  }
  writeFileSync(join(dir, 'kitchen-keypair.json'), 'unapproved fixture; must never ship');
  const notes = join(dir, 'notes.md');
  writeFileSync(notes, 'Synthetic notes');
  const license = Buffer.from('approved committed license\n');
  writeFileSync(join(dir, 'LICENSE.md'), 'not the approved license');
  const metadata = {
    name, version, files: [...files, 'LICENSE.md'], description: `Kitchen ${evm ? 'EVM' : 'SVM'} release artifacts`,
    license: 'SEE LICENSE IN LICENSE.md',
    repository: { type: 'git', url: 'git+https://github.com/eco-incorp/kitchen.git' },
    publishConfig: { registry },
  };
  const packageDir = join(dir, 'package');
  mkdirSync(packageDir);
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ ...metadata, ...setup.archiveMetadata }));
  for (const file of files) copyFileSync(join(dir, file), join(packageDir, file));
  const stagedLicense = join(packageDir, 'LICENSE.md');
  if (setup.linkedLicense) symlinkSync('../LICENSE.md', stagedLicense);
  else writeFileSync(stagedLicense, setup.badLicense ? 'wrong license' : license);
  if (setup.badArtifact) writeFileSync(join(packageDir, 'kitchen.so'), 'changed');
  if (setup.badManifest) writeFileSync(join(packageDir, 'manifest.json'), '{}');
  if (setup.extraFile) writeFileSync(join(packageDir, 'unexpected.txt'), 'unexpected');
  const filename = `eco-incorp-${pkg}-${version}.tgz`;
  const archive = join(dir, filename);
  const archiveFiles = ['package.json', ...files, ...(setup.missingLicense ? [] : ['LICENSE.md']),
    ...(setup.extraFile ? ['unexpected.txt'] : [])];
  execFileSync('tar', ['-czf', archive, '-C', dir, ...archiveFiles.map(file => `package/${file}`)]);
  const archiveBytes = readFileSync(archive);
  const dist = {
    tarball: `${registry}/download/${name}/${version}/fixture`,
    integrity: `sha512-${digest('sha512', setup.badIntegrity ? 'wrong archive' : archiveBytes, 'base64')}`,
    shasum: digest('sha1', setup.badShasum ? 'wrong archive' : archiveBytes),
    ...setup.dist,
  };
  const env = {
    PATH: process.env.PATH, RUNNER_TEMP: dir, RELEASE_PACKAGE: pkg, GITHUB_REPOSITORY: 'eco-incorp/kitchen',
    GITHUB_REF: 'refs/heads/main', GITHUB_SHA: commit, GITHUB_EVENT_NAME: 'workflow_dispatch', DEFAULT_BRANCH: 'main',
    PUBLISH: 'true', PLAN_ONLY: 'false',
    GH_TOKEN: 'fixture-job-token', GITHUB_TOKEN: 'ambient-github', NODE_AUTH_TOKEN: 'ambient-npm',
    OTHER_WRITE_SECRET: 'fixture-cannot-leak', NPM_CONFIG_REGISTRY: 'https://example.invalid',
    BASELINE: base, BASELINE_REF: baselineRef, VERSION: version, COMMIT: commit,
    ...setup.env,
  };
  const calls = [];
  let tagCreated = false, uploaded = false, promoted = false, existing = setup.existing === true;
  const run = (command, args, options) => {
    calls.push([command, ...args]);
    assert.equal(options.env.PATH, env.PATH);
    for (const key of ['GITHUB_TOKEN', 'OTHER_WRITE_SECRET', 'NPM_CONFIG_REGISTRY']) {
      assert.equal(options.env[key], undefined);
    }
    assert.equal(options.env.GH_TOKEN, command === 'gh' ? env.GH_TOKEN : undefined);
    assert.equal(options.env.NODE_AUTH_TOKEN, command === 'npm' ? env.GH_TOKEN : undefined);
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);

    if (command === 'git') {
      if (args[0] === 'show') {
        assert.equal(args[1], `${commit}:LICENSE.md`);
        return license;
      }
      if (args[0] === 'rev-parse') return commit;
      return `${baselineRef} ${baseline}${setup.higherTag ? `\n${higherRef} ${higher}` : ''}`;
    }
    if (command === 'gh') {
      if (args[1]?.includes('/git/matching-refs/')) {
        const ref = (ref, sha) => ({ ref, object: { sha } });
        return JSON.stringify([[ref(baseline, setup.baselineMoved || (uploaded && setup.baselineMovedAfterUpload) ? moved : baselineRef),
          ...(setup.higherTag ? [ref(higher, higherRef)] : [])],
          [...(tagCreated || setup.collision ? [ref(tagRef, commit)] : []),
            ...(uploaded && setup.unexpectedTagAfterUpload ? [ref(`refs/tags/${pkg}-v1.1.2`, moved)] : [])]]);
      }
      if (args[2]?.startsWith('repos/eco-incorp/kitchen/releases?')) {
        assert.equal(args[1], '--include');
        assert.ok(options.maxBuffer >= 64 * 1024 * 1024);
        if (setup.releasesFail) {
          throw Object.assign(new Error('fixture'), { status: 1, stderr: 'HTTP 502: https://objects.example/x?X-Amz-Signature=fixture-secret\n' });
        }
        const page = Number(new URL(args[2], 'https://api.invalid/').searchParams.get('page'));
        const release = (name, state = {}) => ({ tag_name: name, draft: false, prerelease: false, ...state });
        const rows = [release(`${pkg}-v${base}`), ...(setup.higherTag ? [release(higher.slice(10), setup.higherState)] : [])];
        const [status, body] = (setup.releasePages ?? [['200 OK', JSON.stringify(rows)]])[page - 1] ?? ['200 OK', '[]'];
        return `HTTP/2.0 ${status}\nContent-Type: application/json\n\n${body}`;
      }
      if (args[1]?.startsWith('repos/eco-incorp/kitchen/rules/branches/')) {
        assert.equal(args[1], 'repos/eco-incorp/kitchen/rules/branches/releases%2Fkitchen-evm%2F1.5.x');
        return JSON.stringify([setup.rules ?? [{ type: 'creation', ruleset_id: 2 }, { type: 'deletion', ruleset_id: 1 },
          { type: 'non_fast_forward', ruleset_id: 1 },
          { type: 'pull_request', ruleset_id: 1, parameters: { required_approving_review_count: 1 } }]]);
      }
      if (args[1]?.startsWith('repos/eco-incorp/kitchen/git/ref/heads/')) {
        return setup.mainMoved || (uploaded && setup.mainMovedAfterUpload) ? moved : commit;
      }
      if (args[1] === 'repos/eco-incorp/kitchen/releases/latest') {
        assert.ok(promoted);
        return setup.latestTag ?? (setup.higherTag && !setup.higherState ? higher.slice(10) : tag);
      }
      if (args[1] === `repos/eco-incorp/kitchen/git/ref/tags/${tag}`) {
        return setup.candidateMoved || (promoted && setup.candidateMovedAfterPromotion) ? moved : commit;
      }
      if (args[1] === `repos/eco-incorp/kitchen/releases/tags/${tag}`) {
        assert.ok(promoted);
        return JSON.stringify({
          id: 123, tag_name: tag, draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z',
          ...setup.releaseReadback,
        });
      }
      if (args[1] === 'repos/eco-incorp/kitchen/releases/123/assets') {
        assert.ok(promoted);
        const assets = files.map(file => {
          const bytes = readFileSync(join(dir, file));
          return { name: file, state: 'uploaded', size: bytes.length, digest: `sha256:${digest('sha256', bytes)}` };
        });
        if (setup.missingAsset) assets.pop();
        if (setup.extraAsset) assets.push({ ...assets[0], name: 'unexpected.txt' });
        if (setup.duplicateAsset) assets.push({ ...assets[0] });
        if (setup.badManifestAsset) assets.find(asset => asset.name === 'manifest.json').digest = `sha256:${'0'.repeat(64)}`;
        if (setup.assetReadback) Object.assign(assets[0], setup.assetReadback);
        return JSON.stringify([assets]);
      }
      if (args.includes('POST')) {
        if (setup.tagRaced) throw Object.assign(new Error('fixture: tag already exists'), { status: 1, stderr: 'HTTP 422: Reference already exists\n' });
        tagCreated = true;
      }
      if (args[0] === 'release' && args[1] === 'create') {
        const lastAsset = 3 + files.length;
        assert.deepEqual(args.slice(3, lastAsset).map(file => readFileSync(file)), files.map(file => readFileSync(join(dir, file))));
        assert.deepEqual(args.slice(lastAsset, lastAsset + 2), ['--repo', 'eco-incorp/kitchen']);
        uploaded = true;
      }
      if (args[0] === 'release' && args[1] === 'edit') promoted = true;
      return '';
    }
    if (command === 'npm') {
      if (args[0] === 'view') {
        assert.equal(args[1], `${name}@${version}`);
        if (existing && !(promoted && setup.disappearedMirror)) {
          return setup.registryResponse ?? JSON.stringify({
            ...metadata, dist, ...setup.registryMetadata, ...(promoted ? setup.finalRegistryMetadata : {}),
          });
        }
        throw Object.assign(new Error('fixture'), { stdout: '{"error":{"code":"E404"}}' });
      }
      if (args[0] === 'dist-tag') {
        assert.deepEqual(args.slice(0, 3), ['dist-tag', 'ls', name]);
        const readback = promoted ? setup.finalDistTag ?? setup.distTag : setup.distTag;
        return `latest: ${setup.npmLatest ?? base}\n${readback ?? `release-${version}: ${version}`}\n`;
      }
      if (args[0] === 'pack') {
        assert.equal(args[1], dist.tarball);
        if (!(promoted && setup.missingFinalArchive)) {
          copyFileSync(archive, join(args[args.indexOf('--pack-destination') + 1], filename));
        }
        return JSON.stringify([{ filename }]);
      }
      assert.equal(args[0], 'publish');
      assert.ok(args.includes(`release-${version}`));
      assert.deepEqual(JSON.parse(readFileSync(join(options.cwd, 'package.json'))), metadata);
      assert.deepEqual(readFileSync(join(options.cwd, 'LICENSE.md')), license);
      existing = true;
      return '';
    }
    assert.equal(command, 'tar');
    return execFileSync(command, args, options);
  };
  const publish = () => publishKitchen(dir, notes, env, run);
  const writes = () => calls.filter(([cmd, op, ...args]) => (cmd === 'npm' && op === 'publish')
    || (cmd === 'gh' && (op === 'release' || args.includes('POST'))));
  return { publish, calls, writes, dir, files, commit, tag, tagRef };
};

test('publisher checks opt-in, event, branch and job token before invoking children', async t => {
  for (const [env, problem] of [
    [{ PUBLISH: 'false' }, /explicit publish/],
    [{ PLAN_ONLY: 'true' }, /explicit publish/],
    [{ GITHUB_EVENT_NAME: 'push' }, /dispatch/],
    [{ DEFAULT_BRANCH: 'other' }, /main/],
    [{ GITHUB_REF: 'refs/heads/releases/kitchen-evm/1.1.x' }, /only from main$/],
    [{ GITHUB_REF: 'refs/heads/releases/kitchen-svm/1.1.x' }, /only from main$/],
    [{ GH_TOKEN: ' ' }, /job-scoped GitHub token/],
  ]) {
    const fixture = await releaseFixture(t, { env });
    assert.throws(fixture.publish, problem);
    assert.deepEqual(fixture.calls, []);
  }
});

test('a maintenance patch is held to its protected branch tip and never becomes Latest below a published release', async t => {
  const branch = 'releases/kitchen-evm/1.5.x';
  const line = (setup = {}) => releaseFixture(t, { evm: true, higherTag: true, ...setup, env: { GITHUB_REF: `refs/heads/${branch}` } });
  const patch = await line();
  patch.publish();
  const edit = patch.writes().find(([, area, action]) => area === 'release' && action === 'edit');
  assert.ok(edit.includes('--latest=false'));
  const heads = patch.calls.filter(call => call[2]?.includes('/git/ref/heads/')).map(call => call[2]);
  assert.deepEqual(new Set(heads), new Set([`repos/eco-incorp/kitchen/git/ref/heads/${branch}`]));
  const review = (count, ruleset_id = 1) => ({ type: 'pull_request', ruleset_id, parameters: { required_approving_review_count: count } });
  const [creation, deletion, force] = [['creation', 2], ['deletion', 1], ['non_fast_forward', 1]].map(([type, ruleset_id]) => ({ type, ruleset_id }));
  for (const rules of [
    [deletion, force, review(1)],
    [creation, deletion, force, review(0)],
    [creation, deletion, review(1)],
  ]) {
    const unprotected = await line({ rules });
    assert.throws(unprotected.publish, /not protected as a maintenance line/);
    assert.deepEqual(unprotected.writes(), []);
  }
  for (const [setup, problem] of [
    [{ mainMoved: true }, error => /source moved on releases\/kitchen-evm\/1\.5\.x/.test(error.message)],
    [{ latestTag: patch.tag }, error => /promotion attempted/.test(error.message) && /Latest/.test(error.cause?.message)],
    [{ npmLatest: '1.5.1' }, error => /is published/.test(error.message) && /latest dist-tag/.test(error.cause?.message)],
  ]) {
    const fixture = await line(setup);
    assert.throws(fixture.publish, problem);
  }
  // A higher tag with only a draft or prerelease GitHub Release does not hold Latest.
  for (const higherState of [{ draft: true }, { prerelease: true }]) {
    const fixture = await line({ higherState });
    fixture.publish();
    assert.ok(fixture.writes().find(([, area, action]) => area === 'release' && action === 'edit').includes('--latest=true'));
  }
  const main = await releaseFixture(t, { latestTag: 'kitchen-svm-v1.1.0' });
  const outage = await line({ releasesFail: true });
  assert.throws(outage.publish, error => /^gh failed before any write \(exit 1, HTTP 502\); nothing was published$/.test(error.message)
    && !/Signature/.test(error.message));
  assert.deepEqual(outage.writes(), []);
  // Every page must be HTTP 200 with a JSON array, rows must be well formed, and the listing must hold the baseline:
  // otherwise a missing higher release would let this patch take Latest.
  const published = (tag, state = {}) => ({ tag_name: tag, draft: false, prerelease: false, ...state });
  const full = JSON.stringify([published('kitchen-evm-v1.5.0'), ...Array.from({ length: 99 }, (_, i) => published(`kitchen-evm-v1.4.${i}`))]);
  for (const [releasePages, problem] of [
    [[['204 No Content', '']], /Invalid GitHub Releases page 1/],
    [[['200 OK', full], ['204 No Content', '']], /Invalid GitHub Releases page 2/],
    [[['200 OK', '{}']], /Invalid GitHub Releases page 1/],
    [[['200 OK', full], ['200 OK', '{"message":"rate limited"}']], /Invalid GitHub Releases page 2/],
    [[['200 OK', JSON.stringify([{ ...published('kitchen-evm-v1.5.0'), draft: 'false' }])]], /Invalid GitHub Release listing/],
    [[['200 OK', JSON.stringify([{ tag_name: 'kitchen-evm-v1.5.0', draft: false }])]], /Invalid GitHub Release listing/],
    [[['200 OK', '[]']], /lacks the published baseline/],
    [[['200 OK', JSON.stringify([published('kitchen-evm-v1.5.0', { draft: true })])]], /lacks the published baseline/],
  ]) {
    const broken = await line({ releasePages });
    assert.throws(broken.publish, problem);
    assert.deepEqual(broken.writes(), []);
  }
  // A full first page continues to the next one, where a higher release keeps this patch from Latest.
  const paged = await line({ higherTag: false, releasePages: [['200 OK', full], ['200 OK', JSON.stringify([published('kitchen-evm-v1.6.0')])]],
    latestTag: 'kitchen-evm-v1.6.0' });
  paged.publish();
  assert.ok(paged.writes().find(([, area, action]) => area === 'release' && action === 'edit').includes('--latest=false'));
  assert.throws(main.publish, error => /Latest/.test(error.cause?.message));
});

test('publisher refuses wrong source, source tag or addresses digest before any external write', async t => {
  for (const [setup, problem] of [
    [{ manifest: { sourceTag: 'kitchen-svm-v1.2.3' } }, /source tag mismatch/],
    [{ manifest: { addressesSha256: '0'.repeat(64) } }, /addresses.json digest mismatch/],
    [{ manifest: { commit: '0'.repeat(40) } }, /release commits disagree/],
  ]) {
    const fixture = await releaseFixture(t, setup);
    assert.throws(fixture.publish, problem);
    assert.deepEqual(fixture.writes(), []);
  }
});

test('publisher rejects packages with invalid exact-version registry metadata, tarballs or dist-tags', async t => {
  for (const [setup, problem] of [
    [{ registryResponse: 'null' }, /registry install metadata/],
    [{ registryResponse: 'untrusted registry response' }, /Invalid registry metadata JSON/],
    [{ registryMetadata: { dependencies: { 'fixture-extra': '*' } } }, /registry install metadata/],
    [{ archiveMetadata: { scripts: { install: 'echo fixture' } } }, /mirror install metadata/],
    [{ archiveMetadata: { repository: { type: 'git', url: 'https://example.invalid' } } }, /mirror install metadata/],
    [{ distTag: 'release-1.1.1: 1.1.0' }, /registry dist-tag/],
    [{ distTag: '' }, /registry dist-tag/],
    [{ badIntegrity: true }, /mirror integrity/],
    [{ badShasum: true }, /mirror integrity/],
    [{ dist: { tarball: 'https://example.invalid/package.tgz' } }, /registry tarball URL/],
    [{ badArtifact: true }, /mirror bytes differ: kitchen\.so/],
    [{ badManifest: true }, /mirror bytes differ: manifest\.json/],
    [{ badLicense: true }, /mirror bytes differ: LICENSE\.md/],
    [{ missingLicense: true }, /mirror has unexpected files/],
    [{ linkedLicense: true }, /mirror entries must be regular files/],
    [{ extraFile: true }, /mirror has unexpected files/],
  ]) {
    const fixture = await releaseFixture(t, { ...setup, existing: true });
    assert.throws(fixture.publish, problem);
    assert.deepEqual(fixture.writes(), []);
  }
  const missed = await releaseFixture(t, { distTag: '' });
  assert.throws(missed.publish, error => /GitHub Release.*is published/.test(error.message)
    && /registry dist-tag/.test(error.cause?.message));
  assert.equal(missed.writes().length, 4);
});

test('registry-only presentation fields do not change the verified package contents', async t => {
  const fixture = await releaseFixture(t, { existing: true, registryMetadata: {
    readme: 'Registry presentation', homepage: 'https://example.invalid/project',
    bugs: { url: 'https://example.invalid/issues' },
  } });
  fixture.publish();
  assert.equal(fixture.writes().filter(([command]) => command === 'npm').length, 0);
});

test('publisher checks the baseline and every package tag again before draft promotion', async t => {
  for (const [setup, problem, attemptedWrites] of [
    [{ collision: true }, /already exists/, 0],
    [{ mainMoved: true }, /source moved/, 0],
    [{ baselineMoved: true }, /remote package tags changed/, 0],
    [{ tagRaced: true }, /tag already exists/, 1],
    [{ mainMovedAfterUpload: true }, /source moved/, 2],
    [{ baselineMovedAfterUpload: true }, /remote package tags changed/, 2],
    [{ unexpectedTagAfterUpload: true }, /remote package tags changed/, 2],
    [{ candidateMoved: true }, /candidate tag moved/i, 2],
  ]) {
    const fixture = await releaseFixture(t, setup);
    // Once any write was attempted, the error never claims that nothing was published.
    assert.throws(fixture.publish, error => (problem.test(error.message) || problem.test(error.cause?.message))
      && (attemptedWrites === 0 || !/nothing was published/.test(error.message)));
    assert.equal(fixture.writes().length, attemptedWrites);
  }
});

test('publisher requires the public tag, release state and exact uploaded assets before npm writes', async t => {
  for (const [setup, problem] of [
    [{ candidateMovedAfterPromotion: true }, /candidate tag moved/i],
    [{ releaseReadback: { draft: true } }, /published GitHub Release state/],
    [{ releaseReadback: { tag_name: 'wrong-tag' } }, /published GitHub Release state/],
    [{ releaseReadback: { published_at: null } }, /published GitHub Release state/],
    [{ missingAsset: true }, /GitHub Release assets/],
    [{ extraAsset: true }, /GitHub Release assets/],
    [{ duplicateAsset: true }, /duplicate GitHub Release asset: kitchen\.so/i],
    [{ assetReadback: { state: 'starter' } }, /GitHub Release assets/],
    [{ assetReadback: { digest: `sha256:${'9'.repeat(64)}` } }, /GitHub Release asset bytes/],
    [{ badManifestAsset: true }, /GitHub Release asset bytes differ: manifest\.json/],
  ]) {
    const fixture = await releaseFixture(t, setup);
    assert.throws(fixture.publish, error => /promotion attempted;.*readback/.test(error.message)
      && problem.test(error.cause?.message), String(problem));
    assert.equal(fixture.writes().length, 3);
  }
});

test('publisher rechecks an existing mirror after promotion with no npm publish', async t => {
  for (const [setup, problem] of [
    [{ disappearedMirror: true }, /fixture/],
    [{ finalRegistryMetadata: { dependencies: { 'unexpected-dependency': '*' } } }, /registry install metadata/],
    [{ finalDistTag: 'release-1.1.1: 1.1.0' }, /registry dist-tag/],
    [{ missingFinalArchive: true }, /ENOENT/],
  ]) {
    const fixture = await releaseFixture(t, { ...setup, existing: true });
    assert.throws(fixture.publish, error => /GitHub Release.*is published/.test(error.message)
      && problem.test(error.cause?.message));
    assert.equal(fixture.writes().length, 3);
  }
});

test('publisher accepts only the exact mirror on both the existing and new paths', async t => {
  for (const existing of [false, true]) {
    const { publish, calls, writes, files, commit, tag, tagRef } = await releaseFixture(t, {
      existing, registryMetadata: { 'dist-tags': { latest: '1.1.0' }, _npmVersion: '10.9.4', gitHead: 'a'.repeat(40) },
    });
    publish();
    const [createTag, createRelease, publishRelease, mirror] = writes();
    assert.ok(createTag.includes(`ref=${tagRef}`));
    assert.ok(createTag.includes(`sha=${commit}`));
    assert.deepEqual(createRelease.slice(4, 4 + files.length).map(file => basename(file)), files);
    assert.ok(createRelease.includes('--verify-tag'));
    assert.ok(createRelease.includes('--draft'));
    assert.deepEqual(publishRelease.slice(0, 4), ['gh', 'release', 'edit', tag]);
    assert.ok(publishRelease.includes('--latest=true'));
    const reread = calls.slice(calls.indexOf(createRelease) + 1, calls.indexOf(publishRelease));
    assert.ok(reread.some(call => call[2]?.includes('/git/matching-refs/')));
    const afterPromotion = calls.slice(calls.indexOf(publishRelease) + 1);
    assert.ok(afterPromotion.some(call => call[2] === `repos/eco-incorp/kitchen/releases/tags/${tag}`));
    assert.ok(afterPromotion.some(call => call[2] === 'repos/eco-incorp/kitchen/releases/123/assets'));
    assert.equal(calls.filter(([command, action]) => command === 'npm' && action === 'view').length, 2);
    assert.equal(calls.filter(([command, action]) => command === 'npm' && action === 'pack').length, existing ? 2 : 1);
    if (existing) assert.equal(mirror, undefined);
    else assert.ok(mirror.includes('release-1.1.1'));
  }
});

test('a job runs on main or its EVM maintenance line, and on a line handles only that line', async () => {
  const { dispatchSource, requireSourceLine } = await import('../.github/scripts/release-artifacts.mjs');
  for (const ref of [undefined, '', 'refs/pull/12/merge', 'refs/tags/kitchen-evm-v1.5.0', 'refs/heads/main']) {
    assert.deepEqual(dispatchSource(ref, 'kitchen-evm'), { branch: 'main' });
  }
  const line = dispatchSource('refs/heads/releases/kitchen-evm/1.5.x', 'kitchen-evm');
  assert.deepEqual(line, { branch: 'releases/kitchen-evm/1.5.x', line: '1.5' });
  for (const ver of ['1.5.0', '1.5.1', '1.5.10']) requireSourceLine(line, ver);
  for (const ver of ['1.6.0', '1.4.9', '2.5.0', '1.50.0']) assert.throws(() => requireSourceLine(line, ver), /not on the releases\/kitchen-evm\/1\.5\.x line/);
  requireSourceLine({ branch: 'main' }, '1.5.1');
  assert.throws(() => dispatchSource('refs/heads/releases/kitchen-evm/1.5.x', 'kitchen-svm'), /only from main$/);
  assert.throws(() => dispatchSource('refs/heads/topic', 'kitchen-evm'), /only from main or releases/);
});
