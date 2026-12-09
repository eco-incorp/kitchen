// SPDX-License-Identifier: GPL-2.0-or-later
// Declares a subset of the Maverick V2 pool and swap-callback interfaces published in
// maverickprotocol/v2-common (GPL-2.0-or-later). Upstream sources, revisions and notices:
// THIRD_PARTY_NOTICES.md.
pragma solidity ^0.8.19;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title IMaverickV2Pool
/// @notice Minimal interface for Maverick V2 pool swaps
interface IMaverickV2Pool {
    struct SwapParams {
        uint256 amount;
        bool tokenAIn;
        bool exactOutput;
        int32 tickLimit;
    }

    /// @notice Execute a swap (callback pattern — pool calls maverickV2SwapCallback)
    /// @param recipient Address to receive output tokens
    /// @param params Swap parameters
    /// @param data Callback data
    /// @return amountIn Amount of input tokens consumed
    /// @return amountOut Amount of output tokens received
    function swap(
        address recipient,
        SwapParams calldata params,
        bytes calldata data
    ) external returns (uint256 amountIn, uint256 amountOut);

    /// @notice Get tokenA address
    function tokenA() external view returns (address);

    /// @notice Get tokenB address
    function tokenB() external view returns (address);
}

/// @title IMaverickV2SwapCallback
/// @notice Callback interface for Maverick V2 pool swaps
interface IMaverickV2SwapCallback {
    /// @notice Called by Maverick V2 pool during swap execution
    /// @param tokenIn Input token the pool expects to be paid
    /// @param amountIn Amount of input tokens to pay
    /// @param amountOut Amount of output tokens received
    /// @param data Callback data
    function maverickV2SwapCallback(
        IERC20 tokenIn,
        uint256 amountIn,
        uint256 amountOut,
        bytes calldata data
    ) external;
}
