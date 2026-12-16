import { execFileSync } from 'node:child_process';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { profileDescriptor } from './evm-kitchen-profile.mjs';
import { initCode, json, KITCHEN_REPO, releaseSource, sha256, validateRelease, version } from './release-artifacts.mjs';

const require = createRequire(import.meta.url);
const floors = new Map([['kitchen-evm', '1.5.0'], ['kitchen-svm', '1.1.0']]);
const pkg = process.env.RELEASE_PACKAGE;
const floor = floors.get(pkg);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function plan(baseline, notes = false) {
  const { valid, lt, rsort, inc, major, minor } = require('semver');
  if (!stableVersion.test(baseline ?? '') || !valid(baseline)) throw new Error('Specify an approved stable baseline version');
  const lineOf = value => `${major(value)}.${minor(value)}`;
  // Outside Actions (local planning) GITHUB_REF is unset and main's rules apply.
  const source = process.env.GITHUB_REF === undefined ? { branch: 'main' } : releaseSource(process.env.GITHUB_REF, pkg);
  if (lt(baseline, floor)) throw new Error(`${pkg} baseline is below the published floor ${floor}`);
  if (git('rev-parse', '--is-shallow-repository') !== 'false') throw new Error('Complete Git history is required');

  const prefix = `${pkg}-v`;
  const tag = `refs/tags/${prefix}${baseline}`;
  const tags = (...options) => git('for-each-ref', '--format=%(refname:strip=2)', ...options, `refs/tags/${prefix}*`)
    .split('\n').filter(Boolean);
  const reachable = tags('--merged=HEAD').map(name => name.slice(prefix.length))
    .filter(value => stableVersion.test(value) && valid(value));
  if (!reachable.includes(baseline)) throw new Error(`${tag} is not reachable from HEAD`);
  if (rsort(reachable)[0] !== baseline) throw new Error(`${tag} is not the latest reachable stable ${pkg} tag`);
  if (process.env.GITHUB_REF !== undefined && process.env.GITHUB_SHA !== git('rev-parse', 'HEAD')) {
    throw new Error('Checkout does not match the dispatch commit');
  }
  // Stable tags choose the baseline; every valid tag of a line, prereleases included, bounds the next patch.
  const published = tags().map(name => name.slice(prefix.length)).filter(value => valid(value));
  if (source.line) {
    if (lineOf(baseline) !== source.line) throw new Error(`${tag} is not on the ${source.branch} maintenance line`);
    if (rsort(published.filter(value => stableVersion.test(value) && lineOf(value) === source.line))[0] !== baseline) {
      throw new Error(`${tag} is not the latest tag on the maintenance line ${source.line}`);
    }
  }

  const { plugins: [analyzer] } = require('../../.releaserc.js');
  const log = git('log', '-z', '--no-show-signature', '--format=%H%x00%B', `${tag}..HEAD`);
  const records = log ? log.split('\0') : [];
  if (records.at(-1) === '') records.pop();
  const commits = [];

  for (let i = 0; i < records.length; i += 2) {
    commits.push({ hash: records[i], message: records[i + 1] });
  }

  return analyzer.analyzeCommits({}, { cwd: process.cwd(), commits, logger: { log() {} } }).then(bump => {
    if (source.line && bump && bump !== 'patch') {
      throw new Error(`${source.branch} takes only patch releases; its commits since ${tag} need a ${bump} release`);
    }
    const next = bump ? inc(baseline, bump) : null;
    if (bump && !next) throw new Error(`Cannot compute version from ${bump}`);
    if (next && tags().includes(`${prefix}${next}`)) throw new Error(`${prefix}${next} already exists`);
    // Versions on one line stay in publication order: a patch may not land below a published patch of its line.
    const above = next && rsort(published.filter(value => lineOf(value) === lineOf(next)))[0];
    if (above && lt(next, above)) {
      throw new Error(`${next} is not above ${prefix}${above}; ${source.line ? `${source.branch} cannot ship below an existing tag of its line, and tags are never moved or deleted` : 'release a minor from main'}`);
    }
    const commit = git('rev-parse', 'HEAD');

    if (notes) {
      if (!next) throw new Error('No candidate release to describe');
      return analyzer.generateNotes({}, {
        cwd: process.cwd(), env: process.env, commits, options: { repositoryUrl: `https://github.com/${KITCHEN_REPO}.git` },
        lastRelease: { version: baseline, gitTag: `${prefix}${baseline}`, gitHead: git('rev-parse', `${tag}^{commit}`) },
        nextRelease: { version: next, gitTag: `${prefix}${next}`, gitHead: commit, type: bump },
      }).then(text => console.log(text));
    }

    console.log(JSON.stringify({ baseline, version: next, commit }));
  });
}

function assemble(dir, programId) {
  const { VERSION, COMMIT } = process.env;
  const identity = { package: pkg, version: version(VERSION), commit: COMMIT };
  if (!/^[0-9a-f]{40}$/.test(COMMIT ?? '')) throw new Error('Expected the planned commit hash');

  const path = name => join(dir, name);
  const save = (name, data) => writeFileSync(path(name), `${JSON.stringify(data, null, 2)}\n`);
  const digest = name => {
    const bytes = readFileSync(path(name));
    if (!bytes.length) throw new Error(`Empty artifact: ${name}`);

    return sha256(bytes);
  };
  const manifestIdentity = () => ({
    ...identity, sourceTag: `${pkg}-v${identity.version}`, addressesSha256: digest('addresses.json'),
  });
  let files;

  if (pkg === 'kitchen-evm') {
    files = ['abis.json', 'pot-profile.json'];
    const { package: abiPackage, contracts, version: abiVersion, commit: abiCommit } = json(path('abis.json'));
    if (abiPackage !== pkg || abiVersion !== VERSION || abiCommit !== COMMIT) throw new Error('ABI bundle identity mismatch');
    const pot = contracts.Pot.abi.find(entry => entry.type === 'constructor');
    const potInputs = `address,address,bytes32,bool,address${contracts.Dispatcher ? ',address' : ''}`;
    if (pot?.inputs?.map(({ type }) => type).join(',') !== potInputs) {
      throw new Error('Unexpected CREATE3 Pot constructor');
    }

    // A Dispatcher release (this tree) binds the Dispatcher into the Kitchen implementation; an earlier release's
    // bundle has neither, and assembles as before.
    const withDispatcher = Boolean(contracts.Dispatcher);
    const inputs = name => contracts[name]?.abi.find(entry => entry.type === 'constructor')?.inputs.map(({ type }) => type).join(',') ?? '';
    if (withDispatcher && inputs('Dispatcher') !== '') throw new Error('Expected Dispatcher without constructor arguments');
    if (withDispatcher && inputs('Kitchen') !== 'address') throw new Error('Expected Kitchen constructor with one Dispatcher address');
    const names = withDispatcher ? ['Router', 'Kitchen', 'Dispatcher'] : ['Router', 'Kitchen'];
    // evm-addresses appends the Dispatcher address word to the Kitchen creation code.
    writeFileSync(path('Router.creation.hex'), initCode(contracts.Router));
    for (const name of names.slice(1)) {
      writeFileSync(path(`${name}.creation.hex`), withDispatcher ? contracts[name].bytecode : initCode(contracts[name]));
    }

    execFileSync(process.execPath, [fileURLToPath(new URL('./evm-addresses.mjs', import.meta.url)),
      '--package', pkg, '--version', VERSION, '--commit', COMMIT,
      '--router-creation', path('Router.creation.hex'), '--kitchen-creation', path('Kitchen.creation.hex'),
      ...(withDispatcher ? ['--dispatcher-creation', path('Dispatcher.creation.hex')] : []),
      '--pot-profile', path('pot-profile.json'), '--out', path('addresses.json')], { stdio: 'inherit' });
    for (const name of names) unlinkSync(path(`${name}.creation.hex`));
    const { contracts: addresses } = json(path('addresses.json'));
    save('manifest.json', { ...manifestIdentity(), routerAddressing: addresses.router.addressing,
      abis: { artifact: 'abis.json', sha256: digest('abis.json'), contracts: Object.keys(contracts) },
      potProfile: profileDescriptor(path('pot-profile.json')) });
  } else {
    files = ['kitchen.so', 'kitchen-idl.json'];
    const { address, instructions } = json(path('kitchen-idl.json'));
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(programId ?? '') || address !== programId
        || !Array.isArray(instructions) || instructions.length === 0) throw new Error('Kitchen IDL identity mismatch');
    const { SOLANA_VERSION, BUILDER, VERIFY_IMAGE, SOLANA_VERIFY_VERSION, EXECUTABLE_HASH } = process.env;
    if (!SOLANA_VERSION || !BUILDER || !SOLANA_VERIFY_VERSION || !/@sha256:[0-9a-f]{64}$/.test(VERIFY_IMAGE ?? '')
        || !/^[0-9a-f]{64}$/.test(EXECUTABLE_HASH ?? '')) throw new Error('Missing or invalid verifiable SBF provenance');

    save('addresses.json', { ...identity, clusterIndependent: true, programs: { kitchen: { programId } } });
    save('manifest.json', {
      ...manifestIdentity(),
      artifacts: files.map(name => ({ name, sha256: digest(name) })),
      toolchain: {
        solana: SOLANA_VERSION,
        builder: BUILDER,
        // A workspace build of `mountPath`, without `--library-name`.
        verifiableBuild: { image: VERIFY_IMAGE, solanaVerify: SOLANA_VERIFY_VERSION, mountPath: 'svm', executableHash: EXECUTABLE_HASH },
      },
    });
  }

  validateRelease(dir, pkg, VERSION, files);
}

Promise.resolve().then(() => {
  if (!floor) throw new Error('Set RELEASE_PACKAGE to kitchen-evm or kitchen-svm');
  const [mode, arg, programId] = process.argv.slice(2);
  if (mode === 'plan') return plan(arg);
  if (mode === 'notes') return plan(arg, true);
  if (mode === 'assemble' && arg) return assemble(arg, programId);

  throw new Error('Usage: kitchen-release-preflight.mjs plan BASELINE | notes BASELINE | assemble DIR [PROGRAM_ID]');
}).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
