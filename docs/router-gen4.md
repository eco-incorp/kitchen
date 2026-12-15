# Router generation 4: callback venues only, one exact-input method per family

Generation 4 of the [EVM Router](../evm/src/Router.sol) handles venues that call back into a Pot during a swap.
Programs call pay-first venues directly. Generation 4 removes `swap(SwapParams)`, the pool-type enum,
`payer`, signed amounts and quote functions.

Generation 3 remains a separate deployed Router. Check the Pot's Router (`pot.router()`) and use the
matching ABI.

From the release that adds [Pot handlers](pot-handlers.md), the Router's `fallback` reverts
`UnknownSelector(selector)` for every selector it does not declare; a Dispatcher in front of it reads
that as "not a swap". Generation-4 Routers released before it have no `fallback`, and the same call
reverts with empty data. Either way a generation-3-shaped call to a generation-4 Pot fails loudly
rather than being misread. Check that Router against the release's `addresses.json` to know which.

## 1. The surface

Every swap method shares one contract:

- **Only the Pot itself may call it.** The Router runs in the Pot's context and the Pot pays.
- **`amountIn` is unsigned and always the exact input.** There is no way to ask for an exact output.
  An `amountIn` the venue's signed amount cannot carry as a positive exact input reverts
  `AmountInTooLarge` rather than wrapping into an exact output: above `int256` max for V3, V4 and
  Infinity CL, above `int128` max for Infinity Bin. Maverick's `exactOutput` is a constant `false`.
- **The venue is paid only in `tokenIn`, at most once, and never more than `amountIn`.** A venue that
  stops early (a price or tick limit) is paid what it took, and the rest stays in the Pot.
- **`amountIn == 0` returns `(0, 0)` without touching the venue,** so a leg a split sized to zero
  costs almost nothing and needs no `if` in the program.
- **It returns `(amountInUsed, amountOut)`: what the Router paid, and the output the venue
  reported.** Neither is a balance reading. Use an aggregate balance floor if a fee-on-transfer
  token or untrusted venue could deliver less than the reported output.

| Family | Method |
| --- | --- |
| Uniswap V3, PancakeSwap V3, Algebra, Synthra V3, UnitFlow V3, HyperSwap V3 | `swapV3(pool, tokenIn, zeroForOne, amountIn, sqrtPriceLimitX96, recipient)` |
| Uniswap V4 | `swapV4(poolManager, PoolKey key, tokenIn, zeroForOne, amountIn, sqrtPriceLimitX96, recipient)` |
| Maverick V2 | `swapMaverickV2(pool, tokenIn, tokenAIn, amountIn, int32 tickLimit, recipient)` |
| PancakeSwap Infinity CL | `swapInfinityCL(vault, InfinityPoolKey key, tokenIn, zeroForOne, amountIn, sqrtPriceLimitX96, recipient)` |
| PancakeSwap Infinity Bin | `swapInfinityBin(vault, InfinityPoolKey key, tokenIn, swapForY, amountIn, recipient)` |
| Flash, any of the above | `flash(bytes callback, bytes swap)` |

All six return `(uint256 amountInUsed, uint256 amountOut)`.

- **One `swapV3` serves the whole V3 family.** Every fork above keeps Uniswap V3's pool `swap`
  selector, and the name a pool calls back under (`uniswapV3SwapCallback`, `pancakeV3SwapCallback`,
  `algebraSwapCallback`, `synthraV3SwapCallback`, `unitFlowV3SwapCallback`,
  `hyperswapV3SwapCallback`) is how they differ. The Router answers all six through one guarded
  handler.
- **A price limit of 0 means none.** It becomes the boundary one step inside the sqrt-price range.
  Maverick's `tickLimit` is passed through unchanged, and zero is a real tick there:
  `type(int32).max` (tokenA in) or `type(int32).min` (tokenB in) is the full range.
- **V4 and Infinity name `tokenIn` through their key.** It is `currency0` when `zeroForOne`. The zero
  address is the native token, which the Pot must already hold (V4 settles it by `msg.value`).
- **There is no `hookData`.** V4 and Infinity swaps send empty data to hooks.

### A limit the pool has already reached reverts

A swap is offered to the venue as given. A V3 pool whose price is already at or past
`sqrtPriceLimitX96` reverts (`SPL`), and so does V4. So in a split under one common limit, a leg must
not be offered to a pool that a moved price has already carried past the limit, or that a previous
leg stopped exactly on: the whole cook would revert. `RouterFork.t.sol`'s distributed case checks
every pool starts above the limit and ends exactly on it.

Generation 3 behaves the same.

### What the callbacks enforce

| Callback | Caller | Single-use | Cap | Lanes |
| --- | --- | --- | --- | --- |
| six V3 names | the in-flight pool | the gate is consumed before anything runs | input ≤ `amountIn` | an owed output lane is refused |
| `maverickV2SwapCallback` | the in-flight pool | gate consumed | input ≤ `amountIn` | pays the swap's `tokenIn`, never the token the callback names |
| `unlockCallback` (V4) | the PoolManager the swap unlocked | the record is consumed before the swap | input owed ≤ `amountIn` | an owed output lane and an owed-to-caller input lane are refused |
| `lockAcquired` (Infinity CL and Bin) | the Vault the swap locked | the record is consumed before the swap | input owed ≤ `amountIn` | same as V4 |

Generation 4 extends the single-use and input-cap checks to V4 and Infinity.

The V4/Infinity trust boundary is unchanged. A program naming a non-canonical PoolManager or Vault
trusts it with what the Pot holds, because such a manager can forge the payload it forwards.

### `tokenIn` is an argument, not read from the pool

The V3 and Maverick methods take `tokenIn` even though the pool could be asked for it. A pool is the
program's choice, often from an indexer. If the Router read the token from the pool, a fake pool
could name any token the Pot holds and ask for `amountIn` units of it. On the solver's shared Pot,
with an 18-decimal `amountIn` and a 6-decimal stablecoin, that is the whole balance.

With `tokenIn` named by the caller, the cap means what it says: a dishonest pool can take at most the
input the program already meant to spend. An honest pool that is not a `tokenIn` pool, or is asked
the wrong direction, fails its own balance check.

## 2. Flash

`flash(callback, swap)` runs `swap`, the complete calldata of one of the five swap methods, and runs
`callback` inside that venue's callback:

1. **After authentication, before payment.** By the time `callback` runs, the venue has sent the
   output, and it pays out of whatever the Pot holds then.
2. **It runs as the Pot.** It is a self-contained program, delegatecalled into the engine the
   in-flight cook is running.
3. **A short Pot reverts the swap.** A callback that leaves the Pot short fails the payment (V3,
   Maverick) or the manager's settle-on-exit check (V4, Infinity), and the whole swap reverts.

**How the program reaches the callback.** It rides the venue's own channel: the `data` a V3 or
Maverick pool hands back, or for V4 and Infinity the unlock/lock payload (which is the entry's own
calldata). Only a hash is held, in one transient slot: `keccak256(keccak256(program), venue,
engine)`, the venue being the pool, manager or vault the swap names and the engine the one running
the cook that called `flash`. The callback runs only bytes that hash to it for the venue calling
back and the engine in flight, and clears the slot first, so it cannot run twice. A venue that
hands back other bytes, another venue's callback that hands back this program, or a callback
reached while a cook on another engine is in flight gets `CallbackMismatch`. A `flash` run inside
the call of an outer flash's venue puts back the word it found when it finishes, so the outer
program still runs in its own venue's callback.

**What a flash cannot do silently.** `flash` reverts `CallbackNotRun` if the slot is still armed
after the swap. That covers a zero amount, a Maverick swap that filled nothing, and a venue that
never called back, so a flash leg cannot be skipped. An empty `callback` reverts `EmptyProgram`. A
`swap` that is not one of the five methods reverts `UnknownSwap`, which also rules out
`flash(flash(…))`.

**Why one entry point.** The alternatives each cost something `flash` does not:
- A flash variant per family adds five near-duplicate methods.
- A trailing `bytes callback` on every method makes every plain leg pay to encode an empty dynamic
  argument.
- A separate "arm" call makes every plain swap check for a stale armed program.

`flash` keeps the plain methods flash-free. They pay one transient read per callback, as generation
3 did. `swap` is dispatched internally rather than re-entered, so a flash leg runs the same code path
as the plain method.
**Generation 3's requirement that payer and recipient both be the Pot is gone.** There is no payer.
If `recipient` is elsewhere, the borrowed output is not available to the callback.

## Migration

- Use `IRouter` from the released `abis.json` that matches the Pot's Router. Keep generation-3 ABI support for callers that still target generation 3.
- Replace unified calls with the per-family methods above. Pass an unsigned exact input, and wrap full swap calldata in `flash` when a callback is needed.
- Quote generation 4 through `cook` under `eth_call`. Keep an aggregate balance floor for execution.
- Verify deployed Pot code and the actual Router address before signing or funding. A successful cook is not sufficient identity proof.
- Changing Kitchen's default Router does not move existing Pots. Upgrade an existing Pot only if its kind permits a Router change, and coordinate the Router and client updates.
- Qualify the actual released Kitchen and execution engine pair before deployment. Local Router tests do not replace this gate.

## Local tests

From `evm`, run `forge test --match-path 'test/router/**'`. See the [build guide](kitchen/README.md) for fork-test prerequisites.
