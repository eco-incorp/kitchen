// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Kitchen } from "../../src/Kitchen.sol";
import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { IHandlers } from "../../src/interfaces/IHandlers.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Do, Program, Step, StubEngine } from "../helpers/StubEngine.sol";
import { MockV3Pool } from "../mocks/MockV3Pool.sol";
import { ERC20Mock } from "@openzeppelin/contracts/mocks/token/ERC20Mock.sol";
import "forge-std/Test.sol";

/// @dev Calls the Pot from outside, the way a messenger, a hook or a venue would, and keeps what it
///      was answered rather than reverting, so the caller's own call goes on.
contract HandlerProbe {
    bool public cookOk;
    bytes public cookAnswer;
    bool public viewOk;
    bytes public viewAnswer;

    function poke(
        address pot,
        bytes calldata cookCall,
        bytes calldata viewCall
    ) external {
        (cookOk, cookAnswer) = pot.call(cookCall);
        (viewOk, viewAnswer) = pot.staticcall(viewCall);
    }

    function peek(
        address pot,
        bytes calldata data
    ) external view returns (bool, bytes memory) {
        return pot.staticcall(data);
    }
}

/// @title PotHandlers
/// @notice The Router's fallback: the programs a Private Pot's owner registers per selector
///         ({IHandlers}), run as a cook (fee, writes) or as a view (static, no fee), and the
///         interfaces it declares through ERC-165.
/// @dev Through a real {Kitchen}, {Pot} and {Router}, with {StubEngine} as the engine: a handler's
///      program is `abi.encode(Step[])`, and {Do.ARGS} answers the `abi.encode(caller, value, data)`
///      the Router appends to it.
contract PotHandlersTest is Test {
    uint256 internal constant FEE = 0.01 ether;
    bytes4 internal constant HANDLE = bytes4(keccak256("handle(uint32,bytes32,bytes)"));
    bytes4 internal constant ALLOW = bytes4(keccak256("allowInitializePath((uint32,bytes32,uint64))"));
    bytes4 internal constant ERC165_ID = 0x01ffc9a7;
    bytes4 internal constant DECLARED = 0x12345678;
    bytes32 internal constant MARK = keccak256("PotHandlersTest.mark");
    address internal constant SOMEONE = address(0x5011E);

    // keccak256(abi.encode(uint256(keccak256("sauce.storage.Handlers")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 internal constant HANDLERS_LOCATION = 0x3ede71929532386d53b5e25665f65f4ad4a552935973d8ba46f290dd0524c500;
    // keccak256(abi.encode(uint256(keccak256("sauce.storage.Interfaces")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 internal constant INTERFACES_LOCATION = 0x99b3efc2afff06a288b0539bd1133d6df6b4bb3a023c886d2f313f67c9b57800;

    Router internal router;
    Kitchen internal kitchen;
    address internal engine;
    Pot internal pot;
    Pot internal fixedPot;
    Pot internal sharedPot;

    function setUp() public {
        router = new Router();
        kitchen = KitchenFixture.deploy(address(router));
        kitchen.setExecutionFee(FEE);
        engine = address(new StubEngine());
        pot = Pot(payable(kitchen.deployPot(address(this), bytes32(0))));
        fixedPot = Pot(payable(kitchen.deployPot(address(this), bytes32(0), true)));
        sharedPot = Pot(payable(kitchen.deploySharedPot(bytes32(0))));
        vm.deal(address(pot), 1 ether);
    }

    // =========================================================================================
    // Helpers
    // =========================================================================================

    function _handlers(
        Pot target
    ) internal pure returns (IHandlers) {
        return IHandlers(address(target));
    }

    function _register(
        bytes4 selector,
        bytes memory program,
        bool readOnly
    ) internal {
        _handlers(pot).setHandler(selector, engine, program, readOnly);
    }

    /// @dev Writes the mark, then answers its arguments.
    function _marking() internal pure returns (bytes memory) {
        return Program.build(Program.sstore(MARK, 7), Program.read(Do.ARGS));
    }

    function _mark(
        Pot target
    ) internal view returns (uint256) {
        return uint256(vm.load(address(target), MARK));
    }

    /// @dev The code contract {IHandlers.setHandler} deploys for `program` on `engine`, from `target`.
    function _codeContract(
        Pot target,
        bytes memory program
    ) internal view returns (address) {
        bytes memory initCode = abi.encodePacked(
            bytes1(0x61), uint16(21 + program.length), hex"80600a3d393df3", bytes1(0x00), engine, program
        );
        return vm.computeCreate2Address(bytes32(0), keccak256(initCode), address(target));
    }

    /// @dev Plant a record directly in `target`'s storage, as a program cooked on it could.
    function _plant(
        Pot target,
        bytes4 selector,
        address bytecode,
        bool isView
    ) internal {
        bytes32 slot = keccak256(abi.encode(selector, HANDLERS_LOCATION));
        uint256 word = uint256(uint160(bytecode)) | (isView ? uint256(1) << 160 : 0);
        vm.store(address(target), slot, bytes32(word));
    }

    function _unknown(
        bytes4 selector
    ) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(Router.UnknownSelector.selector, selector);
    }

    function _supports(
        Pot target,
        bytes4 interfaceId
    ) internal view returns (bool) {
        (bool ok, bytes memory answer) =
            address(target).staticcall{ gas: 30_000 }(abi.encodeCall(IHandlers.supportsInterface, (interfaceId)));
        assertTrue(ok, "supportsInterface never reverts on a Pot");
        return abi.decode(answer, (bool));
    }

    // =========================================================================================
    // Dispatch
    // =========================================================================================

    /// @notice Calldata shorter than a selector, and a selector with no record, revert
    ///         `UnknownSelector`; empty calldata is still the Pot's plain transfer.
    function test_shortCalldataAndUnregisteredSelectorsAreUnknown() public {
        for (uint256 length = 1; length < 4; ++length) {
            bytes memory short = new bytes(length);
            short[0] = 0xab;
            (bool ok, bytes memory answer) = address(pot).call(short);
            assertFalse(ok);
            assertEq(answer, _unknown(bytes4(bytes.concat(short, new bytes(4 - length)))));
        }
        (bool okUnknown, bytes memory unknown) = address(pot).call(abi.encodePacked(HANDLE, uint256(1)));
        assertFalse(okUnknown);
        assertEq(unknown, _unknown(HANDLE));

        uint256 balance = address(pot).balance;
        (bool okEmpty,) = address(pot).call{ value: 1 }("");
        assertTrue(okEmpty, "empty calldata is the Pot's receive");
        assertEq(address(pot).balance, balance + 1);
    }

    /// @notice The bare Router holds no records and has no owner: a registration there reverts, and
    ///         an unknown selector is `UnknownSelector`.
    function test_theBareRouterRegistersNothing() public {
        vm.expectRevert(_unknown(bytes4(keccak256("owner()"))));
        IHandlers(address(router)).setHandler(HANDLE, engine, _marking(), false);
        (bool ok, bytes memory answer) = address(router).call(abi.encodePacked(HANDLE));
        assertFalse(ok);
        assertEq(answer, _unknown(HANDLE));
    }

    // =========================================================================================
    // Cook mode
    // =========================================================================================

    /// @notice A cook-mode handler runs the owner's program as the Pot for any caller, may write,
    ///         answers the program's output raw, and pays the Kitchen's fee out of the Pot's balance.
    function test_aCookHandlerRunsTheProgramAndPaysTheFee() public {
        _register(HANDLE, _marking(), false);
        bytes memory call_ = abi.encodePacked(HANDLE, abi.encode(uint32(1), bytes32(uint256(2)), bytes("hi")));
        uint256 kitchenBefore = address(kitchen).balance;
        vm.deal(SOMEONE, 1 ether);

        vm.prank(SOMEONE);
        (bool ok, bytes memory answer) = address(pot).call{ value: 0.5 ether }(call_);

        assertTrue(ok);
        assertEq(answer, abi.encode(SOMEONE, 0.5 ether, call_));
        assertEq(_mark(pot), 7);
        assertEq(address(kitchen).balance - kitchenBefore, FEE);
        assertEq(address(pot).balance, 1.5 ether - FEE);
    }

    /// @notice A Pot short of the fee is refused by `cook` itself.
    function test_aCookHandlerShortOfTheFeeIsRefused() public {
        _register(HANDLE, _marking(), false);
        vm.deal(address(pot), FEE - 1);
        (bool ok, bytes memory answer) = address(pot).call(abi.encodePacked(HANDLE));
        assertFalse(ok);
        assertEq(answer, abi.encodeWithSelector(Pot.FeeNotPaid.selector, FEE, FEE - 1));
        assertEq(_mark(pot), 0);
    }

    /// @notice A program that reverts undoes its writes and its fee, and its revert is bubbled.
    function test_aRevertingCookHandlerTakesNoFee() public {
        bytes4 missing = 0xdeadbeef;
        _register(
            HANDLE, Program.build(Program.sstore(MARK, 7), Program.call(address(pot), abi.encodePacked(missing))), false
        );
        uint256 kitchenBefore = address(kitchen).balance;
        (bool ok, bytes memory answer) = address(pot).call(abi.encodePacked(HANDLE));
        assertFalse(ok);
        assertEq(answer, _unknown(missing));
        assertEq(_mark(pot), 0);
        assertEq(address(kitchen).balance, kitchenBefore);
        assertEq(address(pot).balance, 1 ether);
    }

    // =========================================================================================
    // View mode
    // =========================================================================================

    /// @notice A view handler answers with no fee, for a static caller too, and value sent with the
    ///         call stays in the Pot.
    function test_aViewHandlerAnswersWithNoFee() public {
        vm.store(address(pot), MARK, bytes32(uint256(9)));
        _register(ALLOW, Program.build(Program.sload(MARK)), true);
        uint256 kitchenBefore = address(kitchen).balance;
        vm.deal(SOMEONE, 1 ether);

        vm.prank(SOMEONE);
        (bool ok, bytes memory answer) = address(pot).call{ value: 0.2 ether }(abi.encodePacked(ALLOW));
        assertTrue(ok);
        assertEq(answer, abi.encode(uint256(9)));
        assertEq(address(kitchen).balance, kitchenBefore);
        assertEq(address(pot).balance, 1.2 ether);

        (bool staticOk, bytes memory staticAnswer) = new HandlerProbe().peek(address(pot), abi.encodePacked(ALLOW));
        assertTrue(staticOk);
        assertEq(staticAnswer, abi.encode(uint256(9)));
    }

    /// @notice A view runs static whether or not its caller was: a write fails the call.
    function test_aViewHandlerCannotWrite() public {
        _register(ALLOW, Program.build(Program.sstore(MARK, 1)), true);
        (bool ok,) = address(pot).call{ gas: 1_000_000 }(abi.encodePacked(ALLOW));
        assertFalse(ok);
        assertEq(_mark(pot), 0);
    }

    /// @notice In either mode the engine's own caller is the Pot, and the caller and value the Pot was
    ///         called with arrive as arguments. A cook's engine value is the Pot's balance; a view's is
    ///         zero.
    function test_aHandlerIsHandedTheCallersArgumentsInEitherMode() public {
        bytes4 cookCaller = 0x00000001;
        bytes4 cookValue = 0x00000002;
        bytes4 viewCaller = 0x00000003;
        bytes4 viewValue = 0x00000004;
        _register(cookCaller, Program.build(Program.read(Do.CALLER)), false);
        _register(cookValue, Program.build(Program.read(Do.VALUE)), false);
        _register(viewCaller, Program.build(Program.read(Do.CALLER)), true);
        _register(viewValue, Program.build(Program.read(Do.VALUE)), true);
        vm.deal(SOMEONE, 1 ether);

        vm.startPrank(SOMEONE);
        (, bytes memory answer) = address(pot).call(abi.encodePacked(cookCaller));
        assertEq(answer, abi.encode(address(pot)));
        (, answer) = address(pot).call{ value: 0.1 ether }(abi.encodePacked(cookValue));
        assertEq(answer, abi.encode(1 ether - FEE + 0.1 ether), "the balance before the fee, with the call's value");
        (, answer) = address(pot).call(abi.encodePacked(viewCaller));
        assertEq(answer, abi.encode(address(pot)));
        (, answer) = address(pot).call{ value: 0.1 ether }(abi.encodePacked(viewValue));
        assertEq(answer, abi.encode(uint256(0)));
        vm.stopPrank();
    }

    /// @notice The Router hands a handler the calldata exactly, in both modes.
    function testFuzz_aHandlerIsHandedTheExactCalldata(
        bytes calldata tail,
        uint96 value
    ) public {
        _register(HANDLE, Program.build(Program.read(Do.ARGS)), false);
        _register(ALLOW, Program.build(Program.read(Do.ARGS)), true);
        vm.deal(SOMEONE, 2 * uint256(value));

        bytes memory cookCall = bytes.concat(HANDLE, tail);
        bytes memory viewCall = bytes.concat(ALLOW, tail);
        vm.startPrank(SOMEONE);
        (bool cookOk, bytes memory cookAnswer) = address(pot).call{ value: value }(cookCall);
        (bool viewOk, bytes memory viewAnswer) = address(pot).call{ value: value }(viewCall);
        vm.stopPrank();

        assertTrue(cookOk && viewOk);
        assertEq(cookAnswer, abi.encode(SOMEONE, uint256(value), cookCall));
        assertEq(viewAnswer, abi.encode(SOMEONE, uint256(value), viewCall));
    }

    /// @notice A view cannot EVAL outside a cook, since nothing armed the Pot's in-flight engine; the
    ///         same view reached from inside a cook can.
    function test_aViewCanEvalOnlyInsideACook() public {
        _register(ALLOW, Program.build(Program.eval(Program.build(Program.word(5)))), true);

        (bool ok, bytes memory answer) = address(pot).call(abi.encodePacked(ALLOW));
        assertFalse(ok);
        assertEq(answer, abi.encodeWithSelector(Pot.NotInFlightEngine.selector));

        bytes memory program = Program.build(Program.call(address(pot), abi.encodePacked(ALLOW)));
        (ok, answer) = address(pot).call{ value: FEE }(abi.encodeCall(Pot.cook, (engine, program)));
        assertTrue(ok);
        assertEq(answer, abi.encode(uint256(5)));
    }

    /// @notice `runReadOnly` is the Pot's own, and runs only view records.
    function test_runReadOnlyIsThePotsAndRunsOnlyViews() public {
        _register(HANDLE, _marking(), false);
        _register(ALLOW, Program.build(Program.word(3)), true);

        vm.prank(SOMEONE);
        vm.expectRevert(Router.UnauthorizedCaller.selector);
        _handlers(pot).runReadOnly(SOMEONE, 0, abi.encodePacked(ALLOW));

        bytes memory viaCook = Program.build(
            Program.call(address(pot), abi.encodeCall(IHandlers.runReadOnly, (SOMEONE, 0, abi.encodePacked(HANDLE))))
        );
        (bool ok, bytes memory answer) = address(pot).call{ value: FEE }(abi.encodeCall(Pot.cook, (engine, viaCook)));
        assertFalse(ok);
        assertEq(answer, _unknown(HANDLE), "a cook-mode record never runs fee-free");

        bytes memory viewViaCook = Program.build(
            Program.call(address(pot), abi.encodeCall(IHandlers.runReadOnly, (SOMEONE, 0, abi.encodePacked(ALLOW))))
        );
        (ok, answer) = address(pot).call{ value: FEE }(abi.encodeCall(Pot.cook, (engine, viewViaCook)));
        assertTrue(ok);
        assertEq(answer, abi.encode(uint256(3)));
        assertEq(_mark(pot), 0);
    }

    // =========================================================================================
    // Registration
    // =========================================================================================

    /// @notice The owner, or the Pot itself, registers; anyone else is refused.
    function test_onlyTheOwnerOrThePotRegisters() public {
        vm.startPrank(SOMEONE);
        vm.expectRevert(Router.NotOwner.selector);
        _handlers(pot).setHandler(HANDLE, engine, _marking(), false);
        vm.expectRevert(Router.NotOwner.selector);
        _handlers(pot).setInterface(DECLARED, true);
        vm.stopPrank();

        bytes memory selfRegisters = Program.build(
            Program.call(address(pot), abi.encodeCall(IHandlers.setHandler, (HANDLE, engine, _marking(), false)))
        );
        (bool ok,) = address(pot).call{ value: FEE }(abi.encodeCall(Pot.cook, (engine, selfRegisters)));
        assertTrue(ok, "a cooked program registers as the Pot");
        (address recordEngine, bytes memory program, bool readOnly) = _handlers(pot).handler(HANDLE);
        assertEq(recordEngine, engine);
        assertEq(program, _marking());
        assertFalse(readOnly);
    }

    /// @notice Shared and fixed-Router Pots refuse registration whoever calls, before the caller is
    ///         checked.
    function test_sharedAndFixedPotsRefuseRegistration() public {
        vm.expectRevert(Router.SharedPot.selector);
        _handlers(sharedPot).setHandler(HANDLE, engine, _marking(), false);
        vm.expectRevert(Router.SharedPot.selector);
        _handlers(sharedPot).setInterface(DECLARED, true);
        vm.expectRevert(Router.RouterFixed.selector);
        _handlers(fixedPot).setHandler(HANDLE, engine, _marking(), false);
        vm.expectRevert(Router.RouterFixed.selector);
        _handlers(fixedPot).setInterface(DECLARED, true);

        vm.startPrank(SOMEONE);
        vm.expectRevert(Router.SharedPot.selector);
        _handlers(sharedPot).setHandler(HANDLE, engine, _marking(), false);
        vm.expectRevert(Router.RouterFixed.selector);
        _handlers(fixedPot).setHandler(HANDLE, engine, _marking(), false);
        vm.stopPrank();
    }

    /// @notice A registration names an engine with code and a program that fits one contract.
    function test_registrationChecksTheEngineAndTheProgramSize() public {
        vm.expectRevert(Router.EngineHasNoCode.selector);
        _handlers(pot).setHandler(HANDLE, address(0xdead), _marking(), false);

        vm.expectRevert(abi.encodeWithSelector(Router.ProgramTooLarge.selector, 24_556, 24_555));
        _handlers(pot).setHandler(HANDLE, engine, new bytes(24_556), false);

        _handlers(pot).setHandler(HANDLE, engine, new bytes(24_555), false);
        assertEq(_codeContract(pot, new bytes(24_555)).code.length, 24_576);
    }

    /// @notice A record is the code contract `0x00 ++ engine ++ program`, CREATE2'd from the Pot with
    ///         salt zero and shared by every selector with the same engine and program; it reads back.
    function test_aRecordIsOneSharedCodeContract() public {
        address expected = _codeContract(pot, _marking());

        vm.expectEmit(address(pot));
        emit IHandlers.HandlerSet(HANDLE, expected, false);
        _register(HANDLE, _marking(), false);
        vm.expectEmit(address(pot));
        emit IHandlers.HandlerSet(ALLOW, expected, true);
        _register(ALLOW, _marking(), true);

        assertEq(expected.code, abi.encodePacked(bytes1(0x00), engine, _marking()));
        (address recordEngine, bytes memory program, bool readOnly) = _handlers(pot).handler(ALLOW);
        assertEq(recordEngine, engine);
        assertEq(program, _marking());
        assertTrue(readOnly);

        (recordEngine, program, readOnly) = _handlers(pot).handler(0x0badf00d);
        assertEq(recordEngine, address(0));
        assertEq(program.length, 0);
        assertFalse(readOnly);
    }

    /// @notice An empty program clears the record, whatever engine and mode it names.
    function test_anEmptyProgramClearsTheRecord() public {
        _register(HANDLE, _marking(), false);
        vm.expectEmit(address(pot));
        emit IHandlers.HandlerSet(HANDLE, address(0), false);
        _handlers(pot).setHandler(HANDLE, address(0xdead), "", true);

        (address recordEngine, bytes memory program, bool readOnly) = _handlers(pot).handler(HANDLE);
        assertEq(recordEngine, address(0));
        assertEq(program.length, 0);
        assertFalse(readOnly);
        (bool ok, bytes memory answer) = address(pot).call(abi.encodePacked(HANDLE));
        assertFalse(ok);
        assertEq(answer, _unknown(HANDLE));
    }

    /// @notice A record no registration wrote, pointing at no code or at code shorter than a code
    ///         contract's header, is no record at all.
    function test_aRecordNoRegistrationWroteIsUnknown() public {
        // Init code whose runtime is the single byte 0x01.
        bytes memory oneByte = hex"600160005360016000f3";
        address short;
        assembly {
            short := create(0, add(oneByte, 0x20), mload(oneByte))
        }
        assertEq(short.code.length, 1);
        _plant(pot, HANDLE, SOMEONE, false);
        _plant(pot, ALLOW, short, true);

        (bool ok, bytes memory answer) = address(pot).call(abi.encodePacked(HANDLE));
        assertFalse(ok);
        assertEq(answer, _unknown(HANDLE));
        (ok, answer) = address(pot).call(abi.encodePacked(ALLOW));
        assertFalse(ok);
        assertEq(answer, _unknown(ALLOW));
        vm.expectRevert(_unknown(ALLOW));
        _handlers(pot).handler(ALLOW);
    }

    /// @notice A fixed-Router or Shared Pot refuses a record it holds, whoever planted it: the Pot's
    ///         kind is read from its immutables, not its storage.
    function test_fixedAndSharedPotsRefuseARecordTheyHold() public {
        _register(HANDLE, _marking(), false);
        address bytecode = _codeContract(pot, _marking());
        bytes32 declared = keccak256(abi.encode(DECLARED, INTERFACES_LOCATION));

        Pot[2] memory closed = [fixedPot, sharedPot];
        bytes[2] memory refusals =
            [abi.encodeWithSelector(Router.RouterFixed.selector), abi.encodeWithSelector(Router.SharedPot.selector)];
        for (uint256 i; i < closed.length; ++i) {
            address target = address(closed[i]);
            vm.deal(target, 1 ether);
            _plant(closed[i], HANDLE, bytecode, false);
            _plant(closed[i], ALLOW, bytecode, true);
            vm.store(target, declared, bytes32(uint256(1)));

            (bool ok, bytes memory answer) = target.call(abi.encodePacked(HANDLE));
            assertFalse(ok);
            assertEq(answer, refusals[i]);
            (ok, answer) = target.call(abi.encodePacked(ALLOW));
            assertFalse(ok);
            assertEq(answer, refusals[i]);
            assertFalse(_supports(closed[i], DECLARED));
            assertFalse(_supports(closed[i], ERC165_ID));
            assertEq(_mark(closed[i]), 0);
        }
    }

    // =========================================================================================
    // ERC-165
    // =========================================================================================

    /// @notice An open Pot answers ERC-165 itself, `0xffffffff` never, and the ids its owner declares.
    function test_supportsInterfaceOnAnOpenPot() public {
        assertTrue(_supports(pot, ERC165_ID));
        assertFalse(_supports(pot, DECLARED));

        vm.expectEmit(address(pot));
        emit IHandlers.InterfaceSet(DECLARED, true);
        _handlers(pot).setInterface(DECLARED, true);
        _handlers(pot).setInterface(0xffffffff, true);
        assertTrue(_supports(pot, DECLARED));
        assertFalse(_supports(pot, 0xffffffff));

        _handlers(pot).setInterface(DECLARED, false);
        assertFalse(_supports(pot, DECLARED));
    }

    /// @notice A record for one of the five {IHandlers} selectors never runs: each is answered
    ///         natively, with its exact bytes, and the records' fee-paying, marking program never runs.
    function test_theHandlersSurfaceNeverRunsARecord() public {
        bytes4[5] memory surface = [
            IHandlers.setHandler.selector,
            IHandlers.handler.selector,
            IHandlers.runReadOnly.selector,
            IHandlers.setInterface.selector,
            IHandlers.supportsInterface.selector
        ];
        for (uint256 i; i < surface.length; ++i) {
            _register(surface[i], _marking(), false);
        }
        uint256 kitchenBefore = address(kitchen).balance;

        (bool ok, bytes memory answer) = address(pot).call(abi.encodeCall(IHandlers.supportsInterface, (ERC165_ID)));
        assertTrue(ok);
        assertEq(answer, abi.encode(true));

        (ok, answer) = address(pot).call(abi.encodeCall(IHandlers.handler, (IHandlers.handler.selector)));
        assertTrue(ok);
        assertEq(answer, abi.encode(engine, _marking(), false));

        vm.prank(SOMEONE);
        (ok, answer) = address(pot).call(abi.encodeCall(IHandlers.runReadOnly, (SOMEONE, 0, abi.encodePacked(HANDLE))));
        assertFalse(ok);
        assertEq(answer, abi.encodeWithSelector(Router.UnauthorizedCaller.selector));

        (ok, answer) = address(pot).call(abi.encodeCall(IHandlers.setInterface, (DECLARED, true)));
        assertTrue(ok);
        assertEq(answer.length, 0);

        (ok, answer) = address(pot).call(abi.encodeCall(IHandlers.setHandler, (HANDLE, engine, _marking(), true)));
        assertTrue(ok);
        assertEq(answer.length, 0);

        assertEq(_mark(pot), 0, "no record ran");
        assertEq(address(kitchen).balance, kitchenBefore, "no fee was paid");
    }

    // =========================================================================================
    // Swaps in flight
    // =========================================================================================

    /// @notice A cook-mode handler reached during one of the Pot's swap legs is refused
    ///         `SwapInFlight`, a view handler is answered, and once the leg returns a cook-mode
    ///         handler runs again, in the same cook and after it.
    function test_aCookHandlerIsRefusedInsideASwapLeg() public {
        ERC20Mock tokenA = new ERC20Mock();
        ERC20Mock tokenB = new ERC20Mock();
        (ERC20Mock token0, ERC20Mock token1) = address(tokenA) < address(tokenB) ? (tokenA, tokenB) : (tokenB, tokenA);
        MockV3Pool pool = new MockV3Pool(address(token0), address(token1), 500, 1e18);
        token1.mint(address(pool), 100e18);
        token0.mint(address(pot), 10e18);

        _register(HANDLE, _marking(), false);
        _register(ALLOW, Program.build(Program.word(11)), true);
        HandlerProbe probe = new HandlerProbe();
        pool.setBeforeCallback(
            address(probe),
            abi.encodeCall(HandlerProbe.poke, (address(pot), abi.encodePacked(HANDLE), abi.encodePacked(ALLOW)))
        );

        bytes memory swap =
            abi.encodeCall(IRouter.swapV3, (address(pool), address(token0), true, 1e18, uint160(0), address(pot)));
        bytes memory program =
            Program.build(Program.call(address(pot), swap), Program.call(address(pot), abi.encodePacked(HANDLE)));
        (bool ok,) = address(pot).call{ value: FEE }(abi.encodeCall(Pot.cook, (engine, program)));

        assertTrue(ok, "the swap went through");
        assertFalse(probe.cookOk());
        assertEq(probe.cookAnswer(), abi.encodeWithSelector(Router.SwapInFlight.selector));
        assertTrue(probe.viewOk());
        assertEq(probe.viewAnswer(), abi.encode(uint256(11)));
        assertEq(_mark(pot), 7, "the handler after the leg ran");
        assertEq(token1.balanceOf(address(pot)), 1e18);

        vm.store(address(pot), MARK, 0);
        (ok,) = address(pot).call(abi.encodePacked(HANDLE));
        assertTrue(ok, "no mark is left behind");
        assertEq(_mark(pot), 7);
    }

    /// @notice A cook-mode handler reached from inside a cook, outside a leg, is a nested cook: it
    ///         runs, and the outer cook's in-flight engine is as it found it.
    function test_aHandlerReachedMidCookIsANestedCook() public {
        _register(HANDLE, _marking(), false);
        bytes memory program = Program.build(
            Program.call(address(pot), abi.encodePacked(HANDLE)),
            Program.call(address(pot), abi.encodeCall(Pot.inFlightEngine, ()))
        );
        (bool ok, bytes memory answer) = address(pot).call{ value: FEE }(abi.encodeCall(Pot.cook, (engine, program)));
        assertTrue(ok);
        assertEq(answer, abi.encode(engine), "the outer cook's engine is still armed");
        assertEq(_mark(pot), 7);
        assertEq(pot.inFlightEngine(), address(0));
    }

    // =========================================================================================
    // Router switches
    // =========================================================================================

    /// @notice Records live in the Pot's storage: they outlive a switch to another Router.
    function test_recordsOutliveARouterSwitch() public {
        _register(ALLOW, Program.build(Program.word(4)), true);
        Router other = new Router();
        pot.setRouter(address(other));

        (bool ok, bytes memory answer) = address(pot).call(abi.encodePacked(ALLOW));
        assertTrue(ok);
        assertEq(answer, abi.encode(uint256(4)));
    }

    /// @notice Running the factory again after the Kitchen's Router changes returns an existing
    ///         dynamic Private Pot as it was: on its own Router, with its records, answering them.
    function test_aRepeatDeployAfterARouterChangeMovesNoPot() public {
        _register(ALLOW, Program.build(Program.word(4)), true);
        kitchen.setRouter(address(new Router()));

        assertEq(kitchen.deployPot(address(this), bytes32(0)), address(pot));
        assertEq(pot.router(), address(router), "still on its own Router");
        (bool ok, bytes memory answer) = address(pot).call(abi.encodePacked(ALLOW));
        assertTrue(ok);
        assertEq(answer, abi.encode(uint256(4)));
    }

    // =========================================================================================
    // Value
    // =========================================================================================

    /// @notice The {IHandlers} functions are declared non-payable or view, but reach payable
    ///         fallbacks that do not check `msg.value`: value sent with a raw call to each is accepted
    ///         and stays in the Pot. An ABI-driven caller sends none.
    function test_valueSentToAnIHandlersFunctionStaysInThePot() public {
        _register(ALLOW, Program.build(Program.word(5)), true);
        bytes[5] memory calls = [
            abi.encodeCall(IHandlers.setHandler, (HANDLE, engine, _marking(), false)),
            abi.encodeCall(IHandlers.setInterface, (DECLARED, true)),
            abi.encodeCall(IHandlers.handler, (HANDLE)),
            abi.encodeCall(IHandlers.supportsInterface, (DECLARED)),
            abi.encodeCall(IHandlers.runReadOnly, (address(this), 0, abi.encodePacked(ALLOW)))
        ];
        uint256 balance = address(pot).balance;
        for (uint256 i; i < 4; ++i) {
            (bool ok,) = address(pot).call{ value: 1 }(calls[i]);
            assertTrue(ok, "accepted with value");
        }
        assertEq(address(pot).balance, balance + 4, "and the value stays in the Pot");

        // `runReadOnly` refuses any caller but the Pot, value or not.
        (bool refused, bytes memory answer) = address(pot).call{ value: 1 }(calls[4]);
        assertFalse(refused);
        assertEq(answer, abi.encodeWithSelector(Router.UnauthorizedCaller.selector));
    }
}
