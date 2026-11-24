// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import {
    IBinPoolManager,
    ICLPoolManager,
    ILockCallback,
    IVault,
    InfinityPoolKey
} from "../../src/interfaces/IPancakeInfinity.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { Currency, CurrencyLibrary } from "../../src/interfaces/IUniswapV4.sol";
import { PotFixture } from "../helpers/PotFixture.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "forge-std/Test.sol";
import "forge-std/console.sol";

/// @dev Where {InfinityFlashEngine}'s callback program reports what it saw. The test contract.
interface IInfinityFlashObserver {
    function observe(
        uint256 inputHeld,
        uint256 outputHeld,
        int256 inputDelta,
        int256 outputDelta
    ) external;
}

/// @title InfinityFlashEngine
/// @notice Stands in for the Sauce engine in {RouterInfinityForkTest.test_flash_infinityCL_beforeSettle}.
/// @dev A real {Pot} cooks it, so it only ever runs as a delegatecall in the Pot's context, and the
///      Pot's {Pot.inFlightEngine} names it for exactly as long as the cook lasts — which is what the
///      Router delegatecalls a flash callback into. {run} is the cooked program, {observeLock} the
///      fragment. Neither reads its own storage, since under a delegatecall there is none.
contract InfinityFlashEngine {
    /// @notice The cooked program: one flash, its result returned raw through `cook`.
    function run(
        bytes calldata callback,
        bytes calldata swap
    ) external returns (uint256 amountInUsed, uint256 amountOut) {
        return IRouter(address(this)).flash(callback, swap);
    }

    /// @notice The callback fragment. Runs inside the Vault's lock, between the Router's TAKE of the
    ///         output and its SETTLE of the input, and reports both what the Pot holds and what the
    ///         Vault's flash accounting says the Pot owes at that moment.
    function observeLock(
        address observer,
        address vault,
        Currency currencyIn,
        Currency currencyOut
    ) external {
        IInfinityFlashObserver(observer)
            .observe(
                IERC20(Currency.unwrap(currencyIn)).balanceOf(address(this)),
                IERC20(Currency.unwrap(currencyOut)).balanceOf(address(this)),
                IVault(vault).currencyDelta(address(this), currencyIn),
                IVault(vault).currencyDelta(address(this), currencyOut)
            );
    }
}

/**
 * @title Router Infinity Fork Test (BSC)
 * @notice Exercises REAL PancakeSwap Infinity pools through the Vault lock with the generation-4
 *         Router, where the Pot is always the payer:
 *   - hookless USDT/Beat CL pool (fee 67, tickSpacing 1) — exact-in both directions, a price-limit
 *     partial fill, an external recipient, and a flash whose callback runs between take and settle
 *   - native-BNB/CAKE dynamic-fee CL pool — native settle{value} and native take paths
 *   - lisUSD/USD1 Bin pool (binStep 5) — exact-in both directions
 *   - negative: context cleared after a swap; a lock callback from anything but the Vault
 * @dev Pool keys are recovered ON-CHAIN via poolIdToPoolKey (verified public getter on both
 *      managers) from poolIds whose keccak256(abi.encode(key)) derivation was reproduced live.
 *      Gated like the Base fork suite: RUN_FORK_TESTS=true + BSC_RPC_URL (skips otherwise);
 *      pinned to a block probed during interface verification.
 *
 *      Every swap holds the Router's returns to what moved: `amountInUsed` is what left the Pot and
 *      reached the Vault, `amountOut` what left the Vault and reached the recipient.
 *
 *      Generation 3 took an external payer and had quote entrypoints; generation 4 has neither. The
 *      Pot pays every swap, so the external-payer case is now recipient-only, the
 *      "native settle needs a self payer" refusal has nothing left to refuse, and the two quote
 *      cases are gone. The flash case takes their place on the real Vault.
 */
contract RouterInfinityForkTest is Test, IInfinityFlashObserver {
    using CurrencyLibrary for Currency;

    /// Thrown when the suite was ASKED to run (RUN_FORK_TESTS=true) but the endpoint it needs is
    /// absent. Deliberately not a `vm.skip` and not an `assert`: see the setUp note.
    error ForkCredentialsMissing(string variableName);

    IRouter public router;
    /// A real {Pot} stands in as the delegatecall host, and it is the payer: generation 4 has no
    /// other. The plain swaps prank it — every swap entrypoint is `onlySelf`, which under the Pot's
    /// delegatecall means "called by the Pot" — and the flash cooks {InfinityFlashEngine} through its
    /// real `cook`, the only thing that arms the `inFlightEngine` a flash callback runs in.
    Pot public pot;
    InfinityFlashEngine internal engine;

    // BSC block probed during the interface freeze: every pool id below had its
    // `keccak256(abi.encode(key))` derivation reproduced against `poolIdToPoolKey` AT THIS HEIGHT,
    // and the price/round-trip bounds the tests assert were calibrated against its liquidity.
    // Moving the pin means re-probing all three pools, not just editing the number.
    //
    // It is deep enough that no free public BSC endpoint serves state here — `bsc-dataseed`,
    // `publicnode` and `drpc` all refuse ("missing trie node", or an archive-tier error). CI reaches
    // it through the Alchemy key the deploy workflows already use, which is archive. If that ever
    // stops being true the job fails at `createSelectFork`, loudly, which is the correct outcome:
    // an unreachable pin must not degrade into forking head.
    //
    // THE AMOUNTS AND ACCOUNTS BELOW ARE THE GENERATION-3 SUITE'S, ON PURPOSE. A run without archive
    // access can still replay a case whose every read is already in Foundry's rpc cache for this
    // block, and the port reads exactly what the generation-3 cases read: the same pools, inputs,
    // Pot and recipient. The flash case is the exact-in USDT -> Beat swap with a callback added, so it
    // reads nothing new either. A new pool, token or amount here needs an archive endpoint to verify.
    uint256 constant FORK_BLOCK = 108_129_542;

    // PancakeSwap Infinity singletons (BSC; same addresses on Base via create3)
    address constant VAULT = 0x238a358808379702088667322f80aC48bAd5e6c4;
    address constant CL_POOL_MANAGER = 0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b;
    address constant BIN_POOL_MANAGER = 0xC697d2898e0D09264376196696c51D7aBbbAA4a9;

    // Real pools (top-of-book, probed live; ids reproduce from their keys)
    bytes32 constant USDT_BEAT_CL_ID = 0xb2842060d68177ff202e81b3bd8588630fe7ede60e1a19f4d327125f73ae92be;
    bytes32 constant BNB_CAKE_CL_ID = 0x54c27041dfa246727d9351613eb35da028ddf377225d8db9e68ca3b569b5ba24;
    bytes32 constant LISUSD_USD1_BIN_ID = 0x87a668dbac7951c7a5ccd91c4c817da7de4f32bdc714c58eacc376eb41b64ee4;

    // BSC tokens (all 18 decimals)
    address constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    address constant CAKE = 0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82;

    InfinityPoolKey internal usdtBeatKey;
    InfinityPoolKey internal bnbCakeKey;
    InfinityPoolKey internal lisUsdUsd1Key;

    // What {InfinityFlashEngine.observeLock} reported from inside the Vault's lock.
    bool internal observed;
    uint256 internal observedInputHeld;
    uint256 internal observedOutputHeld;
    int256 internal observedInputDelta;
    int256 internal observedOutputDelta;

    function setUp() public {
        // Skip when fork testing is disabled. When enabled, require the archive RPC URL.
        if (!vm.envOr("RUN_FORK_TESTS", false)) {
            vm.skip(true);
            return;
        }

        string memory rpcUrl = vm.envOr("BSC_RPC_URL", string(""));
        if (bytes(rpcUrl).length == 0) {
            revert ForkCredentialsMissing("BSC_RPC_URL");
        }

        vm.createSelectFork(rpcUrl, FORK_BLOCK);
        // FORK_BLOCK is what every pool key, price and bound below was probed against. An endpoint
        // that served a different height would move all of them at once, so name the endpoint here
        // rather than let the first assertion downstream take the blame.
        assertEq(block.number, FORK_BLOCK, "fork did not land on the pinned block");
        console.log("Forked BSC mainnet at block:", block.number);

        // Etch the Infinity singletons locally (transient-storage-heavy contracts run in
        // Foundry's EVM while still reading state from the fork — the V4 fork-test pattern)
        vm.etch(VAULT, VAULT.code);
        vm.etch(CL_POOL_MANAGER, CL_POOL_MANAGER.code);
        vm.etch(BIN_POOL_MANAGER, BIN_POOL_MANAGER.code);

        // Deploy Router and the Pot host (whose fallback delegatecalls it). The engine comes after
        // the Pot so that the Router and Pot land where the generation-3 suite's did; see FORK_BLOCK.
        Router routerImpl = new Router();
        pot = PotFixture.deploy(address(this), address(routerImpl));
        router = IRouter(address(pot));
        engine = new InfinityFlashEngine();

        // Recover the full 6-field keys on-chain from the pinned pool ids
        usdtBeatKey = ICLPoolManager(CL_POOL_MANAGER).poolIdToPoolKey(USDT_BEAT_CL_ID);
        bnbCakeKey = ICLPoolManager(CL_POOL_MANAGER).poolIdToPoolKey(BNB_CAKE_CL_ID);
        lisUsdUsd1Key = IBinPoolManager(BIN_POOL_MANAGER).poolIdToPoolKey(LISUSD_USD1_BIN_ID);

        // Sanity-pin the recovered keys against the probed facts
        assertEq(usdtBeatKey.currency0.unwrap(), USDT, "USDT/Beat currency0 should be USDT");
        assertEq(usdtBeatKey.hooks, address(0), "USDT/Beat should be hookless");
        assertEq(uint256(usdtBeatKey.fee), 67, "USDT/Beat fee should be 67");
        assertEq(bnbCakeKey.currency0.unwrap(), address(0), "BNB/CAKE currency0 should be native");
        assertEq(bnbCakeKey.currency1.unwrap(), CAKE, "BNB/CAKE currency1 should be CAKE");
        assertEq(uint256(bnbCakeKey.fee), 0x800000, "BNB/CAKE fee should be dynamic");
        assertEq(keccak256(abi.encode(usdtBeatKey)), USDT_BEAT_CL_ID, "CL poolId derivation");
        assertEq(keccak256(abi.encode(lisUsdUsd1Key)), LISUSD_USD1_BIN_ID, "Bin poolId derivation");
    }

    // =========================================================================
    // CL — hookless USDT/Beat (fee 67, tickSpacing 1)
    // =========================================================================

    /// @notice Exact-in USDT -> Beat: the returns are what the Pot paid and received, and the Vault's
    ///         custody moved by exactly the same amounts
    function test_swapInfinityCL_exactIn_zeroForOne() public {
        uint256 amountIn = 1000e18; // 1000 USDT
        deal(USDT, address(pot), amountIn);

        (uint256 amountInUsed, uint256 amountOut) = _swapCL(usdtBeatKey, true, amountIn, 0, address(pot));

        console.log("USDT in:", amountInUsed);
        console.log("Beat out:", amountOut);

        assertEq(amountInUsed, amountIn, "exact input with no limit must spend all of it");
        assertGt(amountOut, 0, "should receive Beat");
        assertEq(IERC20(USDT).balanceOf(address(pot)), 0, "should spend all USDT");
    }

    /// @notice A sqrtPriceLimit inside the requested move caps the fill: the Vault is settled only
    ///         the input consumed up to the limit, and the rest never leaves the Pot
    function test_swapInfinityCL_priceLimit_partialFill() public {
        uint256 amountIn = 100_000e18; // far more than a 0.5% move absorbs on this pool
        deal(USDT, address(pot), amountIn);

        // Limit 0.5% below spot (zeroForOne pushes the price down)
        (uint160 spot,,,) = ICLPoolManager(CL_POOL_MANAGER).getSlot0(USDT_BEAT_CL_ID);
        uint160 limit = uint160(uint256(spot) * 995 / 1000);

        (uint256 amountInUsed, uint256 amountOut) = _swapCL(usdtBeatKey, true, amountIn, limit, address(pot));

        console.log("USDT consumed (of 100k):", amountInUsed);
        console.log("Beat out:", amountOut);

        assertGt(amountInUsed, 0, "should consume some input");
        assertLt(amountInUsed, amountIn, "price limit should cap the fill below the exact input");
        assertGt(amountOut, 0, "should still produce output");
        // The unconsumed input stays with the Pot — nothing is stranded in the Vault
        assertEq(IERC20(USDT).balanceOf(address(pot)), amountIn - amountInUsed, "residual input stays in the Pot");
        (uint160 after_,,,) = ICLPoolManager(CL_POOL_MANAGER).getSlot0(USDT_BEAT_CL_ID);
        assertEq(after_, limit, "pool should stop exactly at the price limit");
    }

    /// @notice Exact-in Beat -> USDT (input acquired via a real swap), proving sequential locks
    ///         work (context cleared + Vault unlocked between swaps)
    function test_swapInfinityCL_exactIn_oneForZero() public {
        address beat = usdtBeatKey.currency1.unwrap();

        // Acquire Beat with a real USDT -> Beat swap (robust against non-standard token storage)
        deal(USDT, address(pot), 1000e18);
        (, uint256 beatIn) = _swapCL(usdtBeatKey, true, 1000e18, 0, address(pot));

        // Swap it back: Beat -> USDT
        (uint256 amountInUsed, uint256 amountOut) = _swapCL(usdtBeatKey, false, beatIn, 0, address(pot));

        console.log("Beat in:", amountInUsed);
        console.log("USDT out:", amountOut);

        assertEq(amountInUsed, beatIn, "exact input with no limit must spend all the Beat");
        assertEq(IERC20(beat).balanceOf(address(pot)), 0, "should spend all Beat");
        assertEq(IERC20(USDT).balanceOf(address(pot)), amountOut, "should hold the USDT output");
        // Round trip through fee 67 x2: strictly less than the original in, but the same order
        assertLt(amountOut, 1000e18, "round trip must pay fees");
        assertGt(amountOut, 990e18, "round trip should lose only fees/impact");
    }

    /// @notice An external recipient receives the output; the Pot pays and keeps none of it
    function test_swapInfinityCL_externalRecipient() public {
        uint256 amountIn = 100e18;
        address recipient = address(0xBEEF);
        address beat = usdtBeatKey.currency1.unwrap();
        deal(USDT, address(pot), amountIn);

        (uint256 amountInUsed, uint256 amountOut) = _swapCL(usdtBeatKey, true, amountIn, 0, recipient);

        assertEq(amountInUsed, amountIn, "exact input with no limit must spend all of it");
        assertEq(IERC20(USDT).balanceOf(address(pot)), 0, "the Pot should be debited");
        assertEq(IERC20(beat).balanceOf(recipient), amountOut, "recipient should receive the output");
        assertEq(IERC20(beat).balanceOf(address(pot)), 0, "the Pot should hold none of the output");
    }

    /// @notice A flash on the real Vault: the callback program runs after the Router has TAKEN the
    ///         output and before it SETTLES the input, and sees both in the Vault's own accounting —
    ///         the Pot owes the full input, and the output it was owed is already out
    /// @dev The same swap as {test_swapInfinityCL_exactIn_zeroForOne}, through `flash`.
    function test_flash_infinityCL_beforeSettle() public {
        uint256 amountIn = 1000e18; // 1000 USDT
        address beat = usdtBeatKey.currency1.unwrap();
        deal(USDT, address(pot), amountIn);
        uint256 vaultUsdtBefore = IERC20(USDT).balanceOf(VAULT);
        uint256 vaultBeatBefore = IERC20(beat).balanceOf(VAULT);

        bytes memory callback = abi.encodeCall(
            InfinityFlashEngine.observeLock, (address(this), VAULT, usdtBeatKey.currency0, usdtBeatKey.currency1)
        );
        bytes memory swap = abi.encodeCall(
            IRouter.swapInfinityCL,
            (VAULT, usdtBeatKey, Currency.unwrap(usdtBeatKey.currency0), true, amountIn, uint160(0), address(pot))
        );
        (uint256 amountInUsed, uint256 amountOut) =
            abi.decode(_cook(abi.encodeCall(InfinityFlashEngine.run, (callback, swap))), (uint256, uint256));

        console.log("USDT in:", amountInUsed);
        console.log("Beat out:", amountOut);

        assertTrue(observed, "the callback program never ran");
        // Inside the lock: the output already in the Pot, the input still there and still owed.
        assertEq(observedOutputHeld, amountOut, "inside the lock the output was already taken to the Pot");
        assertEq(observedInputHeld, amountIn, "inside the lock the input had not yet been settled");
        assertEq(observedInputDelta, -int256(amountIn), "the Vault had the Pot owing the whole input");
        assertEq(observedOutputDelta, 0, "the Vault had nothing more of the output owed to the Pot");
        // After: settled, and the returns are what moved.
        assertEq(amountInUsed, amountIn, "exact input with no limit must spend all of it");
        assertEq(IERC20(USDT).balanceOf(address(pot)), 0, "the Pot paid amountInUsed");
        assertEq(IERC20(beat).balanceOf(address(pot)), amountOut, "the Pot received amountOut");
        assertEq(IERC20(USDT).balanceOf(VAULT) - vaultUsdtBefore, amountInUsed, "the Vault was settled amountInUsed");
        assertEq(vaultBeatBefore - IERC20(beat).balanceOf(VAULT), amountOut, "the Vault released amountOut");
    }

    // =========================================================================
    // CL — native BNB/CAKE (dynamic fee): native settle + native take
    // =========================================================================

    /// @notice Native input: BNB -> CAKE via vault.settle{value} (no sync), out of the Pot's balance
    function test_swapInfinityCL_nativeSettle_bnbToCake() public {
        uint256 amountIn = 1 ether;
        vm.deal(address(pot), amountIn);

        (uint256 amountInUsed, uint256 amountOut) = _swapCL(bnbCakeKey, true, amountIn, 0, address(pot));

        console.log("BNB in:", amountInUsed);
        console.log("CAKE out:", amountOut);

        assertEq(amountInUsed, amountIn, "exact input with no limit must spend all the BNB");
        assertGt(amountOut, 0, "should receive CAKE");
        assertEq(address(pot).balance, 0, "should spend exactly the native input");
        assertEq(IERC20(CAKE).balanceOf(address(pot)), amountOut, "should hold the CAKE output");
    }

    /// @notice Native output: CAKE -> BNB via vault.take(native) into the Pot's receive()
    function test_swapInfinityCL_nativeTake_cakeToBnb() public {
        // Acquire CAKE with a real BNB -> CAKE swap
        vm.deal(address(pot), 1 ether);
        (, uint256 cakeIn) = _swapCL(bnbCakeKey, true, 1e18, 0, address(pot));
        assertEq(address(pot).balance, 0, "all native spent acquiring CAKE");

        (uint256 amountInUsed, uint256 amountOut) = _swapCL(bnbCakeKey, false, cakeIn, 0, address(pot));

        console.log("CAKE in:", amountInUsed);
        console.log("BNB out:", amountOut);

        assertEq(amountInUsed, cakeIn, "exact input with no limit must spend all the CAKE");
        assertGt(amountOut, 0, "should receive BNB");
        assertEq(address(pot).balance, amountOut, "native output should land via receive()");
        assertEq(IERC20(CAKE).balanceOf(address(pot)), 0, "should spend all CAKE");
        // Round trip through the dynamic-fee hook x2 loses only fees/impact
        assertLt(amountOut, 1e18, "round trip must pay fees");
        assertGt(amountOut, 0.98e18, "round trip should lose only fees/impact");
    }

    // =========================================================================
    // Bin — lisUSD/USD1 (binStep 5)
    // =========================================================================

    /// @notice Exact-in both directions on a real Bin pool
    function test_swapInfinityBin_exactIn_bothDirections() public {
        uint256 amountIn = 10e18; // 10 lisUSD
        address lisUsd = lisUsdUsd1Key.currency0.unwrap();
        address usd1 = lisUsdUsd1Key.currency1.unwrap();
        deal(lisUsd, address(pot), amountIn);

        // swapForY: lisUSD (tokenX/currency0) -> USD1 (tokenY/currency1)
        (uint256 amountInUsed, uint256 amountOut) = _swapBin(lisUsdUsd1Key, true, amountIn);

        console.log("lisUSD in:", amountInUsed);
        console.log("USD1 out:", amountOut);

        assertEq(amountInUsed, amountIn, "exact input must spend all the lisUSD");
        assertEq(IERC20(usd1).balanceOf(address(pot)), amountOut, "should hold USD1");
        // Near-peg stable pair: output within 5% of input
        assertGt(amountOut, 9.5e18, "stable pair should be near peg");

        // Reverse: USD1 -> lisUSD with the received amount
        uint256 usd1In = amountOut;
        (uint256 backInUsed, uint256 backOut) = _swapBin(lisUsdUsd1Key, false, usd1In);

        console.log("USD1 in:", backInUsed);
        console.log("lisUSD out:", backOut);

        assertEq(backInUsed, usd1In, "exact input must spend all the USD1");
        assertEq(IERC20(lisUsd).balanceOf(address(pot)), backOut, "should hold lisUSD");
        assertLt(backOut, amountIn, "round trip must pay fees");
    }

    // =========================================================================
    // Callback auth on the fork (real Vault address)
    // =========================================================================

    /// @notice After a completed swap the transient context is cleared — a direct lockAcquired
    ///         from the REAL Vault address must be rejected (single-use context)
    function test_lockAcquired_revert_contextClearedAfterSwap() public {
        deal(USDT, address(pot), 100e18);
        vm.prank(address(pot));
        router.swapInfinityCL(VAULT, usdtBeatKey, Currency.unwrap(usdtBeatKey.currency0), true, 100e18, 0, address(pot));

        // Same tx context (forge test body), context already cleared by the entrypoint
        vm.expectRevert(Router.UnauthorizedCallback.selector);
        vm.prank(VAULT);
        ILockCallback(address(pot)).lockAcquired("");
    }

    /// @notice lockAcquired from a non-Vault sender is rejected even while nothing is in flight
    function test_lockAcquired_revert_wrongSender() public {
        vm.expectRevert(Router.UnauthorizedCallback.selector);
        vm.prank(address(0x1234));
        ILockCallback(address(pot)).lockAcquired("");
    }

    // =========================================================================
    // IInfinityFlashObserver
    // =========================================================================

    function observe(
        uint256 inputHeld,
        uint256 outputHeld,
        int256 inputDelta,
        int256 outputDelta
    ) external {
        assertEq(msg.sender, address(pot), "only the Pot, running the callback, reports");
        observed = true;
        observedInputHeld = inputHeld;
        observedOutputHeld = outputHeld;
        observedInputDelta = inputDelta;
        observedOutputDelta = outputDelta;
    }

    // =========================================================================
    // Helpers
    // =========================================================================

    /// @dev Swap on a CL pool as the Pot, and hold the returns to the balances on BOTH sides:
    ///      `amountInUsed` left the Pot and reached the Vault, `amountOut` left the Vault and reached
    ///      `recipient`. The zero currency is native BNB, read off the account balance.
    function _swapCL(
        InfinityPoolKey memory key,
        bool zeroForOne,
        uint256 amountIn,
        uint160 limit,
        address recipient
    ) internal returns (uint256 amountInUsed, uint256 amountOut) {
        (Currency currencyIn, Currency currencyOut) =
            zeroForOne ? (key.currency0, key.currency1) : (key.currency1, key.currency0);
        Balances memory before = _balances(currencyIn, currencyOut, recipient);

        vm.prank(address(pot));
        (amountInUsed, amountOut) =
            router.swapInfinityCL(VAULT, key, _currencyIn(key, zeroForOne), zeroForOne, amountIn, limit, recipient);

        _assertMoved(before, _balances(currencyIn, currencyOut, recipient), amountInUsed, amountOut);
    }

    /// @dev {_swapCL} for a Bin pool, which takes no price limit; the output always goes to the Pot.
    function _swapBin(
        InfinityPoolKey memory key,
        bool swapForY,
        uint256 amountIn
    ) internal returns (uint256 amountInUsed, uint256 amountOut) {
        (Currency currencyIn, Currency currencyOut) =
            swapForY ? (key.currency0, key.currency1) : (key.currency1, key.currency0);
        Balances memory before = _balances(currencyIn, currencyOut, address(pot));

        vm.prank(address(pot));
        (amountInUsed, amountOut) =
            router.swapInfinityBin(VAULT, key, _currencyIn(key, swapForY), swapForY, amountIn, address(pot));

        _assertMoved(before, _balances(currencyIn, currencyOut, address(pot)), amountInUsed, amountOut);
    }

    struct Balances {
        uint256 potIn;
        uint256 recipientOut;
        uint256 vaultIn;
        uint256 vaultOut;
    }

    function _balances(
        Currency currencyIn,
        Currency currencyOut,
        address recipient
    ) internal view returns (Balances memory b) {
        b.potIn = _balanceOf(currencyIn, address(pot));
        b.recipientOut = _balanceOf(currencyOut, recipient);
        b.vaultIn = _balanceOf(currencyIn, VAULT);
        b.vaultOut = _balanceOf(currencyOut, VAULT);
    }

    function _assertMoved(
        Balances memory before,
        Balances memory after_,
        uint256 amountInUsed,
        uint256 amountOut
    ) internal pure {
        assertEq(before.potIn - after_.potIn, amountInUsed, "amountInUsed left the Pot");
        assertEq(after_.recipientOut - before.recipientOut, amountOut, "amountOut reached the recipient");
        assertEq(after_.vaultIn - before.vaultIn, amountInUsed, "amountInUsed was settled to the Vault");
        assertEq(before.vaultOut - after_.vaultOut, amountOut, "amountOut was taken from the Vault");
    }

    function _balanceOf(
        Currency currency,
        address account
    ) internal view returns (uint256) {
        address token = currency.unwrap();
        return token == address(0) ? account.balance : IERC20(token).balanceOf(account);
    }

    /// @dev Cook `program` on the Pot with {InfinityFlashEngine} as the engine. `cook` returns the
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

    /// @dev The currency a direction sells, which the Router now takes as `tokenIn`.
    function _currencyIn(
        InfinityPoolKey memory key,
        bool zeroForOne
    ) internal pure returns (address) {
        return Currency.unwrap(zeroForOne ? key.currency0 : key.currency1);
    }
}
