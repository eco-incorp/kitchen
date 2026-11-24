// Simulates `create_pot` against a deployed kitchen and asserts the instruction succeeds.
//
// SIMULATION ONLY, so a smoke test costs nothing: the transaction is never sent. `sigVerify` stays
// false and the blockhash is fetched only because the RPC wants a well-formed message. The payer
// still has to be funded — `init` debits it for the Pot's rent, and simulation enforces that.
//
// WHY create_pot, of all the kitchen's instructions: it is the only one that needs no prior state,
// and it exercises the two things a freshly deployed kitchen can get catastrophically wrong. An
// Anchor program refuses every instruction with `DeclaredProgramIdMismatch` unless `declare_id!`
// equals the address it was deployed to, and its PDAs derive from that same id — both are compiled
// in, and the deploy pipeline patches them, so nothing else on the deploy path can see whether the
// patch was right. On-chain bytes matching the local build proves the upload, not the constant.
//
// Everything kitchen-specific is read from the DEPLOYED IDL rather than restated here: the 8-byte
// discriminator and the Pot's seed recipe both come out of it. That makes this a test of the IDL
// this deployment publishes as well as of the program — a wrong `address`, a stale discriminator or
// a mis-resolved seed all fail here, which is the point, since the IDL is what consumers build
// against.

import { readFileSync } from "node:fs";

import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { randomBytes } from "node:crypto";

// Any value inside the program's own `space > 0 && space <= MAX_POT_LEN` range. A Pot's size is a
// caller's choice with no default, so there is nothing to read from the IDL here.
const POT_SPACE = 1024;

const u32 = (value) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);

  return bytes;
};

const arg = (name) => {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1 || !process.argv[index + 1]) {
    throw new Error(`missing --${name}`);
  }

  return process.argv[index + 1];
};

const rpc = arg("rpc");
const programId = new PublicKey(arg("program"));
// The Pot's owner field. `create_pot` takes it as an `UncheckedAccount` and validates nothing about
// it by design, so a simulation needs no real engine — and asking for one would tie this test, and
// the kitchen's deploy, to an engine release the kitchen is deliberately independent of. A throwaway
// key each run makes that explicit; `--engine` overrides it if a specific one is ever wanted.
const engineProgramId = process.argv.includes("--engine")
  ? new PublicKey(arg("engine"))
  : Keypair.generate().publicKey;
const idl = JSON.parse(readFileSync(arg("idl"), "utf8"));
const payer = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(arg("payer"), "utf8"))),
);

// The IDL's own address is the first thing checked. It is what `new Program(idl)` sends every
// instruction to, so an IDL published with the wrong one produces a client that talks to another
// program (or to nothing) while this program sits at the right address working perfectly.
if (idl.address !== programId.toBase58()) {
  throw new Error(`the IDL names ${idl.address}, not the deployed ${programId.toBase58()}`);
}

const instruction = idl.instructions.find((candidate) => candidate.name === "create_pot");
if (!instruction) {
  throw new Error("the IDL carries no create_pot instruction");
}

const salt = randomBytes(32);
// A fresh salt every run, so the Pot's address is new: `init` refuses an account that already
// exists, and a fixed salt would turn the second run of this test into a failure that reads as a
// broken deployment.
const args = { salt, space: POT_SPACE };

const seedBytes = (seed, accounts) => {
  switch (seed.kind) {
    case "const":
      return Buffer.from(seed.value);
    case "account":
      return accounts[seed.path].toBuffer();
    case "arg": {
      const value = args[seed.path];
      if (value === undefined) {
        throw new Error(`the Pot's seeds name argument '${seed.path}', which this test does not set`);
      }

      return Buffer.isBuffer(value) ? value : u32(value);
    }
    default:
      throw new Error(`unsupported seed kind '${seed.kind}' in the Pot's derivation`);
  }
};

// The System Program is a constant, not a deployment fact, so it is supplied here rather than
// depended on from the IDL — a build without address resolution would otherwise fail on it.
const resolved = {
  owner: payer.publicKey,
  engine_program: engineProgramId,
  system_program: SystemProgram.programId,
};
const potAccount = instruction.accounts.find((account) => account.name === "pot");
if (!potAccount?.pda?.seeds?.length) {
  throw new Error(
    "the IDL does not resolve the Pot's PDA — it was built without ANCHOR_IDL_BUILD_RESOLUTION",
  );
}
const [pot] = PublicKey.findProgramAddressSync(
  potAccount.pda.seeds.map((seed) => seedBytes(seed, resolved)),
  programId,
);

const data = Buffer.concat([
  Buffer.from(instruction.discriminator),
  salt,
  u32(POT_SPACE),
]);

// Built in the IDL's own account order, not a hand-kept list: Anchor matches accounts positionally,
// so a reordered struct silently changes what every field means, and a copy here would not notice.
const keys = instruction.accounts.map((account) => {
  const pubkey =
    account.name === "pot"
      ? pot
      : account.address
        ? new PublicKey(account.address)
        : resolved[account.name];
  if (!pubkey) {
    throw new Error(`the IDL requires account '${account.name}', which this test does not supply`);
  }

  return { pubkey, isSigner: Boolean(account.signer), isWritable: Boolean(account.writable) };
});

console.log(`kitchen:  ${programId.toBase58()}`);
console.log(`engine:   ${engineProgramId.toBase58()} (throwaway — the kitchen validates none)`);
console.log(`payer:    ${payer.publicKey.toBase58()}`);
console.log(`pot:      ${pot.toBase58()} (salt 0x${salt.toString("hex")})`);
console.log(`accounts: ${keys.map((key) => key.pubkey.toBase58()).join(", ")}`);

const connection = new Connection(rpc, "confirmed");
const transaction = new Transaction().add(
  new TransactionInstruction({ programId, keys, data }),
);
// No signers passed, which is what keeps `sigVerify` false — web3.js sets it only when it signs.
// It also fetches the blockhash itself in that case, so none is set here.
transaction.feePayer = payer.publicKey;

const { value } = await connection.simulateTransaction(transaction);
for (const line of value.logs ?? []) {
  console.log(`  ${line}`);
}

if (value.err) {
  console.error(`SMOKE TEST FAILED: create_pot simulation errored: ${JSON.stringify(value.err)}`);
  // Named because it is the failure this test exists to catch, and it is not self-explanatory in
  // the raw logs: the program refuses everything, so nothing else it does can be observed.
  if ((value.logs ?? []).some((line) => line.includes("DeclaredProgramIdMismatch"))) {
    console.error("The kitchen's declare_id! is not the address it was deployed to.");
  }
  // Rejected before the program ran, so there are no logs to read and the bare string is all the
  // RPC says. Both causes are checked earlier in the deploy pipeline, which is why naming them here
  // is worth a line: seeing this means one of those checks is looking at something else.
  if (value.err === "AccountNotFound") {
    console.error("Either nothing is deployed at the program address, or the payer does not exist.");
  }
  process.exit(1);
}

console.log("smoke test passed");
