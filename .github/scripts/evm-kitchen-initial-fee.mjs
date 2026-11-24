import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Reject an old release before broadcasting: Solidity accepts surplus constructor arguments,
// so appending a fee to the old two-argument proxy would silently initialize a zero-fee Kitchen.
export function validateInitialExecutionFee(value, contracts) {
  if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value) || BigInt(value) >= (1n << 256n)) {
    throw new Error("initial_execution_fee_wei must be a positive decimal uint256");
  }
  const constructor = contracts.KitchenProxy?.abi?.find((entry) => entry.type === "constructor");
  const initialize = contracts.Kitchen?.abi?.find((entry) => entry.type === "function" && entry.name === "initialize");
  const getter = contracts.Kitchen?.abi?.find((entry) => entry.type === "function" && entry.name === "executionFee");
  const types = (parameters) => parameters?.map(({ type }) => type).join(",");
  if (types(constructor?.inputs) !== "address,address,uint256" ||
      types(initialize?.inputs) !== "address,uint256" ||
      types(getter?.inputs) !== "" || types(getter?.outputs) !== "uint256" || getter?.stateMutability !== "view") {
    throw new Error("release must support nonzero fee initialization and executionFee() quoting");
  }
  return value;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const bundle = JSON.parse(readFileSync(process.argv[3], "utf8"));
  process.stdout.write(validateInitialExecutionFee(process.argv[2], bundle.contracts));
}
