// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Dispatcher } from "../../src/Dispatcher.sol";
import { Kitchen } from "../../src/Kitchen.sol";
import { KitchenProxy } from "../../src/KitchenProxy.sol";
import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { Program, StubEngine } from "../helpers/StubEngine.sol";
import "forge-std/Test.sol";

/// @title PotDispatcherRollout
/// @notice Opting in a Pot an earlier Kitchen release minted: a Pot from the kitchen-evm 1.1.0
///         implementation (the fixture `KitchenRouter.t.sol` uses) moves to the Dispatcher with its
///         owner's `setRouter`, registers a handler, runs it through its own `cook` with the fee,
///         and still swaps through the Router behind it.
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

    function test_aPotFromTheOneOneZeroReleaseOptsIn() public {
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
        oldPot.setRouter(address(new Dispatcher(address(router))));
        Dispatcher(payable(address(oldPot)))
            .addHandler(HANDLE, engine, Program.build(Program.sstore(MARK, 7)), FEE, false);
        vm.stopPrank();
        vm.deal(address(oldPot), 1 ether);

        uint256 kitchenBefore = address(live).balance;
        vm.prank(stranger);
        (bool ok,) = address(oldPot).call(abi.encodeWithSelector(HANDLE));
        assertTrue(ok, "a 1.1.0 Pot runs its handler");
        assertEq(uint256(vm.load(address(oldPot), MARK)), 7);
        assertEq(address(live).balance - kitchenBefore, FEE, "through its own cook, with the fee");

        (, bytes memory answer) = address(oldPot).call(abi.encodeWithSelector(bytes4(0x12345678)));
        assertEq(answer, abi.encodeWithSelector(Dispatcher.UnknownSelector.selector, bytes4(0x12345678)));
        (, answer) = address(oldPot)
            .call(abi.encodeWithSelector(Router.uniswapV3SwapCallback.selector, int256(1), int256(1), bytes("")));
        assertEq(answer, abi.encodeWithSelector(Router.UnauthorizedCallback.selector), "the Router still answers first");
    }
}
