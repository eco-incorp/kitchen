const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

let run = 0;

async function quote(t, responses, chain = "hyperevm-mainnet") {
  const directory = mkdtempSync(join(tmpdir(), "hyper-fee-test-"));
  const output = join(directory, "env");
  const env = { CHAIN: chain, RPC: "https://fixture.invalid", GITHUB_ENV: output };
  const previous = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  const request = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, env.RPC);
    assert.equal(options.method, "POST");
    const { method } = JSON.parse(options.body);
    return Response.json({
      jsonrpc: "2.0",
      id: 1,
      ...(responses[method] ?? { error: { code: -1, message: "unavailable" } }),
    });
  });
  Object.assign(process.env, env);
  try {
    await import(`../.github/scripts/hyperevm-fees.mjs?fixture=${++run}`);
    return readFileSync(output, "utf8");
  } finally {
    request.mock.restore();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

test("big-block fees cover either block type on both networks", async (t) => {
  for (const [chain, id] of [
    ["hyperevm-mainnet", "0x3e7"],
    ["hyperevm-testnet", "0x3e6"],
  ]) {
    for (const [big, small] of [
      ["0xc8", "0x64"],
      ["0x64", "0xc8"],
    ]) {
      const env = await quote(
        t,
        {
          eth_chainId: { result: id },
          eth_bigBlockGasPrice: { result: big },
          eth_gasPrice: { result: small },
        },
        chain,
      );
      assert.match(env, /HYPEREVM_MAX_FEE_PER_GAS=400\n/);
      assert.doesNotMatch(env, /(?:^|\n)ETH_GAS_PRICE=/);
      assert.doesNotMatch(env, /ETH_PRIORITY_GAS_PRICE=/);
    }
  }
});

test("wrong chain, missing, malformed and zero fee quotes fail closed", async (t) => {
  await assert.rejects(
    quote(t, { eth_chainId: { result: "0x1" } }),
    /Wrong HyperEVM chain/,
  );
  for (const result of [undefined, { result: "garbage" }, { result: "0x0" }]) {
    await assert.rejects(
      quote(t, {
        eth_chainId: { result: "0x3e7" },
        eth_bigBlockGasPrice: result,
        eth_gasPrice: { result: "0x64" },
      }),
      /missing or invalid|zero gas/,
    );
  }
});
