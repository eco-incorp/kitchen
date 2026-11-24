// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Kitchen } from "../../src/Kitchen.sol";
import { Pot } from "../../src/Pot.sol";
import { KitchenFixture } from "./KitchenFixture.sol";

/// @title PotFixture
/// @notice Test helper: deploy a Pot with a chosen owner and Router through a real {Kitchen}.
/// @dev Pots take their identity from the Kitchen that mints them, so tests deploy through a
///      throwaway Kitchen. Each {deploy} spins its own, so callers stay isolated; the fee is zero
///      and the Kitchen's Router is `router`.
library PotFixture {
    function deploy(
        address owner,
        address router
    ) internal returns (Pot) {
        Kitchen kitchen = KitchenFixture.deploy(router);
        return Pot(payable(kitchen.deployPot(owner, bytes32(0))));
    }

    /// @notice Another Pot from the same Kitchen as `sibling`, owned by `owner`.
    function potFrom(
        Pot sibling,
        address owner
    ) internal returns (Pot) {
        return Pot(payable(Kitchen(payable(sibling.kitchen())).deployPot(owner, bytes32(0))));
    }
}
