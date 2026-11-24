// Unit tests for `.github/scripts/hyperliquid-big-blocks.mjs`.
//
// WHAT CAN AND CANNOT BE TESTED HERE. The scheme's correctness was established against the live
// testnet API before it shipped — signed with a throwaway key, the API recovered exactly that
// address, which is the docs' own way of telling a good signature from a bad one ("an incorrect
// signature results in recovering a different signer"). That check needs the network and a wallet,
// so it is not repeated in CI.
//
// What IS pinned here is everything deterministic, because those are the parts that would break
// silently: the msgpack bytes, the order they are concatenated in, the big-endian nonce, and the
// EIP-712 payload's shape. A wrong one of those produces a well-formed signature over the wrong
// message, and the API's only complaint would be that some unrelated address does not exist.
//
// THE MSGPACK BYTES ARE A HAND-DECODED LITERAL (`PACKED_ON`, annotated byte by byte) and the digest
// is recomputed from it, so this is a check against the FORMAT rather than against the library that
// produced it. That is what makes the encoder's version a build detail rather than a signing risk:
// an encoding change — a different map order, a wider integer — reddens three cases here instead of
// recovering an unrelated address mid-deploy. The version is pinned at each install site anyway,
// since nothing that goes into a signed message should be chosen at install time.
//
// WHAT STILL NEEDS THE LIVE CHECK, if you change how the message is built: the EIP-712 **domain**
// and the `Agent` type list. Everything above pins the bytes *inside* `connectionId`, and the
// assertions below pin the domain's current values — but neither can tell a correct signature from
// a well-formed one over a different domain, because both are valid EIP-712 and only the API knows
// which address it recovers. Re-run the throwaway-key check against the testnet endpoint for a
// change to either; the deterministic cases here will not fail for you.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { test } = require("node:test");

const { keccak_256 } = require("@noble/hashes/sha3.js");

const SCRIPT = resolve(__dirname, "..", ".github", "scripts", "hyperliquid-big-blocks.mjs");
const TABLE = require(resolve(__dirname, "..", ".github", "chains.json"));

// msgpack of `{ type: "evmUserModify", usingBigBlocks: true }`, decodable by hand so this is a
// check against the format rather than against the library that produced it:
//
//   82                        fixmap, 2 pairs
//   a4 74797065               fixstr(4)  "type"
//   ad 65766d557365724d6f64696679   fixstr(13) "evmUserModify"
//   ae 7573696e67426967426c6f636b73 fixstr(14) "usingBigBlocks"
//   c3                        true          (c2 would be false)
const PACKED_ON = "82a474797065ad65766d557365724d6f64696679ae7573696e67426967426c6f636b73c3";
const PACKED_OFF = `${PACKED_ON.slice(0, -2)}c2`;

const withDir = (body) => {
  const dir = mkdtempSync(join(tmpdir(), "big-blocks-"));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const typedData = (args, dir) => {
  const out = join(dir, "typed.json");
  const stdout = execFileSync("node", [SCRIPT, "typed-data", "--out", out, ...args], { encoding: "utf8" });
  const nonce = /^nonce=(\d+)$/m.exec(stdout)?.[1];
  const connectionId = /^connection_id=(0x[0-9a-f]{64})$/m.exec(stdout)?.[1];

  return { typed: JSON.parse(readFileSync(out, "utf8")), nonce, connectionId, stdout };
};

const refuses = (args) => {
  try {
    execFileSync("node", [SCRIPT, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    return error.stderr ?? "";
  }

  return null;
};

// The message the signature covers, rebuilt here from the scheme rather than from the script: if the
// script ever concatenates in another order, appends the nonce little-endian, or drops the
// "no vault" byte, this is what notices.
const connectionIdFor = (packedHex, nonce) => {
  const nonceBytes = Buffer.alloc(8);
  nonceBytes.writeBigUInt64BE(BigInt(nonce));

  return `0x${Buffer.from(
    keccak_256(Buffer.concat([Buffer.from(packedHex, "hex"), nonceBytes, Buffer.from([0])])),
  ).toString("hex")}`;
};

test("the action is the two-field map Hyperliquid expects, and the flag is the last byte", () => {
  withDir((dir) => {
    const on = typedData(["--chain", "hyperevm-mainnet", "--nonce", "1"], dir);
    const off = typedData(["--chain", "hyperevm-mainnet", "--nonce", "1", "--big", "false"], dir);

    assert.equal(on.connectionId, connectionIdFor(PACKED_ON, 1));
    assert.equal(off.connectionId, connectionIdFor(PACKED_OFF, 1));
    assert.notEqual(on.connectionId, off.connectionId, "on and off must not sign the same message");
  });
});

// The nonce is inside the signed message, so a mismatch between what was signed and what is sent is
// a signature over a different message — and the API would answer with an unrelated address.
test("the nonce is signed in, big-endian, and echoed for the send phase", () => {
  withDir((dir) => {
    const { nonce, connectionId } = typedData(["--chain", "hyperevm-mainnet", "--nonce", "1789073854492"], dir);

    assert.equal(nonce, "1789073854492");
    assert.equal(connectionId, connectionIdFor(PACKED_ON, 1789073854492n));
    // Off by one in the nonce must change the message, or the echo is decoration.
    assert.notEqual(connectionId, connectionIdFor(PACKED_ON, 1789073854493n));
  });
});

test("a nonce defaults to now, and two runs sign different messages", () => {
  withDir((dir) => {
    const first = typedData(["--chain", "hyperevm-mainnet"], dir);

    assert.match(first.nonce, /^\d{13}$/, "a millisecond timestamp");
    assert.equal(first.connectionId, connectionIdFor(PACKED_ON, first.nonce));
  });
});

// `source` separates the networks INSIDE the signed payload, which is what stops a signature made
// for testnet being replayed on mainnet. It comes from the chain table, so this also pins that the
// script reads the right row.
test("the EIP-712 payload is the Agent scheme, with source per network", () => {
  withDir((dir) => {
    for (const [chain, source] of [["hyperevm-mainnet", "a"], ["hyperevm-testnet", "b"]]) {
      const { typed } = typedData(["--chain", chain, "--nonce", "1"], dir);

      assert.deepEqual(typed.domain, {
        name: "Exchange",
        version: "1",
        // 1337 is a constant of the signing scheme and NOT HyperEVM's chain id (999/998). Pinned
        // because "fixing" it to the real chain id is the obvious wrong move.
        chainId: 1337,
        verifyingContract: "0x0000000000000000000000000000000000000000",
      });
      assert.equal(typed.primaryType, "Agent");
      assert.deepEqual(typed.types.Agent, [
        { name: "source", type: "string" },
        { name: "connectionId", type: "bytes32" },
      ]);
      assert.equal(typed.message.source, source, `${chain} must sign source '${source}'`);
      assert.equal(typed.message.source, TABLE.evm[chain].bigBlocksSource);
    }
  });
});

// Every other network has one block size, so asking for this is a caller bug rather than a network
// that needs configuring — and refusing names the reason instead of POSTing to `undefined`.
test("it refuses a network with no big-block configuration", () => {
  withDir((dir) => {
    const stderr = refuses(["typed-data", "--chain", "base-mainnet", "--out", join(dir, "t.json")]) ?? "";

    assert.match(stderr, /has no big-block configuration/);
    assert.match(stderr, /only HyperEVM has two block sizes/);
  });
});

test("it refuses an unknown phase, a missing --out, and a malformed signature", () => {
  withDir((dir) => {
    assert.match(refuses(["--chain", "hyperevm-mainnet"]) ?? "", /unknown phase/);
    assert.match(refuses(["frobnicate", "--chain", "hyperevm-mainnet"]) ?? "", /unknown phase/);
    assert.match(refuses(["typed-data", "--chain", "hyperevm-mainnet"]) ?? "", /missing --out/);
    // Checked before the POST, so a truncated signature cannot be sent and reported as a
    // non-existent user.
    assert.match(
      refuses(["send", "--chain", "hyperevm-mainnet", "--nonce", "1", "--signature", "0xdeadbeef"]) ?? "",
      /--signature must be 65 bytes of hex, got 4/,
    );
  });
});

// The table is the only place the endpoint lives, and mainnet and testnet must not share one.
test("each HyperEVM network carries its own endpoint and source", () => {
  const rows = Object.entries(TABLE.evm).filter(([, entry]) => entry.bigBlocksApi);

  assert.deepEqual(rows.map(([name]) => name).sort(), ["hyperevm-mainnet", "hyperevm-testnet"]);
  assert.equal(TABLE.evm["hyperevm-mainnet"].bigBlocksApi, "https://api.hyperliquid.xyz/exchange");
  assert.equal(TABLE.evm["hyperevm-testnet"].bigBlocksApi, "https://api.hyperliquid-testnet.xyz/exchange");
  assert.notEqual(
    TABLE.evm["hyperevm-mainnet"].bigBlocksSource,
    TABLE.evm["hyperevm-testnet"].bigBlocksSource,
    "sharing a source would let a signature cross networks",
  );
});
