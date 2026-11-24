const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { join } = require("node:path");
const { test } = require("node:test");

const verifier = import("../.github/scripts/evm-verify-kitchen.mjs");
const address = (digit) => `0x${digit.repeat(40)}`;
const word = (digit) => digit.repeat(64);
const record = {
  package: "kitchen-evm", version: "1.3.0", chain: "base-mainnet", chainId: 8453,
  smokeTested: true, router: address("1"), implementation: address("2"), kitchen: address("3"),
  probePot: address("4"), engine: address("5"),
};

test("verification uses deployed stack addresses, not the engine or predicted Pot", async () => {
  const { stackTargets } = await verifier;
  assert.deepEqual(stackTargets(record, "1.3.0", "base-mainnet", 8453), [
    ["Router", address("1")], ["Kitchen", address("2")], ["KitchenProxy", address("3")],
  ]);
  assert.throws(() => stackTargets(record, "1.3.0", "base-testnet", 84532), /record/);
  assert.throws(() => stackTargets({ ...record, smokeTested: false }, "1.3.0", "base-mainnet", 8453), /record/);
});

test("proxy constructor args come from its original creation, not the installed implementation", async () => {
  const { constructorArgs } = await verifier;
  const args = `0x${word("0").slice(40)}${"6".repeat(40)}${word("0").slice(40)}${"7".repeat(40)}${word("0").slice(1)}1`;
  const artifact = {
    bytecode: "0x60af", abi: [{ type: "constructor", inputs: [{ type: "address" }, { type: "address" }, { type: "uint256" }] }],
  };
  assert.equal(constructorArgs("KitchenProxy", artifact, `0x60AF${args.slice(2)}`), args);
  assert.throws(() => constructorArgs("KitchenProxy", artifact, `0x60ff${args.slice(2)}`), /creation bytecode/);
  assert.throws(() => constructorArgs("KitchenProxy", artifact, `0x60af${args.slice(4)}`), /constructor args/);
});

test("Pot constructor args retain its original Kitchen, owner, salt, kind and Router", async () => {
  const { constructorArgs } = await verifier;
  const artifact = {
    bytecode: "0x60ab", abi: [{ type: "constructor", inputs: ["address", "address", "bytes32", "bool", "address"].map((type) => ({ type })) }],
  };
  const args = "0".repeat(24) + "3".repeat(40) + "0".repeat(24) + "5".repeat(40)
    + word("b") + "0".repeat(63) + "1" + "0".repeat(24) + "6".repeat(40);
  assert.equal(constructorArgs("Pot", artifact, `0x60ab${args}`), `0x${args}`);
});

test("the CLI refuses missing or malformed Pot addresses before verification", () => {
  const script = join(__dirname, "../.github/scripts/evm-verify-kitchen.mjs");
  for (const [potArgs, error] of [[[], /missing --pot/], [["--pot", "--typo"], /missing --pot/],
    [["--pot", "0x123"], /Invalid --pot address/]]) {
    const run = spawnSync(process.execPath, [script, "--version", "1.3.0", "--chain", "base-mainnet",
      "--dir", "unused", "--root", "unused", ...potArgs], { encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(run.stderr, error);
  }
});

test("creation lookup waits for all deployed contracts to be indexed", async () => {
  const { loadCreation } = await verifier;
  const targets = [["Router", address("1")], ["Kitchen", address("2")]];
  const entries = [{ contractAddress: address("1"), creationBytecode: "0x6001" },
    { contractAddress: address("2"), creationBytecode: "0x6002" }];
  const replies = [entries.slice(0, 1), entries];
  const result = await loadCreation(targets, 8453, "test-key", {
    request: (url) => {
      const { searchParams } = new URL(url);
      assert.equal(searchParams.get("chainid"), "8453");
      assert.equal(searchParams.get("contractaddresses"), `${address("1")},${address("2")}`);
      return Promise.resolve(Response.json({ status: "1", message: "OK", result: replies.shift() }));
    },
    pause: () => {},
  });
  assert.equal(result.get(address("2")), "0x6002");
});

test("creation lookup does not retry denied credentials or unsupported chains", async () => {
  const { loadCreation } = await verifier;
  for (const reason of ["Invalid API Key", "Missing or unsupported chainid parameter"]) {
    await assert.rejects(loadCreation([["Router", address("1")]], 8453, "test-key", {
      request: () => Promise.resolve(Response.json({ status: "0", message: "NOTOK", result: reason })),
      pause: () => assert.fail("permanent explorer error was retried"),
    }), new RegExp(reason));
  }
});

test("source publication accepts Kitchen imports and refuses unrelated sources", async () => {
  const { assertKitchenSources } = await verifier;
  const sources = {
    "src/Kitchen.sol": {},
    "src/interfaces/IKitchenDeployer.sol": {},
    "src/interfaces/IMaverickV2Pool.sol": {},
    "src/interfaces/IPancakeInfinity.sol": {},
    "src/interfaces/IRouter.sol": {},
    "src/interfaces/IUniswapV3Pool.sol": {},
    "src/interfaces/IUniswapV4.sol": {},
    "src/libraries/PotProfile.generated.sol": {},
    "lib/openzeppelin-contracts/contracts/utils/Create2.sol": {},
  };
  assert.throws(() => assertKitchenSources({ ...sources, "src/Unrelated.sol": {} }), /outside the Kitchen scope/);
  assertKitchenSources(sources);
});

test("creation lookup recovers from timeouts and transient explorer responses", async () => {
  const { loadCreation } = await verifier;
  const pot = address("4");
  const responses = [
    () => Promise.reject(new DOMException("timed out", "TimeoutError")),
    () => new Response(new ReadableStream({
      start(controller) { controller.error(new DOMException("body timed out", "TimeoutError")); },
    })),
    () => Response.json({ status: "0", result: "Unexpected err, timeout occurred or server too busy" }),
    () => Response.json({ status: "0", result: "No transactions found" }),
    () => Response.json({ status: "1", result: [{ contractAddress: pot, creationBytecode: "0x6000" }] }),
  ];
  const creation = await loadCreation([["Pot", pot]], 8453, "test-key", {
    request: async () => responses.shift()(),
    pause: () => {},
  });
  assert.equal(creation.get(pot), "0x6000");
});

test("source verification polls the same submission past Forge's old queue window", async () => {
  const { verifySources } = await verifier;
  const endpoint = "https://api.etherscan.io/v2/api";
  const explorer = { endpoint, params: { chainid: "5042", apikey: "test-key" } };
  const contract = { contractaddress: address("1"), contractname: "src/Router.sol:Router",
    sourceCode: "{}", constructorArguments: "" };
  let posts = 0;
  let polls = 0;
  const verified = [];
  await verifySources(explorer, [contract], {
    pause: () => {},
    verified: (target) => verified.push(target),
    request: async (url, options) => {
      const { searchParams } = new URL(url);
      assert.equal(searchParams.get("chainid"), "5042");
      switch (searchParams.get("action")) {
        case "getabi":
          return Response.json({ status: "0", message: "Contract source code not verified", result: null });
        case "verifysourcecode":
          posts++;
          assert.equal(options.method, "POST");
          assert.equal(options.redirect, "error");
          assert.deepEqual(Object.fromEntries(options.body), { ...contract, constructorArguements: "" });
          return Response.json({ status: "1", result: "verificationguid" });
        case "checkverifystatus":
          assert.equal(searchParams.get("guid"), "verificationguid");
          if (++polls === 2) return Response.json({}, { status: 429 });
          if (polls < 12) return Response.json({ status: "0", result: "Pending in queue" });
          return Response.json({ status: "1", result: "Pass - Verified" });
        default:
          assert.fail("unexpected explorer action");
      }
    },
  });
  assert.deepEqual(verified, [contract]);
  assert.equal(posts, 1);
  assert.equal(polls, 12);
});

test("source verification reruns skip contracts with published ABIs and stop on rejected credentials", async () => {
  const { verifySources } = await verifier;
  const explorer = { endpoint: "https://example.invalid/api", params: {} };
  const target = { contractaddress: address("2"), contractname: "src/Kitchen.sol:Kitchen" };
  const lookup = (reply) => async (url, options) => {
    assert.equal(new URL(url).searchParams.get("action"), "getabi");
    assert.equal(options.method, "GET");
    return Response.json(reply);
  };
  const verified = [];
  await verifySources(explorer, [target], {
    request: lookup({ status: "1", result: "[]" }),
    verified: (contract) => verified.push(contract),
  });
  assert.deepEqual(verified, [target]);
  await assert.rejects(verifySources(explorer, [target], {
    request: lookup({ status: "0", result: "Invalid API Key" }),
    pause: () => assert.fail("invalid key should stop before submission"),
  }), /Invalid API Key/);
});

test("source verification retries explicit submission throttles without resending an ambiguous POST", async () => {
  const { verifySources } = await verifier;
  const explorer = { endpoint: "https://example.invalid/api", params: {} };
  const target = { contractaddress: address("2"), contractname: "src/Kitchen.sol:Kitchen" };
  let posts = 0;
  await assert.rejects(verifySources(explorer, [target], {
    pause: () => {},
    request: async (url, options) => {
      if (options.method === "GET") return Response.json({ status: "0", result: "Contract source code not verified" });
      if (++posts === 1) return Response.json({ status: "0", result: "Max calls per sec rate limit reached (5/sec)" });
      throw new TypeError("connection dropped");
    },
  }), /submission failed/);
  assert.equal(posts, 2);
});

test("a Blockscout bytecode twin cannot substitute for verification at the requested address", async () => {
  const { verifySources } = await verifier;
  const host = "https://example.invalid";
  const explorer = { host, endpoint: host + "/api", params: {} };
  const target = { contractaddress: address("2"), contractname: "src/KitchenProxy.sol:KitchenProxy" };
  let submitted = false;
  await verifySources(explorer, [target], {
    pause: () => {},
    request: async (url) => {
      const { pathname, searchParams } = new URL(url);
      assert.equal(searchParams.has("apikey"), false);
      if (pathname === `/api/v2/smart-contracts/${address("2")}`) {
        return Response.json({ creation_bytecode: "0x6000", is_verified: false, abi: [] });
      }
      if (searchParams.get("action") === "verifysourcecode") {
        submitted = true;
        return Response.json({ status: "1", result: "verificationguid" });
      }
      assert.equal(searchParams.get("action"), "checkverifystatus");
      return Response.json({ status: "1", result: "Pass - Verified" });
    },
  });
  assert.ok(submitted);
});
