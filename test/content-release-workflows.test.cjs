const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { load } = require('js-yaml');

for (const target of ['evm', 'svm']) {
  test(`Kitchen ${target.toUpperCase()} release requires a protected publish opt-in`, () => {
    const file = join(__dirname, `../.github/workflows/release-kitchen-${target}.yml`);
    const text = readFileSync(file, 'utf8');
    const workflow = load(text);
    assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
    assert.equal(workflow.on.workflow_dispatch.inputs.baseline.required, true);
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.deepEqual(workflow.on.workflow_dispatch.inputs.publish, {
      description: 'Publish the tagged GitHub Release and GitHub Packages mirror',
      type: 'boolean',
      default: false,
    });
    assert.doesNotMatch(text, /upload-artifact|download-artifact|secrets\.GITHUB_TOKEN/);
    assert.doesNotMatch(JSON.stringify(workflow.jobs.preflight), /secrets\.|"environment"|kitchen-release-publish\.mjs/);

    const publish = workflow.jobs.publish;
    assert.equal(publish.needs, 'preflight');
    assert.equal(publish.environment, 'release-deploy');
    assert.deepEqual(publish.permissions, { actions: 'read', contents: 'write', packages: 'write' });
    assert.equal(publish.concurrency['cancel-in-progress'], false);
    // GitHub "Latest" is repo-wide, so EVM and SVM promotions never overlap.
    assert.equal(publish.concurrency.group, 'kitchen-release');
    assert.match(publish.if, /github\.event_name == 'workflow_dispatch'/);
    assert.match(publish.if, /github\.repository == 'eco-incorp\/kitchen'/);
    assert.match(publish.if, /inputs\.publish && !inputs\.plan_only/);
    assert.match(publish.if, /github\.ref == 'refs\/heads\/main'/);
    // Only EVM publishes from a maintenance branch; the scripts recheck the exact `<major>.<minor>.x` shape.
    assert.equal(publish.if.includes("startsWith(github.ref, 'refs/heads/releases/kitchen-evm/')"), target === 'evm');
    assert.doesNotMatch(publish.if, /releases\/kitchen-svm/);
    assert.match(publish.if, /github\.event\.repository\.default_branch == 'main'/);
    assert.match(publish.if, /needs\.preflight\.outputs\.version != ''/);
    const approval = publish.steps.find(step => step.run?.includes('kitchen-write-approval.mjs'));
    assert.equal(approval.run, `node .github/scripts/kitchen-write-approval.mjs ${target === 'evm' ? '--evm-line ' : ''}release-deploy`);
    const gate = publish.steps[0];
    assert.deepEqual(workflow.jobs.preflight.steps[0], gate);
    const accepts = ref => spawnSync('bash', ['-eo', 'pipefail', '-c', gate.run], {
      env: { PATH: process.env.PATH, GITHUB_REF: ref, DEFAULT_BRANCH: 'main' },
    }).status === 0;
    assert.ok(accepts('refs/heads/main'));
    assert.equal(accepts('refs/heads/releases/kitchen-evm/1.5.x'), target === 'evm');
    for (const ref of ['refs/heads/topic', 'refs/heads/releases/kitchen-evm/1.5', 'refs/heads/releases/kitchen-evm/01.5.x',
      'refs/heads/releases/kitchen-evm/1.5.x/extra', 'refs/heads/releases/kitchen-svm/1.1.x', 'refs/tags/kitchen-evm-v1.5.0']) {
      assert.ok(!accepts(ref), ref);
    }
    assert.equal(approval.env.GH_TOKEN, '${{ github.token }}');
    assert.doesNotMatch(JSON.stringify(publish.steps.slice(0, -1)), /secrets\./);
    const finalStep = publish.steps.at(-1);
    assert.equal(finalStep.env.GH_TOKEN, '${{ github.token }}');
    assert.doesNotMatch(JSON.stringify(publish), /secrets\./);
    assert.match(publish.steps.at(-1).run, /kitchen-release-publish\.mjs/);

    const { steps, env, permissions } = workflow.jobs.preflight;
    assert.equal(permissions, undefined);
    assert.equal(env.RELEASE_PACKAGE, `kitchen-${target}`);
    const checkout = steps.find(step => step.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout.with['fetch-depth'], 0);
    assert.equal(checkout.with['persist-credentials'], false);
    const install = steps.find(step => step.run?.startsWith('npm ci '));
    assert.equal(install.run, 'npm ci --ignore-scripts --no-audit --no-fund');
    assert.ok(publish.steps.includes(install));
    const planner = steps.findIndex(step => step.id === 'plan');
    const build = steps.findIndex(step => step.run?.includes(' assemble '));
    assert.ok(planner >= 0 && planner < build);
    assert.match(steps[planner].run, /kitchen-release-preflight\.mjs plan "\$BASELINE"/);
    assert.match(steps[build].if, /!inputs\.plan_only && steps\.plan\.outputs\.version != ''/);
    assert.match(steps[build].if, /!inputs\.publish \|\| github\.job == 'publish'/);
    assert.deepEqual(publish.steps.find(step => step.run?.includes(' assemble ')), steps[build]);
    if (target === 'evm') {
      assert.equal(env.FOUNDRY_VERSION, 'v1.5.1');
      assert.match(steps[build].run, /generate-kitchen-pot-profile\.mjs --check/);
      assert.match(steps[build].run, /v12-evm-abis\.mjs out/);
      assert.match(steps[build].run, /^forge test$/m);
      assert.match(steps[build].run, /forge test --isolate --match-contract '\^KitchenCreate3LifecycleTest\$'/);
    } else {
      assert.equal(env.RUST_VERSION, '1.89.0');
      assert.equal(env.CLI_RUST_VERSION, '1.100.0');
      const installCli = steps.find(step => step.run?.includes('anchor-cli@$ANCHOR'));
      assert.match(installCli.run, /cargo "\+\$CLI_RUST_VERSION" install --locked --force "anchor-cli@\$ANCHOR"/);
      assert.match(installCli.run, /cargo "\+\$CLI_RUST_VERSION" install --locked --force "solana-verify@\$SOLANA_VERIFY_VERSION"/);
      assert.equal(env.SOLANA_VERSION, 'v3.1.14');
      assert.equal(env.SOLANA_VERIFY_VERSION, '0.5.2');
      assert.equal(env.VERIFY_IMAGE, 'solanafoundation/solana-verifiable-build@sha256:f6b78c98ddb1774af9cf1b5ca00ccff4dac002eded106b4d44560c2c6be4188d');
      assert.match(steps[build].run, /cargo build-sbf --sbf-out-dir "\$SBF" -- --locked/);
      assert.doesNotMatch(steps[build].run, /--manifest-path|--library-name/, 'workspace builds, as the released executables were built');
      assert.match(steps[build].run, /anchor idl build .* -- --locked/);
      assert.match(steps[build].run, /solana-verify build "\$EXPORT" --base-image "\$VERIFY_IMAGE" 2>&1/);
      assert.match(steps[build].run, /cp "\$VERIFIED_SBF" target\/deploy\/kitchen\.so\n\s*cargo test --locked -p kitchen\n\s*cmp "\$VERIFIED_SBF" target\/deploy\/kitchen\.so/);
    }
  });
}
