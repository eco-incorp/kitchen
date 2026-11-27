// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Kitchen } from "../../src/Kitchen.sol";
import { Vm } from "forge-std/Vm.sol";

/// @title KitchenFixture
/// @notice Test helper: a Kitchen behind its real proxy, owned by the calling test, unpriced, and
///         on `router`.
/// @dev The Router lives in proxy storage and only the owner sets it, so a bare implementation
///      (`new Kitchen()`) cannot mint a Pot: its Router is zero, and a Pot refuses to start on an
///      unset Router. `router` needs code because `setRouter` refuses one without. Being a library, this runs in
///      the calling test's context, so the test is the owner and can reprice or re-route the result.
///
///      Both contracts are deployed from their build artifacts rather than with `new`. Under via-IR a
///      `new` embeds the created contract's whole object in the creator's, and every suite that
///      builds a Kitchen through here would otherwise carry its own copy of the Kitchen, the Pot it
///      mints and the proxy, which is what the compiler's memory goes on.
library KitchenFixture {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function deploy(
        address router
    ) internal returns (Kitchen kitchen) {
        address implementation = _create(VM.getCode("Kitchen.sol:Kitchen"));
        kitchen = Kitchen(
            payable(_create(
                    abi.encodePacked(
                        VM.getCode("KitchenProxy.sol:KitchenProxy"), abi.encode(implementation, address(this), 1)
                    )
                ))
        );
        kitchen.setExecutionFee(0);
        kitchen.setRouter(router);
    }

    function _create(
        bytes memory initCode
    ) private returns (address deployed) {
        assembly {
            deployed := create(0, add(initCode, 0x20), mload(initCode))
        }
        require(deployed != address(0), "KitchenFixture: deploy failed");
    }
}
