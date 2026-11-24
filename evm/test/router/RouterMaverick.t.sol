// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { IMaverickV2Pool, IMaverickV2SwapCallback } from "../../src/interfaces/IMaverickV2Pool.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { PotFixture } from "../helpers/PotFixture.sol";
import { MockMaverickV2Pool } from "../mocks/MockMaverickV2Pool.sol";
import { MockUSDT } from "../mocks/MockUSDT.sol";
import { MockZeroHostileERC20 } from "../mocks/MockZeroHostileERC20.sol";
import { FlashPot, MarkerRuntime, SpoofingVenue } from "./RouterFlash.t.sol";
import { ERC20Mock } from "@openzeppelin/contracts/mocks/token/ERC20Mock.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "forge-std/Test.sol";

/// @title Router Maverick V2
/// @notice {Router.swapMaverickV2} holds Maverick to the V3 family's contract:
///           - an exact-input swap in either direction returns what an honest pool reported (which is what
///             the callback paid) and pays the
///             pool exactly what its callback asked; a fill stopped at the tick limit asks for less,
///             and the rest stays in the Pot; a pool with nothing in range fills nothing and is paid
///             nothing;
///           - the tick limit reaches the pool unchanged — zero is a tick, not "no limit" — and the
///             pool is always asked for an exact input in its callback-funded mode: `exactOutput` is
///             a constant false and the swap data is never empty;
///           - the callback pays once, only the pool in flight, never more than `amountIn`, and only
///             in the `tokenIn` the program named — never the token the callback names;
///           - only the Pot can swap, and data the pool hands back to a plain swap is never run.
/// @dev Plain swaps run through a real {Pot} against the shared {MockMaverickV2Pool}, which checks it

///      was repaid in its own input token after the callback, as a real pool does.
contract RouterMaverickTest is Test {
    uint256 internal constant RATE = 3000e18; // 1 tokenA = 3000 tokenB
    uint256 internal constant AMOUNT = 1e18;
    uint256 internal constant OUT = 3000e18;
    uint256 internal constant SEED = 1_000_000e18;
    address internal constant RECIPIENT = address(0xBEEF);

    Router internal router;
    Pot internal pot;
    MockMaverickV2Pool internal pool;
    address internal tokenA;
    address internal tokenB;

    function setUp() public {
        tokenA = address(new ERC20Mock());
        tokenB = address(new ERC20Mock());
        router = new Router();
        pot = PotFixture.deploy(address(this), address(router));
        pool = _newPool();
        ERC20Mock(tokenA).mint(address(pot), 100 * AMOUNT);
        ERC20Mock(tokenB).mint(address(pot), 100 * OUT);
    }

    // =========================================================================
    //  A plain swap
    // =========================================================================

    /// @notice Both directions over the full range: the Router returns the pool's report, and the
    ///         balances move by exactly those amounts. The mock prices the two directions from one
    ///         rate, so a swap run the wrong way round could not land on these numbers.
    function test_tokenAIn_returnsWhatThePoolReports() public {
        _assertReports(true, AMOUNT, OUT);
    }

    function test_tokenBIn_returnsWhatThePoolReports() public {
        _assertReports(false, OUT, AMOUNT);
    }

    function test_theOutputGoesToTheRecipient() public {
        uint256 potOutBefore = IERC20(tokenB).balanceOf(address(pot));
        (, uint256 amountOut) = _swap(true, AMOUNT, type(int32).max, RECIPIENT);
        assertEq(IERC20(tokenB).balanceOf(RECIPIENT), amountOut, "the recipient receives the output");
        assertEq(IERC20(tokenB).balanceOf(address(pot)), potOutBefore, "the Pot receives none of it");
    }

    /// @notice A pool walks to the program's tick limit and stops, asking only for what it filled.
    ///         The partial fill is reported and paid, and the unspent input never leaves the Pot.
    function test_aPartialFillAtTheTickLimit_leavesTheRestInThePot() public {
        uint256 depth = AMOUNT / 4;
        pool.setDepth(depth);
        uint256 potBefore = IERC20(tokenA).balanceOf(address(pot));
        uint256 poolBefore = IERC20(tokenA).balanceOf(address(pool));

        (uint256 amountInUsed, uint256 amountOut) = _swap(true, AMOUNT, 0, address(pot));

        assertEq(amountInUsed, depth, "the partial input is reported");
        assertEq(amountOut, depth * RATE / 1e18);
        assertEq(potBefore - IERC20(tokenA).balanceOf(address(pot)), depth, "only the fill is paid");
        assertEq(IERC20(tokenA).balanceOf(address(pool)) - poolBefore, depth, "to the pool");
    }

    /// @notice A pool with nothing in range returns `(0, 0)` without calling back. The swap reports
    ///         that, pays nothing, and the pool cannot come back for payment later.
    function test_aSwapThatFillsNothing_returnsZeroAndPaysNothing() public {
        pool.setNoLiquidity(true);
        uint256 potA = IERC20(tokenA).balanceOf(address(pot));
        uint256 potB = IERC20(tokenB).balanceOf(address(pot));

        (uint256 amountInUsed, uint256 amountOut) = _swap(true, AMOUNT, type(int32).max, address(pot));

        assertEq(amountInUsed, 0);
        assertEq(amountOut, 0);
        assertEq(IERC20(tokenA).balanceOf(address(pot)), potA, "nothing paid");
        assertEq(IERC20(tokenB).balanceOf(address(pot)), potB, "nothing received");
        _assertCallbackRefused(address(pool));
    }

    /// @notice Zero never reaches the pool, so a split leg sized to zero costs nothing.
    function test_zeroAmountIn_returnsZeroWithoutCallingThePool() public {
        vm.expectCall(address(pool), abi.encodeWithSelector(IMaverickV2Pool.swap.selector), 0);
        (uint256 amountInUsed, uint256 amountOut) = _swap(true, 0, type(int32).max, address(pot));
        assertEq(amountInUsed, 0);
        assertEq(amountOut, 0);
    }

    // =========================================================================
    //  What the pool is asked for
    // =========================================================================

    /// @notice The tick limit is Maverick's own signed tick, passed through untouched, with the
    ///         direction beside it — a limit the Router reinterpreted would fill a different range.
    function testFuzz_theTickLimitPassesVerbatim(
        int32 tickLimit,
        bool tokenAIn
    ) public {
        pool.setRecording(true);
        _swap(tokenAIn, tokenAIn ? AMOUNT : OUT, tickLimit, address(pot));
        assertEq(pool.lastTickLimit(), tickLimit);
        assertEq(pool.lastTokenAIn(), tokenAIn);
    }

    /// @notice Zero is a real tick, not "no limit", and the int32 extremes are the full-range limits
    ///         for each direction; all four reach the pool exactly.
    function test_zeroAndTheInt32Extremes_passVerbatim() public {
        pool.setRecording(true);
        int32[3] memory limits = [int32(0), type(int32).min, type(int32).max];
        for (uint256 i = 0; i < limits.length; i++) {
            _swap(true, AMOUNT, limits[i], address(pot));
            assertEq(pool.lastTickLimit(), limits[i], "tokenA in");
            _swap(false, OUT, limits[i], address(pot));
            assertEq(pool.lastTickLimit(), limits[i], "tokenB in");
        }
    }

    /// @notice The one field that could ask Maverick for an exact output is `exactOutput`, and it is a
    ///         constant false; the swap data is the one-byte callback-mode marker, never empty (empty
    ///         selects Maverick's pre-paid mode, which never calls back). Maverick's amount is
    ///         unsigned, so the whole `uint256` range reaches the pool as an exact input.
    function testFuzz_thePoolIsAskedForAnExactInputInCallbackMode(
        uint256 amountIn,
        bool tokenAIn,
        int32 tickLimit
    ) public {
        amountIn = bound(amountIn, 1, type(uint256).max);
        pool.setNoLiquidity(true); // records, then returns before pricing a fill
        vm.expectCall(
            address(pool),
            abi.encodeCall(
                MockMaverickV2Pool.swap,
                (
                    address(pot),
                    IMaverickV2Pool.SwapParams({
                        amount: amountIn, tokenAIn: tokenAIn, exactOutput: false, tickLimit: tickLimit
                    }),
                    hex"01"
                )
            )
        );
        _swap(tokenAIn, amountIn, tickLimit, address(pot));
    }

    function test_theLargestAmountInIsStillAnExactInput() public {
        pool.setNoLiquidity(true);
        pool.setRecording(true);
        _swap(true, type(uint256).max, type(int32).max, address(pot));
        assertEq(pool.lastAmount(), type(uint256).max, "no AmountInTooLarge: the amount is unsigned");
        assertEq(pool.lastData(), hex"01", "callback mode");
    }

    // =========================================================================
    //  The callback guard
    // =========================================================================

    /// @notice A pool re-entering its callback a second time in one swap finds the gate consumed.
    function test_aSecondCallbackIsRefused() public {
        pool.setExtraCallbacks(1);
        uint256 potBefore = IERC20(tokenA).balanceOf(address(pot));
        (bool ok, bytes memory ret) = _trySwap(address(pool), tokenA, true, AMOUNT);
        assertFalse(ok, "a second callback must not be paid");
        assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector));
        assertEq(IERC20(tokenA).balanceOf(address(pot)), potBefore);
    }

    /// @notice A pool asking for one wei more than `amountIn` is refused by the cap, not the balance.
    function test_anInflatedInputIsRefused() public {
        pool.setInputSurcharge(1);
        (bool ok, bytes memory ret) = _trySwap(address(pool), tokenA, true, AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.InputExceedsAuthorized.selector, AMOUNT + 1, AMOUNT));
    }

    /// @notice `amountInUsed` is what the callback was paid, not what the pool returns.
    ///
    /// @dev The two diverge when a pool fills part of the input and then asks for more than it
    ///      filled: `swap` returns the fill, the callback is paid the fill plus the surcharge. The
    ///      existing surcharge test uses a surcharge of 1 at full allowance, so it always trips the
    ///      cap and never reaches a successful divergent payment — leaving the Maverick half of
    ///      this guarantee unwitnessed while the V3 half had one.
    function test_amountInUsedIsWhatWasPaid_notWhatThePoolReturns() public {
        uint256 fill = AMOUNT / 4;
        pool.setDepth(fill);
        pool.setInputSurcharge(fill / 2);
        uint256 before = IERC20(tokenA).balanceOf(address(pot));

        // A tick limit short of the sentinel, so `depth` caps the fill.
        (uint256 amountInUsed,) = _swap(true, AMOUNT, int32(1), address(pot));

        assertEq(before - IERC20(tokenA).balanceOf(address(pot)), fill + fill / 2, "the Pot paid fill + surcharge");
        assertEq(amountInUsed, fill + fill / 2, "the pool's own fill is not the reported spend");
    }

    /// @notice A leg that pays nothing reports nothing, even after a leg that paid.
    ///
    /// @dev The slot the payment is recorded in is reused by every leg, so it has to be cleared
    ///      when the next swap arms rather than only written when a payment happens. Otherwise a
    ///      zero-paying leg reports the previous leg's figure.
    function test_aLegThatPaysNothingReportsNothing_afterOneThatPaid() public {
        _swap(true, AMOUNT, type(int32).max, address(pot));

        MockMaverickV2Pool silent = _newPool();
        silent.setSkipCallback(true);
        vm.prank(address(pot));
        (uint256 amountInUsed,) =
            IRouter(address(pot)).swapMaverickV2(address(silent), tokenA, true, AMOUNT, type(int32).max, address(pot));

        assertEq(amountInUsed, 0, "a leg that paid nothing must not report the previous leg's payment");
    }

    /// @notice The callback names a token, and the Router ignores it: it pays the swap's `tokenIn`.
    ///         The Pot holds a third token C and the pool names C; C does not move, and the pool is
    ///         paid in A as the program said.
    function test_theTokenTheCallbackNamesIsIgnored() public {
        ERC20Mock tokenC = new ERC20Mock();
        tokenC.mint(address(pot), 10 * AMOUNT);
        pool.setNamedToken(address(tokenC));
        uint256 potA = IERC20(tokenA).balanceOf(address(pot));

        _swap(true, AMOUNT, type(int32).max, address(pot));

        assertEq(tokenC.balanceOf(address(pot)), 10 * AMOUNT, "the named token never moves");
        assertEq(potA - IERC20(tokenA).balanceOf(address(pot)), AMOUNT, "the swap's tokenIn is paid");
    }

    /// @notice And `tokenIn` is the program's: name C on an (A, B) pool and the Router pays C, which
    ///         the honest pool's repayment check refuses — the swap reverts and the Pot keeps its C.
    function test_tokenInIsPinned_anHonestPoolRefusesAnotherToken() public {
        ERC20Mock tokenC = new ERC20Mock();
        tokenC.mint(address(pot), 10 * AMOUNT);
        (bool ok, bytes memory ret) = _trySwap(address(pool), address(tokenC), true, AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(MockMaverickV2Pool.InsufficientInput.selector));
        assertEq(tokenC.balanceOf(address(pot)), 10 * AMOUNT, "the Pot keeps its C");
    }

    function test_aPoolThatNeverCalledBack_cannotCallBackLater() public {
        pool.setSkipCallback(true);
        _swap(true, AMOUNT, type(int32).max, address(pot));
        _assertCallbackRefused(address(pool));
    }

    function test_aCallbackWithNoSwapInFlightIsRefused() public {
        _assertCallbackRefused(address(0xBAD));
        _assertCallbackRefused(address(pool));
    }

    function test_aForeignCallerMidSwapIsRefused() public {
        SpoofingVenue spoof = new SpoofingVenue();
        spoof.setCallback(
            abi.encodeCall(IMaverickV2SwapCallback.maverickV2SwapCallback, (IERC20(tokenA), AMOUNT, OUT, hex"01"))
        );
        (bool ok, bytes memory ret) = _trySwap(address(spoof), tokenA, true, AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector));
    }

    function test_finishedSwapsCannotBeReplayed() public {
        MockMaverickV2Pool other = _newPool();
        _swap(true, AMOUNT, type(int32).max, address(pot));
        vm.prank(address(pot));
        IRouter(address(pot)).swapMaverickV2(address(other), tokenA, true, AMOUNT, type(int32).max, address(pot));

        _assertCallbackRefused(address(pool));
        _assertCallbackRefused(address(other));
    }

    function test_swapMaverickV2_isOnlySelf() public {
        vm.expectRevert(Router.UnauthorizedCaller.selector);
        IRouter(address(pot)).swapMaverickV2(address(pool), tokenA, true, AMOUNT, type(int32).max, address(pot));

        vm.expectRevert(Router.UnauthorizedCaller.selector);
        router.swapMaverickV2(address(pool), tokenA, true, AMOUNT, type(int32).max, address(pot));
    }

    // =========================================================================
    //  Tokens and venue data
    // =========================================================================

    /// @notice Both sides USDT-shaped, both directions: neither the pool's output transfer nor the
    ///         Router's payment may decode a `bool` USDT never returns.
    function test_usdtStyleTokensSettle_inBothDirections() public {
        MockUSDT usdtA = new MockUSDT();
        MockUSDT usdtB = new MockUSDT();
        MockMaverickV2Pool usdtPool = new MockMaverickV2Pool(address(usdtA), address(usdtB), 1e18);
        usdtA.mint(address(usdtPool), SEED);
        usdtB.mint(address(usdtPool), SEED);
        usdtA.mint(address(pot), AMOUNT);

        vm.startPrank(address(pot));
        (uint256 amountInUsed, uint256 amountOut) = IRouter(address(pot))
            .swapMaverickV2(address(usdtPool), address(usdtA), true, AMOUNT, type(int32).max, address(pot));
        IRouter(address(pot))
            .swapMaverickV2(address(usdtPool), address(usdtB), false, AMOUNT / 2, type(int32).min, address(pot));
        vm.stopPrank();

        assertEq(amountInUsed, AMOUNT);
        assertEq(amountOut, AMOUNT);
        assertEq(usdtA.balanceOf(address(pot)), AMOUNT / 2, "paid in USDT, then paid back in USDT");
        assertEq(usdtB.balanceOf(address(pot)), AMOUNT / 2);
    }

    /// @notice A plain swap arms no program, so whatever data the pool hands back is never run. The
    ///         host's engine reverts for any program, so the swap settling shows none ran.
    function test_aPlainSwapNeverRunsVenueData() public {
        FlashPot host = new FlashPot(address(router), address(new MarkerRuntime()));
        ERC20Mock(tokenA).mint(address(host), AMOUNT);
        pool.setTamperedData(hex"c0ffee");

        vm.prank(address(host));
        (uint256 amountInUsed,) =
            IRouter(address(host)).swapMaverickV2(address(pool), tokenA, true, AMOUNT, type(int32).max, address(host));
        assertEq(amountInUsed, AMOUNT, "the swap settled without running the pool's data");
    }

    // =========================================================================
    //  Helpers
    // =========================================================================

    function _newPool() internal returns (MockMaverickV2Pool p) {
        p = new MockMaverickV2Pool(tokenA, tokenB, RATE);
        ERC20Mock(tokenA).mint(address(p), SEED);
        ERC20Mock(tokenB).mint(address(p), SEED);
    }

    function _assertReports(
        bool tokenAIn,
        uint256 amountIn,
        uint256 expectedOut
    ) internal {
        (address tokenIn, address tokenOut) = tokenAIn ? (tokenA, tokenB) : (tokenB, tokenA);
        uint256 potInBefore = IERC20(tokenIn).balanceOf(address(pot));
        uint256 potOutBefore = IERC20(tokenOut).balanceOf(address(pot));
        uint256 poolInBefore = IERC20(tokenIn).balanceOf(address(pool));

        (uint256 amountInUsed, uint256 amountOut) =
            _swap(tokenAIn, amountIn, tokenAIn ? type(int32).max : type(int32).min, address(pot));

        assertEq(amountInUsed, amountIn, "a full fill takes all of amountIn");
        assertEq(amountOut, expectedOut, "at the pool's price");
        assertEq(potInBefore - IERC20(tokenIn).balanceOf(address(pot)), amountInUsed, "the Pot paid it");
        assertEq(IERC20(tokenIn).balanceOf(address(pool)) - poolInBefore, amountInUsed, "to the pool");
        assertEq(IERC20(tokenOut).balanceOf(address(pot)) - potOutBefore, amountOut, "and received the output");
    }

    function _assertCallbackRefused(
        address caller
    ) internal {
        uint256 potBefore = IERC20(tokenA).balanceOf(address(pot));
        vm.prank(caller);
        vm.expectRevert(Router.UnauthorizedCallback.selector);
        IMaverickV2SwapCallback(address(pot)).maverickV2SwapCallback(IERC20(tokenA), AMOUNT, 0, hex"01");
        assertEq(IERC20(tokenA).balanceOf(address(pot)), potBefore, "nothing paid");
    }

    /// @notice A pool that fills nothing but calls back anyway is paid nothing, not `transfer(0)`.
    ///
    /// @dev V3 guards this with `inputDelta > 0` and V4/Infinity with `owed != 0`; Maverick had no
    ///      such guard, so a zero-fill callback reached `safeTransfer(pool, 0)` — which reverts for
    ///      the tokens that reject zero-value transfers. `noLiquidity` returns without calling
    ///      back, which is what a real pool is believed to do; this is the shape the Router has to
    ///      survive if one does not, and believed is not verified.
    function test_aZeroFillCallbackPaysNothing() public {
        pool.setZeroFillCallsBack(true);
        uint256 before = IERC20(tokenA).balanceOf(address(pot));

        (uint256 amountInUsed, uint256 amountOut) = _swap(true, AMOUNT, type(int32).max, address(pot));

        assertEq(amountInUsed, 0);
        assertEq(amountOut, 0);
        assertEq(IERC20(tokenA).balanceOf(address(pot)), before, "nothing may leave the Pot");
    }

    /// @notice And the payment is SKIPPED, not merely zero: against a token that refuses a
    ///         zero-value transfer, calling it at all fails the swap.
    ///
    /// @dev An ordinary token cannot tell `transfer(pool, 0)` apart from not calling it, so this is
    ///      the only shape that witnesses the guard rather than restating that no balance moved.
    function test_aZeroFillCallbackDoesNotCallTransferAtAll() public {
        MockZeroHostileERC20 hostile = new MockZeroHostileERC20();
        MockMaverickV2Pool hostilePool = new MockMaverickV2Pool(address(hostile), tokenB, RATE);
        hostile.mint(address(pot), AMOUNT);
        hostilePool.setZeroFillCallsBack(true);

        vm.prank(address(pot));
        (uint256 amountInUsed,) = IRouter(address(pot))
            .swapMaverickV2(address(hostilePool), address(hostile), true, AMOUNT, type(int32).max, address(pot));

        assertEq(amountInUsed, 0);
    }

    function _swap(
        bool tokenAIn,
        uint256 amountIn,
        int32 tickLimit,
        address recipient
    ) internal returns (uint256 amountInUsed, uint256 amountOut) {
        vm.prank(address(pot));
        return IRouter(address(pot))
            .swapMaverickV2(address(pool), tokenAIn ? tokenA : tokenB, tokenAIn, amountIn, tickLimit, recipient);
    }

    function _trySwap(
        address venue,
        address tokenIn,
        bool tokenAIn,
        uint256 amountIn
    ) internal returns (bool ok, bytes memory ret) {
        vm.prank(address(pot));
        (ok, ret) = address(pot)
            .call(
                abi.encodeCall(
                    IRouter.swapMaverickV2, (venue, tokenIn, tokenAIn, amountIn, type(int32).max, address(pot))
                )
            );
    }
}
