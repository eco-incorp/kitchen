// SPDX-License-Identifier: GPL-2.0-or-later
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

/// @title IV4Quoter
/// @notice Interface for quoting Uniswap V4 swaps
interface IV4Quoter {
    /// @notice Parameters for quoting an exact input single swap
    struct QuoteExactSingleParams {
        PoolKey poolKey;
        bool zeroForOne;
        uint128 exactAmount;
        bytes hookData;
    }

    /// @notice Quote an exact input single swap
    /// @param params The quote parameters
    /// @return amountOut The expected output amount
    /// @return gasEstimate The estimated gas cost
    function quoteExactInputSingle(
        QuoteExactSingleParams memory params
    ) external returns (uint256 amountOut, uint256 gasEstimate);
}

/// @title ExactInputSingleParams for SAUCE inline encoding
/// @notice Modified struct with bytes32 amountIn for SAUCE opcode injection
/// @dev Used instead of abi.encodePacked for cleaner V4 swap encoding
struct ExactInputSingleParamsInline {
    PoolKey poolKey;
    bool zeroForOne;
    bytes32 amountInInline; // SAUCE inline opcode placeholder
    uint128 amountOutMinimum;
    bytes hookData;
}

/// @title IUniversalRouter
/// @notice Interface for Uniswap's Universal Router execute with deadline
interface IUniversalRouter {
    /// @notice Execute a sequence of commands with deadline
    /// @param commands A byte array of commands to execute
    /// @param inputs An array of byte arrays containing inputs for each command
    /// @param deadline The deadline by which the transaction must be executed
    function execute(
        bytes calldata commands,
        bytes[] calldata inputs,
        uint256 deadline
    ) external payable;
}

/// @title IPermit2
/// @notice Minimal interface for Permit2 allowance-based transfers
interface IPermit2 {
    /// @notice Approve a spender to transfer tokens via Permit2
    /// @param token The token to approve
    /// @param spender The spender address
    /// @param amount The amount to approve
    /// @param expiration The expiration timestamp
    function approve(
        address token,
        address spender,
        uint160 amount,
        uint48 expiration
    ) external;
}

/// @title Universal Router Commands for V4
/// @notice Command bytes for Universal Router V4 operations
library V4Commands {
    // V4 swap commands (0x10 range)
    uint8 internal constant V4_SWAP = 0x10;

    // V4 Actions (encoded in inputs)
    uint8 internal constant SWAP_EXACT_IN_SINGLE = 0x06;
    uint8 internal constant SETTLE = 0x09; // settle(currency, amount, payerIsUser)
    uint8 internal constant SETTLE_ALL = 0x0c;
    uint8 internal constant TAKE_ALL = 0x0d;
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

/// @title BalanceDeltaLibrary
/// @notice Library for extracting amounts from BalanceDelta
/// @dev BalanceDelta packs two int128 values: amount0 in UPPER 128 bits, amount1 in LOWER 128 bits
library BalanceDeltaLibrary {
    /// @notice Get the amount0 from the BalanceDelta (upper 128 bits)
    function amount0(
        BalanceDelta delta
    ) internal pure returns (int128 _amount0) {
        // Use arithmetic shift right (sar) to extract upper 128 bits and preserve sign
        assembly ("memory-safe") {
            _amount0 := sar(128, delta)
        }
    }

    /// @notice Get the amount1 from the BalanceDelta (lower 128 bits)
    function amount1(
        BalanceDelta delta
    ) internal pure returns (int128 _amount1) {
        // Use signextend on byte 15 to extract lower 128 bits with sign preservation
        assembly ("memory-safe") {
            _amount1 := signextend(15, delta)
        }
    }
}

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
