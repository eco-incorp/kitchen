import { appendFileSync } from "node:fs";

const expectedChain = { "hyperevm-mainnet": 999, "hyperevm-testnet": 998 }[
  process.env.CHAIN
];
if (!expectedChain || !process.env.RPC || !process.env.GITHUB_ENV)
  throw Error("HyperEVM chain, RPC and GITHUB_ENV are required");

async function rpc(method) {
  const response = await fetch(process.env.RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw Error(`${method}: HTTP ${response.status}`);
  const result = await response.json();
  if (result.error || !/^0x[0-9a-f]+$/i.test(result.result ?? ""))
    throw Error(`${method}: missing or invalid RPC quantity`);
  return BigInt(result.result);
}

if ((await rpc("eth_chainId")) !== BigInt(expectedChain))
  throw Error("Wrong HyperEVM chain");
const bigBlockFee = await rpc("eth_bigBlockGasPrice");
const smallBlockFee = await rpc("eth_gasPrice");
if (bigBlockFee <= 0n || smallBlockFee <= 0n)
  throw Error("Invalid zero gas quote");
// Estimation can see a small block even though this sender targets big blocks.
const maxFee = 2n * (bigBlockFee > smallBlockFee ? bigBlockFee : smallBlockFee);
appendFileSync(process.env.GITHUB_ENV, `HYPEREVM_MAX_FEE_PER_GAS=${maxFee}\n`);
console.log(
  JSON.stringify({
    bigBlockFee: bigBlockFee.toString(),
    smallBlockFee: smallBlockFee.toString(),
    maxFeePerGas: maxFee.toString(),
    priorityFeePerGas: "0",
  }),
);
