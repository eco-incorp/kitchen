// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import { Kitchen } from "../../src/Kitchen.sol";
import { Pot } from "../../src/Pot.sol";
import { IPot } from "../../src/Router.sol";
import { Router } from "../../src/Router.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Program, StubEngine } from "../helpers/StubEngine.sol";
import { MockRefusingRouter } from "../mocks/MockRefusingRouter.sol";
import { MockV3Pool } from "../mocks/MockV3Pool.sol";
import { ERC20Mock } from "@openzeppelin/contracts/mocks/token/ERC20Mock.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "forge-std/Test.sol";

/// @title KitchenSwap
/// @notice End-to-end test of the {Kitchen}/{Pot} bridge: a program cooked through a Pot reaches
///         the generation-4 swap surface (`swapV3`) and the V3 pool callback is serviced.
/// @dev Why this works (the invariants the bridge preserves):
///        - {Pot.cook} delegatecalls the engine with its `program` argument as the ENTIRE calldata
///          (no selector, no ABI wrapper).
///        - The program calls `swapV3(...)` on the Pot it runs as. That re-enters the Pot, misses
///          the `cook` selector, and lands in {Pot.fallback}, which delegatecalls the {Router}. The
///          swap's `onlySelf` guard passes because the self-call's `msg.sender == address(this)`
///          (the Pot).
///        - Every frame is a delegatecall into the Pot, so the Router's transient-storage callback
///          context (the pool in flight) set by the swap is visible to the V3 callback re-entering
///          the Pot.
///
///      The engine here is {StubEngine}: the suite is about the Pot and the Router, and a program
///      is whatever calls its engine makes as the Pot.
///
///      Coverage:
///        - test_cook_v12Program_swapV3            FULL swap-through-cook (priority path).
///        - ..._throughASwitchedRouter             the same after the owner's setRouter.
///        - test_cook_rawBlob_runsThroughRuntime   raw-program delegatecall mechanics (no swap).
///        - test_swapV3_external_revertsOnlySelf   direct external swapV3 reverts (onlySelf).
///        - test_cook_generation3ShapedSwap_*      a generation-3 program fails loudly on generation 4.
///        - test_*Callback_forgedPool_reverts      forged callback under each of the six V3-family
///                                                 names reverts UnauthorizedCallback (transient guard).
///        - test_cook_notOwner_reverts             cook auth.
///        - test_cook_emptyProgram_reverts         empty-program guard.
///        - test_predictPot_matchesDeploy          CREATE2 determinism.
contract KitchenSwapTest is Test {
    address public engine;
    Router public routerImpl; // DEX swap surface (delegatecall target of the Pot fallback)
    MockV3Pool public pool;

    Kitchen public kitchen;
    Pot public pot;

    address public tokenA; // token0 — lower address ("WETH")
    address public tokenB; // token1 — higher address ("USDC")

    address public ownerEOA = address(0xA11CE);

    // 1 tokenA = 3000 tokenB
    uint256 constant EXCHANGE_RATE = 3000e18;

    function setUp() public {
        // ---- ERC20s (token0 < token1 required by V3) ----
        ERC20Mock mockA = new ERC20Mock();
        ERC20Mock mockB = new ERC20Mock();
        if (address(mockA) < address(mockB)) {
            tokenA = address(mockA);
            tokenB = address(mockB);
        } else {
            tokenA = address(mockB);
            tokenB = address(mockA);
        }

        // ---- mock V3 pool, funded with output liquidity ----
        pool = new MockV3Pool(tokenA, tokenB, 500, EXCHANGE_RATE);
        ERC20Mock(tokenA).mint(address(pool), 1_000_000e18);
        ERC20Mock(tokenB).mint(address(pool), 1_000_000e18);

        // ---- swap surface: the bare Router, which the Pot fallback delegatecalls ----
        routerImpl = new Router();

        // ---- kitchen + engine + pot ----
        kitchen = KitchenFixture.deploy(address(routerImpl));
        engine = address(new StubEngine());
        pot = Pot(payable(kitchen.deployPot(ownerEOA, bytes32(0))));
    }

    // =========================================================================
    //  Build a program that swaps tokenA -> tokenB via the Pot's own swapV3.
    // =========================================================================

    /// @dev Encodes `swapV3(pool, tokenIn, zeroForOne, amountIn, 0, recipient=self)` and wraps it in a
    ///      program that calls the Pot with it. The engine is delegatecalled into the Pot's
    ///      context, so the swap is a self-call and satisfies the Router's `onlySelf` guard. The
    ///      Pot pays: there is no payer.
    function _buildSwapProgram(
        uint256 amountIn
    ) internal view returns (bytes memory) {
        bytes memory swapCalldata = abi.encodeCall(
            IRouter.swapV3,
            (
                address(pool),
                tokenA, // tokenIn: token0
                true, // zeroForOne
                amountIn, // always the exact input
                uint160(0), // 0 = no price limit
                address(pot) // recipient = the Pot
            )
        );

        return Program.build(Program.call(address(pot), swapCalldata));
    }

    /// @dev Cook a program via a low-level call (not the typed `cook(...)` ABI), so the test does not
    ///      try to ABI-decode the Pot's RAW bubbled return data as `bytes memory`. The Pot returns the
    ///      engine/router output verbatim (here: the swap's two uint256 amounts), which is not an
    ///      abi-encoded `bytes`. Tests that need the decoded result call cook() typed.
    function _cook(
        bytes memory program
    ) internal returns (bool ok, bytes memory ret) {
        vm.prank(ownerEOA);
        (ok, ret) = address(pot).call(abi.encodeWithSelector(Pot.cook.selector, engine, program));
    }

    // =========================================================================
    //  PRIORITY: full swap-through-cook
    // =========================================================================

    /// @notice A program cooked through the Pot performs a real V3 swap: balances move and the
    ///         V3 callback is serviced. This is the core proof that the bridge wires the engine
    ///         (cook) to the swap surface (fallback) in one shared context.
    function test_cook_v12Program_swapV3() public {
        uint256 amountIn = 1e18;
        // Fund the Pot with tokenIn (self-pay path: the V3 callback transfers from the Pot).
        ERC20Mock(tokenA).mint(address(pot), amountIn);

        uint256 potOutBefore = IERC20(tokenB).balanceOf(address(pot));
        assertEq(IERC20(tokenA).balanceOf(address(pot)), amountIn, "pot funded with tokenIn");

        bytes memory program = _buildSwapProgram(amountIn);
        (bool ok, bytes memory ret) = _cook(program);
        assertTrue(ok, "cook(swap program) succeeded");
        // The Pot bubbles the engine's raw output; the program's call returned the swap's two
        // amounts (amountInUsed, amountOut). Decode them directly (not as abi `bytes`).
        (uint256 amountInUsed, uint256 amountOut) = abi.decode(ret, (uint256, uint256));
        assertEq(amountInUsed, amountIn, "amountInUsed = exact input");
        assertEq(amountOut, (amountIn * EXCHANGE_RATE) / 1e18, "amountOut = output received");

        uint256 expectedOut = (amountIn * EXCHANGE_RATE) / 1e18;
        assertEq(IERC20(tokenA).balanceOf(address(pot)), 0, "Pot spent all tokenIn");
        assertEq(IERC20(tokenB).balanceOf(address(pot)) - potOutBefore, expectedOut, "Pot received expected output");
        // The pool received the input (proves the callback ran and paid the pool).
        assertEq(IERC20(tokenA).balanceOf(address(pool)), 1_000_000e18 + amountIn, "pool received tokenIn via callback");
    }

    /// @notice The same swap-through-cook after the owner moves the Pot's venue off the Router it was
    ///         minted with, to each Router the Kitchen publishes in turn. Both legs that reach
    ///         {Pot.fallback} — the program's `swapV3` self-call and the pool's
    ///         `uniswapV3SwapCallback` — go to the venue the owner adopted, and the upgrade moves
    ///         nothing that identifies the Pot: same address.
    function test_cook_v12Program_swapV3_throughAnUpgradedRouter() public {
        uint256 amountIn = 1e18;
        ERC20Mock(tokenA).mint(address(pot), amountIn);
        bytes memory program = _buildSwapProgram(amountIn);

        // First onto a Router that refuses everything: the swap must fail there, which is
        // what shows the fallback follows the venue rather than the Router it was minted with.
        MockRefusingRouter refusing = new MockRefusingRouter();
        _adopt(address(refusing));
        (bool refused, bytes memory reason) = _cook(program);
        assertFalse(refused, "the swap reached the Router the owner adopted");
        assertEq(
            reason,
            abi.encodeWithSelector(MockRefusingRouter.RouterReached.selector),
            "refused by that Router, not by anything else"
        );
        assertEq(IERC20(tokenA).balanceOf(address(pot)), amountIn, "the refused swap moved nothing");

        // Then onto the next Router the Kitchen publishes.
        Router next = new Router();
        _adopt(address(next));
        assertEq(pot.router(), address(next), "the Pot runs the Router its owner adopted");

        uint256 potOutBefore = IERC20(tokenB).balanceOf(address(pot));
        (bool ok, bytes memory ret) = _cook(program);
        assertTrue(ok, "cook(swap program) succeeded through the switched Router");
        uint256 expectedOut = (amountIn * EXCHANGE_RATE) / 1e18;
        (uint256 amountInUsed, uint256 amountOut) = abi.decode(ret, (uint256, uint256));
        assertEq(amountInUsed, amountIn, "amountInUsed = exact input");
        assertEq(amountOut, expectedOut, "amountOut = output received");
        assertEq(IERC20(tokenA).balanceOf(address(pot)), 0, "Pot spent all tokenIn");
        assertEq(IERC20(tokenB).balanceOf(address(pot)) - potOutBefore, expectedOut, "Pot received expected output");
        assertEq(IERC20(tokenA).balanceOf(address(pool)), 1_000_000e18 + amountIn, "the callback paid the pool");

        assertEq(address(pot), kitchen.predictPot(ownerEOA, bytes32(0)), "upgrading must not move the Pot");
    }

    /// @dev The Kitchen publishes `newRouter`; the Pot's owner moves to it.
    function _adopt(
        address newRouter
    ) private {
        kitchen.setRouter(newRouter);
        vm.prank(ownerEOA);
        pot.setRouter(newRouter);
    }

    // =========================================================================
    //  Bridge mechanics: raw-program delegatecall through the engine
    // =========================================================================

    /// @notice Proves {Pot.cook} delegatecalls the engine with `program` as the raw program (no
    ///         selector / ABI wrapper): a trivial program that performs an SSTORE side effect runs,
    ///         and the storage write lands in the POT's storage (delegatecall context).
    function test_cook_rawBlob_runsThroughRuntime() public {
        // SSTORE(slot, value), then SLOAD it back and return it.
        bytes32 slot = bytes32(uint256(7));
        uint256 val = 0xC0FFEE;
        bytes memory blob = Program.build(Program.sstore(slot, val), Program.sload(slot));

        (bool ok, bytes memory result) = _cook(blob);
        assertTrue(ok, "cook(raw blob) succeeded");

        // The engine ran the raw program (no selector / ABI wrapper) and returned the SLOAD-ed value
        // as a single 32-byte word.
        assertEq(abi.decode(result, (uint256)), val, "cook returned SLOAD result from the raw program");
        // The SSTORE executed in the Pot's context (delegatecall), so the value is in the Pot's slot.
        assertEq(uint256(vm.load(address(pot), slot)), val, "SSTORE landed in Pot storage via cook delegatecall");
    }

    // =========================================================================
    //  Negative: swap entrypoints / callback guards through the Pot fallback
    // =========================================================================

    /// @notice A direct EXTERNAL swapV3 on the Pot (not a cook self-call) reverts: the Router's
    ///         `onlySelf` guard requires msg.sender == address(this).
    function test_swapV3_external_revertsOnlySelf() public {
        ERC20Mock(tokenA).mint(address(pot), 1e18);
        vm.expectRevert(abi.encodeWithSignature("UnauthorizedCaller()"));
        // Caller is the test contract, not the Pot — lands in fallback -> Router.swapV3 (onlySelf).
        IRouter(address(pot)).swapV3(address(pool), tokenA, true, 1e18, 0, address(pot));
    }

    /// @notice A forged V3 callback (no in-flight swap, so no pool is expected) reverts via the
    ///         Router's transient-storage guard — by that guard, not by a failed dispatch.
    function test_v3Callback_forgedPool_reverts() public {
        _assertForgedCallbackReverts(IRouter(address(pot)).uniswapV3SwapCallback.selector);
    }

    // =========================================================================
    //  V3 forks that re-enter under their own callback name
    // =========================================================================

    /// @dev Synthra V3 and UnitFlow V3 (both on Arc) are Uniswap V3 forks. `swap`, `slot0`, `fee`
    ///      and `tickSpacing` keep Uniswap's selectors, so `swapV3` drives them unchanged. Only the
    ///      mid-swap re-entry is renamed. These are the selectors the deployed pools call, read from
    ///      their bytecode: Synthra USDC/EURC 0x7Eb79EdB12953Eda674D0B66Ecd97CC1a4036B6C and UnitFlow
    ///      USDC/cirBTC 0x6F528C98A1170c972681BFE09d29AcE09FB1f9D2.
    bytes4 constant SYNTHRA_CALLBACK = 0x13abb0ca;
    bytes4 constant UNITFLOW_CALLBACK = 0x82800e84;
    /// @dev HyperSwap V3 (HyperEVM) is a Uniswap V3 fork the same way, read from the bytecode of its
    ///      USDT0/USDe 0.01% pool 0xb0588a09096f1029b25d14f788a480044d8c546b and WHYPE/USDT0 0.05% pool
    ///      0x337b56d87a6185cd46af3ac2cdf03cbc37070c30: each pushes this selector at both of its swap
    ///      call sites and never pushes Uniswap's (`test/router/RouterHyperswapFork.t.sol`).
    bytes4 constant HYPERSWAP_CALLBACK = 0xfa85398b;

    function test_forkCallbackSelectors_matchTheirSignatures() public pure {
        assertEq(SYNTHRA_CALLBACK, bytes4(keccak256("synthraV3SwapCallback(int256,int256,bytes)")));
        assertEq(UNITFLOW_CALLBACK, bytes4(keccak256("unitFlowV3SwapCallback(int256,int256,bytes)")));
        assertEq(HYPERSWAP_CALLBACK, bytes4(keccak256("hyperswapV3SwapCallback(int256,int256,bytes)")));
        // Declared on IRouter, so an integrator can reach them the way this suite reaches Uniswap's.
        assertEq(IRouter(address(0)).synthraV3SwapCallback.selector, SYNTHRA_CALLBACK);
        assertEq(IRouter(address(0)).unitFlowV3SwapCallback.selector, UNITFLOW_CALLBACK);
        assertEq(IRouter(address(0)).hyperswapV3SwapCallback.selector, HYPERSWAP_CALLBACK);
    }

    /// @dev The same full swap-through-cook as {test_cook_v12Program_swapV3}, with the pool
    ///      re-entering under `selector`. Without a Router handler for it the re-entry falls through
    ///      the Pot's fallback to a Router with no matching function, and the whole cook reverts.
    function _assertSwapThroughCookVia(
        bytes4 selector
    ) internal {
        pool.setCallbackSelector(selector);
        uint256 amountIn = 1e18;
        ERC20Mock(tokenA).mint(address(pot), amountIn);
        uint256 potOutBefore = IERC20(tokenB).balanceOf(address(pot));

        (bool ok, bytes memory ret) = _cook(_buildSwapProgram(amountIn));
        assertTrue(ok, "cook(swap program) succeeded through the renamed callback");
        (uint256 amountInUsed, uint256 amountOut) = abi.decode(ret, (uint256, uint256));
        uint256 expectedOut = (amountIn * EXCHANGE_RATE) / 1e18;
        assertEq(amountInUsed, amountIn, "amountInUsed = exact input");
        assertEq(amountOut, expectedOut, "amountOut = output received");

        assertEq(IERC20(tokenA).balanceOf(address(pot)), 0, "Pot spent all tokenIn");
        assertEq(IERC20(tokenB).balanceOf(address(pot)) - potOutBefore, expectedOut, "Pot received expected output");
        assertEq(IERC20(tokenA).balanceOf(address(pool)), 1_000_000e18 + amountIn, "pool paid via the renamed callback");
    }

    function test_cook_v12Program_swapV3_synthraCallback() public {
        _assertSwapThroughCookVia(SYNTHRA_CALLBACK);
    }

    function test_cook_v12Program_swapV3_unitFlowCallback() public {
        _assertSwapThroughCookVia(UNITFLOW_CALLBACK);
    }

    function test_cook_v12Program_swapV3_hyperswapCallback() public {
        _assertSwapThroughCookVia(HYPERSWAP_CALLBACK);
    }

    /// @dev Outside an in-flight swap, a renamed callback is refused exactly like the Uniswap one:
    ///      the handler authenticates the caller against the transient expected pool.
    function _assertForgedCallbackReverts(
        bytes4 selector
    ) internal {
        vm.prank(address(0xBAD));
        (bool ok, bytes memory ret) =
            address(pot).call(abi.encodeWithSelector(selector, int256(1e18), int256(-3000e18), bytes("")));
        assertFalse(ok, "forged callback reverts");
        assertEq(ret, abi.encodeWithSignature("UnauthorizedCallback()"), "refused by the pool check, not by dispatch");
    }

    function test_pancakeCallback_forgedPool_reverts() public {
        _assertForgedCallbackReverts(IRouter(address(pot)).pancakeV3SwapCallback.selector);
    }

    function test_algebraCallback_forgedPool_reverts() public {
        _assertForgedCallbackReverts(IRouter(address(pot)).algebraSwapCallback.selector);
    }

    function test_synthraCallback_forgedPool_reverts() public {
        _assertForgedCallbackReverts(SYNTHRA_CALLBACK);
    }

    function test_unitFlowCallback_forgedPool_reverts() public {
        _assertForgedCallbackReverts(UNITFLOW_CALLBACK);
    }

    function test_hyperswapCallback_forgedPool_reverts() public {
        _assertForgedCallbackReverts(HYPERSWAP_CALLBACK);
    }

    /// @notice A program written for generation 3 fails loudly on generation 4: its seven-argument
    ///         `swapV3` self-call reaches a Router with no such selector, whose fallback reverts
    ///         {Router.UnknownSelector}, and the cook fails with it — nothing moved
    ///         and nothing misread by an entrypoint that happened to share a selector.
    function test_cook_generation3ShapedSwap_failsLoudly() public {
        ERC20Mock(tokenA).mint(address(pot), 1e18);
        bytes memory gen3Swap = abi.encodeWithSignature(
            "swapV3(address,address,address,int256,uint160,address,address)",
            address(pool),
            tokenA,
            tokenB,
            int256(1e18),
            uint160(0),
            address(pot),
            address(pot)
        );
        (bool ok, bytes memory ret) = _cook(Program.build(Program.call(address(pot), gen3Swap)));
        assertFalse(ok, "a generation-3 swap must not run on generation 4");
        assertEq(
            ret,
            abi.encodeWithSelector(Router.UnknownSelector.selector, bytes4(gen3Swap)),
            "refused as an unknown selector: no such entrypoint"
        );
        assertEq(IERC20(tokenA).balanceOf(address(pot)), 1e18, "nothing moved");
    }

    /// @notice cook is owner-or-self only.
    function test_cook_notOwner_reverts() public {
        vm.expectRevert(Pot.NotOwner.selector);
        vm.prank(address(0xBEEF));
        pot.cook(engine, Program.none());
    }

    /// @notice cook rejects an empty program (no program blob to run).
    function test_cook_emptyProgram_reverts() public {
        vm.expectRevert(Pot.EmptyProgram.selector);
        vm.prank(ownerEOA);
        pot.cook(engine, "");
    }

    // =========================================================================
    //  CREATE2 determinism
    // =========================================================================

    function test_predictPot_matchesDeploy() public {
        bytes32 salt = bytes32(uint256(42));
        address predicted = kitchen.predictPot(ownerEOA, salt);
        address deployed = kitchen.deployPot(ownerEOA, salt);
        assertEq(deployed, predicted, "predicted == deployed");

        Pot p = Pot(payable(deployed));
        assertEq(p.owner(), ownerEOA, "owner baked in");
        assertEq(p.router(), address(routerImpl), "defaults to the Kitchen's Router");
        // The engine is NOT baked in — it arrives per `cook`, which is what keeps a Pot's address
        // independent of it. Outside a cook there is nothing armed.
        assertEq(p.inFlightEngine(), address(0), "no engine held outside a cook");
    }

    /// @notice The engine is whatever the caller names, per call — the property that replaced an
    ///         upgradeable Kitchen. Proven by cooking the SAME program through two different
    ///         engines from the SAME Pot and getting each engine's own answer.
    function test_cook_runsTheEngineTheCallerNames() public {
        MarkerEngine marker = new MarkerEngine();
        bytes memory program = Program.none(); // the stub engine answers nothing for this

        vm.prank(ownerEOA);
        (bool okStub, bytes memory fromStub) =
            address(pot).call(abi.encodeWithSelector(Pot.cook.selector, engine, program));
        assertTrue(okStub, "cook against the stub engine");

        vm.prank(ownerEOA);
        (bool okMarker, bytes memory fromMarker) =
            address(pot).call(abi.encodeWithSelector(Pot.cook.selector, address(marker), program));
        assertTrue(okMarker, "cook against the marker engine");

        assertEq(fromMarker, abi.encodePacked(marker.MARKER()), "the marker engine ran");
        assertTrue(
            keccak256(fromStub) != keccak256(fromMarker), "both engines returned the same bytes, so this proves nothing"
        );
    }

    /// @notice A Pot serves any engine without its address moving. The address depends on
    ///         (owner, salt, kitchen, Pot creation code) and on no engine or Router at all, which is
    ///         what makes an engine release unable to relocate a user's Pot.
    function test_cook_potAddressIsIndependentOfTheEngine() public {
        bytes32 salt = bytes32(uint256(7));
        address predicted = kitchen.predictPot(ownerEOA, salt);
        Pot p = Pot(payable(kitchen.deployPot(ownerEOA, salt)));

        MarkerEngine marker = new MarkerEngine();
        vm.prank(ownerEOA);
        (bool ok,) = address(p).call(abi.encodeWithSelector(Pot.cook.selector, engine, Program.none()));
        assertTrue(ok, "cook via the stub engine");
        vm.prank(ownerEOA);
        (ok,) = address(p).call(abi.encodeWithSelector(Pot.cook.selector, address(marker), hex"00"));
        assertTrue(ok, "cook via the marker engine");

        assertEq(address(p), predicted, "the Pot moved");
        assertEq(kitchen.predictPot(ownerEOA, salt), predicted, "prediction moved");
    }

    /// @notice A codeless address is a valid delegatecall target: it SUCCEEDS and returns nothing,
    ///         so without the guard a mistyped engine looks like a program that ran and produced no
    ///         output. Both cases are asserted, because `address(0)` is only the famous one — every
    ///         codeless address behaves identically, and the engine is a per-call argument now.
    function test_cook_engineWithNoCode_reverts() public {
        vm.expectRevert(Pot.EngineHasNoCode.selector);
        vm.prank(ownerEOA);
        pot.cook(address(0), hex"00");

        address codeless = address(0xDeaDBeef);
        assertEq(codeless.code.length, 0, "precondition: the probe address has no code");
        vm.expectRevert(Pot.EngineHasNoCode.selector);
        vm.prank(ownerEOA);
        pot.cook(codeless, hex"00");
    }

    /// @notice A nested cook restores the outer cook's engine on the way out. The Router reads the
    ///         armed engine to delegatecall a flash continuation, so an inner cook leaking its own
    ///         engine would send the OUTER program's continuation to the wrong engine.
    function test_cook_nestedCookRestoresTheOuterEngine() public {
        NestingEngine outer = new NestingEngine();
        MarkerEngine inner = new MarkerEngine();

        vm.prank(ownerEOA);
        (bool ok, bytes memory armedAfter) =
            address(pot).call(abi.encodeWithSelector(Pot.cook.selector, address(outer), abi.encode(address(inner))));
        assertTrue(ok, "nested cook");

        assertEq(
            abi.decode(armedAfter, (address)),
            address(outer),
            "the inner cook left its own engine armed for the outer one"
        );
    }

    /// @notice The Router reads the armed engine through its own locally-declared `IPot`, resolved
    ///         by NAME — so a rename of the Pot's getter still compiles and still passes every
    ///         Router suite, because those drive a mock host with a plain storage field. That read is
    ///         also what refuses a flash program outside a cook (no engine, `CallbackNotRun`). This
    ///         asserts the real binding on a real Pot, mid-cook, which is the pair of facts the
    ///         mock cannot cover.
    function test_inFlightEngine_isReadableThroughTheRoutersInterface() public {
        SelfReportingEngine reporting = new SelfReportingEngine();

        vm.prank(ownerEOA);
        (bool ok, bytes memory reported) =
            address(pot).call(abi.encodeWithSelector(Pot.cook.selector, address(reporting), hex"00"));
        assertTrue(ok, "cook");

        assertEq(
            abi.decode(reported, (address)),
            address(reporting),
            "IPot(pot).inFlightEngine() did not report the running engine"
        );
    }

    /// @notice Nothing is armed outside a cook, so a Router entered without one finds no engine —
    ///         the transient value is a property of a call in progress, not of the Pot.
    function test_inFlightEngine_isZeroOutsideACook() public view {
        assertEq(pot.inFlightEngine(), address(0));
    }

    function test_deployPot_revertsOnZeroOwner() public {
        // A Pot owned by address(0) could never cook(), so deploying one would lock any funds
        // sent to its predicted address.
        vm.expectRevert(Kitchen.ZeroOwner.selector);
        kitchen.deployPot(address(0), bytes32(0));
    }
}

/// @dev A stand-in engine: returns a fixed marker for any program, so a cook routed through it is
///      distinguishable from one routed through {StubEngine}.
contract MarkerEngine {
    bytes32 public constant MARKER = keccak256("MarkerEngine.ran");

    fallback() external payable {
        bytes32 marker = MARKER;
        assembly {
            mstore(0, marker)
            return(0, 32)
        }
    }
}

/// @dev Runs a nested cook against the engine named in its program, then reports which engine is
///      armed once that inner cook has returned. Used to prove the outer engine is restored.
contract NestingEngine {
    fallback() external payable {
        address inner = abi.decode(msg.data, (address));

        // A raw call, not a typed one: `cook` bubbles the engine's output with an assembly
        // `return`, so there is no ABI header for a typed call to decode.
        (bool ok,) = address(this).call(abi.encodeWithSelector(Pot.cook.selector, inner, hex"00"));
        require(ok, "inner cook failed");

        address armed = Pot(payable(address(this))).inFlightEngine();
        assembly {
            mstore(0, armed)
            return(0, 32)
        }
    }
}

/// @dev Reads back the armed engine through the ROUTER's own `IPot` interface — the same call the
///      Router makes when arming a flash continuation — and returns it. Under `delegatecall`
///      `address(this)` is the Pot, so this is the real binding rather than a mock's.
contract SelfReportingEngine {
    fallback() external payable {
        address armed = IPot(address(this)).inFlightEngine();
        assembly {
            mstore(0, armed)
            return(0, 32)
        }
    }
}
