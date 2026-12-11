// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { KitchenCookCheck } from "../../script/KitchenCookCheck.sol";
import { Kitchen } from "../../src/Kitchen.sol";
import { Pot } from "../../src/Pot.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Do, Program, StubEngine } from "../helpers/StubEngine.sol";
import { MarkerRouter } from "./PotRouter.t.sol";
import "forge-std/Test.sol";

/// The deploy-time probe mints a dynamic Private Pot and a Shared Pot through the Kitchen inside its
/// own creation, and cooks one program in each. Its creation result is the evidence deploy decodes.
contract KitchenCookCheckTest is Test {
    uint256 private constant FEE = 7;
    bytes32 private constant SALT = keccak256("kitchen-cook-check");

    Kitchen private kitchen;
    MarkerRouter private router;
    address private engine;

    function setUp() public {
        router = new MarkerRouter("installed");
        kitchen = KitchenFixture.deploy(address(router));
        kitchen.setExecutionFee(FEE);
        engine = address(new StubEngine());
    }

    /// @notice A release without a Dispatcher names none, and the probe never asks the Kitchen or a
    ///         Pot for one, so an installed pair whose contracts have no `dispatcher()` still checks.
    function test_aReleaseWithoutADispatcherIsNeverAskedForOne() public {
        vm.expectCall(address(kitchen), abi.encodeWithSignature("dispatcher()"), 0);
        address probe = _probe(Program.build(Program.read(Do.THIS)), 2 * FEE);
        assertTrue(probe != address(0), "probe creation succeeded");
    }

    /// @notice A named Dispatcher must be the Kitchen's and the minted dynamic Pot's.
    function test_aNamedDispatcherMustMatch() public {
        assertTrue(_probe(Program.build(Program.read(Do.THIS)), 2 * FEE, kitchen.dispatcher()) != address(0), "match");
        assertEq(_probe(Program.build(Program.read(Do.THIS)), 2 * FEE, makeAddr("other")), address(0), "mismatch");
    }

    function _probe(
        bytes memory program,
        uint256 value
    ) private returns (address probe) {
        return _probe(program, value, address(0));
    }

    function _probe(
        bytes memory program,
        uint256 value,
        address dispatcher
    ) private returns (address probe) {
        bytes memory initCode = abi.encodePacked(
            type(KitchenCookCheck).creationCode, abi.encode(kitchen, engine, program, SALT, dispatcher, false)
        );
        assembly {
            probe := create(value, add(initCode, 0x20), mload(initCode))
        }
    }

    function _decode(
        address probe
    ) private view returns (address, address, address, address, address, bytes memory, bytes memory) {
        return abi.decode(probe.code, (address, address, address, address, address, bytes, bytes));
    }

    function test_eachPotKindCooksTheKnownAnswerOnTheKitchensRouter() public {
        address probe = _probe(Program.build(Program.word(144)), 2 * FEE);
        assertTrue(probe != address(0), "probe creation succeeded");
        (
            address kitchenRouter,
            address privatePot,
            address privateRouter,
            address sharedPot,
            address sharedRouter,
            bytes memory privateAnswer,
            bytes memory sharedAnswer
        ) = _decode(probe);

        assertEq(kitchenRouter, address(router));
        assertEq(privatePot, kitchen.predictPot(probe, SALT, false), "dynamic Private Pot owned by the probe");
        assertEq(sharedPot, kitchen.predictSharedPot(SALT), "Shared Pot at the salt");
        assertEq(Pot(payable(privatePot)).owner(), probe);
        assertEq(Pot(payable(sharedPot)).owner(), address(0));
        assertEq(privateRouter, address(router));
        assertEq(sharedRouter, address(router));
        assertEq(privateAnswer, abi.encode(uint256(144)));
        assertEq(sharedAnswer, abi.encode(uint256(144)));
    }

    function test_eachCookRunsAsItsOwnPot() public {
        address probe = _probe(Program.build(Program.read(Do.THIS)), 2 * FEE);
        (,,,,, bytes memory privateAnswer, bytes memory sharedAnswer) = _decode(probe);
        assertEq(privateAnswer, abi.encode(kitchen.predictPot(probe, SALT, false)));
        assertEq(sharedAnswer, abi.encode(kitchen.predictSharedPot(SALT)));
    }

    function test_anExistingSharedPotAtTheSaltIsCookedRatherThanReminted() public {
        address shared = kitchen.deploySharedPot(SALT);
        address probe = _probe(Program.build(Program.read(Do.THIS)), 2 * FEE);
        (,,, address sharedPot,,, bytes memory sharedAnswer) = _decode(probe);
        assertEq(sharedPot, shared);
        assertEq(sharedAnswer, abi.encode(shared));
    }

    function test_aFailedCookFailsTheWholeProbe() public {
        assertEq(_probe(Program.build(Program.word(144)), FEE), address(0), "one fee short");
    }
}
