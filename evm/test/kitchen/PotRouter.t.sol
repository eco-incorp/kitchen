// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Kitchen } from "../../src/Kitchen.sol";
import { KitchenProxy } from "../../src/KitchenProxy.sol";
import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { Program, StubEngine } from "../helpers/StubEngine.sol";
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
        Pot(payable(address(this))).setRouter(abi.decode(msg.data, (address)));
    }
}

/// @notice {Pot.setRouter} and {Pot.router} on a Private Pot whose Router is movable: who may switch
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

    function setUp() public {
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

    function test_theOwnerSetsTheRouter() public {
        vm.expectEmit(true, false, false, false, address(pot));
        emit RouterSet(address(other));
        vm.prank(potOwner);
        pot.setRouter(address(other));

        assertEq(pot.router(), address(other));
        assertEq(vm.load(address(pot), POT_STORAGE_LOCATION), bytes32(uint256(uint160(address(other)))));
        assertEq(_reached(pot), bytes32("other"), "the fallback follows the setting");
        assertEq(kitchen.router(), address(router), "and the Kitchen's default does not");
    }

    /// @notice Everyone but the owner (and the Pot itself) is refused — including the Kitchen, its
    ///         owner and the Router the Pot runs. There is no beacon and no admin path.
    function test_everyoneElseIsRefused() public {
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
    ///         success. `address(0)` is one such address, and is refused like any other: it is not
    ///         a sentinel for the default.
    function test_aCodelessRouterIsRefused() public {
        address[2] memory codeless = [address(0), makeAddr("codeless")];
        for (uint256 i; i < codeless.length; ++i) {
            assertEq(codeless[i].code.length, 0, "premise: no code");
            vm.prank(potOwner);
            vm.expectRevert(Pot.RouterHasNoCode.selector);
            pot.setRouter(codeless[i]);
        }
        assertEq(pot.router(), address(router), "nothing moved");
    }

    /// @notice There is no "reset": the way back is to name the Router the Pot started on, which
    ///         its construction-time event records. The Kitchen's CURRENT Router is not involved —
    ///         it may have moved on since.
    function test_theWayBackIsToNameTheRouterItStartedOn() public {
        vm.recordLogs();
        Pot fresh = Pot(payable(kitchen.deployPot(potOwner, bytes32(uint256(1)))));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        address startedOn;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(fresh) && logs[i].topics[0] == RouterSet.selector) {
                startedOn = address(uint160(uint256(logs[i].topics[1])));
            }
        }
        assertEq(startedOn, address(router), "premise: the construction event names the starting Router");

        vm.startPrank(potOwner);
        fresh.setRouter(address(other));
        vm.expectEmit(true, false, false, false, address(fresh));
        emit RouterSet(startedOn);
        fresh.setRouter(startedOn);
        vm.stopPrank();

        assertEq(fresh.router(), address(router));
        assertEq(_reached(fresh), bytes32("router"));
    }

    /// @notice The Pot itself passes the gate, exactly as it passes {Pot.cook}'s: only code running AS
    ///         the Pot can call with that sender, and that is code the owner chose to run.
    function test_thePotItselfMaySetItsRouter() public {
        address engine = address(new SwitchingEngine());
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (engine, abi.encode(address(other)))));
        assertTrue(ok, "a cooked program switched its own Pot");
        assertEq(pot.router(), address(other));
    }

    /// @notice A cooked program runs in the Pot's storage, so it can write the Router slot directly
    ///         — bypassing the code check and the event. Pinned because it is the documented edge of
    ///         the trust model rather than a hole in it: every program a Private Pot cooks is its
    ///         owner's. A Pot that cooks anyone's programs has a fixed Router, which this write
    ///         cannot reach (`SharedPot.t.sol`).
    function test_aCookedProgramCanWriteTheRouterSlotDirectly() public {
        address engine = address(new StubEngine());
        bytes memory program = Program.build(
            Program.sstore(POT_STORAGE_LOCATION, uint160(address(other))), Program.sload(POT_STORAGE_LOCATION)
        );
        vm.prank(potOwner);
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (engine, program)));
        assertTrue(ok, "cook");
        assertEq(pot.router(), address(other), "the program moved the fallback");
    }

    // =========================================================================
    //  Identity and layout
    // =========================================================================

    /// @notice Switching is not identity: the Pot's address, its gate salt and the Kitchen's
    ///         prediction are the same before and after.
    function test_switchingMovesNothingThatIdentifiesThePot() public {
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

    /// @dev Which marker the Pot's fallback answers with.
    function _reached(
        Pot target
    ) private returns (bytes32 marker) {
        (bool ok, bytes memory ret) = address(target).call(abi.encodeWithSelector(bytes4(0x12345678)));
        assertTrue(ok, "fallback call");
        marker = abi.decode(ret, (bytes32));
    }
}
