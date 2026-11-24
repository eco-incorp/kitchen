// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice A Router that refuses every call. A Pot pointed at it turns "the fallback was reached"
///         from a silent empty success into a revert a test can name.
contract MockRefusingRouter {
    error RouterReached();

    fallback() external payable {
        revert RouterReached();
    }
}
