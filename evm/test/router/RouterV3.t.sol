// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { IUniswapV3Pool } from "../../src/interfaces/IUniswapV3Pool.sol";
import { PotFixture } from "../helpers/PotFixture.sol";
import { MockSwallowingV3Pool } from "../mocks/MockSwallowingV3Pool.sol";
import { MockUSDT } from "../mocks/MockUSDT.sol";
import { MockV3Pool } from "../mocks/MockV3Pool.sol";
import { FlashPot, MarkerRuntime, SpoofingVenue } from "./RouterFlash.t.sol";
import { ERC20Mock } from "@openzeppelin/contracts/mocks/token/ERC20Mock.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "forge-std/Test.sol";

/// @title Router V3 family
/// @notice {Router.swapV3} against every pool with Uniswap V3's `swap` selector, under each of the six
///         names the family calls back with (Uniswap, PancakeSwap, Algebra, Synthra, UnitFlow,
///         HyperSwap):
///           - an exact-input swap in either direction returns what an honest pool reported (which is
///             what the callback paid), sends the output to the recipient, and pays the pool what
///             it took — less than `amountIn` when it stopped at a price limit, with the rest left
///             in the Pot;
///           - `amountIn` is only ever an exact input: every value up to `int256` max reaches the
///             pool as a POSITIVE amount, and anything larger reverts {AmountInTooLarge} rather than
///             wrapping into the negative (exact-output) half; zero never reaches the pool;
///           - a price limit of 0 becomes the boundary on the side the swap walks toward, and any
///             other limit passes through unchanged;
///           - the callback pays once, only the pool in flight, only in the `tokenIn` the program
///             named, never more than `amountIn`, and never on the output lane;
///           - a pool that swallows a refusal and lets the swap complete has still been paid once,
///             and only what its one answered callback asked: a second callback under any name, the
///             unused part of the allowance and a callback carrying value are all refused;
///           - only the Pot can swap, and venue data handed back to a plain swap is never run.
/// @dev Plain swaps run through a real {Pot}. The pool is the shared {MockV3Pool}, honest unless a
///      misbehaviour knob says otherwise; an honest one checks it was paid in its own input token, as
///      Uniswap V3's `IIA` check does.
///      The cases that need a pool which survives a refusal use {MockSwallowingV3Pool}, which catches
///      the revert of every later callback and returns.
contract RouterV3Test is Test {
    uint256 internal constant RATE = 3000e18; // 1 tokenA = 3000 tokenB
    uint256 internal constant AMOUNT = 1e18;
    uint256 internal constant OUT = 3000e18; // AMOUNT of tokenA, in tokenB
    uint256 internal constant SEED = 1_000_000e18;
    address internal constant RECIPIENT = address(0xBEEF);

    uint160 internal constant MIN_SQRT_RATIO = 4_295_128_739;
    uint160 internal constant MAX_SQRT_RATIO = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342;

    Router internal router;
    Pot internal pot;
    MockV3Pool internal pool;

    address internal tokenA; // token0
    address internal tokenB; // token1

    function setUp() public {
        ERC20Mock first = new ERC20Mock();
        ERC20Mock second = new ERC20Mock();
        (tokenA, tokenB) =
            address(first) < address(second) ? (address(first), address(second)) : (address(second), address(first));

        router = new Router();
        pot = PotFixture.deploy(address(this), address(router));
        pool = _newPool(RATE);

        // Far more than any one swap needs, so a refusal below is the guard's and not the balance's.
        ERC20Mock(tokenA).mint(address(pot), 100 * AMOUNT);
        ERC20Mock(tokenB).mint(address(pot), 100 * OUT);
    }

    // =========================================================================
    //  A plain swap
    // =========================================================================

    /// @notice From an honest pool the Router returns the pool's own report — the input it took and the
    ///         output it sent — rather than anything it computed, and the balances move by exactly those
    ///         amounts. (`amountInUsed` is what the callback paid; see the dishonest-pool tests.) Read
    ///         back from the pool's `Swap` event, so the two cannot agree by sharing a formula.
    function test_zeroForOne_returnsWhatThePoolReports_underEveryName() public {
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            pool.setCallbackSelector(names[i]);
            _assertReports(true, AMOUNT);
        }
    }

    function test_oneForZero_returnsWhatThePoolReports_underEveryName() public {
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            pool.setCallbackSelector(names[i]);
            _assertReports(false, OUT);
        }
    }

    /// @notice The output goes where the program says, and the Pot keeps none of it.
    function test_theOutputGoesToTheRecipient() public {
        uint256 potOutBefore = IERC20(tokenB).balanceOf(address(pot));
        uint256 potInBefore = IERC20(tokenA).balanceOf(address(pot));

        (uint256 amountInUsed, uint256 amountOut) = _swap(true, AMOUNT, 0, RECIPIENT);

        assertEq(amountOut, OUT);
        assertEq(IERC20(tokenB).balanceOf(RECIPIENT), OUT, "the recipient receives the output");
        assertEq(IERC20(tokenB).balanceOf(address(pot)), potOutBefore, "the Pot receives none of it");
        assertEq(potInBefore - IERC20(tokenA).balanceOf(address(pot)), amountInUsed, "the Pot still pays");
    }

    /// @notice A pool stops at the program's price limit and takes only what it filled: the swap
    ///         reports the partial input, pays exactly that, and the unspent input never leaves the
    ///         Pot — which is what lets a split route the rest elsewhere.
    function test_aPartialFillAtThePriceLimit_leavesTheRestInThePot_underEveryName() public {
        uint256 depth = AMOUNT / 4;
        pool.setDepth(depth);
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            pool.setCallbackSelector(names[i]);
            uint256 potBefore = IERC20(tokenA).balanceOf(address(pot));
            uint256 poolBefore = IERC20(tokenA).balanceOf(address(pool));

            (uint256 amountInUsed, uint256 amountOut) = _swap(true, AMOUNT, uint160(1 << 96), address(pot));

            assertEq(amountInUsed, depth, "the partial input is reported");
            assertEq(amountOut, depth * RATE / 1e18, "with its output");
            assertEq(potBefore - IERC20(tokenA).balanceOf(address(pot)), depth, "only the fill is paid");
            assertEq(IERC20(tokenA).balanceOf(address(pool)) - poolBefore, depth, "to the pool");
        }
    }

    /// @notice A leg a split sized to zero costs nothing: `(0, 0)`, and the pool is never called —
    ///         a real pool reverts a zero amount (`AS`), which would fail the whole program.
    function test_zeroAmountIn_returnsZeroWithoutCallingThePool() public {
        vm.expectCall(address(pool), abi.encodeWithSelector(IUniswapV3Pool.swap.selector), 0);
        (uint256 amountInUsed, uint256 amountOut) = _swap(true, 0, 0, address(pot));
        assertEq(amountInUsed, 0);
        assertEq(amountOut, 0);
    }

    // =========================================================================
    //  amountIn is only ever an exact input
    // =========================================================================

    /// @notice The V3 family reads a NEGATIVE amount as an exact output, with no input bound. Every
    ///         `amountIn` the Router accepts reaches the pool positive and equal to itself, end to end:
    ///         a pool at a rate of 1 wei per 1e18 can serve the whole `int256` range for real.
    function testFuzz_amountInReachesThePoolAsAnExactInput(
        uint256 amountIn
    ) public {
        amountIn = bound(amountIn, 1, uint256(type(int256).max));
        MockV3Pool wide = _newPool(1);
        ERC20Mock(tokenB).mint(address(wide), amountIn / 1e18);
        ERC20Mock(tokenA).mint(address(pot), amountIn);
        wide.setRecording(true);
        uint256 potBefore = IERC20(tokenA).balanceOf(address(pot));

        vm.prank(address(pot));
        (uint256 amountInUsed, uint256 amountOut) =
            IRouter(address(pot)).swapV3(address(wide), tokenA, true, amountIn, 0, address(pot));

        assertGt(wide.lastAmountSpecified(), 0, "an exact input");
        assertEq(wide.lastAmountSpecified(), int256(amountIn), "of exactly amountIn");
        assertEq(amountInUsed, amountIn);
        assertEq(amountOut, amountIn / 1e18);
        assertEq(potBefore - IERC20(tokenA).balanceOf(address(pot)), amountIn, "paid in full");
    }

    /// @notice The same in both directions, by the exact calldata the pool receives.
    function testFuzz_thePoolReceivesAPositiveAmountInEitherDirection(
        uint256 amountIn,
        bool zeroForOne
    ) public {
        amountIn = bound(amountIn, 1, uint256(type(int256).max));
        uint160 boundary = zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1;
        vm.mockCall(
            address(pool), abi.encodeWithSelector(IUniswapV3Pool.swap.selector), abi.encode(int256(0), int256(0))
        );
        vm.expectCall(
            address(pool),
            abi.encodeCall(IUniswapV3Pool.swap, (address(pot), zeroForOne, int256(amountIn), boundary, bytes("")))
        );
        _swap(zeroForOne, amountIn, 0, address(pot));
    }

    /// @notice Past `int256` max, `int256(amountIn)` would wrap negative — an exact output. Refused
    ///         before the pool is called.
    function testFuzz_amountInPastInt256Max_revertsAmountInTooLarge(
        uint256 amountIn
    ) public {
        amountIn = bound(amountIn, uint256(type(int256).max) + 1, type(uint256).max);
        vm.expectCall(address(pool), abi.encodeWithSelector(IUniswapV3Pool.swap.selector), 0);
        _assertTooLarge(amountIn);
    }

    function test_theEdgesPastInt256Max_revertAmountInTooLarge() public {
        vm.expectCall(address(pool), abi.encodeWithSelector(IUniswapV3Pool.swap.selector), 0);
        _assertTooLarge(uint256(type(int256).max) + 1);
        _assertTooLarge(type(uint256).max);
    }

    /// @notice The bound is inclusive: `int256` max itself is an exact input, settled for real.
    function test_int256MaxItselfIsAnExactInput() public {
        uint256 amountIn = uint256(type(int256).max);
        MockV3Pool wide = _newPool(1);
        ERC20Mock(tokenB).mint(address(wide), amountIn / 1e18);
        ERC20Mock(tokenA).mint(address(pot), amountIn);
        wide.setRecording(true);

        vm.prank(address(pot));
        (uint256 amountInUsed,) = IRouter(address(pot)).swapV3(address(wide), tokenA, true, amountIn, 0, address(pot));

        assertEq(wide.lastAmountSpecified(), type(int256).max);
        assertEq(amountInUsed, amountIn);
    }

    // =========================================================================
    //  Price limits
    // =========================================================================

    /// @notice 0 means "no limit", and the pool reverts a limit at or past its range (`SPL`), so 0
    ///         must become the boundary one step inside the range on the side the swap walks toward.
    function test_aZeroPriceLimit_becomesTheBoundary_inBothDirections() public {
        pool.setRecording(true);
        _swap(true, AMOUNT, 0, address(pot));
        assertEq(pool.lastSqrtPriceLimitX96(), MIN_SQRT_RATIO + 1, "zeroForOne walks down");
        _swap(false, OUT, 0, address(pot));
        assertEq(pool.lastSqrtPriceLimitX96(), MAX_SQRT_RATIO - 1, "oneForZero walks up");
    }

    function testFuzz_aNonzeroPriceLimit_passesVerbatim(
        uint160 limit,
        bool zeroForOne
    ) public {
        limit = uint160(bound(limit, 1, type(uint160).max));
        pool.setRecording(true);
        _swap(zeroForOne, zeroForOne ? AMOUNT : OUT, limit, address(pot));
        assertEq(pool.lastSqrtPriceLimitX96(), limit);
    }

    // =========================================================================
    //  The callback guard
    // =========================================================================

    /// @notice A pool re-entering its callback a second time inside one swap. The first callback
    ///         consumed the gate, so the second finds no pool in flight and is refused before it can
    ///         be paid again — under each of the six names.
    function test_aSecondCallbackIsRefused_underEveryName() public {
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            pool.setCallbackSelector(names[i]);
            pool.setExtraCallbacks(1);
            uint256 potBefore = IERC20(tokenA).balanceOf(address(pot));

            (bool ok, bytes memory ret) = _trySwap(address(pool), tokenA, true, AMOUNT);
            assertFalse(ok, "a second callback in one swap must not be paid");
            assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector), "refused by the spent gate");
            assertEq(IERC20(tokenA).balanceOf(address(pot)), potBefore, "nothing paid");

            pool.setExtraCallbacks(0);
            _swap(true, AMOUNT, 0, address(pot));
            assertEq(potBefore - IERC20(tokenA).balanceOf(address(pot)), AMOUNT, "an honest swap pays once");
        }
    }

    /// @notice A pool calling back a second time under ANOTHER name. Every name shares the one
    ///         gate, so whichever name paid first, the second is refused — for every ordered pair of
    ///         the six names, each name twice included.
    function test_aSecondCallbackUnderAnyNameIsRefused_everyPairOfNames() public {
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            for (uint256 j = 0; j < names.length; j++) {
                pool.setCallbackSelector(names[i]);
                pool.setAfterCallback(
                    address(pot), abi.encodeWithSelector(names[j], int256(AMOUNT), -int256(OUT), bytes(""))
                );
                uint256 potBefore = IERC20(tokenA).balanceOf(address(pot));

                (bool ok, bytes memory ret) = _trySwap(address(pool), tokenA, true, AMOUNT);
                assertFalse(ok, "a second callback in one swap must not be paid, under any name");
                assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector), "refused by the spent gate");
                assertEq(IERC20(tokenA).balanceOf(address(pot)), potBefore, "nothing paid");
            }
        }
    }

    /// @notice A pool paid under one name asks again under each of the six names and swallows every
    ///         refusal, so the swap completes. The Pot, which holds enough to pay many times over,
    ///         has paid `amountIn` exactly once, and each late ask was refused `UnauthorizedCallback`:
    ///         for every ordered pair of the six names, each name twice included.
    ///
    /// @dev {MockV3Pool} bubbles the refusal, which reverts the swap and the first payment with it,
    ///      so `test_aSecondCallbackUnderAnyNameIsRefused_everyPairOfNames` cannot show a completed
    ///      swap. A dishonest pool has to catch the refusal to keep what it was paid, and this is that
    ///      pool.
    function test_aSwallowedRefusalStillPaysOnce_everyPairOfNames() public {
        MockSwallowingV3Pool swallower = _newSwallowingPool();
        bytes4[6] memory names = _names();
        bytes memory refusal = abi.encodeWithSelector(Router.UnauthorizedCallback.selector);
        for (uint256 i = 0; i < names.length; i++) {
            swallower.arm(names[i], int256(AMOUNT), _everyName(), int256(AMOUNT), refusal, false);
            uint256 potBefore = IERC20(tokenA).balanceOf(address(pot));
            uint256 poolBefore = IERC20(tokenA).balanceOf(address(swallower));

            (uint256 amountInUsed, uint256 amountOut) = _swapThrough(address(swallower), AMOUNT);

            assertEq(amountInUsed, AMOUNT, "the swap reports one payment");
            assertEq(amountOut, OUT, "and the output the pool sent");
            assertEq(potBefore - IERC20(tokenA).balanceOf(address(pot)), AMOUNT, "the Pot paid amountIn exactly once");
            assertEq(IERC20(tokenA).balanceOf(address(swallower)) - poolBefore, AMOUNT, "the pool received it once");
            assertEq(swallower.accepted(), 0, "no later callback was answered");
            assertEq(swallower.refusedAsExpected(), names.length, "each of the six names was refused");
            assertEq(swallower.refusedOtherwise(), 0, "and for no other reason");
        }
    }

    /// @notice A pool takes a quarter of `amountIn` under one name, then asks for the other three
    ///         quarters under each of the six. The cap is per callback and the gate is one-shot, so
    ///         what the first callback left of the allowance cannot be claimed under any name: the
    ///         swap reports and pays only the first ask.
    function test_theUnusedAllowanceCannotBeClaimed_underEveryName() public {
        MockSwallowingV3Pool swallower = _newSwallowingPool();
        bytes4[6] memory names = _names();
        bytes memory refusal = abi.encodeWithSelector(Router.UnauthorizedCallback.selector);
        uint256 part = AMOUNT / 4;
        for (uint256 i = 0; i < names.length; i++) {
            swallower.arm(names[i], int256(part), _everyName(), int256(AMOUNT - part), refusal, false);
            uint256 potBefore = IERC20(tokenA).balanceOf(address(pot));

            (uint256 amountInUsed,) = _swapThrough(address(swallower), AMOUNT);

            assertEq(amountInUsed, part, "only the first ask is reported");
            assertEq(potBefore - IERC20(tokenA).balanceOf(address(pot)), part, "and only the first ask is paid");
            assertEq(swallower.accepted(), 0, "no later callback was answered");
            assertEq(swallower.refusedAsExpected(), names.length, "each of the six names was refused");
            assertEq(swallower.refusedOtherwise(), 0, "and for no other reason");
        }
    }

    /// @notice A callback carrying value is refused under every name, with empty revert data: the
    ///         callbacks are not payable, and that check comes before the gate is read. The Pot takes
    ///         none of the ETH, and the gate survives: the same pool's plain callback is then paid,
    ///         once.
    ///
    /// @dev The pool is funded, so the refusal is the Router's and not the pool's own lack of ETH.
    function test_aCallbackCarryingValueIsRefused_underEveryName() public {
        MockSwallowingV3Pool swallower = _newSwallowingPool();
        vm.deal(address(swallower), 1 ether);
        bytes4[6] memory names = _names();
        bytes4[] memory none = new bytes4[](0);
        for (uint256 i = 0; i < names.length; i++) {
            swallower.arm(names[i], int256(AMOUNT), none, int256(0), bytes(""), true);
            uint256 potBefore = IERC20(tokenA).balanceOf(address(pot));
            uint256 potEthBefore = address(pot).balance;

            (uint256 amountInUsed,) = _swapThrough(address(swallower), AMOUNT);

            assertTrue(swallower.valueAttemptMade(), "the pool tried a callback carrying 1 wei");
            assertFalse(swallower.valueAttemptOk(), "a callback carrying value is refused");
            assertEq(swallower.valueAttemptReturnSize(), 0, "by the non-payable check: empty revert data");
            assertEq(address(pot).balance, potEthBefore, "the Pot took no ETH");
            assertEq(amountInUsed, AMOUNT, "the refused attempt did not spend the gate");
            assertEq(potBefore - IERC20(tokenA).balanceOf(address(pot)), AMOUNT, "the plain callback is paid once");
        }
    }

    /// @notice A pool asking for more than `amountIn`, by as little as one wei. The Pot holds enough
    ///         to pay, so the refusal is the cap's: a dishonest pool takes at most what the program
    ///         offered.
    function test_anInflatedInputIsRefused_underEveryName() public {
        pool.setInputAdjustment(1);
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            pool.setCallbackSelector(names[i]);
            (bool ok, bytes memory ret) = _trySwap(address(pool), tokenA, true, AMOUNT);
            assertFalse(ok, "an inflated input must not be paid");
            assertEq(ret, abi.encodeWithSelector(Router.InputExceedsAuthorized.selector, AMOUNT + 1, AMOUNT));
        }
    }

    /// @notice A pool asking to be paid on its OUTPUT lane too. Only the input lane is ever paid, and
    ///         a positive output lane is not an exact-input swap, so it is refused rather than ignored.
    function test_anOutputLaneAskIsRefused_underEveryName() public {
        pool.setOutputLaneAsk(int256(OUT) + 1);
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            pool.setCallbackSelector(names[i]);
            (bool ok, bytes memory ret) = _trySwap(address(pool), tokenA, true, AMOUNT);
            assertFalse(ok, "an output-lane ask must not be paid");
            assertEq(ret, abi.encodeWithSelector(Router.SettleDeltasNotExactInput.selector, int256(AMOUNT), int256(1)));
        }
    }

    /// @notice The lanes read from the RECORDED direction, not from the deltas' signs — the
    ///         `oneForZero` half of {test_anOutputLaneAskIsRefused_underEveryName}.
    ///
    /// @dev This is the guard that stops the Router paying `tokenIn` an amount denominated in
    ///      `tokenOut`. Every other malformed-delta case here runs `zeroForOne`, where a sign-led
    ///      Router and a direction-led one choose the same lane and are observationally identical.
    ///      At `oneForZero` with an output-lane ask they diverge: the direction says the input lane
    ///      is `amount1`, while the sign says it is the positive `amount0` — the output lane. The
    ///      deleted `RouterQuoteSignGuard.t.sol` was the only thing covering this.
    function test_anOutputLaneAskIsRefused_oneForZero() public {
        pool.setOutputLaneAsk(int256(OUT) + 1);
        (bool ok, bytes memory ret) = _trySwap(address(pool), tokenB, false, AMOUNT);
        assertFalse(ok, "an output-lane ask must not be paid, in either direction");
        assertEq(bytes4(ret), Router.SettleDeltasNotExactInput.selector);
        (int256 inputDelta, int256 outputDelta) = abi.decode(_args(ret), (int256, int256));
        assertEq(inputDelta, int256(AMOUNT), "the input lane is the direction's, not the sign's");
        assertGt(outputDelta, 0);
    }

    /// @notice `amountInUsed` is what the Router PAID, not what the pool says it took.
    ///
    /// @dev The two are not the same number. The callback pays whatever input lane the pool asks
    ///      for there; `swap`'s return value is a separate claim the pool makes afterwards, and a
    ///      pool can take the full input and then report zero — which passes every delta check,
    ///      since `(0, 0)` is a well-formed exact-input result.
    ///
    ///      A consumer splitting an aggregate with `remaining -= amountInUsed` would then re-offer
    ///      input the Pot has already spent, and an output-only floor cannot see it: the second,
    ///      honest leg meets the floor on its own.
    function test_amountInUsedIsWhatWasPaid_notWhatThePoolClaims() public {
        pool.setUnderreportReturn(true);
        uint256 before = IERC20(tokenA).balanceOf(address(pot));

        (uint256 amountInUsed,) = _swap(true, AMOUNT, 0, address(pot));

        assertEq(before - IERC20(tokenA).balanceOf(address(pot)), AMOUNT, "the Pot paid the full input");
        assertEq(amountInUsed, AMOUNT, "a pool's own report must not be the reported spend");
    }

    /// @notice A leg that pays nothing reports nothing, even after a leg that paid.
    ///
    /// @dev The slot the payment is recorded in is reused by every leg, so arming a swap has to
    ///      clear it rather than leave the previous leg's figure for a pool that never calls back.
    function test_aLegThatPaysNothingReportsNothing_afterOneThatPaid() public {
        _swap(true, AMOUNT, 0, address(pot));

        MockV3Pool silent = _newPool(RATE);
        silent.setSkipCallback(true);
        vm.prank(address(pot));
        (uint256 amountInUsed,) = IRouter(address(pot)).swapV3(address(silent), tokenA, true, AMOUNT, 0, address(pot));

        assertEq(amountInUsed, 0, "a leg that paid nothing must not report the previous leg's payment");
    }

    /// @notice A pool reporting that it owes the Pot input. Nothing is paid in the callback, and the
    ///         swap's return refuses the report rather than cast it into an enormous `amountInUsed`.
    function test_aPoolReportingOwedInputIsRefused() public {
        pool.setInputAdjustment(-int256(AMOUNT) - 1);
        (bool ok, bytes memory ret) = _trySwap(address(pool), tokenA, true, AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.SettleDeltasNotExactInput.selector, int256(-1), -int256(OUT)));
    }

    /// @notice The same report made in the callback, with the swap then returning `(0, 0)`, under
    ///         every name.
    ///
    /// @dev Both checks on the deltas the swap returns pass for `(0, 0)`, so the callback's own check
    ///      is the only one that sees the input lane. Without it nothing is paid, the leg is
    ///      recorded as having paid a negative amount, and {Router.swapV3} returns it cast to an
    ///      enormous `amountInUsed`.
    function test_aNegativeInputLaneInTheCallbackIsRefused_whateverTheSwapReturns_underEveryName() public {
        pool.setInputAdjustment(-int256(AMOUNT) - 1);
        pool.setUnderreportReturn(true);
        uint256 before = IERC20(tokenA).balanceOf(address(pot));
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            pool.setCallbackSelector(names[i]);

            (bool ok, bytes memory ret) = _trySwap(address(pool), tokenA, true, AMOUNT);

            assertFalse(ok);
            assertEq(bytes4(ret), Router.SettleDeltasNotExactInput.selector);
            assertEq(IERC20(tokenA).balanceOf(address(pot)), before, "nothing was paid");
        }
    }

    /// @notice A pool that never called back leaves its gate open until the swap returns. The swap
    ///         closes it, so the same pool calling back later in the transaction is refused.
    function test_aPoolThatNeverCalledBack_cannotCallBackLater_underEveryName() public {
        pool.setSkipCallback(true);
        _swap(true, AMOUNT, 0, address(pot));

        _assertEveryNameRefuses(address(pool));
    }

    /// @notice A pool that never calls back AND asks on its output lane. The post-swap check is the
    ///         only thing left to refuse it, since the callback's check never runs.
    ///
    /// @dev `|| outputDelta > 0` in {Router._swapV3} had no witness: every other output-lane-ask
    ///      test lets the pool call back, where the callback's own check fires first. Skipping the
    ///      callback is the one configuration that reaches the post-swap clause, so without this
    ///      the clause could be deleted and the suite would stay green.
    function test_anOutputLaneAskFromAPoolThatNeverCallsBack_isRefused() public {
        pool.setSkipCallback(true);
        pool.setOutputLaneAsk(int256(OUT) + 1);
        (bool ok, bytes memory ret) = _trySwap(address(pool), tokenA, true, AMOUNT);
        assertFalse(ok, "the post-swap check must refuse an output-lane ask");
        assertEq(ret, abi.encodeWithSelector(Router.SettleDeltasNotExactInput.selector, int256(AMOUNT), int256(1)));
    }

    /// @notice With no swap in flight there is no pool to be, so every caller is refused — including
    ///         one that guesses a real pool's arguments.
    function test_aCallbackWithNoSwapInFlightIsRefused_underEveryName() public {
        _assertEveryNameRefuses(address(0xBAD));
        _assertEveryNameRefuses(address(pool));
    }

    /// @notice A third party calling back WHILE a swap is in flight is not the pool being driven.
    function test_aForeignCallerMidSwapIsRefused_underEveryName() public {
        bytes4[6] memory names = _names();
        SpoofingVenue spoof = new SpoofingVenue();
        for (uint256 i = 0; i < names.length; i++) {
            spoof.setCallback(abi.encodeWithSelector(names[i], int256(AMOUNT), -int256(OUT), bytes("")));
            (bool ok, bytes memory ret) = _trySwap(address(spoof), tokenA, true, AMOUNT);
            assertFalse(ok);
            assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector));
        }
    }

    /// @notice Two swaps in one transaction, then both pools try every name. Closing the gate retires
    ///         the whole record: the token and allowance left in the other slots are unreachable.
    function test_finishedSwapsCannotBeReplayed_underEveryName() public {
        MockV3Pool other = _newPool(RATE);
        _swap(true, AMOUNT, 0, address(pot));
        vm.prank(address(pot));
        IRouter(address(pot)).swapV3(address(other), tokenA, true, AMOUNT, 0, address(pot));

        _assertEveryNameRefuses(address(pool));
        _assertEveryNameRefuses(address(other));
    }

    /// @notice Only the Pot may swap — through the Pot from outside, and on the bare Router.
    function test_swapV3_isOnlySelf() public {
        vm.expectRevert(Router.UnauthorizedCaller.selector);
        IRouter(address(pot)).swapV3(address(pool), tokenA, true, AMOUNT, 0, address(pot));

        vm.expectRevert(Router.UnauthorizedCaller.selector);
        router.swapV3(address(pool), tokenA, true, AMOUNT, 0, address(pot));
    }

    // =========================================================================
    //  Tokens
    // =========================================================================

    /// @notice USDT returns nothing from `transfer`, so a payment that decoded a `bool` would revert.
    ///         Both sides USDT-shaped, both directions: the pool's output and the Router's payment.
    function test_usdtStyleTokensSettle_inBothDirections() public {
        MockUSDT first = new MockUSDT();
        MockUSDT second = new MockUSDT();
        (MockUSDT usdt0, MockUSDT usdt1) = address(first) < address(second) ? (first, second) : (second, first);
        MockV3Pool usdtPool = new MockV3Pool(address(usdt0), address(usdt1), 100, 1e18);
        usdt0.mint(address(usdtPool), SEED);
        usdt1.mint(address(usdtPool), SEED);
        usdt0.mint(address(pot), AMOUNT);

        vm.prank(address(pot));
        (uint256 amountInUsed, uint256 amountOut) =
            IRouter(address(pot)).swapV3(address(usdtPool), address(usdt0), true, AMOUNT, 0, address(pot));
        assertEq(amountInUsed, AMOUNT);
        assertEq(amountOut, AMOUNT);
        assertEq(usdt0.balanceOf(address(pot)), 0, "paid in USDT");
        assertEq(usdt1.balanceOf(address(pot)), AMOUNT, "and paid out in USDT");

        vm.prank(address(pot));
        IRouter(address(pot)).swapV3(address(usdtPool), address(usdt1), false, AMOUNT, 0, address(pot));
        assertEq(usdt0.balanceOf(address(pot)), AMOUNT, "back the other way");
        assertEq(usdt1.balanceOf(address(pot)), 0);
    }

    /// @notice `tokenIn` is the program's, not the pool's: the Pot holds a third token C, the program
    ///         names C on an (A, B) pool, and the Router pays in C — which the honest pool refuses, so
    ///         the swap reverts and the Pot keeps its C. The pool could not have chosen C itself.
    function test_tokenInIsPinned_anHonestPoolRefusesAnotherToken_underEveryName() public {
        ERC20Mock tokenC = new ERC20Mock();
        tokenC.mint(address(pot), 10 * AMOUNT);
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            pool.setCallbackSelector(names[i]);
            (bool ok, bytes memory ret) = _trySwap(address(pool), address(tokenC), true, AMOUNT);
            assertFalse(ok, "paid in the wrong token");
            assertEq(ret, abi.encodeWithSignature("Error(string)", "IIA"), "refused by the pool's own check");
            assertEq(tokenC.balanceOf(address(pot)), 10 * AMOUNT, "the Pot keeps its C");
            assertEq(tokenC.balanceOf(address(pool)), 0);
        }
    }

    /// @notice A plain swap arms no program, so data a pool hands back is never run — even data a pool
    ///         chose itself. The host's engine reverts for ANY program, so a swap that succeeds ran
    ///         none; and the Router sent the pool no data at all.
    function test_aPlainSwapNeverRunsVenueData_underEveryName() public {
        FlashPot host = new FlashPot(address(router), address(new MarkerRuntime()));
        ERC20Mock(tokenA).mint(address(host), 10 * AMOUNT);
        pool.setTamperedData(hex"c0ffee");
        pool.setRecording(true);
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            pool.setCallbackSelector(names[i]);
            vm.prank(address(host));
            (uint256 amountInUsed,) =
                IRouter(address(host)).swapV3(address(pool), tokenA, true, AMOUNT, 0, address(host));
            assertEq(amountInUsed, AMOUNT, "the swap settled without running the pool's data");
            assertEq(pool.lastData(), "", "a plain swap sends the pool no data");
        }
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

    /// @dev {_names} as a dynamic array, which is what {MockSwallowingV3Pool.arm} takes.
    function _everyName() internal pure returns (bytes4[] memory all) {
        bytes4[6] memory names = _names();
        all = new bytes4[](names.length);
        for (uint256 i = 0; i < names.length; i++) {
            all[i] = names[i];
        }
    }

    function _newPool(
        uint256 rate
    ) internal returns (MockV3Pool p) {
        p = new MockV3Pool(tokenA, tokenB, 500, rate);
        ERC20Mock(tokenA).mint(address(p), SEED);
        ERC20Mock(tokenB).mint(address(p), SEED);
    }

    /// @dev A swallowing pool that pays out `OUT` of tokenB per swap, with far more than any test asks.
    function _newSwallowingPool() internal returns (MockSwallowingV3Pool p) {
        p = new MockSwallowingV3Pool(tokenB, OUT);
        ERC20Mock(tokenB).mint(address(p), SEED);
    }

    function _assertReports(
        bool zeroForOne,
        uint256 amountIn
    ) internal {
        (address tokenIn, address tokenOut) = zeroForOne ? (tokenA, tokenB) : (tokenB, tokenA);
        uint256 potInBefore = IERC20(tokenIn).balanceOf(address(pot));
        uint256 potOutBefore = IERC20(tokenOut).balanceOf(address(pot));
        uint256 poolInBefore = IERC20(tokenIn).balanceOf(address(pool));

        vm.recordLogs();
        (uint256 amountInUsed, uint256 amountOut) = _swap(zeroForOne, amountIn, 0, address(pot));
        (int256 amount0, int256 amount1) = _reported();
        (int256 inputLane, int256 outputLane) = zeroForOne ? (amount0, amount1) : (amount1, amount0);

        assertEq(amountInUsed, uint256(inputLane), "amountInUsed is the pool's input lane");
        assertEq(amountOut, uint256(-outputLane), "amountOut is the pool's output lane");
        assertEq(amountInUsed, amountIn, "an honest full fill takes all of amountIn");
        assertEq(potInBefore - IERC20(tokenIn).balanceOf(address(pot)), amountInUsed, "the Pot paid it");
        assertEq(IERC20(tokenIn).balanceOf(address(pool)) - poolInBefore, amountInUsed, "to the pool");
        assertEq(IERC20(tokenOut).balanceOf(address(pot)) - potOutBefore, amountOut, "and received the output");
    }

    /// @dev The `(amount0, amount1)` of the last `Swap` the pool emitted.
    function _reported() internal returns (int256 amount0, int256 amount1) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = logs.length; i > 0; i--) {
            if (logs[i - 1].emitter == address(pool) && logs[i - 1].topics[0] == MockV3Pool.Swap.selector) {
                (amount0, amount1) = abi.decode(logs[i - 1].data, (int256, int256));
                return (amount0, amount1);
            }
        }
        revert("no Swap event");
    }

    function _assertTooLarge(
        uint256 amountIn
    ) internal {
        (bool ok, bytes memory ret) = _trySwap(address(pool), tokenA, true, amountIn);
        assertFalse(ok, "an amountIn past int256 must not reach the pool");
        assertEq(ret, abi.encodeWithSelector(Router.AmountInTooLarge.selector, amountIn));
    }

    /// @dev `caller` calls back under every name, as a pool would, and is refused by the guard.
    function _assertEveryNameRefuses(
        address caller
    ) internal {
        uint256 potBefore = IERC20(tokenA).balanceOf(address(pot));
        bytes4[6] memory names = _names();
        for (uint256 i = 0; i < names.length; i++) {
            vm.prank(caller);
            (bool ok, bytes memory ret) =
                address(pot).call(abi.encodeWithSelector(names[i], int256(AMOUNT), -int256(OUT), bytes("")));
            assertFalse(ok, "an unauthorized callback must not be paid");
            assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector), "refused by the guard");
        }
        assertEq(IERC20(tokenA).balanceOf(address(pot)), potBefore, "nothing paid");
    }

    function _swap(
        bool zeroForOne,
        uint256 amountIn,
        uint160 limit,
        address recipient
    ) internal returns (uint256 amountInUsed, uint256 amountOut) {
        vm.prank(address(pot));
        return IRouter(address(pot))
            .swapV3(address(pool), zeroForOne ? tokenA : tokenB, zeroForOne, amountIn, limit, recipient);
    }

    /// @dev A plain exact-input swap of `amountIn` of tokenA through `venue`, as the Pot, with the
    ///      output paid to the Pot.
    function _swapThrough(
        address venue,
        uint256 amountIn
    ) internal returns (uint256 amountInUsed, uint256 amountOut) {
        vm.prank(address(pot));
        return IRouter(address(pot)).swapV3(venue, tokenA, true, amountIn, 0, address(pot));
    }

    function _trySwap(
        address venue,
        address tokenIn,
        bool zeroForOne,
        uint256 amountIn
    ) internal returns (bool ok, bytes memory ret) {
        vm.prank(address(pot));
        (ok, ret) = address(pot)
            .call(abi.encodeCall(IRouter.swapV3, (venue, tokenIn, zeroForOne, amountIn, uint160(0), address(pot))));
    }

    /// @dev A revert payload's arguments, with the selector stripped.
    function _args(
        bytes memory ret
    ) internal pure returns (bytes memory args) {
        args = new bytes(ret.length - 4);
        for (uint256 i = 0; i < args.length; i++) {
            args[i] = ret[i + 4];
        }
    }
}
