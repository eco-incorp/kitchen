const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { resolve } = require("node:path");
const { test } = require("node:test");
const { svm } = require("../.github/chains.json");

const READER = resolve(__dirname, "../.github/scripts/chain.mjs");
const CLUSTERS = Object.keys(svm);
const SENTINEL = "sentinel-alchemy-key-0123456789";

// The reader resolves strings only. No request is sent to the resulting endpoint.
const readField = (cluster, field, apiKey) =>
  spawnSync(process.execPath, [READER, "--target", "svm", "--chain", cluster, "--field", field], {
    encoding: "utf8",
    env: { ...process.env, ALCHEMY_API_KEY: apiKey },
  });

test("each Solana cluster's genesis hash is pinned to the network it names", () => {
  const pinned = {
    "solana-mainnet": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
    "solana-devnet": "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    "solana-testnet": "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
  };
  assert.deepEqual(Object.keys(pinned).sort(), [...CLUSTERS].sort(), "pin every Solana cluster in the table");

  for (const [cluster, genesis] of Object.entries(pinned)) {
    assert.equal(svm[cluster].genesis, genesis, `${cluster}'s genesis`);
  }

  assert.equal(new Set(Object.values(pinned)).size, CLUSTERS.length, "genesis hashes must be pairwise distinct");
});

test("the reader routes every Solana cluster to its own host, genesis and RPC", () => {
  for (const cluster of CLUSTERS) {
    const { publicRpc, alchemy, genesis } = svm[cluster];
    const host = publicRpc ? new URL(publicRpc).host : `${alchemy}.g.alchemy.com`;
    const rpc = publicRpc ?? `https://${host}/v2/${SENTINEL}`;

    for (const [field, expected] of Object.entries({ host, genesis, rpc })) {
      const result = readField(cluster, field, SENTINEL);
      assert.equal(result.status, 0, `${cluster} / ${field}: ${result.stderr}`);
      assert.equal(result.stdout, expected, `${cluster} / ${field}`);

      if (publicRpc) {
        assert.ok(!result.stdout.includes(SENTINEL), `${cluster} / ${field} returned the Alchemy key`);
        assert.ok(!result.stderr.includes(SENTINEL), `${cluster} / ${field} logged the Alchemy key`);
      }
    }

    const withoutKey = readField(cluster, "rpc", "");
    if (publicRpc) {
      assert.equal(withoutKey.status, 0, `${cluster}: ${withoutKey.stderr}`);
      assert.equal(withoutKey.stdout, publicRpc, cluster);
    } else {
      assert.notEqual(withoutKey.status, 0, `${cluster} resolved an Alchemy RPC without a key`);
      assert.match(withoutKey.stderr, /ALCHEMY_API_KEY is required/);
    }
  }
});
