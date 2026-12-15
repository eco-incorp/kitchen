// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Dispatcher } from "../../src/Dispatcher.sol";
import { Kitchen } from "../../src/Kitchen.sol";
import { KitchenProxy } from "../../src/KitchenProxy.sol";
import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Program, Step, StubEngine } from "../helpers/StubEngine.sol";
import "forge-std/Test.sol";

/// @dev Answers every call with a marker naming itself, so a test can tell which Router a Pot's
///      fallback reached, except the bare selector `0xffffffff`, which it declines exactly as a
///      Router declines an unknown selector: the probe a Dispatcher venue must pass.
contract MarkerRouter {
    error UnknownSelector(bytes4 selector);

    bytes32 public immutable MARKER;

    constructor(
        bytes32 marker
    ) {
        MARKER = marker;
    }

    fallback() external payable {
        if (msg.sig == 0xffffffff) {
            revert UnknownSelector(msg.sig);
        }
        bytes32 marker = MARKER;
        assembly {
            mstore(0, marker)
            return(0, 32)
        }
    }
}

/// @dev Has code but answers every call, the probe included: no Dispatcher could tell a handler's
///      selector from one of its own.
contract AnsweringRouter {
    fallback() external payable { }
}

/// @dev Returns, rather than reverts with, the exact decline for every selector. A decline counts
///      only as a revert, so every check must take this as an answer.
contract ReturningDeclineRouter {
    fallback() external payable {
        bytes memory decline = abi.encodeWithSelector(Router.UnknownSelector.selector, msg.sig);
        assembly {
            return(add(decline, 0x20), mload(decline))
        }
    }
}

/// @dev Reverts every call, the decline probe included, with the bytes it was built with: a Router
///      whose answer to `0xffffffff` is near the exact decline but not it.
contract RevertingRouter {
    bytes internal answer;

    constructor(
        bytes memory answer_
    ) {
        answer = answer_;
    }

    fallback() external payable {
        bytes memory reason = answer;
        assembly {
            revert(add(reason, 0x20), mload(reason))
        }
    }
}

/// @dev Delegatecalled by {Pot.cook}: upgrades the hosting Pot's Router through a self-call, the
///      path the Pot's `address(this)` allowance exists for.
contract UpgradingEngine {
    fallback() external payable {
        Pot(payable(address(this))).upgradeRouter();
    }
}

/// @notice {Pot.upgradeRouter}, {Pot.router} and {Pot.dispatcher} on a dynamic Private Pot: it runs
///         the Kitchen's Dispatcher for good, and its owner moves the venue behind it only to the
///         Kitchen's current Router. Pots whose Router is fixed, Shared ones included, are
///         `SharedPot.t.sol`'s.
contract PotRouterTest is Test {
    event RouterSet(address indexed router);

    /// @dev `keccak256(abi.encode(uint256(keccak256("sauce.storage.VenueRouter")) - 1)) & ~bytes32(uint256(0xff))`.
    bytes32 internal constant VENUE_ROUTER_LOCATION =
        0xc373053acda6881bd682c6da4aa683e9cf83dc1a32aaf03951cc35e29f5e0d00;

    address internal operator = makeAddr("operator");
    address internal potOwner = makeAddr("potOwner");

    MarkerRouter internal router;
    MarkerRouter internal other;
    Kitchen internal kitchen;
    Pot internal pot;

    function setUp() public {
        router = new MarkerRouter("router");
        other = new MarkerRouter("other");
        Kitchen implementation = KitchenFixture.implementation();
        kitchen = Kitchen(payable(new KitchenProxy(address(implementation), operator, 1)));
        vm.startPrank(operator);
        kitchen.setExecutionFee(0);
        kitchen.setRouter(address(router));
        vm.stopPrank();
        pot = Pot(payable(kitchen.deployPot(potOwner, bytes32(0))));
    }

    // =========================================================================
    //  Minting
    // =========================================================================

    function test_aNewPotRunsTheDispatcherOnTheKitchensRouter() public {
        bytes32 salt = bytes32(uint256(1));
        address predicted = kitchen.predictPot(potOwner, salt);

        vm.expectEmit(true, false, false, false, predicted);
        emit RouterSet(address(router));
        Pot fresh = Pot(payable(kitchen.deployPot(potOwner, salt)));

        assertEq(fresh.dispatcher(), kitchen.dispatcher(), "it runs the Kitchen's Dispatcher");
        assertEq(fresh.router(), kitchen.router(), "on the Kitchen's Router");
        assertEq(
            vm.load(address(fresh), VENUE_ROUTER_LOCATION),
            bytes32(uint256(uint160(address(router)))),
            "held in the namespaced slot"
        );
        assertEq(_reached(fresh), bytes32("router"), "and its fallback reaches that Router");
    }

    /// @notice A Router that answers the decline probe cannot be a dynamic Pot's venue: the mint
    ///         fails rather than leave the Dispatcher unable to tell its handlers apart.
    function test_aDynamicPotIsNotMintedOnARouterThatDoesNotDecline() public {
        address answering = address(new AnsweringRouter());
        vm.prank(operator);
        vm.expectRevert(Pot.RouterMissingDecline.selector);
        kitchen.setRouter(answering);
        // Forced past the Kitchen's own check, the mint still refuses it.
        vm.store(
            address(kitchen),
            bytes32(uint256(0x5384a20a2274531eff1a9d6e0fd4a21c7fd0f38287b942efdb9af2a20efe5a01)),
            bytes32(uint256(uint160(answering)))
        );
        vm.expectRevert(Kitchen.PotDeploymentFailed.selector);
        kitchen.deployPot(potOwner, bytes32(uint256(1)));
    }

    /// @notice The exact decline data in a successful return is not a decline: the Kitchen refuses
    ///         such a Router, a dynamic Pot is not minted on it, and behind it the Dispatcher
    ///         takes every selector as declared, so no handler can be registered for one.
    function test_theDeclineReturnedRatherThanRevertedIsNotADecline() public {
        address returning = address(new ReturningDeclineRouter());

        vm.prank(operator);
        vm.expectRevert(Pot.RouterMissingDecline.selector);
        kitchen.setRouter(returning);

        vm.store(
            address(kitchen),
            bytes32(uint256(0x5384a20a2274531eff1a9d6e0fd4a21c7fd0f38287b942efdb9af2a20efe5a01)),
            bytes32(uint256(uint160(returning)))
        );
        vm.expectRevert(Kitchen.PotDeploymentFailed.selector);
        kitchen.deployPot(potOwner, bytes32(uint256(1)));

        bytes4 selector = bytes4(keccak256("handle()"));
        vm.store(address(pot), VENUE_ROUTER_LOCATION, bytes32(uint256(uint160(returning))));
        address engine = address(new StubEngine());
        vm.prank(potOwner);
        vm.expectRevert(abi.encodeWithSelector(Dispatcher.RouterSelector.selector, selector));
        Dispatcher(payable(address(pot))).addHandler(selector, engine, hex"01", 0, false);
    }

    // =========================================================================
    //  Upgrading
    // =========================================================================

    /// @notice The Kitchen moving its Router moves no Pot. The owner adopts it, and only it.
    function test_theOwnerAdoptsTheKitchenRouter() public {
        _republish(address(other));
        assertEq(_reached(pot), bytes32("router"), "the Kitchen's move alone moves nothing");

        vm.expectEmit(true, true, false, false, address(pot));
        emit RouterSet(address(other));
        vm.prank(potOwner);
        pot.upgradeRouter();

        assertEq(pot.router(), address(other));
        assertEq(pot.dispatcher(), kitchen.dispatcher(), "the Dispatcher stays");
        assertEq(_reached(pot), bytes32("other"), "the fallback follows the venue");
    }

    /// @notice Everyone but the owner (and the Pot itself) is refused — including the Kitchen, its
    ///         owner and the Routers. There is no beacon and no admin path.
    function test_everyoneElseIsRefused() public {
        _republish(address(other));
        address[5] memory callers = [makeAddr("stranger"), operator, address(kitchen), address(router), address(other)];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(Dispatcher.NotOwner.selector);
            pot.upgradeRouter();
        }
        assertEq(pot.router(), address(router), "nothing moved");
    }

    function test_anUnchangedRouterWritesAndEmitsNothing() public {
        vm.record();
        vm.recordLogs();
        vm.prank(potOwner);
        pot.upgradeRouter();
        (, bytes32[] memory writes) = vm.accesses(address(pot));
        assertEq(writes.length, 0, "no write");
        assertEq(vm.getRecordedLogs().length, 0, "no event");
    }

    /// @notice A delegatecall to an address with no code succeeds and returns nothing, so the venue
    ///         is never moved to one, `address(0)` included, whatever the Kitchen answers.
    function test_aCodelessKitchenRouterIsRefused() public {
        address[2] memory codeless = [address(0), makeAddr("codeless")];
        for (uint256 i; i < codeless.length; ++i) {
            vm.mockCall(address(kitchen), abi.encodeCall(Kitchen.router, ()), abi.encode(codeless[i]));
            vm.prank(potOwner);
            vm.expectRevert(Dispatcher.RouterHasNoCode.selector);
            pot.upgradeRouter();
        }
        assertEq(pot.router(), address(router), "nothing moved");
    }

    function test_aKitchenRouterThatDoesNotDeclineIsRefused() public {
        _force(address(new AnsweringRouter()));
        vm.prank(potOwner);
        vm.expectRevert(Dispatcher.RouterMissingDecline.selector);
        pot.upgradeRouter();
        assertEq(pot.router(), address(router), "nothing moved");
    }

    /// @notice The Pot itself passes the gate, exactly as it passes {Pot.cook}'s: only code running
    ///         AS the Pot can call with that sender, and that is code the owner chose to run.
    function test_thePotItselfMayUpgradeItsRouter() public {
        _republish(address(other));
        address engine = address(new UpgradingEngine());
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (engine, hex"00")));
        assertTrue(ok, "the Pot upgraded itself");
        assertEq(pot.router(), address(other));
    }

    // =========================================================================
    //  The legacy setter and the Router rule
    // =========================================================================

    /// @notice The old selector reverts for everyone, the owner included, and never falls through
    ///         to the Router or a handler.
    function test_theLegacySetterAlwaysReverts() public {
        address[3] memory callers = [potOwner, address(pot), makeAddr("stranger")];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(Pot.RouterUpgradeOnly.selector);
            pot.setRouter(address(other));
        }
        assertEq(pot.router(), address(router), "nothing moved");
    }

    /// @notice Neither the legacy setter nor {Pot.upgradeRouter} selects a Router the Kitchen does
    ///         not name.
    function test_onlyTheKitchensRouterCanBeSelected() public {
        address unapproved = address(new MarkerRouter("unapproved"));
        vm.startPrank(potOwner);
        vm.expectRevert(Pot.RouterUpgradeOnly.selector);
        pot.setRouter(unapproved);
        pot.upgradeRouter();
        vm.stopPrank();
        assertEq(pot.router(), address(router), "only the Kitchen's Router");
        assertEq(_reached(pot), bytes32("router"));
    }

    /// @notice A cook that ends with neither its starting venue nor the Kitchen's Router reverts
    ///         `UnapprovedRouter`.
    function test_aCookEndingOnAnUnapprovedVenueReverts() public {
        address unapproved = address(new MarkerRouter("unapproved"));
        bytes memory program = Program.build(Program.sstore(VENUE_ROUTER_LOCATION, uint160(unapproved)));
        address stub = _stub();
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (stub, program)));
        assertFalse(ok, "the cook reverted");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, unapproved));
        assertEq(pot.router(), address(router), "nothing moved");
        assertEq(_reached(pot), bytes32("router"));
    }

    /// @notice A cook that ends on the Kitchen's current Router stands and emits
    ///         `RouterSet`.
    function test_aCookEndingOnTheKitchensRouterStands() public {
        _republish(address(other));
        bytes memory program = Program.build(Program.sstore(VENUE_ROUTER_LOCATION, uint160(address(other))));
        address stub = _stub();
        vm.expectEmit(true, true, false, false, address(pot));
        emit RouterSet(address(other));
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (stub, program)));
        assertTrue(ok, "cook");
        assertEq(pot.router(), address(other));
        assertEq(pot.dispatcher(), kitchen.dispatcher(), "the Dispatcher, being code, never moves");
    }

    /// @notice A cook that ends on the venue it started with stands, whatever it did before.
    function test_aCookEndingOnItsStartingVenueStands() public {
        address unapproved = address(new MarkerRouter("unapproved"));
        Step[] memory steps = new Step[](3);
        steps[0] = Program.sstore(VENUE_ROUTER_LOCATION, uint160(unapproved));
        steps[1] = Program.call(address(pot), abi.encodeWithSelector(bytes4(0x12345678)));
        steps[2] = Program.sstore(VENUE_ROUTER_LOCATION, uint160(address(router)));
        address stub = _stub();
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (stub, abi.encode(steps))));
        assertTrue(ok, "cook");
        assertEq(pot.router(), address(router));
        assertEq(_reached(pot), bytes32("router"), "the Pot runs its starting venue");
    }

    /// @notice A changed venue stands only on a Kitchen answer naming it with code; a reverting
    ///         Kitchen or a codeless answer reverts the cook.
    function test_aChangedVenueRevertsWhenTheKitchenCannotApprove() public {
        address s = _stub();
        address unapproved = address(new MarkerRouter("unapproved"));
        bytes memory program = Program.build(Program.sstore(VENUE_ROUTER_LOCATION, uint160(unapproved)));
        vm.mockCallRevert(address(kitchen), abi.encodeCall(Kitchen.router, ()), "down");
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (s, program)));
        assertFalse(ok, "a reverting Kitchen approves nothing");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, unapproved));
        vm.clearMockedCalls();

        address codeless = makeAddr("codeless");
        vm.mockCall(address(kitchen), abi.encodeCall(Kitchen.router, ()), abi.encode(codeless));
        program = Program.build(Program.sstore(VENUE_ROUTER_LOCATION, uint160(codeless)));
        vm.prank(potOwner);
        (ok, reason) = address(pot).call(abi.encodeCall(Pot.cook, (s, program)));
        assertFalse(ok, "nor one that names a Router without code");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, codeless));
        assertEq(pot.router(), address(router));
    }

    /// @notice Each nested cook is held to the same rule as the cook around it.
    function test_aNestedCookIsHeldToTheRule() public {
        address s = _stub();
        address unapproved = address(new MarkerRouter("unapproved"));
        bytes memory inner = Program.build(Program.sstore(VENUE_ROUTER_LOCATION, uint160(unapproved)));
        bytes memory outer = Program.build(Program.call(address(pot), abi.encodeCall(Pot.cook, (s, inner))));
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (s, outer)));
        assertFalse(ok, "the inner cook reverted, and the outer with it");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, unapproved));
        assertEq(pot.router(), address(router));
    }

    /// @notice A cook that upgrades and then ends on its starting venue stands, and
    ///         {Pot.router} names the venue the Pot runs.
    function test_anUpgradeUndoneInTheSameCookLeavesTheStartingRouter() public {
        address s = _stub();
        _republish(address(other));
        Step[] memory steps = new Step[](2);
        steps[0] = Program.call(address(pot), abi.encodeWithSignature("upgradeRouter()"));
        steps[1] = Program.sstore(VENUE_ROUTER_LOCATION, uint160(address(router)));
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (s, abi.encode(steps))));
        assertTrue(ok, "cook");
        assertEq(pot.router(), address(router), "router() is the state; events are history");
    }

    /// @notice A venue word with dirty upper bits is not an approved Router; the error names its
    ///         address bits only.
    function test_aDirtyVenueWordRevertsWithACleanAddress() public {
        address s = _stub();
        _republish(address(other));
        uint256 dirty = (uint256(1) << 160) | uint160(address(other));
        bytes memory program = Program.build(Program.sstore(VENUE_ROUTER_LOCATION, dirty));
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (s, program)));
        assertFalse(ok, "a dirty word is not the Kitchen's Router");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, address(other)));
    }

    /// @notice A cook ending on a new venue that does not decline an unknown selector exactly reverts
    ///         `RouterMissingDecline`, as at mint.
    function test_aCookEndingOnANonDecliningRouterReverts() public {
        address s = _stub();
        address answering = address(new AnsweringRouter());
        _force(answering);
        bytes memory program = Program.build(Program.sstore(VENUE_ROUTER_LOCATION, uint160(answering)));
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (s, program)));
        assertFalse(ok, "refused");
        assertEq(reason, abi.encodeWithSelector(Pot.RouterMissingDecline.selector));
        assertEq(pot.router(), address(router));
    }

    /// @notice A cook ending on a new venue that returns the exact decline, rather than reverting
    ///         with it, reverts `RouterMissingDecline`: a decline counts only as a revert.
    function test_aCookEndingOnARouterThatReturnsTheDeclineReverts() public {
        address s = _stub();
        address returning = address(new ReturningDeclineRouter());
        _force(returning);
        bytes memory program = Program.build(Program.sstore(VENUE_ROUTER_LOCATION, uint160(returning)));
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (s, program)));
        assertFalse(ok, "refused");
        assertEq(reason, abi.encodeWithSelector(Pot.RouterMissingDecline.selector));
        assertEq(pot.router(), address(router));
    }

    /// @notice A Kitchen that reverts approves nothing, even when its revert data is the venue's
    ///         address word.
    function test_aRevertingKitchenNamingTheVenueApprovesNothing() public {
        address s = _stub();
        address unapproved = address(new MarkerRouter("unapproved"));
        vm.mockCallRevert(address(kitchen), abi.encodeCall(Kitchen.router, ()), abi.encode(unapproved));
        bytes memory program = Program.build(Program.sstore(VENUE_ROUTER_LOCATION, uint160(unapproved)));
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (s, program)));
        assertFalse(ok, "a revert is no answer");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, unapproved));
        assertEq(pot.router(), address(router));
    }

    /// @notice A Kitchen that returns nothing approves nothing. The Pot wrote the `router()` call's
    ///         selector word into scratch memory, so the venue here is the one address an unread
    ///         answer would match.
    function test_aKitchenReturningNothingApprovesNothing() public {
        address s = _stub();
        address scratch = address(uint160(uint32(Kitchen.router.selector)));
        vm.etch(scratch, address(new MarkerRouter("scratch")).code);
        vm.mockCall(address(kitchen), abi.encodeCall(Kitchen.router, ()), "");
        bytes memory program = Program.build(Program.sstore(VENUE_ROUTER_LOCATION, uint160(scratch)));
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (s, program)));
        assertFalse(ok, "an empty answer is no answer");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, scratch));
        assertEq(pot.router(), address(router));
    }

    /// @notice A venue word with dirty upper bits is refused even when the Kitchen answers with the
    ///         same dirty word.
    function test_aDirtyVenueWordTheKitchenAlsoAnswersIsRefused() public {
        address s = _stub();
        uint256 dirty = (uint256(1) << 160) | uint160(address(other));
        vm.mockCall(address(kitchen), abi.encodeCall(Kitchen.router, ()), abi.encode(dirty));
        bytes memory program = Program.build(Program.sstore(VENUE_ROUTER_LOCATION, dirty));
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (s, program)));
        assertFalse(ok, "a dirty word is not an address");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, address(other)));
        assertEq(pot.router(), address(router));
    }

    /// @notice Only the exact 36-byte `UnknownSelector(0xffffffff)` decline makes a new venue: a wrong
    ///         argument, a trailing byte, dirty low bytes or another error each revert the cook.
    function test_onlyTheExactDeclineMakesANewVenue() public {
        bytes4 decline = MarkerRouter.UnknownSelector.selector;
        bytes[4] memory answers = [
            abi.encodeWithSelector(decline, bytes4(0x12345678)),
            abi.encodePacked(abi.encodeWithSelector(decline, bytes4(0xffffffff)), uint8(0)),
            abi.encodePacked(decline, bytes4(0xffffffff), bytes28(uint224(1))),
            abi.encodeWithSelector(bytes4(0xdeadbeef), bytes4(0xffffffff))
        ];
        address s = _stub();
        for (uint256 i; i < answers.length; ++i) {
            address near = address(new RevertingRouter(answers[i]));
            _force(near);
            bytes memory program = Program.build(Program.sstore(VENUE_ROUTER_LOCATION, uint160(near)));
            vm.prank(potOwner);
            (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (s, program)));
            assertFalse(ok, "refused");
            assertEq(reason, abi.encodeWithSelector(Pot.RouterMissingDecline.selector));
            assertEq(pot.router(), address(router));
        }
    }

    /// @notice A cook that ends on a new venue answers with its program's output, as any cook does.
    function test_aCookEndingOnANewVenueKeepsItsOutput() public {
        address s = _stub();
        vm.prank(potOwner);
        (bool ok, bytes memory unchanged) =
            address(pot).call(abi.encodeCall(Pot.cook, (s, Program.build(Program.word(42)))));
        assertTrue(ok, "reference cook");
        assertGt(unchanged.length, 0, "premise: the program answers something");

        _republish(address(other));
        Step[] memory steps = new Step[](2);
        steps[0] = Program.sstore(VENUE_ROUTER_LOCATION, uint160(address(other)));
        steps[1] = Program.word(42);
        vm.prank(potOwner);
        (bool moved, bytes memory output) = address(pot).call(abi.encodeCall(Pot.cook, (s, abi.encode(steps))));
        assertTrue(moved, "cook");
        assertEq(pot.router(), address(other));
        assertEq(output, unchanged, "the same output");
    }

    /// @notice A nested cook that ends on a new venue disarms its engine and puts back the outer
    ///         cook's, which the outer program then reads; after the outer cook none is armed.
    function test_anAcceptingNestedCookRestoresTheOuterEngine() public {
        address outerEngine = _stub();
        address innerEngine = _stub();
        _republish(address(other));
        bytes memory inner = Program.build(Program.sstore(VENUE_ROUTER_LOCATION, uint160(address(other))));
        Step[] memory steps = new Step[](2);
        steps[0] = Program.call(address(pot), abi.encodeCall(Pot.cook, (innerEngine, inner)));
        steps[1] = Program.call(address(pot), abi.encodeCall(Pot.inFlightEngine, ()));
        vm.prank(potOwner);
        (bool ok, bytes memory output) = address(pot).call(abi.encodeCall(Pot.cook, (outerEngine, abi.encode(steps))));
        assertTrue(ok, "cook");
        assertEq(abi.decode(output, (address)), outerEngine, "the outer engine is armed again");
        assertEq(pot.inFlightEngine(), address(0), "and nothing is armed after");
        assertEq(pot.router(), address(other));
    }

    /// @notice A nested cook that changes nothing does not approve the outer cook's write: the
    ///         outer cook is held to the venue it started with.
    function test_aNoOpNestedCookDoesNotApproveTheOuterWrite() public {
        address s = _stub();
        address unapproved = address(new MarkerRouter("unapproved"));
        Step[] memory steps = new Step[](2);
        steps[0] = Program.sstore(VENUE_ROUTER_LOCATION, uint160(unapproved));
        steps[1] = Program.call(address(pot), abi.encodeCall(Pot.cook, (s, Program.none())));
        vm.prank(potOwner);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeCall(Pot.cook, (s, abi.encode(steps))));
        assertFalse(ok, "the outer cook reverted");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, unapproved));
        assertEq(pot.router(), address(router));
    }

    /// @notice An unchanged venue costs the cook no Kitchen call.
    function test_anUnchangedVenueAsksTheKitchenNothing() public {
        address stub = _stub();
        vm.expectCall(address(kitchen), abi.encodeCall(Kitchen.router, ()), 0);
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (stub, Program.build(Program.word(1)))));
        assertTrue(ok, "cook");
    }

    function _stub() private returns (address) {
        return address(new StubEngine());
    }

    // =========================================================================
    //  Identity and layout
    // =========================================================================

    /// @notice Upgrading is not identity: the Pot's address, its gate salt and the Kitchen's
    ///         prediction are the same before and after.
    function test_upgradingMovesNothingThatIdentifiesThePot() public {
        bytes32 gateSaltBefore = pot.gateSalt();
        _republish(address(other));
        vm.prank(potOwner);
        pot.upgradeRouter();
        assertEq(address(pot), kitchen.predictPot(potOwner, bytes32(0)));
        assertEq(pot.gateSalt(), gateSaltBefore);
        assertEq(pot.owner(), potOwner);
    }

    function test_theVenueLivesInTheErc7201Namespace() public pure {
        bytes32 derived =
            keccak256(abi.encode(uint256(keccak256("sauce.storage.VenueRouter")) - 1)) & ~bytes32(uint256(0xff));
        assertEq(derived, VENUE_ROUTER_LOCATION);
    }

    /// @notice The Pot answers these natively, so a Router function sharing a selector would be
    ///         unreachable through the fallback. None does: every generation-4 entrypoint and every
    ///         venue callback is listed. `router` and `setRouter` keep the Kitchen's names.
    function test_theRouterSelectorsShadowNoRouterEntrypoint() public pure {
        bytes4[4] memory added = [
            Pot.router.selector,
            Pot.setRouter.selector,
            bytes4(keccak256("upgradeRouter()")),
            bytes4(keccak256("dispatcher()"))
        ];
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
        assertEq(Pot.RouterSet.selector, Dispatcher.RouterSet.selector, "one Router event");
    }

    /// @dev Put `newRouter` in the Kitchen's Router slot past `Kitchen.setRouter`'s own decline check,
    ///      to reach the Pot's.
    function _force(
        address newRouter
    ) private {
        vm.store(
            address(kitchen),
            bytes32(uint256(0x5384a20a2274531eff1a9d6e0fd4a21c7fd0f38287b942efdb9af2a20efe5a01)),
            bytes32(uint256(uint160(newRouter)))
        );
    }

    function _republish(
        address newRouter
    ) private {
        vm.prank(operator);
        kitchen.setRouter(newRouter);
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
