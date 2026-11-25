const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const yaml = require("js-yaml");
const script = import("../.github/scripts/activate-hypercore.mjs");

const workflowPath = ".github/workflows/activate-hypercore.yml";
const scriptPath = ".github/scripts/activate-hypercore.mjs";

test("manual workflow exposes only a protected RPC credential", () => {
  const source = readFileSync(workflowPath, "utf8");
  const workflow = yaml.load(source);
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs), ["chain"]);
  assert.equal(inputs.chain.default, "hyperevm-testnet");
  assert.deepEqual(inputs.chain.options, ["hyperevm-testnet", "hyperevm-mainnet"]);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  const rejection = workflow.jobs["reject-non-default-branch"];
  assert.equal(rejection.environment, undefined);
  assert.match(rejection.if, /github\.ref != .*default_branch/);
  assert.match(rejection.steps[0].run, /exit 1/);
  const job = workflow.jobs.rehearse;
  assert.match(job.if, /github\.ref == .*default_branch/);
  assert.equal(job.environment, "hypercore-activation");
  assert.equal(job.env.CHAIN, "${{ inputs.chain }}");
  assert.equal(job.steps[0].with["persist-credentials"], false);
  assert.deepEqual(source.match(/secrets\.\w+/g), ["secrets.KITCHEN_PREFLIGHT_ALCHEMY_API_KEY"]);
  assert.doesNotMatch(source, /upload-artifact|GITHUB_STEP_SUMMARY/);
});

test("fork step rejects missing RPC credentials before starting Anvil", () => {
  const workflow = yaml.load(readFileSync(workflowPath, "utf8"));
  const step = workflow.jobs.rehearse.steps.find((step) => step.env?.ALCHEMY_API_KEY);
  assert.match(step.run, /anvil --host 127\.0\.0\.1 --port 8545 --fork-url "\$FORK_RPC"/);
  assert.match(step.run, /cast chain-id --rpc-url http:\/\/127\.0\.0\.1:8545/);
  const result = spawnSync("bash", ["-e", "-u", "-o", "pipefail", "-c", step.run], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ALCHEMY_API_KEY: "" },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr.trim(), "Missing ALCHEMY_API_KEY");
});

test("fork step checks actual chain ID before running the rehearsal", async () => {
  const { networkConfig } = await script;
  const workflow = yaml.load(readFileSync(workflowPath, "utf8"));
  const step = workflow.jobs.rehearse.steps.find((step) => step.env?.ALCHEMY_API_KEY);
  const commands = `
    anvil() {
      test "$*" = "--host 127.0.0.1 --port 8545 --fork-url https://$RPC_HOST/v2/fixture-key --chain-id $FORK_CHAIN_ID --no-storage-caching --silent"
    }
    cast() {
      case "$*" in
        "chain-id --rpc-url https://$RPC_HOST/v2/fixture-key") echo "$FIXTURE_UPSTREAM_CHAIN_ID" ;;
        "chain-id --rpc-url http://127.0.0.1:8545") echo "$FIXTURE_LOCAL_CHAIN_ID" ;;
        *) return 1 ;;
      esac
    }
    node() {
      test "$*" = ".github/scripts/activate-hypercore.mjs"
      test -z "\${ALCHEMY_API_KEY+x}"
      test "$DRY_RUN" = "true"
      test "$PREFLIGHT" = "true"
      test -z "\${EVM_DEPLOYER_PRIVATE_KEY+x}"
      echo "rehearsal ran"
    }
  `;
  const { mkdtempSync, rmSync } = require("node:fs");
  const runnerTemp = mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "activation-"));
  try {
    for (const chain of ["hyperevm-testnet", "hyperevm-mainnet"]) {
      const { rpcHost, chainId } = networkConfig(chain);
      for (const [upstream, local, error] of [
        [chainId, chainId, null],
        [1, chainId, /Wrong upstream chain/],
        [chainId, 1, /Wrong fork chain/],
      ]) {
        const result = spawnSync("bash", ["-e", "-u", "-o", "pipefail", "-c", commands + step.run], {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            RUNNER_TEMP: runnerTemp,
            CHAIN: chain,
            DRY_RUN: step.env.DRY_RUN,
            PREFLIGHT: step.env.PREFLIGHT,
            RPC_HOST: rpcHost,
            FORK_CHAIN_ID: String(chainId),
            ALCHEMY_API_KEY: "fixture-key",
            FIXTURE_UPSTREAM_CHAIN_ID: String(upstream),
            FIXTURE_LOCAL_CHAIN_ID: String(local),
          },
        });
        if (!error) {
          assert.equal(result.status, 0, result.stderr);
          assert.match(result.stdout, /rehearsal ran/);
        } else {
          assert.equal(result.status, 1, result.stderr);
          assert.match(result.stderr, error);
          assert.doesNotMatch(result.stdout, /rehearsal ran/);
        }
      }
    }
  } finally {
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test("CLI prevents bounded preflight from entering live signer routing", () => {
  const result = spawnSync(process.execPath, [scriptPath], {
    encoding: "utf8",
    env: { CHAIN: "hyperevm-mainnet", DRY_RUN: "false", PREFLIGHT: "true" },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /PREFLIGHT requires DRY_RUN=true/);
});

test("live CLI still requires both original credentials", () => {
  for (const [env, error] of [
    [{}, /Missing ALCHEMY_API_KEY/],
    [{ ALCHEMY_API_KEY: "fixture-key" }, /Missing GitHub deployer secret/],
  ]) {
    const result = spawnSync(process.execPath, [scriptPath], {
      encoding: "utf8",
      env: { CHAIN: "hyperevm-mainnet", DRY_RUN: "false", ...env },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, error);
  }
});

test("preflight CLI uses only loopback RPC even with ambient credentials", () => {
  const preload = `
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url !== "http://127.0.0.1:8545/") {
        throw Error("Unexpected RPC: " + request.url);
      }
      const body = await request.json();
      if (body.method !== "web3_clientVersion") throw Error("Unexpected method");
      console.log("checked loopback client version");
      return Response.json({ jsonrpc: "2.0", id: body.id, result: "not-a-fork" });
    };
  `;
  const result = spawnSync(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, scriptPath],
    {
      encoding: "utf8",
      env: {
        CHAIN: "hyperevm-mainnet",
        DRY_RUN: "true",
        PREFLIGHT: "true",
        ALCHEMY_API_KEY: "fixture-key",
        EVM_DEPLOYER_PRIVATE_KEY: "invalid-fixture-key",
      },
    },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /checked loopback client version/);
  assert.match(result.stderr, /Dry run requires a local Anvil fork/);
});

async function exercise(network, chainId, role = "missing", client = {}) {
  const { activate, DEPLOYER } = await script;
  const records = [];
  await activate({
    network,
    client: { getChainId: async () => chainId, ...client },
    wallet: {
      account: { address: DEPLOYER },
      writeContract: () => assert.fail("must not send"),
    },
    info: async (type) => {
      assert.equal(type, "userRole");
      return { role };
    },
    dryRun: true,
    report: (record) => records.push(record),
    wait: () => assert.fail("must not poll"),
  });
  return records;
}

test("selected network binds Circle contracts, RPC, Core endpoint and chain ID", async () => {
  const { networkConfig } = await script;
  const mainnet = networkConfig("hyperevm-mainnet");
  const testnet = networkConfig("hyperevm-testnet");
  assert.equal(mainnet.chainId, 999);
  assert.equal(testnet.chainId, 998);
  for (const field of ["usdc", "depositWallet", "implementationCodeKeccak"])
    assert.notEqual(mainnet[field], testnet[field]);
  assert.equal(mainnet.rpcHost, "hyperliquid-mainnet.g.alchemy.com");
  assert.equal(testnet.rpcHost, "hyperliquid-testnet.g.alchemy.com");
  assert.equal(mainnet.info, "https://api.hyperliquid.xyz/info");
  assert.equal(testnet.info, "https://api.hyperliquid-testnet.xyz/info");
  assert.throws(() => networkConfig("base-mainnet"), /Select/);
  await assert.rejects(exercise(mainnet.chain, testnet.chainId), /Wrong chain/);
  await assert.rejects(exercise(testnet.chain, mainnet.chainId), /Wrong chain/);
  assert.deepEqual(await exercise(testnet.chain, testnet.chainId, "user"), [
    { status: "already-active", depositSkipped: true },
  ]);
});

test("changed Circle implementation stops before approval", async () => {
  await assert.rejects(
    exercise("hyperevm-mainnet", 999, "missing", {
      getStorageAt: async () => "0x" + "00".repeat(12) + "11".repeat(20),
      getCode: async () => "0x6000",
    }),
    /implementation changed/,
  );
});

test("oversized preflight refuses before the first log request or sleep", async () => {
  const { depositHistory } = await script;
  const records = [];
  await assert.rejects(
    depositHistory({
      client: { getLogs: () => assert.fail("must not query logs") },
      firstBlock: 1n,
      latest: 5_400_001n,
      preflight: true,
      report: (record) => records.push(record),
      wait: () => assert.fail("must not sleep"),
    }),
    /54001 windows.*activation owner/,
  );
  assert.equal(records[0].windows, "54001");
  assert.equal(records[0].minimumPacingMs, "108000000");
});

test("preflight scans the complete accepted range; operator scans are not capped", async () => {
  const { depositHistory } = await script;
  for (const [preflight, latest, expectedStarts] of [
    [true, 500n, [1n, 101n, 201n, 301n, 401n]],
    [false, 501n, [1n, 101n, 201n, 301n, 401n, 501n]],
  ]) {
    const ranges = [];
    const deposits = await depositHistory({
      client: {
        getLogs: async ({ fromBlock, toBlock }) => {
          ranges.push([fromBlock, toBlock]);
          return [];
        },
      },
      firstBlock: 1n,
      latest,
      preflight,
      report: () => {},
      wait: async (ms) => assert.equal(ms, 2_000),
    });
    assert.deepEqual(deposits, []);
    assert.deepEqual(ranges.map(([from]) => from), expectedStarts);
    assert.equal(ranges.at(-1)[1], latest);
  }
});

test("live activation rejects a wrong signer before consulting HyperCore", async () => {
  const { activate } = await script;
  await assert.rejects(
    activate({
      network: "hyperevm-mainnet",
      client: { getChainId: async () => 999 },
      wallet: { account: { address: `0x${"11".repeat(20)}` } },
      info: () => assert.fail("must not consult HyperCore"),
      dryRun: false,
    }),
    /Signer is not the Sauce deployer/,
  );
});

test("live confirmation requires both Core role and at least 1 USDC spot credit", async () => {
  const { confirmActivation } = await script;
  const totals = ["3", "0.5", "1"];
  const roles = ["missing", "user", "user"];
  const records = [];
  const waits = [];
  await confirmActivation({
    info: async (type) => {
      assert.equal(type, "spotClearinghouseState");
      return { balances: [{ coin: "USDC", token: 0, total: totals.shift() }] };
    },
    role: async () => roles.shift(),
    report: (record) => records.push(record),
    wait: async (ms) => waits.push(ms),
    pollAttempts: 3,
    transactionHash: "fixture-hash",
  });
  assert.deepEqual(waits, [10_000, 10_000]);
  assert.deepEqual(records, [
    {
      status: "activated",
      transactionHash: "fixture-hash",
      coreUsdc: "1",
      coreActivationVerified: true,
    },
  ]);
});
