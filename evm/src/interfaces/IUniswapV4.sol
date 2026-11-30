// SPDX-License-Identifier: GPL-2.0-or-later
// Declares a subset of the Uniswap V4 types and interfaces published in Uniswap/v4-core and
// Uniswap/v4-periphery (MIT). Upstream sources, revisions and notices: THIRD_PARTY_NOTICES.md.
pragma solidity ^0.8.19;

/// @title Uniswap V4 Core Types
/// @notice Core types used across Uniswap V4 contracts

/// @dev Currency is a wrapper around address for type safety
type Currency is address;

/// @dev PoolId is the hash of the PoolKey
type PoolId is bytes32;

/// @notice Struct representing a pool key for identifying a V4 pool
/// @dev Pools are identified by their PoolKey, not by a contract address
struct PoolKey {
    Currency currency0; // Lower currency address (sorted)
    Currency currency1; // Higher currency address (sorted)
    uint24 fee; // LP fee in hundredths of a bip (i.e. 3000 = 0.30%)
    int24 tickSpacing; // Tick spacing for the pool
    address hooks; // Hooks contract address (address(0) for no hooks)
}

/// @title IStateView
/// @notice Interface for reading Uniswap V4 pool state
interface IStateView {
    /// @notice Get the slot0 state of a pool
    /// @param poolId The ID of the pool
    /// @return sqrtPriceX96 The current sqrt price
    /// @return tick The current tick
    /// @return protocolFee The protocol fee
    /// @return lpFee The LP fee
    function getSlot0(
        PoolId poolId
    ) external view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee);

    /// @notice Get the liquidity of a pool
    /// @param poolId The ID of the pool
    /// @return liquidity The current liquidity
    function getLiquidity(
        PoolId poolId
    ) external view returns (uint128 liquidity);
}

/// @title PoolIdLibrary
/// @notice Library for computing PoolId from PoolKey
library PoolIdLibrary {
    /// @notice Compute the PoolId from a PoolKey
    /// @param poolKey The pool key
    /// @return The computed PoolId
    function toId(
        PoolKey memory poolKey
    ) internal pure returns (PoolId) {
        return PoolId.wrap(keccak256(abi.encode(poolKey)));
    }
}

/// @title CurrencyLibrary
/// @notice Library for Currency type operations
library CurrencyLibrary {
    Currency internal constant NATIVE = Currency.wrap(address(0));

    function unwrap(
        Currency currency
    ) internal pure returns (address) {
        return Currency.unwrap(currency);
    }

    function wrap(
        address addr
    ) internal pure returns (Currency) {
        return Currency.wrap(addr);
    }
}

// =============================================================================
// V4 PoolManager Direct Swap Interfaces (for SauceRouter)
// =============================================================================

/// @dev BalanceDelta is a packed int256 with amount0 in UPPER 128 bits and amount1 in LOWER 128 bits
type BalanceDelta is int256;

/// @notice Parameters for the swap function
struct SwapParams {
    bool zeroForOne; // Direction of swap: true for currency0 -> currency1
    int256 amountSpecified; // NEGATIVE for exact input, positive for exact output
    uint160 sqrtPriceLimitX96; // Price limit for the swap
}

/// @title IPoolManager
/// @notice Interface for Uniswap V4 PoolManager direct interactions
interface IPoolManager {
    /// @notice Unlock the pool manager to perform operations
    /// @dev Caller must implement IUnlockCallback
    /// @param data Data to pass to the unlock callback
    /// @return result The result from unlockCallback
    function unlock(
        bytes calldata data
    ) external returns (bytes memory result);

    /// @notice Execute a swap on a pool
    /// @param key The pool to swap on
    /// @param params The swap parameters
    /// @param hookData Data to pass to hooks
    /// @return swapDelta The balance delta from the swap (packed amount0, amount1)
    function swap(
        PoolKey memory key,
        SwapParams memory params,
        bytes calldata hookData
    ) external returns (BalanceDelta swapDelta);

    /// @notice Sync a currency to prepare for settlement
    /// @dev Must be called before transferring tokens to the PoolManager for settlement
    /// @param currency The currency to sync
    function sync(
        Currency currency
    ) external;

    /// @notice Take tokens from the PoolManager (positive delta)
    /// @param currency The currency to take
    /// @param to The recipient address
    /// @param amount The amount to take
    function take(
        Currency currency,
        address to,
        uint256 amount
    ) external;

    /// @notice Settle a currency balance (negative delta)
    /// @dev Tokens must be transferred to PoolManager before calling
    /// @return paid The amount that was settled
    function settle() external payable returns (uint256 paid);

    /// @notice Get the current delta for a caller and currency
    /// @param caller The caller address
    /// @param currency The currency
    /// @return The current delta
    function currencyDelta(
        address caller,
        Currency currency
    ) external view returns (int256);
}

/// @title IUnlockCallback
/// @notice Callback interface for PoolManager.unlock()
interface IUnlockCallback {
    /// @notice Called by the pool manager on msg.sender when unlock is called
    /// @param data The data passed to unlock()
    /// @return result Any data to return to the caller of unlock()
    function unlockCallback(
        bytes calldata data
    ) external returns (bytes memory result);
}
