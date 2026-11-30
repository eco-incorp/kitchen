const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { load, JSON_SCHEMA } = require('js-yaml');
const workflow = load(readFileSync(`${__dirname}/../.github/workflows/deploy-kitchen-evm.yml`, 'utf8'), { schema: JSON_SCHEMA });
const chains = require('../.github/chains.json').evm;

test('unsigned deployment is the default and every registered EVM network is reachable', () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.apply.default, false);
  assert.equal(workflow.on.workflow_dispatch.inputs.dry_run.default, false);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.chain.options.toSorted(), Object.keys(chains).toSorted());
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.doesNotMatch(JSON.stringify(workflow.jobs.preflight), /PRIVATE_KEY|DEPLOY_RECORD_TOKEN/);
});

test('chain and release writes keep signer and job token scoped to the approved default-main apply', () => {
  const { apply } = workflow.jobs;
  assert.deepEqual(apply.needs, ['modes', 'preflight']);
  for (const guard of ["github.repository == 'eco-incorp/kitchen'", "github.ref == 'refs/heads/main'", "github.event.repository.default_branch == 'main'", "github.event_name == 'workflow_dispatch'", 'inputs.apply == true', 'inputs.dry_run == false']) {
    assert.ok(apply.if.includes(guard), guard);
  }
  assert.doesNotMatch(apply.if, /pot_hash_change_acknowledged/);
  assert.deepEqual(apply.concurrency, { group: 'kitchen-production-writes', 'cancel-in-progress': false });
  assert.equal(apply.environment, 'release-deploy');
  assert.deepEqual(apply.permissions, { actions: 'read', contents: 'write' });
  const signed = apply.steps.find(step => step.env?.EVM_DEPLOYER_PRIVATE_KEY);
  const record = apply.steps.find(step => step.run?.includes('--publish-record'));
  assert.deepEqual(
    apply.steps.flatMap(step => Object.keys(step.env ?? {}).filter(name => name.endsWith('_PRIVATE_KEY'))),
    ['EVM_DEPLOYER_PRIVATE_KEY'],
  );
  assert.equal(signed.env.EVM_DEPLOYER_PRIVATE_KEY, "${{ !inputs.record_only && secrets.EVM_DEPLOYER_PRIVATE_KEY || '' }}");
  assert.match(signed.run, /--apply/);
  assert.match(record.run, /--publish-record/);
  assert.equal(record.env.GH_TOKEN, '${{ github.token }}');
  assert.ok(!record.env.EVM_DEPLOYER_PRIVATE_KEY);
  assert.match(signed.env.EXPECTED_DEPLOY_BINDING, /needs.preflight.outputs.release_binding/);
  assert.match(signed.env.EXPECTED_REHEARSAL_BINDING, /needs.preflight.outputs.plan/);
  const setup = apply.steps.find(step => /npm ci/.test(step.run ?? ''));
  assert.ok(setup && !setup.env);
});
