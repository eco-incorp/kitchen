// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Pot } from "../../src/Pot.sol";
import { IKitchenDeployer } from "../../src/interfaces/IKitchenDeployer.sol";
import { MarkerRouter } from "./PotRouter.t.sol";
import { Create2 } from "@openzeppelin/contracts/utils/Create2.sol";
import "forge-std/Test.sol";

/// @dev A Kitchen stand-in whose fee answer and whose acceptance of the fee a test sets, so the Pot's
///      handling of each can be seen. No engine gates a Pot it mints, which these tests never reach:
///      the fee is charged before the engine is called.
contract FeeKitchen is IKitchenDeployer {
    enum Answer {
        Fee,
        Reverts,
        Short
    }

    address public immutable router;
    uint256 internal fee;
    Answer internal answer;
    bool internal refuses;

    constructor(
        address router_
    ) {
        router = router_;
    }

    function set(
        uint256 fee_,
        Answer answer_,
        bool refuses_
    ) external {
        fee = fee_;
        answer = answer_;
        refuses = refuses_;
    }

    function mint(
        address owner
    ) external returns (Pot) {
        address helper =
            Create2.deploy(0, keccak256(abi.encode(owner, bytes32(0))), hex"67363d3d37363d34f03d5260086018f3");
        address pot = address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", helper, hex"01")))));
        (bool success,) = helper.call(
            abi.encodePacked(
                type(Pot).creationCode, abi.encode(address(this), owner, bytes32(0), false, router, router)
            )
        );
        require(success && pot.code.length != 0, "fixture Pot creation failed");
        return Pot(payable(pot));
    }

    function executionFee() external view returns (uint256) {
        Answer a = answer;
        if (a == Answer.Reverts) {
            revert("no fee today");
        }
        if (a == Answer.Short) {
            assembly {
                mstore(0, 0x01)
                return(0x1f, 1)
            }
        }
        return fee;
    }

    receive() external payable {
        require(!refuses, "refused");
    }
}

/// @title The Pot's fee charge
/// @notice What a cook does with the Kitchen's fee answer: charge it out of what was sent, refuse a
///         shortfall with the fee and what was sent, refuse when the Kitchen refuses the remittance,
///         and bubble a Kitchen that cannot answer.
contract PotFeeTest is Test {
    FeeKitchen internal kitchen;
    Pot internal pot;
    address internal owner = makeAddr("owner");
    address internal engine;

    function setUp() public {
        MarkerRouter router = new MarkerRouter("A");
        kitchen = new FeeKitchen(address(router));
        pot = kitchen.mint(owner);
        // Any contract with code passes the engine check; every test here stops at the fee first.
        engine = address(router);
        vm.deal(owner, 1 ether);
    }

    function test_theFeeIsRemitted() public {
        kitchen.set(100, FeeKitchen.Answer.Fee, false);
        (bool ok,) = _cook(150);
        assertTrue(ok);
        assertEq(address(kitchen).balance, 100, "the fee, remitted");
        assertEq(address(pot).balance, 50, "the rest stays in the Pot");
    }

    function test_aShortfallIsRefusedWithTheFeeAndWhatWasSent() public {
        kitchen.set(100, FeeKitchen.Answer.Fee, false);
        (bool ok, bytes memory ret) = _cook(99);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Pot.FeeNotPaid.selector, 100, 99));
    }

    function test_aRefusedRemittanceIsRefused() public {
        kitchen.set(100, FeeKitchen.Answer.Fee, true);
        (bool ok, bytes memory ret) = _cook(100);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Pot.FeeTransferFailed.selector));
    }

    function test_aKitchenThatRevertsHasItsRevertBubbled() public {
        kitchen.set(100, FeeKitchen.Answer.Reverts, false);
        (bool ok, bytes memory ret) = _cook(100);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSignature("Error(string)", "no fee today"));
    }

    function test_aKitchenAnsweringLessThanAWordIsRefusedWithNothing() public {
        kitchen.set(100, FeeKitchen.Answer.Short, false);
        (bool ok, bytes memory ret) = _cook(100);
        assertFalse(ok);
        assertEq(ret.length, 0);
    }

    function test_aZeroFeeSendsNothing() public {
        kitchen.set(0, FeeKitchen.Answer.Fee, true);
        (bool ok,) = _cook(0);
        assertTrue(ok, "the Kitchen is never called with value, so its refusal is never reached");
    }

    function _cook(
        uint256 value
    ) internal returns (bool ok, bytes memory ret) {
        vm.prank(owner);
        (ok, ret) = address(pot).call{ value: value }(abi.encodeCall(Pot.cook, (engine, hex"00")));
    }
}
