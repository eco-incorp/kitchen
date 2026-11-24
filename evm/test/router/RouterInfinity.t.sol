// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import {
    CLSwapParams,
    IBinPoolManager,
    ICLPoolManager,
    ILockCallback,
    IVault,
    InfinityPoolKey
} from "../../src/interfaces/IPancakeInfinity.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { Currency, IUnlockCallback, PoolKey } from "../../src/interfaces/IUniswapV4.sol";
import { PotFixture } from "../helpers/PotFixture.sol";
import { MockInfinityVault } from "../mocks/MockFlashAccounting.sol";
import { MockUSDT } from "../mocks/MockUSDT.sol";
import { FlashPot, MarkerRuntime, SpoofingVenue } from "./RouterFlash.t.sol";
import { ERC20Mock } from "@openzeppelin/contracts/mocks/token/ERC20Mock.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "forge-std/Test.sol";

/// @dev A venue that answers the OTHER flash-accounting family's callback: `lock` re-enters
///      `unlockCallback` and `unlock` re-enters `lockAcquired`, each from the very address the swap
///      sent its lock or unlock to. Only a context per family tells the two apart.
contract CrossCallbackVenue {
    function lock(
        bytes calldata data
    ) external returns (bytes memory) {
        return IUnlockCallback(msg.sender).unlockCallback(data);
    }

    function unlock(
        bytes calldata data
    ) external returns (bytes memory) {
        return ILockCallback(msg.sender).lockAcquired(data);
    }
}

/// @title Router PancakeSwap Infinity
/// @notice {Router.swapInfinityCL} and {Router.swapInfinityBin} through the Infinity Vault's lock,
///         held to {Router.swapV4}'s contract:
///           - an exact-input swap in either direction takes the output to the recipient and settles
///             the input, ERC20 or native, and the Vault's own exit check is the settlement proof;
///           - the pool manager named in the key is always asked for `-amountIn`; past the pool
///             type's signed range — `int256` for CL, `int128` for Bin — the swap reverts
///             {AmountInTooLarge}; zero never locks; CL's limit of 0 becomes the boundary; the hooks
///             receive empty `hookData`;
///           - a negative output lane, input owed beyond `amountIn`, and input owed TO the Pot are
///             refused;
///           - `lockAcquired` answers only the Vault this swap locked, only while it is in flight
///             and only once; a
///             V4 `unlockCallback` is refused during an Infinity lock and `lockAcquired` during a V4
///             unlock; a payload naming no Infinity swap is refused by name; only the Pot can swap.
/// @dev Plain swaps run through a real {Pot} against {MockInfinityVault}, which is also the pool
///      manager its keys name, so one ledger serves both roles.
contract RouterInfinityTest is Test {
    uint256 internal constant RATE = 3000e18; // 1 currency0 = 3000 currency1
    uint256 internal constant AMOUNT = 1e18;
    uint256 internal constant OUT = 3000e18;
    uint256 internal constant SEED = 1_000_000e18;
    address internal constant RECIPIENT = address(0xBEEF);

    uint160 internal constant MIN_SQRT_RATIO = 4_295_128_739;
    uint160 internal constant MAX_SQRT_RATIO = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342;

    Router internal router;
    Pot internal pot;
    MockInfinityVault internal vault;
    address internal tokenA; // currency0
    address internal tokenB; // currency1

    function setUp() public {
        ERC20Mock first = new ERC20Mock();
        ERC20Mock second = new ERC20Mock();
        (tokenA, tokenB) =
            address(first) < address(second) ? (address(first), address(second)) : (address(second), address(first));

        router = new Router();
        pot = PotFixture.deploy(address(this), address(router));
        vault = new MockInfinityVault(RATE);
        ERC20Mock(tokenA).mint(address(vault), SEED);
        ERC20Mock(tokenB).mint(address(vault), SEED);
        vm.deal(address(vault), 100 * AMOUNT);
        ERC20Mock(tokenA).mint(address(pot), 100 * AMOUNT);
        ERC20Mock(tokenB).mint(address(pot), 100 * OUT);
    }

    // =========================================================================
    //  ERC20 and native, both pool types
    // =========================================================================

    function test_cl_erc20_settlesInBothDirections() public {
        _assertSettlesBothWays(true);
    }

    function test_bin_erc20_settlesInBothDirections() public {
        _assertSettlesBothWays(false);
    }

    /// @notice Infinity keys the chain's native currency as `address(0)`. Selling it settles by
    ///         `settle{value}` out of the Pot's own ETH (the mock's native `sync` would revert, so
    ///         none is made); buying it arrives as raw ETH.
    function test_cl_nativeInAndOut() public {
        _assertNative(true);
    }

    function test_bin_nativeInAndOut() public {
        _assertNative(false);
    }

    function test_cl_theManagerReceivesEmptyHookData() public {
        _assertEmptyHookData(true);
    }

    function test_bin_theManagerReceivesEmptyHookData() public {
        _assertEmptyHookData(false);
    }

    /// @notice A CL pool reaching the program's price limit fills less; only the fill is settled.
    function test_cl_aPartialFillAtThePriceLimit_leavesTheRestInThePot() public {
        uint256 depth = AMOUNT / 4;
        vault.setDepth(depth);
        uint256 potBefore = IERC20(tokenA).balanceOf(address(pot));

        vm.prank(address(pot));
        (uint256 amountInUsed, uint256 amountOut) = IRouter(address(pot))
            .swapInfinityCL(address(vault), _key(tokenA, tokenB), tokenA, true, AMOUNT, uint160(1 << 96), address(pot));

        assertEq(amountInUsed, depth, "the partial input is reported");
        assertEq(amountOut, depth * RATE / 1e18);
        assertEq(potBefore - IERC20(tokenA).balanceOf(address(pot)), depth, "only the fill is paid");
    }

    function test_cl_aZeroPriceLimit_becomesTheBoundary_inBothDirections() public {
        vault.setRecording(true);
        _swap(true, _key(tokenA, tokenB), true, AMOUNT, address(pot));
        assertEq(vault.lastSqrtPriceLimitX96(), MIN_SQRT_RATIO + 1, "zeroForOne walks down");
        _swap(true, _key(tokenA, tokenB), false, OUT, address(pot));
        assertEq(vault.lastSqrtPriceLimitX96(), MAX_SQRT_RATIO - 1, "oneForZero walks up");
    }

    function testFuzz_cl_aNonzeroPriceLimit_passesVerbatim(
        uint160 limit,
        bool zeroForOne
    ) public {
        limit = uint160(bound(limit, 1, type(uint160).max));
        vault.setRecording(true);
        vm.prank(address(pot));
        IRouter(address(pot))
            .swapInfinityCL(
                address(vault),
                _key(tokenA, tokenB),
                zeroForOne ? tokenA : tokenB,
                zeroForOne,
                zeroForOne ? AMOUNT : OUT,
                limit,
                address(pot)
            );
        assertEq(vault.lastSqrtPriceLimitX96(), limit);
    }

    function test_zeroAmountIn_returnsZeroWithoutLocking_onBothPoolTypes() public {
        vm.expectCall(address(vault), abi.encodeWithSelector(IVault.lock.selector), 0);
        (uint256 clIn, uint256 clOut) = _swap(true, _key(tokenA, tokenB), true, 0, address(pot));
        (uint256 binIn, uint256 binOut) = _swap(false, _key(tokenA, tokenB), true, 0, address(pot));
        assertEq(clIn + clOut + binIn + binOut, 0);
    }

    // =========================================================================
    //  amountIn is only ever an exact input
    // =========================================================================

    /// @notice A POSITIVE amount is an exact output to Infinity. Every CL `amountIn` up to `int256`
    ///         max reaches the CL manager as exactly `-amountIn`.
    function testFuzz_cl_theManagerReceivesMinusAmountIn(
        uint256 amountIn,
        bool zeroForOne
    ) public {
        amountIn = bound(amountIn, 1, uint256(type(int256).max));
        InfinityPoolKey memory key = _key(tokenA, tokenB);
        uint160 boundary = zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1;
        vm.mockCall(address(vault), abi.encodeWithSelector(ICLPoolManager.swap.selector), abi.encode(int256(0)));
        vm.expectCall(
            address(vault),
            abi.encodeCall(
                ICLPoolManager.swap,
                (
                    key,
                    CLSwapParams({
                        zeroForOne: zeroForOne, amountSpecified: -int256(amountIn), sqrtPriceLimitX96: boundary
                    }),
                    bytes("")
                )
            )
        );
        _swap(true, key, zeroForOne, amountIn, address(pot));
    }

    /// @notice A Bin swap's amount is an `int128`: every `amountIn` up to `int128` max reaches the Bin
    ///         manager as exactly `-amountIn`.
    function testFuzz_bin_theManagerReceivesMinusAmountIn(
        uint256 amountIn,
        bool swapForY
    ) public {
        amountIn = bound(amountIn, 1, uint256(uint128(type(int128).max)));
        InfinityPoolKey memory key = _key(tokenA, tokenB);
        vm.mockCall(address(vault), abi.encodeWithSelector(IBinPoolManager.swap.selector), abi.encode(int256(0)));
        vm.expectCall(
            address(vault), abi.encodeCall(IBinPoolManager.swap, (key, swapForY, -int128(int256(amountIn)), bytes("")))
        );
        _swap(false, key, swapForY, amountIn, address(pot));
    }

    /// @notice And settles for real, both pool types, across a range the mock's ledger can carry.
    function testFuzz_anExactInputSettles(
        uint256 amountIn,
        bool isCL
    ) public {
        amountIn = bound(amountIn, 1, 1e30);
        ERC20Mock(tokenA).mint(address(pot), amountIn);
        ERC20Mock(tokenB).mint(address(vault), amountIn * RATE / 1e18);
        vault.setRecording(true);

        (uint256 amountInUsed, uint256 amountOut) = _swap(isCL, _key(tokenA, tokenB), true, amountIn, address(pot));

        assertEq(vault.lastAmountSpecified(), -int256(amountIn));
        assertEq(amountInUsed, amountIn);
        assertEq(amountOut, amountIn * RATE / 1e18);
    }

    function testFuzz_cl_amountInPastInt256Max_revertsAmountInTooLarge(
        uint256 amountIn
    ) public {
        amountIn = bound(amountIn, uint256(type(int256).max) + 1, type(uint256).max);
        vm.expectCall(address(vault), abi.encodeWithSelector(IVault.lock.selector), 0);
        _assertTooLarge(true, amountIn);
    }

    /// @notice Bin's bound is `int128`, far below CL's: just past it, and anything up to `uint256`
    ///         max, would truncate in `-int128(amountIn)` rather than be refused, so it is refused.
    function testFuzz_bin_amountInPastInt128Max_revertsAmountInTooLarge(
        uint256 amountIn
    ) public {
        amountIn = bound(amountIn, uint256(uint128(type(int128).max)) + 1, type(uint256).max);
        vm.expectCall(address(vault), abi.encodeWithSelector(IVault.lock.selector), 0);
        _assertTooLarge(false, amountIn);
    }

    function test_theEdgesOfEachPoolTypesRange() public {
        vm.expectCall(address(vault), abi.encodeWithSelector(IVault.lock.selector), 0);
        _assertTooLarge(true, uint256(type(int256).max) + 1);
        _assertTooLarge(true, type(uint256).max);
        _assertTooLarge(false, uint256(uint128(type(int128).max)) + 1);
        _assertTooLarge(false, type(uint256).max);
    }

    /// @notice CL's bound is inclusive: `int256` max itself reaches the manager as `-type(int256).max`.
    function test_cl_int256MaxIsAnExactInput() public {
        vm.mockCall(address(vault), abi.encodeWithSelector(ICLPoolManager.swap.selector), abi.encode(int256(0)));
        vm.expectCall(
            address(vault),
            abi.encodeCall(
                ICLPoolManager.swap,
                (
                    _key(tokenA, tokenB),
                    CLSwapParams({
                        zeroForOne: true, amountSpecified: -type(int256).max, sqrtPriceLimitX96: MIN_SQRT_RATIO + 1
                    }),
                    bytes("")
                )
            )
        );
        _swap(true, _key(tokenA, tokenB), true, uint256(type(int256).max), address(pot));
    }

    /// @notice `int128` max itself is a valid Bin exact input: the bound is inclusive.
    function test_bin_int128MaxIsAnExactInput() public {
        vm.mockCall(address(vault), abi.encodeWithSelector(IBinPoolManager.swap.selector), abi.encode(int256(0)));
        vm.expectCall(
            address(vault),
            abi.encodeCall(IBinPoolManager.swap, (_key(tokenA, tokenB), true, -type(int128).max, bytes("")))
        );
        _swap(false, _key(tokenA, tokenB), true, uint256(uint128(type(int128).max)), address(pot));
    }

    // =========================================================================
    //  What a hook could ask for is refused
    // =========================================================================

    function test_cl_aNegativeOutputLaneIsRefused() public {
        _assertNegativeOutputRefused(true);
    }

    function test_bin_aNegativeOutputLaneIsRefused() public {
        _assertNegativeOutputRefused(false);
    }

    function test_cl_inputOwedBeyondAmountInIsRefused() public {
        _assertInputChargeRefused(true);
    }

    function test_bin_inputOwedBeyondAmountInIsRefused() public {
        _assertInputChargeRefused(false);
    }

    function test_cl_anInputLaneOwedToThePotIsRefused() public {
        _assertOwedInputRefused(true);
    }

    function test_bin_anInputLaneOwedToThePotIsRefused() public {
        _assertOwedInputRefused(false);
    }

    // =========================================================================
    //  lockAcquired
    // =========================================================================

    function test_lockAcquiredWithNoLockInFlightIsRefused() public {
        _assertLockAcquiredRefused(address(vault));
        _assertLockAcquiredRefused(address(0xBAD));
    }

    /// @notice A third party calling `lockAcquired` mid-lock with the very payload the Vault was handed
    ///         is not the Vault.
    function test_lockAcquiredFromANonVaultMidSwapIsRefused_onBothPoolTypes() public {
        SpoofingVenue spoof = new SpoofingVenue();
        for (uint256 i = 0; i < 2; i++) {
            (bool ok, bytes memory ret) = _trySwap(i == 0, address(spoof), AMOUNT);
            assertFalse(ok);
            assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector));
        }
    }

    function test_lockAcquiredAfterTheSwapIsRefused() public {
        _swap(true, _key(tokenA, tokenB), true, AMOUNT, address(pot));
        _assertLockAcquiredRefused(address(vault));
        _swap(false, _key(tokenA, tokenB), true, AMOUNT, address(pot));
        _assertLockAcquiredRefused(address(vault));
    }

    /// @notice One lock, one callback, on both pool types: the record is consumed before the first
    ///         swap, so a Vault calling back a second time is refused before a second swap could be
    ///         paid, although the Pot holds enough for one.
    function test_aSecondLockAcquiredInOneSwapIsRefused_onBothPoolTypes() public {
        vault.setExtraCallbacks(1);
        uint256 vaultBefore = IERC20(tokenA).balanceOf(address(vault));
        for (uint256 i = 0; i < 2; i++) {
            (bool ok, bytes memory ret) = _trySwap(i == 0, address(vault), AMOUNT);
            assertFalse(ok);
            assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector));
        }
        assertEq(IERC20(tokenA).balanceOf(address(vault)), vaultBefore, "nothing was paid");
    }

    /// @notice The two flash-accounting families keep separate contexts, so the venue a lock went to
    ///         cannot answer as a V4 manager, nor the manager an unlock went to as a Vault — even
    ///         calling from the right address with the right payload.
    function test_unlockCallbackIsRefusedDuringAnInfinityLock() public {
        CrossCallbackVenue cross = new CrossCallbackVenue();
        (bool ok, bytes memory ret) = _trySwap(true, address(cross), AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector), "CL lock, V4 callback");
        (ok, ret) = _trySwap(false, address(cross), AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector), "Bin lock, V4 callback");
    }

    function test_lockAcquiredIsRefusedDuringAV4Unlock() public {
        CrossCallbackVenue cross = new CrossCallbackVenue();
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(tokenA),
            currency1: Currency.wrap(tokenB),
            fee: 500,
            tickSpacing: 10,
            hooks: address(0)
        });
        vm.prank(address(pot));
        (bool ok, bytes memory ret) = address(pot)
            .call(
                abi.encodeCall(
                    IRouter.swapV4,
                    (address(cross), key, Currency.unwrap(key.currency0), true, AMOUNT, uint160(0), address(pot))
                )
            );
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector));
    }

    // =========================================================================
    //  The payload
    // =========================================================================

    /// @notice `lockAcquired` dispatches on the payload's own selector, so a Vault handing back a
    ///         payload that names no Infinity swap — a V4 swap, here — is refused by name rather than
    ///         decoded as one.
    function test_aPayloadNamingNoInfinitySwapIsRefused() public {
        PoolKey memory v4Key = PoolKey({
            currency0: Currency.wrap(tokenA),
            currency1: Currency.wrap(tokenB),
            fee: 500,
            tickSpacing: 10,
            hooks: address(0)
        });
        vault.setTamperedData(
            abi.encodeCall(
                IRouter.swapV4, (address(vault), v4Key, Currency.unwrap(v4Key.currency0), true, AMOUNT, 0, address(pot))
            )
        );
        (bool ok, bytes memory ret) = _trySwap(true, address(vault), AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.UnknownSwap.selector, IRouter.swapV4.selector));
    }

    /// @notice A Vault re-wrapping a plain swap's payload into a {flash} call carrying a program: the
    ///         program is not run, since nothing was armed. The host's engine reverts for any program.
    function test_aPlainSwapNeverRunsAProgramTheVaultWrapsAroundIt_onBothPoolTypes() public {
        FlashPot host = new FlashPot(address(router), address(new MarkerRuntime()));
        ERC20Mock(tokenA).mint(address(host), 2 * AMOUNT);
        InfinityPoolKey memory key = _key(tokenA, tokenB);
        for (uint256 i = 0; i < 2; i++) {
            bool isCL = i == 0;
            bytes memory plain = isCL
                ? abi.encodeCall(
                    IRouter.swapInfinityCL,
                    (address(vault), key, Currency.unwrap(key.currency0), true, AMOUNT, 0, address(host))
                )
                : abi.encodeCall(
                    IRouter.swapInfinityBin,
                    (address(vault), key, Currency.unwrap(key.currency0), true, AMOUNT, address(host))
                );
            vault.setTamperedData(abi.encodeCall(IRouter.flash, (hex"c0ffee", plain)));

            vm.prank(address(host));
            (bool ok, bytes memory ret) = address(host).call(plain);
            assertTrue(ok, string(ret));
            (uint256 amountInUsed,) = abi.decode(ret, (uint256, uint256));
            assertEq(amountInUsed, AMOUNT, "settled without running the Vault's program");
        }
    }

    function test_aFlashPayloadWithAnOutOfRangeHeadIsRefused() public {
        vault.setTamperedData(abi.encodePacked(IRouter.flash.selector, uint256(0x40), uint256(0x60), uint256(1 << 40)));
        (bool ok, bytes memory ret) = _trySwap(true, address(vault), AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.PayloadOutOfBounds.selector));
    }

    // =========================================================================
    //  Access and tokens
    // =========================================================================

    function test_swapInfinity_isOnlySelf() public {
        InfinityPoolKey memory key = _key(tokenA, tokenB);
        vm.expectRevert(Router.UnauthorizedCaller.selector);
        IRouter(address(pot))
            .swapInfinityCL(address(vault), key, Currency.unwrap(key.currency0), true, AMOUNT, 0, address(pot));
        vm.expectRevert(Router.UnauthorizedCaller.selector);
        IRouter(address(pot))
            .swapInfinityBin(address(vault), key, Currency.unwrap(key.currency0), true, AMOUNT, address(pot));

        vm.expectRevert(Router.UnauthorizedCaller.selector);
        router.swapInfinityCL(address(vault), key, Currency.unwrap(key.currency0), true, AMOUNT, 0, address(pot));
        vm.expectRevert(Router.UnauthorizedCaller.selector);
        router.swapInfinityBin(address(vault), key, Currency.unwrap(key.currency0), true, AMOUNT, address(pot));
    }

    /// @notice Both currencies USDT-shaped, both pool types, both directions.
    function test_usdtStyleTokensSettle() public {
        MockUSDT first = new MockUSDT();
        MockUSDT second = new MockUSDT();
        (MockUSDT usdt0, MockUSDT usdt1) = address(first) < address(second) ? (first, second) : (second, first);
        MockInfinityVault usdtVault = new MockInfinityVault(1e18);
        usdt0.mint(address(usdtVault), SEED);
        usdt1.mint(address(usdtVault), SEED);
        usdt0.mint(address(pot), AMOUNT);
        InfinityPoolKey memory key = _keyOn(address(usdtVault), address(usdt0), address(usdt1));

        vm.startPrank(address(pot));
        IRouter(address(pot))
            .swapInfinityCL(address(usdtVault), key, Currency.unwrap(key.currency0), true, AMOUNT, 0, address(pot));
        IRouter(address(pot))
            .swapInfinityBin(address(usdtVault), key, Currency.unwrap(key.currency1), false, AMOUNT / 2, address(pot));
        vm.stopPrank();

        assertEq(usdt0.balanceOf(address(pot)), AMOUNT / 2, "paid in USDT, then paid back in USDT");
        assertEq(usdt1.balanceOf(address(pot)), AMOUNT / 2);
    }

    // =========================================================================
    //  Assertions
    // =========================================================================

    function _assertSettlesBothWays(
        bool isCL
    ) internal {
        uint256 potA = IERC20(tokenA).balanceOf(address(pot));
        uint256 potB = IERC20(tokenB).balanceOf(address(pot));

        (uint256 amountInUsed, uint256 amountOut) = _swap(isCL, _key(tokenA, tokenB), true, AMOUNT, address(pot));
        assertEq(amountInUsed, AMOUNT, "currency0 in");
        assertEq(amountOut, OUT, "currency1 out");
        assertEq(potA - IERC20(tokenA).balanceOf(address(pot)), AMOUNT);
        assertEq(IERC20(tokenB).balanceOf(address(pot)) - potB, OUT);

        (amountInUsed, amountOut) = _swap(isCL, _key(tokenA, tokenB), false, OUT, RECIPIENT);
        assertEq(amountInUsed, OUT, "currency1 in");
        assertEq(amountOut, AMOUNT, "currency0 out");
        assertEq(IERC20(tokenB).balanceOf(address(pot)), potB, "paid back");
        assertEq(IERC20(tokenA).balanceOf(RECIPIENT), AMOUNT, "to the recipient");
    }

    function _assertNative(
        bool isCL
    ) internal {
        InfinityPoolKey memory key = _key(address(0), tokenB);
        vm.deal(address(pot), AMOUNT);
        uint256 vaultEth = address(vault).balance;

        (uint256 amountInUsed, uint256 amountOut) = _swap(isCL, key, true, AMOUNT, address(pot));
        assertEq(amountInUsed, AMOUNT);
        assertEq(amountOut, OUT);
        assertEq(address(pot).balance, 0, "the Pot's ETH paid the input");
        assertEq(address(vault).balance - vaultEth, AMOUNT, "by value, to the Vault");

        (amountInUsed, amountOut) = _swap(isCL, key, false, OUT, RECIPIENT);
        assertEq(amountOut, AMOUNT);
        assertEq(RECIPIENT.balance, AMOUNT, "native output arrives as ETH");
    }

    function _assertEmptyHookData(
        bool isCL
    ) internal {
        vault.setRecording(true);
        _swap(isCL, _key(tokenA, tokenB), true, AMOUNT, address(pot));
        assertEq(vault.lastHookData(), "", "empty hookData");
        assertTrue(vault.lastZeroForOne(), "the direction the program named");
    }

    function _assertNegativeOutputRefused(
        bool isCL
    ) internal {
        vault.setHookOutputTake(OUT + 5);
        (bool ok, bytes memory ret) = _trySwap(isCL, address(vault), AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.SettleDeltasNotExactInput.selector, -int256(AMOUNT), int256(-5)));

        vault.setHookOutputTake(OUT);
        (uint256 amountInUsed, uint256 amountOut) = _swap(isCL, _key(tokenA, tokenB), true, AMOUNT, address(pot));
        assertEq(amountInUsed, AMOUNT);
        assertEq(amountOut, 0, "a zero lane is not a debt");
    }

    function _assertInputChargeRefused(
        bool isCL
    ) internal {
        vault.setHookInputCharge(1);
        (bool ok, bytes memory ret) = _trySwap(isCL, address(vault), AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.InputExceedsAuthorized.selector, AMOUNT + 1, AMOUNT));
    }

    function _assertOwedInputRefused(
        bool isCL
    ) internal {
        vault.setReportOwedInput(true);
        (bool ok, bytes memory ret) = _trySwap(isCL, address(vault), AMOUNT);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.SettleDeltasNotExactInput.selector, int256(1), int256(OUT)));
    }

    function _assertTooLarge(
        bool isCL,
        uint256 amountIn
    ) internal {
        (bool ok, bytes memory ret) = _trySwap(isCL, address(vault), amountIn);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Router.AmountInTooLarge.selector, amountIn));
    }

    function _assertLockAcquiredRefused(
        address caller
    ) internal {
        vm.prank(caller);
        vm.expectRevert(Router.UnauthorizedCallback.selector);
        ILockCallback(address(pot))
            .lockAcquired(
                abi.encodeCall(
                    IRouter.swapInfinityCL, (address(vault), _key(tokenA, tokenB), tokenA, true, AMOUNT, 0, caller)
                )
            );
    }

    // =========================================================================
    //  Helpers
    // =========================================================================

    function _key(
        address currency0,
        address currency1
    ) internal view returns (InfinityPoolKey memory) {
        return _keyOn(address(vault), currency0, currency1);
    }

    function _keyOn(
        address manager,
        address currency0,
        address currency1
    ) internal pure returns (InfinityPoolKey memory) {
        return InfinityPoolKey({
            currency0: Currency.wrap(currency0),
            currency1: Currency.wrap(currency1),
            hooks: address(0),
            poolManager: manager,
            fee: 500,
            parameters: bytes32(uint256(10) << 16)
        });
    }

    function _swap(
        bool isCL,
        InfinityPoolKey memory key,
        bool zeroForOne,
        uint256 amountIn,
        address recipient
    ) internal returns (uint256 amountInUsed, uint256 amountOut) {
        vm.prank(address(pot));
        return isCL
            ? IRouter(address(pot))
                .swapInfinityCL(address(vault), key, _currencyIn(key, zeroForOne), zeroForOne, amountIn, 0, recipient)
            : IRouter(address(pot))
                .swapInfinityBin(address(vault), key, _currencyIn(key, zeroForOne), zeroForOne, amountIn, recipient);
    }

    function _trySwap(
        bool isCL,
        address venue,
        uint256 amountIn
    ) internal returns (bool ok, bytes memory ret) {
        InfinityPoolKey memory key = _keyOn(venue, tokenA, tokenB);
        bytes memory call_ = isCL
            ? abi.encodeCall(
                IRouter.swapInfinityCL,
                (venue, key, Currency.unwrap(key.currency0), true, amountIn, uint160(0), address(pot))
            )
            : abi.encodeCall(
                IRouter.swapInfinityBin, (venue, key, Currency.unwrap(key.currency0), true, amountIn, address(pot))
            );
        vm.prank(address(pot));
        (ok, ret) = address(pot).call(call_);
    }

    /// @dev The currency a direction sells, which the Router now takes as `tokenIn`.
    function _currencyIn(
        InfinityPoolKey memory key,
        bool zeroForOne
    ) internal pure returns (address) {
        return Currency.unwrap(zeroForOne ? key.currency0 : key.currency1);
    }
}
