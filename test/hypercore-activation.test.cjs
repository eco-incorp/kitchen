const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { existsSync, mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { test } = require("node:test");
const yaml = require("js-yaml");
const script = import("../.github/scripts/activate-hypercore.mjs");

const workflowPath = ".github/workflows/activate-hypercore.yml";
const scriptPath = ".github/scripts/activate-hypercore.mjs";

test("activation is manual, default-off, and confined to the protected write job", () => {
  const source = readFileSync(workflowPath, "utf8");
  const workflow = yaml.load(source);
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs), ["chain", "activate"]);
  assert.equal(inputs.activate.type, "boolean");
  assert.equal(inputs.activate.default, false);
  assert.equal(inputs.chain.default, "hyperevm-testnet");
  assert.deepEqual(inputs.chain.options, ["hyperevm-testnet", "hyperevm-mainnet"]);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  const rejection = workflow.jobs["reject-non-default-branch"];
  assert.equal(rejection.environment, undefined);
  assert.match(rejection.if, /github\.ref != .*default_branch/);
  assert.match(rejection.steps[0].run, /exit 1/);
  const job = workflow.jobs.rehearse;
  assert.match(job.if, /github\.ref == .*default_branch.*!inputs\.activate/);
  assert.equal(job.environment, "hypercore-activation");
  assert.equal(job.env.CHAIN, "${{ inputs.chain }}");
  assert.equal(job.steps[0].with["persist-credentials"], false);
  const preflight = workflow.jobs.preflight;
  assert.match(preflight.if, /github\.repository == 'eco-incorp\/kitchen'/);
  assert.match(preflight.if, /github\.event_name == 'workflow_dispatch'/);
  assert.match(preflight.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(preflight.if, /default_branch.*inputs\.activate == true/);
  assert.equal(preflight.environment, "hypercore-activation");
  assert.equal(preflight.concurrency, undefined);
  assert.equal(preflight.outputs.status, "${{ steps.replay.outputs.status }}");
  assert.equal(preflight.steps[0].with["persist-credentials"], false);
  const check = preflight.steps.find((step) => step.id === "check");
  assert.equal(check.run, `node ${scriptPath} --preflight`);
  assert.deepEqual(check.env, {
    DRY_RUN: "false",
    ALCHEMY_API_KEY: "${{ secrets.KITCHEN_PREFLIGHT_ALCHEMY_API_KEY }}",
  });
  const replay = preflight.steps.find((step) => step.id === "replay");
  assert.equal(replay.if, "steps.check.outputs.status == 'ready'");
  assert.equal(replay.run, job.steps.at(-1).run);
  assert.deepEqual(replay.env, job.steps.at(-1).env);
  const write = workflow.jobs.activate;
  assert.equal(write.needs, "preflight");
  assert.match(write.if, /github\.repository == 'eco-incorp\/kitchen'/);
  assert.match(write.if, /github\.event_name == 'workflow_dispatch'/);
  assert.match(write.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(write.if, /needs\.preflight\.outputs\.status == 'dry-run-passed'/);
  assert.match(write.if, /github\.ref == .*default_branch.*inputs\.activate == true/);
  assert.equal(write.environment, "hypercore-activation-write");
  assert.equal(write["timeout-minutes"], 45);
  assert.deepEqual(write.concurrency, {
    group: "kitchen-production-writes",
    "cancel-in-progress": false,
  });
  assert.deepEqual(write.env, { CHAIN: "${{ inputs.chain }}" });
  assert.equal(write.steps[0].with["persist-credentials"], false);
  for (const installJob of [job, preflight, write]) {
    const install = installJob.steps.find((step) => step.run?.startsWith("npm ci"));
    assert.equal(install.run, "npm ci --ignore-scripts --no-audit --no-fund");
    assert.equal(install.env, undefined);
    assert.match(installJob.steps[0].with["sparse-checkout"], /^package-lock\.json$/m);
    assert.match(installJob.steps[0].with["sparse-checkout"], /^package\.json$/m);
  }
  const step = write.steps.at(-1);
  const replayUnderLock = write.steps.at(-2);
  assert.equal(replayUnderLock.id, "replay");
  assert.equal(replayUnderLock.run, replay.run);
  assert.deepEqual(replayUnderLock.env, {
    ...replay.env,
    ALCHEMY_API_KEY: "${{ secrets.KITCHEN_HYPERCORE_WRITE_ALCHEMY_API_KEY }}",
  });
  assert.equal(step.if, "steps.replay.outputs.status == 'dry-run-passed'");
  assert.equal(step["timeout-minutes"], 40);
  assert.deepEqual(step.env, {
    DRY_RUN: "false",
    ALCHEMY_API_KEY: "${{ secrets.KITCHEN_HYPERCORE_WRITE_ALCHEMY_API_KEY }}",
    EVM_DEPLOYER_PRIVATE_KEY: "${{ secrets.KITCHEN_HYPERCORE_DEPLOYER_PRIVATE_KEY }}",
  });
  assert.deepEqual(source.match(/secrets\.\w+/g), [
    "secrets.KITCHEN_PREFLIGHT_ALCHEMY_API_KEY",
    "secrets.KITCHEN_PREFLIGHT_ALCHEMY_API_KEY",
    "secrets.KITCHEN_PREFLIGHT_ALCHEMY_API_KEY",
    "secrets.KITCHEN_HYPERCORE_WRITE_ALCHEMY_API_KEY",
    "secrets.KITCHEN_HYPERCORE_WRITE_ALCHEMY_API_KEY",
    "secrets.KITCHEN_HYPERCORE_DEPLOYER_PRIVATE_KEY",
  ]);
  assert.doesNotMatch(source, /upload-artifact|GITHUB_STEP_SUMMARY/);
});

test("write step requires both credentials before invoking the helper", () => {
  const workflow = yaml.load(readFileSync(workflowPath, "utf8"));
  const { run } = workflow.jobs.activate.steps.at(-1);
  assert.match(run, /\nnode \.github\/scripts\/activate-hypercore\.mjs\n$/);
  for (const [env, missing] of [
    [{ EVM_DEPLOYER_PRIVATE_KEY: "fixture" }, "ALCHEMY_API_KEY"],
    [{ ALCHEMY_API_KEY: "fixture" }, "EVM_DEPLOYER_PRIVATE_KEY"],
    [{ ALCHEMY_API_KEY: "fixture", EVM_DEPLOYER_PRIVATE_KEY: " " }, "EVM_DEPLOYER_PRIVATE_KEY"],
  ]) {
    const result = spawnSync("bash", ["-e", "-u", "-o", "pipefail", "-c", run], {
      encoding: "utf8",
      env,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr.trim(), `Missing ${missing}`);
  }
  const result = spawnSync("bash", ["-e", "-u", "-o", "pipefail", "-c",
    `node() { printf '%s\\n' "$*"; }\n${run}`], {
    encoding: "utf8",
    env: { ALCHEMY_API_KEY: "fixture", EVM_DEPLOYER_PRIVATE_KEY: "fixture" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), scriptPath);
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
      if [ "$FIXTURE_REFUSE" = true ]; then
        echo "fork deposit refused" >&2
        return 1
      fi
      echo "rehearsal ran"
    }
  `;
  const runnerTemp = mkdtempSync(join(tmpdir(), "activation-"));
  try {
    for (const chain of ["hyperevm-testnet", "hyperevm-mainnet"]) {
      const { rpcHost, chainId } = networkConfig(chain);
      for (const [upstream, local, refuse, error] of [
        [chainId, chainId, false, null],
        [1, chainId, false, /Wrong upstream chain/],
        [chainId, 1, false, /Wrong fork chain/],
        [chainId, chainId, true, /fork deposit refused/],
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
            FIXTURE_REFUSE: String(refuse),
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

test("live preflight uses the selected RPC without loading a signer and reports active", () => {
  const preload = `
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const body = await request.json();
      if (request.url === "https://hyperliquid-mainnet.g.alchemy.com/v2/fixture-key"
        && body.method === "eth_chainId") {
        if (process.env.FIXTURE_RPC_ERROR === "true") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32603, message: "provider diagnostic " + request.url },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: "0x3e7" });
      }
      if (request.url === "https://api.hyperliquid.xyz/info" && body.type === "userRole") {
        return Response.json({ role: "user" });
      }
      throw Error("Unexpected request");
    };
  `;
  const cwd = mkdtempSync(join(tmpdir(), "activation-"));
  const output = join(cwd, "output");
  try {
    const run = (rpcError) => spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(preload)}`,
        resolve(scriptPath),
        "--preflight",
      ],
      {
        cwd,
        encoding: "utf8",
        env: {
          CHAIN: "hyperevm-mainnet",
          DRY_RUN: "false",
          ALCHEMY_API_KEY: "fixture-key",
          EVM_DEPLOYER_PRIVATE_KEY: "invalid-fixture-key",
          GITHUB_OUTPUT: output,
          FIXTURE_RPC_ERROR: String(rpcError),
        },
      },
    );
    const failed = run(true);
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /Activation RPC or signer request failed/);
    assert.doesNotMatch(failed.stdout + failed.stderr, /https:\/\/|fixture-key|provider diagnostic/);
    assert.equal(existsSync(output), false);

    const active = run(false);
    assert.equal(active.status, 0, active.stderr);
    assert.match(active.stdout, /"status":"already-active"/);
    assert.doesNotMatch(active.stdout + active.stderr, /https:\/\/|fixture-key/);
    assert.equal(readFileSync(output, "utf8"), "status=already-active\n");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

async function exercise(network, chainId, role = "missing", client = {}) {
  const { activate, DEPLOYER, networkConfig } = await script;
  const records = [];
  await activate({
    network: networkConfig(network),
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

test("bounded history never treats a failed window as an empty window", async () => {
  const { depositHistory } = await script;
  const queried = [];
  await assert.rejects(
    depositHistory({
      client: {
        getLogs: async ({ fromBlock }) => {
          queried.push(fromBlock);
          if (fromBlock === 101n) throw Error("fixture RPC failure");
          return [];
        },
      },
      firstBlock: 1n,
      latest: 300n,
      preflight: true,
      report: () => {},
      wait: async (ms) => assert.equal(ms, 2_000),
    }),
    /Cannot read deposit history for blocks 101-200/,
  );
  assert.deepEqual(queried, [1n, 101n]);
});

test("activation requires bounded history and a successful fork deposit before admitting a writer", async () => {
  const { activate, DEPLOYER, networkConfig, SYSTEM_ADDRESS } = await script;
  const { keccak256 } = require("viem");
  const code = "0x6000";
  const network = {
    ...networkConfig("hyperevm-mainnet"),
    fromBlock: 1,
    implementationCodeKeccak: keccak256(code),
  };
  let latest = 500n;
  const ranges = [];
  const fixture = {
    network,
    client: {
      getChainId: async () => 999,
      getStorageAt: async () => "0x" + "00".repeat(12) + "11".repeat(20),
      getCode: async () => code,
      readContract: async ({ functionName }) => ({
        token: network.usdc,
        tokenSystemAddress: SYSTEM_ADDRESS,
        paused: false,
        decimals: 6,
        newCoreAccountFee: 0n,
        balanceOf: 2_000_000n,
      })[functionName],
      getBlockNumber: async () => latest,
      getLogs: async ({ fromBlock, toBlock }) => {
        ranges.push([fromBlock, toBlock]);
        return [];
      },
      getTransactionCount: async () => 0,
      getBalance: async () => 1_000_000n,
      getGasPrice: async () => 1n,
      simulateContract: () => assert.fail("must not simulate a write"),
    },
    info: async () => ({ role: "missing" }),
    report: () => {},
    wait: async (ms) => assert.equal(ms, 2_000),
    dryRun: false,
  };
  assert.equal(await activate({ ...fixture, readOnly: true }), "ready");
  assert.deepEqual(ranges, [[1n, 100n], [101n, 200n], [201n, 300n], [301n, 400n], [401n, 500n]]);
  latest = 501n;
  await assert.rejects(activate({ ...fixture, readOnly: true }), /6 windows.*scan budget/);
  await assert.rejects(
    activate({
      ...fixture,
      wallet: {
        account: { address: DEPLOYER },
        writeContract: () => assert.fail("must not send"),
      },
    }),
    /6 windows.*scan budget/,
  );
  assert.equal(ranges.length, 5);

  latest = 1n;
  for (const refuseDeposit of [true, false]) {
    const broadcasts = [];
    let allowance = 0n;
    let balance = 2_000_000n;
    const replay = activate({
      ...fixture,
      dryRun: true,
      preflight: true,
      client: {
        ...fixture.client,
        readContract: async (request) => {
          if (request.functionName === "allowance") return allowance;
          if (request.functionName === "balanceOf") return balance;
          return fixture.client.readContract(request);
        },
        simulateContract: async (request) => {
          if (request.functionName === "deposit") {
            assert.equal(allowance, 2_000_000n);
            if (refuseDeposit) throw Error("fork deposit refused");
          }
          return { request };
        },
        waitForTransactionReceipt: async () => ({ status: "success" }),
      },
      wallet: {
        account: { address: DEPLOYER },
        writeContract: async ({ functionName, args }) => {
          broadcasts.push(functionName);
          if (functionName === "approve") allowance = args[1];
          if (functionName === "deposit") {
            balance -= args[0];
            allowance -= args[0];
          }
          return `0x${"01".repeat(32)}`;
        },
      },
    });
    if (refuseDeposit) {
      await assert.rejects(replay, /fork deposit refused/);
      assert.deepEqual(broadcasts, ["approve"]);
    } else {
      assert.equal(await replay, "dry-run-passed");
      assert.deepEqual(broadcasts, ["approve", "deposit"]);
    }
  }
});

test("live activation rejects a wrong signer before consulting HyperCore", async () => {
  const { activate, networkConfig } = await script;
  await assert.rejects(
    activate({
      network: networkConfig("hyperevm-mainnet"),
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
