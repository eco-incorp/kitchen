// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Kitchen } from "../../src/Kitchen.sol";
import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { IHandlers } from "../../src/interfaces/IHandlers.sol";
import { InfinityPoolKey } from "../../src/interfaces/IPancakeInfinity.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { Currency, PoolKey } from "../../src/interfaces/IUniswapV4.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Program, StubEngine } from "../helpers/StubEngine.sol";
import { MockInfinityVault, MockV4PoolManager } from "../mocks/MockFlashAccounting.sol";
import { MockMaverickV2Pool } from "../mocks/MockMaverickV2Pool.sol";
import { MockV3Pool } from "../mocks/MockV3Pool.sol";
import { HandlerProbe } from "./PotHandlers.t.sol";
import { ERC20Mock } from "@openzeppelin/contracts/mocks/token/ERC20Mock.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "forge-std/Test.sol";

/// @title PotHandlersInFlight
/// @notice The swap-leg mark on every venue family: while a Maverick V2, Uniswap V4 or PancakeSwap
///         Infinity (CL or Bin) leg's venue is still to call back, a cook-mode handler reached from
///         the venue is refused `SwapInFlight` and a view handler is answered; the leg still
///         completes, and leaves no mark. A leg nested inside a flash program puts back the outer
///         leg's mark, so the outer leg stays refused until its own venue returns.
/// @dev Through a real {Kitchen}, {Pot} and {Router}, with {StubEngine} and the existing venue mocks.
///      Each mock calls a {HandlerProbe} once, before it calls back, the way a hook or a venue acting
///      first would.
contract PotHandlersInFlightTest is Test {
    uint256 internal constant AMOUNT = 1e18;
    uint256 internal constant SEED = 1_000_000e18;
    bytes4 internal constant HANDLE = bytes4(keccak256("handle(uint32,bytes32,bytes)"));
    bytes4 internal constant ALLOW = bytes4(keccak256("allowInitializePath((uint32,bytes32,uint64))"));
    bytes32 internal constant MARK = keccak256("PotHandlersInFlightTest.mark");

    Kitchen internal kitchen;
    Pot internal pot;
    address internal engine;
    address internal tokenA; // the lower address: currency0, tokenA
    address internal tokenB;
    HandlerProbe internal probe;

    function setUp() public {
        ERC20Mock first = new ERC20Mock();
        ERC20Mock second = new ERC20Mock();
        (tokenA, tokenB) =
            address(first) < address(second) ? (address(first), address(second)) : (address(second), address(first));

        kitchen = KitchenFixture.deploy(address(new Router()));
        pot = Pot(payable(kitchen.deployPot(address(this), bytes32(0))));
        engine = address(new StubEngine());
        ERC20Mock(tokenA).mint(address(pot), 100 * AMOUNT);

        IHandlers(address(pot)).setHandler(HANDLE, engine, Program.build(Program.sstore(MARK, 7)), false);
        IHandlers(address(pot)).setHandler(ALLOW, engine, Program.build(Program.word(11)), true);
        probe = new HandlerProbe();
    }

    // =========================================================================================
    // Each family refuses a cook-mode handler while its venue is to call back
    // =========================================================================================

    function test_aMaverickLegRefusesACookHandler() public {
        MockMaverickV2Pool pool = new MockMaverickV2Pool(tokenA, tokenB, 1e18);
        _fund(address(pool));
        pool.setBeforeCallback(address(probe), _poke());

        vm.prank(address(pot));
        (uint256 amountInUsed, uint256 amountOut) =
            IRouter(address(pot)).swapMaverickV2(address(pool), tokenA, true, AMOUNT, type(int32).max, address(pot));

        _assertRefusedInTheLeg(amountInUsed, amountOut);
    }

    function test_aV4LegRefusesACookHandler() public {
        MockV4PoolManager manager = new MockV4PoolManager(1e18);
        _fund(address(manager));
        manager.setBeforeCallback(address(probe), _poke());
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(tokenA),
            currency1: Currency.wrap(tokenB),
            fee: 500,
            tickSpacing: 10,
            hooks: address(0)
        });

        vm.prank(address(pot));
        (uint256 amountInUsed, uint256 amountOut) =
            IRouter(address(pot)).swapV4(address(manager), key, tokenA, true, AMOUNT, 0, address(pot));

        _assertRefusedInTheLeg(amountInUsed, amountOut);
    }

    function test_anInfinityCLLegRefusesACookHandler() public {
        MockInfinityVault vault = new MockInfinityVault(1e18);
        _fund(address(vault));
        vault.setBeforeCallback(address(probe), _poke());

        vm.prank(address(pot));
        (uint256 amountInUsed, uint256 amountOut) = IRouter(address(pot))
            .swapInfinityCL(address(vault), _infinityKey(address(vault)), tokenA, true, AMOUNT, 0, address(pot));

        _assertRefusedInTheLeg(amountInUsed, amountOut);
    }

    function test_anInfinityBinLegRefusesACookHandler() public {
        MockInfinityVault vault = new MockInfinityVault(1e18);
        _fund(address(vault));
        vault.setBeforeCallback(address(probe), _poke());

        vm.prank(address(pot));
        (uint256 amountInUsed, uint256 amountOut) = IRouter(address(pot))
            .swapInfinityBin(address(vault), _infinityKey(address(vault)), tokenA, true, AMOUNT, address(pot));

        _assertRefusedInTheLeg(amountInUsed, amountOut);
    }

    // =========================================================================================
    // A nested leg puts back the outer leg's mark
    // =========================================================================================

    /// @notice A flash program runs its own V3 leg inside the outer leg's callback. When that nested
    ///         leg returns, the outer leg is still marked: a cook-mode handler the program then reaches
    ///         is refused, a view is answered. Once the outer leg returns, the same cook runs a
    ///         cook-mode handler.
    function test_aNestedLegPutsBackTheOuterMark() public {
        MockV3Pool outer = _v3Pool();
        MockV3Pool nested = _v3Pool();

        bytes memory nestedSwap =
            abi.encodeCall(IRouter.swapV3, (address(nested), tokenA, true, AMOUNT, uint160(0), address(pot)));
        bytes memory afterNestedLeg = Program.build(
            Program.call(address(pot), nestedSwap),
            Program.call(address(probe), abi.encodeCall(HandlerProbe.poke, (address(pot), _cookCall(), _viewCall())))
        );
        bytes memory outerFlash = abi.encodeCall(
            IRouter.flash,
            (
                afterNestedLeg,
                abi.encodeCall(IRouter.swapV3, (address(outer), tokenA, true, AMOUNT, uint160(0), address(pot)))
            )
        );
        bytes memory program =
            Program.build(Program.call(address(pot), outerFlash), Program.call(address(pot), _cookCall()));

        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (engine, program)));

        assertTrue(ok, "both legs and the handler after them ran");
        assertFalse(probe.cookOk(), "refused inside the outer leg after the nested leg returned");
        assertEq(probe.cookAnswer(), abi.encodeWithSelector(Router.SwapInFlight.selector));
        assertTrue(probe.viewOk());
        assertEq(probe.viewAnswer(), abi.encode(uint256(11)));
        assertEq(uint256(vm.load(address(pot), MARK)), 7, "answered once the outer leg returned");
        assertEq(IERC20(tokenB).balanceOf(address(pot)), 2 * AMOUNT, "both legs paid out");
    }

    // =========================================================================================
    // Helpers
    // =========================================================================================

    function _cookCall() internal pure returns (bytes memory) {
        return abi.encodePacked(HANDLE);
    }

    function _viewCall() internal pure returns (bytes memory) {
        return abi.encodePacked(ALLOW);
    }

    function _poke() internal view returns (bytes memory) {
        return abi.encodeCall(HandlerProbe.poke, (address(pot), _cookCall(), _viewCall()));
    }

    function _fund(
        address venue
    ) internal {
        ERC20Mock(tokenA).mint(venue, SEED);
        ERC20Mock(tokenB).mint(venue, SEED);
    }

    function _v3Pool() internal returns (MockV3Pool pool) {
        pool = new MockV3Pool(tokenA, tokenB, 500, 1e18);
        _fund(address(pool));
    }

    function _infinityKey(
        address vault
    ) internal view returns (InfinityPoolKey memory) {
        return InfinityPoolKey({
            currency0: Currency.wrap(tokenA),
            currency1: Currency.wrap(tokenB),
            hooks: address(0),
            poolManager: vault,
            fee: 500,
            parameters: bytes32(uint256(10) << 16)
        });
    }

    /// @dev The probe saw the leg's mark, the leg paid and was paid, and no mark is left behind.
    function _assertRefusedInTheLeg(
        uint256 amountInUsed,
        uint256 amountOut
    ) internal {
        assertFalse(probe.cookOk(), "a cook-mode handler is refused while the venue is to call back");
        assertEq(probe.cookAnswer(), abi.encodeWithSelector(Router.SwapInFlight.selector));
        assertTrue(probe.viewOk(), "a view handler is answered");
        assertEq(probe.viewAnswer(), abi.encode(uint256(11)));
        assertEq(amountInUsed, AMOUNT);
        assertEq(amountOut, AMOUNT);
        assertEq(uint256(vm.load(address(pot), MARK)), 0, "the refused handler wrote nothing");

        (bool ok,) = address(pot).call(_cookCall());
        assertTrue(ok, "the leg left no mark");
        assertEq(uint256(vm.load(address(pot), MARK)), 7);
    }
}
