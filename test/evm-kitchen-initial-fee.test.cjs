const assert = require("node:assert/strict");
const { test } = require("node:test");

const parameters = (...types) => types.map((type) => ({ type }));
function contracts() {
  return {
    KitchenProxy: { abi: [{ type: "constructor", inputs: parameters("address", "address", "uint256") }] },
    Kitchen: { abi: [
      { type: "function", name: "initialize", inputs: parameters("address", "uint256") },
      { type: "function", name: "executionFee", inputs: [], outputs: parameters("uint256"), stateMutability: "view" },
    ] },
  };
}

test("fee initialization preserves full-width integers and rejects zero, malformed values and overflow", async () => {
  const { validateInitialExecutionFee } = await import("../.github/scripts/evm-kitchen-initial-fee.mjs");
  for (const value of ["1", "1000000000", ((1n << 256n) - 1n).toString()]) {
    assert.equal(validateInitialExecutionFee(value, contracts()), value);
  }
  for (const value of [undefined, "", "0", "-1", "1.5", "1e9", " 1", "01", "0x1", "$(false)", (1n << 256n).toString()]) {
    assert.throws(() => validateInitialExecutionFee(value, contracts()), /positive decimal uint256/);
  }
});

test("old proxy or initializer ABIs cannot silently ignore the required initial fee", async () => {
  const { validateInitialExecutionFee } = await import("../.github/scripts/evm-kitchen-initial-fee.mjs");
  for (const target of ["proxy", "initializer", "getter"]) {
    const candidate = contracts();
    if (target === "proxy") candidate.KitchenProxy.abi[0].inputs.pop();
    if (target === "initializer") candidate.Kitchen.abi[0].inputs.pop();
    if (target === "getter") candidate.Kitchen.abi.pop();
    assert.throws(() => validateInitialExecutionFee("1", candidate), /release must support/);
  }
});
