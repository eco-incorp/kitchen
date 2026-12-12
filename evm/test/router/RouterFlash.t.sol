// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { IMaverickV2Pool, IMaverickV2SwapCallback } from "../../src/interfaces/IMaverickV2Pool.sol";
import { ILockCallback, IVault, InfinityPoolKey } from "../../src/interfaces/IPancakeInfinity.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { IUniswapV3Pool } from "../../src/interfaces/IUniswapV3Pool.sol";
import { Currency, IPoolManager, IUnlockCallback, PoolKey } from "../../src/interfaces/IUniswapV4.sol";
import { PotFixture } from "../helpers/PotFixture.sol";
import { MockFlashAccounting, MockInfinityVault, MockV4PoolManager } from "../mocks/MockFlashAccounting.sol";
import { MockMaverickV2Pool } from "../mocks/MockMaverickV2Pool.sol";
import { MockV3Pool } from "../mocks/MockV3Pool.sol";
import { IERC20Errors } from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import { ERC20Mock } from "@openzeppelin/contracts/mocks/token/ERC20Mock.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "forge-std/Test.sol";

// =============================================================================
//  Shared fixtures: the router suites import these
// =============================================================================

/// @dev One call a {CallRuntime} program makes, as the host.
struct FragmentCall {
    address target;
    bytes data;
}

/// @dev A stand-in engine: its "program" is `abi.encode(FragmentCall[])`, and it makes each call in
///      turn, bubbling the first revert. The Router delegatecalls the engine, so these calls are made
///      AS THE HOST — which is all a real fragment does, and what lets one re-enter the host's own
///      swap surface the way a cooked program's `THIS_ADDRESS()` call does.
contract CallRuntime {
    fallback() external payable {
        FragmentCall[] memory calls = abi.decode(msg.data, (FragmentCall[]));
        for (uint256 i = 0; i < calls.length; ++i) {
            (bool ok, bytes memory ret) = calls[i].target.call(calls[i].data);
            if (!ok) {
                assembly {
                    revert(add(ret, 0x20), mload(ret))
                }
            }
        }
    }
}

/// @dev A stand-in engine that refuses to run anything: any program delegatecalled into it reverts
///      {FragmentRan}. A swap through a host on this engine that succeeds ran no program; one that
///      fails with this error ran one, and which error wins says what came first.
contract MarkerRuntime {
    error FragmentRan();

    fallback() external payable {
        revert FragmentRan();
    }
}

/// @dev What a fragment saw when it ran. Called from inside the venue's callback, as the host, so
///      `msg.sender` is the host and the balances read are the state between the venue handing out
///      its output and the Router paying it. It then mints `produce` of the input into the host,
///      standing in for the repay leg of a real flash cycle.
contract FragmentProbe {
    uint256 public runs;
    address public caller;
    uint256 public callerTokenOutAtRun;
    uint256 public venueTokenInAtRun;

    function run(
        address tokenIn,
        uint256 produce,
        address venue,
        address tokenOut
    ) external {
        runs++;
        caller = msg.sender;
        callerTokenOutAtRun = IERC20(tokenOut).balanceOf(msg.sender);
        venueTokenInAtRun = IERC20(tokenIn).balanceOf(venue);
        if (produce != 0) {
            ERC20Mock(tokenIn).mint(msg.sender, produce);
        }
    }
}

/// @dev A minimal Pot-like host: answers `inFlightEngine()` (the Router reads the engine a flash
///      program runs in through `IPot(address(this))`) and delegatecalls every other selector — the
///      swap entrypoints and the venue callbacks — to the Router, as {Pot}'s fallback does.
///
///      The real Pot answers that getter from transient state armed by {Pot.cook}. These suites enter
///      the Router directly rather than through a cook, so the host answers from a plain field: the
///      value the Router would read mid-cook, and the suite stays about the Router rather than the
///      Pot's plumbing. `test/kitchen/KitchenFlashFragment.t.sol` drives the real Pot and engine.
contract FlashPot {
    address public inFlightEngine;
    address internal immutable ROUTER;

    constructor(
        address router_,
        address engine_
    ) {
        ROUTER = router_;
        inFlightEngine = engine_;
    }

    /// @dev What a nested cook does to the real Pot's answer: name another engine while it runs.
    function setInFlightEngine(
        address engine_
    ) external {
        inFlightEngine = engine_;
    }

    receive() external payable { }

    fallback() external payable {
        address impl = ROUTER;
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), impl, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}

/// @dev Makes a call on a venue's behalf and bubbles the result, so the callback's `msg.sender` is
///      not the venue the Router is driving.
contract Interloper {
    function poke(
        address target,
        bytes calldata data
    ) external returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        return ret;
    }
}

/// @dev A venue that has an {Interloper} make the callback while its swap, unlock or lock is in
///      flight. The V3 and Maverick callbacks are preset; unlock and lock forward their own payload
///      under the matching callback name, exactly as a real manager would, but from the wrong address.
contract SpoofingVenue {
    Interloper public immutable interloper;
    bytes internal presetCallback;

    constructor() {
        interloper = new Interloper();
    }

    function setCallback(
        bytes calldata data
    ) external {
        presetCallback = data;
    }

    fallback(
        bytes calldata input
    ) external returns (bytes memory) {
        bytes memory callback = presetCallback;
        if (msg.sig == IPoolManager.unlock.selector) {
            callback = abi.encodeCall(IUnlockCallback.unlockCallback, (abi.decode(input[4:], (bytes))));
        } else if (msg.sig == IVault.lock.selector) {
            callback = abi.encodeCall(ILockCallback.lockAcquired, (abi.decode(input[4:], (bytes))));
        }
        return interloper.poke(msg.sender, callback);
    }
}

/// @dev The misbehaviour knobs the three venue mocks share, by the same signatures.
interface IVenueKnobs {
    function setSkipCallback(
        bool skip
    ) external;

    function setExtraCallbacks(
        uint8 count
    ) external;

    function setTamperedData(
        bytes calldata data
    ) external;
}

// =============================================================================
//  The suite
// =============================================================================

/// @title Router flash
/// @notice {Router.flash} on every venue family — the V3 family under all six callback names,
///         Maverick V2, Uniswap V4, PancakeSwap Infinity CL and Bin:
///           - the program runs once, inside the venue's callback, after the venue is authenticated
///             and its deltas are checked to be an exact input, after its output has landed and
///             before it is paid; what it produces pays the venue, and the surplus stays in the Pot.
///             One that produces too little reverts the swap.
///           - {flash} decodes `swap` itself, and holds it to the entrypoint's own bounds and
///             arguments.
///           - it runs only if the bytes the venue hands back, the venue and the engine in flight
///             hash to what {flash} armed with its venue and engine ({CallbackMismatch} otherwise),
///             and {flash} reverts {CallbackNotRun} if no callback ran it — a venue that never
///             called back, a zero swap, a Maverick swap that filled nothing — so a flash leg
///             cannot be skipped silently.
///           - the armed hash is cleared before the program runs: a second callback cannot run it
///             again, and nothing armed survives the flash, whether it succeeded or failed.
///           - `swap` must be one of the five swap entrypoints ({UnknownSwap}), the program must be
///             non-empty ({EmptyProgram}), only the Pot may call it, and a program may itself flash.
///           - it runs in the host's in-flight engine, and with none in flight it is refused
///             ({CallbackNotRun}) rather than counted as run.
/// @dev The host is a {FlashPot}; its engine a {CallRuntime}, so a program is a list of calls the
///      host makes — enough to mint the owed input, record what it saw ({FragmentProbe}), or re-enter
///      the host's own {flash}. These are unit tests of the Router, not of the engine.
contract RouterFlashTest is Test {
    enum Family {
        V3,
        Maverick,
        V4,
        InfinityCL,
        InfinityBin
    }

    uint256 internal constant RATE = 3000e18; // 1 tokenA = 3000 tokenB
    uint256 internal constant OWED = 1e18; // tokenA a venue is paid for one swap
    uint256 internal constant BORROWED = 3000e18; // tokenB it hands out first
    uint256 internal constant SEED = 1_000_000e18;
    address internal constant SINK = address(0x5111C);

    Router internal router;
    FlashPot internal host;
    FlashPot internal markerHost;
    FragmentProbe internal probe;

    address internal tokenA; // token0 — the input every flash owes
    address internal tokenB; // token1 — the output every venue hands out

    MockV3Pool internal v3;
    MockV3Pool internal v3b;
    MockMaverickV2Pool internal mav;
    MockMaverickV2Pool internal mavb;
    MockV4PoolManager internal v4;
    MockV4PoolManager internal v4b;
    MockInfinityVault internal inf;
    MockInfinityVault internal infb;

    /// @dev The name every V3 venue in the suite currently calls back under.
    bytes4 internal v3Name = Router.uniswapV3SwapCallback.selector;

    function setUp() public {
        ERC20Mock first = new ERC20Mock();
        ERC20Mock second = new ERC20Mock();
        (tokenA, tokenB) =
            address(first) < address(second) ? (address(first), address(second)) : (address(second), address(first));

        router = new Router();
        host = new FlashPot(address(router), address(new CallRuntime()));
        markerHost = new FlashPot(address(router), address(new MarkerRuntime()));
        probe = new FragmentProbe();

        v3 = MockV3Pool(_fresh(Family.V3));
        v3b = MockV3Pool(_fresh(Family.V3));
        mav = MockMaverickV2Pool(_fresh(Family.Maverick));
        mavb = MockMaverickV2Pool(_fresh(Family.Maverick));
        v4 = MockV4PoolManager(payable(_fresh(Family.V4)));
        v4b = MockV4PoolManager(payable(_fresh(Family.V4)));
        inf = MockInfinityVault(payable(_fresh(Family.InfinityCL)));
        infb = MockInfinityVault(payable(_fresh(Family.InfinityCL)));
    }

    // =========================================================================
    //  The program pays the venue, and the surplus stays
    // =========================================================================

    /// @notice The flash primitive itself: the host holds no tokenA at all, so the only tokenA the
    ///         venue can be paid from is what the program produced inside the callback.
    function test_v3_settlesWithTheSurplusInThePot_underEveryName() public {
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            _setName(names[i]);
            _assertSettles(Family.V3);
        }
    }

    function test_maverick_settlesWithTheSurplusInThePot() public {
        _assertSettles(Family.Maverick);
    }

    function test_v4_settlesWithTheSurplusInThePot() public {
        _assertSettles(Family.V4);
    }

    function test_infinityCL_settlesWithTheSurplusInThePot() public {
        _assertSettles(Family.InfinityCL);
    }

    function test_infinityBin_settlesWithTheSurplusInThePot() public {
        _assertSettles(Family.InfinityBin);
    }

    // =========================================================================
    //  A program that produces too little reverts the swap
    // =========================================================================

    /// @notice One wei short. The revert is the payment's own transfer out of the host, for exactly
    ///         the owed amount, which is what shows the venue is paid from the host's balance and the
    ///         borrowed output does not survive a failed repayment.
    function test_v3_underProductionReverts_underEveryName() public {
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            _setName(names[i]);
            _assertUnderProductionReverts(Family.V3);
        }
    }

    function test_maverick_underProductionReverts() public {
        _assertUnderProductionReverts(Family.Maverick);
    }

    function test_v4_underProductionReverts() public {
        _assertUnderProductionReverts(Family.V4);
    }

    function test_infinityCL_underProductionReverts() public {
        _assertUnderProductionReverts(Family.InfinityCL);
    }

    function test_infinityBin_underProductionReverts() public {
        _assertUnderProductionReverts(Family.InfinityBin);
    }

    // =========================================================================
    //  It runs between the venue's output and its payment
    // =========================================================================

    /// @notice What makes a flash a flash: by the time the program runs, the venue's output is in the
    ///         host (so the program can spend it) and the venue has not been paid (so the program can
    ///         produce the payment). It runs once, as the host.
    function test_v3_runsAfterTheOutputAndBeforeThePayment_underEveryName() public {
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            _setName(names[i]);
            _assertRunsBetweenOutputAndPayment(Family.V3);
        }
    }

    function test_maverick_runsAfterTheOutputAndBeforeThePayment() public {
        _assertRunsBetweenOutputAndPayment(Family.Maverick);
    }

    function test_v4_runsAfterTheOutputAndBeforeThePayment() public {
        _assertRunsBetweenOutputAndPayment(Family.V4);
    }

    function test_infinityCL_runsAfterTheOutputAndBeforeThePayment() public {
        _assertRunsBetweenOutputAndPayment(Family.InfinityCL);
    }

    function test_infinityBin_runsAfterTheOutputAndBeforeThePayment() public {
        _assertRunsBetweenOutputAndPayment(Family.InfinityBin);
    }

    // =========================================================================
    //  It runs only after the callback is authenticated
    // =========================================================================

    /// @notice A third party calling back while the swap is in flight, handing back the armed program
    ///         itself: the program runs AS THE POT, so running it for an unauthenticated caller would
    ///         hand that caller the Pot. The host's engine reverts {MarkerRuntime.FragmentRan} for any
    ///         program, so the refusal winning shows authentication came first.
    function test_v3_isRefusedBeforeItRuns_forAForeignCaller_underEveryName() public {
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            _setName(names[i]);
            _assertRefusedBeforeItRuns(Family.V3);
        }
    }

    function test_maverick_isRefusedBeforeItRuns_forAForeignCaller() public {
        _assertRefusedBeforeItRuns(Family.Maverick);
    }

    function test_v4_isRefusedBeforeItRuns_forAForeignCaller() public {
        _assertRefusedBeforeItRuns(Family.V4);
    }

    function test_infinityCL_isRefusedBeforeItRuns_forAForeignCaller() public {
        _assertRefusedBeforeItRuns(Family.InfinityCL);
    }

    function test_infinityBin_isRefusedBeforeItRuns_forAForeignCaller() public {
        _assertRefusedBeforeItRuns(Family.InfinityBin);
    }

    // =========================================================================
    //  It runs only for a venue asking for an exact input
    // =========================================================================

    /// @notice A venue whose deltas are not an exact input — paid on its output lane, more input than
    ///         `amountIn`, input owed TO the Pot, a negative output lane — is refused BEFORE the
    ///         program runs, not merely before it is paid: the program runs as the Pot, and a refused
    ///         swap should not get to run it. The host's engine reverts {MarkerRuntime.FragmentRan}
    ///         for any program, so the guard's error winning shows the order.
    function test_v3_aMalformedAskIsRefusedBeforeTheProgramRuns_underEveryName() public {
        bytes4[6] memory names = _names();
        bytes memory swap = _swapCallFor(Family.V3, address(v3), OWED, address(markerHost));
        for (uint256 i = 0; i < names.length; i++) {
            _setName(names[i]);

            v3.setOutputLaneAsk(int256(BORROWED) + 1);
            (bool ok, bytes memory ret) = _flash(markerHost, hex"01", swap);
            assertFalse(ok);
            assertEq(
                ret,
                abi.encodeWithSelector(Router.SettleDeltasNotExactInput.selector, int256(OWED), int256(1)),
                "an output-lane ask is refused before the program"
            );
            v3.setOutputLaneAsk(0);

            v3.setInputAdjustment(1);
            (ok, ret) = _flash(markerHost, hex"01", swap);
            assertFalse(ok);
            assertEq(
                ret,
                abi.encodeWithSelector(Router.InputExceedsAuthorized.selector, OWED + 1, OWED),
                "an inflated input is refused before the program"
            );
            v3.setInputAdjustment(0);
        }
    }

    function test_maverick_anInflatedAskIsRefusedBeforeTheProgramRuns() public {
        mav.setInputSurcharge(1);
        (bool ok, bytes memory ret) =
            _flash(markerHost, hex"01", _swapCallFor(Family.Maverick, address(mav), OWED, address(markerHost)));
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.InputExceedsAuthorized.selector, OWED + 1, OWED));
    }

    function test_v4_aMalformedAskIsRefusedBeforeTheProgramRuns() public {
        _assertFlashAccountingAskRefusedFirst(Family.V4);
    }

    function test_infinityCL_aMalformedAskIsRefusedBeforeTheProgramRuns() public {
        _assertFlashAccountingAskRefusedFirst(Family.InfinityCL);
    }

    function test_infinityBin_aMalformedAskIsRefusedBeforeTheProgramRuns() public {
        _assertFlashAccountingAskRefusedFirst(Family.InfinityBin);
    }

    // =========================================================================
    //  The venue cannot substitute the program
    // =========================================================================

    /// @notice The program travels through the venue, and the venue is not trusted with it: one that
    ///         hands back a different program, or none, is refused rather than run or skipped. For V3
    ///         and Maverick that is the callback's `data`; for V4 and Infinity, the payload (the
    ///         entry's own calldata) re-wrapped around another program, or stripped to the bare swap.
    function test_v3_aSubstitutedProgramIsRefused_underEveryName() public {
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            _setName(names[i]);
            _assertSubstitutionRefused(Family.V3);
        }
    }

    function test_maverick_aSubstitutedProgramIsRefused() public {
        _assertSubstitutionRefused(Family.Maverick);
    }

    function test_v4_aSubstitutedProgramIsRefused() public {
        _assertSubstitutionRefused(Family.V4);
    }

    function test_infinityCL_aSubstitutedProgramIsRefused() public {
        _assertSubstitutionRefused(Family.InfinityCL);
    }

    function test_infinityBin_aSubstitutedProgramIsRefused() public {
        _assertSubstitutionRefused(Family.InfinityBin);
    }

    // =========================================================================
    //  The program runs only on the engine that armed it
    // =========================================================================

    /// @notice {flash} binds the engine in flight when it arms. A callback reached while the host
    ///         names another engine is refused before any engine is called: the other engine is a
    ///         {MarkerRuntime}, which would revert {FragmentRan} had it been handed the program.
    function test_v3_aCallbackWhileAnotherEngineIsInFlight_isRefused() public {
        _sweep();
        MockV3Pool venue = MockV3Pool(_fresh(Family.V3));
        venue.setBeforeCallback(
            address(host), abi.encodeCall(FlashPot.setInFlightEngine, (address(new MarkerRuntime())))
        );
        uint256 venueInBefore = IERC20(tokenA).balanceOf(address(venue));
        uint256 runsBefore = probe.runs();

        (bool ok, bytes memory ret) =
            _flash(host, _probeFragment(2 * OWED, address(venue)), _swapCall(Family.V3, address(venue), OWED));

        assertFalse(ok, "a callback on another engine must not run the program");
        assertEq(ret, abi.encodeWithSelector(Router.CallbackMismatch.selector), "refused before any engine ran");
        assertEq(probe.runs(), runsBefore, "the program did not run");
        assertEq(IERC20(tokenA).balanceOf(address(venue)), venueInBefore, "and the venue was not paid");
    }

    /// @notice The control: the same venue, setting the engine at the same point to the one that
    ///         armed the flash, settles it. The refusal above is the engine's, not the hook's.
    function test_v3_aCallbackOnTheArmingEngine_runs() public {
        _sweep();
        MockV3Pool venue = MockV3Pool(_fresh(Family.V3));
        venue.setBeforeCallback(address(host), abi.encodeCall(FlashPot.setInFlightEngine, (host.inFlightEngine())));
        uint256 runsBefore = probe.runs();

        (bool ok,) = _flash(host, _probeFragment(2 * OWED, address(venue)), _swapCall(Family.V3, address(venue), OWED));

        assertTrue(ok, "the program runs on the engine that armed it");
        assertEq(probe.runs(), runsBefore + 1, "once");
        assertEq(IERC20(tokenA).balanceOf(address(host)), OWED, "and the surplus stays in the host");
    }

    // =========================================================================
    //  A flash whose program never ran fails
    // =========================================================================

    /// @notice A venue that hands out its output and never calls back would otherwise leave the swap
    ///         "done" with the program skipped — a repay leg silently dropped.
    function test_v3_aVenueThatNeverCallsBack_revertsCallbackNotRun() public {
        _assertNotRunWithoutACallback(Family.V3);
    }

    function test_maverick_aVenueThatNeverCallsBack_revertsCallbackNotRun() public {
        _assertNotRunWithoutACallback(Family.Maverick);
    }

    function test_v4_aVenueThatNeverCallsBack_revertsCallbackNotRun() public {
        _assertNotRunWithoutACallback(Family.V4);
    }

    function test_infinityCL_aVenueThatNeverCallsBack_revertsCallbackNotRun() public {
        _assertNotRunWithoutACallback(Family.InfinityCL);
    }

    function test_infinityBin_aVenueThatNeverCallsBack_revertsCallbackNotRun() public {
        _assertNotRunWithoutACallback(Family.InfinityBin);
    }

    /// @notice Maverick's own way of not calling back: nothing in range fills nothing and returns
    ///         `(0, 0)`. A plain swap takes that quietly; a flash leg must not.
    function test_maverick_aSwapThatFillsNothing_revertsCallbackNotRun() public {
        MockMaverickV2Pool empty = MockMaverickV2Pool(_fresh(Family.Maverick));
        empty.setNoLiquidity(true);
        (bool ok, bytes memory ret) =
            _flash(host, _probeFragment(2 * OWED, address(empty)), _swapCall(Family.Maverick, address(empty), OWED));
        assertFalse(ok, "a flash leg that filled nothing must not pass");
        assertEq(ret, abi.encodeWithSelector(Router.CallbackNotRun.selector));
    }

    /// @notice A zero swap returns `(0, 0)` without touching the venue, which for a flash means the
    ///         program never ran: refused, and the venue was still never called.
    function test_aZeroSwap_revertsCallbackNotRun_onEveryFamily() public {
        for (uint256 f = 0; f <= uint256(Family.InfinityBin); f++) {
            Family family = Family(f);
            // Bin on the second Vault: a counted expectation can be set once per venue.
            address venue = family == Family.InfinityBin ? _second(family) : _venue(family);
            vm.expectCall(venue, abi.encodeWithSelector(_entrySelector(family)), 0);
            (bool ok, bytes memory ret) = _flash(host, _probeFragment(2 * OWED, venue), _swapCall(family, venue, 0));
            assertFalse(ok, "a zero flash leg must not pass");
            assertEq(ret, abi.encodeWithSelector(Router.CallbackNotRun.selector));
        }
    }

    // =========================================================================
    //  The program runs at most once
    // =========================================================================

    /// @notice A venue that calls back a second time. Every family refuses the second callback
    ///         outright: the V3 and Maverick gates and the V4 and Infinity records are all consumed by
    ///         the first, before anything runs. So the program cannot run again, and no second
    ///         payment is made even though the host holds float for one.
    function test_v3_theProgramCannotRunTwice_underEveryName() public {
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            _setName(names[i]);
            _assertRunsAtMostOnce(Family.V3);
        }
    }

    function test_maverick_theProgramCannotRunTwice() public {
        _assertRunsAtMostOnce(Family.Maverick);
    }

    function test_v4_theProgramCannotRunTwice() public {
        _assertRunsAtMostOnce(Family.V4);
    }

    function test_infinityCL_theProgramCannotRunTwice() public {
        _assertRunsAtMostOnce(Family.InfinityCL);
    }

    function test_infinityBin_theProgramCannotRunTwice() public {
        _assertRunsAtMostOnce(Family.InfinityBin);
    }

    // =========================================================================
    //  Nothing armed survives the flash
    // =========================================================================

    /// @notice After a successful flash, a plain swap in the same transaction whose venue hands back
    ///         the very same program does not run it. Transient storage outlives the call, so it is
    ///         the clear before the program ran that stands between the two.
    function test_v3_theArmedHashIsClearedAfterASuccessfulFlash_underEveryName() public {
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            _setName(names[i]);
            _assertClearedAfterSuccess(Family.V3);
        }
    }

    function test_maverick_theArmedHashIsClearedAfterASuccessfulFlash() public {
        _assertClearedAfterSuccess(Family.Maverick);
    }

    function test_v4_theArmedHashIsClearedAfterASuccessfulFlash() public {
        _assertClearedAfterSuccess(Family.V4);
    }

    function test_infinityCL_theArmedHashIsClearedAfterASuccessfulFlash() public {
        _assertClearedAfterSuccess(Family.InfinityCL);
    }

    function test_infinityBin_theArmedHashIsClearedAfterASuccessfulFlash() public {
        _assertClearedAfterSuccess(Family.InfinityBin);
    }

    /// @notice And after a FAILED one: a program caught failing with {CallbackNotRun} (a cooked
    ///         program can catch a failed call and carry on) leaves nothing armed for a later plain
    ///         swap whose venue hands back the same program.
    function test_v3_aFailedFlashLeavesNothingArmed() public {
        _assertFailedFlashLeavesNothingArmed(Family.V3);
    }

    function test_maverick_aFailedFlashLeavesNothingArmed() public {
        _assertFailedFlashLeavesNothingArmed(Family.Maverick);
    }

    function test_v4_aFailedFlashLeavesNothingArmed() public {
        _assertFailedFlashLeavesNothingArmed(Family.V4);
    }

    function test_infinityCL_aFailedFlashLeavesNothingArmed() public {
        _assertFailedFlashLeavesNothingArmed(Family.InfinityCL);
    }

    function test_infinityBin_aFailedFlashLeavesNothingArmed() public {
        _assertFailedFlashLeavesNothingArmed(Family.InfinityBin);
    }

    // =========================================================================
    //  A program may flash
    // =========================================================================

    /// @notice A program that runs a second flash on another venue of the same family, the case that
    ///         overwrites the most shared transient state: the inner swap re-arms the hash, rewrites
    ///         and clears the family's context, and re-enters the same callback. Both venues are paid
    ///         in full and the outer flash returns its own swap's amounts.
    function test_v3_aProgramMayFlash_underEveryName() public {
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            _setName(names[i]);
            _assertNestedFlash(Family.V3);
        }
    }

    function test_maverick_aProgramMayFlash() public {
        _assertNestedFlash(Family.Maverick);
    }

    function test_v4_aProgramMayFlash() public {
        _assertNestedFlash(Family.V4);
    }

    function test_infinityCL_aProgramMayFlash() public {
        _assertNestedFlash(Family.InfinityCL);
    }

    function test_infinityBin_aProgramMayFlash() public {
        _assertNestedFlash(Family.InfinityBin);
    }

    // =========================================================================
    //  What flash accepts
    // =========================================================================

    /// @notice An empty program cannot be told apart from "no program" by the venue's data, so it is
    ///         refused up front, before any venue is touched.
    function test_anEmptyProgram_isRefusedBeforeTheVenue() public {
        for (uint256 f = 0; f <= uint256(Family.InfinityBin); f++) {
            Family family = Family(f);
            // Bin on the second Vault: a counted expectation can be set once per venue.
            address venue = family == Family.InfinityBin ? _second(family) : _venue(family);
            vm.expectCall(venue, abi.encodeWithSelector(_entrySelector(family)), 0);
            (bool ok, bytes memory ret) = _flash(host, "", _swapCall(family, venue, OWED));
            assertFalse(ok);
            assertEq(ret, abi.encodeWithSelector(Router.EmptyProgram.selector));
        }
    }

    /// @notice `swap` is dispatched, not re-entered, so anything but the five swap entrypoints is
    ///         refused by name: a flash wrapping a flash, and every callback selector — calling those
    ///         as the Pot would reach a handler with no swap in flight.
    function test_aSwapThatIsNotASwapEntrypoint_revertsUnknownSwap() public {
        bytes memory program = _probeFragment(2 * OWED, address(v3));
        bytes memory inner = _swapCall(Family.V3, address(v3), OWED);
        bytes4[10] memory selectors = [
            IRouter.flash.selector,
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
        for (uint256 i = 0; i < selectors.length; i++) {
            bytes memory swap = i == 0
                ? abi.encodeCall(IRouter.flash, (program, inner))
                : abi.encodePacked(selectors[i], abi.encode(int256(1), int256(-1), bytes("")));
            (bool ok, bytes memory ret) = _flash(host, program, swap);
            assertFalse(ok);
            assertEq(ret, abi.encodeWithSelector(Router.UnknownSwap.selector, selectors[i]));
        }
    }

    /// @notice The generation-3 unified `swap(SwapParams)` is not a generation-4 swap, so a program
    ///         ported by selector alone is refused by name rather than misdecoded.
    function test_aGeneration3Swap_revertsUnknownSwap() public {
        bytes4 gen3Swap = 0x719b4468;
        (bool ok, bytes memory ret) = _flash(host, hex"01", abi.encodePacked(gen3Swap, uint256(0)));
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.UnknownSwap.selector, gen3Swap));
    }

    /// @notice A `swap` too short to hold a selector cannot name an entrypoint. `bytes4` zero-pads
    ///         it rather than reverting, so the padded value is refused by name as no entrypoint.
    function test_aSwapShorterThanASelector_reverts() public {
        vm.expectCall(address(v3), abi.encodeWithSelector(IUniswapV3Pool.swap.selector), 0);
        (bool ok, bytes memory ret) = _flash(host, hex"01", hex"cc58aa");
        assertFalse(ok, "a three-byte swap must not dispatch");
        assertEq(ret, abi.encodeWithSelector(Router.UnknownSwap.selector, bytes4(0xcc58aa00)), "named as no swap");
    }

    /// @notice {flash} decodes `swap` itself rather than re-entering the entrypoint, so the bounds
    ///         each entrypoint enforces must hold on this path too: past `int256` max for V3, V4 and
    ///         CL, past `int128` max for Bin, the flash reverts {AmountInTooLarge} before any venue.
    function test_aFlashPastTheVenuesSignedRange_revertsAmountInTooLarge() public {
        Family[4] memory families = [Family.V3, Family.V4, Family.InfinityCL, Family.InfinityBin];
        for (uint256 i = 0; i < families.length; i++) {
            uint256 tooLarge = families[i] == Family.InfinityBin
                ? uint256(uint128(type(int128).max)) + 1
                : uint256(type(int256).max) + 1;
            address venue = _venue(families[i]);
            (bool ok, bytes memory ret) =
                _flash(host, _probeFragment(2 * OWED, venue), _swapCall(families[i], venue, tooLarge));
            assertFalse(ok);
            assertEq(ret, abi.encodeWithSelector(Router.AmountInTooLarge.selector, tooLarge));
        }
    }

    /// @notice And it forwards what the program wrote: the price or tick limit, the amount and the
    ///         recipient reach the venue exactly as a plain swap's would. A limit the flash path
    ///         dropped would fill past the program's price.
    function test_aFlashForwardsTheSwapsArgumentsUnchanged() public {
        uint160 limit = uint160(1 << 96);
        int32 tick = -7;

        v3.setRecording(true);
        bytes memory swap = abi.encodeCall(IRouter.swapV3, (address(v3), tokenA, true, OWED, limit, address(host)));
        (bool ok, bytes memory ret) = _flash(host, _probeFragment(2 * OWED, address(v3)), swap);
        assertTrue(ok, string(ret));
        assertEq(v3.lastSqrtPriceLimitX96(), limit, "V3 limit");
        assertEq(v3.lastAmountSpecified(), int256(OWED), "V3 exact input");
        assertEq(v3.lastRecipient(), address(host), "V3 recipient");

        mav.setRecording(true);
        swap = abi.encodeCall(IRouter.swapMaverickV2, (address(mav), tokenA, true, OWED, tick, address(host)));
        (ok, ret) = _flash(host, _probeFragment(2 * OWED, address(mav)), swap);
        assertTrue(ok, string(ret));
        assertEq(mav.lastTickLimit(), tick, "Maverick tick limit");
        assertEq(mav.lastAmount(), OWED, "Maverick exact input");

        v4.setRecording(true);
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(tokenA),
            currency1: Currency.wrap(tokenB),
            fee: 500,
            tickSpacing: 10,
            hooks: address(0)
        });
        swap = abi.encodeCall(
            IRouter.swapV4, (address(v4), key, Currency.unwrap(key.currency0), true, OWED, limit, address(host))
        );
        (ok, ret) = _flash(host, _probeFragment(2 * OWED, address(v4)), swap);
        assertTrue(ok, string(ret));
        assertEq(v4.lastSqrtPriceLimitX96(), limit, "V4 limit");
        assertEq(v4.lastAmountSpecified(), -int256(OWED), "V4 exact input");

        inf.setRecording(true);
        InfinityPoolKey memory infKey = InfinityPoolKey({
            currency0: Currency.wrap(tokenA),
            currency1: Currency.wrap(tokenB),
            hooks: address(0),
            poolManager: address(inf),
            fee: 500,
            parameters: bytes32(uint256(10) << 16)
        });
        swap = abi.encodeCall(
            IRouter.swapInfinityCL,
            (address(inf), infKey, Currency.unwrap(infKey.currency0), true, OWED, limit, address(host))
        );
        (ok, ret) = _flash(host, _probeFragment(2 * OWED, address(inf)), swap);
        assertTrue(ok, string(ret));
        assertEq(inf.lastSqrtPriceLimitX96(), limit, "CL limit");
        assertEq(inf.lastAmountSpecified(), -int256(OWED), "CL exact input");
    }

    /// @notice Only the Pot may flash: through the host from outside, and on the bare Router.
    function test_flash_isOnlySelf() public {
        bytes memory program = _probeFragment(2 * OWED, address(v3));
        bytes memory swap = _swapCall(Family.V3, address(v3), OWED);

        vm.expectRevert(Router.UnauthorizedCaller.selector);
        IRouter(address(host)).flash(program, swap);

        vm.expectRevert(Router.UnauthorizedCaller.selector);
        router.flash(program, swap);
    }

    /// @notice The program runs in the host's in-flight engine — the engine the cook named, which is a
    ///         `cook` argument rather than a constant. A host on the marker engine sees its marker.
    function test_theProgramRunsInTheHostsInFlightEngine() public {
        for (uint256 f = 0; f <= uint256(Family.InfinityBin); f++) {
            Family family = Family(f);
            address venue = _venue(family);
            (bool ok, bytes memory ret) =
                _flash(markerHost, hex"01", _swapCallFor(family, venue, OWED, address(markerHost)));
            assertFalse(ok);
            assertEq(ret, abi.encodeWithSelector(MarkerRuntime.FragmentRan.selector), "the host's engine ran it");
        }
    }

    /// @notice A host that is not mid-cook has no engine, and a delegatecall to the zero address
    ///         SUCCEEDS having run nothing — so without a refusal the venue would be paid out of the
    ///         Pot's float as though the program had run. Each host holds exactly that float, so only
    ///         the refusal stops it: on every family, on a bare host whose getter answers zero and on
    ///         a real Pot outside a cook.
    function test_noEngineInFlight_revertsCallbackNotRun_andTheVenueIsNotPaid() public {
        FlashPot engineless = new FlashPot(address(router), address(0));
        Pot pot = PotFixture.deploy(address(this), address(router));
        assertEq(pot.inFlightEngine(), address(0), "precondition: a Pot outside a cook has no engine");
        address[2] memory hosts = [address(engineless), address(pot)];

        for (uint256 h = 0; h < hosts.length; h++) {
            for (uint256 f = 0; f <= uint256(Family.InfinityBin); f++) {
                Family family = Family(f);
                address venue = _venue(family);
                ERC20Mock(tokenA).mint(hosts[h], OWED);
                uint256 venueInBefore = IERC20(tokenA).balanceOf(venue);

                vm.prank(hosts[h]);
                (bool ok, bytes memory ret) = hosts[h].call(
                    abi.encodeCall(IRouter.flash, (hex"01", _swapCallFor(family, venue, OWED, hosts[h])))
                );
                assertFalse(ok, "a program with no engine to run in must not count as run");
                assertEq(ret, abi.encodeWithSelector(Router.CallbackNotRun.selector));
                assertEq(IERC20(tokenA).balanceOf(venue), venueInBefore, "the venue is not paid");
            }
        }
    }

    // =========================================================================
    //  Assertions
    // =========================================================================

    function _assertSettles(
        Family f
    ) internal {
        _sweep();
        address venue = _venue(f);
        uint256 venueInBefore = IERC20(tokenA).balanceOf(venue);
        uint256 produced = 2 * OWED;

        (bool ok, bytes memory ret) = _flash(host, _probeFragment(produced, venue), _swapCall(f, venue, OWED));
        assertTrue(ok, string(ret));

        (uint256 amountInUsed, uint256 amountOut) = abi.decode(ret, (uint256, uint256));
        assertEq(amountInUsed, OWED, "flash returns its swap's input");
        assertEq(amountOut, BORROWED, "and its swap's output");
        assertEq(IERC20(tokenA).balanceOf(venue), venueInBefore + OWED, "the venue is paid the exact input");
        assertEq(IERC20(tokenA).balanceOf(address(host)), produced - OWED, "the surplus stays in the Pot");
        assertEq(IERC20(tokenB).balanceOf(address(host)), BORROWED, "with the output");
    }

    function _assertUnderProductionReverts(
        Family f
    ) internal {
        _sweep();
        address venue = _venue(f);
        uint256 venueInBefore = IERC20(tokenA).balanceOf(venue);

        (bool ok, bytes memory ret) = _flash(host, _probeFragment(OWED - 1, venue), _swapCall(f, venue, OWED));
        assertFalse(ok, "an under-producing program must fail the swap");
        assertEq(
            ret,
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, address(host), OWED - 1, OWED),
            "refused by the payment out of the Pot"
        );
        assertEq(IERC20(tokenB).balanceOf(address(host)), 0, "the borrowed output rolled back");
        assertEq(IERC20(tokenA).balanceOf(venue), venueInBefore, "and nothing was paid");
    }

    function _assertRunsBetweenOutputAndPayment(
        Family f
    ) internal {
        _sweep();
        address venue = _venue(f);
        uint256 venueInBefore = IERC20(tokenA).balanceOf(venue);
        uint256 runsBefore = probe.runs();

        (bool ok, bytes memory ret) = _flash(host, _probeFragment(OWED, venue), _swapCall(f, venue, OWED));
        assertTrue(ok, string(ret));

        assertEq(probe.runs(), runsBefore + 1, "the program ran exactly once");
        assertEq(probe.caller(), address(host), "as the Pot: delegatecalled into its engine");
        assertEq(probe.callerTokenOutAtRun(), BORROWED, "after the venue's output landed");
        assertEq(probe.venueTokenInAtRun(), venueInBefore, "before the venue was paid");
    }

    function _assertRefusedBeforeItRuns(
        Family f
    ) internal {
        SpoofingVenue spoof = new SpoofingVenue();
        bytes memory program = hex"c0ffee";
        if (f == Family.V3) {
            spoof.setCallback(abi.encodeWithSelector(v3Name, int256(OWED), -int256(BORROWED), program));
        } else if (f == Family.Maverick) {
            spoof.setCallback(
                abi.encodeCall(
                    IMaverickV2SwapCallback.maverickV2SwapCallback, (IERC20(tokenA), OWED, BORROWED, program)
                )
            );
        }
        (bool ok, bytes memory ret) =
            _flash(markerHost, program, _swapCallFor(f, address(spoof), OWED, address(markerHost)));
        assertFalse(ok, "a foreign caller must not run the program");
        assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector), "refused before it ran");
    }

    function _assertFlashAccountingAskRefusedFirst(
        Family f
    ) internal {
        MockFlashAccounting venue = MockFlashAccounting(payable(_venue(f)));
        bytes memory swap = _swapCallFor(f, address(venue), OWED, address(markerHost));

        venue.setHookOutputTake(BORROWED + 5);
        (bool ok, bytes memory ret) = _flash(markerHost, hex"01", swap);
        assertFalse(ok);
        assertEq(
            ret,
            abi.encodeWithSelector(Router.SettleDeltasNotExactInput.selector, -int256(OWED), int256(-5)),
            "a negative output lane is refused before the program"
        );
        venue.setHookOutputTake(0);

        venue.setHookInputCharge(1);
        (ok, ret) = _flash(markerHost, hex"01", swap);
        assertFalse(ok);
        assertEq(
            ret,
            abi.encodeWithSelector(Router.InputExceedsAuthorized.selector, OWED + 1, OWED),
            "input owed beyond amountIn is refused before the program"
        );
        venue.setHookInputCharge(0);

        venue.setReportOwedInput(true);
        (ok, ret) = _flash(markerHost, hex"01", swap);
        assertFalse(ok);
        assertEq(
            ret,
            abi.encodeWithSelector(Router.SettleDeltasNotExactInput.selector, int256(1), int256(BORROWED)),
            "input owed to the Pot is refused before the program"
        );
    }

    function _assertSubstitutionRefused(
        Family f
    ) internal {
        address venue = _fresh(f);
        bytes memory program = _probeFragment(2 * OWED, venue);
        bytes memory swap = _swapCall(f, venue, OWED);

        IVenueKnobs(venue).setTamperedData(_handedBack(f, swap, _probeFragment(3 * OWED, venue)));
        (bool ok, bytes memory ret) = _flash(host, program, swap);
        assertFalse(ok, "another program must not run");
        assertEq(ret, abi.encodeWithSelector(Router.CallbackMismatch.selector));

        IVenueKnobs(venue).setTamperedData(f == Family.V3 || f == Family.Maverick ? bytes("") : swap);
        (ok, ret) = _flash(host, program, swap);
        assertFalse(ok, "a stripped program must not be skipped");
        assertEq(ret, abi.encodeWithSelector(Router.CallbackMismatch.selector));
    }

    function _assertNotRunWithoutACallback(
        Family f
    ) internal {
        address venue = _fresh(f);
        IVenueKnobs(venue).setSkipCallback(true);
        (bool ok, bytes memory ret) = _flash(host, _probeFragment(2 * OWED, venue), _swapCall(f, venue, OWED));
        assertFalse(ok, "a flash leg whose program never ran must not pass");
        assertEq(ret, abi.encodeWithSelector(Router.CallbackNotRun.selector));
    }

    function _assertRunsAtMostOnce(
        Family f
    ) internal {
        _sweep();
        address venue = _fresh(f);
        uint256 venueInBefore = IERC20(tokenA).balanceOf(venue);
        IVenueKnobs(venue).setExtraCallbacks(1);
        // Float for a second payment, so a refusal below is the guard's and not the balance's.
        ERC20Mock(tokenA).mint(address(host), OWED);
        uint256 runsBefore = probe.runs();

        (bool ok, bytes memory ret) = _flash(host, _probeFragment(OWED, venue), _swapCall(f, venue, OWED));
        assertFalse(ok, "the second callback must not be served");
        assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector), "refused by the spent record");
        assertEq(probe.runs(), runsBefore, "the reverted swap ran no program");
        assertEq(IERC20(tokenA).balanceOf(venue), venueInBefore, "and paid nothing");
    }

    function _assertClearedAfterSuccess(
        Family f
    ) internal {
        _sweep();
        address venue = _fresh(f);
        // Produces twice what it owes, so the surplus pays the plain swap that follows.
        bytes memory program = _probeFragment(2 * OWED, venue);
        uint256 runsBefore = probe.runs();

        (bool ok, bytes memory ret) = _flash(host, program, _swapCall(f, venue, OWED));
        assertTrue(ok, string(ret));
        assertEq(probe.runs(), runsBefore + 1);

        bytes memory plain = _swapCall(f, venue, OWED);
        IVenueKnobs(venue).setTamperedData(_handedBack(f, plain, program));
        (ok, ret) = _call(host, plain);
        assertTrue(ok, string(ret));
        assertEq(probe.runs(), runsBefore + 1, "the plain swap did not run the program again");
        assertEq(IERC20(tokenA).balanceOf(address(host)), 0, "it paid from the surplus, and nothing new was made");
    }

    function _assertFailedFlashLeavesNothingArmed(
        Family f
    ) internal {
        _sweep();
        address silent = _fresh(f);
        IVenueKnobs(silent).setSkipCallback(true);
        address venue = _fresh(f);
        bytes memory program = _probeFragment(2 * OWED, venue);
        uint256 runsBefore = probe.runs();

        (bool ok, bytes memory ret) = _flash(host, program, _swapCall(f, silent, OWED));
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.CallbackNotRun.selector));

        ERC20Mock(tokenA).mint(address(host), OWED);
        bytes memory plain = _swapCall(f, venue, OWED);
        IVenueKnobs(venue).setTamperedData(_handedBack(f, plain, program));
        (ok, ret) = _call(host, plain);
        assertTrue(ok, string(ret));
        assertEq(probe.runs(), runsBefore, "the failed flash's program ran nowhere");
        assertEq(IERC20(tokenA).balanceOf(address(host)), 0, "the plain swap paid from float");
    }

    function _assertNestedFlash(
        Family f
    ) internal {
        _sweep();
        address outer = _venue(f);
        address inner = _second(f);
        uint256 outerBefore = IERC20(tokenA).balanceOf(outer);
        uint256 innerBefore = IERC20(tokenA).balanceOf(inner);

        FragmentCall[] memory calls = new FragmentCall[](2);
        calls[0] = FragmentCall(
            address(host), abi.encodeCall(IRouter.flash, (_mintFragment(OWED), _swapCall(f, inner, OWED)))
        );
        calls[1] = FragmentCall(tokenA, abi.encodeCall(ERC20Mock.mint, (address(host), OWED)));

        (bool ok, bytes memory ret) = _flash(host, abi.encode(calls), _swapCall(f, outer, OWED));
        assertTrue(ok, string(ret));
        (uint256 amountInUsed, uint256 amountOut) = abi.decode(ret, (uint256, uint256));
        assertEq(amountInUsed, OWED, "the outer flash returns its own swap's input");
        assertEq(amountOut, BORROWED, "and output");
        assertEq(IERC20(tokenA).balanceOf(outer), outerBefore + OWED, "the outer venue is paid in full");
        assertEq(IERC20(tokenA).balanceOf(inner), innerBefore + OWED, "the inner venue is paid in full");
        assertEq(IERC20(tokenA).balanceOf(address(host)), 0);
        assertEq(IERC20(tokenB).balanceOf(address(host)), 2 * BORROWED, "both outputs reached the Pot");
    }

    // =========================================================================
    //  Helpers
    // =========================================================================

    function _names() internal pure returns (bytes4[6] memory) {
        return [
            Router.uniswapV3SwapCallback.selector,
            Router.pancakeV3SwapCallback.selector,
            Router.algebraSwapCallback.selector,
            Router.synthraV3SwapCallback.selector,
            Router.unitFlowV3SwapCallback.selector,
            Router.hyperswapV3SwapCallback.selector
        ];
    }

    function _setName(
        bytes4 name
    ) internal {
        v3Name = name;
        v3.setCallbackSelector(name);
        v3b.setCallbackSelector(name);
    }

    function _venue(
        Family f
    ) internal view returns (address) {
        if (f == Family.V3) {
            return address(v3);
        }
        if (f == Family.Maverick) {
            return address(mav);
        }
        if (f == Family.V4) {
            return address(v4);
        }
        return address(inf);
    }

    function _second(
        Family f
    ) internal view returns (address) {
        if (f == Family.V3) {
            return address(v3b);
        }
        if (f == Family.Maverick) {
            return address(mavb);
        }
        if (f == Family.V4) {
            return address(v4b);
        }
        return address(infb);
    }

    /// @dev A new, seeded venue of `f` — for a test that sets a knob the mocks cannot unset.
    function _fresh(
        Family f
    ) internal returns (address venue) {
        if (f == Family.V3) {
            MockV3Pool pool = new MockV3Pool(tokenA, tokenB, 500, RATE);
            pool.setCallbackSelector(v3Name);
            venue = address(pool);
        } else if (f == Family.Maverick) {
            venue = address(new MockMaverickV2Pool(tokenA, tokenB, RATE));
        } else if (f == Family.V4) {
            venue = address(new MockV4PoolManager(RATE));
        } else {
            venue = address(new MockInfinityVault(RATE));
        }
        ERC20Mock(tokenA).mint(venue, SEED);
        ERC20Mock(tokenB).mint(venue, SEED);
    }

    /// @dev The entry the Router calls on the venue: a pool's `swap`, a manager's `unlock`, a Vault's
    ///      `lock`.
    function _entrySelector(
        Family f
    ) internal pure returns (bytes4) {
        if (f == Family.V3) {
            return IUniswapV3Pool.swap.selector;
        }
        if (f == Family.Maverick) {
            return IMaverickV2Pool.swap.selector;
        }
        if (f == Family.V4) {
            return IPoolManager.unlock.selector;
        }
        return IVault.lock.selector;
    }

    function _swapCall(
        Family f,
        address venue,
        uint256 amountIn
    ) internal view returns (bytes memory) {
        return _swapCallFor(f, venue, amountIn, address(host));
    }

    /// @dev The plain swap of `amountIn` tokenA for tokenB on `venue`, with `self` as recipient.
    function _swapCallFor(
        Family f,
        address venue,
        uint256 amountIn,
        address self
    ) internal view returns (bytes memory) {
        if (f == Family.V3) {
            return abi.encodeCall(IRouter.swapV3, (venue, tokenA, true, amountIn, 0, self));
        }
        if (f == Family.Maverick) {
            return abi.encodeCall(IRouter.swapMaverickV2, (venue, tokenA, true, amountIn, type(int32).max, self));
        }
        if (f == Family.V4) {
            PoolKey memory key = PoolKey({
                currency0: Currency.wrap(tokenA),
                currency1: Currency.wrap(tokenB),
                fee: 500,
                tickSpacing: 10,
                hooks: address(0)
            });
            return abi.encodeCall(IRouter.swapV4, (venue, key, Currency.unwrap(key.currency0), true, amountIn, 0, self));
        }
        InfinityPoolKey memory infKey = InfinityPoolKey({
            currency0: Currency.wrap(tokenA),
            currency1: Currency.wrap(tokenB),
            hooks: address(0),
            poolManager: venue,
            fee: 500,
            parameters: bytes32(uint256(10) << 16)
        });
        if (f == Family.InfinityCL) {
            return abi.encodeCall(
                IRouter.swapInfinityCL, (venue, infKey, Currency.unwrap(infKey.currency0), true, amountIn, 0, self)
            );
        }
        return abi.encodeCall(
            IRouter.swapInfinityBin, (venue, infKey, Currency.unwrap(infKey.currency0), true, amountIn, self)
        );
    }

    /// @dev What a venue hands back to carry `program`: V3 and Maverick hand it back as the callback's
    ///      data; V4 and Infinity hand back the unlock/lock payload, a {flash} call wrapping the swap.
    function _handedBack(
        Family f,
        bytes memory swap,
        bytes memory program
    ) internal pure returns (bytes memory) {
        if (f == Family.V3 || f == Family.Maverick) {
            return program;
        }
        return abi.encodeCall(IRouter.flash, (program, swap));
    }

    /// @dev A program that has the probe record what it sees and mint `produce` tokenA into the host.
    function _probeFragment(
        uint256 produce,
        address venue
    ) internal view returns (bytes memory) {
        FragmentCall[] memory calls = new FragmentCall[](1);
        calls[0] = FragmentCall(address(probe), abi.encodeCall(FragmentProbe.run, (tokenA, produce, venue, tokenB)));
        return abi.encode(calls);
    }

    /// @dev A program that mints `amount` tokenA into the host and nothing else.
    function _mintFragment(
        uint256 amount
    ) internal view returns (bytes memory) {
        FragmentCall[] memory calls = new FragmentCall[](1);
        calls[0] = FragmentCall(tokenA, abi.encodeCall(ERC20Mock.mint, (address(host), amount)));
        return abi.encode(calls);
    }

    /// @dev Empty the host's tokens, so each loop iteration starts with no float.
    function _sweep() internal {
        uint256 a = IERC20(tokenA).balanceOf(address(host));
        uint256 b = IERC20(tokenB).balanceOf(address(host));
        vm.startPrank(address(host));
        IERC20(tokenA).transfer(SINK, a);
        IERC20(tokenB).transfer(SINK, b);
        vm.stopPrank();
    }

    function _flash(
        FlashPot on,
        bytes memory program,
        bytes memory swap
    ) internal returns (bool ok, bytes memory ret) {
        return _call(on, abi.encodeCall(IRouter.flash, (program, swap)));
    }

    /// @dev Call `on` as itself — the self-call a cooked program makes.
    function _call(
        FlashPot on,
        bytes memory data
    ) internal returns (bool ok, bytes memory ret) {
        vm.prank(address(on));
        (ok, ret) = address(on).call(data);
    }
}
