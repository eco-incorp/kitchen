// SPDX-License-Identifier: GPL-2.0-or-later
// Declares a subset of the PancakeSwap Infinity interfaces published in pancakeswap/infinity-core.
// Upstream sources, revisions and notices: THIRD_PARTY_NOTICES.md.
pragma solidity ^0.8.19;

import { BalanceDelta, Currency } from "./IUniswapV4.sol";

/// @title PancakeSwap Infinity Core Types
/// @notice Minimal call surface for PancakeSwap Infinity (BSC/Base) swaps: the singleton Vault
///         (flash accounting + lock) and the CL / Bin pool managers.
/// @dev Signatures frozen against `pancakeswap/infinity-core` sources and re-verified against the
///      DEPLOYED BSC runtime bytecode (block 108,129,542) — every selector below was located in the
///      corresponding contract's dispatcher and, where noted, exercised live:
///        Vault 0x238a358808379702088667322f80aC48bAd5e6c4:
///          lock(bytes)                              = 0x81548319  (present; exercised via CLQuoter)
///          sync(address)                            = 0xa5841194  (present)
///          settle()                                 = 0x11da60b4  (present; payable)
///          settleFor(address)                       = 0x3dd45adb  (present)
///          take(address,address,uint256)            = 0x0b0d9c09  (present)
///          currencyDelta(address,address)           = 0xa54b2831  (present)
///          isAppRegistered(address)                 = 0x8403be91  (probed true for BOTH managers)
///        CLPoolManager 0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b:
///          swap((address,address,address,address,uint24,bytes32),(bool,int256,uint160),bytes)
///                                                   = 0xcd0cc1ce  (present)
///          getSlot0(bytes32)                        = 0xc815641c  (probed: USDT/Beat -> fee 67)
///          getLiquidity(bytes32)                    = 0xfa6793d5  (present)
///          getPoolTickInfo(bytes32,int24)           = 0x5aa208a4  (present)
///          poolIdToPoolKey(bytes32)                 = 0x0e2d484a  (probed: full 6-field key)
///        BinPoolManager 0xC697d2898e0D09264376196696c51D7aBbbAA4a9:
///          swap((address,address,address,address,uint24,bytes32),bool,int128,bytes)
///                                                   = 0x911a63b7  (present)
///          getSlot0(bytes32)                        = 0xc815641c  (probed: lisUSD/USD1 activeId)
///          poolIdToPoolKey(bytes32)                 = 0x0e2d484a  (probed)
///        Callback: lockAcquired(bytes)              = 0xab6291fe  (line-verified ILockCallback.sol;
///          clear of every selector the surviving {Pot} dispatches natively — cook(address,bytes)
///          = 0xb38dbf14, owner() = 0x8da5cb5b, router() = 0xf887ea40, inFlightEngine() = 0x9fd004e1,
///          the three the gate added: gateSalt() = 0xeb77129b, userSalt() = 0x0ef44173,
///          kitchen() = 0xba0909dd, and the settable Router's setRouter(address) = 0xc0d78655.
///          Three retired selectors are kept alongside so the check also covers a Pot deployed
///          before a rename — cook(bytes[]) = 0xbcb485b8, cook(bytes) = 0x8cba9fca and
///          v12Runtime() = 0x7c84f8b4 — but the eight above are the live set, and a new Router
///          function must be checked against THEM.
///          RouterInfinity.t.sol asserts the live set from `Pot.cook.selector` rather than from
///          this list, so the executable gate cannot drift from the comment.)
///      PoolId = keccak256(abi.encode(key)) — reproduced on-chain for USDT/Beat
///      (0xb2842060…92be) and lisUSD/USD1 (0x87a668db…4ee4).

/// @notice Pool key identifying a PancakeSwap Infinity pool (CL or Bin)
/// @dev 6 fields — unlike Uniswap V4 the key carries the pool manager itself and packs
///      tickSpacing/binStep + the hook-permission bitmap into `parameters`.
struct InfinityPoolKey {
    Currency currency0; // Lower currency address (sorted); address(0) = native BNB/ETH
    Currency currency1; // Higher currency address
    address hooks; // Hooks contract (address(0) = hookless)
    address poolManager; // CLPoolManager or BinPoolManager — part of the key
    uint24 fee; // Static LP fee in hundredths of a bip, or 0x800000 = dynamic
    bytes32 parameters; // low 16 bits: hook-callback bitmap; CL bits[16..39] tickSpacing (int24);
    // Bin bits[16..31] binStep (uint16)
}

/// @notice Swap parameters for the Infinity CL pool manager
/// @dev NEGATIVE amountSpecified = exact input (verified in CLPool.sol:
///      `bool exactInput = params.amountSpecified < 0;`)
struct CLSwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

/// @title IVault
/// @notice PancakeSwap Infinity singleton Vault — flash accounting + single-locker lock
interface IVault {
    /// @notice Acquire the lock; the Vault re-enters `lockAcquired(data)` on msg.sender and
    ///         reverts CurrencyNotSettled unless every delta is settled when the callback returns
    function lock(
        bytes calldata data
    ) external returns (bytes memory result);

    /// @notice Checkpoint an ERC20 balance BEFORE transferring tokens in (skip for native)
    function sync(
        Currency currency
    ) external;

    /// @notice Pay what is owed (after transferring in; native via msg.value)
    function settle() external payable returns (uint256 paid);

    /// @notice Pay what is owed, crediting `recipient`'s delta
    function settleFor(
        address recipient
    ) external payable returns (uint256 paid);

    /// @notice Pull output owed to the locker
    function take(
        Currency currency,
        address to,
        uint256 amount
    ) external;

    /// @notice View of the open delta for a settler/currency pair
    function currencyDelta(
        address settler,
        Currency currency
    ) external view returns (int256);
}

/// @title ICLPoolManager
/// @notice PancakeSwap Infinity concentrated-liquidity pool manager (V4-class tick walk)
interface ICLPoolManager {
    /// @notice Execute a swap inside the Vault lock; deltas are reported to the Vault
    function swap(
        InfinityPoolKey memory key,
        CLSwapParams memory params,
        bytes calldata hookData
    ) external returns (BalanceDelta delta);

    /// @notice Slot0 of a pool by id — dynamic-fee pools report lpFee = 0 here
    /// @dev protocolFee is packed 12+12 bits per direction (zeroForOne = fee & 0xfff)
    function getSlot0(
        bytes32 id
    ) external view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee);

    /// @notice Recover the full 6-field key from a pool id (populated at initialize)
    function poolIdToPoolKey(
        bytes32 id
    ) external view returns (InfinityPoolKey memory key);
}

/// @title IBinPoolManager
/// @notice PancakeSwap Infinity Liquidity-Book-style bin pool manager
interface IBinPoolManager {
    /// @notice Execute a swap inside the Vault lock; NEGATIVE amountSpecified = exact input
    /// @param swapForY true = tokenX (currency0) in, tokenY (currency1) out
    function swap(
        InfinityPoolKey memory key,
        bool swapForY,
        int128 amountSpecified,
        bytes calldata hookData
    ) external returns (BalanceDelta delta);

    /// @notice Slot0 of a bin pool by id (no sqrt-price concept — active bin id)
    function getSlot0(
        bytes32 id
    ) external view returns (uint24 activeId, uint24 protocolFee, uint24 lpFee);

    /// @notice Recover the full 6-field key from a pool id (populated at initialize)
    function poolIdToPoolKey(
        bytes32 id
    ) external view returns (InfinityPoolKey memory key);
}

/// @title ILockCallback
/// @notice Callback interface for Vault.lock() — the Infinity analogue of V4's IUnlockCallback
interface ILockCallback {
    /// @notice Called by the Vault on the lock() caller, forwarding `data` verbatim
    function lockAcquired(
        bytes calldata data
    ) external returns (bytes memory result);
}
