const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { createServer } = require("node:http");
const { Keypair } = require("@solana/web3.js");
const { createHash } = require("node:crypto");
const { privateKeyToAccount, generatePrivateKey } = require("viem/accounts");
const ROOT = resolve(__dirname, "..");
const library = import("../.github/scripts/update-kitchen-fee.mjs");
const identity = require("../.github/evm-deploy-identity.json");

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), "kitchen-fee-workflow-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".github"));
  mkdirSync(join(root, "kitchen-release"));
  const write = (path, value) =>
    writeFileSync(join(root, path), JSON.stringify(value));
  write(".github/evm-deploy-identity.json", identity);
  return { root, write };
}

test("EVM dry run derives the released Kitchen without accessing a signing key", async (context) => {
  const { resolveFeeAuthority } = await library;
  const { root } = fixture(context);
  const target = resolveFeeAuthority({
    family: "evm",
    root,
    releaseVersion: "1.0.0",
    apply: false,
    // The release's own derived addresses: the proxy plus the implementation and Router that identify the release.
    addresses: JSON.parse(execFileSync(process.execPath, [join(ROOT, ".github/scripts/evm-addresses.mjs"),
      "--identity", join(root, ".github/evm-deploy-identity.json"), "--package", "kitchen-evm", "--version", "1.0.0",
      "--commit", "a".repeat(40)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })),
    env: {
      get EVM_DEPLOYER_PRIVATE_KEY() {
        throw new Error("dry run accessed signing key");
      },
    },
  });
  assert.equal(target.kitchen, "0x19845b22989150E6B09dE55a661295Dd9188506b");
  assert.ok(target.installed.implementation && target.installed.router);
  assert.equal(target.account, undefined);
});

test("EVM fee apply binds the approved owner independently of CREATE3 and preserves derivation errors", async (context) => {
  const { resolveFeeAuthority } = await library;
  const { root, write } = fixture(context);
  const secret = generatePrivateKey();
  const account = privateKeyToAccount(secret);
  const addresses = JSON.parse(
    execFileSync(
      process.execPath,
      [
        join(ROOT, ".github/scripts/evm-addresses.mjs"),
        "--identity",
        join(root, ".github/evm-deploy-identity.json"),
        "--package",
        "kitchen-evm",
        "--version",
        "1.0.0",
        "--commit",
        "a".repeat(40),
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ),
  );
  const options = {
    family: "evm",
    root,
    addresses,
    releaseVersion: "1.0.0",
    apply: true,
    env: { EVM_DEPLOYER_PRIVATE_KEY: secret, APPROVED_EVM_FEE_OWNER: account.address, KITCHEN_AUTHENTICATED_RELEASE: "true" },
  };
  assert.equal(resolveFeeAuthority(options).authority, account.address);
  assert.throws(
    () => resolveFeeAuthority({ ...options, env: {} }),
    /32-byte hex key/,
  );
  assert.throws(
    () =>
      resolveFeeAuthority({
        ...options,
        env: { ...options.env, EVM_DEPLOYER_PRIVATE_KEY: generatePrivateKey() },
      }),
    /differs from the approved Kitchen owner/,
  );
  assert.throws(() => resolveFeeAuthority({ ...options, env: { ...options.env, APPROVED_EVM_FEE_OWNER: "" } }),
    /owner from fee preflight/);
  assert.throws(
    () => resolveFeeAuthority({ ...options, releaseVersion: "1.0.0-rc.1" }),
    /pre-release version has no encoding in 3 bytes/,
  );
  const wrongAddress = structuredClone(addresses);
  wrongAddress.contracts.kitchen.address = identity.deployer;
  assert.throws(
    () => resolveFeeAuthority({ ...options, addresses: wrongAddress }),
    /Kitchen address differs/,
  );
  write(".github/evm-deploy-identity.json", {
    ...identity,
    deployer: "bad-address",
  });
  assert.throws(
    () => resolveFeeAuthority(options),
    /deployer in the identity file is not an address/,
  );
});

test("SVM rejects IDL mismatch and malformed or invalid signing keys before network access", async (context) => {
  const { resolveFeeAuthority } = await library;
  const { root, write } = fixture(context);
  const idl = require("./fixtures/kitchen-fee-idl.json");
  write("kitchen-release/kitchen-idl.json", idl);
  const signer = Keypair.generate();
  const key = [...signer.secretKey];
  const options = {
    family: "svm",
    root,
    apply: true,
    addresses: { programs: { kitchen: { programId: idl.address } } },
    env: { SOLANA_DEPLOYER_PRIVATE_KEY: JSON.stringify(key) },
  };
  assert.equal(
    resolveFeeAuthority(options).authority.publicKey.toBase58(),
    signer.publicKey.toBase58(),
  );
  for (const value of [
    "{malformed-secret",
    "null",
    "{}",
    "[]",
    JSON.stringify(key.slice(1)),
    ...[-1, 256, 0.5, "1"].map((byte) =>
      JSON.stringify([byte, ...key.slice(1)]),
    ),
  ]) {
    assert.throws(
      () =>
        resolveFeeAuthority({
          ...options,
          env: { SOLANA_DEPLOYER_PRIVATE_KEY: value },
        }),
      /must be a Solana JSON keypair/,
    );
  }
  assert.throws(
    () =>
      resolveFeeAuthority({
        ...options,
        env: { SOLANA_DEPLOYER_PRIVATE_KEY: JSON.stringify(Array(64).fill(0)) },
      }),
    /secretKey is invalid/,
  );
  write("kitchen-release/kitchen-idl.json", {
    ...idl,
    address: signer.publicKey.toBase58(),
  });
  assert.throws(() => resolveFeeAuthority(options), /IDL address differs/);
});

test("CLI rejects malformed Alchemy slugs before fetching release assets or touching secrets", (context) => {
  const { root, write } = fixture(context);
  for (const alchemy of [
    "base-mainnet@evil.example/",
    "base-mainnet/path",
    "",
    "https://evil.example",
  ]) {
    write(".github/chains.json", {
      evm: { "base-mainnet": { id: 8453, alchemy, native: "ETH" } },
      svm: {},
    });
    const result = spawnSync(
      process.execPath,
      [join(ROOT, ".github/scripts/update-kitchen-fee.mjs"), "--prepare"],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 5000,
        env: {
          PATH: process.env.PATH,
          CHAIN: "base-mainnet",
          FEE_USD: "1",
          KITCHEN_VERSION: "1.0.0",
          DRY_RUN: "true",
        },
      },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /invalid Alchemy network slug/);
  }
});

for (const match of [false, true]) test(`Solana apply rejects ${match ? "unpinned" : "mismatched"} release metadata before RPC`, (context) => {
  const { root, write } = fixture(context);
  const idl = require("./fixtures/kitchen-fee-idl.json");
  const release = { package: "kitchen-svm", version: "1.0.0", commit: "a".repeat(40) };
  write(".github/chains.json", {
    evm: {},
    svm: { "solana-testnet": { publicRpc: "https://rpc.invalid" } },
  });
  write("kitchen-release/manifest.json", {
    ...release,
    artifacts: [{ name: "kitchen-idl.json", sha256: match
      ? createHash("sha256").update(JSON.stringify(idl)).digest("hex") : "0".repeat(64) }],
  });
  write("kitchen-release/addresses.json", {
    ...release,
    programs: { kitchen: { programId: idl.address } },
  });
  write("kitchen-release/kitchen-idl.json", idl);
  write("kitchen-release/deploy-release.json", { id: 1, commit: release.commit });
  const offline = join(root, "offline.cjs");
  writeFileSync(offline, 'globalThis.fetch = () => { throw new Error("unexpected RPC"); };');
  const result = spawnSync(
    process.execPath,
    ["--require", offline, join(ROOT, ".github/scripts/update-kitchen-fee.mjs")],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 5000,
      env: {
        CHAIN: "solana-testnet",
        FEE_USD: "0",
        KITCHEN_VERSION: release.version,
        DRY_RUN: "false",
        SOLANA_DEPLOYER_PRIVATE_KEY: JSON.stringify([...Keypair.fromSeed(Buffer.alloc(32, 1)).secretKey]),
      },
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, match ? /GitHub Release asset bytes differ: manifest\.json/ : /digest mismatch: kitchen-idl\.json/);
});

test("receipt reads retry a transient 503, while the wallet submits only once", async (context) => {
  const { createEvmFeeClients } = await library;
  const calls = { eth_getTransactionReceipt: 0, eth_sendRawTransaction: 0 };
  const hash = `0x${"ab".repeat(32)}`;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    calls[body.method]++;
    if (
      body.method === "eth_sendRawTransaction" ||
      calls.eth_getTransactionReceipt === 1
    ) {
      response.writeHead(503);
      response.end("temporarily unavailable");
      return;
    }
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          transactionHash: hash,
          transactionIndex: "0x0",
          blockHash: hash,
          blockNumber: "0x7b",
          from: identity.deployer,
          to: identity.deployer,
          contractAddress: null,
          cumulativeGasUsed: "0x5208",
          gasUsed: "0x5208",
          effectiveGasPrice: "0x1",
          logs: [],
          logsBloom: `0x${"00".repeat(256)}`,
          status: "0x1",
          type: "0x2",
        },
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  const { client, wallet } = createEvmFeeClients({
    rpc: `http://127.0.0.1:${server.address().port}`,
    chain: { id: 1, native: "ETH" },
    name: "local-test",
    account: privateKeyToAccount(generatePrivateKey()),
  });
  assert.equal(
    (await client.getTransactionReceipt({ hash })).status,
    "success",
  );
  assert.equal(calls.eth_getTransactionReceipt, 2);
  await assert.rejects(
    wallet.request({ method: "eth_sendRawTransaction", params: ["0x00"] }),
  );
  assert.equal(calls.eth_sendRawTransaction, 1);
});

// A chain with no gas token has nothing to price a fee in. The guard lives at the `quoteFee` call
// site rather than in `nativeSymbol` alone, so this drives the CLI: reverting that argument to
// `chain.native ?? "SOL"` prices the fee in SOL and the run reaches the chain instead of refusing.
test("CLI refuses to price a fee on a chain with no native token", (context) => {
  const { root, write } = fixture(context);
  const commit = "a".repeat(40);
  const addresses = JSON.parse(
    execFileSync(
      process.execPath,
      [
        join(ROOT, ".github/scripts/evm-addresses.mjs"),
        "--identity",
        join(root, ".github/evm-deploy-identity.json"),
        "--package",
        "kitchen-evm",
        "--version",
        "1.0.0",
        "--commit",
        commit,
      ],
      { encoding: "utf8" },
    ),
  );
  write("kitchen-release/addresses.json", addresses);
  write("kitchen-release/manifest.json", {
    package: "kitchen-evm",
    version: "1.0.0",
    commit,
  });
  write(".github/chains.json", {
    evm: { "tempo-mainnet": { id: 4217, alchemy: "tempo-mainnet", native: null } },
    svm: {},
  });
  const result = spawnSync(
    process.execPath,
    [join(ROOT, ".github/scripts/update-kitchen-fee.mjs")],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 15000,
      env: {
        PATH: process.env.PATH,
        CHAIN: "tempo-mainnet",
        FEE_USD: "1",
        KITCHEN_VERSION: "1.0.0",
        DRY_RUN: "true",
        ALCHEMY_API_KEY: "test-key",
      },
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /tempo-mainnet has no native token/);
});
