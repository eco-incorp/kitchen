// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Kitchen } from "../../src/Kitchen.sol";
import { KitchenProxy } from "../../src/KitchenProxy.sol";
import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { Program, Step, StubEngine } from "../helpers/StubEngine.sol";
import "forge-std/Test.sol";

/// @dev Answers every call with a marker naming itself, so a test can tell which Router a Pot's
///      fallback reached.
contract MarkerRouter {
    bytes32 public immutable MARKER;

    constructor(
        bytes32 marker
    ) {
        MARKER = marker;
    }

    fallback() external payable {
        bytes32 marker = MARKER;
        assembly {
            mstore(0, marker)
            return(0, 32)
        }
    }
}

/// @dev Delegatecalled by {Pot.cook}: switches the hosting Pot's Router through a self-call, the path
///      the Pot's `address(this)` allowance exists for.
contract SwitchingEngine {
    fallback() external payable {
        Pot(payable(address(this))).upgradeRouter();
    }
}

/// @notice {Pot.upgradeRouter} and {Pot.router} on a Private Pot whose Router is movable: who may switch
///         its fallback, what it may be switched to, how a Pot gets back to the Router it started on,
///         and that none of it touches the Pot's identity. Pots whose Router is fixed, Shared ones
///         included, are `SharedPot.t.sol`'s.
contract PotRouterTest is Test {
    event RouterSet(address indexed router);

    /// @dev `keccak256(abi.encode(uint256(keccak256("sauce.storage.Pot")) - 1)) & ~bytes32(uint256(0xff))`.
    bytes32 internal constant POT_STORAGE_LOCATION = 0x5dcf1afeb37fe4804d4db2aa42e07f76a76c328b0f50beb6b52ea4daec1f5f00;

    address internal operator = makeAddr("operator");
    address internal potOwner = makeAddr("potOwner");

    MarkerRouter internal router;
    MarkerRouter internal other;
    Kitchen internal kitchen;
    Pot internal pot;
    address internal stub;

    function setUp() public {
        stub = address(new StubEngine());
        router = new MarkerRouter("router");
        other = new MarkerRouter("other");
        Kitchen implementation = new Kitchen();
        kitchen = Kitchen(payable(new KitchenProxy(address(implementation), operator, 1)));
        vm.startPrank(operator);
        kitchen.setExecutionFee(0);
        kitchen.setRouter(address(router));
        vm.stopPrank();
        pot = Pot(payable(kitchen.deployPot(potOwner, bytes32(0))));
    }

    // =========================================================================
    //  The default
    // =========================================================================

    function test_aNewPotDefaultsToTheKitchensRouter() public {
        bytes32 salt = bytes32(uint256(1));
        address predicted = kitchen.predictPot(potOwner, salt);

        // Emitted from the Pot's own constructor, so an indexer's latest event is always the answer.
        vm.expectEmit(true, false, false, false, predicted);
        emit RouterSet(address(router));
        Pot fresh = Pot(payable(kitchen.deployPot(potOwner, salt)));

        assertEq(fresh.router(), kitchen.router(), "a new Pot starts on the Kitchen's Router");
        assertEq(
            vm.load(address(fresh), POT_STORAGE_LOCATION),
            bytes32(uint256(uint160(address(router)))),
            "held in the namespaced slot"
        );
        assertEq(_reached(fresh), bytes32("router"), "and its fallback reaches that Router");
    }

    // =========================================================================
    //  Setting it
    // =========================================================================

    function test_theOwnerAdoptsTheKitchenRouter() public {
        _approve(address(other));
        vm.expectEmit(true, false, false, false, address(pot));
        emit RouterSet(address(other));
        vm.prank(potOwner);
        pot.upgradeRouter();

        assertEq(pot.router(), address(other));
        assertEq(vm.load(address(pot), POT_STORAGE_LOCATION), bytes32(uint256(uint160(address(other)))));
        assertEq(_reached(pot), bytes32("other"), "the fallback follows the setting");
        assertEq(kitchen.router(), address(other), "the Kitchen default is unchanged by adoption");
    }

    /// @notice Everyone but the owner (and the Pot itself) is refused — including the Kitchen, its
    ///         owner and the Router the Pot runs. There is no beacon and no admin path.
    function test_everyoneElseIsRefused() public {
        address[5] memory callers = [makeAddr("stranger"), operator, address(kitchen), address(router), address(other)];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(Pot.NotOwner.selector);
            pot.upgradeRouter();
        }
        assertEq(pot.router(), address(router), "nothing moved");
    }

    /// @notice A delegatecall to an address with no code succeeds and returns nothing, so a Pot
    ///         pointed at one would answer every swap self-call and pool callback with a silent
    ///         success. `address(0)` is one such address, and is refused like any other: it is not
    ///         a sentinel for the default.
    function test_aCodelessRouterIsRefused() public {
        address[2] memory codeless = [address(0), makeAddr("codeless")];
        for (uint256 i; i < codeless.length; ++i) {
            assertEq(codeless[i].code.length, 0, "premise: no code");
            vm.mockCall(address(kitchen), abi.encodeCall(Kitchen.router, ()), abi.encode(codeless[i]));
            vm.prank(potOwner);
            vm.expectRevert(Pot.RouterHasNoCode.selector);
            pot.upgradeRouter();
        }
        assertEq(pot.router(), address(router), "nothing moved");
    }

    function test_unchangedRouterEmitsNothingAndDoesNotWrite() public {
        vm.recordLogs();
        vm.record();
        vm.prank(potOwner);
        pot.upgradeRouter();
        (, bytes32[] memory writes) = vm.accesses(address(pot));
        assertEq(writes.length, 0);
        assertEq(vm.getRecordedLogs().length, 0);
    }

    function test_ownerCannotInstallAnUnapprovedRouterThroughTheLegacySelector() public {
        vm.prank(potOwner);
        vm.expectRevert(Pot.RouterUpgradeOnly.selector);
        pot.setRouter(address(other));
        assertEq(_reached(pot), bytes32("router"));
    }

    /// @notice The Pot itself passes the gate, exactly as it passes {Pot.cook}'s: only code running AS
    ///         the Pot can call with that sender, and that is code the owner chose to run.
    function test_thePotItselfMayUpgradeItsRouter() public {
        _approve(address(other));
        address engine = address(new SwitchingEngine());
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (engine, hex"01")));
        assertTrue(ok, "a cooked program switched its own Pot");
        assertEq(pot.router(), address(other));
    }

    /// @notice THE REGRESSION: a cooked program runs in the Pot's storage, so it can write the Router
    ///         slot directly, but a cook may not end with a Router the Kitchen has not approved. The
    ///         whole cook reverts, so the owner's own Router never outlives the cook that paid.
    function test_aCookCannotLeaveAnUnapprovedRouterInTheSlot() public {
        address own = address(new MarkerRouter("own"));
        bytes memory program = Program.build(Program.sstore(POT_STORAGE_LOCATION, uint160(own)));
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (stub, program)));
        assertFalse(ok, "the cook reverted");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, own));
        assertEq(pot.router(), address(router), "nothing moved");
        assertEq(_reached(pot), bytes32("router"));
    }

    /// @notice A raw write of the Kitchen's current Router is an upgrade by another spelling: it
    ///         stands, and the cook announces it as {Pot.upgradeRouter} would.
    function test_aCookMayLeaveTheKitchensRouterInTheSlot() public {
        _approve(address(other));
        bytes memory program = Program.build(Program.sstore(POT_STORAGE_LOCATION, uint160(address(other))));
        vm.expectEmit(true, false, false, false, address(pot));
        emit RouterSet(address(other));
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (stub, program)));
        assertTrue(ok, "cook");
        assertEq(pot.router(), address(other));
    }

    /// @notice Within the cook it paid for, a program may point the slot anywhere and reach that
    ///         Router through the fallback, as it may delegatecall anything; leaving the slot as it
    ///         found it, the cook stands and the Pot is where it was.
    function test_aCookThatRestoresTheSlotStands() public {
        address own = address(new MarkerRouter("own"));
        Step[] memory steps = new Step[](3);
        steps[0] = Program.sstore(POT_STORAGE_LOCATION, uint160(own));
        steps[1] = Program.call(address(pot), abi.encodeWithSelector(bytes4(0x12345678)));
        steps[2] = Program.sstore(POT_STORAGE_LOCATION, uint160(address(router)));
        bytes memory program = abi.encode(steps);
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (stub, program)));
        assertTrue(ok, "cook");
        assertEq(pot.router(), address(router));
        assertEq(_reached(pot), bytes32("router"), "nothing outlives the cook");
    }

    /// @notice The guard fails closed: a Kitchen that reverts, or names a Router without code,
    ///         approves nothing.
    function test_aChangedSlotFailsClosedWhenTheKitchenCannotApprove() public {
        address own = address(new MarkerRouter("own"));
        bytes memory program = Program.build(Program.sstore(POT_STORAGE_LOCATION, uint160(own)));
        vm.mockCallRevert(address(kitchen), abi.encodeCall(Kitchen.router, ()), "down");
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (stub, program)));
        assertFalse(ok, "a reverting Kitchen approves nothing");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, own));
        vm.clearMockedCalls();

        address codeless = makeAddr("codeless");
        vm.mockCall(address(kitchen), abi.encodeCall(Kitchen.router, ()), abi.encode(codeless));
        program = Program.build(Program.sstore(POT_STORAGE_LOCATION, uint160(codeless)));
        vm.prank(potOwner);
        (ok, reason) = address(pot).call(abi.encodeCall(Pot.cook, (stub, program)));
        assertFalse(ok, "nor one that names a Router without code");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, codeless));
        assertEq(pot.router(), address(router));
    }

    /// @notice A nested cook is guarded by itself, and the outer cook by what it leaves: an inner
    ///         cook may hand the outer one a moved slot only if the outer one puts it back.
    function test_aNestedCookCannotSmuggleARouterOut() public {
        address own = address(new MarkerRouter("own"));
        bytes memory inner = Program.build(Program.sstore(POT_STORAGE_LOCATION, uint160(own)));
        bytes memory outer = Program.build(Program.call(address(pot), abi.encodeCall(Pot.cook, (stub, inner))));
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (stub, outer)));
        assertFalse(ok, "the inner cook reverted, and the outer with it");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, own));
        assertEq(pot.router(), address(router));
    }

    /// @notice An upgrade inside a cook that the program then moves away again ends wherever the
    ///         slot is left: here back on the starting Router, which the guard accepts as unchanged.
    function test_anUpgradeUndoneInTheSameCookLeavesTheStartingRouter() public {
        _approve(address(other));
        Step[] memory steps = new Step[](2);
        steps[0] = Program.call(address(pot), abi.encodeCall(Pot.upgradeRouter, ()));
        steps[1] = Program.sstore(POT_STORAGE_LOCATION, uint160(address(router)));
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (stub, abi.encode(steps))));
        assertTrue(ok, "cook");
        assertEq(pot.router(), address(router), "router() is the state; RouterSet is history");
    }

    /// @notice A dirty slot word is refused, and the refusal names its address bits only.
    function test_aDirtySlotWordIsRefusedWithACleanAddress() public {
        _approve(address(other));
        uint256 dirty = (uint256(1) << 160) | uint160(address(other));
        bytes memory program = Program.build(Program.sstore(POT_STORAGE_LOCATION, dirty));
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (stub, program)));
        assertFalse(ok, "a dirty word is not the Kitchen's Router");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, address(other)));
    }

    /// @notice An unchanged slot costs the cook no Kitchen call.
    function test_anUnchangedSlotAsksTheKitchenNothing() public {
        vm.expectCall(address(kitchen), abi.encodeCall(Kitchen.router, ()), 0);
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (stub, Program.build(Program.word(1)))));
        assertTrue(ok, "cook");
    }

    // =========================================================================
    //  Identity and layout
    // =========================================================================

    /// @notice Switching is not identity: the Pot's address, its gate salt and the Kitchen's
    ///         prediction are the same before and after.
    function test_switchingMovesNothingThatIdentifiesThePot() public {
        _approve(address(other));
        bytes32 gateSaltBefore = pot.gateSalt();
        vm.prank(potOwner);
        pot.upgradeRouter();
        assertEq(address(pot), kitchen.predictPot(potOwner, bytes32(0)));
        assertEq(pot.gateSalt(), gateSaltBefore);
        assertEq(pot.owner(), potOwner);
    }

    function test_theRouterLivesInTheErc7201Namespace() public pure {
        bytes32 derived = keccak256(abi.encode(uint256(keccak256("sauce.storage.Pot")) - 1)) & ~bytes32(uint256(0xff));
        assertEq(derived, POT_STORAGE_LOCATION);
    }

    /// @notice The Pot answers `router()` and `setRouter(address)` natively, so a Router function
    ///         sharing either selector would be unreachable through the fallback. None does: every
    ///         generation-4 entrypoint and every venue callback is listed. The names match the
    ///         Kitchen's own (`Kitchen.router`, `Kitchen.setRouter`), selectors and all.
    function test_theRouterSelectorsShadowNoRouterEntrypoint() public pure {
        bytes4[3] memory added = [Pot.router.selector, Pot.setRouter.selector, Pot.upgradeRouter.selector];
        bytes4[15] memory routed = [
            Router.swapV3.selector,
            Router.swapV4.selector,
            Router.swapMaverickV2.selector,
            Router.swapInfinityCL.selector,
            Router.swapInfinityBin.selector,
            Router.flash.selector,
            Router.uniswapV3SwapCallback.selector,
            Router.pancakeV3SwapCallback.selector,
            Router.algebraSwapCallback.selector,
            Router.synthraV3SwapCallback.selector,
            Router.unitFlowV3SwapCallback.selector,
            Router.hyperswapV3SwapCallback.selector,
            Router.maverickV2SwapCallback.selector,
            Router.unlockCallback.selector,
            Router.lockAcquired.selector
        ];
        for (uint256 i; i < added.length; ++i) {
            for (uint256 j; j < routed.length; ++j) {
                assertTrue(added[i] != routed[j], "a Pot selector shadows a Router entrypoint");
            }
        }
        assertEq(Pot.router.selector, bytes4(0xf887ea40), "router() drifted");
        assertEq(Pot.setRouter.selector, bytes4(0xc0d78655), "setRouter(address) drifted");
        assertEq(Pot.router.selector, Kitchen.router.selector, "one name, one selector, on both contracts");
        assertEq(Pot.setRouter.selector, Kitchen.setRouter.selector);
        assertEq(Pot.RouterSet.selector, Kitchen.RouterSet.selector, "and one event signature");
        assertEq(Pot.RouterHasNoCode.selector, Kitchen.RouterHasNoCode.selector, "and one error");
    }

    function _approve(
        address target
    ) private {
        vm.prank(operator);
        kitchen.setRouter(target);
    }

    /// @dev Which marker the Pot's fallback answers with.
    function _reached(
        Pot target
    ) private returns (bytes32 marker) {
        (bool ok, bytes memory ret) = address(target).call(abi.encodeWithSelector(bytes4(0x12345678)));
        assertTrue(ok, "fallback call");
        marker = abi.decode(ret, (bytes32));
    }
}
