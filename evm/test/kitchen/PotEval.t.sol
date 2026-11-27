// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Pot } from "../../src/Pot.sol";
import { PotFixture } from "../helpers/PotFixture.sol";
import { Do, Program, Step, StubEngine } from "../helpers/StubEngine.sol";
import { MockRefusingRouter } from "../mocks/MockRefusingRouter.sol";
import { MockRevertingTarget } from "../mocks/MockRevertingTarget.sol";
import "forge-std/Test.sol";

/// @dev A contract a cooked program calls into, which then calls {Pot.eval} itself, mid-cook, with the
///      engine armed. It records what it saw rather than reverting, so the cook succeeds and the test
///      reads both the refusal and the engine that was in flight when it happened.
contract EvalProbe {
    bytes public lastRevert;
    address public engineInFlight;

    function probe(
        Pot pot,
        bytes calldata program
    ) external {
        engineInFlight = pot.inFlightEngine();
        try pot.eval(program) {
            lastRevert = "";
        } catch (bytes memory reason) {
            lastRevert = reason;
        }
    }
}

/// @title PotEval
/// @notice {Pot.eval}, the read-only way back into a Pot for the engine its cook is running: the
///         inner program runs AS the Pot, cannot write, and {Pot.eval} answers that engine only.
/// @dev Executes through the REAL {Pot}. The engine is {StubEngine}, which keeps the interface a
///      Pot relies on: called at its own address it hands the program to its caller's `eval`.
///
///      The path every test here takes:
///
///        program, AS the Pot (cook's DELEGATECALL)
///          EVAL: STATICCALL engine(inner)            the engine's relay, at its own address
///                  STATICCALL pot.eval(inner)        msg.sender = the engine
///                    DELEGATECALL engine(inner)      the inner program, AS the Pot, static
contract PotEvalTest is Test {
    uint256 constant EVAL_EXPECTED = 1337;

    /// @dev Init code whose runtime code is its own `msg.sender`: CALLER PUSH0 MSTORE PUSH1 0x20
    ///      PUSH0 RETURN.
    bytes internal constant RECORDS_ITS_CREATOR = hex"335f5260205ff3";

    address internal constant SOMEONE = address(0x5011E);

    Pot internal pot;
    address internal engine;

    function setUp() public {
        // The Router refuses every call, so a program that falls into the Pot's fallback fails the
        // test instead of succeeding with nothing.
        pot = PotFixture.deploy(address(this), address(new MockRefusingRouter()));
        engine = address(new StubEngine());
    }

    /// @dev A program whose one step runs `inner` through the read-only path.
    function _eval(
        bytes memory inner
    ) internal pure returns (bytes memory) {
        return Program.build(Program.eval(inner));
    }

    /// @dev A program whose one step is `step`.
    function _one(
        Step memory step
    ) internal pure returns (bytes memory) {
        return Program.build(step);
    }

    function _exec(
        bytes memory program
    ) internal returns (bool ok, bytes memory out) {
        return address(pot).call(abi.encodeCall(Pot.cook, (engine, program)));
    }

    function _runRaw(
        bytes memory program
    ) internal returns (bytes memory out) {
        bool ok;
        (ok, out) = _exec(program);
        assertTrue(ok, "the cook ran");
    }

    function _run(
        bytes memory program,
        uint256 expected
    ) internal {
        assertEq(abi.decode(_runRaw(program), (uint256)), expected);
    }

    function _asAddress(
        bytes memory out
    ) internal pure returns (address) {
        return address(uint160(abi.decode(out, (uint256))));
    }

    // =========================================================================================
    // Reaching the engine
    // =========================================================================================

    /// @notice Under a Pot DELEGATECALL, EVAL reaches {Pot.eval} through the engine and the inner
    ///         program's answer comes back.
    function test_Eval_UnderPotDelegatecall_ReturnsValue() public {
        _run(_eval(_one(Program.word(EVAL_EXPECTED))), EVAL_EXPECTED);
    }

    // =========================================================================================
    // What the inner frame reads: the Pot
    // =========================================================================================

    /// @notice EVAL's inner frame runs AS the Pot, the account the outer program runs as.
    function test_Eval_InnerFrameIsThePot() public {
        address inner = _asAddress(_runRaw(_eval(_one(Program.read(Do.THIS)))));

        assertEq(inner, address(pot), "EVAL's inner frame runs as the Pot");
        assertTrue(inner != engine, "and not as the engine");
    }

    /// @notice The contrast that gives the test above its meaning: the outer program, under the same
    ///         cook, sees the Pot too. Without it "inner == Pot" could mean the outer one never did.
    function test_OuterProgramUnderThePotSeesThePot() public {
        assertEq(
            _asAddress(_runRaw(_one(Program.read(Do.THIS)))), address(pot), "the outer program executes AS the Pot"
        );
    }

    /// @notice An inner SLOAD reads the Pot's storage — here a slot the outer program wrote earlier in
    ///         the same cook — and not the engine's, which holds something else at the same key.
    function test_Eval_InnerSloadReadsWhatTheOuterProgramWrote() public {
        bytes32 slot = bytes32(uint256(7));
        vm.store(engine, slot, bytes32(uint256(0xE1)));
        bytes memory program = Program.build(Program.sstore(slot, 0xB0B0), Program.eval(_one(Program.sload(slot))));

        _run(program, 0xB0B0);
    }

    /// @notice An inner SELFBALANCE reads the Pot's balance, not the engine's.
    function test_Eval_InnerSelfBalanceIsThePots() public {
        vm.deal(address(pot), 3 ether);
        vm.deal(engine, 5 ether);

        _run(_eval(_one(Program.read(Do.BALANCE))), 3 ether);
    }

    /// @notice The inner frame's `msg.sender` is the engine: {Pot.eval} is called by the engine's
    ///         relay, and its DELEGATECALL keeps that sender. The outer program's is the Pot's owner.
    function test_Eval_InnerCallerIsTheEngine() public {
        assertEq(_asAddress(_runRaw(_eval(_one(Program.read(Do.CALLER))))), engine, "inner");
        assertEq(_asAddress(_runRaw(_one(Program.read(Do.CALLER)))), address(this), "outer");
    }

    // =========================================================================================
    // What the inner frame may not do: write
    // =========================================================================================

    /// @dev EVAL of `writes` aborts the outer program, with the empty payload of a static-context
    ///      violation; EVAL of `twin`, the same frame without the write, succeeds. The pair is the
    ///      difference: either alone passes for reasons that have nothing to do with the frame.
    function _assertReadOnly(
        bytes memory writes,
        bytes memory twin
    ) internal {
        (bool ok, bytes memory out) = _exec(_eval(writes));
        assertFalse(ok, "a write in an EVAL frame aborts the outer program");
        assertEq(out.length, 0, "with the empty payload of a static-context violation");

        (ok,) = _exec(_eval(twin));
        assertTrue(ok, "the same frame without the write runs");
    }

    function test_Eval_CannotSstore() public {
        bytes32 slot = bytes32(uint256(1));
        _assertReadOnly(_one(Program.sstore(slot, 1)), _one(Program.sload(slot)));
        assertEq(vm.load(address(pot), slot), bytes32(0), "the Pot's slot is unwritten");
    }

    function test_Eval_CannotTstore() public {
        bytes32 slot = bytes32(uint256(1));
        _assertReadOnly(_one(Program.tstore(slot, 1)), _one(Program.tload(slot)));
    }

    function test_Eval_CannotLog() public {
        vm.recordLogs();
        _assertReadOnly(_one(Program.log(hex"beef")), _one(Program.word(0xbeef)));
        assertEq(vm.getRecordedLogs().length, 0, "no log survives");
    }

    function test_Eval_CannotCallWithValue() public {
        vm.deal(address(pot), 1 ether);
        _assertReadOnly(_one(Program.callWithValue(SOMEONE, 1, "")), _one(Program.callWithValue(SOMEONE, 0, "")));
        assertEq(SOMEONE.balance, 0, "no value moved");
    }

    function test_Eval_CannotCreate() public {
        uint64 nonce = vm.getNonce(address(pot));
        _assertReadOnly(_one(Program.create(RECORDS_ITS_CREATOR)), _one(Program.read(Do.THIS)));
        assertEq(vm.getNonce(address(pot)), nonce, "the Pot's nonce did not move");
        assertEq(vm.computeCreateAddress(address(pot), nonce).code.length, 0, "nothing was deployed");
    }

    // =========================================================================================
    // Nesting
    // =========================================================================================

    /// @notice An EVAL inside an EVAL frame takes the same relay, so it works, and it too runs AS
    ///         the Pot.
    function test_Eval_NestedRunsAsThePot() public {
        bytes memory twice = _eval(_eval(_one(Program.read(Do.THIS))));
        bytes memory thrice = _eval(_eval(_eval(_one(Program.word(99)))));

        assertEq(_asAddress(_runRaw(twice)), address(pot), "two levels, as the Pot");
        assertEq(abi.decode(_runRaw(thrice), (uint256)), 99, "three levels return the innermost value");
    }

    function test_Eval_NestedIsReadOnlyToo() public {
        bytes32 slot = bytes32(uint256(1));
        _assertReadOnly(_eval(_one(Program.sstore(slot, 1))), _eval(_one(Program.sload(slot))));
    }

    // =========================================================================================
    // Who may call Pot.eval: the engine the cook is running, and nothing else
    // =========================================================================================

    /// @dev A program that answers 42.
    function _inner() internal pure returns (bytes memory) {
        return _one(Program.word(42));
    }

    function test_PotEval_RefusesAnAccount() public {
        vm.prank(SOMEONE);
        vm.expectRevert(Pot.NotInFlightEngine.selector);
        pot.eval(_inner());
    }

    /// @notice Outside a cook nothing is in flight, so not even the engine is accepted.
    function test_PotEval_RefusesTheEngineOutsideACook() public {
        assertEq(pot.inFlightEngine(), address(0), "premise: no cook is in flight");
        vm.prank(engine);
        vm.expectRevert(Pot.NotInFlightEngine.selector);
        pot.eval(_inner());
    }

    /// @notice Mid-cook, with the engine armed, a contract the program calls is still refused.
    function test_PotEval_RefusesAContractMidCook() public {
        EvalProbe probe = new EvalProbe();
        _runRaw(_callFromProgram(address(probe), abi.encodeCall(EvalProbe.probe, (pot, _inner()))));

        assertEq(probe.engineInFlight(), engine, "premise: the probe ran mid-cook");
        assertEq(probe.lastRevert(), abi.encodeWithSelector(Pot.NotInFlightEngine.selector), "refused");
    }

    /// @notice The same, from an account: the program calls back into this test, which calls
    ///         {Pot.eval} as someone else while the cook is still in flight.
    function test_PotEval_RefusesAnAccountMidCook() public {
        _runRaw(_callFromProgram(address(this), abi.encodeCall(this.evalAs, (SOMEONE))));

        assertEq(probedEngine, engine, "premise: the probe ran mid-cook");
        assertEq(probedRevert, abi.encodeWithSelector(Pot.NotInFlightEngine.selector), "refused");
    }

    address internal probedEngine;
    bytes internal probedRevert;

    function evalAs(
        address who
    ) external {
        probedEngine = pot.inFlightEngine();
        vm.prank(who);
        try pot.eval(_inner()) {
            probedRevert = "";
        } catch (bytes memory reason) {
            probedRevert = reason;
        }
    }

    /// @notice A cooked program calling {Pot.eval} on its own Pot is refused: its sender is the Pot.
    function test_PotEval_RefusesThePotItself() public {
        (bool ok, bytes memory out) = _exec(_callFromProgram(address(pot), abi.encodeCall(Pot.eval, (_inner()))));

        assertFalse(ok, "the cook fails");
        assertEq(out, abi.encodeWithSelector(Pot.NotInFlightEngine.selector), "with the Pot's refusal");
    }

    /// @notice Another engine relays to {Pot.eval} when a program calls it — and is refused, because
    ///         it is not the engine the cook is running.
    function test_PotEval_RefusesAnotherEngine() public {
        address other = address(new StubEngine());
        bytes memory evalOnIt = _eval(_one(Program.read(Do.THIS)));
        (bool ok, bytes memory out) = address(pot).call(abi.encodeCall(Pot.cook, (other, evalOnIt)));
        assertTrue(ok, "premise: the other engine runs this Pot, EVAL included, when it is the one cooking");
        assertEq(_asAddress(out), address(pot));

        (ok, out) = _exec(_callFromProgram(other, _inner()));

        assertFalse(ok, "the cook fails");
        assertEq(out, abi.encodeWithSelector(Pot.NotInFlightEngine.selector), "with the Pot's refusal");
    }

    /// @dev A program that calls `target` with `data` and no value.
    function _callFromProgram(
        address target,
        bytes memory data
    ) internal pure returns (bytes memory) {
        return _one(Program.call(target, data));
    }

    // =========================================================================================
    // EVAL beside a failure, and from a deeper frame
    // =========================================================================================

    /// @notice EVAL from a frame the engine delegatecalled into itself, still AS the Pot, runs, and
    ///         its value comes back through that frame.
    function test_Eval_InsideATryBlock() public {
        _run(_one(Program.delegatecall(engine, _eval(_inner()))), 42);
    }

    /// @notice A failing EVAL that the program survives leaves the cook able to go on: the relay is
    ///         called and its failure ignored, then the program answers.
    function test_Eval_FailingInsideATryBlockIsCaught() public {
        bytes memory failing = _one(Program.call(address(new MockRevertingTarget()), ""));
        (bool ok,) = _exec(_eval(failing));
        assertFalse(ok, "premise: the inner program fails");

        _run(Program.build(Program.tryCall(engine, failing), Program.word(7)), 7);
    }

    /// @notice EVAL after a failed call the program survived.
    function test_Eval_InsideACatchHandler() public {
        _run(
            Program.build(Program.tryCall(address(new MockRevertingTarget()), ""), Program.eval(_one(Program.word(5)))),
            5
        );
    }
}
