const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const config = require.resolve('../.releaserc.js');

test('release classification follows package inputs and ignores the import commit', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'kitchen-release-config-'));
  const previous = process.env.RELEASE_PACKAGE;
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    if (previous === undefined) delete process.env.RELEASE_PACKAGE;
    else process.env.RELEASE_PACKAGE = previous;
    delete require.cache[config];
  });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Test Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (args, input) => execFileSync('git', args, { cwd, env, input, encoding: 'utf8' }).trim();
  git(['init', '-q']);
  const blob = git(['hash-object', '-w', '--stdin'], 'synthetic file\n');
  const commit = (file, message, parent) => {
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`]);
    const tree = git(['write-tree']);
    return { hash: git(['commit-tree', tree, ...(parent ? ['-p', parent.hash] : [])], `${message}\n`), message };
  };
  const imported = commit('evm/src/Example.sol', 'chore: import Kitchen');
  const evm = commit('evm/src/Another.sol', 'fix: a Kitchen contract', imported);
  const svm = commit('svm/programs/kitchen/src/example.rs', 'feat: a Kitchen instruction', evm);
  // The feature-pin crate changes the unified dependency features, so it is a Solana release input.
  const features = commit('svm/programs/kitchen-sbf-features/Cargo.toml', 'fix: a pinned SBF feature', svm);
  const tooling = commit('svm/programs/kitchen-sbf-features/src/lib.rs', 'build: reproduce a released executable', features);

  const analyze = (pkg, commits) => {
    delete require.cache[config];
    process.env.RELEASE_PACKAGE = pkg;
    const { plugins: [analyzer] } = require(config);
    return analyzer.analyzeCommits({}, { cwd, commits, logger: { log() {} } });
  };
  assert.equal(await analyze('kitchen-evm', [imported]), null);
  assert.equal(await analyze('kitchen-svm', [imported]), null);
  assert.equal(await analyze('kitchen-evm', [evm]), 'patch');
  assert.equal(await analyze('kitchen-evm', [svm]), null);
  assert.equal(await analyze('kitchen-svm', [svm]), 'minor');
  assert.equal(await analyze('kitchen-svm', [evm]), null);
  assert.equal(await analyze('kitchen-svm', [features]), 'patch');
  assert.equal(await analyze('kitchen-evm', [features]), null);
  assert.equal(await analyze('kitchen-svm', [tooling]), null);
});
