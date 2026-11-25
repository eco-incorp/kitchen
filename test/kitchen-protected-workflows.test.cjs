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
];
const readOnly = { contents: 'read' };
const signingOrPublishingSecret = /secrets\.(?:[A-Z_]*PRIVATE_KEY|[A-Z_]*KEYPAIR|[A-Z_]*WRITE_TOKEN|[A-Z_]*RECORD_TOKEN|KITCHEN_RELEASE_TOKEN|KITCHEN_PACKAGES_TOKEN)\b/;

for (const [file, jobName, input, chainWriter] of workflows) {
  test(`${file} opts in from trusted main and keeps credentials out of read-only jobs`, () => {
    const { on, permissions, jobs } = load(readFileSync(join(root, '.github/workflows', `${file}.yml`), 'utf8'));
    assert.deepEqual(Object.keys(on), file.startsWith('deploy-') ? ['workflow_dispatch', 'workflow_call'] : ['workflow_dispatch']);
    assert.deepEqual(permissions, readOnly);
    assert.equal(on.workflow_dispatch.inputs[input].type, 'boolean');
    assert.equal(on.workflow_dispatch.inputs[input].default, false);
    const writer = jobs[jobName];
    assert.ok(writer.environment, 'protected write environment');
    assert.match(writer.if, /github\.repository == 'eco-incorp\/kitchen'/);
    assert.match(writer.if, /github\.ref == 'refs\/heads\/main'/);
    assert.match(writer.if, new RegExp(`\\binputs\\.${input}\\b`));
    assert.ok(writer.needs, 'write depends on successful read-only preflight');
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
    for (const [name, job] of Object.entries(jobs)) {
      if (job.permissions) assert.deepEqual(job.permissions, readOnly, name);
      for (const step of job.steps) {
        if (step.uses?.startsWith('actions/checkout@')) assert.equal(step.with['persist-credentials'], false, name);
      }
      if (name !== jobName) assert.doesNotMatch(JSON.stringify(job), signingOrPublishingSecret, name);
    }
  });
}
