// Keep the Kitchen network registry, reader, and published tables in agreement.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { test } = require("node:test");

const ROOT = resolve(__dirname, "..");
const TABLE = require(join(ROOT, ".github", "chains.json"));
const READER = join(ROOT, ".github", "scripts", "chain.mjs");

const run = (args) => execFileSync(process.execPath, [READER, ...args], { encoding: "utf8" });
const refuses = (args) => {
  try {
    run(args);
  } catch (error) {
    return error.stderr ?? "";
  }

  return null;
};

// `<chain>-<network>` throughout, ours rather than a vendor's. The whole point of the naming is that
// a dispatch never says `sepolia`, `amoy` or `mainnet-beta`, so that is asserted rather than trusted
// to review.
test("every network name is <chain>-mainnet or <chain>-testnet", () => {
  for (const name of Object.keys(TABLE.evm)) {
    assert.match(name, /^[a-z0-9]+-(mainnet|testnet)$/, `${name} does not follow <chain>-<network>`);
  }
  assert.deepEqual(Object.keys(TABLE.svm).sort(), ["solana-devnet", "solana-mainnet", "solana-testnet"]);
});

// A duplicate id or slug is the failure this table exists to prevent: two names pointing at one
// network means a dispatch for one deploys to the other, and a CREATE3 salt spent on the wrong chain
// cannot be recovered.
test("no chain id or endpoint slug is claimed twice, and every row carries both", () => {
  const ids = new Map();
  const slugs = new Map();
  for (const [name, entry] of Object.entries(TABLE.evm)) {
    assert.ok(Number.isInteger(entry.id) && entry.id > 0, `${name} has a bad id: ${entry.id}`);
    // The SHAPE of the slug, asserted here because the reader test compares its output against
    // `entry.alchemy` — so a row missing it would make both sides `undefined.g.alchemy.com` and pass.
    // This is the assertion that is not derived from the field it checks.
    assert.match(entry.alchemy ?? "", /^[a-z0-9-]+$/, `${name} has no usable endpoint slug`);
    // `native: null` is a chain with NO native token (tempo-*), which nothing can price. It must be
    // written, not omitted: the point of this assertion is that a row cannot forget its gas token,
    // and `undefined` and `null` are only distinguishable if one of them is spelled.
    assert.ok("native" in entry, `${name} does not say what its gas token is`);
    if (entry.native !== null) {
      assert.match(entry.native ?? "", /^[A-Za-z]+$/, `${name} has no gas token`);
    }
    assert.equal(ids.get(entry.id), undefined, `chain id ${entry.id} is claimed by ${ids.get(entry.id)} and ${name}`);
    ids.set(entry.id, name);
    assert.equal(slugs.get(entry.alchemy), undefined, `slug ${entry.alchemy} is claimed by ${slugs.get(entry.alchemy)} and ${name}`);
    slugs.set(entry.alchemy, name);
  }
  for (const [name, entry] of Object.entries(TABLE.svm)) {
    assert.match(entry.genesis ?? "", /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, `${name}'s genesis is not base58`);
    const endpoint = entry.publicRpc ?? entry.alchemy;
    assert.equal(Boolean(entry.publicRpc), !entry.alchemy, `${name} must select exactly one provider`);
    if (entry.publicRpc) assert.equal(new URL(entry.publicRpc).protocol, "https:");
    else assert.match(entry.alchemy, /^[a-z0-9-]+$/);
    assert.equal(slugs.get(endpoint), undefined, `endpoint ${endpoint} is claimed twice`);
    slugs.set(endpoint, name);
  }
});

// The reader is what the workflows actually call, so it is exercised on every row rather than on a
// sample: a missing field surfaces here instead of mid-dispatch.
test("the reader resolves a host and an identity for every network", () => {
  for (const [target, identity] of [["evm", "id"], ["svm", "genesis"]]) {
    for (const [name, entry] of Object.entries(TABLE[target])) {
      const host = run(["--target", target, "--chain", name, "--field", "host"]);

      assert.equal(host, entry.publicRpc ? new URL(entry.publicRpc).host : `${entry.alchemy}.g.alchemy.com`);
      // Both sides of that comparison come from the same field, so it cannot see the field being
      // absent. This can: `--field host` assembles a hostname, and a missing slug would assemble the
      // word `undefined` into one and exit 0.
      assert.doesNotMatch(host, /undefined/, `${name} resolved to a hostname built from nothing`);
      assert.equal(run(["--target", target, "--chain", name, "--field", identity]), String(entry[identity]));
    }
  }
});

// The refusal that finding 1 was about: a row that carries no slug must fail at the FIRST step of a
// dispatch, not resolve to `undefined.g.alchemy.com` and die later in `cast chain-id` on a DNS
// failure for a host nobody typed.
test("a network with no endpoint slug refuses --field host", () => {
  const dir = mkdtempSync(join(tmpdir(), "chain-table-"));
  try {
    const table = join(dir, "chains.json");
    writeFileSync(table, JSON.stringify({ evm: { "probe-mainnet": { id: 1 } } }));
    const stderr = refuses(["--table", table, "--target", "evm", "--chain", "probe-mainnet", "--field", "host"]) ?? "";

    assert.match(stderr, /has no 'alchemy'/);
    assert.match(stderr, /--field host is built from/, "the refusal must say which field was asked for");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Refusing loudly is the whole value of resolving through a table: the operator who typed a wrong
// name has spent nothing yet, and the message has to be enough to fix it.
test("the reader refuses an unknown network, target or field", () => {
  const unknown = refuses(["--target", "evm", "--chain", "base", "--field", "id"]) ?? "";
  assert.match(unknown, /'base' is not a evm network/);
  assert.match(unknown, /base-mainnet/, "the refusal must list the known networks");

  assert.match(refuses(["--target", "tvm", "--chain", "x", "--field", "id"]) ?? "", /--target must be one of/);
  assert.match(refuses(["--target", "evm", "--chain", "base-mainnet", "--field", "genesis"]) ?? "", /has no 'genesis'/);
  assert.match(refuses(["--target", "evm", "--chain", "base-mainnet"]) ?? "", /missing --field/);
});

// A field present but empty must refuse rather than resolve: an empty expected chain id would reach
// `cast chain-id` as no expectation at all and compare equal to nothing.
test("the reader refuses a field that is present but empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "chain-table-"));
  try {
    const table = join(dir, "chains.json");
    writeFileSync(table, JSON.stringify({ evm: { "probe-mainnet": { id: "", alchemy: "probe" } } }));

    assert.match(
      refuses(["--table", table, "--target", "evm", "--chain", "probe-mainnet", "--field", "id"]) ?? "",
      /has no 'id'/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The docs are where someone outside this repo looks, and nothing renders them from the table, so
// they are the copy most likely to rot.
//
// PARSED, not substring-matched. `docs.includes("1")` is true of any digit anywhere in the file, and
// both Solana names appear in the prose under their table — so a whole-file match passes with the
// table deleted, and never looks at the slug column at all. These rows are read as rows, and the
// slug is compared, because a wrong slug in the docs is a wrong endpoint documented for a network.
const docsRows = () => {
  const rows = new Map();
  for (const line of readFileSync(join(ROOT, "docs", "kitchen", "chains.md"), "utf8").split("\n")) {
    const [, name, id, native, alchemy] = /^\| `([a-z0-9-]+)` \| (—|[0-9]+) \| (\S+) \| `([^`]+)` \|$/.exec(line) ?? [];
    if (name) {
      rows.set(name, { id, native, alchemy });
    }
  }

  return rows;
};

test("Kitchen network docs match the chain table, row for row", () => {
  const rows = docsRows();
  const expected = new Map([
    ...Object.entries(TABLE.evm).map(([name, e]) => [name, { id: String(e.id), native: e.native ?? "—", alchemy: e.alchemy }]),
    ...Object.entries(TABLE.svm).map(([name, e]) => [name, { id: "—", native: "SOL", alchemy: e.publicRpc ?? e.alchemy }]),
  ]);

  assert.deepEqual(
    [...rows.keys()].sort(),
    [...expected.keys()].sort(),
    `documented but not in the table: ${[...rows.keys()].filter((n) => !expected.has(n)).join(", ") || "none"}; ` +
      `in the table but undocumented: ${[...expected.keys()].filter((n) => !rows.has(n)).join(", ") || "none"}`,
  );
  for (const [name, want] of expected) {
    assert.deepEqual(rows.get(name), want, `docs/kitchen/chains.md's row for ${name} disagrees with the table`);
  }
});

// The table can say a chain has NO native token, and that has to reach the fee updater as a refusal.
// Before tempo-* there was no such chain, and the call site read `chain.native ?? "SOL"` — so the
// first EVM chain without a gas token would have been priced in SOL, silently, against a real
// Coinbase feed. The quote helper imports no chain client, so this runs offline.
test("a chain with no native token is refused by fee pricing, never defaulted", async () => {
  const { nativeSymbol } = await import("../.github/scripts/kitchen-fee-quote.mjs");

  for (const [name, entry] of Object.entries(TABLE.evm)) {
    if (entry.native === null) {
      assert.throws(
        () => nativeSymbol(name, entry, "evm"),
        /has no native token/,
        `${name} must refuse to be priced, not fall back to a symbol`,
      );
      continue;
    }
    assert.equal(nativeSymbol(name, entry, "evm"), entry.native);
  }
  assert.equal(nativeSymbol("solana-mainnet", TABLE.svm["solana-mainnet"], "svm"), "SOL");
});
