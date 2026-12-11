// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Dispatcher } from "../../src/Dispatcher.sol";
import { Kitchen } from "../../src/Kitchen.sol";
import { KitchenProxy } from "../../src/KitchenProxy.sol";
import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Program, StubEngine } from "../helpers/StubEngine.sol";
import "forge-std/Test.sol";

/// @title PotDispatcherRollout
/// @notice A Pot an earlier Kitchen release minted does not adopt the Dispatcher: a Pot from the
///         kitchen-evm 1.1.0 implementation (the fixture `KitchenRouter.t.sol` uses) that names it
///         with its owner's `setRouter` has no venue Router, and every path fails closed rather
///         than forward to nothing or adopt a venue on first call. Supported adoption is a newly
///         minted Pot. Its owner can still name its old Router again.
/// @dev With {StubEngine}: whether a released engine accepts that Pot's code is the engine's to
///      decide, and is qualified separately.
contract PotDispatcherRolloutTest is Test {
    address internal constant LIVE_IMPLEMENTATION = 0xcb0cc74D13B2CBC8c00581F16b6c004462687CEd;
    bytes32 internal constant LIVE_IMPLEMENTATION_RUNTIME_KECCAK =
        0xd296af8989e4d9b550054fe38d1a69d2b9e86a0fb9081899a158c1b71a1a9706;
    bytes4 internal constant HANDLE = bytes4(keccak256("handle()"));
    bytes32 internal constant MARK = keccak256("PotDispatcherRolloutTest.mark");
    uint256 internal constant FEE = 1 gwei;

    address internal operator = makeAddr("operator");
    address internal potOwner = makeAddr("potOwner");
    address internal stranger = makeAddr("stranger");

    function test_aPotFromTheOneOneZeroReleaseCannotAdoptTheDispatcher() public {
        string[] memory cat = new string[](2);
        cat[0] = "cat";
        cat[1] = string.concat(vm.projectRoot(), "/test/kitchen/fixtures/kitchen-evm-1.1.0-implementation.runtime.hex");
        vm.etch(LIVE_IMPLEMENTATION, vm.ffi(cat));
        assertEq(keccak256(LIVE_IMPLEMENTATION.code), LIVE_IMPLEMENTATION_RUNTIME_KECCAK, "the 1.1.0 implementation");

        Router router = new Router();
        Kitchen live = Kitchen(payable(new KitchenProxy(LIVE_IMPLEMENTATION, operator, FEE)));
        vm.prank(operator);
        live.setRouter(address(router));
        Pot oldPot = Pot(payable(live.deployPot(potOwner, bytes32(uint256(7)))));
        address engine = address(new StubEngine());

        vm.startPrank(potOwner);
        _setLegacyRouter(oldPot, KitchenFixture.dispatcher());
        vm.expectRevert(Dispatcher.VenueRouterUnset.selector);
        Dispatcher(payable(address(oldPot)))
            .addHandler(HANDLE, engine, Program.build(Program.sstore(MARK, 7)), FEE, false);
        vm.expectRevert(Dispatcher.VenueRouterUnset.selector);
        Dispatcher(payable(address(oldPot))).upgradeRouter();
        vm.stopPrank();

        vm.prank(stranger);
        (bool ok, bytes memory answer) = address(oldPot).call(abi.encodeWithSelector(HANDLE));
        assertFalse(ok);
        assertEq(answer, abi.encodeWithSelector(Dispatcher.VenueRouterUnset.selector), "nothing is forwarded");
        (, answer) = address(oldPot)
            .call(abi.encodeWithSelector(Router.uniswapV3SwapCallback.selector, int256(1), int256(1), bytes("")));
        assertEq(answer, abi.encodeWithSelector(Dispatcher.VenueRouterUnset.selector), "nor a callback");

        vm.prank(potOwner);
        _setLegacyRouter(oldPot, address(router));
        (, answer) = address(oldPot)
            .call(abi.encodeWithSelector(Router.uniswapV3SwapCallback.selector, int256(1), int256(1), bytes("")));
        assertEq(answer, abi.encodeWithSelector(Router.UnauthorizedCallback.selector), "the way back: its old Router");
    }

    /// @dev The 1.1.0 Pot's own setter. Called raw: this tree's `Pot.setRouter` is `pure`, and a
    ///      typed call to it would be a STATICCALL.
    function _setLegacyRouter(
        Pot pot,
        address newRouter
    ) private {
        (bool ok,) = address(pot).call(abi.encodeWithSelector(Pot.setRouter.selector, newRouter));
        assertTrue(ok, "the 1.1.0 setter");
    }
}
