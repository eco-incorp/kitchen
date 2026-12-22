// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { IUniswapV3Pool } from "../../src/interfaces/IUniswapV3Pool.sol";
import { PotFixture } from "../helpers/PotFixture.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "forge-std/Test.sol";
import { VmSafe } from "forge-std/Vm.sol";
import "forge-std/console.sol";

interface IHyperswapV3Factory {
    function getPool(
        address tokenA,
        address tokenB,
        uint24 fee
    ) external view returns (address pool);
}

/**
 * @title Router HyperSwap V3 Fork Test (HyperEVM)
 * @notice The generation-4 Router against real HyperSwap V3 pools on HyperEVM. HyperSwap V3 is a
 *         Uniswap V3 fork whose pools keep Uniswap's `swap` but call back as
 *         `hyperswapV3SwapCallback`, so a Router that answers only Uniswap's name cannot pay them:
 *         the callback lands in the Pot's fallback, the Router has no such function, and the pool's
 *         swap reverts. Here: the selector read off a pool's runtime and recorded from a swap, exact
 *         input in both directions (USDT0 -> USDe, WHYPE -> USDT0), and a price-limit partial fill.
 * @dev Every swap holds the Router's returns to what moved, on the Pot's side and the pool's. The
 *      callback selectors are literals rather than `Router.hyperswapV3SwapCallback.selector`, so this
 *      suite compiles and runs against a Router that lacks the name, which is how it was shown red.
 */
contract RouterHyperswapForkTest is Test {
    /// Thrown when the suite was ASKED to run (RUN_FORK_TESTS=true) but the endpoint it needs is
    /// absent. Deliberately not a `vm.skip` and not an `assert`: see RouterFork.t.sol's setUp.
    error ForkCredentialsMissing(string variableName);

    /// `bytes4(keccak256("hyperswapV3SwapCallback(int256,int256,bytes)"))`, the name HyperSwap V3
    /// pools call back under, and Uniswap V3's `uniswapV3SwapCallback(int256,int256,bytes)`.
    bytes4 internal constant HYPERSWAP_V3_SWAP_CALLBACK = 0xfa85398b;
    bytes4 internal constant UNISWAP_V3_SWAP_CALLBACK = 0xfa461e33;
    /// Uniswap V3's pool `swap(address,bool,int256,uint160,bytes)`, which HyperSwap V3 keeps.
    bytes4 internal constant POOL_SWAP = 0x128acb08;

    IRouter public router;
    /// A real {Pot}, the delegatecall host and the payer. Every swap entrypoint is `onlySelf`, which
    /// under the Pot's delegatecall means "called by the Pot", so the cases prank it.
    Pot public pot;
    /// The Router the Pot delegatecalls, so a recorded delegatecall can be checked against it.
    address internal routerImpl;

    address constant HYPERSWAP_V3_FACTORY = 0xB1c0fa0B789320044A6F623cFe5eBda9562602E3;

    // HyperEVM tokens. USDe (0x5d3a…) sorts below USDT0 (0xB8CE…), so in the USDT0/USDe pool USDe is
    // token0 and selling USDT0 is NOT `zeroForOne`. WHYPE (0x5555…) sorts below USDT0, so in the
    // WHYPE/USDT0 pool selling WHYPE IS `zeroForOne`. One case per direction, so each delta lane is
    // the input lane once.
    address constant USDT0 = 0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb;
    address constant USDE = 0x5d3a1Ff2b6BAb83b63cd9AD0787074081a52ef34;
    address constant WHYPE = 0x5555555555555555555555555555555555555555;

    // HyperEVM mainnet, PINNED, for the reason RouterFork.t.sol spells out: an unpinned fork moves
    // every amount asserted below with the chain.
    //
    // WHY THIS BLOCK. The public endpoint (rpc.hyperliquid.xyz/evm) answers EVERY block number with
    // its head state: a volatile pool's `slot0` read 200,000 blocks back returned the head's value.
    // So the pin is the head the facts below were read at, and the run that populated Foundry's rpc
    // cache read them there too. CI reaches the block through the Alchemy key, which is archive.
    //   HyperSwap V3 USDT0/USDe  fee 100 (tickSpacing 1)   -> 0xb0588a09096f1029b25d14f788a480044d8c546b
    //     sqrtPriceX96 79_258_420_226_491_792_366_804, liquidity 6_711_879_116_433_630_051
    //   HyperSwap V3 WHYPE/USDT0 fee 500 (tickSpacing 10)  -> 0x337b56d87a6185cd46af3ac2cdf03cbc37070c30
    //     sqrtPriceX96 628_437_560_998_884_992_282_126, liquidity 31_031_104_509_406_618
    // These are the deepest USDT0/USDe and WHYPE/USDT0 tiers. Moving the pin means re-reading
    // those, not just editing the number.
    uint256 constant FORK_BLOCK = 51_957_345;

    /// Small next to both pools, so each sale lands within 1% of spot: 1,000 USDT0 and 10 WHYPE.
    uint256 constant USDT0_IN = 1000e6;
    uint256 constant WHYPE_IN = 10 ether;

    /// {testSwapV3_HyperswapV3_PriceLimitPartialFill}: selling USDT0 (token1) pushes the price UP,
    /// and the limit sits 5 bp (in sqrt) above spot. At the liquidity above, that walk takes a few
    /// thousand USDT0, so 100,000,000 cannot fill it: the limit, not the input, ends the swap.
    uint256 constant PARTIAL_FILL_USDT0_IN = 100_000_000e6;
    uint256 constant PARTIAL_FILL_LIMIT_BPS = 5;

    address internal usdt0Usde;
    address internal whypeUsdt0;

    function setUp() public {
        // Nobody asked for fork coverage: SKIP. Somebody asked and the endpoint is missing: REVERT.
        // See RouterFork.t.sol's setUp for why the two absences get different answers.
        if (!vm.envOr("RUN_FORK_TESTS", false)) {
            vm.skip(true);
            return;
        }

        string memory rpcUrl = vm.envOr("HYPEREVM_RPC_URL", string(""));
        if (bytes(rpcUrl).length == 0) {
            revert ForkCredentialsMissing("HYPEREVM_RPC_URL");
        }

        vm.createSelectFork(rpcUrl, FORK_BLOCK);
        assertEq(block.number, FORK_BLOCK, "fork did not land on the pinned block");
        assertEq(block.chainid, 999, "the endpoint is not HyperEVM mainnet");
        console.log("Forked HyperEVM mainnet at block:", block.number);

        routerImpl = address(new Router());
        pot = PotFixture.deploy(address(this), routerImpl);
        router = IRouter(address(pot));

        // At a pinned block the pools and their depth are facts about that block, so all assert.
        usdt0Usde = _pool(USDE, USDT0, 100);
        whypeUsdt0 = _pool(WHYPE, USDT0, 500);
    }

    /// @notice A HyperSwap V3 pool calls back under `hyperswapV3SwapCallback` and never under
    ///         Uniswap's name: its runtime pushes that selector at both of its swap call sites (one
    ///         per direction) and never pushes `uniswapV3SwapCallback`, while it still dispatches
    ///         Uniswap V3's `swap`. Read off both pools' runtimes.
    function testHyperswapV3Pool_CallsBackOnlyAsHyperswapV3SwapCallback() public view {
        address[2] memory pools = [usdt0Usde, whypeUsdt0];
        for (uint256 i; i < pools.length; ++i) {
            bytes memory code = pools[i].code;
            assertEq(
                _pushes(code, HYPERSWAP_V3_SWAP_CALLBACK), 2, "one hyperswapV3SwapCallback call site per direction"
            );
            assertEq(_pushes(code, UNISWAP_V3_SWAP_CALLBACK), 0, "the pool never calls uniswapV3SwapCallback");
            assertEq(_pushes(code, POOL_SWAP), 1, "the pool dispatches Uniswap V3's swap");
        }
    }

    /// @notice The callback a real swap makes, recorded: the pool calls the Pot exactly once, with
    ///         `hyperswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes data)` —
    ///         the input lane owed, the output lane received, no data (a plain swap sends none) — the
    ///         Pot forwards those exact bytes through its Dispatcher to its Router, which answers: the swap
    ///         succeeds and reports the callback's lanes.
    function testSwapV3_HyperswapV3_RecordedCallback() public {
        deal(USDT0, address(pot), USDT0_IN);

        vm.startStateDiffRecording();
        vm.prank(address(pot));
        (bool ok, bytes memory ret) = address(pot)
            .call(abi.encodeCall(IRouter.swapV3, (usdt0Usde, USDT0, false, USDT0_IN, uint160(0), address(pot))));
        Vm.AccountAccess[] memory accesses = vm.stopAndReturnStateDiff();

        uint256 callbacks;
        uint256 at;
        for (uint256 i; i < accesses.length; ++i) {
            if (
                accesses[i].kind == VmSafe.AccountAccessKind.Call && accesses[i].accessor == usdt0Usde
                    && accesses[i].account == address(pot)
            ) {
                ++callbacks;
                at = i;
            }
        }
        assertEq(callbacks, 1, "the pool calls the Pot exactly once");
        bytes memory data = accesses[at].data;
        assertEq(bytes4(data), HYPERSWAP_V3_SWAP_CALLBACK, "the pool calls back as hyperswapV3SwapCallback");
        (int256 amount0Delta, int256 amount1Delta, bytes memory handedBack) =
            abi.decode(_args(data), (int256, int256, bytes));
        assertEq(data.length, 4 + 4 * 32, "(int256, int256, bytes) with empty bytes: four words");
        assertEq(amount1Delta, int256(USDT0_IN), "USDT0 is token1, the input lane: owed in full");
        assertLt(amount0Delta, 0, "USDe is token0, the output lane: already sent");
        assertEq(handedBack.length, 0, "a plain swap hands the pool no data");

        // Both delegatecalls preserve the pool's callback calldata.
        assertEq(uint8(accesses[at + 1].kind), uint8(VmSafe.AccountAccessKind.DelegateCall), "the Pot delegatecalls");
        assertEq(accesses[at + 1].account, pot.dispatcher(), "into its Dispatcher");
        assertEq(accesses[at + 1].data, data, "Dispatcher receives the pool's calldata");
        assertEq(
            uint8(accesses[at + 2].kind), uint8(VmSafe.AccountAccessKind.DelegateCall), "the Dispatcher delegatecalls"
        );
        assertEq(accesses[at + 2].account, routerImpl, "into the Pot's Router");
        assertEq(accesses[at + 2].data, data, "Router receives the pool's calldata");

        assertTrue(ok, "the swap reverted: the Router does not answer hyperswapV3SwapCallback");
        (uint256 amountInUsed, uint256 amountOut) = abi.decode(ret, (uint256, uint256));
        assertEq(amountInUsed, uint256(amount1Delta), "amountInUsed is the lane the callback paid");
        assertEq(amountOut, uint256(-amount0Delta), "amountOut is the lane the pool sent");
    }

    /// @notice An exact-input USDT0 to USDe swap spends the entire input and returns within 1% of spot.
    function testSwapV3_HyperswapV3_Usdt0ToUsde() public {
        deal(USDT0, address(pot), USDT0_IN);
        (uint160 spot,,,,,,) = IUniswapV3Pool(usdt0Usde).slot0();

        (uint256 amountInUsed, uint256 amountOut) = _swapAsPot(usdt0Usde, USDT0, USDE, false, USDT0_IN, 0);

        console.log("USDT0 paid:", amountInUsed);
        console.log("USDe received:", amountOut);
        assertEq(amountInUsed, USDT0_IN, "exact input with no limit must spend all of it");
        assertEq(IERC20(USDT0).balanceOf(address(pot)), 0, "the Pot paid all its USDT0");
        // Buying token0 with token1: at spot, `amountIn / price`.
        uint256 atSpot = (USDT0_IN << 192) / (uint256(spot) * uint256(spot));
        assertLe(amountOut, atSpot, "a purchase cannot beat the spot price");
        assertGe(amountOut, atSpot * 99 / 100, "a small purchase should land within 1% of spot");
    }

    /// @notice WHYPE -> USDT0, the other direction: token0 in, so `amount0Delta` is the lane paid.
    function testSwapV3_HyperswapV3_WhypeToUsdt0() public {
        deal(WHYPE, address(pot), WHYPE_IN);
        (uint160 spot,,,,,,) = IUniswapV3Pool(whypeUsdt0).slot0();

        (uint256 amountInUsed, uint256 amountOut) = _swapAsPot(whypeUsdt0, WHYPE, USDT0, true, WHYPE_IN, 0);

        console.log("WHYPE paid:", amountInUsed);
        console.log("USDT0 received:", amountOut);
        assertEq(amountInUsed, WHYPE_IN, "exact input with no limit must spend all of it");
        assertEq(IERC20(WHYPE).balanceOf(address(pot)), 0, "the Pot paid all its WHYPE");
        // Selling token0 for token1: at spot, `amountIn * price`.
        uint256 atSpot = (WHYPE_IN * uint256(spot) * uint256(spot)) >> 192;
        assertLe(amountOut, atSpot, "a sale cannot beat the spot price");
        assertGe(amountOut, atSpot * 99 / 100, "a small sale should land within 1% of spot");
    }

    /// @notice At a price limit the pool receives only the input it used. The remaining tokens stay in the Pot.
    function testSwapV3_HyperswapV3_PriceLimitPartialFill() public {
        deal(USDT0, address(pot), PARTIAL_FILL_USDT0_IN);
        (uint160 spot,,,,,,) = IUniswapV3Pool(usdt0Usde).slot0();
        uint160 limit = uint160(uint256(spot) * (10_000 + PARTIAL_FILL_LIMIT_BPS) / 10_000);

        (uint256 amountInUsed, uint256 amountOut) =
            _swapAsPot(usdt0Usde, USDT0, USDE, false, PARTIAL_FILL_USDT0_IN, limit);

        console.log("USDT0 consumed (of 100M):", amountInUsed);
        console.log("USDe out:", amountOut);
        assertGt(amountInUsed, 0, "the pool should consume some input before the limit");
        assertLt(amountInUsed, PARTIAL_FILL_USDT0_IN, "the price limit should stop the fill short of the input");
        assertEq(
            IERC20(USDT0).balanceOf(address(pot)),
            PARTIAL_FILL_USDT0_IN - amountInUsed,
            "the unspent USDT0 stays in the Pot"
        );
        (uint160 after_,,,,,,) = IUniswapV3Pool(usdt0Usde).slot0();
        assertEq(after_, limit, "the pool should stop exactly on the price limit");
    }

    // =========================================================================
    // Helpers
    // =========================================================================

    /// @dev Swap as the Pot and hold the returns to the balances on BOTH sides: `amountInUsed` must be
    ///      what left the Pot and reached the pool, `amountOut` what left the pool and reached the Pot.
    function _swapAsPot(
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

    /// @dev The factory's pool for the pair and fee, held to its tokens and to active liquidity.
    function _pool(
        address token0,
        address token1,
        uint24 fee
    ) internal view returns (address pool) {
        pool = IHyperswapV3Factory(HYPERSWAP_V3_FACTORY).getPool(token0, token1, fee);
        assertTrue(pool != address(0), "the HyperSwap V3 pool must exist at FORK_BLOCK");
        assertEq(IUniswapV3Pool(pool).token0(), token0, "token0");
        assertEq(IUniswapV3Pool(pool).token1(), token1, "token1");
        assertEq(IUniswapV3Pool(pool).fee(), fee, "fee");
        assertGt(IUniswapV3Pool(pool).liquidity(), 0, "the pool must have active liquidity at FORK_BLOCK");
    }

    /// @dev How many PUSH4 instructions in `code` push `selector`. Each PUSH's own immediate is skipped,
    ///      so a selector-shaped constant inside one is never read as an instruction, and the scan
    ///      stops at the CBOR metadata solc appends (its last two bytes are its length).
    function _pushes(
        bytes memory code,
        bytes4 selector
    ) internal pure returns (uint256 count) {
        uint256 end = code.length - 2 - (uint256(uint8(code[code.length - 2])) << 8 | uint8(code[code.length - 1]));
        uint256 i;
        while (i < end) {
            uint8 op = uint8(code[i]);
            if (
                op == 0x63 && i + 4 < end
                    && bytes4(
                            uint32(uint8(code[i + 1])) << 24 | uint32(uint8(code[i + 2])) << 16
                                | uint32(uint8(code[i + 3])) << 8 | uint32(uint8(code[i + 4]))
                        ) == selector
            ) {
                ++count;
            }
            i += op >= 0x60 && op <= 0x7F ? uint256(op) - 0x5E : 1;
        }
    }

    /// @dev A call's arguments, with the selector stripped.
    function _args(
        bytes memory data
    ) internal pure returns (bytes memory args) {
        args = new bytes(data.length - 4);
        for (uint256 i; i < args.length; ++i) {
            args[i] = data[i + 4];
        }
    }
}
