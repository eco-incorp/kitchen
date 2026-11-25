const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { load } = require('js-yaml');

for (const target of ['evm', 'svm']) {
  test(`Kitchen ${target.toUpperCase()} release dispatch can only preflight`, () => {
    const file = join(__dirname, `../.github/workflows/release-kitchen-${target}.yml`);
    const text = readFileSync(file, 'utf8');
    const workflow = load(text);
    assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
    assert.equal(workflow.on.workflow_dispatch.inputs.baseline.required, true);
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.doesNotMatch(text, /secrets\.|\b(?:environment|token):|:\s*write\b|upload-artifact|semantic-release-action|git\s+(?:tag|push)\b|npm\s+publish|gh\s+release/);

    const { steps, env, permissions } = workflow.jobs.preflight;
    assert.equal(permissions, undefined);
    assert.equal(env.RELEASE_PACKAGE, `kitchen-${target}`);
    const checkout = steps.find(step => step.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout.with['fetch-depth'], 0);
    assert.equal(checkout.with['persist-credentials'], false);
    const planner = steps.findIndex(step => step.id === 'plan');
    const build = steps.findIndex(step => step.run?.includes(' assemble '));
    assert.ok(planner >= 0 && planner < build);
    assert.match(steps[planner].run, /kitchen-release-preflight\.mjs plan "\$BASELINE"/);
    assert.match(steps[build].if, /!inputs\.plan_only && steps\.plan\.outputs\.version != ''/);
    if (target === 'evm') {
      assert.equal(env.FOUNDRY_VERSION, 'v1.5.1');
      assert.match(steps[build].run, /generate-kitchen-pot-profile\.mjs --check/);
      assert.match(steps[build].run, /v12-evm-abis\.mjs out/);
      assert.match(steps[build].run, /^forge test$/m);
      assert.match(steps[build].run, /forge test --isolate --match-contract '\^KitchenCreate3LifecycleTest\$'/);
    } else {
      assert.equal(env.RUST_VERSION, '1.89.0');
      assert.equal(env.SOLANA_VERSION, 'v3.1.14');
      assert.equal(env.SOLANA_VERIFY_VERSION, '0.5.2');
      assert.equal(env.VERIFY_IMAGE, 'solanafoundation/solana-verifiable-build@sha256:f6b78c98ddb1774af9cf1b5ca00ccff4dac002eded106b4d44560c2c6be4188d');
      assert.match(steps[build].run, /cargo build-sbf .* -- --locked/);
      assert.match(steps[build].run, /anchor idl build .* -- --locked/);
      assert.match(steps[build].run, /solana-verify build "\$EXPORT" --base-image "\$VERIFY_IMAGE" --library-name kitchen/);
      assert.match(steps[build].run, /cp "\$VERIFIED_SBF" target\/deploy\/kitchen\.so\n\s*cargo test --locked -p kitchen\n\s*cmp "\$VERIFIED_SBF" target\/deploy\/kitchen\.so/);
    }
  });
}
