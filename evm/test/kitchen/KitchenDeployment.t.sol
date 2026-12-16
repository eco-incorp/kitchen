// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import {
    OwnableUpgradeable
} from "../../lib/openzeppelin-contracts-upgradeable/contracts/access/OwnableUpgradeable.sol";
import { Kitchen } from "../../src/Kitchen.sol";
import { KitchenProxy } from "../../src/KitchenProxy.sol";
import { Pot } from "../../src/Pot.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Initializable } from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import { Create2 } from "@openzeppelin/contracts/utils/Create2.sol";
import "forge-std/Test.sol";

contract KitchenDeploymentTest is Test {
    address internal router = makeAddr("router");
    address internal operator = makeAddr("operator");

    function test_create3InitializesExplicitOwnerInProxyStorage() public {
        (address implementationAddress, address implementationCreate3Proxy) = _create3(
            bytes32(uint256(1)), abi.encodePacked(type(Kitchen).creationCode, abi.encode(KitchenFixture.dispatcher()))
        );
        (address proxyAddress, address proxyCreate3Proxy) = _create3(
            bytes32(uint256(2)),
            abi.encodePacked(
                type(KitchenProxy).creationCode, abi.encode(implementationAddress, operator, uint256(1 gwei))
            )
        );
        Kitchen implementation = Kitchen(payable(implementationAddress));
        Kitchen kitchen = Kitchen(payable(proxyAddress));
        assertEq(kitchen.owner(), operator);
        assertEq(implementation.owner(), address(0));
        assertEq(kitchen.executionFee(), 1 gwei);
        // KitchenProxy's constructor cannot carry a Router, so a fresh proxy has none until its
        // owner's setRouter — and cannot mint a Pot until then.
        assertEq(kitchen.router(), address(0), "a fresh proxy starts with no Router");
        vm.expectRevert(Pot.RouterUnset.selector);
        kitchen.deployPot(operator, bytes32(0));
        vm.etch(router, KitchenFixture.DECLINING_ROUTER);
        vm.prank(operator);
        kitchen.setRouter(router);
        assertEq(kitchen.router(), router);
        assertEq(implementation.router(), address(0), "the implementation's own storage is untouched");

        vm.prank(operator);
        kitchen.setExecutionFee(1 gwei);
        assertEq(kitchen.executionFee(), 1 gwei);
        assertEq(implementation.executionFee(), 0);
        Kitchen next = KitchenFixture.implementation();
        address[3] memory unauthorized = [implementationCreate3Proxy, proxyCreate3Proxy, makeAddr("outsider")];
        for (uint256 i; i < unauthorized.length; ++i) {
            address caller = unauthorized[i];
            bytes memory denied = abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, caller);
            vm.startPrank(caller);
            // Every owner-gated entry point, not a representative one: `setExecutionFee` was added
            // here in place of `transferOwnership` rather than beside it, which left the ownership
            // transfer unguarded by this loop.
            vm.expectRevert(denied);
            kitchen.transferOwnership(caller);
            vm.expectRevert(denied);
            kitchen.setExecutionFee(2 gwei);
            vm.expectRevert(denied);
            kitchen.withdrawExecutionFees(caller, 0);
            vm.expectRevert(denied);
            kitchen.setRouter(router);
            vm.expectRevert(denied);
            kitchen.upgradeToAndCall(address(next), "");
            vm.expectRevert(Initializable.InvalidInitialization.selector);
            kitchen.initialize(caller, 1 gwei);
            vm.stopPrank();
        }
        vm.prank(operator);
        kitchen.upgradeToAndCall(address(next), "");
        assertEq(kitchen.owner(), operator);
        assertEq(kitchen.executionFee(), 1 gwei, "the fee survives the upgrade");
        // The candidate implementation is ownerless in its own storage — an upgrade moves the
        // proxy's implementation slot and touches nothing in the implementation itself.
        assertEq(next.owner(), address(0), "an implementation must never own itself");
    }

    function testFuzz_fixedPotProxyPredictsDeployedPot(
        address owner,
        bytes32 salt,
        address otherRouter
    ) public {
        vm.assume(owner != address(0));
        vm.assume(uint160(otherRouter) > 0xffff && otherRouter.code.length == 0 && otherRouter != router);
        Kitchen implementation = KitchenFixture.implementation();
        Kitchen kitchen = Kitchen(payable(new KitchenProxy(address(implementation), operator, 1 gwei)));
        vm.etch(router, KitchenFixture.DECLINING_ROUTER);
        vm.prank(operator);
        kitchen.setRouter(router);
        bytes32 deploymentSalt = keccak256(abi.encode(owner, salt));
        address potProxy = Create2.computeAddress(
            deploymentSalt, 0x21c35dbe1b344a2488cf3321d6ce542f8e9f305544ff09e4993a62319a497c1f, address(kitchen)
        );
        address predicted = address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", potProxy, hex"01")))));
        vm.etch(otherRouter, KitchenFixture.DECLINING_ROUTER);
        vm.prank(operator);
        kitchen.setRouter(otherRouter);
        assertEq(kitchen.predictPot(owner, salt), predicted, "Router changes cannot change CREATE3 prediction");
        vm.prank(operator);
        kitchen.setRouter(router);
        assertEq(kitchen.predictPot(owner, salt), predicted);
        assertEq(kitchen.deployPot(owner, salt), predicted);
        assertEq(Pot(payable(predicted)).owner(), owner);
        assertEq(Pot(payable(predicted)).userSalt(), salt);
        assertEq(Pot(payable(predicted)).router(), router, "the Router is explicit construction context");
    }

    function _create3(
        bytes32 salt,
        bytes memory initcode
    ) private returns (address deployed, address potProxy) {
        // CreateX child initcode, matching the factory's nonce-one derivation.
        potProxy = Create2.deploy(0, salt, hex"67363d3d37363d34f03d5260086018f3");
        deployed = address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", potProxy, hex"01")))));
        vm.prank(operator);
        (bool created,) = potProxy.call(initcode);
        assertTrue(created);
        assertGt(deployed.code.length, 0);
    }
}
