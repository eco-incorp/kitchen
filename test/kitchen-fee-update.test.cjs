const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { Keypair, PublicKey, VersionedTransaction } = require("@solana/web3.js");
const libraries = Promise.all([
  import("../.github/scripts/kitchen-fee-quote.mjs"),
  import("../.github/scripts/evm-update-kitchen-fee.mjs"),
  import("../.github/scripts/svm-update-kitchen-fee.mjs"),
  import("../.github/scripts/svm-kitchen-instructions.mjs"),
]);
const authority = "0x6Ab56944462222A2405ffb87d01A29e37890abC3";
const kitchen = "0x19845b22989150E6B09dE55a661295Dd9188506b";
const implementation = "0x00000000000000000000000000000000000000b1";
const router = "0x00000000000000000000000000000000000000c2";
const quote = () => ({ fee: "123", quotedAt: new Date().toISOString() });

test("USD conversion rounds up exactly, respects native precision and rejects invalid amounts", async () => {
  const [{ nativeFee }] = await libraries;
  assert.equal(nativeFee("1", "3000", 18), 333333333333334n);
  assert.equal(nativeFee("1", "1", 18), 10n ** 18n); // Arc native USDC
  assert.equal(nativeFee("0.25", "100", 9), 2500000n);
  assert.equal(nativeFee("0.000000000000000001", "100", 9), 1n);
  assert.equal(nativeFee("0", "100", 9), 0n);
  for (const bad of [
    "-1",
    "1e3",
    "NaN",
    "",
    " 1",
    "01",
    "1.0000000000000000001",
  ]) {
    assert.throws(() => nativeFee(bad, "1", 18));
  }
  assert.throws(() => nativeFee("1", "0", 18), /positive/);
  assert.throws(() => nativeFee("1", "1", 6), /unsupported native precision/);
  assert.throws(() => nativeFee("18446744074", "1", 9), /overflows/);
});

// Zero is the only fee a chain with no gas token can charge, and no market prices one — so the zero
// case has to be settled before the symbol is, or the one usable fee is the one that gets refused.
test("a zero fee is settled without a market, and only a priced fee needs a gas token", async () => {
  const [{ feeQuote }] = await libraries;
  const refuse = async () => assert.fail("a zero fee consulted a market");
  for (const chain of [{ native: null }, { native: "ETH" }]) {
    for (const usd of ["0", "0.0", "0.000000000000000000"]) {
      const quote = await feeQuote({
        usd,
        name: "tempo-mainnet",
        chain,
        family: "evm",
        decimals: 18,
        request: refuse,
      });
      assert.equal(quote.fee, "0");
      assert.equal(quote.usd, usd);
      assert.equal(quote.priceUsd, undefined);
    }
  }
  await assert.rejects(
    feeQuote({
      usd: "1",
      name: "tempo-mainnet",
      chain: { native: null },
      family: "evm",
      decimals: 18,
      request: refuse,
    }),
    /tempo-mainnet has no native token/,
  );
});

test("pricing requires a matching positive USD quote and covers every configured asset", async () => {
  const [{ quoteFee, assertFreshQuote }] = await libraries;
  const table = require("../.github/chains.json");
  for (const symbol of new Set([
    ...Object.values(table.evm)
      .map((chain) => chain.native)
      .filter((symbol) => symbol !== null),
    "SOL",
  ])) {
    const result = await quoteFee({
      usd: "1",
      symbol,
      decimals: symbol === "SOL" ? 9 : 18,
      request: async (url) => {
        assert.equal(
          url,
          `https://api.coinbase.com/v2/prices/${symbol}-USD/spot`,
        );
        return {
          ok: true,
          json: async () => ({
            data: { base: symbol, currency: "USD", amount: "2" },
          }),
        };
      },
    });
    assertFreshQuote(result);
  }
  for (const data of [
    { base: "ETH", currency: "EUR", amount: "1" },
    { base: "BTC", currency: "USD", amount: "1" },
    { base: "ETH", currency: "USD", amount: "0" },
  ]) {
    await assert.rejects(
      quoteFee({
        usd: "1",
        symbol: "ETH",
        decimals: 18,
        request: async () => ({ ok: true, json: async () => ({ data }) }),
      }),
    );
  }
  await assert.rejects(
    quoteFee({
      usd: "1",
      symbol: "ETH",
      decimals: 18,
      request: async () => ({ ok: false, status: 503 }),
    }),
    /503/,
  );
  assert.throws(
    () =>
      assertFreshQuote({
        quotedAt: new Date(Date.now() - 300001).toISOString(),
      }),
    /expired/,
  );
  assert.throws(
    () =>
      assertFreshQuote({
        quotedAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    /expired/,
  );
});

async function evm() {
  const [, { updateEvmFee }] = await libraries;
  let fee = 1n;
  const writes = [],
    records = [],
    simulations = [];
  const client = {
    getChainId: async () => 1,
    getCode: async () => "0x1234",
    getStorageAt: async ({ slot }) => {
      assert.equal(slot, "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc");
      return `0x${"0".repeat(24)}${implementation.slice(2)}`;
    },
    readContract: async ({ functionName }) =>
      functionName === "owner" ? authority : functionName === "router" ? router : fee,
    simulateContract: async (request) => {
      simulations.push(request);
      return { request };
    },
    estimateContractGas: async () => 50000n,
    getBalance: async () => 10n ** 18n,
    getGasPrice: async () => 10n,
    getBlock: async () => ({ baseFeePerGas: 10n }),
    estimateFeesPerGas: async ({ type }) =>
      type === "legacy"
        ? { gasPrice: 10n }
        : { maxFeePerGas: 14n, maxPriorityFeePerGas: 2n },
    getTransactionCount: async () => 1,
    request: async () => "0x14",
    waitForTransactionReceipt: async () => ({
      status: "success",
      blockNumber: 123n,
    }),
  };
  const wallet = {
    account: { address: authority },
    writeContract: async (request) => {
      assert.equal(request.address, kitchen);
      assert.equal(request.functionName, "setExecutionFee");
      assert.equal(request.args.length, 1);
      writes.push(request);
      fee = request.args[0];
      return "0xreceipt";
    },
  };
  return {
    client,
    wallet,
    writes,
    records,
    simulations,
    run: (options = {}) =>
      updateEvmFee({
        client,
        wallet,
        chain: { id: 1 },
        kitchen,
        installed: { implementation, router },
        authority,
        quote: quote(),
        record: (result) => records.push(result),
        ...options,
      }),
  };
}

test("EVM dry run never writes; live update reads back and identical rerun is a no-op", async () => {
  const state = await evm();
  assert.equal((await state.run()).status, "simulated");
  assert.equal(state.writes.length, 0);
  assert.equal((await state.run({ apply: true })).status, "confirmed");
  assert.equal(state.records.at(-1).transaction, "0xreceipt");
  assert.equal((await state.run({ apply: true })).status, "unchanged");
  assert.equal(state.writes.length, 1);
  assert.equal(
    (await state.run({ apply: true, quote: { ...quote(), fee: "0" } })).status,
    "confirmed",
  );
});

test("EVM fee binds the observed owner, not the deployment signer, and refuses rotation after simulation", async () => {
  const state = await evm();
  assert.equal((await state.run({ authority: undefined })).authority, authority);
  const read = state.client.readContract;
  let ownerReads = 0;
  state.client.readContract = async args =>
    args.functionName === "owner" && ++ownerReads === 2 ? kitchen : read(args);
  await assert.rejects(state.run({ apply: true }), /owner or fee changed before fee signing/);
  assert.equal(state.writes.length, 0);
});

test("EVM rejects wrong chain, absent Kitchen, wrong owner, low balance and failed simulation before sending", async () => {
  for (const change of [
    { getChainId: async () => 10 },
    { getCode: async () => "0x" },
    { readContract: async () => "0x0000000000000000000000000000000000000001" },
    { getBalance: async () => 1n },
    {
      simulateContract: async () => {
        throw new Error("revert");
      },
    },
  ]) {
    const state = await evm();
    Object.assign(state.client, change);
    await assert.rejects(state.run({ apply: true }));
    assert.equal(state.writes.length, 0);
  }
  const stale = await evm();
  await assert.rejects(
    stale.run({
      apply: true,
      quote: { ...quote(), quotedAt: "2020-01-01T00:00:00Z" },
    }),
    /expired/,
  );
  assert.equal(stale.writes.length, 0);
});

test("HyperEVM caps against both gas markets; failed receipt or readback never claims success", async () => {
  const state = await evm();
  await state.run({
    apply: true,
    chain: { id: 1, bigBlocksApi: "configured" },
  });
  assert.equal(state.writes[0].maxFeePerGas, 40n);
  assert.equal(state.writes[0].maxPriorityFeePerGas, 0n);
  assert.equal(state.simulations[0].maxFeePerGas, undefined);
  for (const failure of ["revert", "readback"]) {
    const broken = await evm();
    if (failure === "revert")
      broken.client.waitForTransactionReceipt = async () => ({
        status: "reverted",
        blockNumber: 1n,
      });
    else broken.wallet.writeContract = async () => "0xreceipt";
    await assert.rejects(
      broken.run({ apply: true }),
      /reverted|does not match/,
    );
    assert.equal(broken.records.at(-1).status, "submitted");
  }
});

test("EVM refuses mismatched wallet and invalid HyperEVM gas prices without writes", async () => {
  const mismatch = await evm();
  mismatch.wallet.account.address = kitchen;
  await assert.rejects(
    mismatch.run({ apply: true }),
    /wallet authority mismatch/,
  );
  assert.equal(mismatch.writes.length, 0);
  for (const method of ["request", "getGasPrice"]) {
    for (const value of [0n, -1n]) {
      const state = await evm();
      state.client[method] = async () => value;
      await assert.rejects(
        state.run({
          apply: true,
          chain: { id: 1, bigBlocksApi: "configured" },
        }),
        /invalid HyperEVM gas quote/,
      );
      assert.equal(state.writes.length, 0);
    }
  }
});

test("EVM balance checks reserve the exact submitted fee cap, including legacy gas", async () => {
  const state = await evm();
  state.client.getBalance = async () => 600000n; // Covers eth_gasPrice but not the quoted cap.
  await assert.rejects(
    state.run({ apply: true }),
    /insufficient native balance/,
  );
  assert.equal(state.writes.length, 0);
  state.client.getBalance = async () => 840000n;
  await state.run({ apply: true });
  assert.equal(state.writes[0].maxFeePerGas, 14n);
  assert.equal(state.writes[0].gas, 60000n);
  const legacy = await evm();
  legacy.client.getBlock = async () => ({ baseFeePerGas: null });
  await legacy.run({ apply: true });
  assert.equal(legacy.writes[0].gasPrice, 10n);
  assert.equal(legacy.writes[0].maxFeePerGas, undefined);
});

test("OP Stack balance checks include data and operator fees and propagate RPC failures", async () => {
  const { ContractFunctionZeroDataError, BaseError } = await import("viem");
  for (const oldOracle of [false, true]) {
    const state = await evm();
    const original = state.client.readContract;
    const seen = [];
    state.client.readContract = async (request) => {
      const { functionName } = request;
      seen.push(functionName);
      if (
        oldOracle &&
        ["getL1FeeUpperBound", "getOperatorFee"].includes(functionName)
      ) {
        throw new BaseError("old oracle", {
          cause: new ContractFunctionZeroDataError({ functionName }),
        });
      }
      if (["getL1Fee", "getL1FeeUpperBound"].includes(functionName))
        return 100000n;
      if (functionName === "getOperatorFee") {
        assert.equal(request.args[0], 60000n);
        return 20000n;
      }
      return original(request);
    };
    const chain = { id: 1, alchemy: "base-mainnet" };
    state.client.getBalance = async () => 840000n;
    await assert.rejects(
      state.run({ apply: true, chain }),
      /insufficient native balance/,
    );
    assert.equal(state.writes.length, 0);
    state.client.getBalance = async () => (oldOracle ? 960000n : 984000n);
    assert.equal(
      (await state.run({ chain })).requiredBalance,
      oldOracle ? "960000" : "984000",
    );
    if (oldOracle) assert.ok(seen.includes("getL1Fee"));
    state.client.readContract = async (request) => {
      if (request.functionName === "getL1FeeUpperBound") return 100000n;
      if (request.functionName === "getOperatorFee")
        throw new Error("RPC unavailable");
      return original(request);
    };
    await assert.rejects(state.run({ apply: true, chain }), /RPC unavailable/);
    assert.equal(state.writes.length, 0);
  }
});

async function svm() {
  const [, , { updateSvmFee }, helpers] = await libraries;
  const idl = structuredClone(require("./fixtures/kitchen-fee-idl.json"));
  idl.instructions.push({
    name: "set_execution_fee",
    discriminator: [
      ...createHash("sha256")
        .update("global:set_execution_fee")
        .digest()
        .subarray(0, 8),
    ],
    accounts: [
      { name: "authority", signer: true },
      { name: "kitchen_program" },
      { name: "program_data" },
      { name: "fee_config", writable: true },
    ],
    args: [{ name: "fee", type: "u64" }],
  });
  const authority = Keypair.fromSeed(Buffer.alloc(32, 12));
  const accounts = helpers.feeAccounts(idl, authority.publicKey);
  const config = (value) => ({
    owner: new PublicKey(idl.address),
    executable: false,
    data: Buffer.concat([
      Buffer.from(idl.accounts[0].discriminator),
      helpers.uint(value, 8),
    ]),
  });
  const program = {
    owner: helpers.LOADER,
    executable: true,
    data: Buffer.concat([helpers.uint(2, 4), accounts.program_data.toBuffer()]),
  };
  const data = {
    owner: helpers.LOADER,
    executable: false,
    data: Buffer.concat([
      helpers.uint(3, 4),
      Buffer.alloc(8),
      Buffer.of(1),
      authority.publicKey.toBuffer(),
    ]),
  };
  const current = config(1n);
  let writes = 0;
  const connection = {
    getGenesisHash: async () => "expected-genesis",
    getMultipleAccountsInfo: async () => [program, data, current],
    getLatestBlockhash: async () => ({
      blockhash: "11111111111111111111111111111111",
      lastValidBlockHeight: 99,
    }),
    simulateTransaction: async (transaction, options) => {
      assert.equal(
        transaction.signatures.every((signature) =>
          signature.every((byte) => byte === 0),
        ),
        true,
      );
      assert.equal(options.sigVerify, false);
      const instruction = transaction.message.compiledInstructions[0];
      assert.equal(
        transaction.message.staticAccountKeys[
          instruction.programIdIndex
        ].toBase58(),
        idl.address,
      );
      assert.deepEqual(
        Buffer.from(instruction.data).subarray(0, 8),
        createHash("sha256")
          .update("global:set_execution_fee")
          .digest()
          .subarray(0, 8),
      );
      assert.deepEqual(
        instruction.accountKeyIndexes.map((index) =>
          transaction.message.staticAccountKeys[index].toBase58(),
        ),
        ["authority", "kitchen_program", "program_data", "fee_config"].map(
          (key) => accounts[key].toBase58(),
        ),
      );
      const simulatedFee = Buffer.from(instruction.data).readBigUInt64LE(8);
      return {
        context: { slot: 40 },
        value: {
          err: null,
          accounts: [
            {
              ...config(simulatedFee),
              data: [config(simulatedFee).data.toString("base64"), "base64"],
            },
          ],
        },
      };
    },
    getFeeForMessage: async () => ({ value: 5000 }),
    getBalance: async () => 100000,
    sendRawTransaction: async () => {
      writes++;
      assert.fail("unsigned simulation submitted a transaction");
    },
  };
  return {
    connection,
    program,
    data,
    current,
    config,
    get writes() {
      return writes;
    },
    run: (options = {}) =>
      updateSvmFee({
        connection,
        chain: { genesis: "expected-genesis" },
        idl,
        authority,
        quote: quote(),
        ...options,
      }),
  };
}

test("Solana dry run simulates an unsigned setter and skips an unchanged fee", async () => {
  const state = await svm();
  assert.equal((await state.run()).status, "simulated");
  assert.equal((await state.run({ quote: { ...quote(), fee: "1" } })).status, "unchanged");
  assert.equal((await state.run({ quote: { ...quote(), fee: "0" } })).fee, "0");
  assert.equal(state.writes, 0);
});

test("Solana refuses wrong cluster, immutable/wrong authority, missing config and simulation failure without writes", async () => {
  for (const failure of [
    "genesis",
    "immutable",
    "authority",
    "missing",
    "simulation",
    "readback",
    "balance",
    "missing-fee-estimate",
  ]) {
    const state = await svm();
    if (failure === "genesis")
      state.connection.getGenesisHash = async () => "wrong";
    if (failure === "immutable") state.data.data[12] = 0;
    if (failure === "authority") state.data.data[13] ^= 1;
    if (failure === "missing")
      state.connection.getMultipleAccountsInfo = async () => [
        state.program,
        state.data,
        null,
      ];
    if (failure === "simulation")
      state.connection.simulateTransaction = async () => ({
        value: { err: "revert" },
      });
    if (failure === "readback")
      state.connection.simulateTransaction = async () => ({
        value: { err: null, accounts: [] },
      });
    if (failure === "balance") state.connection.getBalance = async () => 0;
    if (failure === "missing-fee-estimate")
      state.connection.getFeeForMessage = async () => ({ value: null });
    await assert.rejects(state.run());
    assert.equal(state.writes, 0);
  }
});

test("Solana fee waits for finalized state at the simulated slot and for anchored readback after submission", async () => {
  const state = await svm();
  let reads = 0;
  let submitted = 0;
  const waits = [];
  state.connection.getMultipleAccountsInfoAndContext = async (_, options) => {
    assert.deepEqual(options, { commitment: "finalized", minContextSlot: 40 });
    if (++reads === 1) throw Object.assign(new Error("provider slot behind"), { code: -32016 });
    const slot = reads === 2 ? 39 : 41;
    return { context: { slot }, value: [state.program, state.data, state.current] };
  };
  state.connection.sendRawTransaction = async (bytes, options) => {
    assert.deepEqual(options, { skipPreflight: false, preflightCommitment: "confirmed", minContextSlot: 40 });
    assert.equal(reads, 3);
    assert.ok(VersionedTransaction.deserialize(bytes).signatures[0].some(byte => byte));
    submitted++;
    return "synthetic";
  };
  state.connection.confirmTransaction = async () => ({ context: { slot: 50 }, value: { err: null } });
  state.connection.getAccountInfoAndContext = async (_, options) => {
    assert.deepEqual(options, { commitment: "finalized", minContextSlot: 50 });
    return { context: { slot: 51 }, value: state.config(123n) };
  };
  assert.equal((await state.run({ apply: true, wait: async ms => waits.push(ms) })).status, "confirmed");
  assert.equal(submitted, 1);
  assert.deepEqual(waits, [500, 1000]);
});

test("Solana fee sends nothing when finality never catches up or authority or fee changes", async () => {
  for (const change of ["lag", "authority", "fee"]) {
    const state = await svm();
    let reads = 0;
    state.connection.getMultipleAccountsInfoAndContext = async () => {
      if (++reads === 1 || change === "lag")
        throw new Error("Minimum context slot has not been reached");
      const data = { ...state.data, data: Buffer.from(state.data.data) };
      if (change === "authority") data.data[13] ^= 1;
      return { context: { slot: 40 }, value: [state.program, data, change === "fee" ? state.config(2n) : state.current] };
    };
    await assert.rejects(state.run({ apply: true, wait: async () => {} }),
      change === "lag" ? /finalized fee observation did not reach/ : /authority or fee changed/);
    assert.equal(reads, change === "lag" ? 6 : 2);
    assert.equal(state.writes, 0);
  }
});

test("EVM fee refuses the same proxy behind another release's implementation or Router, before and after simulation", async () => {
  const other = "0x00000000000000000000000000000000000000aa";
  for (const change of [
    { getStorageAt: async () => `0x${"0".repeat(24)}${other.slice(2)}` },
    { getStorageAt: async () => `0x${"f".repeat(64)}` },
  ]) {
    const state = await evm();
    Object.assign(state.client, change);
    await assert.rejects(state.run({ apply: true }), /implementation/);
    assert.equal(state.writes.length, 0);
  }
  const routed = await evm();
  const read = routed.client.readContract;
  routed.client.readContract = async args => args.functionName === "router" ? other : read(args);
  await assert.rejects(routed.run({ apply: true }), /implementation or Router is not the selected release/);
  // An upgrade between simulation and signing is caught by the recheck.
  const upgraded = await evm();
  let slotReads = 0;
  const slot = upgraded.client.getStorageAt;
  upgraded.client.getStorageAt = async args => ++slotReads === 2 ? `0x${"0".repeat(24)}${other.slice(2)}` : slot(args);
  await assert.rejects(upgraded.run({ apply: true }), /implementation or Router is not the selected release/);
  assert.equal(upgraded.writes.length, 0);
  await assert.rejects((await evm()).run({ installed: undefined }), /missing the selected release/);
});
