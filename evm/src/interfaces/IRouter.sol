// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import { IMaverickV2SwapCallback } from "./IMaverickV2Pool.sol";
import { ILockCallback, InfinityPoolKey } from "./IPancakeInfinity.sol";
import { IUnlockCallback, PoolKey } from "./IUniswapV4.sol";

// ============================================
// Callback Interfaces
// ============================================
// The V3-family callbacks below take the parameters of IUniswapV3SwapCallback, published in
// Uniswap/v3-core (GPL-2.0-or-later); IPancakeV3SwapCallback mirrors the one in
// pancakeswap/pancake-v3-contracts (GPL-2.0-or-later). Upstream sources, revisions and notices:
// THIRD_PARTY_NOTICES.md.

/// @title IUniswapV3SwapCallback
/// @notice Callback interface for Uniswap V3 pool swaps
interface IUniswapV3SwapCallback {
    /// @notice Called by Uniswap V3 pools during swap execution
    /// @param amount0Delta The amount of token0 owed (positive) or received (negative)
    /// @param amount1Delta The amount of token1 owed (positive) or received (negative)
    /// @param data Arbitrary data passed through by the caller
    function uniswapV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external;
}

/// @title IPancakeV3SwapCallback
/// @notice Callback interface for PancakeSwap V3 pool swaps
interface IPancakeV3SwapCallback {
    /// @notice Called by PancakeSwap V3 pools during swap execution
    /// @param amount0Delta The amount of token0 owed (positive) or received (negative)
    /// @param amount1Delta The amount of token1 owed (positive) or received (negative)
    /// @param data Arbitrary data passed through by the caller
    function pancakeV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external;
}

/// @title IAlgebraSwapCallback
/// @notice Callback interface for Algebra pool swaps (Camelot V3, QuickSwap V3 and other forks)
interface IAlgebraSwapCallback {
    /// @notice Called by Algebra pools during swap execution, with Uniswap V3's arguments
    /// @param amount0Delta The amount of token0 owed (positive) or received (negative)
    /// @param amount1Delta The amount of token1 owed (positive) or received (negative)
    /// @param data Arbitrary data passed through by the caller
    function algebraSwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external;
}

/// @title ISynthraV3SwapCallback
/// @notice Callback interface for Synthra V3 pool swaps (a Uniswap V3 fork)
interface ISynthraV3SwapCallback {
    /// @notice Called by Synthra V3 pools during swap execution, with Uniswap V3's arguments
    /// @param amount0Delta The amount of token0 owed (positive) or received (negative)
    /// @param amount1Delta The amount of token1 owed (positive) or received (negative)
    /// @param data Arbitrary data passed through by the caller
    function synthraV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external;
}

/// @title IUnitFlowV3SwapCallback
/// @notice Callback interface for UnitFlow V3 pool swaps (a Uniswap V3 fork)
interface IUnitFlowV3SwapCallback {
    /// @notice Called by UnitFlow V3 pools during swap execution, with Uniswap V3's arguments
    /// @param amount0Delta The amount of token0 owed (positive) or received (negative)
    /// @param amount1Delta The amount of token1 owed (positive) or received (negative)
    /// @param data Arbitrary data passed through by the caller
    function unitFlowV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external;
}

/// @title IHyperswapV3SwapCallback
/// @notice Callback interface for HyperSwap V3 pool swaps (a Uniswap V3 fork on HyperEVM)
interface IHyperswapV3SwapCallback {
    /// @notice Called by HyperSwap V3 pools during swap execution, with Uniswap V3's arguments
    /// @param amount0Delta The amount of token0 owed (positive) or received (negative)
    /// @param amount1Delta The amount of token1 owed (positive) or received (negative)
    /// @param data Arbitrary data passed through by the caller
    function hyperswapV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external;
}

/// @title IRouter
/// @notice The swap surface a {Pot} delegatecalls: one exact-input method per callback venue family,
///         and {flash} to run a program fragment inside any of them.
/// @dev Only venues that call back mid-swap are here: a Sauce program cannot answer a pool's call
///      into the Pot, so the Router must. Venues that are paid first (Uniswap V2, Curve, Balancer
///      V2, DODO V2, Trader Joe LB, WOOFi) are called by the program directly.
///
///      Every swap method shares one contract:
///        - Only the Pot itself may call it (`msg.sender == address(this)`), so only a program the
///          Pot's owner cooked. The Pot pays: there is no payer argument.
///        - `amountIn` is unsigned and is always the EXACT INPUT. No method can express an exact
///          output, and an `amountIn` a venue's signed amount cannot carry reverts
///          {AmountInTooLarge} rather than wrapping into one.
///        - The venue is paid only in `tokenIn`, only once, and never more than `amountIn`. A
///          venue that stops early (a price or tick limit) is paid what it took, and the rest stays
///          in the Pot.
///        - `amountIn == 0` returns `(0, 0)` without touching the venue, so a leg a split sized to
///          zero costs nothing.
///        - It returns `amountInUsed`, what the Router paid for the leg (V3 and Maverick V2: the
///          callback's payment, which another Router leg run inside the pool's call leaves
///          untouched; code a Shared Pot is cooked with can still write it, see {Pot}), and
///          `amountOut`, the output the venue reported sending to `recipient`. Neither is a
///          balance reading, so a fee-on-transfer token delivers less than `amountOut`.
///
///      V4 and Infinity swaps send their pool's hooks empty `hookData`. A pool whose hooks need data
///      is out of reach, as it was in generation 3: the argument cost every leg 1.1k-1.7k gas and no
///      consumer routes such a pool (`docs/router-gen4.md`).
///
///      The callbacks it inherits are how venues re-enter: the V3 family under each name it uses
///      (Uniswap, PancakeSwap, Algebra, Synthra, UnitFlow, HyperSwap), Uniswap V4's unlock,
///      PancakeSwap Infinity's Vault lock and Maverick V2's swap callback. Each refuses a caller that
///      is not the venue its in-flight swap is driving.
///
///      The Router's fallback reverts `UnknownSelector(bytes4)` for every other selector, which is
///      how a {Dispatcher} in front of it tells a call that is not a swap.
interface IRouter is
    IUniswapV3SwapCallback,
    IPancakeV3SwapCallback,
    IAlgebraSwapCallback,
    ISynthraV3SwapCallback,
    IUnitFlowV3SwapCallback,
    IHyperswapV3SwapCallback,
    IUnlockCallback,
    ILockCallback,
    IMaverickV2SwapCallback
{
    /// @notice Swap on any pool with Uniswap V3's `swap` selector: Uniswap V3, PancakeSwap V3,
    ///         Algebra, Synthra V3, UnitFlow V3 and HyperSwap V3. The name the pool calls back under
    ///         is how the forks differ, and every one is answered.
    /// @param pool The pool. It is not validated: an honest pool that is not a `tokenIn` pool, or
    ///        is asked the wrong direction, fails its own balance check; a dishonest one can take at
    ///        most `amountIn` of `tokenIn`.
    /// @param tokenIn The token the pool is paid in. Named here rather than read from the pool, so
    ///        the pool cannot choose which of the Pot's tokens it is paid in.
    /// @param zeroForOne True to sell the pool's token0 for its token1.
    /// @param sqrtPriceLimitX96 The price the swap stops at; 0 for none.
    /// @param recipient Where the pool sends the output.
    function swapV3(
        address pool,
        address tokenIn,
        bool zeroForOne,
        uint256 amountIn,
        uint160 sqrtPriceLimitX96,
        address recipient
    ) external returns (uint256 amountInUsed, uint256 amountOut);

    /// @notice Swap on a Uniswap V4 pool through its PoolManager's unlock.
    /// @param poolManager The chain's PoolManager. The unlock callback must come from it.
    /// @param key The pool. The zero address is the native token, which the Pot must already hold.
    /// @param tokenIn The token the pool is paid in, named rather than taken from `zeroForOne`, as
    ///        for {swapV3}. It must equal `key.currency0` when `zeroForOne` and `key.currency1`
    ///        otherwise, or the swap reverts {InputTokenMismatch} — so a key sorted on a different
    ///        view of the pair than the caller's (a native-keyed pool the caller sorted as wrapped)
    ///        is refused rather than settling the other currency.
    /// @param sqrtPriceLimitX96 The price the swap stops at; 0 for none.
    /// @param recipient Where the output is taken to.
    function swapV4(
        address poolManager,
        PoolKey calldata key,
        address tokenIn,
        bool zeroForOne,
        uint256 amountIn,
        uint160 sqrtPriceLimitX96,
        address recipient
    ) external returns (uint256 amountInUsed, uint256 amountOut);

    /// @notice Swap on a Maverick V2 pool, paid through its swap callback.
    /// @dev Maverick fills up to `tickLimit` and keeps nothing it did not swap: the callback pays
    ///      exactly the input the pool used, which is why this venue is here rather than paid first.
    /// @param pool The pool; not validated, as for {swapV3}.
    /// @param tokenIn The token the pool is paid in, named rather than read, as for {swapV3}. The
    ///        token the pool's callback names is ignored.
    /// @param tokenAIn True to sell the pool's tokenA for its tokenB.
    /// @param tickLimit Signed Maverick tick passed to the pool unchanged: tokenA-in walks up to it,
    ///        tokenB-in down to it. Zero is a tick, not "no limit"; `type(int32).max` (tokenA in) or
    ///        `type(int32).min` (tokenB in) is the full range.
    /// @param recipient Where the pool sends the output.
    function swapMaverickV2(
        address pool,
        address tokenIn,
        bool tokenAIn,
        uint256 amountIn,
        int32 tickLimit,
        address recipient
    ) external returns (uint256 amountInUsed, uint256 amountOut);

    /// @notice Swap on a PancakeSwap Infinity CL pool through the Vault's lock.
    /// @param vault The chain's Infinity Vault. The lock callback must come from it; the swap is
    ///        sent to `key.poolManager`.
    /// @param key The pool.
    /// @param tokenIn The token the pool is paid in, held to the key's currencies as in {swapV4}.
    /// @param sqrtPriceLimitX96 The price the swap stops at; 0 for none.
    /// @param recipient Where the output is taken to.
    function swapInfinityCL(
        address vault,
        InfinityPoolKey calldata key,
        address tokenIn,
        bool zeroForOne,
        uint256 amountIn,
        uint160 sqrtPriceLimitX96,
        address recipient
    ) external returns (uint256 amountInUsed, uint256 amountOut);

    /// @notice Swap on a PancakeSwap Infinity Bin pool through the Vault's lock.
    /// @dev Bin pools take no price limit. `amountIn` must fit an `int128`.
    /// @param tokenIn The token the pool is paid in, held to the key's currencies as in {swapV4}.
    /// @param swapForY True to sell `key.currency0` (tokenX) for `key.currency1` (tokenY).
    function swapInfinityBin(
        address vault,
        InfinityPoolKey calldata key,
        address tokenIn,
        bool swapForY,
        uint256 amountIn,
        address recipient
    ) external returns (uint256 amountInUsed, uint256 amountOut);

    /// @notice Run `swap`, and inside its venue's callback run `callback`: a flash swap.
    /// @dev `swap` is the complete calldata of one of the five swap methods above. Its venue sends
    ///      the output first; `callback` then runs as a program in the in-flight cook's engine,
    ///      after the venue is authenticated and before the Router pays it, and pays out of what the
    ///      Pot holds by then. A callback that leaves the Pot short fails the payment, and the whole
    ///      swap reverts.
    ///
    ///      The program travels through the venue, as the data its callback hands back, and runs only
    ///      if it hashes, with the venue calling back and the engine in flight, to what this call
    ///      recorded with its venue and its cook's engine; anything else, a program handed back by
    ///      another venue, and a callback reached while a cook on another engine is in flight, reverts
    ///      {CallbackMismatch}. A flash inside the call of an outer flash's venue restores the outer
    ///      record when it ends.
    ///      Reverts {CallbackNotRun} if the venue never called back, which includes a swap of zero
    ///      and a Maverick swap that filled nothing, so a flash leg cannot be skipped silently.
    ///      Returns what `swap` returns.
    /// @param callback A self-contained program for the engine the in-flight cook is running.
    /// @param swap `abi.encodeCall` of `swapV3`, `swapV4`, `swapMaverickV2`, `swapInfinityCL` or
    ///        `swapInfinityBin`.
    function flash(
        bytes calldata callback,
        bytes calldata swap
    ) external returns (uint256 amountInUsed, uint256 amountOut);
}
