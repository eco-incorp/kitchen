// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Dispatcher } from "../../src/Dispatcher.sol";
import { Kitchen } from "../../src/Kitchen.sol";
import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Program, StubEngine } from "../helpers/StubEngine.sol";
import { MockV3Pool } from "../mocks/MockV3Pool.sol";
import { ERC20Mock } from "@openzeppelin/contracts/mocks/token/ERC20Mock.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "forge-std/Test.sol";

/// @dev Declines with a 36-byte revert that is NOT a decline, or with a decline for another
///      selector: both must be bubbled, never read as "not mine".
contract SpoofRouter {
    function longer() external pure {
        bytes memory e = abi.encodeWithSelector(Router.UnknownSelector.selector, msg.sig, uint256(1));
        assembly {
            revert(add(e, 0x20), mload(e))
        }
    }

    function other() external pure {
        revert Router.UnknownSelector(0xdeadbeef);
    }

    /// @dev The right selector in the argument's top bytes, and a one below it.
    function dirty() external pure {
        bytes memory e = abi.encodePacked(Router.UnknownSelector.selector, msg.sig, bytes28(uint224(1)));
        assembly {
            revert(add(e, 0x20), mload(e))
        }
    }

    fallback() external payable {
        revert Router.UnknownSelector(msg.sig);
    }
}

/// @dev A venue whose swap reverts exactly `UnknownSelector(swapV3.selector)`: the decline a Pot's
///      `swapV3` call would read if the Router passed it up.
contract ForgingVenue {
    fallback() external {
        revert Router.UnknownSelector(IRouter.swapV3.selector);
    }
}

/// @dev A Router that declares `relay`, and passes up an exact `UnknownSelector(relay)` from it, as
///      a Router does a venue's revert. Every other selector is declined.
contract ForgingRouter {
    function relay(
        uint256
    ) external pure {
        revert Router.UnknownSelector(ForgingRouter.relay.selector);
    }

    fallback() external payable {
        revert Router.UnknownSelector(msg.sig);
    }
}

/// @dev Calls the Pot under a STATICCALL.
contract StaticCaller {
    function peek(
        address pot,
        bytes calldata data
    ) external view returns (bool, bytes memory) {
        return pot.staticcall(data);
    }
}

/// @title PotDispatcher
/// @notice The {Dispatcher} a dynamic Private Pot is minted on: the venue Router answers first, a
///         decline is exactly `UnknownSelector(msg.sig)`, a registered selector is cooked through the
///         Pot's own `cook` with value `min(selfbalance(), feeCap)`, and registration is the owner's.
/// @dev Through a real {Kitchen}, {Pot} and {Router}, with {StubEngine} as the engine. The real
///      engine and compiled programs are `PotDispatcherEngine.t.sol`'s.
contract PotDispatcherTest is Test {
    uint256 internal constant FEE = 0.01 ether;
    bytes4 internal constant HANDLE = bytes4(keccak256("handle(uint256)"));
    bytes32 internal constant MARK = keccak256("PotDispatcherTest.mark");

    address internal potOwner = makeAddr("potOwner");
    address internal stranger = makeAddr("stranger");

    Kitchen internal kitchen;
    Router internal router;
    Dispatcher internal dispatcher;
    Pot internal pot;
    address internal engine;

    event HandlerAdded(bytes4 indexed selector, address indexed engine, address code, uint256 feeCap);
    event HandlerReplaced(bytes4 indexed selector, address indexed engine, address code, uint256 feeCap);
    event HandlerCleared(bytes4 indexed selector);

    /// @dev `keccak256(abi.encode(uint256(keccak256("sauce.storage.VenueRouter")) - 1)) & ~bytes32(uint256(0xff))`.
    bytes32 internal constant VENUE_ROUTER_LOCATION =
        0xc373053acda6881bd682c6da4aa683e9cf83dc1a32aaf03951cc35e29f5e0d00;

    function setUp() public {
        router = new Router();
        kitchen = KitchenFixture.deploy(address(router));
        dispatcher = Dispatcher(payable(kitchen.dispatcher()));
        kitchen.setExecutionFee(FEE);
        pot = Pot(payable(kitchen.deployPot(potOwner, bytes32(0))));
        engine = address(new StubEngine());
        vm.deal(address(pot), 1 ether);
        vm.deal(stranger, 1 ether);
        vm.deal(potOwner, 1 ether);
    }

    /// @dev CREATE `initCode`, bubbling its revert. External, so `expectRevert` sees the revert.
    function deploy(
        bytes memory initCode
    ) external returns (address created) {
        assembly ("memory-safe") {
            created := create(0, add(initCode, 0x20), mload(initCode))
            if iszero(created) {
                let ptr := mload(0x40)
                returndatacopy(ptr, 0, returndatasize())
                revert(ptr, returndatasize())
            }
        }
    }

    // =========================================================================================
    // Dispatch order
    // =========================================================================================

    /// @notice A registered selector runs its program through `cook`, for anyone, and the Kitchen
    ///         is paid exactly its fee out of `min(balance, feeCap)`; the rest stays in the Pot.
    function test_aRegisteredSelectorIsCookedForAnyCaller() public {
        _add(HANDLE, Program.build(Program.sstore(MARK, 7)), 1 ether);
        uint256 kitchenBefore = address(kitchen).balance;
        uint256 potBefore = address(pot).balance;

        vm.prank(stranger);
        (bool ok,) = address(pot).call{ value: 5 }(abi.encodeWithSelector(HANDLE, uint256(1)));

        assertTrue(ok, "anyone may call a registered selector: nobody is authenticated");
        assertEq(uint256(vm.load(address(pot), MARK)), 7, "the program ran as the Pot");
        assertEq(address(kitchen).balance - kitchenBefore, FEE, "the Kitchen got exactly its fee");
        assertEq(potBefore + 5 - address(pot).balance, FEE, "the cap's rest stayed in the Pot");
    }

    /// @notice A selector the Router declares cannot be registered, and the Router's own answer,
    ///         here `onlySelf`'s refusal, comes back as is.
    function test_theRouterAnswersFirst() public {
        vm.prank(potOwner);
        vm.expectRevert(abi.encodeWithSelector(Dispatcher.RouterSelector.selector, IRouter.swapV3.selector));
        Dispatcher(payable(address(pot)))
            .addHandler(IRouter.swapV3.selector, engine, Program.build(Program.sstore(MARK, 7)), 1 ether, false);

        vm.prank(stranger);
        (bool ok, bytes memory answer) =
            address(pot).call(abi.encodeCall(IRouter.swapV3, (address(1), address(2), true, 1, 0, stranger)));

        assertFalse(ok);
        assertEq(answer, abi.encodeWithSelector(Router.UnauthorizedCaller.selector), "the Router's refusal");
        assertEq(uint256(vm.load(address(pot), MARK)), 0, "the handler did not run");
    }

    /// @notice A venue that reverts exactly `UnknownSelector(msg.sig)` under a swap forges a decline,
    ///         and the Router bubbles it. A handler for `swapV3`, registered behind a Router that
    ///         does not declare it and carried over by `upgradeRouter`, still does not run: the
    ///         forged decline comes back as is, and no fee is paid.
    function test_aForgedDeclineFromAVenueRunsNoHandler() public {
        _behindTheSpoof();
        _add(IRouter.swapV3.selector, Program.build(Program.sstore(MARK, 7)), 1 ether);
        _onVenue(address(router));
        (, address code,) = Dispatcher(payable(address(pot))).handler(IRouter.swapV3.selector);
        assertTrue(code != address(0), "premise: a handler for a Router selector is stored");

        ForgingVenue venue = new ForgingVenue();
        bytes memory swap = abi.encodeCall(IRouter.swapV3, (address(venue), address(2), true, 1, 0, address(pot)));
        bytes memory forged = abi.encodeWithSelector(Router.UnknownSelector.selector, IRouter.swapV3.selector);
        uint256 kitchenBefore = address(kitchen).balance;

        vm.prank(address(pot));
        (bool ok, bytes memory answer) = address(pot).call(swap);

        assertFalse(ok);
        assertEq(answer, forged, "the selector recheck reverts with identical bytes");
        assertEq(uint256(vm.load(address(pot), MARK)), 0, "no handler ran");
        assertEq(address(kitchen).balance, kitchenBefore, "and no fee was paid");
    }

    /// @notice The decline's argument is compared as a whole word: one naming this selector but
    ///         with nonzero bytes below it is the Router's answer, and is bubbled.
    function test_aDeclineWithDirtyLowBytesIsBubbled() public {
        _add(SpoofRouter.dirty.selector, Program.build(Program.sstore(MARK, 1)), 1 ether);
        _behindTheSpoof();

        (bool ok, bytes memory answer) = address(pot).call(abi.encodeWithSelector(SpoofRouter.dirty.selector));
        assertFalse(ok);
        assertEq(
            answer, abi.encodePacked(Router.UnknownSelector.selector, SpoofRouter.dirty.selector, bytes28(uint224(1)))
        );
        assertEq(uint256(vm.load(address(pot), MARK)), 0);
    }

    /// @notice A handler registered behind one venue survives an upgrade to a venue that declares
    ///         its selector. When that Router passes up an exact decline for it, the handler does not
    ///         run.
    function test_aHandlerGoneStaleAcrossAnUpgradeDoesNotRun() public {
        _add(ForgingRouter.relay.selector, Program.build(Program.sstore(MARK, 7)), 1 ether);
        _onVenue(address(new ForgingRouter()));
        uint256 kitchenBefore = address(kitchen).balance;

        (bool ok, bytes memory answer) = address(pot).call(abi.encodeCall(ForgingRouter.relay, (1)));

        assertFalse(ok);
        assertEq(answer, abi.encodeWithSelector(Router.UnknownSelector.selector, ForgingRouter.relay.selector));
        assertEq(uint256(vm.load(address(pot), MARK)), 0, "the stale handler did not run");
        assertEq(address(kitchen).balance, kitchenBefore, "and no fee was paid");

        vm.prank(potOwner);
        vm.expectRevert(abi.encodeWithSelector(Dispatcher.RouterSelector.selector, ForgingRouter.relay.selector));
        Dispatcher(payable(address(pot)))
            .addHandler(ForgingRouter.relay.selector, engine, Program.build(Program.sstore(MARK, 8)), 1 ether, true);
    }

    function test_missingRouterDeclineIsRefused() public {
        // Forced past `Kitchen.setRouter`'s own decline check, to reach the upgrade's.
        vm.store(
            address(kitchen),
            bytes32(uint256(0x5384a20a2274531eff1a9d6e0fd4a21c7fd0f38287b942efdb9af2a20efe5a01)),
            bytes32(uint256(uint160(address(new StaticCaller()))))
        );
        vm.prank(potOwner);
        vm.expectRevert(Dispatcher.RouterMissingDecline.selector);
        pot.upgradeRouter();
    }

    function test_dispatcherSelectorsCannotBeRegistered() public {
        bytes4[3] memory selectors =
            [Dispatcher.addHandler.selector, Dispatcher.handler.selector, bytes4(keccak256("upgradeRouter()"))];
        bytes memory program = Program.build(Program.word(1));
        for (uint256 i; i < selectors.length; ++i) {
            vm.prank(potOwner);
            vm.expectRevert(abi.encodeWithSelector(Dispatcher.DispatcherSelector.selector, selectors[i]));
            Dispatcher(payable(address(pot))).addHandler(selectors[i], engine, program, 0, true);
        }
    }

    /// @notice A Pot with no venue Router, such as an earlier-generation Pot that names this
    ///         Dispatcher as its Router, fails closed on every path: nothing forwards to the zero
    ///         address, nothing registers, and nothing adopts a venue on first call.
    function test_anUnsetVenueFailsClosed() public {
        vm.store(address(pot), VENUE_ROUTER_LOCATION, bytes32(0));
        assertEq(pot.router(), address(0), "premise: unset");

        (bool ok, bytes memory answer) = address(pot).call(abi.encodeWithSelector(HANDLE, uint256(1)));
        assertFalse(ok);
        assertEq(answer, abi.encodeWithSelector(Dispatcher.VenueRouterUnset.selector), "the fallback");

        vm.startPrank(potOwner);
        vm.expectRevert(Dispatcher.VenueRouterUnset.selector);
        Dispatcher(payable(address(pot))).addHandler(HANDLE, engine, Program.build(Program.word(1)), 0, false);
        vm.expectRevert(Dispatcher.VenueRouterUnset.selector);
        pot.upgradeRouter();
        vm.stopPrank();
        assertEq(pot.router(), address(0), "still unset");
    }

    /// @notice No handler: `UnknownSelector(msg.sig)`, for short calldata too.
    function test_anUnregisteredSelectorIsUnknown() public {
        (bool ok, bytes memory answer) = address(pot).call(abi.encodeWithSelector(HANDLE));
        assertFalse(ok);
        assertEq(answer, abi.encodeWithSelector(Dispatcher.UnknownSelector.selector, HANDLE));

        (ok, answer) = address(pot).call(hex"abcd");
        assertFalse(ok);
        assertEq(answer, abi.encodeWithSelector(Dispatcher.UnknownSelector.selector, bytes4(0xabcd0000)));
    }

    /// @notice Only the exact 36 bytes `UnknownSelector(msg.sig)` are a decline. One word longer, or
    ///         naming another selector, is the Router's answer and is bubbled, handler or not.
    function test_onlyAnExactDeclineReachesAHandler() public {
        // Registered behind the real Router, which declares none of them, then moved behind the
        // spoof: handlers stay in the Pot's storage across a Router switch.
        _add(SpoofRouter.longer.selector, Program.build(Program.sstore(MARK, 1)), 1 ether);
        _add(SpoofRouter.other.selector, Program.build(Program.sstore(MARK, 2)), 1 ether);
        _add(HANDLE, Program.build(Program.sstore(MARK, 3)), 1 ether);
        _behindTheSpoof();

        (bool ok, bytes memory answer) = address(pot).call(abi.encodeWithSelector(SpoofRouter.longer.selector));
        assertFalse(ok);
        assertEq(answer.length, 68, "a longer revert is bubbled");
        (ok, answer) = address(pot).call(abi.encodeWithSelector(SpoofRouter.other.selector));
        assertFalse(ok);
        assertEq(answer, abi.encodeWithSelector(Router.UnknownSelector.selector, bytes4(0xdeadbeef)));
        assertEq(uint256(vm.load(address(pot), MARK)), 0, "neither handler ran");

        (ok,) = address(pot).call(abi.encodeWithSelector(HANDLE));
        assertTrue(ok, "an exact decline does reach the handler");
        assertEq(uint256(vm.load(address(pot), MARK)), 3);
    }

    /// @notice A handler's own revert comes back as is.
    function test_aHandlersRevertIsBubbled() public {
        _add(HANDLE, Program.build(Program.call(address(pot), abi.encodeWithSelector(bytes4(0x12345678)))), 1 ether);
        (bool ok, bytes memory answer) = address(pot).call(abi.encodeWithSelector(HANDLE));
        assertFalse(ok);
        assertEq(answer, abi.encodeWithSelector(Dispatcher.UnknownSelector.selector, bytes4(0x12345678)));
    }

    // =========================================================================================
    // Fee
    // =========================================================================================

    /// @notice A cap below the fee refuses every run: `FeeNotPaid(fee, cap)`. A Pot holding less
    ///         than its cap offers its balance: `FeeNotPaid(fee, balance)`.
    function test_theFeeIsCappedByTheCapAndTheBalance() public {
        _add(HANDLE, Program.build(Program.sstore(MARK, 7)), FEE - 1);
        (bool ok, bytes memory answer) = address(pot).call(abi.encodeWithSelector(HANDLE));
        assertFalse(ok);
        assertEq(answer, abi.encodeWithSelector(Pot.FeeNotPaid.selector, FEE, FEE - 1));

        _upsert(HANDLE, Program.build(Program.sstore(MARK, 7)), 1 ether);
        vm.deal(address(pot), FEE / 2);
        (ok, answer) = address(pot).call(abi.encodeWithSelector(HANDLE));
        assertFalse(ok);
        assertEq(answer, abi.encodeWithSelector(Pot.FeeNotPaid.selector, FEE, FEE / 2));
        assertEq(uint256(vm.load(address(pot), MARK)), 0);
    }

    /// @notice With no Kitchen fee, a zero cap runs.
    function test_aZeroCapRunsWhenThereIsNoFee() public {
        kitchen.setExecutionFee(0);
        _add(HANDLE, Program.build(Program.sstore(MARK, 7)), 0);
        (bool ok,) = address(pot).call(abi.encodeWithSelector(HANDLE));
        assertTrue(ok);
        assertEq(uint256(vm.load(address(pot), MARK)), 7);
    }

    /// @notice A STATICCALL cannot pay the fee, so a handler reached under one reverts and writes
    ///         nothing.
    function test_aStaticCallCannotRunAHandler() public {
        _add(HANDLE, Program.build(Program.sstore(MARK, 7)), 1 ether);
        (bool ok,) = new StaticCaller().peek(address(pot), abi.encodeWithSelector(HANDLE));
        assertFalse(ok);
        assertEq(uint256(vm.load(address(pot), MARK)), 0);
    }

    // =========================================================================================
    // Arguments
    // =========================================================================================

    /// @notice The program is handed `program ++ abi.encode(caller, value, data) ++
    ///         uint256(programLength)`, byte for byte.
    function test_theProgramIsHandedTheCallAfterItself() public {
        bytes memory program = Program.build(Program.word(1));
        _add(HANDLE, program, 1 ether);
        bytes memory data = abi.encodeWithSelector(HANDLE, uint256(777), "odd");

        vm.expectCall(
            address(pot),
            abi.encodeCall(
                Pot.cook,
                (engine, bytes.concat(program, abi.encode(stranger, uint256(3), data), bytes32(program.length)))
            )
        );
        vm.prank(stranger);
        (bool ok,) = address(pot).call{ value: 3 }(data);
        assertTrue(ok);
    }

    // =========================================================================================
    // Registration
    // =========================================================================================

    function test_registrationIsTheOwnersOrThePots() public {
        bytes memory program = Program.build(Program.sstore(MARK, 7));
        vm.prank(stranger);
        vm.expectRevert(Dispatcher.NotOwner.selector);
        Dispatcher(payable(address(pot))).addHandler(HANDLE, engine, program, 1 ether, false);

        // The Pot itself: a program its owner cooks.
        bytes memory register =
            abi.encodeCall(Dispatcher.addHandler, (HANDLE, engine, program, uint256(1 ether), false));
        vm.prank(potOwner);
        (bool cooked,) = address(pot).call{ value: FEE }(
            abi.encodeCall(Pot.cook, (engine, Program.build(Program.call(address(pot), register))))
        );
        assertTrue(cooked, "the Pot registered through a program its owner cooked");
        (address boundEngine, address code, uint256 cap) = Dispatcher(payable(address(pot))).handler(HANDLE);
        assertEq(boundEngine, engine);
        assertEq(cap, 1 ether);
        assertEq(code.code, bytes.concat(hex"00", bytes20(engine), program), "STOP ++ engine ++ program");
    }

    function test_upsertFalseRefusesAnExistingHandler() public {
        _add(HANDLE, Program.build(Program.sstore(MARK, 7)), 1 ether);
        vm.prank(potOwner);
        vm.expectRevert(abi.encodeWithSelector(Dispatcher.HandlerExists.selector, HANDLE));
        Dispatcher(payable(address(pot)))
            .addHandler(HANDLE, engine, Program.build(Program.sstore(MARK, 8)), 1 ether, false);
    }

    function test_upsertTrueInsertsReplacesAndClears() public {
        bytes memory first = Program.build(Program.sstore(MARK, 7));
        bytes memory second = Program.build(Program.sstore(MARK, 8));

        vm.expectEmit(true, true, false, false, address(pot));
        emit HandlerAdded(HANDLE, engine, address(0), 0);
        _upsert(HANDLE, first, 1 ether);

        vm.expectEmit(true, true, false, false, address(pot));
        emit HandlerReplaced(HANDLE, engine, address(0), 0);
        _upsert(HANDLE, second, 2 ether);
        (,, uint256 cap) = Dispatcher(payable(address(pot))).handler(HANDLE);
        assertEq(cap, 2 ether);
        (bool ok,) = address(pot).call(abi.encodeWithSelector(HANDLE));
        assertTrue(ok);
        assertEq(uint256(vm.load(address(pot), MARK)), 8, "the replacement runs");

        vm.expectEmit(true, false, false, true, address(pot));
        emit HandlerCleared(HANDLE);
        vm.prank(potOwner);
        assertEq(Dispatcher(payable(address(pot))).addHandler(HANDLE, address(0), "", 0, true), address(0));
        (address boundEngine, address code, uint256 clearedCap) = Dispatcher(payable(address(pot))).handler(HANDLE);
        assertEq(boundEngine, address(0));
        assertEq(code, address(0));
        assertEq(clearedCap, 0);
        (, bytes memory answer) = address(pot).call(abi.encodeWithSelector(HANDLE));
        assertEq(answer, abi.encodeWithSelector(Dispatcher.UnknownSelector.selector, HANDLE), "cleared");
    }

    function test_clearingAbsentHandlerEmitsNothing() public {
        vm.recordLogs();
        vm.prank(potOwner);
        Dispatcher(payable(address(pot))).addHandler(HANDLE, address(0), "", 0, true);
        assertEq(vm.getRecordedLogs().length, 0);
    }

    function test_clearingNeedsUpsert() public {
        vm.prank(potOwner);
        vm.expectRevert(Dispatcher.EmptyProgram.selector);
        Dispatcher(payable(address(pot))).addHandler(HANDLE, engine, "", 0, false);
    }

    function test_registrationRefusesACodelessEngineAndAnOversizedProgram() public {
        vm.startPrank(potOwner);
        vm.expectRevert(Dispatcher.EngineHasNoCode.selector);
        Dispatcher(payable(address(pot))).addHandler(HANDLE, makeAddr("nothing"), hex"01", 0, false);

        bytes memory huge = new bytes(24_576 - 20);
        vm.expectRevert(abi.encodeWithSelector(Dispatcher.ProgramTooLarge.selector, huge.length, 24_576 - 21));
        Dispatcher(payable(address(pot))).addHandler(HANDLE, engine, huge, 0, false);
        vm.stopPrank();
    }

    /// @notice The Kitchen never takes its own Dispatcher as its Router: the Dispatcher does not give
    ///         the exact decline every Router must.
    function test_kitchenRefusesItsDispatcherAsItsRouter() public {
        vm.expectRevert(Pot.RouterMissingDecline.selector);
        kitchen.setRouter(address(dispatcher));
        assertEq(kitchen.router(), address(router), "the Router is unchanged");
    }

    /// @notice An implementation cannot be built on a Dispatcher with no code.
    function test_implementationRefusesACodelessDispatcher() public {
        bytes memory initCode = abi.encodePacked(vm.getCode("Kitchen.sol:Kitchen"), abi.encode(makeAddr("nothing")));
        vm.expectRevert(Kitchen.DispatcherHasNoCode.selector);
        this.deploy(initCode);
    }

    /// @notice A dynamic Pot refuses a Dispatcher with no code at construction, on its own and not
    ///         only through the Kitchen's constructor check. A fixed-Router Pot takes no Dispatcher
    ///         and still mints.
    function test_dynamicPotRefusesACodelessDispatcher() public {
        vm.etch(address(dispatcher), "");
        vm.expectRevert(Kitchen.PotDeploymentFailed.selector);
        kitchen.deployPot(potOwner, bytes32(uint256(1)));

        address fixedPot = kitchen.deployPot(potOwner, bytes32(uint256(1)), true);
        assertGt(fixedPot.code.length, 0);
    }

    /// @notice A Shared or a fixed-Router Pot whose Router were a Dispatcher still could not register:
    ///         their programs are other people's.
    function test_sharedAndFixedPotsCannotRegister() public {
        // The Kitchen refuses a Dispatcher as its Router (no exact decline); force one to reach the guard.
        Kitchen onDispatcher = KitchenFixture.deploy(address(router));
        vm.store(
            address(onDispatcher),
            bytes32(uint256(0x5384a20a2274531eff1a9d6e0fd4a21c7fd0f38287b942efdb9af2a20efe5a01)),
            bytes32(uint256(uint160(address(dispatcher))))
        );
        assertEq(onDispatcher.router(), address(dispatcher), "premise: the Router slot");
        Pot shared = Pot(payable(onDispatcher.deploySharedPot(bytes32(0))));
        Pot fixed_ = Pot(payable(onDispatcher.deployPot(potOwner, bytes32(0), true)));
        bytes memory program = Program.build(Program.sstore(MARK, 7));

        vm.expectRevert(Dispatcher.SharedPot.selector);
        Dispatcher(payable(address(shared))).addHandler(HANDLE, engine, program, 0, false);
        vm.prank(potOwner);
        vm.expectRevert(Dispatcher.RouterFixed.selector);
        Dispatcher(payable(address(fixed_))).addHandler(HANDLE, engine, program, 0, false);
    }

    // =========================================================================================
    // Selectors and the swap path
    // =========================================================================================

    /// @notice The Dispatcher's registration selectors are declared by neither the Router nor the
    ///         Pot, so neither can shadow them, and they shadow nothing. The upgrade selectors are
    ///         the Pot's own on purpose: it answers them on a fixed Pot and hands them over here.
    function test_theDispatchersSelectorsAreItsOwn() public {
        bytes4[2] memory own = [Dispatcher.addHandler.selector, Dispatcher.handler.selector];
        Pot pinned = Pot(payable(kitchen.deployPot(potOwner, bytes32(uint256(1)), true)));
        for (uint256 i; i < own.length; ++i) {
            (, bytes memory fromRouter) = address(router).call(abi.encodeWithSelector(own[i]));
            assertEq(fromRouter, abi.encodeWithSelector(Router.UnknownSelector.selector, own[i]), "not the Router's");
            (, bytes memory fromPot) = address(pinned).call(abi.encodeWithSelector(own[i]));
            assertEq(fromPot, abi.encodeWithSelector(Router.UnknownSelector.selector, own[i]), "not the Pot's");
        }
        assertEq(pot.dispatcher(), address(dispatcher));
        assertEq(pot.router(), address(router));
    }

    /// @notice A cooked swap and its pool callback go through the venue Router behind the
    ///         Dispatcher, and what that costs over a Pot fixed to the Router alone stays within a few
    ///         thousand gas.
    function test_aSwapThroughTheDispatcherAndWhatItCosts() public {
        (MockV3Pool pool, address tokenA, address tokenB) = _pool();
        Pot pinned = Pot(payable(kitchen.deployPot(potOwner, bytes32(uint256(1)), true)));
        ERC20Mock(tokenA).mint(address(pot), 2e18);
        ERC20Mock(tokenA).mint(address(pinned), 2e18);

        // Each measured from the same state, so neither pays the other's cold pool and token slots.
        uint256 snapshot = vm.snapshotState();
        uint256 direct = _cookedGas(pinned, _swapProgram(pinned, pool, tokenA));
        vm.revertToState(snapshot);
        uint256 through = _cookedGas(pot, _swapProgram(pot, pool, tokenA));
        assertEq(IERC20(tokenB).balanceOf(address(pot)), 1e18, "the swap paid out");
        assertEq(IERC20(tokenA).balanceOf(address(pool)), 1_000_001e18, "the callback paid the pool");
        // Two calls cross the Dispatcher: the program's `swapV3` and the pool's callback. The first
        // touches the Dispatcher's account and the venue slot cold; the second finds both warm.
        console2.log("cook + swapV3, fixed Router:", direct);
        console2.log("cook + swapV3, Dispatcher  :", through);
        assertLt(through - direct, 9000, "two extra delegatecall hops and a venue read per frame");
    }

    // =========================================================================================
    // The Router rule on handler runs
    // =========================================================================================

    /// @notice A handler run is a cook: one that ends with neither its starting venue nor the
    ///         Kitchen's Router reverts `UnapprovedRouter`, and the venue stays.
    function test_aHandlerEndingOnAnUnapprovedVenueReverts() public {
        address unapproved = address(new Router());
        _add(HANDLE, Program.build(Program.sstore(VENUE_ROUTER_LOCATION, uint160(unapproved))), 1 ether);
        vm.prank(stranger);
        (bool ok, bytes memory reason) = address(pot).call(abi.encodeWithSelector(HANDLE, uint256(1)));
        assertFalse(ok, "the handler run reverted");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, unapproved));
        assertEq(pot.router(), address(router), "the venue stayed");
    }

    /// @notice A handler run that ends on the Kitchen's current Router stands.
    function test_aHandlerEndingOnTheKitchensRouterStands() public {
        address next = address(new Router());
        kitchen.setRouter(next);
        _add(HANDLE, Program.build(Program.sstore(VENUE_ROUTER_LOCATION, uint160(next))), 1 ether);
        vm.prank(stranger);
        (bool ok,) = address(pot).call(abi.encodeWithSelector(HANDLE, uint256(1)));
        assertTrue(ok, "the handler run stood");
        assertEq(pot.router(), next);
    }

    // =========================================================================================
    // Helpers
    // =========================================================================================

    function _add(
        bytes4 selector,
        bytes memory program,
        uint256 feeCap
    ) internal {
        vm.prank(potOwner);
        Dispatcher(payable(address(pot))).addHandler(selector, engine, program, feeCap, false);
    }

    function _upsert(
        bytes4 selector,
        bytes memory program,
        uint256 feeCap
    ) internal {
        vm.prank(potOwner);
        Dispatcher(payable(address(pot))).addHandler(selector, engine, program, feeCap, true);
    }

    /// @dev Move the Pot's venue to a {SpoofRouter}, the Kitchen's way.
    function _behindTheSpoof() internal {
        _onVenue(address(new SpoofRouter()));
    }

    /// @dev Publish `venue` as the Kitchen's Router and have the owner adopt it.
    function _onVenue(
        address venue
    ) internal {
        kitchen.setRouter(venue);
        vm.prank(potOwner);
        pot.upgradeRouter();
    }

    function _swapProgram(
        Pot target,
        MockV3Pool pool,
        address tokenIn
    ) internal pure returns (bytes memory) {
        return Program.build(
            Program.call(
                address(target),
                abi.encodeCall(IRouter.swapV3, (address(pool), tokenIn, true, 1e18, 0, address(target)))
            )
        );
    }

    function _pool() internal returns (MockV3Pool pool, address tokenA, address tokenB) {
        ERC20Mock a = new ERC20Mock();
        ERC20Mock b = new ERC20Mock();
        (tokenA, tokenB) = address(a) < address(b) ? (address(a), address(b)) : (address(b), address(a));
        pool = new MockV3Pool(tokenA, tokenB, 500, 1e18);
        ERC20Mock(tokenA).mint(address(pool), 1_000_000e18);
        ERC20Mock(tokenB).mint(address(pool), 1_000_000e18);
    }

    function _cookedGas(
        Pot target,
        bytes memory program
    ) internal returns (uint256 used) {
        vm.deal(potOwner, 1 ether);
        vm.prank(potOwner);
        uint256 before = gasleft();
        (bool ok,) = address(target).call{ value: FEE }(abi.encodeCall(Pot.cook, (engine, program)));
        used = before - gasleft();
        assertTrue(ok, "the cooked swap ran");
    }
}
