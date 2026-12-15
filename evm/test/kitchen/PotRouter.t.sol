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

/// @dev Delegatecalled by {Pot.cook}: moves the hosting Pot's venue through a self-call, the path
///      the Pot's `address(this)` allowance exists for.
contract SettingEngine {
    fallback() external payable {
        Pot(payable(address(this))).setRouter(address(uint160(uint256(bytes32(msg.data)))));
    }
}

/// @notice {Pot.setRouter}, {Pot.router} and {Pot.dispatcher} on a dynamic Private Pot: it runs
///         the Kitchen's Dispatcher for good, and its owner moves the venue behind it. Pots whose Router is fixed,
/// Shared ones included, are `SharedPot.t.sol`'s.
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
    //  Moving the venue
    // =========================================================================

    /// @notice The owner moves the venue; the Dispatcher stays.
    function test_theOwnerMovesTheVenue() public {
        vm.expectEmit(true, true, false, false, address(pot));
        emit RouterSet(address(other));
        vm.prank(potOwner);
        pot.setRouter(address(other));

        assertEq(pot.router(), address(other));
        assertEq(pot.dispatcher(), kitchen.dispatcher(), "the Dispatcher stays");
        assertEq(_reached(pot), bytes32("other"), "the fallback follows the venue");
    }

    /// @notice The Kitchen moving its Router moves no Pot.
    function test_theKitchensMoveAloneMovesNoPot() public {
        _republish(address(other));
        assertEq(pot.router(), address(router));
        assertEq(_reached(pot), bytes32("router"));
    }

    /// @notice Everyone but the owner (and the Pot itself) is refused — including the Kitchen, its
    ///         owner and the Routers.
    function test_everyoneElseIsRefused() public {
        address[5] memory callers = [makeAddr("stranger"), operator, address(kitchen), address(router), address(other)];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(Pot.NotOwner.selector);
            pot.setRouter(address(other));
        }
        assertEq(pot.router(), address(router), "nothing moved");
    }

    /// @notice A delegatecall to an address with no code succeeds and returns nothing, so the venue
    ///         is never moved to one, `address(0)` included.
    function test_aCodelessRouterIsRefused() public {
        address[2] memory codeless = [address(0), makeAddr("codeless")];
        for (uint256 i; i < codeless.length; ++i) {
            vm.prank(potOwner);
            vm.expectRevert(Pot.RouterHasNoCode.selector);
            pot.setRouter(codeless[i]);
        }
        assertEq(pot.router(), address(router), "nothing moved");
    }

    /// @notice The Pot itself passes the gate, exactly as it passes {Pot.cook}'s: only code running
    ///         AS the Pot can call with that sender, and that is code the owner chose to run.
    function test_thePotItselfMayMoveItsVenue() public {
        address engine = address(new SettingEngine());
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (engine, abi.encode(address(other)))));
        assertTrue(ok, "the Pot moved its own venue");
        assertEq(pot.router(), address(other));
    }

    // =========================================================================
    //  Identity and layout
    // =========================================================================

    /// @notice Moving the venue is not identity: the Pot's address, its gate salt and the
    ///         Kitchen's prediction are the same before and after.
    function test_movingTheVenueMovesNothingThatIdentifiesThePot() public {
        bytes32 gateSaltBefore = pot.gateSalt();
        vm.prank(potOwner);
        pot.setRouter(address(other));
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
        bytes4[3] memory added = [Pot.router.selector, Pot.setRouter.selector, bytes4(keccak256("dispatcher()"))];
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
