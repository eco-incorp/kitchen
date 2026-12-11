# Bounded Maverick V2 swaps

> **Router generation 3.** Generation 4 replaces `swapMaverickV2Bounded` and
> `quoteMaverickV2Bounded` with `swapMaverickV2(pool, tokenIn, tokenAIn, amountIn, tickLimit,
> recipient)`. That method takes the tick limit on every call, with the same semantics, and returns
> `(amountInUsed, amountOut)`. It has no quote twin: quote by running the swap through `cook` under
> `eth_call`. See [Router generation 4](router-gen4.md). The rest of this page describes generation
> 3, which stays deployed for every Pot that has not moved.

`IRouter.swapMaverickV2Bounded(SwapParams params, int32 tickLimit)` lets a recipe
pass its native Maverick tick boundary to the physical pool swap. Allocation and
the choice of boundary remain with the caller. The Router performs no merge,
depth discovery, or repricing.

The entrypoint requires `params.poolType == MaverickV2` and a Pot self-call. It
shares the existing directed token-pair validation, authenticated pool callback,
optional flash fragment, actual-input payment, and callback cleanup with
`swap()`. Amounts use the existing Maverick convention: `abs(amountSpecified)`
is exact input, and the return values are `(-inputConsumed, +outputReceived)`.

The signed limit is forwarded unchanged to Maverick's native `pool.swap`:
tokenA-in traverses upward and tokenB-in downward. Zero is a real tick boundary;
it is never an unlimited sentinel. Native pool semantics determine whether a
boundary produces a partial fill or no fill. A no-fill with a flash fragment reverts
with `SwapFailed()` on both bounded and generic Maverick swaps, so a required
fragment cannot be silently skipped. A filled swap also reverts if its callback
never consumes the armed fragment. Plain no-fill swaps still return `(0, 0)`.
Unspent input stays with the payer.
The recipe remains responsible for refunds and its aggregate atomic output
floor. A tick limit bounds the pool's search region, not a universal gas budget.

Generic `swap()` keeps its existing full-range limits (`int32.max`/`int32.min`).
Its selector and `SwapParams` layout are unchanged. The new selector does not
reinterpret `sqrtPriceLimitX96` or `poolKey`, which remain unused for Maverick.
A Pot reaches this entrypoint when its `router()` is a generation-3 Router: Pots
minted after the Kitchen's `setRouter` start on it, and a Pot minted earlier
reaches it once its owner calls the Pot's own `setRouter` with the generation-3
Router, on Pot releases that still have that setter. Later Pots reach it only when it is the
Kitchen's Router, through `upgradeRouter`.

## Bounded quotes

`IRouter.quoteMaverickV2Bounded(QuoteParams params, int32 tickLimit)` simulates
that same boundary and returns actual input/output, price 0 (unavailable for
Maverick), and measured simulation gas. Like the generic Maverick quote, it
requires enough input tokens on the hosting Pot/Router for the fill; all pool
writes and transfers roll back. It does not simulate a flash fragment, and its
gas estimate includes quote overhead rather than a guaranteed execution budget.
A fragment-bearing leg must require `amountIn > 0` and `amountOut > 0` before
executing: a `(0, 0)` quote succeeds, but that flash execution reverts.
Generic `quote()` still simulates the full range.

## Release and consumer adoption

The generation-3 rollout changed the address family for newly minted Pots under
an explicit v1.x compatibility exception. It left the generation-2 UUPS Kitchen
proxy in place. See [EVM stability](../evm/src/STABILITY.md).

These are historical observations, not deployment instructions. At Base block
51,786,342, the generation-2 Router at
`0xB820759EDD59318C2BD8B303C51Ad0E5176B608D` had runtime hash
`0x063caec69943bcbb067ed90f4d6f0ba0daf7e29522b08a2d6aed57bf04e5dd94`
and 22,819 runtime bytes. The generation-salt prediction
`0x9201aF06536Cb4819cf1F08aE7063c5997D87459` was empty at that block
and later became the Router address recorded for Kitchen 1.1.0 under the original
generation-salt scheme. Consult the [deployment snapshots](kitchen/deployments/README.md)
for the addresses of later releases.

Read-only checks on 2026-09-25 UTC found Kitchen nonce **1** on all 16 recorded
mainnets, with deployed Kitchen code verified at each block. No Pots had been
created by the generation-2 UUPS Kitchen at those blocks. This historical
readback does not establish current Pot inventory.

Kitchen: `0x19845b22989150E6B09dE55a661295Dd9188506b`.

| Chain | Checked block | Kitchen nonce |
| --- | ---: | ---: |
| arbitrum-mainnet | 508,873,612 | 1 |
| arc-mainnet | 22,744,790 | 1 |
| base-mainnet | 51,789,455 | 1 |
| bsc-mainnet | 124,013,237 | 1 |
| celo-mainnet | 78,467,495 | 1 |
| ethereum-mainnet | 26,056,865 | 1 |
| hyperevm-mainnet | 46,880,485 | 1 |
| ink-mainnet | 56,869,844 | 1 |
| monad-mainnet | 107,988,865 | 1 |
| optimism-mainnet | 157,384,740 | 1 |
| plasma-mainnet | 33,427,320 | 1 |
| polygon-mainnet | 94,442,077 | 1 |
| robinhood-mainnet | 72,514,831 | 1 |
| sonic-mainnet | 79,908,007 | 1 |
| unichain-mainnet | 59,619,894 | 1 |
| worldchain-mainnet | 35,516,309 | 1 |

The Router ceased to contribute directly to the Pot init-code hash in this rollout:
new Pots read the Kitchen default Router at creation. The Pot's changed bytecode still
changed that release's init-code hash. See the [Kitchen upgrade policy](kitchen/compatibility.md)
before upgrading or changing the Router.

Use the released `abis.json` for the target Router. Follow the [Kitchen deployment guide](kitchen/deployment.md) to verify the selected release and the installed Router.

## Verification scope

The historical generation-3 tests checked bounded quotes, partial fills, callback authorization
and rollback. These tests did not measure live pool pricing or establish a gas bound.
The current tree builds generation 4; use the historical generation-3 ABI for existing
Pots that still point to it.
