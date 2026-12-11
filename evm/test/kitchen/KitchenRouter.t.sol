// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {
    OwnableUpgradeable
} from "../../lib/openzeppelin-contracts-upgradeable/contracts/access/OwnableUpgradeable.sol";
import { Kitchen } from "../../src/Kitchen.sol";
import { KitchenProxy } from "../../src/KitchenProxy.sol";
import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Program, StubEngine } from "../helpers/StubEngine.sol";
import { KitchenV1, PotV1 } from "./fixtures/KitchenV1.sol";
import { ERC1967Utils } from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import { Create2 } from "@openzeppelin/contracts/utils/Create2.sol";
import "forge-std/Test.sol";

/// @notice {Kitchen.setRouter}: the Router new Pots start on is Kitchen STATE, owner-settable,
///         with no implementation or Pot address depending on it.
contract KitchenRouterTest is Test {
    event RouterSet(address indexed router);

    /// @dev `KitchenStorage.router`: the second word of the `sauce.storage.Kitchen` namespace.
    bytes32 internal constant ROUTER_SLOT =
        bytes32(uint256(0x5384a20a2274531eff1a9d6e0fd4a21c7fd0f38287b942efdb9af2a20efe5a00) + 1);

    /// @dev The historical kitchen-evm 1.1.0 implementation
    ///      release: its address, which its UUPS `__self`
    ///      immutable names, the hash of the runtime `fixtures/` holds, and the Pot hash it mints with.
    address internal constant LIVE_IMPLEMENTATION = 0xcb0cc74D13B2CBC8c00581F16b6c004462687CEd;
    bytes32 internal constant LIVE_IMPLEMENTATION_RUNTIME_KECCAK =
        0xd296af8989e4d9b550054fe38d1a69d2b9e86a0fb9081899a158c1b71a1a9706;
    bytes32 internal constant LIVE_POT_INIT_CODE_HASH =
        0xbca068ebd8e256b92e760e595c8e4e0fa6d82764de3b68bb170daa822d5b7585;

    address internal operator = makeAddr("operator");
    address internal potOwner = makeAddr("potOwner");
    bytes32 internal salt = bytes32(uint256(7));

    Kitchen internal implementation;
    Kitchen internal kitchen;
    address internal routerA;
    address internal routerB;

    function setUp() public {
        routerA = address(new Router());
        routerB = address(new Router());
        implementation = KitchenFixture.implementation();
        kitchen = Kitchen(payable(new KitchenProxy(address(implementation), operator, 1)));
        vm.startPrank(operator);
        kitchen.setExecutionFee(0);
        kitchen.setRouter(routerA);
        vm.stopPrank();
    }

    // =========================================================================
    //  setRouter
    // =========================================================================

    function test_setRouterIsOwnerOnly() public {
        address pending = makeAddr("pending");
        vm.prank(operator);
        kitchen.transferOwnership(pending);
        address[4] memory callers = [makeAddr("stranger"), potOwner, pending, routerA];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, callers[i]));
            kitchen.setRouter(routerB);
        }
        // The bare implementation has no owner at all, so its own copy can never be pointed anywhere.
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, operator));
        implementation.setRouter(routerB);
        assertEq(kitchen.router(), routerA, "nothing moved");
    }

    function test_setRouterRefusesACodelessRouter() public {
        address[2] memory codeless = [address(0), makeAddr("codeless")];
        for (uint256 i; i < codeless.length; ++i) {
            vm.prank(operator);
            vm.expectRevert(Kitchen.RouterHasNoCode.selector);
            kitchen.setRouter(codeless[i]);
        }
        assertEq(kitchen.router(), routerA, "nothing moved");
    }

    function test_setRouterEmitsAndIsReadBack() public {
        vm.expectEmit(true, false, false, false, address(kitchen));
        emit RouterSet(routerB);
        vm.prank(operator);
        kitchen.setRouter(routerB);
        assertEq(kitchen.router(), routerB);
        assertEq(vm.load(address(kitchen), ROUTER_SLOT), bytes32(uint256(uint160(routerB))), "held in the namespace");
        assertEq(kitchen.executionFee(), 0, "the fee word beside it is untouched");
    }

    /// @notice THE PROPERTY: a Router switch is one owner call on the SAME implementation. It moves no
    ///         Pot address: Pots minted after it start on the new Router, a Pot minted before it
    ///         keeps its own until its owner adopts the new one, and both keep cooking.
    function test_setRouterMovesNewPotsOnlyOnTheSameImplementation() public {
        address engine = address(new StubEngine());
        bytes32 hashBefore = kitchen.potInitCodeHash();
        bytes32 implementationBefore = vm.load(address(kitchen), ERC1967Utils.IMPLEMENTATION_SLOT);
        Pot existing = Pot(payable(kitchen.deployPot(potOwner, salt)));
        assertEq(existing.router(), routerA, "premise: minted on the first Router");

        vm.prank(operator);
        kitchen.setRouter(routerB);

        assertEq(
            vm.load(address(kitchen), ERC1967Utils.IMPLEMENTATION_SLOT),
            implementationBefore,
            "no upgrade: the same implementation"
        );
        assertEq(kitchen.potInitCodeHash(), hashBefore, "the Pot hash does not move");
        assertEq(kitchen.predictPot(potOwner, salt), address(existing), "nor any prediction");

        bytes32 freshSalt = bytes32(uint256(8));
        address potProxy = Create2.computeAddress(
            keccak256(abi.encode(potOwner, freshSalt)),
            0x21c35dbe1b344a2488cf3321d6ce542f8e9f305544ff09e4993a62319a497c1f,
            address(kitchen)
        );
        address formula = address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", potProxy, hex"01")))));
        Pot fresh = Pot(payable(kitchen.deployPot(potOwner, freshSalt)));
        assertEq(address(fresh), formula, "a new Pot lands at the unchanged address formula");
        assertEq(fresh.router(), routerB, "and starts on the new Router");
        assertEq(existing.router(), routerA, "an existing Pot keeps its Router");

        assertTrue(_cooks(existing, engine), "a Pot on the old Router cooks after the switch");
        assertTrue(_cooks(fresh, engine), "and a Pot on the new one");

        vm.prank(operator);
        vm.expectRevert(Pot.NotOwner.selector);
        existing.setRouter(routerB);
        vm.prank(potOwner);
        existing.setRouter(routerB);
        assertEq(existing.router(), routerB, "the owner moved it");
        assertTrue(_cooks(existing, engine));
    }

    // =========================================================================
    //  Never unset
    // =========================================================================

    /// @notice A fresh proxy has no Router until its owner's first setRouter — KitchenProxy's
    ///         constructor cannot carry one — and a Pot refuses to start on an unset Router, so
    ///         nothing can be minted in that window. Zero is the only bad value that can reach the
    ///         constructor: `setRouter` is the word's only writer and refuses an address without code
    ///         (`test_setRouterRefusesACodelessRouter`), and deployed code cannot disappear.
    function test_potCreationRefusesAnUnsetRouter() public {
        Kitchen fresh = Kitchen(payable(new KitchenProxy(address(implementation), operator, 1)));
        assertEq(fresh.router(), address(0), "premise: unset");
        assertEq(vm.load(address(fresh), ROUTER_SLOT), bytes32(0), "premise: the word is empty");
        vm.expectRevert(Pot.RouterUnset.selector);
        fresh.deployPot(potOwner, salt);

        vm.prank(operator);
        fresh.setRouter(routerA);
        assertEq(Pot(payable(fresh.deployPot(potOwner, salt))).router(), routerA);
    }

    /// @notice The upgrade away from the live generation-2 implementation — which held the Router as
    ///         an immutable, leaving this storage word empty — installs the implementation and its
    ///         Router in ONE transaction: `upgradeToAndCall(new, setRouter(router))`, with the
    ///         owner's authority carried through the delegatecall.
    function test_theUpgradeFromTheGenerationTwoRouterSetsTheRouterAtomically() public {
        Kitchen live = Kitchen(payable(new KitchenProxy(address(new KitchenV1(routerA)), operator, 1 gwei)));
        address v1Pot = KitchenV1(payable(address(live))).deployPot(potOwner, salt);
        assertEq(PotV1(payable(v1Pot)).router(), routerA, "premise: a generation-2 Pot on its immutable Router");
        assertEq(vm.load(address(live), ROUTER_SLOT), bytes32(0), "premise: generation 2 never wrote the word");

        Kitchen next = KitchenFixture.implementation();
        vm.expectEmit(true, false, false, false, address(live));
        emit RouterSet(routerB);
        vm.prank(operator);
        live.upgradeToAndCall(address(next), abi.encodeCall(Kitchen.setRouter, (routerB)));

        assertEq(address(uint160(uint256(vm.load(address(live), ERC1967Utils.IMPLEMENTATION_SLOT)))), address(next));
        assertEq(live.router(), routerB, "the Router arrived with the implementation");
        assertEq(live.owner(), operator, "ownership survives");
        assertEq(live.executionFee(), 1 gwei, "the fee at offset 0 survives the appended field");
        assertEq(PotV1(payable(v1Pot)).router(), routerA, "the generation-2 Pot is untouched");
        assertEq(Pot(payable(live.deployPot(potOwner, bytes32(uint256(8))))).router(), routerB);

        // Only the owner's authority carries the call: a stranger can neither upgrade nor set.
        address stranger = makeAddr("stranger");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, stranger));
        live.upgradeToAndCall(address(next), abi.encodeCall(Kitchen.setRouter, (routerA)));
    }

    /// @notice Why the pipeline always passes `setRouter` with the upgrade: without it, the upgraded
    ///         generation-2 proxy has no Router at all. Loud rather than silent — no Pot can be minted
    ///         until the owner sets one.
    function test_anUpgradeWithoutSetRouterLeavesTheKitchenUnableToMint() public {
        Kitchen live = Kitchen(payable(new KitchenProxy(address(new KitchenV1(routerA)), operator, 1 gwei)));
        Kitchen next = KitchenFixture.implementation();
        vm.prank(operator);
        live.upgradeToAndCall(address(next), "");
        assertEq(live.router(), address(0));
        vm.expectRevert(Pot.RouterUnset.selector);
        live.deployPot(potOwner, salt);
        vm.prank(operator);
        live.setRouter(routerB);
        assertEq(Pot(payable(live.deployPot(potOwner, salt))).router(), routerB);
    }

    /// @notice The upgrade from the implementation every mainnet runs. A Pot it minted keeps its Router
    ///         in its own storage, answers its own owner's legacy `setRouter`, and keeps cooking. The
    ///         proxy's fee and Router keep their offsets. Pots minted after the upgrade are new Pot
    ///         code: a new hash, so new addresses for the same owner and salt. Shared Pots exist from
    ///         the upgrade on. Which engine accepts which Pot code is each engine's to decide.
    function test_theUpgradeFromTheLiveImplementationLeavesItsPotsAsTheyWere() public {
        vm.etch(LIVE_IMPLEMENTATION, vm.ffi(_cat("fixtures/kitchen-evm-1.1.0-implementation.runtime.hex")));
        assertEq(keccak256(LIVE_IMPLEMENTATION.code), LIVE_IMPLEMENTATION_RUNTIME_KECCAK, "the live implementation");
        Kitchen live = Kitchen(payable(new KitchenProxy(LIVE_IMPLEMENTATION, operator, 1 gwei)));
        vm.startPrank(operator);
        live.setRouter(routerA);
        live.setExecutionFee(0);
        vm.stopPrank();
        assertEq(live.potInitCodeHash(), LIVE_POT_INIT_CODE_HASH, "premise: the live Pot code");
        address engine = address(new StubEngine());
        Pot oldPot = Pot(payable(live.deployPot(potOwner, salt)));
        assertEq(oldPot.router(), routerA, "premise: an old Pot on its own Router");

        Kitchen next = KitchenFixture.implementation();
        vm.prank(operator);
        live.upgradeToAndCall(address(next), "");

        assertEq(live.router(), routerA, "the Kitchen's Router survives at its offset");
        assertEq(live.executionFee(), 0, "and the fee at its");
        // Raw: this tree's `Pot.setRouter` is `pure`, so a typed call would be a STATICCALL.
        vm.prank(potOwner);
        (bool switched,) = address(oldPot).call(abi.encodeWithSelector(Pot.setRouter.selector, routerB));
        assertTrue(switched, "the old Pot's setter");
        assertEq(oldPot.router(), routerB, "an old Pot still answers its owner");
        assertTrue(_cooks(oldPot, engine), "and keeps cooking");

        bytes32 newHash = live.potInitCodeHash();
        assertTrue(newHash != LIVE_POT_INIT_CODE_HASH, "the Pot code moved, and the hash with it");
        Pot newPot = Pot(payable(live.deployPot(potOwner, salt)));
        assertTrue(address(newPot) != address(oldPot), "the same owner and salt now derive another address");
        address potProxy = Create2.computeAddress(
            keccak256(abi.encode(potOwner, salt)),
            0x21c35dbe1b344a2488cf3321d6ce542f8e9f305544ff09e4993a62319a497c1f,
            address(live)
        );
        assertEq(
            address(newPot),
            address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", potProxy, hex"01"))))),
            "the same identity now uses the fixed CREATE3 proxy"
        );
        Pot shared = Pot(payable(live.deploySharedPot(salt)));
        assertEq(shared.router(), routerA);

        assertTrue(_cooks(newPot, engine), "a new Pot cooks");
        assertTrue(_cooksAs(shared, makeAddr("stranger"), engine), "a Shared Pot too, for anyone");
    }

    /// @notice The implementation's bytecode depends on its own address (UUPS's `__self`), the Pot
    ///         creation code and its Dispatcher, and on nothing a Router rollout changes: two
    ///         implementations on the same Dispatcher, behind proxies on different Routers, carry
    ///         the same code once each one's own address is blanked.
    function test_theImplementationBytecodeDoesNotDependOnTheRouter() public {
        Kitchen other = KitchenFixture.implementation(implementation.dispatcher());
        Kitchen otherProxy = Kitchen(payable(new KitchenProxy(address(other), operator, 1)));
        vm.prank(operator);
        otherProxy.setRouter(routerB);
        assertTrue(otherProxy.router() != kitchen.router(), "premise: different Routers");
        assertEq(
            keccak256(_blank(address(implementation).code, address(implementation))),
            keccak256(_blank(address(other).code, address(other))),
            "the implementation's bytes carry no Router"
        );
    }

    /// @dev `code` with every occurrence of `self` zeroed.
    function _blank(
        bytes memory code,
        address self
    ) private pure returns (bytes memory) {
        bytes20 needle = bytes20(self);
        for (uint256 i; i + 20 <= code.length; ++i) {
            bool hit = true;
            for (uint256 j; j < 20 && hit; ++j) {
                hit = code[i + j] == needle[j];
            }
            if (hit) {
                for (uint256 j; j < 20; ++j) {
                    code[i + j] = 0;
                }
            }
        }
        return code;
    }

    function _cooks(
        Pot pot,
        address engine
    ) private returns (bool ok) {
        return _cooksAs(pot, pot.owner(), engine);
    }

    function _cooksAs(
        Pot pot,
        address cook,
        address engine
    ) private returns (bool ok) {
        vm.prank(cook);
        (ok,) = address(pot).call(abi.encodeCall(Pot.cook, (engine, Program.none())));
    }

    function _cat(
        string memory relative
    ) private view returns (string[] memory cmd) {
        cmd = new string[](2);
        cmd[0] = "cat";
        cmd[1] = string.concat(vm.projectRoot(), "/test/kitchen/", relative);
    }
}
