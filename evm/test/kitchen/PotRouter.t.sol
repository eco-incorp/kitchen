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
        Pot pot = Pot(payable(address(this)));
        pot.setRouter(IKitchenRouter(pot.kitchen()).router());
    }
}

interface IKitchenRouter {
    function router() external view returns (address);
}

/// @dev Answers every call with its own calldata, verbatim: a source of distinctive raw output.
contract Echo {
    fallback(
        bytes calldata data
    ) external returns (bytes memory) {
        return data;
    }
}

/// @notice {Pot.setRouter} and {Pot.router} on a Private Pot whose Router is movable: who may switch
///         its fallback, that it can only be switched to the Kitchen's current Router, and that none of
///         it touches the Pot's identity. Pots whose Router is fixed, Shared ones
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

        // Emitted from the Pot's own constructor, naming the Router it starts on.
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

    function test_theOwnerSetsTheKitchensRouter() public {
        _approve(address(other));
        vm.expectEmit(true, false, false, false, address(pot));
        emit RouterSet(address(other));
        vm.prank(potOwner);
        pot.setRouter(address(other));

        assertEq(pot.router(), address(other));
        assertEq(vm.load(address(pot), POT_STORAGE_LOCATION), bytes32(uint256(uint160(address(other)))));
        assertEq(_reached(pot), bytes32("other"), "the fallback follows the setting");
    }

    /// @notice Naming any Router but the Kitchen's current one reverts, the one the Pot started on
    ///         included once the Kitchen has moved on.
    function test_theOwnerCannotNameAnyOtherRouter() public {
        address elsewhere = address(new MarkerRouter("elsewhere"));
        vm.prank(potOwner);
        vm.expectRevert(abi.encodeWithSelector(Pot.UnapprovedRouter.selector, elsewhere));
        pot.setRouter(elsewhere);

        _approve(address(other));
        vm.prank(potOwner);
        vm.expectRevert(abi.encodeWithSelector(Pot.UnapprovedRouter.selector, address(router)));
        pot.setRouter(address(router));
        assertEq(pot.router(), address(router), "nothing moved");
        assertEq(_reached(pot), bytes32("router"));
    }

    /// @notice After the Kitchen's Router changes, the old one is refused and the new one accepted.
    function test_theKitchensRouterChangeMovesWhatIsAccepted() public {
        _approve(address(other));
        vm.prank(potOwner);
        pot.setRouter(address(other));
        address third = address(new MarkerRouter("third"));
        _approve(third);
        vm.prank(potOwner);
        vm.expectRevert(abi.encodeWithSelector(Pot.UnapprovedRouter.selector, address(other)));
        pot.setRouter(address(other));
        vm.prank(potOwner);
        pot.setRouter(third);
        assertEq(pot.router(), third);
    }

    /// @notice Everyone but the owner (and the Pot itself) is refused — including the Kitchen, its
    ///         owner and the Router the Pot runs. There is no beacon and no admin path.
    function test_everyoneElseIsRefused() public {
        _approve(address(other));
        address[5] memory callers = [makeAddr("stranger"), operator, address(kitchen), address(router), address(other)];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(Pot.NotOwner.selector);
            pot.setRouter(address(other));
        }
        assertEq(pot.router(), address(router), "nothing moved");
    }

    /// @notice A delegatecall to an address with no code succeeds and returns nothing, so a Pot
    ///         pointed at one would answer every swap self-call and pool callback with a silent
    ///         success. `address(0)` is one such address, and is refused like any other, even when
    ///         the Kitchen names it.
    function test_aCodelessRouterIsRefused() public {
        address[2] memory codeless = [address(0), makeAddr("codeless")];
        for (uint256 i; i < codeless.length; ++i) {
            assertEq(codeless[i].code.length, 0, "premise: no code");
            vm.mockCall(address(kitchen), abi.encodeCall(Kitchen.router, ()), abi.encode(codeless[i]));
            vm.prank(potOwner);
            vm.expectRevert(Pot.RouterHasNoCode.selector);
            pot.setRouter(codeless[i]);
        }
        assertEq(pot.router(), address(router), "nothing moved");
    }

    /// @notice The Pot itself passes the gate, exactly as it passes {Pot.cook}'s: only code running AS
    ///         the Pot can call with that sender, and that is code the owner chose to run.
    function test_thePotItselfMaySetItsRouter() public {
        _approve(address(other));
        address engine = address(new SwitchingEngine());
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (engine, hex"01")));
        assertTrue(ok, "the Pot set its own Router");
        assertEq(pot.router(), address(other));
    }

    /// @notice A cook that ends with neither its starting Router nor the Kitchen's reverts
    ///         `UnapprovedRouter`.
    function test_aCookEndingOnAnUnapprovedRouterReverts() public {
        address unapproved = address(new MarkerRouter("unapproved"));
        bytes memory program = Program.build(Program.sstore(POT_STORAGE_LOCATION, uint160(unapproved)));
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (stub, program)));
        assertFalse(ok, "the cook reverted");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, unapproved));
        assertEq(pot.router(), address(router), "nothing moved");
        assertEq(_reached(pot), bytes32("router"));
    }

    /// @notice A cook that ends on the Kitchen's current Router stands and emits `RouterSet`.
    function test_aCookEndingOnTheKitchensRouterStands() public {
        _approve(address(other));
        bytes memory program = Program.build(Program.sstore(POT_STORAGE_LOCATION, uint160(address(other))));
        vm.expectEmit(true, false, false, false, address(pot));
        emit RouterSet(address(other));
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (stub, program)));
        assertTrue(ok, "cook");
        assertEq(pot.router(), address(other));
    }

    /// @notice A cook that ends on the Router it started with stands, whatever it did before.
    function test_aCookEndingOnItsStartingRouterStands() public {
        address unapproved = address(new MarkerRouter("unapproved"));
        Step[] memory steps = new Step[](3);
        steps[0] = Program.sstore(POT_STORAGE_LOCATION, uint160(unapproved));
        steps[1] = Program.call(address(pot), abi.encodeWithSelector(bytes4(0x12345678)));
        steps[2] = Program.sstore(POT_STORAGE_LOCATION, uint160(address(router)));
        bytes memory program = abi.encode(steps);
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (stub, program)));
        assertTrue(ok, "cook");
        assertEq(pot.router(), address(router));
        assertEq(_reached(pot), bytes32("router"), "the Pot runs its starting Router");
    }

    /// @notice A changed Router stands only on a Kitchen answer naming it with code; a reverting
    ///         Kitchen or a codeless answer reverts the cook.
    function test_aChangedRouterRevertsWhenTheKitchenCannotApprove() public {
        address unapproved = address(new MarkerRouter("unapproved"));
        bytes memory program = Program.build(Program.sstore(POT_STORAGE_LOCATION, uint160(unapproved)));
        vm.mockCallRevert(address(kitchen), abi.encodeCall(Kitchen.router, ()), "down");
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (stub, program)));
        assertFalse(ok, "a reverting Kitchen approves nothing");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, unapproved));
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

    /// @notice Each nested cook is held to the same rule as the cook around it.
    function test_aNestedCookIsHeldToTheRule() public {
        address unapproved = address(new MarkerRouter("unapproved"));
        bytes memory inner = Program.build(Program.sstore(POT_STORAGE_LOCATION, uint160(unapproved)));
        bytes memory outer = Program.build(Program.call(address(pot), abi.encodeCall(Pot.cook, (stub, inner))));
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (stub, outer)));
        assertFalse(ok, "the inner cook reverted, and the outer with it");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, unapproved));
        assertEq(pot.router(), address(router));
    }

    /// @notice A cook that sets the Kitchen's Router and then ends on its starting Router stands, and
    ///         {Pot.router} names the Router the Pot runs.
    function test_aSetUndoneInTheSameCookLeavesTheStartingRouter() public {
        _approve(address(other));
        Step[] memory steps = new Step[](2);
        steps[0] = Program.call(address(pot), abi.encodeCall(Pot.setRouter, (address(other))));
        steps[1] = Program.sstore(POT_STORAGE_LOCATION, uint160(address(router)));
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (stub, abi.encode(steps))));
        assertTrue(ok, "cook");
        assertEq(pot.router(), address(router), "router() is the state; RouterSet is history");
    }

    /// @notice A Router word with dirty upper bits is not an approved Router; the error names its
    ///         address bits only.
    function test_aDirtyRouterWordRevertsWithACleanAddress() public {
        _approve(address(other));
        uint256 dirty = (uint256(1) << 160) | uint160(address(other));
        bytes memory program = Program.build(Program.sstore(POT_STORAGE_LOCATION, dirty));
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (stub, program)));
        assertFalse(ok, "a dirty word is not the Kitchen's Router");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, address(other)));
    }

    /// @notice A cook that leaves the Router unchanged makes no Kitchen call.
    function test_anUnchangedRouterAsksTheKitchenNothing() public {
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
        pot.setRouter(address(other));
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
        bytes4[2] memory added = [Pot.router.selector, Pot.setRouter.selector];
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

    /// @notice A cook that ends on a new approved Router answers with the engine's raw output, every
    ///         byte, as an unchanged cook does: here 100 bytes, more than a word and not a multiple.
    function test_aRouterChangingCookAnswersWithTheRawOutput() public {
        bytes memory payload = _payload();
        _approve(address(other));
        bytes memory program = Program.build(
            Program.sstore(POT_STORAGE_LOCATION, uint160(address(other))), Program.call(address(new Echo()), payload)
        );
        vm.prank(potOwner);
        (bool ok, bytes memory ret) = address(pot).call(abi.encodeCall(Pot.cook, (stub, program)));
        assertTrue(ok, "cook");
        assertEq(ret, payload, "the complete raw output");
        assertEq(pot.router(), address(other));
    }

    /// @notice A nested cook that changes the Router answers its caller with its raw output, and the
    ///         outer cook's engine is in flight again once it returns.
    function test_aNestedRouterChangingCookRestoresTheOuterEngine() public {
        bytes memory payload = _payload();
        _approve(address(other));
        address inner = address(new StubEngine());
        bytes memory innerProgram = Program.build(
            Program.sstore(POT_STORAGE_LOCATION, uint160(address(other))), Program.call(address(new Echo()), payload)
        );
        Step[] memory steps = new Step[](2);
        steps[0] = Program.call(address(pot), abi.encodeCall(Pot.cook, (inner, innerProgram)));
        steps[1] = Program.call(address(pot), abi.encodeCall(Pot.inFlightEngine, ()));
        vm.prank(potOwner);
        (bool ok, bytes memory ret) = address(pot).call(abi.encodeCall(Pot.cook, (stub, abi.encode(steps))));
        assertTrue(ok, "outer cook");
        assertEq(abi.decode(ret, (address)), stub, "the outer engine is in flight again");
        assertEq(pot.router(), address(other));

        // The inner cook's own answer, seen by the program that made it, again on a changed Router.
        innerProgram = Program.build(
            Program.sstore(POT_STORAGE_LOCATION, uint160(address(router))), Program.call(address(new Echo()), payload)
        );
        steps = new Step[](1);
        steps[0] = Program.call(address(pot), abi.encodeCall(Pot.cook, (inner, innerProgram)));
        _approve(address(router));
        vm.prank(potOwner);
        (ok, ret) = address(pot).call(abi.encodeCall(Pot.cook, (stub, abi.encode(steps))));
        assertTrue(ok, "outer cook");
        assertEq(ret, payload, "the inner cook's complete raw output");
    }

    function _payload() private pure returns (bytes memory) {
        bytes memory payload = new bytes(100);
        for (uint256 i; i < payload.length; ++i) {
            payload[i] = bytes1(uint8(0xa0 + i));
        }
        return payload;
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
