const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
// Tests name their dispatch ref explicitly; the runner's own GITHUB_REF (a pull request or line branch) must not leak in.
delete process.env.GITHUB_REF;

const verifier = import("../.github/scripts/evm-verify-kitchen.mjs");
test("explorer refuses unknown or absent compiler licenses", async () => {
  const { explorerLicenseType } = await verifier;
  assert.throws(() => explorerLicenseType("GPL-3.0"), /Unsupported tagged primary source license/);
  assert.throws(() => explorerLicenseType(undefined), /license: missing/);
});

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
  let readbacks = 0;
  const verified = [];
  await verifySources(explorer, [contract], {
    pause: () => {},
    verified: (target) => verified.push(target),
    request: async (url, options) => {
      const { searchParams } = new URL(url);
      assert.equal(searchParams.get("chainid"), "5042");
      switch (searchParams.get("action")) {
        case "getabi":
          assert.equal(searchParams.get("address"), contract.contractaddress);
          if (polls >= 12 && ++readbacks >= 2) return Response.json({ status: "1", result: "[]" });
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
  assert.equal(readbacks, 2);
});

test("Etherscan queue success without exact-address readback stays pending", async () => {
  const { verifySources } = await verifier;
  const explorer = { endpoint: "https://example.invalid/api", params: { chainid: "8453" } };
  const target = { contractaddress: address("2"), contractname: "src/Kitchen.sol:Kitchen" };
  const calls = [];
  await assert.rejects(verifySources(explorer, [target], {
    attempts: 1, pause: () => {}, verified: () => assert.fail("reported verification without readback"),
    request: async (url) => {
      const { searchParams } = new URL(url);
      assert.equal(searchParams.get("chainid"), "8453");
      const action = searchParams.get("action");
      calls.push(action);
      if (action === "getabi") {
        assert.equal(searchParams.get("address"), target.contractaddress);
        return Response.json({ status: "0", result: "Contract source code not verified" });
      }
      return Response.json({ status: "1", result: action === "verifysourcecode" ? "verificationguid" : "Pass - Verified" });
    },
  }), /address readback pending/);
  assert.deepEqual(calls, ["getabi", "verifysourcecode", "checkverifystatus", "getabi"]);
});

test("explorer deadline is shared across targets and rejects a late exact-address readback", async () => {
  const { verifySources } = await verifier;
  const explorer = { endpoint: "https://example.invalid/api", params: {} };
  const targets = ["1", "2", "3"].map((digit) => ({
    contractaddress: address(digit), contractname: `Contract${digit}`,
  }));
  let now = 37_000; // Preparation has already used part of the caller's absolute deadline.
  const calls = [];
  const verified = [];
  await assert.rejects(verifySources(explorer, targets, {
    deadline: 50_000, now: () => now, pause: () => assert.fail("deadline must stop immediately"),
    verified: (target) => verified.push(target),
    request: async (url, { signal }) => {
      assert.equal(signal.aborted, false);
      const query = new URL(url).searchParams;
      const action = query.get("action");
      calls.push(action);
      now += action === "checkverifystatus" ? 1_000 : 2_000;
      if (action === "getabi") {
        return query.get("address") !== address("1") && now < 50_000
          ? Response.json({ status: "0", result: "Contract source code not verified" })
          : Response.json({ status: "1", result: "[]" });
      }
      return Response.json({ status: "1", result: action === "verifysourcecode" ? "verificationguid" : "Pass - Verified" });
    },
  }), (error) => {
    assert.match(error.message, /deadline reached/);
    assert.match(error.message, new RegExp(`${address("2")}.*address readback pending`));
    assert.match(error.message, new RegExp(`${address("3")}.*queue pending`));
    assert.doesNotMatch(error.message, new RegExp(address("1")));
    return true;
  });
  assert.deepEqual(verified, [targets[0]]);
  assert.deepEqual(calls, ["getabi", "getabi", "verifysourcecode", "getabi", "verifysourcecode", "checkverifystatus", "getabi"]);
});

test("explorer deadline clamps polling pauses and stops before another vendor attempt", async () => {
  const { verifySources } = await verifier;
  const explorer = { endpoint: "https://example.invalid/api", params: {} };
  const target = { contractaddress: address("4"), contractname: "Pot" };
  let now = 0;
  let polls = 0;
  const waits = [];
  await assert.rejects(verifySources(explorer, [target], {
    deadline: 3_000, now: () => now, pause: (ms) => { waits.push(ms); now += ms; },
    verified: () => assert.fail("reported verification without readback"),
    request: async (url) => {
      switch (new URL(url).searchParams.get("action")) {
        case "getabi":
          return Response.json({ status: "0", result: "Contract source code not verified" });
        case "verifysourcecode":
          return Response.json({ status: "1", result: "verificationguid" });
        case "checkverifystatus":
          polls++;
          return Response.json({ status: "0", result: "Pending in queue" });
        default:
          assert.fail("unexpected explorer request");
      }
    },
  }), new RegExp(`deadline reached.*${address("4")}.*queue pending`));
  assert.equal(polls, 1);
  assert.deepEqual(waits, [3_000]);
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

test("Blockscout requires exact-address readback after queue success or already verified", async () => {
  const { verifySources } = await verifier;
  const host = "https://example.invalid";
  const explorer = { host, endpoint: host + "/api", params: {} };
  const target = { contractaddress: address("2"), contractname: "src/KitchenProxy.sol:KitchenProxy" };
  for (const alreadyVerified of [false, true]) {
    for (const exactAddress of [false, true]) {
      let posts = 0;
      let polls = 0;
      let reads = 0;
      const verified = [];
      const result = verifySources(explorer, [target], {
        attempts: 2, pause: () => {}, verified: (contract) => verified.push(contract),
        request: async (url) => {
          const { pathname, searchParams } = new URL(url);
          assert.equal(searchParams.has("apikey"), false);
          if (pathname === `/api/v2/smart-contracts/${target.contractaddress}`) {
            ++reads;
            return exactAddress && reads === 3
              ? Response.json({ is_verified: true })
              : Response.json({ is_verified: false, verified_twin_address_hash: address("1"), abi: [] });
          }
          if (searchParams.get("action") === "verifysourcecode") {
            posts++;
            return alreadyVerified ? Response.json({ status: "0", result: "Already verified" })
              : Response.json({ status: "1", result: "verificationguid" });
          }
          assert.equal(searchParams.get("action"), "checkverifystatus");
          polls++;
          return Response.json({ status: "1", result: "Pass - Verified" });
        },
      });
      if (exactAddress) await result;
      else await assert.rejects(result, /not yet verified at exact addresses/);
      assert.deepEqual(verified, exactAddress ? [target] : []);
      assert.equal(posts, 1);
      assert.equal(polls, alreadyVerified ? 0 : 1);
      assert.equal(reads, 3);
    }
  }
});

test("a Blockscout reply without is_verified means not verified only for an indexed contract", async () => {
  const { verifySources } = await verifier;
  const host = "https://example.invalid";
  const explorer = { host, endpoint: host + "/api", params: {} };
  const target = { contractaddress: address("2"), contractname: "src/Router.sol:Router" };
  const unverified = { creation_bytecode: "0x6001", deployed_bytecode: "0x6001", implementations: [], proxy_type: null };
  const verify = async (first, last) => {
    let posts = 0;
    let reads = 0;
    const verified = [];
    const result = verifySources(explorer, [target], {
      attempts: 2, pause: () => {}, verified: (contract) => verified.push(contract),
      request: async (url) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname.startsWith("/api/v2/")) return Response.json(++reads < 3 ? first : last);
        if (searchParams.get("action") === "checkverifystatus") return Response.json({ status: "1", result: "Pass - Verified" });
        posts++;
        return Response.json({ status: "1", result: "verificationguid" });
      },
    });
    return { error: await result.then(() => undefined, (error) => error), posts, verified };
  };

  // The source is submitted, and counts only once the explorer says so for this address.
  const published = await verify(unverified, { ...unverified, is_verified: true });
  assert.equal(published.error, undefined);
  assert.equal(published.posts, 1);
  assert.deepEqual(published.verified, [target]);

  const silent = await verify(unverified, unverified);
  assert.match(silent.error.message, /not yet verified at exact addresses/);
  assert.deepEqual(silent.verified, []);

  // Any other reply without a status says nothing about the contract, so nothing is submitted.
  for (const reply of [{}, { deployed_bytecode: "0x" }, { deployed_bytecode: null }, { ...unverified, is_verified: null }]) {
    const { error, posts, verified } = await verify(reply, reply);
    assert.match(error.message, /did not return verification status/);
    assert.equal(posts, 0);
    assert.deepEqual(verified, []);
  }
});

test("protected submission requires recorded environment approval and the approved release and creation bytes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kitchen-explorer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(__dirname, "..", "evm");
  const script = join(__dirname, "..", ".github/scripts/evm-verify-kitchen.mjs");
  const commit = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const release = { package: "kitchen-evm", version: "1.3.0", commit };
  const contracts = Object.fromEntries(["Router", "Kitchen", "KitchenProxy", "Pot"].map((name) => [
    name, { bytecode: "0x6001", abi: name === "KitchenProxy"
      ? [{ type: "constructor", inputs: [{ type: "address" }] }] : [] },
  ]));
  const abis = JSON.stringify({ contracts });
  const sha256 = createHash("sha256").update(abis).digest("hex");
  const manifest = { ...release, abis: { sha256 } };
  const deployment = {
    package: release.package, version: release.version, chain: "ink-mainnet", chainId: 57073, smokeTested: true,
    abisSha256: sha256, router: address("1"), implementation: address("2"), kitchen: address("3"), verificationPot: address("4"),
  };
  const writeJson = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data));
  writeJson("manifest.json", manifest);
  writeJson("addresses.json", { ...release, contracts: {
    router: { address: deployment.router },
    kitchenImplementation: { address: deployment.implementation },
    kitchen: { address: deployment.kitchen },
  } });
  writeJson("deployment-kitchen-ink-mainnet.json", deployment);
  writeFileSync(join(dir, "abis.json"), abis);
  writeFileSync(join(dir, "forge"), `#!/bin/sh
[ "\${FOUNDRY_FFI-unset}" = "false" ] || exit 1
[ -z "\${ETHERSCAN_API_KEY+x}\${GH_TOKEN+x}\${GITHUB_TOKEN+x}\${FOUNDRY_RPC_URL+x}\${EXPECTED_VERIFICATION_BINDING+x}\${NODE_OPTIONS+x}" ] || exit 1
case "$3" in
bytecode) printf '0x6001\\n';;
standardJson) printf '%s\\n' '{"sources":{"src/Router.sol":{"content":"/*\\n// SPDX-License-Identifier: MIT\\n*/"},"src/KitchenProxy.sol":{"content":"/* SPDX-License-Identifier: MIT */"}},"settings":{}}';;
metadata) printf '%s\\n' '{"compiler":{"version":"0.8.27+commit.12345678"},"sources":{"src/Router.sol":{"license":"LicenseRef-Eco-Proprietary-1.1"},"src/Kitchen.sol":{"license":"LicenseRef-Eco-Proprietary-1.1"},"src/Pot.sol":{"license":"LicenseRef-Eco-Proprietary-1.1"},"src/KitchenProxy.sol":{"license":"MIT"}}}';;
*) exit 1;;
esac
`, { mode: 0o700 });
  const trace = join(dir, "trace");
  const output = join(dir, "output");
  const preload = join(dir, "mock-explorer.cjs");
  const argsWord = address("5").slice(2).padStart(64, "0");
  writeFileSync(preload, `
const assert = require("node:assert/strict");
const { appendFileSync } = require("node:fs");
const verifiedAddresses = new Set();
globalThis.fetch = async (url, options) => {
  const { origin, pathname, searchParams } = new URL(url);
  if (origin === "https://api.github.com") {
    assert.equal(options.headers.authorization, "Bearer synthetic-gh-token");
    assert.equal(options.method ?? "GET", "GET");
    const name = "release-deploy";
    const policy = { id: 17, name, protection_rules: [
      { type: "required_reviewers", prevent_self_review: true, reviewers: [{ reviewer: { id: 2 } }] },
    ] };
    const replies = {
      ["/repos/eco-incorp/kitchen/environments/" + name]: policy,
      "/repos/eco-incorp/kitchen/actions/runs/31": { id: 31, run_attempt: 1, event: "workflow_dispatch",
        head_branch: "main", head_sha: "${release.commit}", actor: { id: 1 } },
      "/repos/eco-incorp/kitchen/actions/runs/31/approvals": process.env.NO_APPROVAL ? [] :
        [{ state: "approved", user: { id: 2 }, environments: [{ id: 17, name }] }],
    };
    assert.ok(Object.hasOwn(replies, pathname));
    return Response.json(replies[pathname]);
  }
  appendFileSync(${JSON.stringify(trace)}, options.method + "\\n");
  assert.equal(origin, "https://explorer.inkonchain.com");
  assert.deepEqual([...searchParams.keys()].sort(),
    pathname !== "/api" ? [] : searchParams.has("guid") ? ["action", "guid", "module"] : ["action", "module"]);
  if (pathname.startsWith("/api/v2/smart-contracts/")) {
    assert.equal(options.method, "GET");
    assert.match(pathname, /^\\/api\\/v2\\/smart-contracts\\/0x[1-4]{40}$/);
    const args = pathname.endsWith(${JSON.stringify(deployment.kitchen)})
      ? (process.env.CHANGED_CREATION ? "${address("6").slice(2).padStart(64, "0")}" : "${argsWord}") : "";
    return Response.json({ creation_bytecode: "0x6001" + args, is_verified: verifiedAddresses.has(pathname.split("/").at(-1)) });
  }
  if (searchParams.get("action") === "verifysourcecode") {
    assert.equal(options.method, "POST");
    const address = options.body.get("contractaddress");
    assert.match(address, /^0x[1-4]{40}$/);
    assert.equal(options.body.get("constructorArguments"), address === "${deployment.kitchen}" ? "${argsWord}" : "");
    assert.equal(options.body.get("compilerversion"), "v0.8.27+commit.12345678");
    assert.equal(options.body.get("licenseType"), address === "${deployment.kitchen}" ? "3" : "1");
    assert.ok(JSON.parse(options.body.get("sourceCode")).sources["src/Router.sol"]);
    assert.doesNotMatch(options.body.toString(), /synthetic-gh-token/);
    appendFileSync(${JSON.stringify(trace)}, address + "\\n");
    if (process.env.EXPLORER_REJECT) {
      return Response.json({ status: "0", result: "Rejected " + process.env.ETHERSCAN_API_KEY });
    }
    return Response.json({ status: "1", result: address });
  }
  assert.equal(searchParams.get("action"), "checkverifystatus");
  assert.equal(options.method, "GET");
  const address = searchParams.get("guid");
  assert.match(address, /^0x[1-4]{40}$/);
  verifiedAddresses.add(address);
  return Response.json({ status: "1", result: "Pass - Verified" });
};
`);
  const args = ["--version", release.version, "--chain", deployment.chain, "--dir", dir, "--root", root,
    "--pot", deployment.verificationPot];
  const run = (flags, env = {}) => {
    writeFileSync(trace, "");
    return spawnSync(process.execPath, ["--require", preload, script, ...flags, ...args], {
      encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, NODE_OPTIONS: "",
        ETHERSCAN_API_KEY: "", GH_TOKEN: "", EXPECTED_VERIFICATION_BINDING: "",
        GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: "", CHANGED_CREATION: "", ...env },
    });
  };

  const preflight = run(["--preflight"], { GITHUB_OUTPUT: output });
  assert.equal(preflight.status, 0, preflight.stderr);
  assert.doesNotMatch(readFileSync(trace, "utf8"), /POST/);
  const binding = /^binding=([0-9a-f]{64})\n$/.exec(readFileSync(output, "utf8"))[1];
  const authorized = { EXPECTED_VERIFICATION_BINDING: binding,
    ETHERSCAN_API_KEY: "synthetic-explorer-key", GH_TOKEN: "synthetic-gh-token", GITHUB_TOKEN: "synthetic-github-token",
    GITHUB_REPOSITORY: "eco-incorp/kitchen", GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main", GITHUB_RUN_ID: "31", GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: release.commit,
    FOUNDRY_RPC_URL: "synthetic-rpc-url", FOUNDRY_FFI: "true" };

  const refused = run(["--submit"], { ...authorized, NO_APPROVAL: "1" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /no valid GitHub approval/);
  assert.equal(readFileSync(trace, "utf8"), "");
  const noBinding = run(["--submit"], { ...authorized, EXPECTED_VERIFICATION_BINDING: "" });
  assert.equal(noBinding.status, 1);
  assert.match(noBinding.stderr, /EXPECTED_VERIFICATION_BINDING is required/);
  assert.equal(readFileSync(trace, "utf8"), "");

  const mixedModes = run(["--preflight", "--submit"], authorized);
  assert.equal(mixedModes.status, 1);
  assert.match(mixedModes.stderr, /cannot be combined/);
  assert.equal(readFileSync(trace, "utf8"), "");

  writeJson("deployment-kitchen-ink-mainnet.json", { ...deployment, router: address("9") });
  const wrongRouter = run(["--submit"], authorized);
  assert.equal(wrongRouter.status, 1);
  assert.match(wrongRouter.stderr, /Router address.*release/);
  assert.equal(readFileSync(trace, "utf8"), "");
  writeJson("deployment-kitchen-ink-mainnet.json", deployment);

  writeJson("manifest.json", { ...manifest, note: "changed after preflight" });
  const changedRelease = run(["--submit"], authorized);
  assert.equal(changedRelease.status, 1);
  assert.match(changedRelease.stderr, /does not match the preflight/);
  assert.doesNotMatch(readFileSync(trace, "utf8"), /POST/);
  writeJson("manifest.json", manifest);

  const changedCreation = run(["--submit"], { ...authorized, CHANGED_CREATION: "1" });
  assert.equal(changedCreation.status, 1);
  assert.match(changedCreation.stderr, /does not match the preflight/);
  assert.doesNotMatch(readFileSync(trace, "utf8"), /POST/);

  const forgePath = join(dir, "forge");
  const forge = readFileSync(forgePath, "utf8");
  const potLicense = '"src/Pot.sol":{"license":"LicenseRef-Eco-Proprietary-1.1"}';
  assert.ok(forge.includes(potLicense));
  for (const [metadata, message] of [
    ['"src/Pot.sol":{"license":"GPL-3.0"}', /license: GPL-3\.0/],
    ['"src/Pot.sol":{}', /license: missing/],
  ]) {
    writeFileSync(forgePath, forge.replace(potLicense, metadata));
    const invalidLicense = run(["--submit"], authorized);
    assert.equal(invalidLicense.status, 1, invalidLicense.stderr);
    assert.match(invalidLicense.stderr, message);
    assert.doesNotMatch(readFileSync(trace, "utf8"), /POST/);
  }
  writeFileSync(forgePath, forge);

  const denied = run(["--submit"], { ...authorized, EXPLORER_REJECT: "1" });
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /submission failed: Rejected \[REDACTED\]/);
  assert.doesNotMatch(denied.stdout + denied.stderr, /synthetic-| verified on chain/);

  const submitted = run(["--submit"], authorized);
  assert.equal(submitted.status, 0, submitted.stderr);
  assert.doesNotMatch(submitted.stdout + submitted.stderr, /synthetic-/);
  assert.equal(submitted.stdout.match(/ verified on chain 57073/g)?.length, 4);
  assert.deepEqual(readFileSync(trace, "utf8").match(/^0x[1-4]{40}$/gm), [
    deployment.router, deployment.implementation, deployment.kitchen, deployment.verificationPot,
  ]);
});

test("explorer workflow confines submission and its credentials to the opted-in protected job", () => {
  const { load } = require("js-yaml");
  const workflow = load(readFileSync(join(__dirname, "../.github/workflows/verify-kitchen-evm.yml"), "utf8"));
  const { preflight, submit } = workflow.jobs;
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  const { type, default: submitDefault } = workflow.on.workflow_dispatch.inputs.submit;
  assert.equal(type, "boolean");
  assert.equal(submitDefault, false);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(preflight.permissions, undefined);
  assert.deepEqual(submit.permissions, { actions: "read", contents: "read" });
  assert.equal(preflight.environment, undefined);
  assert.equal(submit.environment, "release-deploy");
  assert.equal(submit.needs, "preflight");
  assert.match(submit.if, /github\.repository == 'eco-incorp\/kitchen'/);
  assert.match(submit.if, /github\.event_name == 'workflow_dispatch'/);
  assert.match(submit.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(submit.if, /inputs\.submit == true/);
  assert.ok(submit.if.includes(preflight.if));

  const preflightStep = preflight.steps.find(({ id }) => id === "verification");
  assert.match(preflightStep.run, /evm-verify-kitchen\.mjs --preflight /);
  assert.equal(preflight.outputs.binding, "${{ steps.verification.outputs.binding }}");
  assert.equal(submit.steps.find(({ with: options }) => options?.path === "release-source").with.ref,
    "${{ needs.preflight.outputs.tag }}");
  const writes = submit.steps.filter(({ run }) => run?.includes(" --submit "));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].env.EXPECTED_VERIFICATION_BINDING, "${{ needs.preflight.outputs.binding }}");
  assert.equal(writes[0].env.GH_TOKEN, "${{ github.token }}");
  assert.equal(writes[0].env.ETHERSCAN_API_KEY, "${{ secrets.ETHERSCAN_API_KEY }}");
  assert.doesNotMatch(JSON.stringify(preflight), / --submit /);
});
