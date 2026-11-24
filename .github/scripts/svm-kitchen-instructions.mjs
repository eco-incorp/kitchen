// The deployment scripts encode the release's IDL, including nested account groups.
// Unknown shapes fail closed instead of silently using an old instruction layout.
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
export const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export function uint(value, width) {
  const n = BigInt(value);
  if (n < 0n || n >= 1n << BigInt(width * 8)) throw new Error(`invalid u${width * 8}`);
  const out = Buffer.alloc(width);
  for (let i = 0; i < width; i++) out[i] = Number((n >> BigInt(i * 8)) & 255n);
  return out;
}
function encode(type, value) {
  if (value === undefined) throw new Error("missing instruction argument");
  if (type === "u64") return uint(value, 8);
  if (type === "u32") return uint(value, 4);
  if (type === "u8") return uint(value, 1);
  if (type === "bytes") return Buffer.concat([uint(value.length, 4), Buffer.from(value)]);
  if (type.array?.[0] === "u8" && value.length === type.array[1]) return Buffer.from(value);
  if (type.option) return value === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), encode(type.option, value)]);
  throw new Error(`unsupported IDL type: ${JSON.stringify(type)}`);
}
export function instruction(idl, name) {
  const ix = idl.instructions.find((i) => i.name === name);
  if (!ix || ix.discriminator?.length !== 8) throw new Error(`missing instruction: ${name}`);
  return ix;
}
export function leaves(accounts) {
  return accounts.flatMap((a) => a.accounts ? leaves(a.accounts) : [a]);
}
export function pda(idl, ixName, accountName, accounts, args = {}) {
  return pdaWithBump(idl, ixName, accountName, accounts, args)[0];
}
// The address and its canonical bump, which a cook passes back as `pot_bump`.
export function pdaWithBump(idl, ixName, accountName, accounts, args = {}) {
  const seeds = leaves(instruction(idl, ixName).accounts).find((a) => a.name === accountName)?.pda?.seeds;
  if (!seeds?.length) throw new Error(`no IDL seeds for ${accountName}`);
  return PublicKey.findProgramAddressSync(seeds.map((s) => {
    if (s.kind === "const") return Buffer.from(s.value);
    if (s.kind === "account" && accounts[s.path]) return accounts[s.path].toBuffer();
    if (s.kind === "arg") {
      const t = instruction(idl, ixName).args.find((a) => a.name === s.path)?.type;
      if (t) return encode(t, args[s.path]);
    }
    throw new Error(`unresolved PDA seed: ${JSON.stringify(s)}`);
  }), new PublicKey(idl.address));
}
export function ix(idl, name, accounts, args = {}) {
  const definition = instruction(idl, name);
  return new TransactionInstruction({
    programId: new PublicKey(idl.address),
    keys: leaves(definition.accounts).map((a) => {
      const pubkey = accounts[a.name] ?? (a.address ? new PublicKey(a.address) : undefined);
      if (!pubkey) throw new Error(`missing account: ${name}.${a.name}`);
      return { pubkey, isSigner: Boolean(a.signer), isWritable: Boolean(a.writable) };
    }),
    data: Buffer.concat([Buffer.from(definition.discriminator), ...definition.args.map((a) => encode(a.type, args[a.name]))]),
  });
}
export function feeAccounts(idl, authority) {
  const kitchen = new PublicKey(idl.address);
  const accounts = { authority, payer: authority, kitchen_program: kitchen,
    program_data: PublicKey.findProgramAddressSync([kitchen.toBuffer()], LOADER)[0],
    system_program: SystemProgram.programId };
  accounts.fee_config = pda(idl, "initialize_execution_fee", "fee_config", accounts);
  return accounts;
}
export function readFee(idl, account) {
  const discriminator = idl.accounts.find((a) => a.name === "ExecutionFeeConfig")?.discriminator;
  const type = idl.types.find((a) => a.name === "ExecutionFeeConfig")?.type;
  if (type?.kind !== "struct" || type.fields?.length !== 1 || type.fields[0].name !== "execution_fee" || type.fields[0].type !== "u64") {
    throw new Error("unsupported ExecutionFeeConfig layout");
  }
  if (!account || !account.owner.equals(new PublicKey(idl.address)) || account.executable ||
      account.data.length !== 16 || discriminator?.length !== 8 || !account.data.subarray(0, 8).equals(Buffer.from(discriminator))) {
    throw new Error("invalid canonical fee configuration");
  }
  return account.data.readBigUInt64LE(8);
}
