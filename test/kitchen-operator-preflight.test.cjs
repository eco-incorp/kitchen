const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { test } = require("node:test");
const { Keypair, PublicKey } = require("@solana/web3.js");
const { load } = require("js-yaml");

const root = resolve(__dirname, "..");
const script = (name) => join(root, ".github/scripts", `${name}.mjs`);
const offline = `globalThis.fetch = () => { throw new Error("unexpected network request"); };`;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "kitchen-operator-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  mkdirSync(join(dir, "kitchen-release"));
  mkdirSync(join(dir, ".github"));
  const write = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value));
  const run = (name, args, env, preload = offline) => {
    const hook = join(dir, "offline.cjs");
    writeFileSync(hook, preload);
    return spawnSync(process.execPath, ["--require", hook, script(name), ...args], {
      cwd: dir, env: { PATH: process.env.PATH, ...env }, encoding: "utf8", timeout: 10000,
    });
  };
  return { dir, write, run };
}

const idl = structuredClone(require("./fixtures/kitchen-fee-idl.json"));
idl.instructions.push({
  name: "set_execution_fee",
  discriminator: [118, 2, 66, 35, 4, 211, 24, 114],
  accounts: [
    { name: "authority", signer: true },
    { name: "kitchen_program" },
    { name: "program_data" },
    { name: "fee_config", writable: true },
  ],
  args: [{ name: "fee", type: "u64" }],
});
const chain = "solana-devnet";
const identity = { package: "kitchen-svm", version: "1.2.3", commit: "a".repeat(40) };
const feeEnv = { CHAIN: chain, KITCHEN_VERSION: identity.version, FEE_USD: "0" };
const digest = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");

test("legacy fee preparation uses the existing gh auth context without GH_TOKEN", (t) => {
  const { dir, write, run } = fixture(t);
  write(".github/chains.json", { evm: {}, svm: { [chain]: { publicRpc: "https://rpc.invalid" } } });
  write("manifest.json", { ...identity, artifacts: [{ name: "kitchen-idl.json", sha256: digest(idl) }] });
  write("addresses.json", { ...identity, programs: { kitchen: { programId: idl.address } } });
  write("kitchen-idl.json", idl);
  writeFileSync(join(dir, "gh"), `#!${process.execPath}
const assert = require("node:assert/strict");
const { copyFileSync, existsSync } = require("node:fs");
assert.equal(process.env.GH_TOKEN, undefined);
assert.ok(existsSync(process.env.GH_CONFIG_DIR + "/hosts.yml"));
const files = ["manifest.json", "addresses.json", "kitchen-idl.json"];
assert.deepEqual(process.argv.slice(2), [
  "release", "download", "kitchen-svm-v1.2.3", "--repo", "eco-incorp/kitchen", "--dir", "kitchen-release",
  ...files.flatMap(file => ["--pattern", file]),
]);
for (const file of files) copyFileSync(file, "kitchen-release/" + file);
`, { mode: 0o700 });
  write("hosts.yml", { "github.com": { user: "offline-operator" } });
  const result = run("update-kitchen-fee", ["--prepare"], {
    ...feeEnv, DRY_RUN: "true", GH_CONFIG_DIR: dir, PATH: `${dir}:${process.env.PATH}`,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(dir, "kitchen-release/manifest.json"), "utf8"), readFileSync(join(dir, "manifest.json"), "utf8"));
});

test("fee preflight does not need a signing key and never submits a transaction", async (t) => {
  const { dir, write, run } = fixture(t);
  const signer = Keypair.fromSeed(Buffer.alloc(32, 42));
  const authority = signer.publicKey.toBase58();
  const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
  const [programData] = PublicKey.findProgramAddressSync([new PublicKey(idl.address).toBuffer()], new PublicKey(loader));
  const account = (owner, data, executable = false) => ({
    owner, data: [data.toString("base64"), "base64"], executable, lamports: 1, rentEpoch: 0,
  });
  const program = Buffer.concat([Buffer.from([2, 0, 0, 0]), programData.toBuffer()]);
  const image = Buffer.concat([Buffer.from("7f454c46", "hex"), new PublicKey(idl.address).toBuffer(), Buffer.from([1])]);
  const data = Buffer.concat([Buffer.from([3, 0, 0, 0]), Buffer.alloc(8), Buffer.from([1]), new PublicKey(authority).toBuffer(), image]);
  const config = Buffer.concat([Buffer.from(idl.accounts.find(({ name }) => name === "ExecutionFeeConfig").discriminator), Buffer.alloc(8)]);
  const simulated = account(idl.address, config);
  config.writeBigUInt64LE(1n, 8);
  const values = [account(loader, program, true), account(loader, data), account(idl.address, config)];
  write(".github/chains.json", { evm: {}, svm: { [chain]: { genesis: "test-genesis", publicRpc: "https://rpc.invalid" } } });
  write("kitchen-release/manifest.json", { ...identity, artifacts: [{ name: "kitchen-idl.json", sha256: digest(idl) }] });
  write("kitchen-release/addresses.json", { ...identity, programs: { kitchen: { programId: idl.address } } });
  write("kitchen-release/kitchen-idl.json", idl);
  const rpc = (accounts, staleApply = false) => `
    let accountReads = 0;
    globalThis.fetch = async (url, init) => {
      if (new URL(url).origin !== "https://rpc.invalid") throw new Error("unexpected URL: " + url);
      const { id, method, params } = JSON.parse(init.body);
      const context = { slot: 1 };
      const replies = {
        getGenesisHash: "test-genesis",
        getMultipleAccounts: { context, value: ${JSON.stringify(accounts)} },
        getLatestBlockhash: { context, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 2 } },
        simulateTransaction: { context: { slot: ${staleApply ? 2 : 1} }, value: { err: null, logs: [], accounts: [${JSON.stringify(simulated)}] } },
        getFeeForMessage: { context, value: 5000 },
        getBalance: { context, value: 10000 },
      };
      if (!Object.hasOwn(replies, method)) throw new Error("unexpected RPC: " + method);
      if (method === "getMultipleAccounts" && ++accountReads > 1 && ${staleApply}) {
        if (params[1].minContextSlot !== 2 || params[1].commitment !== "finalized") throw new Error("fresh finalized slot was not requested");
        if (accountReads === 2) return Response.json({ jsonrpc: "2.0", id, error: { code: -32016, message: "Minimum context slot has not been reached" } });
        replies[method] = { context: { slot: 2 }, value: ${JSON.stringify([values[0], values[1], simulated])} };
      }
      if (method === "simulateTransaction") {
        const transaction = Buffer.from(params[0], "base64");
        if (params[1].sigVerify !== false || transaction[0] !== 1 || !transaction.subarray(1, 65).equals(Buffer.alloc(64))) {
          throw new Error("expected an unsigned simulation");
        }
      }
      return Response.json({ jsonrpc: "2.0", id, result: replies[method] });
    };`;
  const result = run("update-kitchen-fee", ["--preflight"], { ...feeEnv, SOLANA_UPGRADE_AUTHORITY: authority }, rpc(values));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"status":"simulated","transactionFeeLamports":5000/);
  assert.match(result.stdout, /"apply":false/);
  const missing = run("update-kitchen-fee", ["--preflight"], feeEnv);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /SOLANA_UPGRADE_AUTHORITY/);
  const apply = run("update-kitchen-fee", ["--preflight"], { ...feeEnv, DRY_RUN: "false" });
  assert.equal(apply.status, 1);
  assert.match(apply.stderr, /read-only/);
  const unsigned = { ...feeEnv, SOLANA_UPGRADE_AUTHORITY: authority };
  assert.match(run("update-kitchen-fee", ["--prepare", "--preflight"], unsigned).stderr, /cannot be combined/);
  assert.match(run("update-kitchen-fee", [], feeEnv).stderr, /DRY_RUN must be true or false/);
  assert.match(run("update-kitchen-fee", ["--preflight"], {
    ...unsigned, SOLANA_DEPLOYER_PRIVATE_KEY: "not-a-key",
  }).stderr, /signing keys/);

  const signerEnv = { ...feeEnv, SOLANA_DEPLOYER_PRIVATE_KEY: JSON.stringify([...signer.secretKey]) };
  const legacyDryRun = run("update-kitchen-fee", [], { ...signerEnv, DRY_RUN: "true" }, rpc(values));
  assert.equal(legacyDryRun.status, 0, legacyDryRun.stderr);
  assert.match(legacyDryRun.stdout, /"apply":false,"status":"simulated"/);
  const { sha256 } = await import(script("release-artifacts"));
  const addresses = { ...identity, clusterIndependent: true, programs: { kitchen: { programId: idl.address } } };
  const addressFile = JSON.stringify(addresses);
  const manifest = JSON.stringify({ ...identity, sourceTag: `kitchen-svm-v${identity.version}`, addressesSha256: sha256(addressFile),
    artifacts: [{ name: "kitchen-idl.json", sha256: digest(idl) }, { name: "kitchen.so", sha256: sha256(image) }],
    toolchain: { verifiableBuild: { executableHash: sha256(image) } } });
  write("kitchen-release/addresses.json", addresses);
  const files = { "manifest.json": manifest, "addresses.json": addressFile, "kitchen.so": image, "kitchen-idl.json": JSON.stringify(idl) };
  write("kitchen-release/deploy-release.json", { id: 1, commit: identity.commit,
    assets: Object.fromEntries(Object.entries(files).map(([name, bytes], i) => [name, { id: i + 1, digest: `sha256:${sha256(bytes)}` }])) });
  writeFileSync(join(dir, "kitchen-release/kitchen.so"), image);
  writeFileSync(join(dir, "kitchen-release/manifest.json"), manifest);
  const protectedApply = { ...signerEnv, DRY_RUN: "false", KITCHEN_AUTHENTICATED_RELEASE: "true",
    SOLANA_UPGRADE_AUTHORITY: authority };
  const differentAuthority = Keypair.fromSeed(Buffer.alloc(32, 41)).publicKey.toBase58();
  assert.match(run("update-kitchen-fee", [], { ...protectedApply, SOLANA_UPGRADE_AUTHORITY: differentAuthority }).stderr,
    /Solana signer differs from the approved upgrade authority/);
  const exact = run("update-kitchen-fee", [], protectedApply, rpc([values[0], values[1], simulated]));
  assert.equal(exact.status, 0, exact.stderr);
  assert.match(exact.stdout, /"apply":true,"status":"unchanged"/);
  const wrong = run("update-kitchen-fee", [], protectedApply,
    rpc([values[0], account(loader, Buffer.concat([data, Buffer.from([1])])), simulated]));
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /installed Kitchen executable does not match the authenticated release/);
  const stale = run("update-kitchen-fee", [], protectedApply, rpc(values, true));
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /Kitchen release, authority or fee changed before fee signing/);
  assert.doesNotMatch(stale.stderr, /unexpected RPC|signing key/);
});

test("explorer CLI preflight performs GETs and leaves legacy verification submission intact", (t) => {
  const { dir, write, run } = fixture(t);
  const address = (digit) => `0x${digit.repeat(40)}`;
  const version = "1.2.3";
  const commit = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const release = { package: "kitchen-evm", version, commit };
  const names = ["Router", "Kitchen", "KitchenProxy", "Pot"];
  const contracts = Object.fromEntries(names.map((name) => [name, { bytecode: "0x6001", abi: [] }]));
  const abis = { contracts };
  const abisSha256 = digest(abis);
  const record = { package: release.package, version, chain: "base-mainnet", chainId: 8453,
    router: address("1"), implementation: address("2"), kitchen: address("3"), verificationPot: address("4"),
    smokeTested: true, abisSha256 };
  const addresses = { ...release, contracts: {
    router: { address: record.router },
    kitchenImplementation: { address: record.implementation },
    kitchen: { address: record.kitchen },
  } };
  write("kitchen-release/manifest.json", { ...release, abis: { sha256: abisSha256 } });
  write("kitchen-release/addresses.json", addresses);
  write("kitchen-release/abis.json", abis);
  const args = ["--preflight", "--chain", record.chain, "--version", version, "--dir", "kitchen-release",
    "--root", join(root, "evm"), "--pot", record.verificationPot];
  const missing = run("evm-verify-kitchen", args, {});
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /deployment-kitchen-base-mainnet\.json/);
  const recordPath = "kitchen-release/deployment-kitchen-base-mainnet.json";
  write(recordPath, { ...record, deploymentRun: 12345678 });
  assert.match(run("evm-verify-kitchen", args, {}).stderr, /not Kitchen-only/);
  write(recordPath, record);
  assert.match(run("evm-verify-kitchen", ["--prepare-release", ...args], {}).stderr, /cannot be combined/);
  const prepare = ["--prepare-release", ...args.slice(1)];
  assert.match(run("evm-verify-kitchen", prepare, { GH_TOKEN: " " }).stderr, /GH_TOKEN/);
  writeFileSync(join(dir, "gh"), `#!${process.execPath}
const assert = require("node:assert/strict");
const { copyFileSync } = require("node:fs");
const args = process.argv.slice(2);
// Preparing first binds the release tag to the dispatched branch (main here) through the API.
if (args[0] === "api") {
  const endpoint = args.at(-1).replace("repos/eco-incorp/kitchen/", "");
  const commit = { type: "commit", sha: ${JSON.stringify(commit)} };
  const replies = {
    "releases/tags/kitchen-evm-v${version}": { id: 1, tag_name: "kitchen-evm-v${version}", draft: false, prerelease: false,
      published_at: "2026-01-01T00:00:00Z", assets: [] },
    "git/ref/tags/kitchen-evm-v${version}": { ref: "refs/tags/kitchen-evm-v${version}", object: commit },
    "git/ref/heads/main": { ref: "refs/heads/main", object: commit },
  };
  if (!(endpoint in replies)) process.exit(1);
  process.stdout.write(JSON.stringify(replies[endpoint]));
  process.exit(0);
}
assert.deepEqual(args.slice(0, 7), [
  "release", "download", "kitchen-evm-v${version}", "--repo", "eco-incorp/kitchen", "--dir", "release-fixture",
]);
const requested = args.slice(7);
assert.ok([
  ["--pattern", "manifest.json", "--pattern", "addresses.json", "--pattern", "abis.json"],
  ["--pattern", "deployment-kitchen-base-mainnet.json"],
].some((expected) => JSON.stringify(expected) === JSON.stringify(requested)));
for (let i = 1; i < requested.length; i += 2) copyFileSync("kitchen-release/" + requested[i], "release-fixture/" + requested[i]);
`, { mode: 0o700 });
  prepare[prepare.indexOf("--dir") + 1] = "release-fixture";
  const prepared = run("evm-verify-kitchen", prepare, { GH_TOKEN: "offline-token", PATH: `${dir}:${process.env.PATH}` });
  const invalidVersion = [...prepare];
  invalidVersion[invalidVersion.indexOf("--version") + 1] = "refs/heads/main";
  assert.match(run("evm-verify-kitchen", invalidVersion, {
    GH_TOKEN: "offline-token", PATH: `${dir}:${process.env.PATH}`,
  }).stderr, /invalid release version/);
  assert.equal(prepared.status, 0, prepared.stderr);
  const offlineKey = { ETHERSCAN_API_KEY: "offline-key" };
  const legacyArgs = args.slice(1);
  for (const [flags, error] of [
    [["--preflght", ...legacyArgs], /Unexpected option/],
    [["-preflight", ...legacyArgs], /Unexpected option/],
    [["preflight", ...legacyArgs], /Unexpected option/],
    [["--preflight=false", ...legacyArgs], /Unexpected option/],
    [["--preflight", "false", ...legacyArgs], /Unexpected option/],
    [["--dir", "--preflight", ...legacyArgs], /missing --dir/],
    [["--preflight", ...args], /Duplicate --preflight/],
    [["--preflight", ...legacyArgs, "--"], /Unexpected option/],
  ]) {
    const invalid = run("evm-verify-kitchen", flags, offlineKey);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, error);
  }
  for (const [field, name] of [["router", "Router"], ["implementation", "Kitchen"], ["kitchen", "KitchenProxy"]]) {
    write(recordPath, { ...record, [field]: address("5") });
    const mismatch = run("evm-verify-kitchen", args, offlineKey);
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, new RegExp(`${name} address.*release`));
  }
  const prepareMismatch = run("evm-verify-kitchen", prepare, { GH_TOKEN: "offline-token", PATH: `${dir}:${process.env.PATH}` });
  assert.equal(prepareMismatch.status, 1);
  assert.match(prepareMismatch.stderr, /KitchenProxy address.*release/);
  write(recordPath, record);
  const wrongCommit = "0".repeat(40);
  write("kitchen-release/manifest.json", { ...release, commit: wrongCommit, abis: { sha256: abisSha256 } });
  write("kitchen-release/addresses.json", { ...addresses, commit: wrongCommit });
  const wrongSource = run("evm-verify-kitchen", args, offlineKey);
  assert.equal(wrongSource.status, 1);
  assert.match(wrongSource.stderr, /Source checkout does not match the release manifest commit/);
  write("kitchen-release/manifest.json", { ...release, abis: { sha256: abisSha256 } });
  write("kitchen-release/addresses.json", addresses);
  assert.match(run("evm-verify-kitchen", args, { ETHERSCAN_API_KEY: " " }).stderr, /ETHERSCAN_API_KEY/);
  writeFileSync(join(dir, "forge"), `#!/bin/sh
case "$3" in
bytecode) printf '0x6001\\n';;
standardJson) printf '%s\\n' '{"sources":{"src/Router.sol":{}},"settings":{}}';;
metadata) printf '%s\\n' '{"compiler":{"version":"0.8.27+commit.12345678"},"sources":{"src/Router.sol":{"license":"MIT"},"src/Kitchen.sol":{"license":"MIT"},"src/KitchenProxy.sol":{"license":"MIT"},"src/Pot.sol":{"license":"MIT"}}}';;
*) exit 1;;
esac
`, { mode: 0o700 });
  const explorer = (submit) => `
    const assert = require("node:assert/strict");
    const queued = new Map();
    const verified = new Set();
    globalThis.fetch = async (url, init) => {
      const endpoint = new URL(url);
      assert.equal(endpoint.origin, "https://api.etherscan.io");
      const action = endpoint.searchParams.get("action");
      if (${submit} && action === "verifysourcecode") {
        assert.equal(init.method, "POST");
        assert.ok(init.body.get("sourceCode"));
        const guid = "offlineguid" + queued.size;
        queued.set(guid, init.body.get("contractaddress"));
        return Response.json({ status: "1", result: guid });
      }
      assert.equal(init.method ?? "GET", "GET");
      assert.equal(init.body, undefined);
      if (action === "getcontractcreation") {
        const result = endpoint.searchParams.get("contractaddresses").split(",").map((contractAddress) => ({ contractAddress, creationBytecode: "0x6001" }));
        return Response.json({ status: "1", result });
      }
      if (action === "getabi") {
        return Response.json(verified.has(endpoint.searchParams.get("address"))
          ? { status: "1", result: "[]" }
          : { status: "0", result: "Contract source code not verified" });
      }
      if (${submit} && action === "checkverifystatus") {
        const address = queued.get(endpoint.searchParams.get("guid"));
        assert.ok(address);
        verified.add(address);
        return Response.json({ status: "1", result: "Pass - Verified" });
      }
      throw new Error("unexpected explorer action: " + action);
    };`;
  const env = { ...offlineKey, PATH: `${dir}:${process.env.PATH}` };
  const result = run("evm-verify-kitchen", args, env, explorer(false));
  assert.equal(result.status, 0, result.stderr);
  assert.equal((result.stdout.match(/not verified; preflight passed/g) ?? []).length, 4);

  const { verificationPot, ...legacyRecord } = record;
  write(recordPath, { ...legacyRecord, probePot: verificationPot, deploymentRun: 12345678 });
  const legacy = run("evm-verify-kitchen", legacyArgs, env, explorer(true));
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal((legacy.stdout.match(/verified on chain 8453/g) ?? []).length, 4);
});

test("explorer workflow checks out only the validated Kitchen release tag", () => {
  const workflow = load(readFileSync(join(root, ".github/workflows/verify-kitchen-evm.yml"), "utf8"));
  const steps = workflow.jobs.preflight.steps;
  const prepare = steps.find(({ id }) => id === "release");
  const checkout = steps.find(({ with: options }) => options?.path === "release-source");
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(prepare.env.GH_TOKEN, "${{ github.token }}");
  assert.match(prepare.run, /--prepare-release --version "\$VERSION"[\s\S]*refs\/tags\/kitchen-evm-v\$VERSION/);
  assert.equal(checkout.with.repository, "eco-incorp/kitchen");
  assert.equal(checkout.with.ref, "${{ steps.release.outputs.tag }}");
  assert.equal(checkout.with["persist-credentials"], false);
  const validate = steps[steps.indexOf(checkout) + 1];
  assert.equal(validate.env.RELEASE_COMMIT, "${{ steps.release.outputs.commit }}");
  assert.match(validate.run, /^\[\[ "\$\(git rev-parse HEAD\)" == "\$RELEASE_COMMIT" \]\]/);
  assert.match(steps.at(-1).run, /evm-verify-kitchen\.mjs --preflight /);
});

test("fee preflight job only prepares metadata and runs unsigned simulation", () => {
  const workflow = load(readFileSync(join(root, ".github/workflows/update-kitchen-fee.yml"), "utf8"));
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.match(workflow.jobs.preflight.if, /github\.ref == 'refs\/heads\/main'/);
  const calls = workflow.jobs.preflight.steps.filter(({ run }) => run?.includes("update-kitchen-fee.mjs"));
  assert.deepEqual(calls.map(({ run }) => run), [
    "node .github/scripts/update-kitchen-fee.mjs --prepare",
    "node .github/scripts/update-kitchen-fee.mjs --preflight",
  ]);
  assert.deepEqual(calls[0].env, {
    GH_TOKEN: "${{ github.token }}",
    KITCHEN_AUTHENTICATED_RELEASE: "true",
  });
  assert.deepEqual(calls[1].env, {
    DRY_RUN: "true",
    KITCHEN_AUTHENTICATED_RELEASE: "true",
    ALCHEMY_API_KEY: "${{ secrets.ALCHEMY_API_KEY }}",
    SOLANA_UPGRADE_AUTHORITY: "${{ inputs.solana_upgrade_authority }}",
  });
});

test("a fee update on a Kitchen EVM line handles only that line's releases, and Solana fees stay on main", (t) => {
  const { write, run } = fixture(t);
  write(".github/chains.json", JSON.parse(readFileSync(join(root, ".github/chains.json"), "utf8")));
  const fee = (chainName, ref) => run("update-kitchen-fee", ["--prepare"], {
    CHAIN: chainName, KITCHEN_VERSION: "1.2.3", FEE_USD: "0", DRY_RUN: "true", GITHUB_REF: ref,
  });
  assert.match(fee("base-mainnet", "refs/heads/releases/kitchen-evm/1.3.x").stderr, /1\.2\.3 is not on the releases\/kitchen-evm\/1\.3\.x line/);
  assert.match(fee("solana-mainnet", "refs/heads/releases/kitchen-evm/1.2.x").stderr, /Release kitchen-svm only from main/);
});
