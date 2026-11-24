// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { Currency, IStateView, PoolId, PoolIdLibrary, PoolKey } from "../../src/interfaces/IUniswapV4.sol";
import { PotFixture } from "../helpers/PotFixture.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "forge-std/Test.sol";
import "forge-std/console.sol";

interface IUniswapV3Factory {
    function getPool(
        address tokenA,
        address tokenB,
        uint24 fee
    ) external view returns (address pool);
}

/// @dev Aerodrome Slipstream keys its pools by tick spacing, not by fee.
interface ISlipstreamFactory {
    function getPool(
        address tokenA,
        address tokenB,
        int24 tickSpacing
    ) external view returns (address pool);
}

/// @dev The one slice of pool state this suite reads, declared to decode only the leading words.
///      `IUniswapV3Pool.slot0` declares seven return values; Slipstream's `slot0` returns six (it has
///      no `feeProtocol`), so decoding it through that interface reverts on a short return. Every
///      V3 fork here puts `sqrtPriceX96` first, and Solidity ignores trailing return data.
interface IV3PoolState {
    function slot0() external view returns (uint160 sqrtPriceX96);
    function liquidity() external view returns (uint128);
}

/// @dev Where {ForkFlashEngine}'s callback program reports what it saw. The test contract.
interface IFlashObserver {
    function observe(
        uint256 tokenInHeld,
        uint256 tokenOutHeld,
        uint256 repayIn,
        uint256 repayOut
    ) external;
}

/// @title ForkFlashEngine
/// @notice Stands in for the Sauce engine in {RouterForkTest.testFlash_UniswapV3}.
/// @dev A real {Pot} cooks it, so it only ever runs as a delegatecall in the Pot's context, and the
///      Pot's {Pot.inFlightEngine} answers with its address for exactly as long as the cook lasts.
///      That is the engine the Router delegatecalls a flash callback into, so this one contract plays
///      both parts a real program would: {run} is the cooked program, {swapBackV3} the fragment.
///      Neither reads its own storage, since under a delegatecall there is none.
contract ForkFlashEngine {
    /// @notice The cooked program: one flash, its result returned raw through `cook`.
    function run(
        bytes calldata callback,
        bytes calldata swap
    ) external returns (uint256 amountInUsed, uint256 amountOut) {
        return IRouter(address(this)).flash(callback, swap);
    }

    /// @notice The callback fragment. Runs inside the flash pool's callback, after the pool has sent
    ///         its output and before the Router pays it. Records what the Pot holds at that moment,
    ///         then raises the input it owes by selling ALL of `tokenOut` on a second pool — a nested
    ///         swap through the same Router, from inside the first one's callback.
    function swapBackV3(
        address observer,
        address tokenIn,
        address tokenOut,
        address repayPool,
        bool repayZeroForOne
    ) external {
        uint256 tokenInHeld = IERC20(tokenIn).balanceOf(address(this));
        uint256 tokenOutHeld = IERC20(tokenOut).balanceOf(address(this));
        (uint256 repayIn, uint256 repayOut) =
            IRouter(address(this)).swapV3(repayPool, tokenOut, repayZeroForOne, tokenOutHeld, 0, address(this));
        IFlashObserver(observer).observe(tokenInHeld, tokenOutHeld, repayIn, repayOut);
    }
}

/**
 * @title Router Fork Test
 * @notice The generation-4 Router against real V3-family and V4 pools on Base: exact-input swaps on
 *         Uniswap V3, PancakeSwap V3 and Uniswap V4, a price-limited partial fill, one input split
 *         waterfall-style across six real WETH/USDC pools under a common price limit, and a flash
 *         swap whose callback spends the borrowed output before the pool is paid.
 * @dev Every case holds the Router's returns to what actually moved: `amountInUsed` is what left the
 *      Pot and `amountOut` what arrived, read off balances rather than trusted.
 */
contract RouterForkTest is Test, IFlashObserver {
    using PoolIdLibrary for PoolKey;

    /// Thrown when the suite was ASKED to run (RUN_FORK_TESTS=true) but the endpoint it needs is
    /// absent. Deliberately not a `vm.skip` and not an `assert`: see the setUp note.
    error ForkCredentialsMissing(string variableName);

    IRouter public router;
    /// The delegatecall host, and the payer. Every swap entrypoint on {Router} is `onlySelf` — it
    /// compares `msg.sender` against `address(this)`, which under a delegatecall is the POT — so a
    /// call from the test contract reverts `UnauthorizedCaller()`. Tests `vm.prank(address(pot))` to
    /// stand in for the only caller the Router accepts: a program already executing inside the Pot.
    /// The Pot pays every venue out of its own balance, so each case funds the Pot, not the test.
    Pot public pot;
    /// The engine {testFlash_UniswapV3} cooks. The plain swaps never cook, so never touch it.
    ForkFlashEngine internal engine;

    // Base network token addresses. WETH (0x4200…) sorts below USDC (0x8335…), so in every
    // WETH/USDC pool below WETH is token0 and selling it is `zeroForOne`.
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    // Factory addresses
    address constant UNISWAP_V3_FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    address constant PANCAKE_V3_FACTORY = 0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865;
    /// Aerodrome Slipstream's CL factory (its pools are EIP-1167 clones of 0xeC8E…5831).
    address constant SLIPSTREAM_FACTORY = 0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A;

    // V4 addresses
    address constant UNISWAP_V4_POOL_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;
    address constant UNISWAP_V4_STATE_VIEW = 0xA3c0c9b65baD0b08107Aa264b0f3dB444b867A71;

    // Base mainnet, PINNED.
    //
    // WHY PINNED AT ALL. This suite forked chain head (`createSelectFork` with no block), so every
    // run read different pool state — price, depth, and therefore every amount asserted below.
    // That is flaky by construction. It is also why nobody noticed the suite had gone red: a suite
    // that only runs when someone remembers to export RUN_FORK_TESTS never had to be reproducible,
    // so it stopped being either.
    //
    // WHY THIS BLOCK. 51_600_000 is a settled Base block far past any reorg depth, at which every
    // pool this suite touches was read directly — `getPool` on its factory, then `slot0()` and
    // `liquidity()` on the pool (`getSlot0`/`getLiquidity` on StateView for V4) — and found to carry
    // the depth its assertions assume:
    //   WETH/USDC pool        address      sqrtPriceX96                       active liquidity
    //   Uniswap V3  fee  100  0xb4CB…00e5  4_132_101_913_241_698_183_163_616      24_038_886_917_716_477
    //   Uniswap V3  fee  500  0xd0b5…F224  4_131_856_885_564_139_594_277_923     808_988_202_131_022_982
    //   Pancake V3  fee  100  0x72AB…2D38  4_132_330_840_528_280_703_159_469     577_334_287_827_915_413
    //   Pancake V3  fee  500  0xB775…4EaF  4_131_944_644_194_392_484_635_115     105_184_610_277_656_918
    //   Slipstream  ts     1  0xdbc6…30f1  4_131_954_798_421_743_161_782_731       2_174_963_273_977_217
    //   Slipstream  ts   100  0xb2cc…DC59  4_131_955_816_863_654_766_486_881  15_980_596_793_631_966_421
    //   Uniswap V4  fee 3000  (singleton)  4_133_846_099_584_121_493_958_376      14_168_194_053_762_665
    // A sqrtPriceX96 of 4.132e24 is about 2,720 USDC per WETH. Moving the pin means re-reading every
    // one of those, not just editing the number.
    uint256 constant FORK_BLOCK = 51_600_000;

    // V4 POOL SELECTION. This suite targeted fee 100 / tickSpacing 1. That pool is initialized on
    // Base — `getSlot0` returns a non-zero sqrtPriceX96, so the old `sqrtPriceX96 == 0` skip-guard
    // waved it through — but its ACTIVE LIQUIDITY IS ZERO, at this block and at head, and its price
    // has not moved since it was created. An exact-input swap fills nothing there, so
    // `testSwapV4_UniswapV4` could not have passed against it. Fee 3000 / tickSpacing 60 is the
    // WETH/USDC V4 pool that carries depth.
    uint24 constant V4_FEE = 3000;
    int24 constant V4_TICK_SPACING = 60;

    // Swap amounts
    uint256 constant SWAP_AMOUNT = 0.01 ether;

    /// {testSwapV3_PriceLimitPartialFill}: far more than the Uniswap V3 fee-500 pool absorbs before
    /// its price falls 5 bp in sqrt (≈ 10 bp in price) — at FORK_BLOCK that walk takes 7.807 WETH, so
    /// 1,000 cannot fill and the limit, not the input, ends the swap.
    uint256 constant PARTIAL_FILL_INPUT = 1000 ether;
    uint256 constant PARTIAL_FILL_LIMIT_BPS = 5;

    /// {testSwapV3_DistributedPriceLimit}: the common limit sits 2.5 bp (in sqrt) under the LOWEST
    /// spot of the six legs (Uniswap fee 500's, per the table above). Walking each leg to it takes, at
    /// FORK_BLOCK: 84.009 WETH on Slipstream ts-100, 4.105 on Pancake fee 100, 3.894 on Uniswap fee
    /// 500, 0.547 on Pancake fee 500, 0.143 on Uniswap fee 100 and 0.011 on Slipstream ts-1 — 92.709
    /// in all. 250 therefore leaves every leg stopped by the limit, and 157.291 left over that only
    /// the limit can explain.
    uint256 constant DISTRIBUTED_INPUT = 250 ether;
    uint256 constant DISTRIBUTED_LIMIT_DIVISOR = 4000;

    /// {testFlash_UniswapV3}: the borrowed input, and the USDC the Pot holds beforehand. 1 WETH sells
    /// for 2,718.23 USDC on the fee-500 pool; the callback sells that plus the 50 USDC float on
    /// Pancake's fee-500 pool for 1.0168 WETH, so the float (≈ 1.8%) covers both pools' fees and the
    /// gap between their prices with room to spare. The Pot holds NO WETH, so the pool can only be
    /// paid out of WETH the callback raised from the pool's own output.
    uint256 constant FLASH_AMOUNT = 1 ether;
    uint256 constant FLASH_USDC_FLOAT = 50e6;

    // What {ForkFlashEngine.swapBackV3} reported from inside the flash pool's callback.
    bool internal observed;
    uint256 internal observedTokenInHeld;
    uint256 internal observedTokenOutHeld;
    uint256 internal observedRepayIn;
    uint256 internal observedRepayOut;

    function setUp() public {
        // Skip when fork testing is disabled. When enabled, require the archive RPC URL.
        if (!vm.envOr("RUN_FORK_TESTS", false)) {
            vm.skip(true);
            return;
        }

        string memory rpcUrl = vm.envOr("BASE_RPC_URL", string(""));
        if (bytes(rpcUrl).length == 0) {
            revert ForkCredentialsMissing("BASE_RPC_URL");
        }

        vm.createSelectFork(rpcUrl, FORK_BLOCK);
        // An RPC that silently served a different height would move every amount below. Cheap to
        // assert, and it names the endpoint as the culprit instead of the assertions downstream.
        assertEq(block.number, FORK_BLOCK, "fork did not land on the pinned block");
        console.log("Forked Base mainnet at block:", block.number);

        // CRITICAL: Etch V4 PoolManager locally to fix transient storage + speed up tests
        // When etched, contract runs in Foundry's EVM while still reading state from fork
        vm.etch(UNISWAP_V4_POOL_MANAGER, UNISWAP_V4_POOL_MANAGER.code);

        // Deploy the Router and a real Pot on it, through a real Kitchen. The plain swaps prank the
        // Pot; the flash cooks {ForkFlashEngine} through the Pot's own `cook`, which is the only
        // thing that arms the `inFlightEngine` the Router runs a flash callback in.
        Router routerImpl = new Router();
        pot = PotFixture.deploy(address(this), address(routerImpl));
        router = IRouter(address(pot));
        engine = new ForkFlashEngine();
        console.log("Router deployed at:", address(routerImpl));
        console.log("Pot host deployed at:", address(pot));
    }

    /**
     * @notice Test V3 direct swap on Uniswap V3 pool
     */
    function testSwapV3_UniswapV3() public {
        console.log("\n=== Testing Uniswap V3 Direct Swap ===");

        // At a PINNED block the pool's existence is a fact about that block, not a runtime
        // condition — so this asserts rather than returning early. An early return here would be
        // another way for this suite to report green having tested nothing.
        address pool = _uniswapV3Pool(500);
        console.log("Uniswap V3 pool:", pool);

        deal(WETH, address(pot), SWAP_AMOUNT);
        uint160 spot = IV3PoolState(pool).slot0();

        // No price limit (0): the whole input must go in.
        (uint256 amountInUsed, uint256 amountOut) = _swapV3AsPot(pool, WETH, USDC, true, SWAP_AMOUNT, 0);

        console.log("WETH spent:", amountInUsed);
        console.log("USDC received:", amountOut);
        assertEq(amountInUsed, SWAP_AMOUNT, "exact input with no limit must spend all of it");
        _assertNearSpot(amountOut, SWAP_AMOUNT, spot);
    }

    /**
     * @notice Test V3 direct swap on PancakeSwap V3 pool — a pool that calls back as
     *         `pancakeV3SwapCallback`, not Uniswap's name
     */
    function testSwapV3_PancakeSwapV3() public {
        console.log("\n=== Testing PancakeSwap V3 Direct Swap ===");

        address pool = _pancakeV3Pool(500);
        console.log("PancakeSwap V3 pool:", pool);

        deal(WETH, address(pot), SWAP_AMOUNT);
        uint160 spot = IV3PoolState(pool).slot0();

        (uint256 amountInUsed, uint256 amountOut) = _swapV3AsPot(pool, WETH, USDC, true, SWAP_AMOUNT, 0);

        console.log("WETH spent:", amountInUsed);
        console.log("USDC received:", amountOut);
        assertEq(amountInUsed, SWAP_AMOUNT, "exact input with no limit must spend all of it");
        _assertNearSpot(amountOut, SWAP_AMOUNT, spot);
    }

    /**
     * @notice Test V4 direct swap on Uniswap V4 pool
     * @dev This tests the PoolManager unlock callback flow: take the output, then sync, transfer and
     *      settle the input, out of the Pot's own balance
     */
    function testSwapV4_UniswapV4() public {
        console.log("\n=== Testing Uniswap V4 Direct Swap ===");

        // Build PoolKey for WETH/USDC — see V4_FEE for why this pool and not fee 100.
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(WETH),
            currency1: Currency.wrap(USDC),
            fee: V4_FEE,
            tickSpacing: V4_TICK_SPACING,
            hooks: address(0)
        });

        // Both facts are pinned by FORK_BLOCK, so both assert. `sqrtPriceX96 != 0` alone is NOT
        // enough — the fee-100 pool passes it and has no liquidity to swap against, which is how
        // the old skip-guard let a dead pool look like a tested one.
        PoolId poolId = key.toId();
        (uint160 sqrtPriceX96,,,) = IStateView(UNISWAP_V4_STATE_VIEW).getSlot0(poolId);
        uint128 liquidity = IStateView(UNISWAP_V4_STATE_VIEW).getLiquidity(poolId);
        console.log("V4 Pool sqrtPriceX96:", sqrtPriceX96);
        console.log("V4 Pool liquidity:", liquidity);
        assertGt(sqrtPriceX96, 0, "V4 WETH/USDC pool must be initialized at FORK_BLOCK");
        assertGt(liquidity, 0, "V4 WETH/USDC pool must have active liquidity at FORK_BLOCK");

        deal(WETH, address(pot), SWAP_AMOUNT);
        uint256 managerWethBefore = IERC20(WETH).balanceOf(UNISWAP_V4_POOL_MANAGER);
        uint256 managerUsdcBefore = IERC20(USDC).balanceOf(UNISWAP_V4_POOL_MANAGER);

        vm.prank(address(pot));
        (uint256 amountInUsed, uint256 amountOut) = router.swapV4(
            UNISWAP_V4_POOL_MANAGER, key, Currency.unwrap(key.currency0), true, SWAP_AMOUNT, 0, address(pot)
        );

        console.log("WETH spent:", amountInUsed);
        console.log("USDC received:", amountOut);

        // The returns are the deltas the manager settled, and they are what moved: out of the Pot
        // into the manager on the input, out of the manager into the Pot on the output.
        assertEq(amountInUsed, SWAP_AMOUNT, "exact input with no limit must spend all of it");
        assertEq(IERC20(WETH).balanceOf(address(pot)), 0, "the Pot paid amountInUsed");
        assertEq(IERC20(USDC).balanceOf(address(pot)), amountOut, "the Pot received amountOut");
        assertEq(
            IERC20(WETH).balanceOf(UNISWAP_V4_POOL_MANAGER) - managerWethBefore,
            amountInUsed,
            "the manager was settled amountInUsed"
        );
        assertEq(
            managerUsdcBefore - IERC20(USDC).balanceOf(UNISWAP_V4_POOL_MANAGER),
            amountOut,
            "the manager released amountOut"
        );
        _assertNearSpot(amountOut, SWAP_AMOUNT, sqrtPriceX96);
    }

    /**
     * @notice A price limit inside the requested move stops a real V3 pool short: it takes only the
     *         input it consumed walking to the limit, the rest never leaves the Pot, and the pool's
     *         price ends exactly on the limit
     */
    function testSwapV3_PriceLimitPartialFill() public {
        address pool = _uniswapV3Pool(500);
        deal(WETH, address(pot), PARTIAL_FILL_INPUT);

        // Selling token0 pushes the price DOWN, so the limit sits below spot.
        uint160 spot = IV3PoolState(pool).slot0();
        uint160 limit = uint160(uint256(spot) * (10_000 - PARTIAL_FILL_LIMIT_BPS) / 10_000);

        (uint256 amountInUsed, uint256 amountOut) = _swapV3AsPot(pool, WETH, USDC, true, PARTIAL_FILL_INPUT, limit);

        console.log("WETH consumed (of 1,000):", amountInUsed);
        console.log("USDC out:", amountOut);

        assertGt(amountInUsed, 0, "the pool should consume some input before the limit");
        assertLt(amountInUsed, PARTIAL_FILL_INPUT, "the price limit should stop the fill short of the input");
        assertGt(amountOut, 0, "a partial fill still pays out");
        // The Router pays the pool what it asked for in the callback and nothing more, so the
        // unspent input is simply still in the Pot.
        assertEq(
            IERC20(WETH).balanceOf(address(pot)),
            PARTIAL_FILL_INPUT - amountInUsed,
            "the unspent input stays in the Pot"
        );
        assertEq(IV3PoolState(pool).slot0(), limit, "the pool should stop exactly on the price limit");
    }

    /**
     * @notice One input split across six real WETH/USDC pools — two Uniswap V3 tiers, two
     *         PancakeSwap V3 tiers and two Aerodrome Slipstream tick spacings — under ONE common
     *         sqrtPriceLimitX96, waterfall style: each leg is offered everything the legs before it
     *         left, and the next leg's offer is computed from the `amountInUsed` this one returned
     * @dev A common limit is the price-equalising split: each pool is filled until its marginal
     *      price reaches the same line. Every leg must START above the limit — a V3-family pool
     *      already at or past it refuses the swap outright (`SPL`) rather than filling nothing — so
     *      the limit is set just under the lowest spot of the six. With the input larger than all six
     *      can absorb to that line, every leg is stopped by the limit, which is what makes the
     *      returned `amountInUsed` the only correct basis for the next leg's offer.
     */
    function testSwapV3_DistributedPriceLimit() public {
        address[6] memory pools = [
            _uniswapV3Pool(500),
            _uniswapV3Pool(100),
            _pancakeV3Pool(100),
            _pancakeV3Pool(500),
            _slipstreamPool(100),
            _slipstreamPool(1)
        ];

        uint160 lowestSpot = type(uint160).max;
        for (uint256 i; i < pools.length; ++i) {
            uint160 spot = IV3PoolState(pools[i]).slot0();
            if (spot < lowestSpot) {
                lowestSpot = spot;
            }
        }
        uint160 limit = lowestSpot - lowestSpot / uint160(DISTRIBUTED_LIMIT_DIVISOR);

        deal(WETH, address(pot), DISTRIBUTED_INPUT);
        uint256 usdcBefore = IERC20(USDC).balanceOf(address(pot));

        uint256 remaining = DISTRIBUTED_INPUT;
        uint256 totalUsed;
        uint256 totalOut;
        for (uint256 i; i < pools.length; ++i) {
            assertGt(IV3PoolState(pools[i]).slot0(), limit, "every leg must start above the common limit");
            (uint256 used, uint256 out) = _swapV3AsPot(pools[i], WETH, USDC, true, remaining, limit);
            console.log("leg", i, pools[i]);
            console.log("  WETH used:", used);
            console.log("  USDC out:", out);

            assertGt(used, 0, "every leg should take some input before the limit");
            assertLt(used, remaining, "every leg should be stopped by the limit, not by its offer");
            assertEq(IV3PoolState(pools[i]).slot0(), limit, "every leg should end exactly on the common limit");

            remaining -= used;
            totalUsed += used;
            totalOut += out;
        }

        console.log("WETH used across the six legs:", totalUsed);
        console.log("WETH left over:", remaining);
        console.log("USDC out across the six legs:", totalOut);

        assertEq(totalUsed + remaining, DISTRIBUTED_INPUT, "inputs used plus the leftover must be the whole input");
        assertEq(IERC20(WETH).balanceOf(address(pot)), remaining, "the leftover is what stayed in the Pot");
        assertEq(
            IERC20(USDC).balanceOf(address(pot)) - usdcBefore, totalOut, "the legs' outputs are the Pot's USDC delta"
        );
        assertGt(remaining, 0, "the limit, not the input, should end the split");
    }

    /**
     * @notice A flash swap on a real Uniswap V3 pool, cooked through a real Pot. The callback program
     *         runs after the pool has sent its output and before the Router pays it: it sees the
     *         borrowed USDC in the Pot and no WETH, then sells the USDC on PancakeSwap V3 for the
     *         WETH the pool is owed — a nested swap from inside the first one's callback
     * @dev The Pot starts with NO WETH, so the flash pool can only be paid out of WETH the callback
     *      raised from that pool's own output. A Router that paid before running the program, or
     *      ran it outside the callback, fails this on the payment.
     */
    function testFlash_UniswapV3() public {
        address flashPool = _uniswapV3Pool(500);
        address repayPool = _pancakeV3Pool(500);

        deal(USDC, address(pot), FLASH_USDC_FLOAT);
        assertEq(IERC20(WETH).balanceOf(address(pot)), 0, "the Pot must start with none of the input it owes");
        uint256 poolWethBefore = IERC20(WETH).balanceOf(flashPool);
        uint256 poolUsdcBefore = IERC20(USDC).balanceOf(flashPool);

        bytes memory callback =
            abi.encodeCall(ForkFlashEngine.swapBackV3, (address(this), WETH, USDC, repayPool, false));
        bytes memory swap =
            abi.encodeCall(IRouter.swapV3, (flashPool, WETH, true, FLASH_AMOUNT, uint160(0), address(pot)));
        (uint256 amountInUsed, uint256 amountOut) =
            abi.decode(_cook(abi.encodeCall(ForkFlashEngine.run, (callback, swap))), (uint256, uint256));

        console.log("WETH borrowed and repaid:", amountInUsed);
        console.log("USDC borrowed:", amountOut);
        console.log("WETH bought back in the callback:", observedRepayOut);

        assertTrue(observed, "the callback program never ran");
        // What the program saw, mid-swap: the output already in the Pot, the input not yet paid.
        assertEq(observedTokenInHeld, 0, "inside the callback the Pot held no WETH: the pool was not yet paid");
        assertEq(
            observedTokenOutHeld,
            FLASH_USDC_FLOAT + amountOut,
            "inside the callback the borrowed output was already in the Pot"
        );
        // The program spent all of it, and the pool was paid out of what that raised.
        assertEq(observedRepayIn, observedTokenOutHeld, "the callback sold every USDC the Pot held");
        assertEq(amountInUsed, FLASH_AMOUNT, "exact input with no limit must take all of it");
        assertEq(IERC20(USDC).balanceOf(address(pot)), 0, "the Pot spent the float and the borrowed USDC");
        assertEq(
            IERC20(WETH).balanceOf(address(pot)),
            observedRepayOut - amountInUsed,
            "the Pot keeps what it bought back less what the flash pool was paid"
        );
        // The flash pool's side of the returns.
        assertEq(
            IERC20(WETH).balanceOf(flashPool) - poolWethBefore, amountInUsed, "the flash pool received amountInUsed"
        );
        assertEq(poolUsdcBefore - IERC20(USDC).balanceOf(flashPool), amountOut, "the flash pool sent amountOut");
    }

    // =========================================================================
    // IFlashObserver
    // =========================================================================

    function observe(
        uint256 tokenInHeld,
        uint256 tokenOutHeld,
        uint256 repayIn,
        uint256 repayOut
    ) external {
        assertEq(msg.sender, address(pot), "only the Pot, running the callback, reports");
        observed = true;
        observedTokenInHeld = tokenInHeld;
        observedTokenOutHeld = tokenOutHeld;
        observedRepayIn = repayIn;
        observedRepayOut = repayOut;
    }

    // =========================================================================
    // Helpers
    // =========================================================================

    /// @dev Swap as the Pot and hold the returns to the balances on BOTH sides: `amountInUsed` must be
    ///      what left the Pot and reached the pool, `amountOut` what left the pool and reached the Pot.
    function _swapV3AsPot(
        address pool,
        address tokenIn,
        address tokenOut,
        bool zeroForOne,
        uint256 amountIn,
        uint160 limit
    ) internal returns (uint256 amountInUsed, uint256 amountOut) {
        uint256 potInBefore = IERC20(tokenIn).balanceOf(address(pot));
        uint256 potOutBefore = IERC20(tokenOut).balanceOf(address(pot));
        uint256 poolInBefore = IERC20(tokenIn).balanceOf(pool);
        uint256 poolOutBefore = IERC20(tokenOut).balanceOf(pool);

        vm.prank(address(pot));
        (amountInUsed, amountOut) = router.swapV3(pool, tokenIn, zeroForOne, amountIn, limit, address(pot));

        assertEq(potInBefore - IERC20(tokenIn).balanceOf(address(pot)), amountInUsed, "amountInUsed left the Pot");
        assertEq(IERC20(tokenOut).balanceOf(address(pot)) - potOutBefore, amountOut, "amountOut reached the Pot");
        assertEq(IERC20(tokenIn).balanceOf(pool) - poolInBefore, amountInUsed, "amountInUsed reached the pool");
        assertEq(poolOutBefore - IERC20(tokenOut).balanceOf(pool), amountOut, "amountOut left the pool");
    }

    /// @dev Cook `program` on the Pot with {ForkFlashEngine} as the engine. `cook` returns the
    ///      engine's output raw rather than ABI-wrapped, so this is a low-level call.
    function _cook(
        bytes memory program
    ) internal returns (bytes memory result) {
        bool ok;
        (ok, result) = address(pot).call(abi.encodeCall(Pot.cook, (address(engine), program)));
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(result, 32), mload(result))
            }
        }
    }

    /// @dev A small WETH -> USDC sale lands just under spot: below it by the fee tier and a sliver of
    ///      impact, never above it, and never by 1%. Holds the lane the Router read to real V3 math —
    ///      a Router that took the wrong delta as the output would report WETH-sized numbers here.
    function _assertNearSpot(
        uint256 amountOut,
        uint256 amountIn,
        uint160 sqrtPriceX96
    ) internal pure {
        uint256 atSpot = (amountIn * uint256(sqrtPriceX96) * uint256(sqrtPriceX96)) >> 192;
        assertLe(amountOut, atSpot, "a sale cannot beat the spot price");
        assertGe(amountOut, atSpot * 99 / 100, "a small sale should land within 1% of spot");
    }

    function _uniswapV3Pool(
        uint24 fee
    ) internal view returns (address pool) {
        pool = IUniswapV3Factory(UNISWAP_V3_FACTORY).getPool(WETH, USDC, fee);
        _requireLive(pool, "Uniswap V3 WETH/USDC pool must exist with liquidity at FORK_BLOCK");
    }

    function _pancakeV3Pool(
        uint24 fee
    ) internal view returns (address pool) {
        pool = IUniswapV3Factory(PANCAKE_V3_FACTORY).getPool(WETH, USDC, fee);
        _requireLive(pool, "PancakeSwap V3 WETH/USDC pool must exist with liquidity at FORK_BLOCK");
    }

    function _slipstreamPool(
        int24 tickSpacing
    ) internal view returns (address pool) {
        pool = ISlipstreamFactory(SLIPSTREAM_FACTORY).getPool(WETH, USDC, tickSpacing);
        _requireLive(pool, "Slipstream WETH/USDC pool must exist with liquidity at FORK_BLOCK");
    }

    /// @dev At a pinned block a pool's existence and depth are facts, so a missing one asserts
    ///      rather than returning early — an early return is a test reporting green over nothing.
    function _requireLive(
        address pool,
        string memory message
    ) internal view {
        assertTrue(pool != address(0), message);
        assertGt(IV3PoolState(pool).liquidity(), 0, message);
    }
}
