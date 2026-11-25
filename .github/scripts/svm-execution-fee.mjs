import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import { json } from './release-artifacts.mjs';
import { feeAccounts, ix, LOADER, readFee, uint } from './svm-kitchen-instructions.mjs';

export function requireUpgradeAuthority(program, data, accounts, authority) {
  if (!program.executable || !program.owner.equals(LOADER) || program.data.length !== 36 || program.data.readUInt32LE(0) !== 2 ||
      !program.data.subarray(4).equals(accounts.program_data.toBuffer())) {
    throw new Error('Kitchen address is occupied by an invalid loader account');
  }
  if (!data?.owner.equals(LOADER) || data.executable || data.data.length < 45 || data.data.readUInt32LE(0) !== 3 ||
      data.data[12] !== 1 || !data.data.subarray(13, 45).equals(authority.toBuffer())) {
    throw new Error('invalid Kitchen ProgramData or current upgrade authority');
  }
}

export const feeAccountAbsent = account => !account ||
  (account.owner.equals(SystemProgram.programId) && account.data.length === 0 && !account.executable);

export async function ensureFee({ connection, idl, authority, initialFee, apply = false, minContextSlot, send = sendAndConfirmTransaction }) {
  if (!/^[1-9][0-9]*$/.test(initialFee ?? '')) throw new Error('initial fee must be a positive decimal u64');
  uint(initialFee, 8);
  if (apply && !authority.secretKey) throw new Error('Missing protected Solana signer');
  const accounts = feeAccounts(idl, authority.publicKey);
  const address = accounts.fee_config.toBase58();
  const options = { commitment: 'finalized', minContextSlot };
  const existing = await connection.getAccountInfo(accounts.fee_config, options);
  if (!feeAccountAbsent(existing)) return { address, fee: readFee(idl, existing).toString(), initialized: false };

  const program = await connection.getAccountInfo(accounts.kitchen_program, options);
  if (!program && apply) throw new Error('Kitchen must be deployed before fee initialization');
  if (program) {
    const data = await connection.getAccountInfo(accounts.program_data, options);
    requireUpgradeAuthority(program, data, accounts, authority.publicKey);
  }
  if (!apply) return { address, fee: initialFee, initialized: false, pending: true };

  const tx = new Transaction().add(ix(idl, 'initialize_execution_fee', accounts, { initial_fee: BigInt(initialFee) }));
  const signature = await send(connection, tx, [authority], {
    commitment: 'finalized', preflightCommitment: 'confirmed', minContextSlot,
  });
  const { value: [status] } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
  if (!status || status.err || status.confirmationStatus !== 'finalized' ||
      !Number.isSafeInteger(status.slot) || status.slot <= 0 || status.slot < (minContextSlot ?? 0)) {
    throw new Error('fee initialization signature is not finalized at a fresh slot');
  }
  const readback = await connection.getAccountInfoAndContext(accounts.fee_config, {
    commitment: 'finalized', minContextSlot: status.slot,
  });
  if (!Number.isSafeInteger(readback.context.slot) || readback.context.slot < status.slot) {
    throw new Error('fee readback predates confirmation slot');
  }
  const fee = readFee(idl, readback.value).toString();
  if (fee !== initialFee) throw new Error('initialized fee does not match the requested amount');

  return { address, fee, initialized: true, signature, slot: readback.context.slot };
}

async function main() {
  const { values } = parseArgs({ options: {
    apply: { type: 'boolean' }, authority: { type: 'string' }, idl: { type: 'string' },
    genesis: { type: 'string' }, 'initial-fee': { type: 'string' },
  } });
  const { apply, authority, idl, genesis, 'initial-fee': initialFee } = values;
  if (!idl || !genesis || !authority) throw new Error('Expected --idl, --genesis and --authority');

  const publicKey = new PublicKey(authority);
  let payer = { publicKey };
  if (apply) {
    let secret;
    try { secret = JSON.parse(process.env.SOLANA_DEPLOYER_PRIVATE_KEY ?? 'null'); }
    catch { throw new Error('Invalid protected Solana signer'); }
    if (!Array.isArray(secret) || secret.length !== 64 || secret.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
      throw new Error('Missing or invalid protected Solana signer');
    }
    payer = Keypair.fromSecretKey(Uint8Array.from(secret));
    if (!payer.publicKey.equals(publicKey)) throw new Error('Protected Solana signer does not match --authority');
  }

  const connection = new Connection(process.env.KITCHEN_SVM_RPC_URL ?? '', 'confirmed');
  if (await connection.getGenesisHash() !== genesis) throw new Error('Unexpected Solana cluster');
  const result = await ensureFee({ connection, idl: json(idl), authority: payer, initialFee, apply });
  console.log(JSON.stringify(result));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `fee_config=${result.address}\nexecution_fee=${result.fee}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  await main().catch(() => {
    // Provider errors can contain credentials or transaction bodies.
    console.error('Kitchen fee initialization check failed; verify cluster, inputs, authority and fee state before retrying');
    process.exitCode = 1;
  });
}
