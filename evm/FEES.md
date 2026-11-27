# Execution fee initialization, quoting and collection

Deploy `KitchenProxy(logic, initialOwner, initialExecutionFee)` with an explicit positive fee in
wei. Its constructor atomically calls `Kitchen.initialize(initialOwner, initialExecutionFee)`;
zero initialization reverts. The deployment workflow requires `initial_execution_fee_wei` and
verifies the released ABI supports the fee argument before any broadcast. Existing proxy upgrades
preserve the configured fee and do not run initialization again.

The Kitchen owner can update the amount with `setExecutionFee(uint256)`, including deliberately
setting it to zero later. Ownership and fee storage remain in their existing ERC-7201 namespaces.

## Integrator flow

1. Call `executionFee()` on the **Kitchen proxy** before building each cook. It is a public view
   getter returning the current fee in wei and requires no authorization or transaction.
2. Include the quoted amount as `msg.value` when calling the user's `Pot.cook(engine, program)`.
3. If an admin raises the fee before execution, `cook` reverts with `FeeNotPaid(required, provided)`.
   Refresh the quote before retrying. If it falls, the Kitchen collects the lower current fee;
   surplus value remains in the Pot, preserving the existing overpayment behavior.

For a read-only RPC quote with Foundry:

```sh
cast call "$KITCHEN_PROXY" 'executionFee()(uint256)' --rpc-url "$RPC_URL"
```

The quote covers the flat execution fee, separately from transaction gas. Payment is collected
before any caller-selected engine runs and rolls back if the cook fails. The ABI is generated
and bundled with the Kitchen release; it already includes `executionFee()`.

## Collecting

Fees accumulate as native balance on the Kitchen proxy. The owner releases them with
`withdrawExecutionFees(address recipient, uint256 amount)`; `amount` is explicit, capped by
`address(this).balance`, with no "everything" sentinel. Delivery is a `call`, so a recipient whose
`receive` costs more than the 2300-gas `transfer` stipend — a multisig, typically — still receives;
one that refuses value reverts the whole withdrawal and leaves the fees in place.

## Compatibility

The initializer and proxy constructor now take the initial fee. Transaction/deployment builders
must consume the matching release ABI. Proxy constructor source changes also change its metadata:
the deployment workflow rejects an occupied address with a different proxy runtime. Review the
Kitchen generation before using a new proxy release at an occupied address. Existing Pot/router
bytecode and the fee storage layout are unchanged by this addition. No deployment is performed
by this PR.
