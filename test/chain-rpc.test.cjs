const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { test } = require("node:test");
const table = require("../.github/chains.json");

test("testnet uses its public RPC without requiring or forwarding an Alchemy key", async () => {
  const { rpcUrl } = await import("../.github/scripts/chain-rpc.mjs");
  const chain = table.svm["solana-testnet"];
  assert.equal(rpcUrl(chain), "https://api.testnet.solana.com");
  assert.equal(rpcUrl(chain, "secret"), "https://api.testnet.solana.com");
  const output = execFileSync(
    process.execPath,
    [
      ".github/scripts/chain.mjs",
      "--target",
      "svm",
      "--chain",
      "solana-testnet",
      "--field",
      "rpc",
    ],
    {
      encoding: "utf8",
      env: { ...process.env, ALCHEMY_API_KEY: "" },
    },
  );
  assert.equal(output, "https://api.testnet.solana.com");
});

test("Alchemy networks still require a key and resolve to their existing provider", async () => {
  const { rpcUrl } = await import("../.github/scripts/chain-rpc.mjs");
  for (const chain of [
    ...Object.values(table.evm),
    ...Object.values(table.svm),
  ].filter((chain) => chain.alchemy)) {
    assert.throws(() => rpcUrl(chain), /ALCHEMY_API_KEY is required/);
    assert.equal(
      rpcUrl(chain, "secret"),
      `https://${chain.alchemy}.g.alchemy.com/v2/secret`,
    );
  }
});

test("invalid or ambiguous providers fail before any network access", async () => {
  const { rpcUrl } = await import("../.github/scripts/chain-rpc.mjs");
  for (const publicRpc of [
    "",
    "http://api.testnet.solana.com",
    "https://user:secret@example.com",
    "https://example.com?key=secret",
    "https://example.com#secret",
  ]) {
    assert.throws(() => rpcUrl({ publicRpc }));
  }
  assert.throws(
    () =>
      rpcUrl({ publicRpc: "https://example.com", alchemy: "solana-mainnet" }),
    /choose one/,
  );
  assert.throws(
    () => rpcUrl({ alchemy: "../invalid" }, "secret"),
    /invalid Alchemy/,
  );
});
