const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { load } = require("js-yaml");

const workflow = load(readFileSync(join(__dirname, "../.github/workflows/update-kitchen-fee.yml"), "utf8"));
const { preflight, apply } = workflow.jobs;
const feeCommand = "node .github/scripts/update-kitchen-fee.mjs";
const signerSteps = [
  {
    condition: "${{ !startsWith(inputs.chain, 'solana-') }}",
    envName: "EVM_DEPLOYER_PRIVATE_KEY",
    secretName: "KITCHEN_FEE_EVM_DEPLOYER_PRIVATE_KEY",
    rpcKey: "${{ secrets.KITCHEN_FEE_APPLY_ALCHEMY_API_KEY }}",
    chain: "base-testnet",
  },
  {
    condition: "${{ startsWith(inputs.chain, 'solana-') }}",
    envName: "SOLANA_DEPLOYER_PRIVATE_KEY",
    secretName: "KITCHEN_FEE_SOLANA_DEPLOYER_PRIVATE_KEY",
    rpcKey: "${{ inputs.chain != 'solana-testnet' && secrets.KITCHEN_FEE_APPLY_ALCHEMY_API_KEY || '' }}",
    chain: "solana-devnet",
  },
];

test("fee apply needs explicit opt-in, passed preflight and environment approval", () => {
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  const input = workflow.on.workflow_dispatch.inputs.apply;
  assert.equal(input.type, "boolean");
  assert.equal(input.default, false);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(preflight.if, "github.repository == 'eco-incorp/kitchen' && github.ref == 'refs/heads/main' && github.event.repository.default_branch == 'main'");
  assert.equal(apply.if, `${preflight.if} && inputs.apply == true`);
  assert.equal(apply.needs, "preflight");
  assert.equal(preflight.environment, "kitchen-fee-preflight");
  assert.equal(apply.environment, "kitchen-fee-apply");
  assert.deepEqual(apply.concurrency, { group: "kitchen-production-writes", "cancel-in-progress": false });
});

test("fee apply validates release metadata before exposing the selected signer to the updater", () => {
  const { jobs, ...workflowSettings } = workflow;
  const { apply: writeJob, ...readOnlyJobs } = jobs;
  assert.deepEqual(
    JSON.stringify({ workflowSettings, readOnlyJobs }).match(/secrets\.\w+/g),
    ["secrets.KITCHEN_PREFLIGHT_ALCHEMY_API_KEY"],
  );
  const calls = writeJob.steps.filter(({ run }) => run?.includes(feeCommand));
  assert.deepEqual(writeJob.steps.slice(-2), calls.slice(1));
  assert.equal(calls.length, 3);
  const [prepare, ...updates] = calls;
  assert.equal(prepare.run, `${feeCommand} --prepare`);
  assert.equal(prepare.if, undefined);
  assert.deepEqual(prepare.env, {
    GH_TOKEN: "${{ github.token }}", KITCHEN_RELEASE_PUBLIC_KEY: "${{ vars.KITCHEN_RELEASE_PUBLIC_KEY }}",
    KITCHEN_AUTHENTICATED_RELEASE: "true",
  });
  const guard = writeJob.steps.find(step => step.env?.CHECKED_RELEASE);
  assert.ok(writeJob.steps.indexOf(guard) > writeJob.steps.indexOf(prepare));
  assert.ok(writeJob.steps.indexOf(guard) < writeJob.steps.indexOf(updates[0]));
  const { steps, ...applySettings } = writeJob;
  assert.doesNotMatch(JSON.stringify({ applySettings, steps: steps.slice(0, -2) }), /secrets\./);
  for (const [index, { condition, envName, secretName, rpcKey }] of signerSteps.entries()) {
    const step = updates[index];
    assert.equal(step.if, condition);
    assert.equal(step.shell, "bash");
    assert.deepEqual(step.env, {
      DRY_RUN: "false",
      KITCHEN_RELEASE_PUBLIC_KEY: "${{ vars.KITCHEN_RELEASE_PUBLIC_KEY }}",
      KITCHEN_AUTHENTICATED_RELEASE: "true",
      ...(envName === "EVM_DEPLOYER_PRIVATE_KEY"
        ? { APPROVED_EVM_FEE_OWNER: "${{ needs.preflight.outputs.evm_owner }}" }
        : { SOLANA_UPGRADE_AUTHORITY: "${{ inputs.solana_upgrade_authority }}" }),
      ALCHEMY_API_KEY: rpcKey,
      [envName]: `\${{ secrets.${secretName} }}`,
    });
  }
});

test("fee apply refuses release bytes changed after preflight", t => {
  const dir = mkdtempSync(join(tmpdir(), "kitchen-fee-binding-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "kitchen-release"));
  const artifact = join(dir, "kitchen-release", "addresses.json");
  const binding = (job) => {
    const { run } = job.steps.find(step => step.id === "release-binding");
    const output = join(dir, "output");
    writeFileSync(output, "");
    const result = spawnSync("/bin/bash", ["-eo", "pipefail", "-c", run], {
      cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: output }, timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(output, "utf8").trim().split("=")[1];
  };
  const check = (expected, actual) =>
    spawnSync("/bin/bash", ["-eo", "pipefail", "-c", apply.steps.find(step => step.env?.CHECKED_RELEASE).run], {
      cwd: dir, encoding: "utf8", env: { CHECKED_RELEASE: expected, APPLY_RELEASE: actual }, timeout: 5000,
    });
  writeFileSync(artifact, "fixture-addresses");
  const expected = binding(preflight);
  assert.equal(check(expected, binding(apply)).status, 0);
  assert.equal(check("", "").status, 1);
  writeFileSync(artifact, "changed-fixture-addresses");
  const mismatch = check(expected, binding(apply));
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /release changed since fee preflight/);
});

for (const { envName, secretName, chain } of signerSteps) {
  test(`${chain} fee apply stops before invoking the updater without its signer`, () => {
    const { run } = apply.steps.find(({ env }) => Object.hasOwn(env ?? {}, envName));
    const invoke = (signer) => spawnSync("/bin/bash", ["--noprofile", "--norc", "-e", "-c", `
      node() { printf '%s\\n' "$DRY_RUN" "$@"; }
      ${run}
    `], {
      env: { PATH: "/nonexistent", CHAIN: chain, DRY_RUN: "false", ALCHEMY_API_KEY: "offline-rpc-key", [envName]: signer },
      encoding: "utf8",
      timeout: 5000,
    });
    for (const signer of ["", " \t\n"]) {
      const result = invoke(signer);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.includes(secretName), result.stderr);
    }
    const result = invoke("offline-signer-placeholder");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "false\n.github/scripts/update-kitchen-fee.mjs\n");
    assert.equal(result.stderr, "");
  });
}
