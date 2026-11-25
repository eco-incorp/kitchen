import {
  parseAbi,
  isAddressEqual,
  isAddress,
  zeroAddress,
  encodeFunctionData,
  serializeTransaction,
  size,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
} from "viem";
import { assertFreshQuote } from "./kitchen-fee-quote.mjs";

const ABI = parseAbi([
  "function owner() view returns (address)",
  "function executionFee() view returns (uint256)",
  "function setExecutionFee(uint256 fee)",
]);

export async function updateEvmFee({
  client,
  wallet,
  chain,
  kitchen,
  authority,
  quote,
  apply = false,
  record = () => {},
}) {
  if ((await client.getChainId()) !== chain.id)
    throw new Error("EVM chain ID mismatch");
  const code = await client.getCode({ address: kitchen });
  if (!code || code === "0x")
    throw new Error("Kitchen is not deployed on this chain");
  const contract = { address: kitchen, abi: ABI };
  const readOwner = () => client.readContract({ ...contract, functionName: "owner" });
  const owner = await readOwner();
  if (!isAddress(owner) || isAddressEqual(owner, zeroAddress))
    throw new Error("Kitchen has no valid fee owner");
  if (authority && !isAddressEqual(owner, authority))
    throw new Error("approved authority is not the Kitchen owner");
  authority = owner;
  const previous = await client.readContract({
    ...contract,
    functionName: "executionFee",
  });
  const result = {
    kitchen,
    authority,
    previousFee: previous.toString(),
    ...quote,
    apply,
  };
  record({ ...result, status: "preflight" });
  if (previous === BigInt(quote.fee)) return { ...result, status: "unchanged" };

  const transaction = {
    ...contract,
    functionName: "setExecutionFee",
    args: [BigInt(quote.fee)],
    account: authority,
  };
  let fees;
  // The deployer can remain opted into big blocks after deployment.
  if (chain.bigBlocksApi) {
    const prices = await Promise.all([
      client.request({ method: "eth_bigBlockGasPrice" }),
      client.getGasPrice(),
    ]);
    const [big, small] = prices.map(BigInt);
    if (big <= 0n || small <= 0n) throw new Error("invalid HyperEVM gas quote");
    fees = {
      maxFeePerGas: 2n * (big > small ? big : small),
      maxPriorityFeePerGas: 0n,
    };
  } else {
    const block = await client.getBlock();
    fees = await client.estimateFeesPerGas({
      type: block.baseFeePerGas == null ? "legacy" : "eip1559",
    });
  }
  // HyperEVM rejects big-block fee overrides on read-only eth_call.
  const { request } = await client.simulateContract(transaction);
  const estimatedGas = await client.estimateContractGas({
    ...transaction,
    ...fees,
  });
  const gas = (estimatedGas * 120n + 99n) / 100n;
  const balance = await client.getBalance({ address: authority });
  const gasPrice = fees.maxFeePerGas ?? fees.gasPrice;
  const rollupFee = await estimateRollupFee({
    client,
    chain,
    kitchen,
    authority,
    transaction,
    gas,
    fees,
  });
  const requiredBalance = gas * gasPrice + rollupFee;
  if (balance < requiredBalance)
    throw new Error("insufficient native balance for the fee update");
  if (!apply)
    return {
      ...result,
      status: "simulated",
      gas: gas.toString(),
      requiredBalance: requiredBalance.toString(),
    };
  if (!isAddressEqual(await readOwner(), authority) ||
      await client.readContract({ ...contract, functionName: "executionFee" }) !== previous)
    throw new Error("Kitchen owner or fee changed before fee signing");
  assertFreshQuote(quote);
  if (!wallet?.account || !isAddressEqual(wallet.account.address, authority))
    throw new Error("wallet authority mismatch");
  const hash = await wallet.writeContract({
    ...request,
    ...fees,
    account: wallet.account,
    gas,
  });
  record({ ...result, status: "submitted", transaction: hash });
  const receipt = await client.waitForTransactionReceipt({
    hash,
    confirmations: 2,
    timeout: 300_000,
  });
  if (receipt.status !== "success")
    throw new Error("fee update transaction reverted");
  const actual = await client.readContract({
    ...contract,
    functionName: "executionFee",
    blockNumber: receipt.blockNumber,
  });
  if (actual !== BigInt(quote.fee))
    throw new Error("on-chain fee does not match the requested fee");

  return {
    ...result,
    status: "confirmed",
    transaction: hash,
    block: receipt.blockNumber.toString(),
  };
}

async function estimateRollupFee({
  client,
  chain,
  kitchen,
  authority,
  transaction,
  gas,
  fees,
}) {
  if (!/^(opt|base|unichain|worldchain|ink|celo)-/.test(chain.alchemy ?? ""))
    return 0n;
  const serialized = serializeTransaction({
    chainId: chain.id,
    type: "eip1559",
    to: kitchen,
    data: encodeFunctionData(transaction),
    gas,
    ...fees,
    nonce: await client.getTransactionCount({
      address: authority,
      blockTag: "pending",
    }),
  });
  const oracle = {
    address: "0x420000000000000000000000000000000000000F",
    abi: parseAbi([
      "function getL1Fee(bytes) view returns (uint256)",
      "function getL1FeeUpperBound(uint256) view returns (uint256)",
      "function getOperatorFee(uint256) view returns (uint256)",
    ]),
  };
  const unsupported = (error) =>
    Boolean(
      error.walk?.(
        (cause) =>
          cause instanceof ContractFunctionRevertedError ||
          cause instanceof ContractFunctionZeroDataError,
      ),
    );
  let dataFee;
  try {
    dataFee = await client.readContract({
      ...oracle,
      functionName: "getL1FeeUpperBound",
      args: [BigInt(size(serialized))],
    });
  } catch (error) {
    if (!unsupported(error)) throw error;
    // Pre-Fjord oracles expose only the serialized-transaction estimator.
    dataFee = await client.readContract({
      ...oracle,
      functionName: "getL1Fee",
      args: [serialized],
    });
  }
  let operatorFee = 0n;
  try {
    operatorFee = await client.readContract({
      ...oracle,
      functionName: "getOperatorFee",
      args: [gas],
    });
  } catch (error) {
    // Pre-Isthmus oracles have no operator fee; transport failures still stop the run.
    if (!unsupported(error)) throw error;
  }

  return ((dataFee + operatorFee) * 120n + 99n) / 100n;
}
