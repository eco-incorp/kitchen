const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { load } = require('js-yaml');

const root = join(__dirname, '..');
const workflows = [
  ['release-kitchen-evm', 'publish', 'publish', false],
  ['release-kitchen-svm', 'publish', 'publish', false],
  ['deploy-kitchen-evm', 'apply', 'apply', true],
  ['deploy-kitchen-svm', 'apply', 'apply', true],
  ['update-kitchen-fee', 'apply', 'apply', true],
  ['activate-hypercore', 'activate', 'activate', true],
  ['verify-kitchen-evm', 'submit', 'submit', false],
  ['verify-kitchen-svm', 'submit', 'submit', true],
];
// A second approval-gated signer in the same workflow, opted in by its own input. Alone it needs no preflight and runs its
// own checks before signing; combined with the first writer it waits for the preflight.
const independentWriters = { 'verify-kitchen-svm': { 'upload-idl': 'upload_idl' } };
const readOnly = { contents: 'read' };
const signingSecret = /secrets\.(?:[A-Z_]*PRIVATE_KEY|[A-Z_]*KEYPAIR)\b/;
const permissionsFor = file => ({
  actions: 'read',
  contents: /^(release|deploy)-/.test(file) ? 'write' : 'read',
  ...(file.startsWith('release-') ? { packages: 'write' } : {}),
});

for (const [file, jobName, input, chainWriter] of workflows) {
  test(`${file} opts in from trusted main and keeps credentials out of read-only jobs`, () => {
    const { on, permissions, jobs } = load(readFileSync(join(root, '.github/workflows', `${file}.yml`), 'utf8'));
    assert.deepEqual(Object.keys(on), ['workflow_dispatch']);
    assert.deepEqual(permissions, readOnly);
    const writers = { [jobName]: input, ...independentWriters[file] };
    for (const opt of Object.values(writers)) {
      assert.equal(on.workflow_dispatch.inputs[opt].type, 'boolean');
      assert.equal(on.workflow_dispatch.inputs[opt].default, false);
    }
    // A deploy workflow's receipt-only job is approval-gated in the same environment, but holds no signer and no write scope.
    const receipt = file.startsWith('deploy-') ? jobs.receipt : undefined;
    assert.deepEqual(
      Object.entries(jobs).filter(([, job]) => job.environment !== undefined).map(([name, job]) => [name, job.environment]).sort(),
      [...Object.keys(writers), ...(receipt ? ['receipt'] : [])].map(name => [name, 'release-deploy']).sort(),
    );
    if (receipt) {
      assert.deepEqual(receipt.permissions, { actions: 'read', contents: 'read' });
      assert.match(receipt.if, /github\.ref == 'refs\/heads\/main'.*inputs\.receipt_only == true$/);
      const approval = receipt.steps.findIndex(step => /kitchen-write-approval\.mjs (?:--evm-line )?release-deploy/.test(step.run ?? ''));
      const firstSecret = receipt.steps.findIndex(step => /secrets\./.test(JSON.stringify(step)));
      assert.ok(approval !== -1 && firstSecret > approval, 'receipt approval precedes any provider key');
    }
    assert.ok(jobs[jobName].needs, 'write depends on successful read-only preflight');
    for (const [name, opt] of Object.entries(writers)) {
      const writer = jobs[name];
      assert.match(writer.if, /github\.repository == 'eco-incorp\/kitchen'/);
      assert.match(writer.if, /github\.ref == 'refs\/heads\/main'/);
      // Only Kitchen EVM release, deploy and verification writers also run on a maintenance line.
      const evmLine = /-kitchen-evm$/.test(file) || file === 'update-kitchen-fee';
      assert.equal(writer.if.includes("startsWith(github.ref, 'refs/heads/releases/kitchen-evm/')"), evmLine);
      assert.doesNotMatch(writer.if, /releases\/kitchen-svm/);
      if (evmLine && writer.if.includes('github.workflow_ref')) assert.match(writer.if, /github\.workflow_ref == format\('eco-incorp\/kitchen\/\.github\/workflows\/[\w-]+\.yml@\{0\}', github\.ref\)/);
      assert.match(writer.if, new RegExp(`\\binputs\\.${opt}\\b`));
      if (file !== 'verify-kitchen-evm') {
        const approval = writer.steps.findIndex(step => step.run?.includes('kitchen-write-approval.mjs'));
        const sensitive = writer.steps.findIndex(step => file.startsWith('release-')
          ? step.run?.includes('kitchen-release-publish.mjs')
          : signingSecret.test(JSON.stringify(step)));
        assert.ok(approval !== -1 && sensitive > approval, 'write approval must precede signing or publishing');
        assert.equal(writer.steps[approval].env.GH_TOKEN, '${{ github.token }}');
        assert.ok(writer.steps[approval].run.endsWith(` ${writer.environment}`));
        assert.equal(writer.steps[approval].run.includes(' --evm-line '), evmLine);
      }
      if (chainWriter) assert.deepEqual(writer.concurrency, {
        group: 'kitchen-production-writes', 'cancel-in-progress': false,
      });

      assert.doesNotMatch(JSON.stringify(writer.env ?? {}), /secrets\./);
      for (const step of writer.steps) {
        if (step.uses) assert.match(step.uses, /^(?:\.\/|.+@[a-f0-9]{40}$)/);
        if (/^npm (?:install|ci)\b/m.test(step.run ?? '')) {
          assert.equal(step.run, 'npm ci --ignore-scripts --no-audit --no-fund');
          assert.doesNotMatch(JSON.stringify(step.env ?? {}), /secrets\./);
        }
      }
    }
    for (const [name, job] of Object.entries(jobs)) {
      const expected = Object.hasOwn(writers, name) ? permissionsFor(file) : receipt && name === 'receipt' ? receipt.permissions : readOnly;
      assert.deepEqual(job.permissions ?? permissions, expected, name);
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith('actions/checkout@')) assert.equal(step.with['persist-credentials'], false, name);
      }
      if (!Object.hasOwn(writers, name)) assert.doesNotMatch(JSON.stringify(job), signingSecret, name);
    }
  });
}

// A sparse checkout must ship every script its job runs and every local module those scripts import, statically or
// dynamically, or the job dies before its first check.
test('sparse checkouts ship every script a job runs and its import closure', () => {
  const { readdirSync } = require('node:fs');
  const { dirname, normalize } = require('node:path');
  const imports = file => [...readFileSync(join(root, file), 'utf8')
    .matchAll(/\b(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)]
    .map(match => normalize(join(dirname(file), match[1])));
  let checked = 0;
  for (const name of readdirSync(join(root, '.github/workflows'))) {
    const { jobs } = load(readFileSync(join(root, '.github/workflows', name), 'utf8'));
    for (const [jobName, job] of Object.entries(jobs)) {
      const sparse = (job.steps ?? []).filter(step => step.with?.['sparse-checkout']);
      if (!sparse.length) continue;
      assert.equal(sparse.length, 1, `${name}/${jobName}: one sparse checkout per job`);
      const listed = sparse[0].with['sparse-checkout'].split('\n').map(line => line.trim()).filter(Boolean);
      const runs = (job.steps ?? []).flatMap(step => [...(step.run ?? '').matchAll(/\.github\/scripts\/[\w.-]+\.mjs/g)].map(match => match[0]));
      for (const file of [...runs, ...listed.filter(file => file.endsWith('.mjs'))]) {
        assert.ok(listed.includes(file), `${name}/${jobName}: runs ${file}, missing from its sparse checkout`);
        for (const dependency of imports(file)) {
          assert.ok(listed.includes(dependency), `${name}/${jobName}: ${file} imports ${dependency}, missing from its sparse checkout`);
        }
        checked++;
      }
    }
  }
  assert.ok(checked > 0);
});
