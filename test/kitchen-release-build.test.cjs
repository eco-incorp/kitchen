const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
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
  const plan = (pkg, baseline) => {
    const before = git('show-ref');
    const result = spawnSync(process.execPath, [script, 'plan', baseline], {
      cwd, env: { ...env, RELEASE_PACKAGE: pkg }, encoding: 'utf8',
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
  const noRelease = plan('kitchen-svm', '1.1.0');
  assert.equal(noRelease.status, 0, noRelease.stderr);
  assert.equal(JSON.parse(noRelease.stdout).version, null);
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
  assert.equal(validate().manifest.toolchain.verifiableBuild.mountPath, 'svm');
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
  assert.equal(manifest.routerAddressing, 'content');
  assert.equal(addresses.pot.fixedRouter, addresses.contracts.router.address);
  assert.equal(addresses.pot.potProfileHash, manifest.potProfile.profileHash);
  bundle.contracts.Router.bytecode = '0x6003';
  writeBundle();
  assert.throws(validate, /digest mismatch: abis\.json/);
});
