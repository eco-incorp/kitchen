// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { InfinityPoolKey } from "../../src/interfaces/IPancakeInfinity.sol";
import { IRouter, IUniswapV3SwapCallback } from "../../src/interfaces/IRouter.sol";
import { Currency, PoolKey } from "../../src/interfaces/IUniswapV4.sol";
import { PotFixture } from "../helpers/PotFixture.sol";
import { Program, StubEngine } from "../helpers/StubEngine.sol";
import { MockInfinityVault, MockV4PoolManager } from "../mocks/MockFlashAccounting.sol";
import { MockMaverickV2Pool } from "../mocks/MockMaverickV2Pool.sol";
import { MockV3Pool } from "../mocks/MockV3Pool.sol";
import { FragmentProbe, IVenueKnobs } from "../router/RouterFlash.t.sol";
import { IERC20Errors } from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import { ERC20Mock } from "@openzeppelin/contracts/mocks/token/ERC20Mock.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "forge-std/Test.sol";

/// @title Flash programs end to end, through Pot.cook
/// @notice A program cooked through a real {Pot} calls {Router.flash} with a callback program on
///         every venue family:
///           - the Uniswap V3 family under all six callback names,
///           - Uniswap V4 (`unlockCallback`), Maverick V2 (`maverickV2SwapCallback`),
///           - PancakeSwap Infinity CL and Bin (`lockAcquired`).
///         For each: the callback runs inside the venue's callback in the Pot's context, after the
///         venue's output landed and before its input is paid, through the engine the cook named;
///         what it produces pays the venue from the Pot's own balance; one that produces too little
///         reverts the whole cook.
/// @dev Also pinned here, because they only mean something with a real Pot arming the engine:
///        - a flash whose venue never calls back fails with `CallbackNotRun`, and even when the
///          cooked program catches that and carries on, nothing armed leaks into a later swap;
///        - a callback may itself swap — every venue repaid through a nested V3 swap, which for a V3
///          outer swap rewrites and clears the very context the outer callback is settling against —
///          and may itself flash;
///        - after a nested swap, the outer V3 pool cannot come back for a second payment.
contract KitchenFlashFragmentTest is Test {
    enum Venue {
        V3Uniswap,
        V3Pancake,
        V3Algebra,
        V3Synthra,
        V3UnitFlow,
        V3HyperSwap,
        V4,
        Maverick,
        InfinityCL,
        InfinityBin
    }

    uint256 internal constant RATE = 3000e18; // 1 tokenA = 3000 tokenB
    uint256 internal constant BACK_RATE = 1500e18; // the repay pool: 3000 tokenB = 2 tokenA
    uint256 internal constant OWED = 1e18; // tokenA the callback must produce
    uint256 internal constant BORROWED = 3000e18; // tokenB each venue hands out first
    uint256 internal constant SEED = 1_000_000e18;

    address internal ownerEOA = address(0xA11CE);
    Pot internal pot;
    address internal engine;
    FragmentProbe internal probe;

    address internal tokenA; // token0 — the owed input
    address internal tokenB; // token1 — the borrowed output

    MockV3Pool internal v3;
    MockV3Pool internal v3Back; // tokenB -> tokenA, for the nested repay swap
    MockV4PoolManager internal v4;
    MockMaverickV2Pool internal mav;
    MockInfinityVault internal inf;

    function setUp() public {
        ERC20Mock first = new ERC20Mock();
        ERC20Mock second = new ERC20Mock();
        (tokenA, tokenB) =
            address(first) < address(second) ? (address(first), address(second)) : (address(second), address(first));

        pot = PotFixture.deploy(ownerEOA, address(new Router()));
        engine = address(new StubEngine());
        probe = new FragmentProbe();

        v3 = MockV3Pool(_fresh(Venue.V3Uniswap));
        v3Back = new MockV3Pool(tokenA, tokenB, 500, BACK_RATE);
        _seed(address(v3Back));
        v4 = MockV4PoolManager(payable(_fresh(Venue.V4)));
        mav = MockMaverickV2Pool(_fresh(Venue.Maverick));
        inf = MockInfinityVault(payable(_fresh(Venue.InfinityCL)));
    }

    // =========================================================================
    //  The callback produces the owed input: every venue
    // =========================================================================

    function test_callback_settles_V3Uniswap() public {
        _assertCallbackSettles(Venue.V3Uniswap);
    }

    function test_callback_settles_V3Pancake() public {
        _assertCallbackSettles(Venue.V3Pancake);
    }

    function test_callback_settles_V3Algebra() public {
        _assertCallbackSettles(Venue.V3Algebra);
    }

    function test_callback_settles_V3Synthra() public {
        _assertCallbackSettles(Venue.V3Synthra);
    }

    function test_callback_settles_V3UnitFlow() public {
        _assertCallbackSettles(Venue.V3UnitFlow);
    }

    function test_callback_settles_V3HyperSwap() public {
        _assertCallbackSettles(Venue.V3HyperSwap);
    }

    function test_callback_settles_V4() public {
        _assertCallbackSettles(Venue.V4);
    }

    function test_callback_settles_Maverick() public {
        _assertCallbackSettles(Venue.Maverick);
    }

    function test_callback_settles_InfinityCL() public {
        _assertCallbackSettles(Venue.InfinityCL);
    }

    function test_callback_settles_InfinityBin() public {
        _assertCallbackSettles(Venue.InfinityBin);
    }

    /// @dev The Pot starts with no tokenA at all, so the only tokenA the venue can be paid from is
    ///      what the callback produced. The probe records that it ran once, in the Pot's context,
    ///      with the borrowed tokenB already in the Pot and the venue not yet paid — and the Router
    ///      read the engine the Pot's cook armed.
    function _assertCallbackSettles(
        Venue venue
    ) internal {
        uint256 produced = 2 * OWED;
        address venueAddr = _prepare(venue);
        uint256 venueInBefore = IERC20(tokenA).balanceOf(venueAddr);
        assertEq(IERC20(tokenA).balanceOf(address(pot)), 0, "precondition: no tokenA float");

        (bool ok, bytes memory ret) = _cookFlash(_probeCallback(produced, venueAddr), _swapCall(venue, venueAddr));
        assertTrue(ok, string(ret));
        (uint256 amountInUsed, uint256 amountOut) = abi.decode(ret, (uint256, uint256));
        assertEq(amountInUsed, OWED, "flash returns the swap's input");
        assertEq(amountOut, BORROWED, "and output");

        assertEq(probe.runs(), 1, "the callback ran exactly once");
        assertEq(probe.caller(), address(pot), "in the Pot's context");
        assertEq(probe.callerTokenOutAtRun(), BORROWED, "after the venue's output landed");
        assertEq(probe.venueTokenInAtRun(), venueInBefore, "before the input was paid");

        assertEq(IERC20(tokenA).balanceOf(venueAddr), venueInBefore + OWED, "the venue is paid the exact input");
        assertEq(IERC20(tokenA).balanceOf(address(pot)), produced - OWED, "from the Pot's balance");
        assertEq(IERC20(tokenB).balanceOf(address(pot)), BORROWED, "the Pot keeps the output");
    }

    // =========================================================================
    //  A callback that under-produces reverts the whole cook: every venue
    // =========================================================================

    function test_callback_underProduces_V3Uniswap() public {
        _assertShortfallReverts(Venue.V3Uniswap);
    }

    function test_callback_underProduces_V3Pancake() public {
        _assertShortfallReverts(Venue.V3Pancake);
    }

    function test_callback_underProduces_V3Algebra() public {
        _assertShortfallReverts(Venue.V3Algebra);
    }

    function test_callback_underProduces_V3Synthra() public {
        _assertShortfallReverts(Venue.V3Synthra);
    }

    function test_callback_underProduces_V3UnitFlow() public {
        _assertShortfallReverts(Venue.V3UnitFlow);
    }

    function test_callback_underProduces_V3HyperSwap() public {
        _assertShortfallReverts(Venue.V3HyperSwap);
    }

    function test_callback_underProduces_V4() public {
        _assertShortfallReverts(Venue.V4);
    }

    function test_callback_underProduces_Maverick() public {
        _assertShortfallReverts(Venue.Maverick);
    }

    function test_callback_underProduces_InfinityCL() public {
        _assertShortfallReverts(Venue.InfinityCL);
    }

    function test_callback_underProduces_InfinityBin() public {
        _assertShortfallReverts(Venue.InfinityBin);
    }

    /// @dev One wei short. The revert is the payment's transfer out of the Pot, for exactly the owed
    ///      amount, bubbled through the engine and the cook — which is what shows the venue is paid
    ///      from the Pot's own balance.
    function _assertShortfallReverts(
        Venue venue
    ) internal {
        address venueAddr = _prepare(venue);
        uint256 venueInBefore = IERC20(tokenA).balanceOf(venueAddr);
        uint256 venueOutBefore = IERC20(tokenB).balanceOf(venueAddr);

        (bool ok, bytes memory ret) = _cookFlash(_probeCallback(OWED - 1, venueAddr), _swapCall(venue, venueAddr));
        assertFalse(ok, "an under-producing callback must fail the cook");
        assertEq(
            ret,
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, address(pot), OWED - 1, OWED),
            "refused by the payment out of the Pot"
        );

        assertEq(probe.runs(), 0, "the callback's effects rolled back");
        assertEq(IERC20(tokenA).balanceOf(address(pot)), 0);
        assertEq(IERC20(tokenB).balanceOf(address(pot)), 0, "the borrowed output rolled back");
        assertEq(IERC20(tokenA).balanceOf(venueAddr), venueInBefore);
        assertEq(IERC20(tokenB).balanceOf(venueAddr), venueOutBefore);
    }

    // =========================================================================
    //  A flash whose venue never calls back fails, and leaks nothing
    // =========================================================================

    function test_silentVenue_failsTheFlashAndLeaksNothing_V3() public {
        _assertSilentVenueLeaksNothing(Venue.V3Uniswap);
    }

    function test_silentVenue_failsTheFlashAndLeaksNothing_V4() public {
        _assertSilentVenueLeaksNothing(Venue.V4);
    }

    function test_silentVenue_failsTheFlashAndLeaksNothing_Maverick() public {
        _assertSilentVenueLeaksNothing(Venue.Maverick);
    }

    function test_silentVenue_failsTheFlashAndLeaksNothing_InfinityCL() public {
        _assertSilentVenueLeaksNothing(Venue.InfinityCL);
    }

    function test_silentVenue_failsTheFlashAndLeaksNothing_InfinityBin() public {
        _assertSilentVenueLeaksNothing(Venue.InfinityBin);
    }

    /// @dev One cook, one transaction, two swaps. The first flashes at a venue that never calls back;
    ///      the cooked program survives its `CallbackNotRun` and carries on to a plain swap whose venue
    ///      hands back the very same callback. The flash's revert unwound its armed hash, so the plain
    ///      swap does not run it: the probe never counts, and the plain swap settles from float.
    ///      Uncaught, the same failure fails the cook with `CallbackNotRun` itself.
    function _assertSilentVenueLeaksNothing(
        Venue venue
    ) internal {
        address silent = _fresh(venue);
        IVenueKnobs(silent).setSkipCallback(true);
        address plainVenue = _fresh(venue);
        bytes memory callback = _probeCallback(2 * OWED, plainVenue);
        bytes memory armed = abi.encodeCall(IRouter.flash, (callback, _swapCall(venue, silent)));
        bytes memory plain = _swapCall(venue, plainVenue);
        IVenueKnobs(plainVenue).setTamperedData(_handedBack(venue, plain, callback));

        (bool ok, bytes memory ret) = _cookCall(armed);
        assertFalse(ok, "uncaught, the silent venue fails the cook");
        assertEq(ret, abi.encodeWithSelector(Router.CallbackNotRun.selector));

        ERC20Mock(tokenA).mint(address(pot), OWED);
        uint256 plainInBefore = IERC20(tokenA).balanceOf(plainVenue);
        (ok, ret) = _cookRaw(Program.build(Program.tryCall(address(pot), armed), Program.call(address(pot), plain)));
        assertTrue(ok, string(ret));

        assertEq(probe.runs(), 0, "the callback ran in neither swap");
        assertEq(IERC20(tokenA).balanceOf(plainVenue), plainInBefore + OWED, "the plain swap settled from float");
        assertEq(IERC20(tokenA).balanceOf(address(pot)), 0, "and nothing was produced");
    }

    // =========================================================================
    //  A callback may run a nested swap: every venue, repaid through a second V3 pool
    // =========================================================================

    function test_nestedSwapInCallback_V3Uniswap() public {
        _assertNestedSwapRepays(Venue.V3Uniswap);
    }

    function test_nestedSwapInCallback_V3Pancake() public {
        _assertNestedSwapRepays(Venue.V3Pancake);
    }

    function test_nestedSwapInCallback_V3Algebra() public {
        _assertNestedSwapRepays(Venue.V3Algebra);
    }

    function test_nestedSwapInCallback_V3Synthra() public {
        _assertNestedSwapRepays(Venue.V3Synthra);
    }

    function test_nestedSwapInCallback_V3UnitFlow() public {
        _assertNestedSwapRepays(Venue.V3UnitFlow);
    }

    function test_nestedSwapInCallback_V3HyperSwap() public {
        _assertNestedSwapRepays(Venue.V3HyperSwap);
    }

    function test_nestedSwapInCallback_V4() public {
        _assertNestedSwapRepays(Venue.V4);
    }

    function test_nestedSwapInCallback_Maverick() public {
        _assertNestedSwapRepays(Venue.Maverick);
    }

    function test_nestedSwapInCallback_InfinityCL() public {
        _assertNestedSwapRepays(Venue.InfinityCL);
    }

    function test_nestedSwapInCallback_InfinityBin() public {
        _assertNestedSwapRepays(Venue.InfinityBin);
    }

    /// @dev A real flash cycle: the callback swaps the borrowed tokenB back into tokenA through a
    ///      second V3 pool, and that is what repays the outer venue. For the six V3 venues the nested
    ///      swap stores, consumes and clears the SAME transient context the outer callback is
    ///      settling against — the outer payment still reaches the outer pool, in full, in the token
    ///      and amount it was authorized with.
    function _assertNestedSwapRepays(
        Venue venue
    ) internal {
        address venueAddr = _prepare(venue);
        uint256 venueInBefore = IERC20(tokenA).balanceOf(venueAddr);
        uint256 backInBefore = IERC20(tokenB).balanceOf(address(v3Back));
        uint256 repaid = (BORROWED * 1e18) / BACK_RATE;

        (bool ok, bytes memory ret) = _cookFlash(_nestedRepayCallback(), _swapCall(venue, venueAddr));
        assertTrue(ok, string(ret));

        assertEq(IERC20(tokenA).balanceOf(venueAddr), venueInBefore + OWED, "the outer venue is paid in full");
        assertEq(IERC20(tokenB).balanceOf(address(v3Back)), backInBefore + BORROWED, "the nested swap spent the loan");
        assertEq(IERC20(tokenA).balanceOf(address(pot)), repaid - OWED, "the cycle's profit stays in the Pot");
        assertEq(IERC20(tokenB).balanceOf(address(pot)), 0);
    }

    /// @notice An outer leg that pays nothing reports nothing, even though the nested leg inside its
    ///         callback paid plenty — and in the other token.
    ///
    /// @dev The slot the payment is recorded in is one per venue, and the nested leg writes it
    ///      while the outer callback is still running. Recording only when a payment happens left
    ///      the outer leg reading the nested leg's figure: `flash` returned 3000e18 for a leg that
    ///      moved nothing, denominated in tokenB rather than tokenA. A consumer subtracting that
    ///      from a tokenA budget underflows. The record is therefore unconditional, and lands
    ///      after the program has run.
    function test_anOuterLegThatPaysNothingDoesNotReportTheNestedLegsPayment() public {
        address venueAddr = _prepare(Venue.V3Uniswap);
        // The pool asks for nothing: its input lane nets to zero, so the outer callback pays zero.
        MockV3Pool(venueAddr).setInputAdjustment(-int256(OWED));

        (bool ok, bytes memory ret) = _cookFlash(_nestedRepayCallback(), _swapCall(Venue.V3Uniswap, venueAddr));
        assertTrue(ok, string(ret));

        (uint256 amountInUsed,) = abi.decode(ret, (uint256, uint256));
        assertEq(amountInUsed, 0, "the outer leg paid nothing, so it must report nothing");
    }

    /// @notice After a nested swap cleared the context, the outer pool cannot come back for a second
    ///         payment either: the nested swap's clear and the outer callback's own consumption both
    ///         leave the callback guard shut. Under each of the six names.
    function test_nestedSwapInCallback_outerPoolCannotReenter_underEveryName() public {
        Venue[6] memory names =
            [Venue.V3Uniswap, Venue.V3Pancake, Venue.V3Algebra, Venue.V3Synthra, Venue.V3UnitFlow, Venue.V3HyperSwap];
        v3.setExtraCallbacks(1);
        for (uint256 i = 0; i < names.length; i++) {
            _prepare(names[i]);
            (bool ok, bytes memory ret) = _cookFlash(_nestedRepayCallback(), _swapCall(names[i], address(v3)));
            assertFalse(ok, "the outer pool's second callback must not be paid");
            assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector));
        }
    }

    // =========================================================================
    //  A callback may itself flash: every venue, the inner flash on a V3 pool
    // =========================================================================

    function test_nestedFlashInCallback_V3Uniswap() public {
        _assertNestedFlash(Venue.V3Uniswap);
    }

    function test_nestedFlashInCallback_V3Synthra() public {
        _assertNestedFlash(Venue.V3Synthra);
    }

    function test_nestedFlashInCallback_V4() public {
        _assertNestedFlash(Venue.V4);
    }

    function test_nestedFlashInCallback_Maverick() public {
        _assertNestedFlash(Venue.Maverick);
    }

    function test_nestedFlashInCallback_InfinityCL() public {
        _assertNestedFlash(Venue.InfinityCL);
    }

    function test_nestedFlashInCallback_InfinityBin() public {
        _assertNestedFlash(Venue.InfinityBin);
    }

    /// @dev The outer callback is a program that flashes a second V3 pool — whose own callback,
    ///      another program, has the probe produce both venues' input — and then swaps nothing
    ///      more. The inner flash re-arms the hash the outer callback cleared, and the engine runs
    ///      twice, nested, in one cook. Both venues are paid in full.
    function _assertNestedFlash(
        Venue venue
    ) internal {
        address venueAddr = _prepare(venue);
        MockV3Pool inner = MockV3Pool(_fresh(Venue.V3Uniswap));
        uint256 outerBefore = IERC20(tokenA).balanceOf(venueAddr);
        uint256 innerBefore = IERC20(tokenA).balanceOf(address(inner));

        bytes memory innerFlash =
            abi.encodeCall(IRouter.flash, (_probeCallback(2 * OWED, address(inner)), _v3Call(address(inner))));
        bytes memory outerCallback = Program.build(Program.call(address(pot), innerFlash));

        (bool ok, bytes memory ret) = _cookFlash(outerCallback, _swapCall(venue, venueAddr));
        assertTrue(ok, string(ret));

        assertEq(probe.runs(), 1, "the inner callback ran once");
        assertEq(IERC20(tokenA).balanceOf(venueAddr), outerBefore + OWED, "the outer venue is paid in full");
        assertEq(IERC20(tokenA).balanceOf(address(inner)), innerBefore + OWED, "the inner venue is paid in full");
        assertEq(IERC20(tokenA).balanceOf(address(pot)), 0);
        assertEq(IERC20(tokenB).balanceOf(address(pot)), 2 * BORROWED, "both outputs reached the Pot");
    }

    // =========================================================================
    //  Helpers
    // =========================================================================

    function _seed(
        address venue
    ) internal {
        ERC20Mock(tokenA).mint(venue, SEED);
        ERC20Mock(tokenB).mint(venue, SEED);
    }

    /// @dev A new, seeded venue of `venue`'s family — for a knob the mocks cannot unset.
    function _fresh(
        Venue venue
    ) internal returns (address addr) {
        if (venue <= Venue.V3HyperSwap) {
            MockV3Pool pool = new MockV3Pool(tokenA, tokenB, 500, RATE);
            pool.setCallbackSelector(_names()[uint256(venue)]);
            addr = address(pool);
        } else if (venue == Venue.V4) {
            addr = address(new MockV4PoolManager(RATE));
        } else if (venue == Venue.Maverick) {
            addr = address(new MockMaverickV2Pool(tokenA, tokenB, RATE));
        } else {
            addr = address(new MockInfinityVault(RATE));
        }
        _seed(addr);
    }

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

    /// @dev Configure the shared venue's callback name and return the address that receives tokenA.
    function _prepare(
        Venue venue
    ) internal returns (address) {
        if (venue <= Venue.V3HyperSwap) {
            v3.setCallbackSelector(_names()[uint256(venue)]);
            return address(v3);
        }
        if (venue == Venue.V4) {
            return address(v4);
        }
        if (venue == Venue.Maverick) {
            return address(mav);
        }
        return address(inf);
    }

    /// @dev The plain swap of OWED tokenA for tokenB on `venueAddr`, paid by and to the Pot.
    function _swapCall(
        Venue venue,
        address venueAddr
    ) internal view returns (bytes memory) {
        address self = address(pot);
        if (venue <= Venue.V3HyperSwap) {
            return _v3Call(venueAddr);
        }
        if (venue == Venue.V4) {
            PoolKey memory key = PoolKey({
                currency0: Currency.wrap(tokenA),
                currency1: Currency.wrap(tokenB),
                fee: 500,
                tickSpacing: 10,
                hooks: address(0)
            });
            return abi.encodeCall(IRouter.swapV4, (venueAddr, key, Currency.unwrap(key.currency0), true, OWED, 0, self));
        }
        if (venue == Venue.Maverick) {
            return abi.encodeCall(IRouter.swapMaverickV2, (venueAddr, tokenA, true, OWED, type(int32).max, self));
        }
        InfinityPoolKey memory infKey = InfinityPoolKey({
            currency0: Currency.wrap(tokenA),
            currency1: Currency.wrap(tokenB),
            hooks: address(0),
            poolManager: venueAddr,
            fee: 500,
            parameters: bytes32(uint256(10) << 16)
        });
        return venue == Venue.InfinityCL
            ? abi.encodeCall(
                IRouter.swapInfinityCL, (venueAddr, infKey, Currency.unwrap(infKey.currency0), true, OWED, 0, self)
            )
            : abi.encodeCall(
                IRouter.swapInfinityBin, (venueAddr, infKey, Currency.unwrap(infKey.currency0), true, OWED, self)
            );
    }

    function _v3Call(
        address pool
    ) internal view returns (bytes memory) {
        return abi.encodeCall(IRouter.swapV3, (pool, tokenA, true, OWED, 0, address(pot)));
    }

    /// @dev What a venue hands back to carry `callback`: a V3 or Maverick pool's callback data, or a
    ///      V4/Infinity payload — a {flash} call wrapping the swap.
    function _handedBack(
        Venue venue,
        bytes memory swap,
        bytes memory callback
    ) internal pure returns (bytes memory) {
        if (venue <= Venue.V3HyperSwap || venue == Venue.Maverick) {
            return callback;
        }
        return abi.encodeCall(IRouter.flash, (callback, swap));
    }

    /// @dev A program that calls the probe; delegatecalled into the engine, it runs as the Pot.
    function _probeCallback(
        uint256 produce,
        address venue
    ) internal view returns (bytes memory) {
        bytes memory call_ = abi.encodeCall(FragmentProbe.run, (tokenA, produce, venue, tokenB));
        return Program.build(Program.call(address(probe), call_));
    }

    /// @dev A program that swaps the whole loan back into tokenA through `v3Back`, as the Pot.
    function _nestedRepayCallback() internal view returns (bytes memory) {
        bytes memory repay = abi.encodeCall(IRouter.swapV3, (address(v3Back), tokenB, false, BORROWED, 0, address(pot)));
        return Program.build(Program.call(address(pot), repay));
    }

    /// @dev Cook a program whose one step is `flash(callback, swapCall)` as a self-call.
    function _cookFlash(
        bytes memory callback,
        bytes memory swapCall
    ) internal returns (bool ok, bytes memory ret) {
        return _cookCall(abi.encodeCall(IRouter.flash, (callback, swapCall)));
    }

    function _cookCall(
        bytes memory selfCall
    ) internal returns (bool ok, bytes memory ret) {
        return _cookRaw(Program.build(Program.call(address(pot), selfCall)));
    }

    /// @dev A raw call: the Pot bubbles the engine's output verbatim, with no ABI wrapper.
    function _cookRaw(
        bytes memory program
    ) internal returns (bool ok, bytes memory ret) {
        vm.prank(ownerEOA);
        (ok, ret) = address(pot).call(abi.encodeWithSelector(Pot.cook.selector, engine, program));
    }
}

/// @dev A V3 pool that, between handing out its output and checking its payment, makes the call it
///      was given, and calls back into the swapping Pot only when {callBack} is called.
contract CookingV3Pool {
    address public immutable token0;
    address public immutable token1;
    uint256 internal immutable rate;

    address internal target;
    bytes internal targetCall;

    address internal payer;
    int256 internal amount0;
    int256 internal amount1;
    bytes internal handedBack;

    constructor(
        address token0_,
        address token1_,
        uint256 rate_
    ) {
        token0 = token0_;
        token1 = token1_;
        rate = rate_;
    }

    function setCall(
        address target_,
        bytes calldata call_
    ) external {
        target = target_;
        targetCall = call_;
    }

    /// @dev Exact input, token0 in, token1 out.
    function swap(
        address recipient,
        bool,
        int256 amountSpecified,
        uint160,
        bytes calldata data
    ) external returns (int256, int256) {
        uint256 amountIn = uint256(amountSpecified);
        uint256 amountOut = amountIn * rate / 1e18;
        uint256 balanceBefore = IERC20(token0).balanceOf(address(this));
        IERC20(token1).transfer(recipient, amountOut);
        (payer, amount0, amount1, handedBack) = (msg.sender, int256(amountIn), -int256(amountOut), data);

        (bool ok, bytes memory reason) = target.call(targetCall);
        if (!ok) {
            assembly {
                revert(add(reason, 32), mload(reason))
            }
        }

        require(IERC20(token0).balanceOf(address(this)) >= balanceBefore + amountIn, "IIA");
        return (amount0, amount1);
    }

    function callBack() external {
        IUniswapV3SwapCallback(payer).uniswapV3SwapCallback(amount0, amount1, handedBack);
    }
}

/// @title Kitchen flash engine binding
/// @notice Through a real Pot: a flash armed by a cook on one engine runs its program only on that
///         engine. The pool makes its callback from inside an owner-signed cook it submits; on the
///         arming engine the flash settles, on another engine the callback reverts
///         {Router.CallbackMismatch} before any program runs, and the pool is not paid.
contract KitchenFlashEngineTest is Test {
    uint256 internal constant RATE = 3000e18; // 1 tokenA = 3000 tokenB
    uint256 internal constant OWED = 1e18;
    bytes32 internal constant COOK_TYPEHASH = keccak256(
        "Cook(address engine,bytes program,uint256 value,uint256 maxExecutionFee,uint256 nonce,uint256 deadline,address submitter)"
    );

    uint256 internal ownerKey = 0xA11CE;
    Pot internal pot;
    address internal engine;
    address internal otherEngine;
    FragmentProbe internal probe;
    CookingV3Pool internal pool;

    address internal tokenA; // token0, the owed input
    address internal tokenB; // token1, the output

    function setUp() public {
        ERC20Mock first = new ERC20Mock();
        ERC20Mock second = new ERC20Mock();
        (tokenA, tokenB) =
            address(first) < address(second) ? (address(first), address(second)) : (address(second), address(first));

        pot = PotFixture.deploy(vm.addr(ownerKey), address(new Router()));
        engine = address(new StubEngine());
        otherEngine = address(new StubEngine());
        probe = new FragmentProbe();
        pool = new CookingV3Pool(tokenA, tokenB, RATE);
        ERC20Mock(tokenB).mint(address(pool), 1_000_000e18);
    }

    function test_aCallbackDuringACookOnTheArmingEngine_settles() public {
        pool.setCall(address(pot), _signedCallBack(engine));

        (bool ok, bytes memory ret) = _cookFlash();

        assertTrue(ok, string(ret));
        assertEq(probe.runs(), 1, "the program ran once");
        assertEq(IERC20(tokenA).balanceOf(address(pool)), OWED, "the pool is paid");
        assertEq(IERC20(tokenA).balanceOf(address(pot)), OWED, "and the surplus stays in the Pot");
    }

    function test_aCallbackDuringACookOnAnotherEngine_isRefused() public {
        pool.setCall(address(pot), _signedCallBack(otherEngine));

        (bool ok, bytes memory ret) = _cookFlash();

        assertFalse(ok, "the flash fails");
        assertEq(ret, abi.encodeWithSelector(Router.CallbackMismatch.selector), "refused at the callback");
        assertEq(probe.runs(), 0, "the program did not run");
        assertEq(IERC20(tokenA).balanceOf(address(pool)), 0, "the pool is not paid");
    }

    /// @dev The owner's cook: one self-call to {flash} with a program that has the probe mint twice
    ///      the owed input into the Pot, over a swap of OWED tokenA on the pool.
    function _cookFlash() internal returns (bool ok, bytes memory ret) {
        bytes memory program = Program.build(
            Program.call(address(probe), abi.encodeCall(FragmentProbe.run, (tokenA, 2 * OWED, address(pool), tokenB)))
        );
        bytes memory swap = abi.encodeCall(IRouter.swapV3, (address(pool), tokenA, true, OWED, 0, address(pot)));
        bytes memory cook = Program.build(Program.call(address(pot), abi.encodeCall(IRouter.flash, (program, swap))));
        vm.prank(vm.addr(ownerKey));
        (ok, ret) = address(pot).call(abi.encodeWithSelector(Pot.cook.selector, engine, cook));
    }

    /// @dev `cookSigned` calldata for an owner-signed cook on `cookEngine`, open to any submitter,
    ///      whose program asks the pool to call back.
    function _signedCallBack(
        address cookEngine
    ) internal view returns (bytes memory) {
        bytes memory program = Program.build(Program.call(address(pool), abi.encodeCall(CookingV3Pool.callBack, ())));
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Sauce Pot"),
                keccak256("1"),
                block.chainid,
                address(pot)
            )
        );
        bytes32 structHash =
            keccak256(abi.encode(COOK_TYPEHASH, cookEngine, keccak256(program), 0, 0, 0, deadline, address(0)));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, keccak256(abi.encodePacked(hex"1901", domain, structHash)));
        return
            abi.encodeCall(Pot.cookSigned, (cookEngine, program, 0, 0, deadline, address(0), abi.encodePacked(r, s, v)));
    }
}
