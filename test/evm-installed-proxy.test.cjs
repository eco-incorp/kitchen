const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const pin = require("../.github/evm-installed-proxy.json");
const installedProxy = import("../.github/scripts/evm-installed-proxy.mjs");
const verifier = import("../.github/scripts/evm-verify-kitchen.mjs");

// The exact kitchen-evm-v1.5.0 release assets, so the pinned path is checked against real bytes offline.
const fixture = join(__dirname, "fixtures", "kitchen-evm-1.5.0");
const fixtureJson = (name) => JSON.parse(readFileSync(join(fixture, name), "utf8"));
const legacy = fixtureJson("abis.json").contracts;
const address = (digit) => `0x${digit.repeat(40)}`;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const MIT = "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.24;\n";
const PROPRIETARY = "// SPDX-License-Identifier: LicenseRef-Eco-Proprietary-1.1\npragma solidity ^0.8.24;\n";

test("the fixture is the pinned release, and its KitchenProxy is the installed identity", async () => {
  const { pinnedProxyArtifact, releaseBuildsInstalledProxy } = await installedProxy;
  const { validateRelease } = await import("../.github/scripts/release-artifacts.mjs");
  assert.equal(sha256(readFileSync(join(fixture, "abis.json"))), pin.abisSha256);
  const { manifest } = validateRelease(fixture, "kitchen-evm", pin.release, ["abis.json"]);
  assert.equal(manifest.commit, pin.commit);
  assert.equal(pinnedProxyArtifact(manifest, legacy), legacy.KitchenProxy);
  assert.equal(releaseBuildsInstalledProxy(legacy), true);
  assert.equal(releaseBuildsInstalledProxy({ KitchenProxy: { bytecode: "0x6001" } }), false);
  assert.equal(releaseBuildsInstalledProxy({}), false);
});

test("any other release, tag, abis.json or creation bytecode is not the installed proxy", async () => {
  const { pinnedProxyArtifact } = await installedProxy;
  const manifest = fixtureJson("manifest.json");
  for (const change of [{ version: "1.6.0" }, { commit: "ab".repeat(20) }, { sourceTag: "kitchen-evm-v1.6.0" },
    { abis: { ...manifest.abis, sha256: "00".repeat(32) } }, { package: "kitchen-svm" }]) {
    assert.throws(() => pinnedProxyArtifact({ ...manifest, ...change }, legacy), /release does not match its pin/);
  }
  const reopened = { ...legacy, KitchenProxy: { ...legacy.KitchenProxy, bytecode: `${legacy.KitchenProxy.bytecode}00` } };
  assert.throws(() => pinnedProxyArtifact(manifest, reopened), /creation bytecode does not match its pin/);
});

test("a release that builds a different KitchenProxy checks the pinned proxy and never deploys one", async () => {
  const { keccak256 } = await import("viem");
  const { kitchenProxy, requireInstalledProxy } = await installedProxy;
  const unused = () => assert.fail("a release that builds the installed proxy reads no pinned release");
  assert.deepEqual(kitchenProxy(legacy, unused), { artifact: legacy.KitchenProxy, fresh: true });
  const current = { KitchenProxy: { bytecode: "0x6001" } };
  assert.deepEqual(kitchenProxy(current, () => legacy.KitchenProxy), { artifact: legacy.KitchenProxy, fresh: false });
  assert.throws(() => kitchenProxy(current, () => { throw new Error("pinned release unavailable"); }), /unavailable/);

  requireInstalledProxy({ fresh: true }, false, "0x");
  assert.throws(() => requireInstalledProxy({ fresh: false }, false, "0x"), /never creates a new proxy/);
  assert.throws(() => requireInstalledProxy({ fresh: false }, true, "0x6001"), /runtime does not match its pin/);
  requireInstalledProxy({ fresh: false }, true, "0x6001", { ...pin, runtimeKeccak: keccak256("0x6001") });
});

test("explorer license type follows each contract's own SPDX line", async () => {
  const { explorerLicense } = await verifier;
  const paths = { Router: "src/Router.sol", Kitchen: "src/Kitchen.sol", KitchenProxy: "src/KitchenProxy.sol", Pot: "src/Pot.sol" };
  for (const [name, path] of Object.entries(paths)) {
    const content = readFileSync(join(__dirname, "..", "evm", path), "utf8");
    assert.equal(explorerLicense(name, { [path]: { content } }), "1", name);
    assert.equal(explorerLicense(name, { [path]: { content: MIT } }), "3", name);
  }
  assert.equal(explorerLicense("Kitchen", { "src/Router.sol": { content: MIT }, "src/Kitchen.sol": { content: PROPRIETARY } }), "1");
  for (const sources of [{}, { "src/Router.sol": { content: "pragma solidity ^0.8.24;\n" } },
    { "src/Router.sol": { content: "// SPDX-License-Identifier: GPL-2.0-or-later\n" } },
    { "src/Kitchen.sol": { content: MIT } }]) {
    assert.throws(() => explorerLicense("Router", sources), /no explorer license type/);
  }
});

test("explorer verification checks a pinned installed proxy from its own release, source and original creation", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kitchen-installed-proxy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(__dirname, "..", "evm");
  const proxyRoot = join(dir, "proxy-source", "evm");
  const script = join(__dirname, "..", ".github/scripts/evm-verify-kitchen.mjs");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const commit = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const legacyCreation = legacy.KitchenProxy.bytecode.toLowerCase();
  const argsWord = address("5").slice(2).padStart(64, "0") + address("6").slice(2).padStart(64, "0") + "7".padStart(64, "0");
  const deployment = { package: "kitchen-evm", version: "1.6.0", chain: "ink-mainnet", chainId: 57073, smokeTested: true,
    router: address("1"), implementation: address("2"), kitchen: address("3"), verificationPot: address("4") };
  const writeJson = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data));
  const release = (proxyBytecode) => {
    const contracts = Object.fromEntries(["Router", "Kitchen", "KitchenProxy", "Pot"].map((name) => [name, {
      bytecode: name === "KitchenProxy" ? proxyBytecode : "0x6001",
      abi: name === "KitchenProxy" ? legacy.KitchenProxy.abi : [],
    }]));
    const abis = JSON.stringify({ contracts });
    const identity = { package: "kitchen-evm", version: deployment.version, commit };
    writeFileSync(join(dir, "abis.json"), abis);
    writeJson("manifest.json", { ...identity, abis: { sha256: sha256(abis) } });
    writeJson("addresses.json", identity);
    writeJson("deployment-kitchen-ink-mainnet.json", { ...deployment, abisSha256: sha256(abis) });
  };
  const proxyDir = join(dir, "installed-proxy");
  mkdirSync(proxyDir);
  cpSync(fixture, proxyDir, { recursive: true });

  // `git` and `forge` get only PATH from the script, so their answers come from files in `dir`.
  writeFileSync(join(dir, "proxy-head"), `${pin.commit}\n`);
  writeFileSync(join(dir, "proxy-bytecode"), `${legacyCreation}\n`);
  writeFileSync(join(dir, "git"), `#!/bin/sh
if [ "$1" = "-C" ] && [ "$2" = ${JSON.stringify(proxyRoot)} ]; then cat ${JSON.stringify(join(dir, "proxy-head"))}; exit 0; fi
exec ${JSON.stringify(realGit)} "$@"
`, { mode: 0o700 });
  const sources = (content) => JSON.stringify({ sources: Object.fromEntries(
    ["src/Router.sol", "src/Kitchen.sol", "src/KitchenProxy.sol", "src/Pot.sol"].map((path) => [path, { content }])), settings: {} });
  writeFileSync(join(dir, "forge"), `#!/bin/sh
[ "\${FOUNDRY_FFI-unset}" = "false" ] || exit 1
if [ "$5" = ${JSON.stringify(proxyRoot)} ]; then
  [ "$2" = "src/KitchenProxy.sol:KitchenProxy" ] || exit 1
  case "$3" in
  bytecode) cat ${JSON.stringify(join(dir, "proxy-bytecode"))};;
  standardJson) printf '%s\\n' '${sources(MIT)}';;
  metadata) printf '%s\\n' '{"compiler":{"version":"0.8.27+commit.40a35a09"}}';;
  *) exit 1;;
  esac
  exit 0
fi
case "$3" in
bytecode) if [ "$2" = "src/KitchenProxy.sol:KitchenProxy" ]; then cat ${JSON.stringify(join(dir, "release-proxy-bytecode"))}; else printf '0x6001\\n'; fi;;
standardJson) printf '%s\\n' '${sources(PROPRIETARY)}';;
metadata) printf '%s\\n' '{"compiler":{"version":"0.8.27+commit.40a35a09"}}';;
*) exit 1;;
esac
`, { mode: 0o700 });

  const trace = join(dir, "trace");
  const preload = join(dir, "mock-explorer.cjs");
  writeFileSync(preload, `
const { appendFileSync, readFileSync } = require("node:fs");
const verified = new Set();
globalThis.fetch = async (url, options) => {
  const { origin, pathname, searchParams } = new URL(url);
  if (origin !== "https://explorer.inkonchain.com") throw new Error("unexpected origin " + origin);
  if (pathname.startsWith("/api/v2/smart-contracts/")) {
    const at = pathname.split("/").at(-1);
    const creation = at === ${JSON.stringify(deployment.kitchen)}
      ? readFileSync(${JSON.stringify(join(dir, "proxy-creation"))}, "utf8").trim() + ${JSON.stringify(argsWord)} : "0x6001";
    return Response.json({ creation_bytecode: creation, is_verified: verified.has(at) });
  }
  if (searchParams.get("action") === "verifysourcecode") {
    const body = options.body;
    appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ address: body.get("contractaddress"),
      license: body.get("licenseType"), args: body.get("constructorArguments") }) + "\\n");
    return Response.json({ status: "1", result: body.get("contractaddress") });
  }
  verified.add(searchParams.get("guid"));
  return Response.json({ status: "1", result: "Pass - Verified" });
};
`);
  const run = (extra = []) => {
    writeFileSync(trace, "");
    return spawnSync(process.execPath, ["--require", preload, script, "--version", deployment.version,
      "--chain", deployment.chain, "--dir", dir, "--root", root, "--pot", deployment.verificationPot, ...extra], {
      encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, NODE_OPTIONS: "",
        ETHERSCAN_API_KEY: "", GH_TOKEN: "", EXPECTED_VERIFICATION_BINDING: "", GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: "" },
    });
  };
  const submissions = () => readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const withProxy = ["--proxy-root", proxyRoot];

  // A release built from proprietary sources whose KitchenProxy differs from the installed one.
  release("0x6001");
  writeFileSync(join(dir, "release-proxy-bytecode"), "0x6001\n");
  writeFileSync(join(dir, "proxy-creation"), legacyCreation);
  const verifiedRun = run(withProxy);
  assert.equal(verifiedRun.status, 0, verifiedRun.stderr);
  assert.deepEqual(submissions(), [
    { address: deployment.router, license: "1", args: "" },
    { address: deployment.implementation, license: "1", args: "" },
    { address: deployment.kitchen, license: "3", args: argsWord },
    { address: deployment.verificationPot, license: "1", args: "" },
  ]);

  const noProxyRoot = run();
  assert.equal(noProxyRoot.status, 1);
  assert.match(noProxyRoot.stderr, /missing --proxy-root/);

  writeFileSync(join(dir, "proxy-head"), `${"ab".repeat(20)}\n`);
  const wrongCommit = run(withProxy);
  assert.equal(wrongCommit.status, 1);
  assert.match(wrongCommit.stderr, /does not match its pinned commit/);
  writeFileSync(join(dir, "proxy-head"), `${pin.commit}\n`);

  writeFileSync(join(dir, "proxy-bytecode"), "0x6001\n");
  const wrongSource = run(withProxy);
  assert.equal(wrongSource.status, 1);
  assert.match(wrongSource.stderr, /KitchenProxy: tagged source does not reproduce/);
  writeFileSync(join(dir, "proxy-bytecode"), `${legacyCreation}\n`);

  writeFileSync(join(dir, "proxy-creation"), "0x6001");
  const wrongCreation = run(withProxy);
  assert.equal(wrongCreation.status, 1);
  assert.match(wrongCreation.stderr, /KitchenProxy: on-chain creation bytecode does not match/);
  writeFileSync(join(dir, "proxy-creation"), legacyCreation);

  appendFileSync(join(proxyDir, "abis.json"), " ");
  const reopened = run(withProxy);
  assert.equal(reopened.status, 1);
  assert.match(reopened.stderr, /digest mismatch: abis\.json/);
  cpSync(join(fixture, "abis.json"), join(proxyDir, "abis.json"));
  assert.equal(submissions().length, 0);

  // A release that builds the installed proxy keeps its own artifact and source; the pinned release is not read.
  rmSync(proxyDir, { recursive: true });
  release(legacyCreation);
  writeFileSync(join(dir, "release-proxy-bytecode"), `${legacyCreation}\n`);
  const sameProxy = run();
  assert.equal(sameProxy.status, 0, sameProxy.stderr);
  assert.deepEqual(submissions().map(({ address: at, args }) => [at, args]), [
    [deployment.router, ""], [deployment.implementation, ""], [deployment.kitchen, argsWord], [deployment.verificationPot, ""],
  ]);
});

test("both explorer jobs check out the pinned installed-proxy source and pass it to the script", () => {
  const { load } = require("js-yaml");
  const workflow = load(readFileSync(join(__dirname, "../.github/workflows/verify-kitchen-evm.yml"), "utf8"));
  for (const job of [workflow.jobs.preflight, workflow.jobs.submit]) {
    const read = job.steps.find(({ id }) => id === "proxy");
    assert.match(read.run, /evm-installed-proxy\.json/);
    const checkout = job.steps.find(({ with: options }) => options?.path === "installed-proxy-source");
    assert.equal(checkout.with.ref, "${{ steps.proxy.outputs.tag }}");
    assert.equal(checkout.with["persist-credentials"], false);
    const validate = job.steps.find(({ "working-directory": cwd }) => cwd === "installed-proxy-source");
    assert.match(validate.run, /git rev-parse HEAD\)" == "\$PROXY_COMMIT"/);
    const verify = job.steps.find(({ run }) => run?.includes("evm-verify-kitchen.mjs --preflight") || run?.includes("evm-verify-kitchen.mjs --submit"));
    assert.match(verify.run, /--proxy-root installed-proxy-source\/evm/);
    assert.ok(job.steps.indexOf(validate) < job.steps.indexOf(verify));
  }
});
