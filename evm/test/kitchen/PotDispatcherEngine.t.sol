// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { KitchenCookCheck } from "../../script/KitchenCookCheck.sol";

import { Dispatcher } from "../../src/Dispatcher.sol";
import { Kitchen } from "../../src/Kitchen.sol";
import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { EngineFixture } from "../helpers/EngineFixture.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import "forge-std/Test.sol";

/// @title PotDispatcherEngine
/// @notice Compiled handler programs read the caller, value and calldata through the Dispatcher.
///         One checks its caller; another writes only outside a STATICCALL.
/// @dev The engine's gate is bound to {EngineFixture.KITCHEN}, so the Kitchen proxy is deployed
///      there, over this tree's {Kitchen}.
///
///      SKIPPED until the fixture is rebuilt from the next engine: {EngineFixture.ENGINE_CREATION}
///      authenticates the previous Pot profile, and this tree's Pot runtime and immutables differ.
contract PotDispatcherEngineTest is Test {
    uint256 internal constant FEE = 0.01 ether;
    bytes4 internal constant CALLER = bytes4(keccak256("caller()"));
    bytes4 internal constant VALUE = bytes4(keccak256("value()"));
    bytes4 internal constant DATA = bytes4(keccak256("data(uint256,string)"));
    bytes4 internal constant GUARDED = bytes4(keccak256("guarded()"));
    bytes4 internal constant WRITE = bytes4(keccak256("write()"));

    address internal potOwner = makeAddr("potOwner");
    address internal stranger = makeAddr("stranger");

    Kitchen internal kitchen;
    Pot internal pot;
    address internal engine;

    function setUp() public {
        vm.skip(true, "EngineFixture authenticates the previous Pot profile; rebuild it from the next engine");
        vm.etch(EngineFixture.FIXED_ROUTER, address(new Router()).code);
        Router router = Router(payable(EngineFixture.FIXED_ROUTER));
        address implementation = address(KitchenFixture.implementation());
        deployCodeTo(
            "KitchenProxy.sol:KitchenProxy", abi.encode(implementation, address(this), FEE), EngineFixture.KITCHEN
        );
        kitchen = Kitchen(payable(EngineFixture.KITCHEN));
        kitchen.setRouter(address(router));

        bytes memory creation = EngineFixture.ENGINE_CREATION;
        address deployed;
        assembly {
            deployed := create(0, add(creation, 0x20), mload(creation))
        }
        require(deployed != address(0), "engine");
        engine = deployed;

        pot = Pot(payable(kitchen.deployPot(potOwner, bytes32(0))));
        assertEq(pot.dispatcher(), kitchen.dispatcher(), "minted on the Kitchen's Dispatcher");
        vm.startPrank(potOwner);
        _add(CALLER, EngineFixture.ARG_CALLER);
        _add(VALUE, EngineFixture.ARG_VALUE);
        _add(DATA, EngineFixture.ARG_DATA);
        _add(GUARDED, EngineFixture.CALLER_CHECKED);
        _add(WRITE, EngineFixture.WRITE);
        vm.stopPrank();

        vm.deal(address(pot), 1 ether);
        vm.deal(stranger, 1 ether);
        vm.deal(EngineFixture.ALLOWED_CALLER, 1 ether);
    }

    /// @notice A compiled program reads the caller, the value and the calldata the Dispatcher
    ///         appended, and the Kitchen is paid its fee for each run.
    function test_aCompiledProgramReadsTheCall() public {
        uint256 kitchenBefore = address(kitchen).balance;

        vm.prank(stranger);
        (bool ok, bytes memory answer) = address(pot).call{ value: 3 }(abi.encodeWithSelector(CALLER));
        assertTrue(ok, "caller");
        assertEq(address(uint160(uint256(bytes32(answer)))), stranger);

        vm.prank(stranger);
        (ok, answer) = address(pot).call{ value: 5 }(abi.encodeWithSelector(VALUE));
        assertTrue(ok, "value");
        assertEq(uint256(bytes32(answer)), 5);

        bytes memory data = abi.encodeWithSelector(DATA, uint256(777), "an odd length");
        vm.prank(stranger);
        (ok, answer) = address(pot).call(data);
        assertTrue(ok, "data");
        assertEq(answer, data);

        assertEq(address(kitchen).balance - kitchenBefore, 3 * FEE, "one fee per run");
    }

    /// @notice The Dispatcher authenticates nobody; a program that must, checks its caller itself.
    function test_aProgramChecksItsOwnCaller() public {
        vm.prank(stranger);
        (bool ok,) = address(pot).call(abi.encodeWithSelector(GUARDED));
        assertFalse(ok, "the program refused a caller it does not answer");

        vm.prank(EngineFixture.ALLOWED_CALLER);
        bytes memory answer;
        (ok, answer) = address(pot).call(abi.encodeWithSelector(GUARDED));
        assertTrue(ok, "and answered the one it does");
        assertEq(uint256(bytes32(answer)), 1);
    }

    /// @notice A writing program writes the Pot's storage, and under a STATICCALL does not run.
    function test_aWritingProgramWritesOnlyWhenCalled() public {
        (bool ok,) = address(this).staticcall(abi.encodeCall(this.peek, (abi.encodeWithSelector(WRITE))));
        assertFalse(ok, "a static call cannot pay the fee or write");
        assertEq(uint256(vm.load(address(pot), bytes32(uint256(7)))), 0);

        (ok,) = address(pot).call(abi.encodeWithSelector(WRITE));
        assertTrue(ok);
        assertEq(uint256(vm.load(address(pot), bytes32(uint256(7)))), 42);
    }

    function peek(
        bytes calldata data
    ) external view returns (bytes memory answer) {
        bool ok;
        (ok, answer) = address(pot).staticcall{ gas: 500_000 }(data);
        require(ok, "static");
    }

    function test_installedPairProbeRunsAHandlerAndChargesItsFee() public {
        bytes memory init = abi.encodePacked(
            type(KitchenCookCheck).creationCode,
            abi.encode(kitchen, engine, EngineFixture.WRITE, keccak256("installed-dispatcher"), pot.dispatcher(), true)
        );
        uint256 beforeFee = address(kitchen).balance;
        uint256 value = 3 * FEE;
        address probe;
        assembly ("memory-safe") {
            probe := create(value, add(init, 32), mload(init))
        }
        assertTrue(probe != address(0), "installed handler check passed");
        assertEq(address(kitchen).balance - beforeFee, value);
    }

    function _add(
        bytes4 selector,
        bytes memory program
    ) internal {
        Dispatcher(payable(address(pot))).addHandler(selector, engine, program, 0.05 ether, false);
    }
}
