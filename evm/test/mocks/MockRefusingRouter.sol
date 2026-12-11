// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice A Router that refuses every call. A Pot pointed at it turns "the fallback was reached"
///         from a silent empty success into a revert a test can name. The bare selector
///         `0xffffffff` alone gets a Router's exact decline, the probe a dynamic Private Pot's venue
///         must answer at mint.
contract MockRefusingRouter {
    error RouterReached();
    error UnknownSelector(bytes4 selector);

    fallback() external payable {
        if (msg.data.length == 4 && msg.sig == 0xffffffff) {
            revert UnknownSelector(msg.sig);
        }
        revert RouterReached();
    }
}
