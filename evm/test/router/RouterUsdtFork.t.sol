// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { IUniswapV3Pool } from "../../src/interfaces/IUniswapV3Pool.sol";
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

/// @dev The slice of Tether's own surface this suite reads. Not `IERC20`: USDT's `transfer` returns
///      nothing, which is the whole reason the suite exists.
interface ITetherToken {
    function basisPointsRate() external view returns (uint256);
    function maximumFee() external view returns (uint256);
}

/**
 * @title Router USDT Fork Test (Ethereum)
 * @notice The generation-4 Router paying and receiving REAL Tether USD on a real Uniswap V3 pool.
 * @dev USDT's `transfer` returns no value. The Router pays every V3-family pool from its callback with
 *      `SafeERC20.safeTransfer`, which accepts an empty return, and the pool pays out with its own
 *      `TransferHelper`, which does too; a plain `IERC20.transfer` against this token reverts on
 *      decoding. Mocks of that behaviour exist (`test/mocks/MockUSDT.sol`), and this is the case
 *      against the token itself. Every case also holds the Router's returns to what moved, on the
 *      Pot's side and the pool's.
 */
contract RouterUsdtForkTest is Test {
    /// Thrown when the suite was ASKED to run (RUN_FORK_TESTS=true) but the endpoint it needs is
    /// absent. Deliberately not a `vm.skip` and not an `assert`: see RouterFork.t.sol's setUp.
    error ForkCredentialsMissing(string variableName);

    IRouter public router;
    /// A real {Pot}, the delegatecall host and the payer. Every swap entrypoint is `onlySelf`, which
    /// under the Pot's delegatecall means "called by the Pot", so the cases prank it.
    Pot public pot;

    // Ethereum mainnet tokens. WETH (0xC02a…) sorts below USDT (0xdAC1…), so in the WETH/USDT pool
    // WETH is token0: selling WETH is `zeroForOne`, selling USDT is not.
    address constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address constant USDT = 0xdAC17F958D2ee523a2206206994597C13D831ec7;

    address constant UNISWAP_V3_FACTORY = 0x1F98431c8aD98523631AE4a59f267346ea31F984;

    // Ethereum mainnet, PINNED, for the reason RouterFork.t.sol spells out: an unpinned fork moves
    // every amount asserted below with the chain.
    //
    // WHY THIS BLOCK. It was the chain's `finalized` block when the suite was written (head was
    // 26_093_975), read off the endpoint, so it cannot reorg. At it the pool below was read
    // directly — `getPool` on the factory, then `slot0()` and `liquidity()` on the pool — and
    // Tether's fee switch was read off the token:
    //   Uniswap V3 WETH/USDT fee 500 -> 0x11b815efB8f581194ae79006d24E0d814B7697F6,
    //     sqrtPriceX96 4_103_865_178_148_682_375_502_044 (≈ 2,683 USDT per WETH), tick -197_374,
    //     liquidity 819_724_768_121_789_359
    //   USDT basisPointsRate() = 0, maximumFee() = 0
    // Moving the pin means re-reading those, not just editing the number.
    //
    // A recent block rather than a deep one: the endpoint this suite was written against serves state
    // for only the last ~126 blocks, so the pin had to be read inside that window; Foundry's rpc cache
    // carries it after that. CI reaches it through the Alchemy key, which is archive.
    uint256 constant FORK_BLOCK = 26_093_883;

    /// Small next to the pool (see FORK_BLOCK), so each sale lands within 1% of spot: 1 WETH out,
    /// 1,000 USDT in.
    uint256 constant WETH_IN = 1 ether;
    uint256 constant USDT_IN = 1000e6;

    /// {testSwapV3_UsdtIn_PriceLimitPartialFill}: buying WETH with USDT pushes the price UP; the limit
    /// sits 5 bp (in sqrt) above spot. At the FORK_BLOCK liquidity that walk takes ≈ 21,241 USDT, so
    /// 10,000,000 cannot fill it: the limit, not the input, ends the swap, and the Router pays USDT
    /// for a partial amount.
    uint256 constant PARTIAL_FILL_USDT_IN = 10_000_000e6;
    uint256 constant PARTIAL_FILL_LIMIT_BPS = 5;

    address internal pool;

    function setUp() public {
        // Nobody asked for fork coverage: SKIP. Somebody asked and the endpoint is missing: REVERT.
        // See RouterFork.t.sol's setUp for why the two absences get different answers.
        if (!vm.envOr("RUN_FORK_TESTS", false)) {
            vm.skip(true);
            return;
        }

        string memory rpcUrl = vm.envOr("ETHEREUM_RPC_URL", string(""));
        if (bytes(rpcUrl).length == 0) {
            revert ForkCredentialsMissing("ETHEREUM_RPC_URL");
        }

        vm.createSelectFork(rpcUrl, FORK_BLOCK);
        assertEq(block.number, FORK_BLOCK, "fork did not land on the pinned block");
        console.log("Forked Ethereum mainnet at block:", block.number);

        Router routerImpl = new Router();
        pot = PotFixture.deploy(address(this), address(routerImpl));
        router = IRouter(address(pot));

        // At a pinned block the pool and its depth are facts about that block, so both assert.
        pool = IUniswapV3Factory(UNISWAP_V3_FACTORY).getPool(WETH, USDT, 500);
        assertTrue(pool != address(0), "Uniswap V3 WETH/USDT fee-500 pool must exist at FORK_BLOCK");
        assertGt(IUniswapV3Pool(pool).liquidity(), 0, "the pool must have active liquidity at FORK_BLOCK");
        assertEq(IUniswapV3Pool(pool).token0(), WETH, "WETH must be the pool's token0");
        assertEq(IUniswapV3Pool(pool).token1(), USDT, "USDT must be the pool's token1");

        // A non-zero Tether fee would deliver less than the pool's reported output, and every
        // `amountOut == balance delta` below would be measuring the fee, not the Router.
        assertEq(ITetherToken(USDT).basisPointsRate(), 0, "Tether's transfer fee must be off at FORK_BLOCK");
        assertEq(ITetherToken(USDT).maximumFee(), 0, "Tether's transfer fee cap must be zero at FORK_BLOCK");
    }

    /// @notice USDT in: the Router pays the pool real USDT from its callback, through a transfer
    ///         that returns nothing
    function testSwapV3_UsdtIn() public {
        deal(USDT, address(pot), USDT_IN);
        (uint160 spot,,,,,,) = IUniswapV3Pool(pool).slot0();

        (uint256 amountInUsed, uint256 amountOut) = _swapAsPot(USDT, WETH, false, USDT_IN, 0);

        console.log("USDT paid:", amountInUsed);
        console.log("WETH received:", amountOut);
        assertEq(amountInUsed, USDT_IN, "exact input with no limit must spend all of it");
        assertEq(IERC20(USDT).balanceOf(address(pot)), 0, "the Pot paid all its USDT");
        // Buying token0 with token1: at spot, `amountIn / price`.
        uint256 atSpot = (USDT_IN << 192) / (uint256(spot) * uint256(spot));
        assertLe(amountOut, atSpot, "a purchase cannot beat the spot price");
        assertGe(amountOut, atSpot * 99 / 100, "a small purchase should land within 1% of spot");
    }

    /// @notice USDT out: the pool pays the Pot real USDT, and the Router reports what arrived
    function testSwapV3_UsdtOut() public {
        deal(WETH, address(pot), WETH_IN);
        (uint160 spot,,,,,,) = IUniswapV3Pool(pool).slot0();

        (uint256 amountInUsed, uint256 amountOut) = _swapAsPot(WETH, USDT, true, WETH_IN, 0);

        console.log("WETH paid:", amountInUsed);
        console.log("USDT received:", amountOut);
        assertEq(amountInUsed, WETH_IN, "exact input with no limit must spend all of it");
        assertEq(IERC20(USDT).balanceOf(address(pot)), amountOut, "the Pot holds exactly the USDT reported");
        // Selling token0 for token1: at spot, `amountIn * price`.
        uint256 atSpot = (WETH_IN * uint256(spot) * uint256(spot)) >> 192;
        assertLe(amountOut, atSpot, "a sale cannot beat the spot price");
        assertGe(amountOut, atSpot * 99 / 100, "a small sale should land within 1% of spot");
    }

    /// @notice USDT in under a price limit: the pool stops on the limit and is paid only the USDT it
    ///         used, the rest never leaves the Pot
    function testSwapV3_UsdtIn_PriceLimitPartialFill() public {
        deal(USDT, address(pot), PARTIAL_FILL_USDT_IN);
        (uint160 spot,,,,,,) = IUniswapV3Pool(pool).slot0();
        uint160 limit = uint160(uint256(spot) * (10_000 + PARTIAL_FILL_LIMIT_BPS) / 10_000);

        (uint256 amountInUsed, uint256 amountOut) = _swapAsPot(USDT, WETH, false, PARTIAL_FILL_USDT_IN, limit);

        console.log("USDT consumed (of 10M):", amountInUsed);
        console.log("WETH out:", amountOut);
        assertGt(amountInUsed, 0, "the pool should consume some input before the limit");
        assertLt(amountInUsed, PARTIAL_FILL_USDT_IN, "the price limit should stop the fill short of the input");
        assertEq(
            IERC20(USDT).balanceOf(address(pot)),
            PARTIAL_FILL_USDT_IN - amountInUsed,
            "the unspent USDT stays in the Pot"
        );
        (uint160 after_,,,,,,) = IUniswapV3Pool(pool).slot0();
        assertEq(after_, limit, "the pool should stop exactly on the price limit");
    }

    /// @dev Swap as the Pot and hold the returns to the balances on BOTH sides: `amountInUsed` must be
    ///      what left the Pot and reached the pool, `amountOut` what left the pool and reached the Pot.
    function _swapAsPot(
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
}
