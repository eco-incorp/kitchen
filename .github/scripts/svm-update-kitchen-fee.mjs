import { setTimeout as delay } from "node:timers/promises";
import { TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import {
  feeAccounts,
  ix,
  LOADER,
  readFee,
} from "./svm-kitchen-instructions.mjs";
import { assertFreshQuote } from "./kitchen-fee-quote.mjs";

export async function updateSvmFee({
  connection,
  chain,
  idl,
  authority,
  quote,
  apply = false,
  record = () => {},
  wait = delay,
}) {
  if ((await connection.getGenesisHash()) !== chain.genesis)
    throw new Error("Solana genesis hash mismatch");
  const accounts = feeAccounts(idl, authority.publicKey);
  const [program, data, config] = await connection.getMultipleAccountsInfo([
    accounts.kitchen_program,
    accounts.program_data,
    accounts.fee_config,
  ]);
  if (
    !program?.executable ||
    !program.owner.equals(LOADER) ||
    program.data.length !== 36 ||
    program.data.readUInt32LE(0) !== 2 ||
    !program.data.subarray(4).equals(accounts.program_data.toBuffer()) ||
    !data?.owner.equals(LOADER) ||
    data.data.length < 45 ||
    data.data.readUInt32LE(0) !== 3 ||
    data.data[12] !== 1 ||
    !data.data.subarray(13, 45).equals(authority.publicKey.toBuffer())
  ) {
    throw new Error(
      "fee update requires a deployed Kitchen and its current upgrade authority",
    );
  }
  const previous = readFee(idl, config);
  const result = {
    kitchen: idl.address,
    authority: authority.publicKey.toBase58(),
    feeConfig: accounts.fee_config.toBase58(),
    previousFee: previous.toString(),
    ...quote,
    apply,
  };
  record({ ...result, status: "preflight" });
  if (previous === BigInt(quote.fee)) return { ...result, status: "unchanged" };
  const latest = await connection.getLatestBlockhash();
  const message = new TransactionMessage({
    payerKey: authority.publicKey,
    recentBlockhash: latest.blockhash,
    instructions: [
      ix(idl, "set_execution_fee", accounts, { fee: BigInt(quote.fee) }),
    ],
  }).compileToV0Message();
  const transaction = new VersionedTransaction(message);
  const simulation = await connection.simulateTransaction(transaction, {
    sigVerify: false,
    commitment: "confirmed",
    accounts: {
      encoding: "base64",
      addresses: [accounts.fee_config.toBase58()],
    },
  });
  if (simulation.value.err)
    throw new Error(
      `Solana fee simulation failed: ${JSON.stringify(simulation.value.err)}`,
    );
  const simulated = simulation.value.accounts?.[0];
  if (
    !simulated ||
    BigInt(quote.fee) !==
      readFee(idl, {
        ...config,
        data: Buffer.from(simulated.data[0], "base64"),
      })
  ) {
    throw new Error("simulation did not set the requested fee");
  }
  const fee = (await connection.getFeeForMessage(message)).value;
  if (fee === null || (await connection.getBalance(authority.publicKey)) < fee)
    throw new Error("insufficient SOL for the fee update");
  if (!apply)
    return { ...result, status: "simulated", transactionFeeLamports: fee };
  assertFreshQuote(quote);
  transaction.sign([authority]);
  const signature = await connection.sendRawTransaction(
    transaction.serialize(),
    { skipPreflight: false, preflightCommitment: "confirmed" },
  );
  record({ ...result, status: "submitted", transaction: signature });
  const confirmation = await connection.confirmTransaction(
    { ...latest, signature },
    "finalized",
  );
  if (confirmation.value.err)
    throw new Error(
      `Solana fee transaction failed: ${JSON.stringify(confirmation.value.err)}`,
    );
  record({
    ...result,
    status: "finalized",
    transaction: signature,
    slot: confirmation.context.slot,
  });
  const actual = await finalizedAccount(
    connection,
    accounts.fee_config,
    confirmation.context.slot,
    wait,
  );
  if (readFee(idl, actual) !== BigInt(quote.fee))
    throw new Error("on-chain fee does not match the requested fee");

  return {
    ...result,
    status: "confirmed",
    transaction: signature,
    slot: confirmation.context.slot,
  };
}

async function finalizedAccount(connection, address, slot, wait) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await connection.getAccountInfo(address, {
        commitment: "finalized",
        minContextSlot: slot,
      });
    } catch (error) {
      // web3.js getAccountInfo wraps the JSON-RPC error, discarding its numeric code.
      if (
        attempt >= 5 ||
        !error.message?.includes("Minimum context slot has not been reached")
      )
        throw error;
      await wait(1000 * 2 ** attempt);
    }
  }
}
