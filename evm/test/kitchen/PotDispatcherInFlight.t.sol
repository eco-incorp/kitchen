// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Dispatcher } from "../../src/Dispatcher.sol";
import { Kitchen } from "../../src/Kitchen.sol";
import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { InfinityPoolKey } from "../../src/interfaces/IPancakeInfinity.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { Currency, PoolKey } from "../../src/interfaces/IUniswapV4.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Program, StubEngine } from "../helpers/StubEngine.sol";
import { MockInfinityVault, MockV4PoolManager } from "../mocks/MockFlashAccounting.sol";
import { MockMaverickV2Pool } from "../mocks/MockMaverickV2Pool.sol";
import { MockRevertingTarget } from "../mocks/MockRevertingTarget.sol";
import { MockV3Pool } from "../mocks/MockV3Pool.sol";
import { ERC20Mock } from "@openzeppelin/contracts/mocks/token/ERC20Mock.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "forge-std/Test.sol";

/// @dev Calls the Pot once, as a hook or a venue acting mid-swap would, and keeps the answer.
contract HandlerProbe {
    bool public ok;
    bytes public answer;

    function poke(
        address pot,
        bytes calldata data
    ) external {
        (ok, answer) = pot.call(data);
    }
}

/// @title PotDispatcherInFlight
/// @notice The swap mark on every venue family: while a leg's venue is still to return, a handler
///         reached from it is refused `SwapInFlight`; the leg still completes and leaves no mark.
///         The refusal lasts until the venue returns, after its callback has paid. A nested leg puts
///         back the outer mark, and a leg that reverts inside a `try` takes its mark with it.
/// @dev Through a real {Kitchen}, {Pot}, {Router} and {Dispatcher}, with {StubEngine} and the
///      existing venue mocks, which call a {HandlerProbe} once mid-swap.
contract PotDispatcherInFlightTest is Test {
    uint256 internal constant AMOUNT = 1e18;
    uint256 internal constant SEED = 1_000_000e18;
    bytes4 internal constant HANDLE = bytes4(keccak256("handle(uint32,bytes32,bytes)"));
    bytes32 internal constant MARK = keccak256("PotDispatcherInFlightTest.mark");

    Kitchen internal kitchen;
    Pot internal pot;
    address internal engine;
    address internal tokenA;
    address internal tokenB;
    HandlerProbe internal probe;

    function setUp() public {
        ERC20Mock first = new ERC20Mock();
        ERC20Mock second = new ERC20Mock();
        (tokenA, tokenB) =
            address(first) < address(second) ? (address(first), address(second)) : (address(second), address(first));

        Router router = new Router();
        kitchen = KitchenFixture.deploy(address(router));
        pot = Pot(payable(kitchen.deployPot(address(this), bytes32(0))));
        engine = address(new StubEngine());
        ERC20Mock(tokenA).mint(address(pot), 100 * AMOUNT);

        Dispatcher(payable(address(pot))).addHandler(HANDLE, engine, Program.build(Program.sstore(MARK, 7)), 0, false);
        probe = new HandlerProbe();
    }

    // =========================================================================================
    // Each family refuses a handler while its venue is to return
    // =========================================================================================

    function test_aV3LegRefusesBeforeItsCallback() public {
        MockV3Pool pool = _v3Pool();
        pool.setBeforeCallback(address(probe), _poke());
        (uint256 amountInUsed, uint256 amountOut) = _swapV3(pool);
        _assertRefusedInTheLeg(amountInUsed, amountOut);
    }

    /// @notice After the callback has paid and before the pool returns, the leg is still marked.
    function test_aV3LegRefusesAfterItsCallbackPaidUntilThePoolReturns() public {
        MockV3Pool pool = _v3Pool();
        pool.setAfterCallback(address(probe), _poke());
        (uint256 amountInUsed, uint256 amountOut) = _swapV3(pool);
        _assertRefusedInTheLeg(amountInUsed, amountOut);
    }

    function test_aMaverickLegRefuses() public {
        MockMaverickV2Pool pool = new MockMaverickV2Pool(tokenA, tokenB, 1e18);
        _fund(address(pool));
        pool.setBeforeCallback(address(probe), _poke());

        vm.prank(address(pot));
        (uint256 amountInUsed, uint256 amountOut) =
            IRouter(address(pot)).swapMaverickV2(address(pool), tokenA, true, AMOUNT, type(int32).max, address(pot));

        _assertRefusedInTheLeg(amountInUsed, amountOut);
    }

    function test_aV4LegRefuses() public {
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

    function test_anInfinityCLLegRefuses() public {
        MockInfinityVault vault = new MockInfinityVault(1e18);
        _fund(address(vault));
        vault.setBeforeCallback(address(probe), _poke());

        vm.prank(address(pot));
        (uint256 amountInUsed, uint256 amountOut) = IRouter(address(pot))
            .swapInfinityCL(address(vault), _infinityKey(address(vault)), tokenA, true, AMOUNT, 0, address(pot));

        _assertRefusedInTheLeg(amountInUsed, amountOut);
    }

    function test_anInfinityBinLegRefuses() public {
        MockInfinityVault vault = new MockInfinityVault(1e18);
        _fund(address(vault));
        vault.setBeforeCallback(address(probe), _poke());

        vm.prank(address(pot));
        (uint256 amountInUsed, uint256 amountOut) = IRouter(address(pot))
            .swapInfinityBin(address(vault), _infinityKey(address(vault)), tokenA, true, AMOUNT, address(pot));

        _assertRefusedInTheLeg(amountInUsed, amountOut);
    }

    /// @notice The owner cannot move the venue while a leg's venue is still to return: the
    ///         Router running the leg would no longer be the one its callback reaches. Once the leg
    ///         returns, the same upgrade goes through.
    function test_anUpgradeIsRefusedWhileALegIsInFlight() public {
        address next = address(new Router());
        kitchen.setRouter(next);
        MockV3Pool pool = _v3Pool();
        pool.setBeforeCallback(address(this), abi.encodeCall(this.upgradeMidLeg, ()));

        _swapV3(pool);

        assertFalse(midLegOk, "refused while the venue is to return");
        assertEq(midLegAnswer, abi.encodeWithSelector(Dispatcher.SwapInFlight.selector));
        pot.upgradeRouter();
        assertEq(pot.router(), next, "and allowed once it returned");
    }

    bool internal midLegOk;
    bytes internal midLegAnswer;

    /// @dev The Pot's owner, called by the pool mid-leg.
    function upgradeMidLeg() external {
        (midLegOk, midLegAnswer) = address(pot).call(abi.encodeWithSignature("upgradeRouter()"));
    }

    // =========================================================================================
    // Nesting and reverts
    // =========================================================================================

    /// @notice A flash program runs its own V3 leg inside the outer leg's callback. When that nested
    ///         leg returns, the outer leg is still marked, so a handler the program then reaches is
    ///         refused. Once the outer leg returns, the same cook reaches it.
    function test_aNestedLegPutsBackTheOuterMark() public {
        MockV3Pool outer = _v3Pool();
        MockV3Pool nested = _v3Pool();

        bytes memory nestedSwap =
            abi.encodeCall(IRouter.swapV3, (address(nested), tokenA, true, AMOUNT, uint160(0), address(pot)));
        bytes memory afterNestedLeg =
            Program.build(Program.call(address(pot), nestedSwap), Program.call(address(probe), _poke()));
        bytes memory outerFlash = abi.encodeCall(
            IRouter.flash,
            (
                afterNestedLeg,
                abi.encodeCall(IRouter.swapV3, (address(outer), tokenA, true, AMOUNT, uint160(0), address(pot)))
            )
        );
        bytes memory program = Program.build(
            Program.call(address(pot), outerFlash), Program.call(address(pot), abi.encodePacked(HANDLE))
        );

        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (engine, program)));

        assertTrue(ok, "both legs and the handler after them ran");
        assertFalse(probe.ok(), "refused inside the outer leg after the nested leg returned");
        assertEq(probe.answer(), abi.encodeWithSelector(Dispatcher.SwapInFlight.selector));
        assertEq(uint256(vm.load(address(pot), MARK)), 7, "answered once the outer leg returned");
        assertEq(IERC20(tokenB).balanceOf(address(pot)), 2 * AMOUNT, "both legs paid out");
    }

    /// @notice A leg whose venue reverts, caught by the program's `try`, takes its mark with it: the
    ///         handler the program reaches next runs.
    function test_aRevertedLegInATryLeavesNoMark() public {
        MockRevertingTarget venue = new MockRevertingTarget();
        bytes memory swap =
            abi.encodeCall(IRouter.swapV3, (address(venue), tokenA, true, AMOUNT, uint160(0), address(pot)));
        bytes memory program =
            Program.build(Program.tryCall(address(pot), swap), Program.call(address(pot), abi.encodePacked(HANDLE)));

        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (engine, program)));

        assertTrue(ok, "the handler ran after the reverted leg");
        assertEq(uint256(vm.load(address(pot), MARK)), 7);
    }

    // =========================================================================================
    // Helpers
    // =========================================================================================

    function _poke() internal view returns (bytes memory) {
        return abi.encodeCall(HandlerProbe.poke, (address(pot), abi.encodePacked(HANDLE)));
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

    function _swapV3(
        MockV3Pool pool
    ) internal returns (uint256 amountInUsed, uint256 amountOut) {
        vm.prank(address(pot));
        return IRouter(address(pot)).swapV3(address(pool), tokenA, true, AMOUNT, uint160(0), address(pot));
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

    function _assertRefusedInTheLeg(
        uint256 amountInUsed,
        uint256 amountOut
    ) internal {
        assertFalse(probe.ok(), "a handler is refused while the venue is to return");
        assertEq(probe.answer(), abi.encodeWithSelector(Dispatcher.SwapInFlight.selector));
        assertEq(amountInUsed, AMOUNT);
        assertEq(amountOut, AMOUNT);
        assertEq(uint256(vm.load(address(pot), MARK)), 0, "the refused handler wrote nothing");

        (bool ok,) = address(pot).call(abi.encodePacked(HANDLE));
        assertTrue(ok, "the leg left no mark");
        assertEq(uint256(vm.load(address(pot), MARK)), 7);
    }
}
