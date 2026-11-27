// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import { ERC20Mock } from "@openzeppelin/contracts/mocks/token/ERC20Mock.sol";

/// @notice An ERC20 that refuses a zero-value transfer, as some deployed tokens do (BNB and LEND
///         are the usual examples).
/// @dev Exists so a guard that skips a zero-value payment has a witness: without such a token a
///      `transfer(x, 0)` is indistinguishable from not calling it at all, and the guard reads as
///      decoration.
contract MockZeroHostileERC20 is ERC20Mock {
    error ZeroValueTransfer();

    function _update(
        address from,
        address to,
        uint256 value
    ) internal override {
        if (value == 0) {
            revert ZeroValueTransfer();
        }
        super._update(from, to, value);
    }
}
