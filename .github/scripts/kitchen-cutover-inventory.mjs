import { readFileSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const dependencies = ["native", "erc20", "allowances", "deployments", "signed", "queued", "inflight", "retry", "withdraw", "refund"];
const categories = ["services", "direct-callers", "counterfactuals", ...dependencies, "artifacts"];
const identityKeys = ["chainId", "pot", "owner", "salt", "kind"];
const bindingKeys = ["release", "compiler", "wasmSha256", "isa", "engine", "engineCodeHash", "router", "routerCodeHash", "routerPolicy", "potCodeHash", "profile", "wire", "storage"];
const zeroAddress = `0x${"0".repeat(40)}`;

function report(blockers, counts = { chains: 0, services: 0, callers: 0, counterfactuals: 0 }) {
  return {
    modelValid: !blockers.some(({ code }) => code === "SCHEMA" || code === "INPUT"),
    inventoryModelSafe: blockers.length === 0,
    liveCompletenessVerified: false,
    rolloutReady: false,
    counts,
    blockers,
  };
}

// This checks assertions in supplied evidence, never the source's truth or live completeness.
export function verifyInventory(input) {
  const blockers = [];
  const block = (code, path, message) => blockers.push({ code, path, message });
  const schema = (path, message) => block("SCHEMA", path, message);
  function object(value, path, required, optional = []) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      schema(path, "Expected an object");
      return {};
    }
    for (const key of required) {
      if (!Object.hasOwn(value, key)) schema(`${path}.${key}`, "Required field missing");
    }
    for (const key of Object.keys(value)) {
      if (!required.includes(key) && !optional.includes(key)) schema(`${path}.${key}`, "Unknown field");
    }
    return value;
  }
  function array(value, path, nonempty = false) {
    if (!Array.isArray(value)) {
      schema(path, "Expected an array");
      return [];
    }
    if (nonempty && value.length === 0) schema(path, "At least one entry required");
    return value;
  }
  function text(value, path) {
    if (typeof value !== "string" || !value.trim() || /^(unknown|tbd|todo|unverified)$/i.test(value.trim())) {
      schema(path, "Expected a nonempty, known string");
    }
  }
  function pattern(value, path, expression, label) {
    if (typeof value !== "string" || !expression.test(value)) schema(path, `Expected ${label}`);
  }
  function choice(value, path, values) {
    if (!values.includes(value)) schema(path, `Expected one of: ${values.join(", ")}`);
  }
  function timestamp(value, path) {
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) ||
        !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== (value.includes(".") ? value : value.replace("Z", ".000Z"))) {
      schema(path, "Expected a valid UTC ISO timestamp");
    }
  }
  function address(value, path, allowZero = false) {
    pattern(value, path, /^0x[0-9a-fA-F]{40}$/, "an EVM address");
    if (!allowZero && value === zeroAddress) schema(path, "Zero address not allowed");
  }
  const hash = (value, path) => pattern(value, path, /^0x[0-9a-fA-F]{64}$/, "a 32-byte hex hash");
  const sha256 = (value, path) => {
    pattern(value, path, /^[0-9a-f]{64}$/, "a lowercase SHA-256 digest without 0x");
    if (value === "0".repeat(64) || value === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855") {
      schema(path, "Artifact evidence must be nonempty; zero placeholders and the empty-content digest are not evidence");
    }
  };
  const decimal = (value, path, positive = false) => pattern(value, path, positive ? /^[1-9][0-9]*$/ : /^(0|[1-9][0-9]*)$/, "a canonical decimal string");
  const root = object(input, "$", ["schemaVersion", "environment", "evidence", "chains", "completeness", "coverage", "services", "callers", "counterfactuals"]);
  if (root.schemaVersion !== 1) schema("$.schemaVersion", "Only schema version 1 is supported");
  text(root.environment, "$.environment");

  const evidenceIds = new Set();
  array(root.evidence, "$.evidence", true).forEach((value, index) => {
    const path = `$.evidence[${index}]`;
    const entry = object(value, path, ["id", "source", "sha256", "collectedBy", "collectedAt", "scope"]);
    for (const key of ["id", "source", "collectedBy", "scope"]) text(entry[key], `${path}.${key}`);
    sha256(entry.sha256, `${path}.sha256`);
    timestamp(entry.collectedAt, `${path}.collectedAt`);
    if (evidenceIds.has(entry.id)) schema(`${path}.id`, "Duplicate evidence ID");
    evidenceIds.add(entry.id);
  });
  function refs(value, path) {
    if (!Array.isArray(value) || value.length === 0) {
      block("EVIDENCE", path, "Nonempty evidence references required; absence does not mean zero exposure");
      return;
    }
    const seen = new Set();
    for (const id of value) {
      if (typeof id !== "string" || !evidenceIds.has(id) || seen.has(id)) {
        block("EVIDENCE", path, "Unknown or duplicate evidence reference");
      }
      seen.add(id);
    }
  }
  function approval(value, path, scope) {
    if (!value) block("APPROVAL", path, "Manual resolution approval required");
    const entry = object(value, path, ["by", "at", "decision", "scope", "evidence"]);
    text(entry.by, `${path}.by`);
    timestamp(entry.at, `${path}.at`);
    refs(entry.evidence, `${path}.evidence`);
    if (entry.decision !== "approved" || entry.scope !== scope) {
      block("APPROVAL", path, "Approval must explicitly approve this record ID");
    }
  }

  const chains = array(root.chains, "$.chains", true);
  const chainIds = new Set();
  chains.forEach((value, index) => {
    const path = `$.chains[${index}]`;
    const entry = object(value, path, ["chainId", "kitchen", "blockNumber", "blockHash", "evidence"]);
    decimal(entry.chainId, `${path}.chainId`, true);
    decimal(entry.blockNumber, `${path}.blockNumber`);
    address(entry.kitchen, `${path}.kitchen`);
    hash(entry.blockHash, `${path}.blockHash`);
    refs(entry.evidence, `${path}.evidence`);
    if (chainIds.has(entry.chainId)) schema(`${path}.chainId`, "Duplicate chain scope");
    chainIds.add(entry.chainId);
  });
  function chain(value, path) {
    if (!chainIds.has(value)) schema(path, "Chain is outside the declared inventory scope");
  }
  const completeness = object(root.completeness, "$.completeness", ["status", "by", "at", "evidence", "blindSpots"]);
  text(completeness.by, "$.completeness.by");
  timestamp(completeness.at, "$.completeness.at");
  refs(completeness.evidence, "$.completeness.evidence");
  const blindSpots = array(completeness.blindSpots, "$.completeness.blindSpots");
  blindSpots.forEach((value, index) => text(value, `$.completeness.blindSpots[${index}]`));
  if (completeness.status !== "attested" || blindSpots.length > 0) {
    block("INCOMPLETE", "$.completeness", "A named scope-completeness attestation with no unresolved blind spots is required");
  }
  const covered = new Set();
  array(root.coverage, "$.coverage").forEach((value, index) => {
    const path = `$.coverage[${index}]`;
    const entry = object(value, path, ["chainId", "category", "status", "evidence"]);
    chain(entry.chainId, `${path}.chainId`);
    choice(entry.category, `${path}.category`, categories);
    refs(entry.evidence, `${path}.evidence`);
    const key = `${entry.chainId}:${entry.category}`;
    if (covered.has(key)) schema(path, "Duplicate coverage row");
    covered.add(key);
    if (entry.status !== "complete") block("INCOMPLETE", path, "Partial or unknown collection blocks the inventory");
  });
  for (const chainId of chainIds) {
    for (const category of categories) {
      if (!covered.has(`${chainId}:${category}`)) block("INCOMPLETE", "$.coverage", `Missing ${category} coverage for chain ${chainId}`);
    }
  }

  const recordIds = new Set();
  function record(value, path, required, optional = []) {
    const entry = object(value, path, ["id", "chainId", "evidence", ...required], optional);
    text(entry.id, `${path}.id`);
    if (recordIds.has(entry.id)) schema(`${path}.id`, "Duplicate inventory record ID");
    recordIds.add(entry.id);
    chain(entry.chainId, `${path}.chainId`);
    refs(entry.evidence, `${path}.evidence`);
    return entry;
  }
  function identity(entry, path, addressField = "pot") {
    chain(entry.chainId, `${path}.chainId`);
    address(entry[addressField], `${path}.${addressField}`);
    address(entry.owner, `${path}.owner`, true);
    hash(entry.salt, `${path}.salt`);
    choice(entry.kind, `${path}.kind`, ["private-dynamic", "private-fixed", "shared"]);
    if ((entry.kind === "shared") !== (entry.owner === zeroAddress)) schema(`${path}.owner`, "Only Shared Pots have zero owner");
  }
  function binding(value, path, kind) {
    const entry = object(value, path, bindingKeys);
    for (const key of ["release", "compiler", "isa", "profile", "wire", "storage"]) text(entry[key], `${path}.${key}`);
    sha256(entry.wasmSha256, `${path}.wasmSha256`);
    for (const key of ["engine", "router"]) address(entry[key], `${path}.${key}`);
    for (const key of ["engineCodeHash", "routerCodeHash", "potCodeHash"]) {
      hash(entry[key], `${path}.${key}`);
      if (/^0x0{64}$/i.test(entry[key]) ||
          (typeof entry[key] === "string" && entry[key].toLowerCase() === "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470")) {
        schema(`${path}.${key}`, "Deployed code hash must not be zero or the empty-code hash");
      }
    }
    if (entry.routerPolicy !== (kind === "private-dynamic" ? "dynamic" : "fixed")) {
      schema(`${path}.routerPolicy`, "Router policy must match the persisted Pot kind");
    }
  }
  const services = array(root.services, "$.services");
  const serviceIds = new Map();
  const occupied = new Map();
  const addressKey = (chainId, value) => `${chainId}:${typeof value === "string" ? value.toLowerCase() : "invalid"}`;
  services.forEach((value, index) => {
    const path = `$.services[${index}]`;
    const entry = record(value, path, ["pot", "owner", "salt", "kind", "status", "binding", "baseline"]);
    identity(entry, path);
    binding(entry.binding, `${path}.binding`, entry.kind);
    const baseline = object(entry.baseline, `${path}.baseline`, [...identityKeys, "binding", "evidence"]);
    refs(baseline.evidence, `${path}.baseline.evidence`);
    identity(baseline, `${path}.baseline`);
    const chain = chains.find((chain) => chain?.chainId === entry.chainId);
    if (typeof entry.pot === "string" && typeof chain?.kitchen === "string" && entry.pot.toLowerCase() === chain.kitchen.toLowerCase()) {
      schema(`${path}.pot`, "A service Pot must not be its Kitchen");
    }
    binding(baseline.binding, `${path}.baseline.binding`, baseline.kind);
    if (identityKeys.some((key) => entry[key] !== baseline[key]) || !isDeepStrictEqual(entry.binding, baseline.binding)) {
      block("BINDING_CHANGED", path, "Existing service identity and artifacts must retain their approved baseline; no implicit repinning");
    }
    if (entry.status !== "deployed") block("MISSING_POT", `${path}.status`, "Expected deployed Pot must exist; do not derive or deploy a replacement");
    const key = addressKey(entry.chainId, entry.pot);
    const previous = occupied.get(key);
    const fingerprint = { owner: entry.owner, salt: entry.salt, kind: entry.kind, binding: entry.binding };
    if (previous && !isDeepStrictEqual(previous, fingerprint)) block("IDENTITY_CONFLICT", path, "Conflicting bindings for the same deployed Pot");
    occupied.set(key, fingerprint);
    serviceIds.set(entry.id, entry.chainId);
  });

  const callers = array(root.callers, "$.callers");
  callers.forEach((value, index) => {
    const path = `$.callers[${index}]`;
    const entry = record(value, path, ["classification", "resolution", "serviceIds"], ["resolutionEvidence", "approval"]);
    choice(entry.classification, `${path}.classification`, ["stale-create2", "create3", "existing-pot-only"]);
    array(entry.serviceIds, `${path}.serviceIds`).forEach((id) => {
      if (!serviceIds.has(id) || serviceIds.get(id) !== entry.chainId) schema(`${path}.serviceIds`, "Caller service must exist on the same chain");
    });
    if (entry.classification === "existing-pot-only" && entry.serviceIds?.length === 0) schema(`${path}.serviceIds`, "Existing-Pot-only callers require a known service binding");
    if (entry.classification === "stale-create2") {
      if (!["paused", "updated"].includes(entry.resolution)) block("STALE_CALLER", path, "Stale factory caller must be paused or updated with proof");
      refs(entry.resolutionEvidence, `${path}.resolutionEvidence`);
      approval(entry.approval, `${path}.approval`, entry.id);
    } else {
      choice(entry.resolution, `${path}.resolution`, ["unchanged"]);
      if (Object.hasOwn(entry, "resolutionEvidence")) refs(entry.resolutionEvidence, `${path}.resolutionEvidence`);
      if (Object.hasOwn(entry, "approval")) approval(entry.approval, `${path}.approval`, entry.id);
    }
  });

  const counterfactuals = array(root.counterfactuals, "$.counterfactuals");
  counterfactuals.forEach((value, index) => {
    const path = `$.counterfactuals[${index}]`;
    const entry = record(value, path, ["address", "owner", "salt", "kind", "scheme", "status", "dependencies", "resolution"]);
    identity(entry, path, "address");
    if (entry.scheme !== "create2" || entry.status !== "undeployed") schema(path, "Counterfactual records must identify undeployed CREATE2 predictions");
    const key = addressKey(entry.chainId, entry.address);
    if (occupied.has(key)) block("IDENTITY_CONFLICT", path, "Counterfactual overlaps another prediction or a deployed Pot");
    occupied.set(key, true);
    const exposure = object(entry.dependencies, `${path}.dependencies`, dependencies);
    let present = false;
    for (const category of dependencies) {
      const categoryPath = `${path}.dependencies.${category}`;
      const dependency = object(exposure[category], categoryPath, ["state", "evidence"]);
      choice(dependency.state, `${categoryPath}.state`, ["none", "present", "unknown"]);
      refs(dependency.evidence, `${categoryPath}.evidence`);
      if (dependency.state === "unknown") block("UNKNOWN_EXPOSURE", categoryPath, "Unknown exposure blocks release; approval cannot waive missing collection");
      present ||= dependency.state === "present";
    }
    const resolution = object(entry.resolution, `${path}.resolution`, ["type", "evidence"], ["approval"]);
    choice(resolution.type, `${path}.resolution.type`, ["no-exposure", "resolved", "approved-recovery"]);
    refs(resolution.evidence, `${path}.resolution.evidence`);
    if (present && !["resolved", "approved-recovery"].includes(resolution.type)) {
      block("UNRESOLVED_EXPOSURE", path, "Money or work exposure requires a reviewed resolution or recovery plan");
    }
    if (["resolved", "approved-recovery"].includes(resolution.type) || Object.hasOwn(resolution, "approval")) {
      approval(resolution.approval, `${path}.resolution.approval`, entry.id);
    }
  });
  return report(blockers, { chains: chains.length, services: services.length, callers: callers.length, counterfactuals: counterfactuals.length });
}

if (process.argv[1] && realpathSync(new URL(import.meta.url)) === realpathSync(process.argv[1])) {
  let result;
  try {
    if (process.argv.length !== 3) throw new Error("Usage: node .github/scripts/kitchen-cutover-inventory.mjs <inventory.json>");
    result = verifyInventory(JSON.parse(readFileSync(process.argv[2], "utf8")));
  } catch (error) {
    result = report([{ code: "INPUT", path: "$", message: error.message }]);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.inventoryModelSafe ? 0 : 1;
}
