// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Kitchen } from "../../src/Kitchen.sol";
import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { Currency, PoolKey } from "../../src/interfaces/IUniswapV4.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { MockV4PoolManager } from "../mocks/MockFlashAccounting.sol";
import { MockMaverickV2Pool } from "../mocks/MockMaverickV2Pool.sol";
import { MockV3Pool } from "../mocks/MockV3Pool.sol";
import { CallRuntime, FragmentCall } from "./RouterFlash.t.sol";
import { ERC20Mock } from "@openzeppelin/contracts/mocks/token/ERC20Mock.sol";
import "forge-std/Test.sol";

/// @dev Delegatecalled by a Pot: runs one inner leg, as a cooked program would, and requires the
///      `amountInUsed` that leg reports.
contract InnerLegEngine {
    error InnerReceipt(uint256 amountInUsed);

    fallback() external payable {
        (bool maverick, address pool, address tokenIn, uint256 amountIn, uint256 expectedAmountInUsed) =
            abi.decode(msg.data, (bool, address, address, uint256, uint256));
        (uint256 amountInUsed,) = maverick
            ? IRouter(address(this)).swapMaverickV2(pool, tokenIn, true, amountIn, type(int32).max, address(this))
            : IRouter(address(this)).swapV3(pool, tokenIn, true, amountIn, 0, address(this));
        if (amountInUsed != expectedAmountInUsed) {
            revert InnerReceipt(amountInUsed);
        }
    }
}

/// @dev [`InnerLegEngine`], for a leg that fails: the program catches the failure and goes on.
contract CaughtLegEngine {
    fallback() external payable {
        (bool maverick, address pool, address tokenIn, uint256 amountIn) =
            abi.decode(msg.data, (bool, address, address, uint256));
        bytes memory leg = maverick
            ? abi.encodeCall(IRouter.swapMaverickV2, (pool, tokenIn, true, amountIn, type(int32).max, address(this)))
            : abi.encodeCall(IRouter.swapV3, (pool, tokenIn, true, amountIn, 0, address(this)));
        (bool ok,) = address(this).call(leg);
        require(!ok, "the inner leg was meant to fail");
    }
}

contract Marker {
    bool public ran;

    function mark() external {
        ran = true;
    }
}

/// @notice A leg's `amountInUsed` is what that leg paid, even when its pool runs another leg of the
///         same venue family on the Pot between the payment and the pool's return.
contract RouterReceiptTest is Test {
    uint256 internal constant OUTER = 100e18;
    uint256 internal constant INNER = 1e18;

    Pot internal pot;
    address internal engine;
    address internal callRuntime;
    address internal caughtEngine;
    address internal tokenA;
    address internal tokenB;

    function setUp() public {
        ERC20Mock first = new ERC20Mock();
        ERC20Mock second = new ERC20Mock();
        (tokenA, tokenB) =
            address(first) < address(second) ? (address(first), address(second)) : (address(second), address(first));
        Kitchen kitchen = KitchenFixture.deploy(address(new Router()));
        pot = Pot(payable(kitchen.deploySharedPot(bytes32(uint256(1)))));
        engine = address(new InnerLegEngine());
        callRuntime = address(new CallRuntime());
        caughtEngine = address(new CaughtLegEngine());
        ERC20Mock(tokenA).mint(address(pot), 10 * OUTER);
    }

    function test_v3_aNestedLegDoesNotChangeTheOuterLegsReceipt() public {
        MockV3Pool outer = _v3();
        MockV3Pool inner = _v3();
        outer.setAfterCallback(address(pot), _nested(false, address(inner)));

        vm.prank(address(pot));
        (uint256 amountInUsed,) = IRouter(address(pot)).swapV3(address(outer), tokenA, true, OUTER, 0, address(pot));

        assertEq(amountInUsed, OUTER, "the outer leg paid OUTER");
    }

    function test_maverickV2_aNestedLegDoesNotChangeTheOuterLegsReceipt() public {
        MockMaverickV2Pool outer = _maverick();
        MockMaverickV2Pool inner = _maverick();
        outer.setAfterCallback(address(pot), _nested(true, address(inner)));

        vm.prank(address(pot));
        (uint256 amountInUsed,) =
            IRouter(address(pot)).swapMaverickV2(address(outer), tokenA, true, OUTER, type(int32).max, address(pot));

        assertEq(amountInUsed, OUTER, "the outer leg paid OUTER");
    }

    /// @notice A pool that runs a leg instead of calling back was paid nothing: the outer leg reports 0.
    function test_v3_aNestedLegInsteadOfTheCallback_reportsZero() public {
        MockV3Pool outer = _v3();
        MockV3Pool inner = _v3();
        outer.setSkipCallback(true);
        outer.setAfterCallback(address(pot), _nested(false, address(inner)));

        vm.prank(address(pot));
        (uint256 amountInUsed,) = IRouter(address(pot)).swapV3(address(outer), tokenA, true, OUTER, 0, address(pot));

        assertEq(amountInUsed, 0, "nothing was paid to the outer pool");
    }

    function test_maverickV2_aNestedLegInsteadOfTheCallback_reportsZero() public {
        MockMaverickV2Pool outer = _maverick();
        MockMaverickV2Pool inner = _maverick();
        outer.setSkipCallback(true);
        outer.setAfterCallback(address(pot), _nested(true, address(inner)));

        vm.prank(address(pot));
        (uint256 amountInUsed,) =
            IRouter(address(pot)).swapMaverickV2(address(outer), tokenA, true, OUTER, type(int32).max, address(pot));

        assertEq(amountInUsed, 0, "nothing was paid to the outer pool");
    }

    /// @notice A leg run by the pool whose own pool never calls back was paid nothing: it reports 0,
    ///         not the outer leg's receipt it found.
    function test_v3_aSilentNestedLeg_reportsZero() public {
        MockV3Pool outer = _v3();
        MockV3Pool inner = _v3();
        inner.setSkipCallback(true);
        outer.setAfterCallback(address(pot), _nested(false, address(inner), 0));

        vm.prank(address(pot));
        (uint256 amountInUsed,) = IRouter(address(pot)).swapV3(address(outer), tokenA, true, OUTER, 0, address(pot));

        assertEq(amountInUsed, OUTER, "the outer leg paid OUTER");
    }

    function test_maverickV2_aSilentNestedLeg_reportsZero() public {
        MockMaverickV2Pool outer = _maverick();
        MockMaverickV2Pool inner = _maverick();
        inner.setSkipCallback(true);
        outer.setAfterCallback(address(pot), _nested(true, address(inner), 0));

        vm.prank(address(pot));
        (uint256 amountInUsed,) =
            IRouter(address(pot)).swapMaverickV2(address(outer), tokenA, true, OUTER, type(int32).max, address(pot));

        assertEq(amountInUsed, OUTER, "the outer leg paid OUTER");
    }

    // =========================================================================
    //  The flash program's armed word
    // =========================================================================

    /// @notice A flash run by the outer venue before it calls back must leave the outer flash armed:
    ///         both programs run, each in its own venue's callback.
    function test_v3_aNestedFlashLeavesTheOuterFlashArmed() public {
        _assertNestedFlashKeepsOuterArmed(false);
    }

    function test_maverickV2_aNestedFlashLeavesTheOuterFlashArmed() public {
        _assertNestedFlashKeepsOuterArmed(true);
    }

    /// @notice A program armed for one venue runs for no other: a plain leg run by the outer venue
    ///         whose own pool hands the outer program back is refused, and the outer program does not run.
    function test_v3_aPlainLegHandingBackTheOuterProgram_isRefused() public {
        _assertForeignVenueRefused(false);
    }

    function test_maverickV2_aPlainLegHandingBackTheOuterProgram_isRefused() public {
        _assertForeignVenueRefused(true);
    }

    /// @notice A leg the pool runs that fails after its callback paid, caught by the program that
    ///         ran it, leaves the outer leg's receipt as it was: the failed leg's writes are undone.
    function test_v3_aCaughtFailedNestedLeg_leavesTheOuterReceipt() public {
        MockV3Pool outer = _v3();
        MockV3Pool inner = _v3();
        inner.setAfterCallback(_reverter(), "");
        outer.setAfterCallback(address(pot), _caught(false, address(inner)));

        vm.prank(address(pot));
        (uint256 amountInUsed,) = IRouter(address(pot)).swapV3(address(outer), tokenA, true, OUTER, 0, address(pot));

        assertEq(amountInUsed, OUTER, "the outer leg paid OUTER");
    }

    function test_maverickV2_aCaughtFailedNestedLeg_leavesTheOuterReceipt() public {
        MockMaverickV2Pool outer = _maverick();
        MockMaverickV2Pool inner = _maverick();
        inner.setAfterCallback(_reverter(), "");
        outer.setAfterCallback(address(pot), _caught(true, address(inner)));

        vm.prank(address(pot));
        (uint256 amountInUsed,) =
            IRouter(address(pot)).swapMaverickV2(address(outer), tokenA, true, OUTER, type(int32).max, address(pot));

        assertEq(amountInUsed, OUTER, "the outer leg paid OUTER");
    }

    /// @notice The venue binding is the venue's `caller()` for V4 too: with a V4 manager as the outer
    ///         venue, a flash run before its callback leaves the outer flash armed, and a plain leg of
    ///         another venue that hands back the outer program is refused.
    function test_v4_aNestedFlashLeavesTheOuterFlashArmed() public {
        Marker outerProgram = new Marker();
        Marker innerProgram = new Marker();
        MockV4PoolManager outer = _v4();
        MockV3Pool inner = _v3();
        outer.setBeforeCallback(
            address(pot),
            abi.encodeCall(
                Pot.cook, (callRuntime, _program(address(pot), _flash(false, address(inner), _mark(innerProgram))))
            )
        );

        (bool ok, bytes memory ret) = address(pot)
            .call(
                abi.encodeCall(
                    Pot.cook, (callRuntime, _program(address(pot), _flashV4(address(outer), _mark(outerProgram))))
                )
            );

        assertTrue(ok, string(ret));
        assertTrue(innerProgram.ran(), "the inner program ran in its venue's callback");
        assertTrue(outerProgram.ran(), "the outer program ran in its venue's callback");
    }

    function test_v4_aPlainLegHandingBackTheOuterProgram_isRefused() public {
        Marker outerProgram = new Marker();
        bytes memory program = _mark(outerProgram);
        MockV4PoolManager outer = _v4();
        MockV3Pool inner = _v3();
        inner.setTamperedData(program);
        bytes memory plainLeg = abi.encodeCall(IRouter.swapV3, (address(inner), tokenA, true, INNER, 0, address(pot)));
        outer.setBeforeCallback(address(pot), abi.encodeCall(Pot.cook, (callRuntime, _program(address(pot), plainLeg))));

        (bool ok, bytes memory ret) = address(pot)
            .call(abi.encodeCall(Pot.cook, (callRuntime, _program(address(pot), _flashV4(address(outer), program)))));

        assertFalse(ok, "the outer program must not run in another venue's callback");
        assertEq(bytes4(ret), Router.CallbackMismatch.selector);
        assertFalse(outerProgram.ran());
    }

    function _assertNestedFlashKeepsOuterArmed(
        bool maverick
    ) internal {
        Marker outerProgram = new Marker();
        Marker innerProgram = new Marker();
        (address outer, address inner) = _venues(maverick);
        _hookBeforeCallback(
            outer,
            abi.encodeCall(
                Pot.cook, (callRuntime, _program(address(pot), _flash(!maverick, inner, _mark(innerProgram))))
            )
        );

        (bool ok, bytes memory ret) = address(pot)
            .call(
                abi.encodeCall(
                    Pot.cook, (callRuntime, _program(address(pot), _flash(maverick, outer, _mark(outerProgram))))
                )
            );

        assertTrue(ok, string(ret));
        assertTrue(innerProgram.ran(), "the inner program ran in its venue's callback");
        assertTrue(outerProgram.ran(), "the outer program ran in its venue's callback");
    }

    function _assertForeignVenueRefused(
        bool maverick
    ) internal {
        Marker outerProgram = new Marker();
        bytes memory program = _mark(outerProgram);
        (address outer, address inner) = _venues(maverick);
        if (!maverick) {
            MockMaverickV2Pool(inner).setTamperedData(program);
        } else {
            MockV3Pool(inner).setTamperedData(program);
        }
        bytes memory plainLeg = !maverick
            ? abi.encodeCall(IRouter.swapMaverickV2, (inner, tokenA, true, INNER, type(int32).max, address(pot)))
            : abi.encodeCall(IRouter.swapV3, (inner, tokenA, true, INNER, 0, address(pot)));
        _hookBeforeCallback(outer, abi.encodeCall(Pot.cook, (callRuntime, _program(address(pot), plainLeg))));

        (bool ok, bytes memory ret) = address(pot)
            .call(abi.encodeCall(Pot.cook, (callRuntime, _program(address(pot), _flash(maverick, outer, program)))));

        assertFalse(ok, "the outer program must not run in another venue's callback");
        assertEq(bytes4(ret), Router.CallbackMismatch.selector);
        assertFalse(outerProgram.ran());
    }

    /// @dev A V4 pool manager funded in both tokens, the outer venue of the V4 tests.
    function _v4() internal returns (MockV4PoolManager manager) {
        manager = new MockV4PoolManager(1e18);
        ERC20Mock(tokenA).mint(address(manager), 10 * OUTER);
        ERC20Mock(tokenB).mint(address(manager), 10 * OUTER);
    }

    /// @dev A `flash` of `program` through a V4 swap on `manager`.
    function _flashV4(
        address manager,
        bytes memory program
    ) internal view returns (bytes memory) {
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(tokenA),
            currency1: Currency.wrap(tokenB),
            fee: 500,
            tickSpacing: 10,
            hooks: address(0)
        });

        return abi.encodeCall(
            IRouter.flash,
            (program, abi.encodeCall(IRouter.swapV4, (manager, key, tokenA, true, INNER, 0, address(pot))))
        );
    }

    /// @dev Code that reverts whatever it is called with: `PUSH0 PUSH0 REVERT`.
    function _reverter() internal returns (address reverter) {
        reverter = makeAddr("reverter");
        vm.etch(reverter, hex"5f5ffd");
    }

    /// @dev A cook of the engine that runs a leg on `innerPool` and catches its failure.
    function _caught(
        bool maverick,
        address innerPool
    ) internal view returns (bytes memory) {
        return abi.encodeCall(Pot.cook, (caughtEngine, abi.encode(maverick, innerPool, tokenA, INNER)));
    }

    /// @dev The outer venue of the named family, and an inner one of the other: a leg of the outer
    ///      family would close the outer gate, which refuses the callback rather than misroute it.
    function _venues(
        bool outerMaverick
    ) internal returns (address outer, address inner) {
        return outerMaverick ? (address(_maverick()), address(_v3())) : (address(_v3()), address(_maverick()));
    }

    function _hookBeforeCallback(
        address venue,
        bytes memory data
    ) internal {
        (bool ok,) = venue.call(abi.encodeWithSignature("setBeforeCallback(address,bytes)", address(pot), data));
        require(ok, "hook");
    }

    function _flash(
        bool maverick,
        address venue,
        bytes memory program
    ) internal view returns (bytes memory) {
        bytes memory swap = maverick
            ? abi.encodeCall(IRouter.swapMaverickV2, (venue, tokenA, true, INNER, type(int32).max, address(pot)))
            : abi.encodeCall(IRouter.swapV3, (venue, tokenA, true, INNER, 0, address(pot)));

        return abi.encodeCall(IRouter.flash, (program, swap));
    }

    function _mark(
        Marker marker
    ) internal pure returns (bytes memory) {
        return _program(address(marker), abi.encodeCall(Marker.mark, ()));
    }

    function _program(
        address target,
        bytes memory data
    ) internal pure returns (bytes memory) {
        FragmentCall[] memory calls = new FragmentCall[](1);
        calls[0] = FragmentCall({ target: target, data: data });

        return abi.encode(calls);
    }

    function _nested(
        bool maverick,
        address innerPool
    ) internal view returns (bytes memory) {
        return _nested(maverick, innerPool, INNER);
    }

    function _nested(
        bool maverick,
        address innerPool,
        uint256 innerAmountInUsed
    ) internal view returns (bytes memory) {
        return abi.encodeCall(Pot.cook, (engine, abi.encode(maverick, innerPool, tokenA, INNER, innerAmountInUsed)));
    }

    function _v3() internal returns (MockV3Pool pool) {
        pool = new MockV3Pool(tokenA, tokenB, 500, 1e18);
        ERC20Mock(tokenA).mint(address(pool), 10 * OUTER);
        ERC20Mock(tokenB).mint(address(pool), 10 * OUTER);
    }

    function _maverick() internal returns (MockMaverickV2Pool pool) {
        pool = new MockMaverickV2Pool(tokenA, tokenB, 1e18);
        ERC20Mock(tokenA).mint(address(pool), 10 * OUTER);
        ERC20Mock(tokenB).mint(address(pool), 10 * OUTER);
    }
}
