import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  BaseError,
  createPublicClient,
  createTestClient,
  createWalletClient,
  getAddress,
  http,
  isHash,
  keccak256,
  parseAbi,
  parseAbiItem,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const DEPLOYER = "0x6Ab56944462222A2405ffb87d01A29e37890abC3";
export const SYSTEM_ADDRESS = "0x2000000000000000000000000000000000000000";
export const AMOUNT = 2_000_000n;
const HISTORY_WINDOW = 100n;
const HISTORY_PACING_MS = 2_000;
const HISTORY_BACKOFF_MS = [10_000, 20_000, 40_000];
const PREFLIGHT_RPC_TIMEOUT_MS = 10_000;
// Reserve five minutes of the 15-minute job for setup and the local rehearsal.
const PREFLIGHT_HISTORY_BUDGET_MS = 600_000n;
const IMPLEMENTATION_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const ABI = parseAbi([
  "function token() view returns (address)",
  "function tokenSystemAddress() view returns (address)",
  "function paused() view returns (bool)",
  "function newCoreAccountFee() view returns (uint64)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function deposit(uint256,uint32)",
]);
const TRANSFER = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)",
);

export function networkConfig(chain) {
  if (!["hyperevm-mainnet", "hyperevm-testnet"].includes(chain))
    throw Error("Select hyperevm-mainnet or hyperevm-testnet");
  const entry = JSON.parse(
    readFileSync(new URL("../chains.json", import.meta.url)),
  ).evm[chain];
  return {
    ...entry.activation,
    chain,
    chainId: entry.id,
    rpcHost: `${entry.alchemy}.g.alchemy.com`,
    info: entry.bigBlocksApi.replace(/\/exchange$/, "/info"),
  };
}

export async function activate({
  network,
  client,
  wallet,
  info,
  dryRun,
  preflight = false,
  readOnly = false,
  report,
  wait,
  pollAttempts = 24,
}) {
  if (preflight && !dryRun) throw Error("PREFLIGHT requires DRY_RUN=true");

  const {
    chain,
    usdc,
    depositWallet,
    implementationCodeKeccak,
    fromBlock: checkpoint,
    chainId,
  } = network;
  const firstBlock = BigInt(checkpoint);
  const read = (address, functionName, args = []) =>
    client.readContract({ address, abi: ABI, functionName, args });
  const role = async () => {
    const response = await info("userRole");
    if (!["missing", "user"].includes(response.role))
      throw Error("Unexpected HyperCore account role");
    return response.role;
  };
  if ((await client.getChainId()) !== chainId)
    throw Error(`Wrong chain: expected ${chain} (${chainId})`);
  if (!readOnly && getAddress(wallet.account.address) !== DEPLOYER)
    throw Error("Signer is not the Sauce deployer");
  if ((await role()) === "user") {
    report({ status: "already-active", depositSkipped: true });
    return "already-active";
  }
  const implementationSlot = await client.getStorageAt({
    address: depositWallet,
    slot: IMPLEMENTATION_SLOT,
  });
  const implementation = getAddress(`0x${implementationSlot.slice(-40)}`);
  const code = await client.getCode({ address: implementation });
  if (!code || keccak256(code) !== implementationCodeKeccak)
    throw Error("Circle deposit implementation changed; review before using");
  if (
    getAddress(await read(depositWallet, "token")) !== usdc ||
    getAddress(await read(depositWallet, "tokenSystemAddress")) !==
      SYSTEM_ADDRESS ||
    (await read(depositWallet, "paused")) ||
    (await read(usdc, "decimals")) !== 6
  ) {
    throw Error("Unexpected or paused Circle USDC deposit contract");
  }
  // Core charges a quote-token activation fee even when the contract's forwarding fee is zero.
  const fee = await read(depositWallet, "newCoreAccountFee");
  if (fee > 100_000_000n)
    throw Error("Activation fee exceeds the 1 USDC budget");
  const latest = await client.getBlockNumber();
  if (latest < firstBlock)
    throw Error("RPC is behind the activation checkpoint");
  const deposits = await depositHistory({
    client,
    depositWallet,
    firstBlock,
    latest,
    preflight: readOnly || preflight || !dryRun,
    wait,
    report,
  });
  if (deposits.length) {
    const { transactionHash } = deposits.at(-1);
    if (typeof transactionHash !== "string" || !isHash(transactionHash))
      throw Error("Prior deposit has an invalid transaction hash");
    report({ status: "prior-deposit-found", transactionHash });
    if ((await role()) !== "user")
      throw Error(
        "Prior deposit exists but Core is not active; reconcile it before another deposit",
      );
    report({ status: "already-active", depositSkipped: true });
    return "already-active";
  }
  const balance = await read(usdc, "balanceOf", [DEPLOYER]);
  const remainingBudget = depositBudget(balance, fee);
  const pending = await client.getTransactionCount({
    address: DEPLOYER,
    blockTag: "pending",
  });
  const confirmed = await client.getTransactionCount({
    address: DEPLOYER,
    blockTag: "latest",
  });
  if (pending !== confirmed)
    throw Error(
      "Deployer has pending transactions; reconcile before activation",
    );
  const nativeBalance = await client.getBalance({ address: DEPLOYER });
  const gasPrice = await client.getGasPrice();
  if (nativeBalance < gasPrice * 1_000_000n)
    throw Error(
      "Insufficient HYPE for the bounded approval and deposit gas budget",
    );
  report({
    status: readOnly ? "ready" : "preflight",
    dryRun,
    amountUsdc: "2",
    balanceUsdcBaseUnits: balance.toString(),
    remainingUsdcBaseUnits: remainingBudget.toString(),
    activationFeeBudgetUsdc: "1",
    forwardingFeeCoreUnits: fee.toString(),
    implementation,
  });
  if (readOnly) return "ready";
  const submit = transactionSubmitter({
    client,
    wallet,
    gasPrice,
    nonce: pending,
    dryRun,
    report,
  });
  const allowance = await read(usdc, "allowance", [DEPLOYER, depositWallet]);
  if (allowance !== AMOUNT)
    await submit(usdc, "approve", [depositWallet, AMOUNT]);
  // A different operator may have funded Core while the approval was confirming.
  if ((await role()) === "user") {
    await submit(usdc, "approve", [depositWallet, 0n]);
    report({ status: "already-active", depositSkipped: true });
    return "already-active";
  }
  const transactionHash = await submit(depositWallet, "deposit", [
    AMOUNT,
    4_294_967_295,
  ]);
  const remaining = await read(usdc, "balanceOf", [DEPLOYER]);
  const remainingAllowance = await read(usdc, "allowance", [
    DEPLOYER,
    depositWallet,
  ]);
  if (remaining < balance - AMOUNT || remainingAllowance !== 0n)
    throw Error("Unexpected post-deposit balance or allowance");
  if (dryRun) {
    report({
      status: "dry-run-passed",
      transactionHash,
      coreActivationVerified: false,
      note: "Approval and deposit passed on an Anvil fork; HyperCore is not executed by Anvil.",
    });
    return "dry-run-passed";
  }
  await confirmActivation({
    info,
    role,
    report,
    wait,
    pollAttempts,
    transactionHash,
  });
}

export function transactionSubmitter({
  client,
  wallet,
  gasPrice,
  nonce,
  dryRun,
  report,
}) {
  let nextNonce = nonce;
  return async (address, functionName, args) => {
    const { request } = await client.simulateContract({
      address,
      abi: ABI,
      functionName,
      args,
      account: wallet.account,
    });
    const transactionHash = await wallet.writeContract({
      ...request,
      nonce: nextNonce,
      gas: 300_000n,
      gasPrice,
    });
    report({
      status: "submitted",
      operation: functionName,
      transactionHash,
      dryRun,
    });
    const receipt = await client.waitForTransactionReceipt({
      hash: transactionHash,
      timeout: 180_000,
      confirmations: 1,
      // Confirm only this hash; replacement lookup can race a lagging receipt index.
      checkReplacement: false,
    });
    if (receipt.status !== "success")
      throw Error(`${functionName} transaction reverted: ${transactionHash}`);
    nextNonce += 1;
    return transactionHash;
  };
}

export async function depositHistory({
  client,
  depositWallet,
  firstBlock,
  latest,
  preflight = false,
  wait,
  report,
}) {
  if (preflight) {
    const windows = (latest - firstBlock) / HISTORY_WINDOW + 1n;
    const minimumPacingMs = (windows - 1n) * BigInt(HISTORY_PACING_MS);
    const worstCaseWindowMs =
      (HISTORY_BACKOFF_MS.length + 1) * PREFLIGHT_RPC_TIMEOUT_MS +
      HISTORY_BACKOFF_MS.reduce((sum, delay) => sum + delay, 0);
    const projectedWorstCaseMs =
      minimumPacingMs + windows * BigInt(worstCaseWindowMs);
    report({
      status: "deposit-history-preflight-estimate",
      windows: windows.toString(),
      minimumPacingMs: minimumPacingMs.toString(),
      projectedWorstCaseMs: projectedWorstCaseMs.toString(),
      budgetMs: PREFLIGHT_HISTORY_BUDGET_MS.toString(),
    });
    if (projectedWorstCaseMs > PREFLIGHT_HISTORY_BUDGET_MS) {
      throw Error(
        `Preflight cannot prove deposit-history absence: ${windows} windows project ${projectedWorstCaseMs} ms against a ${PREFLIGHT_HISTORY_BUDGET_MS} ms scan budget. Ask the activation owner to run the complete unbounded local rehearsal (DRY_RUN=true without PREFLIGHT) or review a checkpoint backed by complete prior history. Do not skip blocks.`,
      );
    }
  }

  report({
    status: "checking-deposit-history",
    fromBlock: firstBlock.toString(),
    toBlock: latest.toString(),
  });
  for (
    let fromBlock = firstBlock;
    fromBlock <= latest;
    fromBlock += HISTORY_WINDOW
  ) {
    const windowEnd = fromBlock + HISTORY_WINDOW - 1n;
    const toBlock = windowEnd < latest ? windowEnd : latest;
    if (fromBlock !== firstBlock) await wait(HISTORY_PACING_MS);
    for (let attempt = 0; ; attempt++) {
      try {
        const deposits = await client.getLogs({
          address: depositWallet,
          event: TRANSFER,
          args: { from: DEPLOYER, to: SYSTEM_ADDRESS },
          fromBlock,
          toBlock,
          strict: true,
        });
        if (deposits.length) return deposits;
        break;
      } catch (error) {
        // Anvil wraps the upstream -32005 in an internal-error response.
        const rateLimited =
          error.code === -32005 ||
          /rate limit|\b429\b/i.test(error.details ?? error.message ?? "");
        const delay = HISTORY_BACKOFF_MS[attempt];
        if (!rateLimited || delay === undefined)
          throw Error(`Cannot read deposit history for blocks ${fromBlock}-${toBlock}`, {
            cause: error,
          });
        report({
          status: "history-rate-limited",
          fromBlock: fromBlock.toString(),
          toBlock: toBlock.toString(),
          retryAfterMs: delay,
        });
        await wait(delay);
      }
    }
  }
  return [];
}

export function depositBudget(balance, fee) {
  if (fee > 100_000_000n)
    throw Error("Activation fee exceeds the 1 USDC budget");
  if (balance < AMOUNT)
    throw Error("Need 2 native USDC on HyperEVM before activation");
  return balance - AMOUNT;
}

export async function confirmActivation({
  info,
  role,
  report,
  wait,
  pollAttempts,
  transactionHash,
}) {
  for (let attempt = 0; attempt < pollAttempts; attempt++) {
    const state = await info("spotClearinghouseState");
    const usdc = state.balances?.find(
      (entry) => entry.coin === "USDC" && entry.token === 0,
    );
    if ((await role()) === "user" && usdc && Number(usdc.total) >= 1) {
      report({
        status: "activated",
        transactionHash,
        coreUsdc: usdc.total,
        coreActivationVerified: true,
      });
      return;
    }
    await wait(10_000);
  }
  throw Error(
    `EVM deposit confirmed but Core activation/credit is unconfirmed: ${transactionHash}. Do not deposit again; reconcile this transaction.`,
  );
}

async function main() {
  const [mode, ...extra] = process.argv.slice(2);
  if ((mode && mode !== "--preflight") || extra.length)
    throw Error("Usage: activate-hypercore.mjs [--preflight]");
  const readOnly = mode === "--preflight";
  const network = networkConfig(process.env.CHAIN);
  const dryRun = process.env.DRY_RUN;
  if (!["true", "false"].includes(dryRun))
    throw Error("DRY_RUN must be true or false");
  const rehearsal = dryRun === "true";
  if (readOnly && rehearsal)
    throw Error("--preflight requires DRY_RUN=false");
  const preflight = process.env.PREFLIGHT === "true";
  if (preflight && !rehearsal) throw Error("PREFLIGHT requires DRY_RUN=true");
  if (!rehearsal && !process.env.ALCHEMY_API_KEY?.trim())
    throw Error("Missing ALCHEMY_API_KEY");
  const rpc = rehearsal
    ? "http://127.0.0.1:8545"
    : `https://${network.rpcHost}/v2/${process.env.ALCHEMY_API_KEY}`;
  const transport = http(rpc, {
    retryCount: 0,
    ...((preflight || !rehearsal) && { timeout: PREFLIGHT_RPC_TIMEOUT_MS }),
  });
  const client = createPublicClient({ transport });
  let account = DEPLOYER;
  if (rehearsal) {
    const version = await client.request({ method: "web3_clientVersion" });
    if (!version.toLowerCase().includes("anvil"))
      throw Error("Dry run requires a local Anvil fork");
    await createTestClient({ mode: "anvil", transport }).impersonateAccount({
      address: DEPLOYER,
    });
  } else if (!readOnly) {
    if (!process.env.EVM_DEPLOYER_PRIVATE_KEY)
      throw Error("Missing GitHub deployer secret");
    account = privateKeyToAccount(process.env.EVM_DEPLOYER_PRIVATE_KEY);
  }
  const records = [];
  const report = (record) => {
    records.push({ at: new Date().toISOString(), ...record });
    console.log(JSON.stringify(record));
    writeFileSync(
      "activation-record.json",
      JSON.stringify(
        {
          chain: network.chain,
          deployer: DEPLOYER,
          dryRun: rehearsal,
          records,
        },
        null,
        2,
      ),
    );
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `- ${JSON.stringify(record)}\n`,
      );
  };
  const status = await activate({
    network,
    client,
    wallet: readOnly
      ? undefined
      : createWalletClient({ account, transport, chain: null }),
    dryRun: rehearsal,
    preflight,
    readOnly,
    report,
    wait: (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
    info: async (type) => {
      const response = await fetch(network.info, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type, user: DEPLOYER }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw Error(`HyperCore info HTTP ${response.status}`);
      return response.json().catch(() => {
        throw Error("Invalid HyperCore info response");
      });
    },
  });
  if ((readOnly || preflight) && process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `status=${status}\n`);
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    let message = error instanceof BaseError
      ? "Activation RPC or signer request failed; reconcile any submitted transaction before retrying."
      : error.message;
    if (process.env.ALCHEMY_API_KEY)
      message = message.replaceAll(process.env.ALCHEMY_API_KEY, "[REDACTED]");
    console.error(
      process.env.EVM_DEPLOYER_PRIVATE_KEY
        ? message.replaceAll(process.env.EVM_DEPLOYER_PRIVATE_KEY, "[REDACTED]")
        : message,
    );
    process.exitCode = 1;
  });
}
