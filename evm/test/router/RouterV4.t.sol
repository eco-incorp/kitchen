// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { Currency, IPoolManager, IUnlockCallback, PoolKey, SwapParams } from "../../src/interfaces/IUniswapV4.sol";
import { PotFixture } from "../helpers/PotFixture.sol";
import { MockV4PoolManager } from "../mocks/MockFlashAccounting.sol";
import { MockUSDT } from "../mocks/MockUSDT.sol";
import { FlashPot, MarkerRuntime, SpoofingVenue } from "./RouterFlash.t.sol";
import { ERC20Mock } from "@openzeppelin/contracts/mocks/token/ERC20Mock.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "forge-std/Test.sol";

/// @title Router Uniswap V4
/// @notice {Router.swapV4} through a PoolManager's unlock:
///           - an exact-input swap in either direction takes the output to the recipient and settles
///             the input — ERC20 by `sync`/transfer/`settle`, native by `settle{value}` out of the
///             ETH the Pot already holds, and native output arrives as raw ETH; the manager's own
///             exit check accepting the unlock is what proves it was settled;
///           - the manager is always asked for a NEGATIVE amount equal to `-amountIn` (V4's exact
///             input), anything past `int256` max reverts {AmountInTooLarge}, zero never unlocks, a
///             limit of 0 becomes the boundary, and the pool's hooks receive empty `hookData`;
///           - what a hook's return delta could ask beyond an exact input is refused rather than
///             paid: a negative output lane, input owed beyond `amountIn`, input owed TO the Pot;
///           - `unlockCallback` answers only the manager this swap unlocked, only while it is in
///             flight, and only once; only the Pot can swap; a payload the manager re-wraps around a
///             program is not run on a plain swap; and a payload whose head points outside it is
///             refused.
/// @dev Plain swaps run through a real {Pot} against {MockV4PoolManager}, whose `unlock` reverts
///      `CurrencyNotSettled` unless every delta is back to zero on exit.
contract RouterV4Test is Test {
    uint256 internal constant RATE = 3000e18; // 1 currency0 = 3000 currency1
    uint256 internal constant AMOUNT = 1e18;
    uint256 internal constant OUT = 3000e18;
    uint256 internal constant SEED = 1_000_000e18;
    address internal constant RECIPIENT = address(0xBEEF);

    uint160 internal constant MIN_SQRT_RATIO = 4_295_128_739;
    uint160 internal constant MAX_SQRT_RATIO = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342;

    Router internal router;
    Pot internal pot;
    MockV4PoolManager internal manager;
    address internal tokenA; // currency0
    address internal tokenB; // currency1

    function setUp() public {
        ERC20Mock first = new ERC20Mock();
        ERC20Mock second = new ERC20Mock();
        (tokenA, tokenB) =
            address(first) < address(second) ? (address(first), address(second)) : (address(second), address(first));

        router = new Router();
        pot = PotFixture.deploy(address(this), address(router));
        manager = _newManager();
        ERC20Mock(tokenA).mint(address(pot), 100 * AMOUNT);
        ERC20Mock(tokenB).mint(address(pot), 100 * OUT);
    }

    // =========================================================================
    //  ERC20 and native
    // =========================================================================

    /// @notice The manager accepting the unlock is the settlement proof: it reverts unless the input
    ///         was paid and the output taken in full. Both directions, returns equal to the deltas.
    function test_erc20_zeroForOne_settles() public {
        _assertSettles(_key(tokenA, tokenB), true, AMOUNT, OUT);
    }

    function test_erc20_oneForZero_settles() public {
        _assertSettles(_key(tokenA, tokenB), false, OUT, AMOUNT);
    }

    /// @notice V4 keys ETH as the native currency, not WETH. Selling it settles by `settle{value}`
    ///         out of the ETH the Pot already holds — there is no transfer to make. The mock's `sync`
    ///         of the native currency reverts, so this also shows the native path makes none.
    function test_nativeInput_settlesByValue() public {
        PoolKey memory key = _key(address(0), tokenB);
        vm.deal(address(pot), AMOUNT);
        uint256 managerEthBefore = address(manager).balance;

        vm.prank(address(pot));
        (uint256 amountInUsed, uint256 amountOut) = IRouter(address(pot))
            .swapV4(address(manager), key, Currency.unwrap(key.currency0), true, AMOUNT, 0, RECIPIENT);

        assertEq(amountInUsed, AMOUNT);
        assertEq(amountOut, OUT);
        assertEq(address(pot).balance, 0, "the Pot's ETH paid the input");
        assertEq(address(manager).balance - managerEthBefore, AMOUNT, "and reached the manager");
        assertEq(IERC20(tokenB).balanceOf(RECIPIENT), OUT, "the recipient receives the output");
    }

    /// @notice A Pot short of the native input cannot fake a value settle.
    function test_nativeInput_withoutTheEth_reverts() public {
        vm.deal(address(pot), AMOUNT - 1);
        vm.prank(address(pot));
        (bool ok,) = address(pot)
            .call(
                abi.encodeCall(
                    IRouter.swapV4,
                    (address(manager), _key(address(0), tokenB), address(0), true, AMOUNT, 0, address(pot))
                )
            );
        assertFalse(ok, "settle{value} cannot spend ETH the Pot does not hold");
        // The balance after a reverted call is the balance before it, whatever failed — so it says
        // nothing on its own. What this test is about is that the Pot was one wei short and the
        // swap did not proceed, so the shortfall is what gets asserted.
        assertEq(address(pot).balance, AMOUNT - 1, "the Pot still holds exactly what it started with");
        assertLt(address(pot).balance, AMOUNT, "and that is less than the swap needed");
    }

    /// @notice Buying the native currency: `take` sends raw ETH, to the Pot (its `receive`) or to any
    ///         recipient.
    function test_nativeOutput_arrivesAsEth() public {
        PoolKey memory key = _key(address(0), tokenB);

        vm.prank(address(pot));
        (uint256 amountInUsed, uint256 amountOut) = IRouter(address(pot))
            .swapV4(address(manager), key, Currency.unwrap(key.currency1), false, OUT, 0, address(pot));
        assertEq(amountInUsed, OUT);
        assertEq(amountOut, AMOUNT);
        assertEq(address(pot).balance, AMOUNT, "the Pot receives ETH");

        vm.prank(address(pot));
        IRouter(address(pot)).swapV4(address(manager), key, Currency.unwrap(key.currency1), false, OUT, 0, RECIPIENT);
        assertEq(RECIPIENT.balance, AMOUNT, "and so does any recipient");
    }

    /// @notice The hooks get no data: the argument cost every leg gas and no consumer routes a pool
    ///         whose hooks need it.
    function test_theManagerReceivesEmptyHookData() public {
        manager.setRecording(true);
        _swap(_key(tokenA, tokenB), true, AMOUNT, 0, address(pot));
        assertEq(manager.lastHookData(), "", "empty hookData");
        assertTrue(manager.lastZeroForOne(), "the direction the program named");
    }

    /// @notice A pool that reaches the program's price limit fills less; the partial input is what is
    ///         settled, and the rest stays in the Pot.
    function test_aPartialFillAtThePriceLimit_leavesTheRestInThePot() public {
        uint256 depth = AMOUNT / 4;
        manager.setDepth(depth);
        uint256 potBefore = IERC20(tokenA).balanceOf(address(pot));

        (uint256 amountInUsed, uint256 amountOut) =
            _swap(_key(tokenA, tokenB), true, AMOUNT, uint160(1 << 96), address(pot));

        assertEq(amountInUsed, depth, "the partial input is reported");
        assertEq(amountOut, depth * RATE / 1e18);
        assertEq(potBefore - IERC20(tokenA).balanceOf(address(pot)), depth, "only the fill is paid");
    }

    function test_aZeroPriceLimit_becomesTheBoundary_inBothDirections() public {
        manager.setRecording(true);
        _swap(_key(tokenA, tokenB), true, AMOUNT, 0, address(pot));
        assertEq(manager.lastSqrtPriceLimitX96(), MIN_SQRT_RATIO + 1, "zeroForOne walks down");
        _swap(_key(tokenA, tokenB), false, OUT, 0, address(pot));
        assertEq(manager.lastSqrtPriceLimitX96(), MAX_SQRT_RATIO - 1, "oneForZero walks up");
    }

    function testFuzz_aNonzeroPriceLimit_passesVerbatim(
        uint160 limit,
        bool zeroForOne
    ) public {
        limit = uint160(bound(limit, 1, type(uint160).max));
        manager.setRecording(true);
        _swap(_key(tokenA, tokenB), zeroForOne, zeroForOne ? AMOUNT : OUT, limit, address(pot));
        assertEq(manager.lastSqrtPriceLimitX96(), limit);
    }

    function test_zeroAmountIn_returnsZeroWithoutUnlocking() public {
        vm.expectCall(address(manager), abi.encodeWithSelector(IPoolManager.unlock.selector), 0);
        (uint256 amountInUsed, uint256 amountOut) = _swap(_key(tokenA, tokenB), true, 0, 0, address(pot));
        assertEq(amountInUsed, 0);
        assertEq(amountOut, 0);
    }

    // =========================================================================
    //  amountIn is only ever an exact input
    // =========================================================================

    /// @notice V4 reads a POSITIVE amount as an exact output. Every `amountIn` the Router accepts
    ///         reaches the manager as exactly `-amountIn`, in either direction.
    function testFuzz_theManagerReceivesMinusAmountIn(
        uint256 amountIn,
        bool zeroForOne
    ) public {
        amountIn = bound(amountIn, 1, uint256(type(int256).max));
        PoolKey memory key = _key(tokenA, tokenB);
        uint160 boundary = zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1;
        // A zero delta: nothing to take or settle, so any amount completes.
        vm.mockCall(address(manager), abi.encodeWithSelector(IPoolManager.swap.selector), abi.encode(int256(0)));
        vm.expectCall(
            address(manager),
            abi.encodeCall(
                IPoolManager.swap,
                (
                    key,
                    SwapParams({
                        zeroForOne: zeroForOne, amountSpecified: -int256(amountIn), sqrtPriceLimitX96: boundary
                    }),
                    bytes("")
                )
            )
        );
        _swap(key, zeroForOne, amountIn, 0, address(pot));
    }

    /// @notice And settles for real across a range the mock's ledger can carry.
    function testFuzz_anExactInputSettles(
        uint256 amountIn
    ) public {
        amountIn = bound(amountIn, 1, 1e30);
        ERC20Mock(tokenA).mint(address(pot), amountIn);
        ERC20Mock(tokenB).mint(address(manager), amountIn * RATE / 1e18);
        manager.setRecording(true);

        (uint256 amountInUsed, uint256 amountOut) = _swap(_key(tokenA, tokenB), true, amountIn, 0, address(pot));

        assertEq(manager.lastAmountSpecified(), -int256(amountIn));
        assertEq(amountInUsed, amountIn);
        assertEq(amountOut, amountIn * RATE / 1e18);
    }

    /// @notice Past `int256` max, `-int256(amountIn)` is not negative. Refused before any unlock.
    function testFuzz_amountInPastInt256Max_revertsAmountInTooLarge(
        uint256 amountIn
    ) public {
        amountIn = bound(amountIn, uint256(type(int256).max) + 1, type(uint256).max);
        vm.expectCall(address(manager), abi.encodeWithSelector(IPoolManager.unlock.selector), 0);
        _assertTooLarge(amountIn);
    }

    function test_theEdgesPastInt256Max_revertAmountInTooLarge() public {
        vm.expectCall(address(manager), abi.encodeWithSelector(IPoolManager.unlock.selector), 0);
        _assertTooLarge(uint256(type(int256).max) + 1);
        _assertTooLarge(type(uint256).max);
    }

    /// @notice The bound is inclusive: `int256` max itself reaches the manager as `-type(int256).max`.
    function test_int256MaxItselfIsAnExactInput() public {
        PoolKey memory key = _key(tokenA, tokenB);
        vm.mockCall(address(manager), abi.encodeWithSelector(IPoolManager.swap.selector), abi.encode(int256(0)));
        vm.expectCall(
            address(manager),
            abi.encodeCall(
                IPoolManager.swap,
                (
                    key,
                    SwapParams({
                        zeroForOne: true, amountSpecified: -type(int256).max, sqrtPriceLimitX96: MIN_SQRT_RATIO + 1
                    }),
                    bytes("")
                )
            )
        );
        _swap(key, true, uint256(type(int256).max), 0, address(pot));
    }

    // =========================================================================
    //  What a hook could ask for is refused
    // =========================================================================

    /// @notice A hook's return delta taking more of the output currency than the swap produced leaves
    ///         the Pot OWING tokenOut — a currency it never offered to pay. The Pot could pay it; the
    ///         refusal is the Router's. A hook taking exactly the output leaves a zero lane, which is
    ///         not a debt and settles.
    function test_aNegativeOutputLaneIsRefused() public {
        manager.setHookOutputTake(OUT + 5);
        (bool ok, bytes memory ret) = _trySwap(address(manager), true, AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.SettleDeltasNotExactInput.selector, -int256(AMOUNT), int256(-5)));

        manager.setHookOutputTake(OUT);
        (uint256 amountInUsed, uint256 amountOut) = _swap(_key(tokenA, tokenB), true, AMOUNT, 0, address(pot));
        assertEq(amountInUsed, AMOUNT);
        assertEq(amountOut, 0, "a zero lane is not a debt");
    }

    /// @notice A hook charging input on top of the swap: the input owed would exceed `amountIn`.
    function test_inputOwedBeyondAmountInIsRefused() public {
        manager.setHookInputCharge(1);
        (bool ok, bytes memory ret) = _trySwap(address(manager), true, AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.InputExceedsAuthorized.selector, AMOUNT + 1, AMOUNT));
    }

    /// @notice An input lane owed TO the Pot is not an exact-input swap; it is refused, not taken.
    function test_anInputLaneOwedToThePotIsRefused() public {
        manager.setReportOwedInput(true);
        (bool ok, bytes memory ret) = _trySwap(address(manager), true, AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.SettleDeltasNotExactInput.selector, int256(1), int256(OUT)));
    }

    // =========================================================================
    //  unlockCallback
    // =========================================================================

    function test_unlockCallbackWithNoSwapInFlightIsRefused() public {
        _assertUnlockRefused(address(manager));
        _assertUnlockRefused(address(0xBAD));
    }

    /// @notice A third party calling `unlockCallback` while the unlock is in flight, with the very
    ///         payload the manager was handed, is not the manager.
    function test_unlockCallbackFromANonManagerMidSwapIsRefused() public {
        SpoofingVenue spoof = new SpoofingVenue();
        (bool ok, bytes memory ret) = _trySwap(address(spoof), true, AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector));
    }

    /// @notice The callback consumes the record before it swaps, and the unlock closes it again, so
    ///         the manager calling back after the swap is refused.
    function test_unlockCallbackAfterTheSwapIsRefused() public {
        _swap(_key(tokenA, tokenB), true, AMOUNT, 0, address(pot));
        _assertUnlockRefused(address(manager));
    }

    /// @notice One unlock, one callback: the record is consumed before the first swap, so a manager
    ///         calling back a second time is refused before a second swap could be paid, although the
    ///         Pot holds enough for one.
    function test_aSecondUnlockCallbackInOneSwapIsRefused() public {
        manager.setExtraCallbacks(1);
        uint256 managerBefore = IERC20(tokenA).balanceOf(address(manager));
        (bool ok, bytes memory ret) = _trySwap(address(manager), true, AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector));
        assertEq(IERC20(tokenA).balanceOf(address(manager)), managerBefore, "nothing was paid");
    }

    /// @notice The key's currency for the requested direction must be the token the caller named.
    ///
    /// @dev Without `tokenIn`, `zeroForOne` alone picked which currency left the Pot — so a key
    ///      sorted on a different view of the pair than the caller's silently settled the other
    ///      one. The reachable case is a native-keyed pool (`currency0 == address(0)`) whose caller
    ///      sorted the wrapped token instead: the direction bit flips, and the Router pays up to
    ///      `amountIn` units of a token that may not even share the intended one's decimals.
    ///      V3 and Maverick have taken `tokenIn` for this reason all along.
    function test_swapV4_refusesAKeyWhoseCurrencyIsNotTheNamedToken() public {
        PoolKey memory key = _key(tokenA, tokenB);
        vm.prank(address(pot));
        (bool ok, bytes memory ret) = address(pot)
            .call(
                abi.encodeCall(IRouter.swapV4, (address(manager), key, tokenB, true, AMOUNT, uint160(0), address(pot)))
            );
        assertFalse(ok, "zeroForOne sells currency0, which is tokenA");
        assertEq(ret, abi.encodeWithSelector(Router.InputTokenMismatch.selector, tokenB, tokenA));
    }

    /// @notice A manager forwarding a payload that is not a `swapV4` call is refused, not decoded.
    ///
    /// @dev `lockAcquired` branches on its payload's selector and reverts {UnknownSwap} otherwise;
    ///      `unlockCallback` used to `abi.decode` the six-tuple whatever arrived, so a
    ///      `swapInfinityBin`- or `flash`-shaped payload was silently mis-decoded. Same trust
    ///      boundary either way — the manager is already authenticated — but one family skipped
    ///      the structural check its twin performs.
    function test_unlockCallback_refusesAPayloadThatIsNotASwapV4() public {
        // A well-formed call to another entry point: only its selector differs.
        manager.setTamperedData(
            abi.encodeCall(IRouter.swapMaverickV2, (address(manager), tokenA, true, AMOUNT, int32(0), address(pot)))
        );
        (bool ok, bytes memory ret) = _trySwap(address(manager), true, AMOUNT);
        assertFalse(ok, "a non-swapV4 payload must be refused");
        assertEq(bytes4(ret), Router.UnknownSwap.selector);
    }

    function test_swapV4_isOnlySelf() public {
        PoolKey memory key = _key(tokenA, tokenB);
        vm.expectRevert(Router.UnauthorizedCaller.selector);
        IRouter(address(pot))
            .swapV4(address(manager), key, Currency.unwrap(key.currency0), true, AMOUNT, 0, address(pot));

        vm.expectRevert(Router.UnauthorizedCaller.selector);
        router.swapV4(address(manager), key, Currency.unwrap(key.currency0), true, AMOUNT, 0, address(pot));
    }

    /// @notice USDT returns nothing from `transfer`: both the Router's payment to the manager and the
    ///         manager's `take` must tolerate it. Both currencies USDT-shaped, both directions.
    function test_usdtStyleTokensSettle_inBothDirections() public {
        MockUSDT first = new MockUSDT();
        MockUSDT second = new MockUSDT();
        (MockUSDT usdt0, MockUSDT usdt1) = address(first) < address(second) ? (first, second) : (second, first);
        MockV4PoolManager usdtManager = new MockV4PoolManager(1e18);
        usdt0.mint(address(usdtManager), SEED);
        usdt1.mint(address(usdtManager), SEED);
        usdt0.mint(address(pot), AMOUNT);
        PoolKey memory key = _key(address(usdt0), address(usdt1));

        vm.startPrank(address(pot));
        IRouter(address(pot))
            .swapV4(address(usdtManager), key, Currency.unwrap(key.currency0), true, AMOUNT, 0, address(pot));
        IRouter(address(pot))
            .swapV4(address(usdtManager), key, Currency.unwrap(key.currency1), false, AMOUNT / 2, 0, address(pot));
        vm.stopPrank();

        assertEq(usdt0.balanceOf(address(pot)), AMOUNT / 2, "paid in USDT, then paid back in USDT");
        assertEq(usdt1.balanceOf(address(pot)), AMOUNT / 2);
    }

    // =========================================================================
    //  The payload
    // =========================================================================

    /// @notice A manager that re-wraps a plain swap's payload into a {flash} call carrying a program:
    ///         nothing was armed, so the program is not run, and the swap settles. The host's engine
    ///         reverts for any program, so settling shows none ran.
    function test_aPlainSwapNeverRunsAProgramTheManagerWrapsAroundIt() public {
        FlashPot host = new FlashPot(address(router), address(new MarkerRuntime()));
        ERC20Mock(tokenA).mint(address(host), AMOUNT);
        PoolKey memory key = _key(tokenA, tokenB);
        bytes memory plain = abi.encodeCall(
            IRouter.swapV4, (address(manager), key, Currency.unwrap(key.currency0), true, AMOUNT, 0, address(host))
        );
        manager.setTamperedData(abi.encodeCall(IRouter.flash, (hex"c0ffee", plain)));

        vm.prank(address(host));
        (uint256 amountInUsed,) = IRouter(address(host))
            .swapV4(address(manager), key, Currency.unwrap(key.currency0), true, AMOUNT, 0, address(host));
        assertEq(amountInUsed, AMOUNT, "settled without running the manager's program");
    }

    /// @notice A {flash} payload whose head points the program past the payload's end is refused
    ///         rather than read out of range.
    function test_aFlashPayloadWithAnOutOfRangeHeadIsRefused() public {
        manager.setTamperedData(
            abi.encodePacked(IRouter.flash.selector, uint256(0x40), uint256(0x60), uint256(1 << 40))
        );
        (bool ok, bytes memory ret) = _trySwap(address(manager), true, AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.PayloadOutOfBounds.selector));
    }

    /// @notice A head word that would wrap the program's slice to start BEFORE the payload, at the
    ///         callback's own ABI length word, is refused: every slice is measured from the payload's
    ///         arguments and held to what is left of them.
    function test_aFlashPayloadWhoseHeadWrapsBelowThePayloadIsRefused() public {
        PoolKey memory key = _key(tokenA, tokenB);
        bytes memory swap = abi.encodeCall(
            IRouter.swapV4, (address(manager), key, Currency.unwrap(key.currency0), true, AMOUNT, 0, address(pot))
        );
        manager.setTamperedData(
            abi.encodePacked(IRouter.flash.selector, type(uint256).max - 67, uint256(0x40), swap.length, swap)
        );
        (bool ok, bytes memory ret) = _trySwap(address(manager), true, AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.PayloadOutOfBounds.selector));
    }

    /// @notice The documented trust boundary, pinned so that moving it is a decision: the Router
    ///         authenticates the MANAGER, not the payload, which it decodes rather than pins. A manager
    ///         that rewrites the recipient is followed. The canonical PoolManager forwards the payload
    ///         verbatim; a program naming any other manager trusts it with the Pot.
    function test_thePayloadIsTheManagers_aRewrittenRecipientIsFollowed() public {
        PoolKey memory key = _key(tokenA, tokenB);
        manager.setTamperedData(
            abi.encodeCall(
                IRouter.swapV4, (address(manager), key, Currency.unwrap(key.currency0), true, AMOUNT, 0, RECIPIENT)
            )
        );

        _swap(key, true, AMOUNT, 0, address(pot));
        assertEq(IERC20(tokenB).balanceOf(RECIPIENT), OUT, "the output followed the manager's payload");
    }

    // =========================================================================
    //  Helpers
    // =========================================================================

    function _newManager() internal returns (MockV4PoolManager m) {
        m = new MockV4PoolManager(RATE);
        ERC20Mock(tokenA).mint(address(m), SEED);
        ERC20Mock(tokenB).mint(address(m), SEED);
        vm.deal(address(m), 100 * AMOUNT);
    }

    function _key(
        address currency0,
        address currency1
    ) internal pure returns (PoolKey memory) {
        return PoolKey({
            currency0: Currency.wrap(currency0),
            currency1: Currency.wrap(currency1),
            fee: 500,
            tickSpacing: 10,
            hooks: address(0)
        });
    }

    function _assertSettles(
        PoolKey memory key,
        bool zeroForOne,
        uint256 amountIn,
        uint256 expectedOut
    ) internal {
        (address tokenIn, address tokenOut) = zeroForOne
            ? (Currency.unwrap(key.currency0), Currency.unwrap(key.currency1))
            : (Currency.unwrap(key.currency1), Currency.unwrap(key.currency0));
        uint256 potInBefore = IERC20(tokenIn).balanceOf(address(pot));
        uint256 potOutBefore = IERC20(tokenOut).balanceOf(address(pot));
        uint256 managerInBefore = IERC20(tokenIn).balanceOf(address(manager));

        (uint256 amountInUsed, uint256 amountOut) = _swap(key, zeroForOne, amountIn, 0, address(pot));

        assertEq(amountInUsed, amountIn, "the input owed");
        assertEq(amountOut, expectedOut, "the output taken");
        assertEq(potInBefore - IERC20(tokenIn).balanceOf(address(pot)), amountInUsed, "the Pot paid it");
        assertEq(IERC20(tokenIn).balanceOf(address(manager)) - managerInBefore, amountInUsed, "to the manager");
        assertEq(IERC20(tokenOut).balanceOf(address(pot)) - potOutBefore, amountOut, "and took the output");
    }

    function _assertTooLarge(
        uint256 amountIn
    ) internal {
        (bool ok, bytes memory ret) = _trySwap(address(manager), true, amountIn);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.AmountInTooLarge.selector, amountIn));
    }

    function _assertUnlockRefused(
        address caller
    ) internal {
        vm.prank(caller);
        vm.expectRevert(Router.UnauthorizedCallback.selector);
        IUnlockCallback(address(pot))
            .unlockCallback(
                abi.encodeCall(
                    IRouter.swapV4, (address(manager), _key(tokenA, tokenB), tokenA, true, AMOUNT, 0, caller)
                )
            );
    }

    function _swap(
        PoolKey memory key,
        bool zeroForOne,
        uint256 amountIn,
        uint160 limit,
        address recipient
    ) internal returns (uint256 amountInUsed, uint256 amountOut) {
        vm.prank(address(pot));
        return IRouter(address(pot))
            .swapV4(
                address(manager),
                key,
                Currency.unwrap(zeroForOne ? key.currency0 : key.currency1),
                zeroForOne,
                amountIn,
                limit,
                recipient
            );
    }

    function _trySwap(
        address venue,
        bool zeroForOne,
        uint256 amountIn
    ) internal returns (bool ok, bytes memory ret) {
        vm.prank(address(pot));
        (ok, ret) = address(pot)
            .call(
                abi.encodeCall(
                    IRouter.swapV4,
                    (
                        venue,
                        _key(tokenA, tokenB),
                        zeroForOne ? tokenA : tokenB,
                        zeroForOne,
                        amountIn,
                        uint160(0),
                        address(pot)
                    )
                )
            );
    }
}
