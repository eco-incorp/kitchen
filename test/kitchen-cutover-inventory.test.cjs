const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, writeFileSync, rmSync, symlinkSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");

const address = (digit) => `0x${digit.repeat(40)}`;
const hash = (digit) => `0x${digit.repeat(64)}`;
const timestamp = "2026-10-27T12:00:00Z";
const categories = ["services", "direct-callers", "counterfactuals", "native", "erc20", "allowances", "deployments", "signed", "queued", "inflight", "retry", "withdraw", "refund", "artifacts"];
const dependencies = categories.slice(3, -1);
const approval = (scope) => ({ by: "fixture-reviewer", at: timestamp, decision: "approved", scope, evidence: ["snapshot"] });

// Synthetic model only. These addresses, balances and approvals are not chain observations.
function fixture() {
  const binding = {
    release: "fixture-old-release", compiler: "fixture-compiler", wasmSha256: "a".repeat(64),
    isa: "fixture-isa", engine: address("3"), engineCodeHash: hash("4"), router: address("5"),
    routerCodeHash: hash("c"), routerPolicy: "fixed", potCodeHash: hash("6"), profile: "fixture-profile", wire: "fixture-wire", storage: "fixture-storage",
  };
  return {
    schemaVersion: 1,
    environment: "synthetic-test-only",
    evidence: [{ id: "snapshot", source: "fixture://synthetic-snapshot", sha256: "a".repeat(64), collectedBy: "fixture-collector", collectedAt: timestamp, scope: "synthetic chain 1 at block 100; all categories" }],
    chains: [{ chainId: "1", kitchen: address("1"), blockNumber: "100", blockHash: hash("2"), evidence: ["snapshot"] }],
    completeness: { status: "attested", by: "fixture-reviewer", at: timestamp, evidence: ["snapshot"], blindSpots: [] },
    coverage: categories.map((category) => ({ chainId: "1", category, status: "complete", evidence: ["snapshot"] })),
    services: [{ id: "old-service", chainId: "1", pot: address("7"), owner: address("8"), salt: hash("9"), kind: "private-fixed", status: "deployed", binding, baseline: { chainId: "1", pot: address("7"), owner: address("8"), salt: hash("9"), kind: "private-fixed", binding: structuredClone(binding), evidence: ["snapshot"] }, evidence: ["snapshot"] }],
    callers: [{ id: "old-automation", chainId: "1", classification: "stale-create2", resolution: "paused", serviceIds: ["old-service"], evidence: ["snapshot"], resolutionEvidence: ["snapshot"], approval: approval("old-automation") }],
    counterfactuals: [{ id: "old-prediction", chainId: "1", address: address("a"), owner: address("8"), salt: hash("b"), kind: "private-fixed", scheme: "create2", status: "undeployed", evidence: ["snapshot"], dependencies: Object.fromEntries(dependencies.map((category) => [category, { state: "none", evidence: ["snapshot"] }])), resolution: { type: "no-exposure", evidence: ["snapshot"] } }],
  };
}

async function verify(input) {
  const { verifyInventory } = await import("../.github/scripts/kitchen-cutover-inventory.mjs");
  return verifyInventory(input);
}

function has(result, code, path) {
  assert.equal(result.inventoryModelSafe, false);
  assert.equal(result.rolloutReady, false);
  assert.ok(result.blockers.some((entry) => entry.code === code && (!path || entry.path === path)), JSON.stringify(result));
}

test("complete synthetic model retains old bindings without claiming live completeness or rollout readiness", async () => {
  const input = fixture();
  const before = structuredClone(input);
  const result = await verify(input);
  assert.equal(result.modelValid, true);
  assert.equal(result.inventoryModelSafe, true);
  assert.equal(result.liveCompletenessVerified, false);
  assert.equal(result.rolloutReady, false);
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.counts, { chains: 1, services: 1, callers: 1, counterfactuals: 1 });
  assert.deepEqual(input, before);
});

test("malformed roots, unknown fields and omitted evidence fail closed", async () => {
  for (const input of [null, [], {}, "inventory"]) has(await verify(input), "SCHEMA");
  const unknown = fixture();
  unknown.autoDeploy = true;
  has(await verify(unknown), "SCHEMA", "$.autoDeploy");
  const missing = fixture();
  delete missing.services[0].evidence;
  has(await verify(missing), "EVIDENCE", "$.services[0].evidence");
  const dangling = fixture();
  dangling.chains[0].evidence = ["not-collected"];
  has(await verify(dangling), "EVIDENCE");
});

test("unattested, partial, omitted and duplicated coverage never imply zero exposure", async () => {
  for (const mutate of [
    (x) => { x.completeness.status = "unknown"; },
    (x) => { x.completeness.blindSpots = ["offline callers not identified"]; },
    (x) => { x.coverage.pop(); },
    (x) => { x.coverage[0].status = "partial"; },
    (x) => { x.coverage.push(structuredClone(x.coverage[0])); },
    (x) => { x.chains = []; },
  ]) {
    const input = fixture();
    mutate(input);
    assert.equal((await verify(input)).inventoryModelSafe, false);
  }
});

test("provenance rejects malformed hashes, timestamps, duplicate IDs and unknown chains", async () => {
  for (const mutate of [
    (x) => { x.evidence[0].sha256 = "unknown"; },
    (x) => { x.evidence[0].collectedAt = "yesterday"; },
    (x) => { x.evidence[0].collectedBy = ""; },
    (x) => { x.evidence.push(structuredClone(x.evidence[0])); },
    (x) => { x.services[0].chainId = "2"; },
    (x) => { x.callers[0].serviceIds = ["missing-service"]; },
  ]) {
    const input = fixture();
    mutate(input);
    assert.equal((await verify(input)).inventoryModelSafe, false);
  }
});

test("evidence and WASM provenance refuse zero placeholders and empty-content SHA-256 digests", async () => {
  for (const value of ["", "0".repeat(64), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"]) {
    const input = fixture();
    input.evidence[0].sha256 = value;
    input.services[0].binding.wasmSha256 = input.services[0].baseline.binding.wasmSha256 = value;
    const result = await verify(input);
    for (const path of ["$.evidence[0].sha256", "$.services[0].binding.wasmSha256", "$.services[0].baseline.binding.wasmSha256"]) {
      has(result, "SCHEMA", path);
    }
  }
});

test("a persisted service cannot identify its Kitchen as its Pot even when the baseline agrees", async () => {
  const input = fixture();
  input.services[0].pot = input.services[0].baseline.pot = input.chains[0].kitchen.toUpperCase().replace("0X", "0x");
  has(await verify(input), "SCHEMA", "$.services[0].pot");
});

test("existing service disappearance, artifact ambiguity and implicit repinning block the model", async () => {
  for (const mutate of [
    (x) => { x.services[0].status = "missing"; },
    (x) => { delete x.services[0].binding.compiler; },
    (x) => { x.services[0].binding.engine = address("f"); },
    (x) => { x.services[0].binding.routerPolicy = "dynamic"; },
    (x) => { x.services[0].binding.wasmSha256 = "unknown"; },
    (x) => { delete x.services[0].baseline.evidence; },
    (x) => { delete x.services[0].binding.routerCodeHash; },
    (x) => { x.services[0].owner = address("0"); },
    (x) => { x.services[0].pot = address("f"); },
    (x) => { x.services[0].binding.routerPolicy = "dynamic"; x.services[0].baseline.binding.routerPolicy = "dynamic"; },
  ]) {
    const input = fixture();
    mutate(input);
    assert.equal((await verify(input)).inventoryModelSafe, false);
  }
});

test("deployed engine, Router and Pot bindings reject zero and empty-code hashes, including approved baselines", async () => {
  for (const field of ["engineCodeHash", "routerCodeHash", "potCodeHash"]) {
    for (const value of [
      hash("0"),
      "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470",
      "0xC5D2460186F7233C927E7DB2DCC703C0E500B653CA82273B7BFAD8045D85A470",
    ]) {
      const input = fixture();
      input.services[0].binding[field] = input.services[0].baseline.binding[field] = value;
      const result = await verify(input);
      has(result, "SCHEMA", `$.services[0].binding.${field}`);
      has(result, "SCHEMA", `$.services[0].baseline.binding.${field}`);
    }
  }
});

test("Shared and dynamic Private service bindings remain usable with their original Router policy", async () => {
  for (const [kind, owner, routerPolicy] of [
    ["shared", address("0"), "fixed"],
    ["private-dynamic", address("8"), "dynamic"],
  ]) {
    const input = fixture();
    const service = input.services[0];
    service.kind = service.baseline.kind = kind;
    service.owner = service.baseline.owner = owner;
    service.binding.routerPolicy = service.baseline.binding.routerPolicy = routerPolicy;
    assert.equal((await verify(input)).inventoryModelSafe, true);
  }
});

test("stale callers need actual pause or update evidence and scoped manual approval", async () => {
  for (const resolution of ["paused", "updated"]) {
    const input = fixture();
    input.callers[0].resolution = resolution;
    assert.equal((await verify(input)).inventoryModelSafe, true);
    input.callers[0].resolutionEvidence = [];
    has(await verify(input), "EVIDENCE");
  }
  for (const mutate of [
    (x) => { x.callers[0].resolution = "unchanged"; },
    (x) => { delete x.callers[0].approval; },
    (x) => { x.callers[0].approval.scope = "different-caller"; },
    (x) => { x.callers[0].classification = "unknown"; },
  ]) {
    const input = fixture();
    mutate(input);
    assert.equal((await verify(input)).inventoryModelSafe, false);
  }
  const existingOnly = fixture();
  existingOnly.callers[0] = { id: "old-automation", chainId: "1", classification: "existing-pot-only", resolution: "unchanged", serviceIds: ["old-service"], evidence: ["snapshot"] };
  assert.equal((await verify(existingOnly)).inventoryModelSafe, true);
});

test("every money and work dependency blocks unknown or unapproved exposure", async () => {
  for (const category of dependencies) {
    const input = fixture();
    const entry = input.counterfactuals[0];
    delete entry.dependencies[category];
    has(await verify(input), "SCHEMA");
    entry.dependencies[category] = { state: "unknown", evidence: ["snapshot"] };
    has(await verify(input), "UNKNOWN_EXPOSURE");
    entry.dependencies[category] = { state: "present", evidence: ["snapshot"] };
    has(await verify(input), "UNRESOLVED_EXPOSURE");
    entry.resolution = { type: "approved-recovery", evidence: ["snapshot"], approval: approval("old-prediction") };
    assert.equal((await verify(input)).inventoryModelSafe, true);
    entry.dependencies[category].state = "unknown";
    has(await verify(input), "UNKNOWN_EXPOSURE");
    entry.dependencies[category].state = "present";
    entry.resolution.type = "resolved";
    assert.equal((await verify(input)).inventoryModelSafe, true);
    delete entry.resolution.approval;
    has(await verify(input), "APPROVAL");
  }
});

test("counterfactual identity and existing Pot collisions cannot hide in distinct record IDs", async () => {
  const input = fixture();
  input.counterfactuals[0].address = input.services[0].pot;
  has(await verify(input), "IDENTITY_CONFLICT");
  input.counterfactuals[0].address = address("a");
  const duplicate = structuredClone(input.counterfactuals[0]);
  duplicate.id = "alias";
  duplicate.address = duplicate.address.toUpperCase().replace("0X", "0x");
  input.counterfactuals.push(duplicate);
  has(await verify(input), "IDENTITY_CONFLICT");
});

test("unknown nested fields, malformed approvals and missing per-dependency evidence remain blockers", async () => {
  for (const mutate of [
    (x) => { x.counterfactuals[0].dependencies.native.balance = "0"; },
    (x) => { x.counterfactuals[0].dependencies.native.evidence = []; },
    (x) => { x.counterfactuals[0].address = "unknown"; },
    (x) => { x.callers[0].approval.decision = "pending"; },
    (x) => { x.callers[0].approval.by = ""; },
    (x) => { x.callers[0].approval.at = "2026-02-30T12:00:00Z"; },
    (x) => { x.callers[0].approval.evidence = []; },
  ]) {
    const input = fixture();
    mutate(input);
    assert.equal((await verify(input)).inventoryModelSafe, false);
  }
});

test("CLI parses real files, emits JSON blockers and exits nonzero for unsafe or unreadable input", () => {
  const directory = mkdtempSync(join(tmpdir(), "kitchen-inventory-"));
  const script = resolve(__dirname, "../.github/scripts/kitchen-cutover-inventory.mjs");
  const input = join(directory, "inventory.json");
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 5000 });
  const linked = join(directory, "inventory.mjs");
  symlinkSync(script, linked);
  try {
    writeFileSync(input, JSON.stringify(fixture()));
    let result = run(input);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).rolloutReady, false);
    writeFileSync(input, JSON.stringify({}));
    result = run(input);
    assert.equal(result.status, 1);
    has(JSON.parse(result.stdout), "SCHEMA");
    for (const flags of [[], ["--preserve-symlinks-main"]]) {
      const symlinked = spawnSync(process.execPath, [...flags, linked, input], { encoding: "utf8", timeout: 5000 });
      assert.equal(symlinked.status, 1, symlinked.stderr);
      has(JSON.parse(symlinked.stdout), "SCHEMA");
    }
    writeFileSync(input, "{");
    for (const args of [[input], [join(directory, "missing.json")], [], [input, "--deploy"]]) {
      result = run(...args);
      assert.equal(result.status, 1);
      has(JSON.parse(result.stdout), "INPUT");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
