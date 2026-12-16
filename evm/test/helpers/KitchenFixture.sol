// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Kitchen } from "../../src/Kitchen.sol";
import { Vm } from "forge-std/Vm.sol";

/// @title KitchenFixture
/// @notice Test helper: a Kitchen behind its real proxy, owned by the calling test, unpriced, and
///         on `router`.
/// @dev The Router lives in proxy storage and only the owner sets it, so a bare implementation
///      ({implementation}, with no proxy) cannot mint a Pot: its Router is zero, and a Pot refuses
///      to start on an unset Router. `router` needs code because `setRouter` refuses one without,
///      and must decline unknown selectors exactly for a dynamic Private Pot to be minted on it.
///      Being a library, this runs in the calling test's context, so the test is the owner and can
///      reprice or re-route the result.
///
///      Contracts are deployed from their build artifacts rather than with `new`. Under via-IR a
///      `new` embeds the created contract's whole object in the creator's, and every suite that
///      builds a Kitchen through here would otherwise carry its own copy of the Kitchen, the Pot it
///      mints and the proxy, which is what the compiler's memory goes on.
library KitchenFixture {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// @notice Runtime for a stand-in Router that declines every call exactly, reverting
    ///         `UnknownSelector(msg.sig)`: the probe answer a dynamic Private Pot's venue must give at mint.
    bytes internal constant DECLINING_ROUTER = hex"63c2a825f560e01b5f5263ffffffff60e01b5f351660045260245ffd";

    function deploy(
        address router
    ) internal returns (Kitchen kitchen) {
        kitchen = Kitchen(
            payable(_create(
                    abi.encodePacked(
                        VM.getCode("KitchenProxy.sol:KitchenProxy"),
                        abi.encode(address(implementation()), address(this), 1)
                    )
                ))
        );
        kitchen.setExecutionFee(0);
        kitchen.setRouter(router);
    }

    /// @notice A Kitchen implementation bound to a fresh Dispatcher, as a release deploys them.
    function implementation() internal returns (Kitchen) {
        return implementation(dispatcher());
    }

    /// @notice A Kitchen implementation bound to `dispatcher_`.
    function implementation(
        address dispatcher_
    ) internal returns (Kitchen) {
        return Kitchen(payable(_create(abi.encodePacked(VM.getCode("Kitchen.sol:Kitchen"), abi.encode(dispatcher_)))));
    }

    /// @notice A Dispatcher. It takes no constructor arguments.
    function dispatcher() internal returns (address) {
        return _create(VM.getCode("Dispatcher.sol:Dispatcher"));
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
