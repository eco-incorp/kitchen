// Directs this deployer's HyperEVM transactions to big blocks, by sending Hyperliquid's
// `evmUserModify` L1 action.
//
// Usage, in two phases so the private key never enters node:
//   node .github/scripts/hyperliquid-big-blocks.mjs typed-data --chain hyperevm-mainnet --out t.json
//   SIG=$(cast wallet sign --private-key "$KEY" --data --from-file t.json)
//   node .github/scripts/hyperliquid-big-blocks.mjs send --chain hyperevm-mainnet --nonce N --signature "$SIG"
//
// WHY THIS EXISTS. HyperEVM has two block types: small blocks carry a 3,000,000 gas limit and big
// blocks 30,000,000. The engine deploy costs 4,031,689 gas and the Router 5,097,751, so neither can
// land in a small block — and 118 of the last 120 blocks were small ones. Which type an address's
// transactions target is a flag on the HyperCore user, and it is not an EVM transaction: it is an
// EIP-712-signed action POSTed to Hyperliquid's exchange API, so `cast send` cannot express it and
// no arrangement of the deploy workflow reaches it without this.
//
// PREREQUISITE THE PIPELINE CANNOT MEET. "Like any action, this requires an existing Core user to
// send" — the deployer must already exist on HyperCore, which happens by receiving a Core asset such
// as USDC. Until then this refuses with `User or API Wallet 0x… does not exist`, which is the same
// error a WRONG SIGNATURE produces; the two are told apart by the address it names. If the address
// it names is ours, the signature was fine and the account is the problem.
//
// THE SIGNING SCHEME is `sign_l1_action` from the Python SDK, which is the reference implementation
// the docs point at rather than a documented spec:
//
//   connectionId = keccak256( msgpack(action) ‖ nonce as 8 bytes big-endian ‖ 0x00 )
//   EIP-712 domain { name: "Exchange", version: "1", chainId: 1337, verifyingContract: 0x0 }
//   primaryType Agent { source: string, connectionId: bytes32 }
//
// The trailing `0x00` is "no vault address". `chainId: 1337` is a constant of the scheme and has
// nothing to do with HyperEVM's 999. `source` is "a" on mainnet and "b" on testnet, and it is inside
// the signed payload, so a signature made for one network cannot be replayed on the other — which is
// why it comes from the chain table rather than a flag.
//
// Verified end to end against the live testnet API before this shipped: signed with a throwaway key,
// the API recovered exactly that address. The docs' own debugging note is that a bad signature
// recovers a different one.
import { encode } from "@msgpack/msgpack";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const TABLE = resolve(HERE, "..", "chains.json");

const arg = (name, { required = true } = {}) => {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1 || !process.argv[index + 1]) {
    if (required) {
      throw new Error(`missing --${name}`);
    }

    return undefined;
  }

  return process.argv[index + 1];
};

const phase = process.argv[2];
const chain = arg("chain");
const table = JSON.parse(readFileSync(arg("table", { required: false }) ?? TABLE, "utf8"));
const entry = table.evm?.[chain];
if (!entry?.bigBlocksApi || !entry?.bigBlocksSource) {
  // Only HyperEVM carries these, and asking for them elsewhere is a bug in the caller rather than a
  // network that needs configuring: no other chain has two block sizes to choose between.
  throw new Error(`${chain} has no big-block configuration; only HyperEVM has two block sizes`);
}

// `usingBigBlocks: false` is the way back, and it exists because the flag persists on the Core user
// until it is unset — a deployer left on big blocks sends every later HyperEVM transaction into a
// ~60s block, which is harmless for deploys and would not be for anything else.
const action = { type: "evmUserModify", usingBigBlocks: arg("big", { required: false }) !== "false" };

if (phase === "typed-data") {
  const nonce = BigInt(arg("nonce", { required: false }) ?? Date.now());
  const nonceBytes = Buffer.alloc(8);
  nonceBytes.writeBigUInt64BE(nonce);
  const connectionId = `0x${Buffer.from(
    keccak_256(Buffer.concat([Buffer.from(encode(action)), nonceBytes, Buffer.from([0])])),
  ).toString("hex")}`;

  writeFileSync(
    arg("out"),
    `${JSON.stringify(
      {
        domain: {
          name: "Exchange",
          version: "1",
          chainId: 1337,
          verifyingContract: "0x0000000000000000000000000000000000000000",
        },
        types: {
          EIP712Domain: [
            { name: "name", type: "string" },
            { name: "version", type: "string" },
            { name: "chainId", type: "uint256" },
            { name: "verifyingContract", type: "address" },
          ],
          Agent: [
            { name: "source", type: "string" },
            { name: "connectionId", type: "bytes32" },
          ],
        },
        primaryType: "Agent",
        message: { source: entry.bigBlocksSource, connectionId },
      },
      null,
      2,
    )}\n`,
  );
  // The nonce is signed into the payload, so the send phase must use this one rather than take its
  // own clock reading.
  process.stdout.write(`nonce=${nonce}\nconnection_id=${connectionId}\n`);
} else if (phase === "send") {
  const signature = arg("signature");
  const raw = signature.replace(/^0x/, "");
  if (raw.length !== 130) {
    throw new Error(`--signature must be 65 bytes of hex, got ${raw.length / 2}`);
  }
  const response = await fetch(entry.bigBlocksApi, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      action,
      nonce: Number(arg("nonce")),
      signature: {
        r: `0x${raw.slice(0, 64)}`,
        s: `0x${raw.slice(64, 128)}`,
        v: Number.parseInt(raw.slice(128, 130), 16),
      },
      vaultAddress: null,
    }),
    signal: AbortSignal.timeout(20000),
  });
  const body = await response.text();
  process.stdout.write(`${body}\n`);

  // The API answers 200 with `{"status":"err"}` for a refusal, so the status code proves nothing and
  // the body is what has to be read. Anything but `ok` fails this step rather than letting the deploy
  // proceed into small blocks, where the transaction would simply never be included.
  let status;
  try {
    status = JSON.parse(body).status;
  } catch {
    throw new Error(`the exchange API returned something that is not JSON: ${body.slice(0, 200)}`);
  }
  if (status !== "ok") {
    throw new Error(
      `the big-block opt-in was refused. If this says the user does not exist, either the deployer ` +
        `is not yet a HyperCore user — it becomes one by receiving a Core asset such as USDC — or ` +
        `the signature is wrong. The address in the message tells you which: ours means the account, ` +
        `another address means the signature.`,
    );
  }
} else {
  throw new Error(`unknown phase '${phase ?? ""}'. Use 'typed-data' or 'send'`);
}
