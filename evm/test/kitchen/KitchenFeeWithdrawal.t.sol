// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import {
    OwnableUpgradeable
} from "../../lib/openzeppelin-contracts-upgradeable/contracts/access/OwnableUpgradeable.sol";
import { Kitchen } from "../../src/Kitchen.sol";
import { KitchenProxy } from "../../src/KitchenProxy.sol";
import { Pot } from "../../src/Pot.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Create2 } from "@openzeppelin/contracts/utils/Create2.sol";
import "forge-std/Test.sol";

/// A recipient that refuses value, standing in for a contract with no `receive` or a reverting one.
contract RejectsValue {
    receive() external payable {
        revert("no");
    }
}

/// A recipient whose `receive` costs far more than the 2300-gas stipend a `transfer` forwards —
/// the shape of a multisig, and the reason this withdrawal uses `call`.
contract ExpensiveReceiver {
    uint256[8] private filler;

    receive() external payable {
        for (uint256 i; i < filler.length; ++i) {
            filler[i] = block.number + i + 1;
        }
    }
}

contract KitchenFeeWithdrawalTest is Test {
    address internal router = makeAddr("router");
    address internal operator = makeAddr("operator");

    Kitchen internal kitchen;

    event ExecutionFeesWithdrawn(address indexed recipient, uint256 amount);

    function setUp() public {
        Kitchen implementation = KitchenFixture.implementation();
        kitchen = Kitchen(payable(new KitchenProxy(address(implementation), operator, 1 gwei)));
        // `setRouter` refuses a codeless Router; this suite never reaches a Pot's fallback.
        vm.etch(router, KitchenFixture.DECLINING_ROUTER);
        vm.prank(operator);
        kitchen.setRouter(router);
    }

    function test_ownerWithdrawsCollectedFees() public {
        address recipient = makeAddr("recipient");
        vm.deal(address(kitchen), 5 ether);

        vm.expectEmit(true, false, false, true, address(kitchen));
        emit ExecutionFeesWithdrawn(recipient, 2 ether);
        vm.prank(operator);
        kitchen.withdrawExecutionFees(recipient, 2 ether);

        assertEq(recipient.balance, 2 ether, "the recipient receives exactly what was asked for");
        assertEq(address(kitchen).balance, 3 ether, "a partial withdrawal leaves the rest in custody");

        // Sweeping is `amount == balance`, not a sentinel: the transaction that moves the money says
        // how much.
        vm.prank(operator);
        kitchen.withdrawExecutionFees(recipient, 3 ether);
        assertEq(address(kitchen).balance, 0);
        assertEq(recipient.balance, 5 ether);
    }

    function test_withdrawalIsOwnerOnly() public {
        vm.deal(address(kitchen), 1 ether);
        address outsider = makeAddr("outsider");

        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, outsider));
        kitchen.withdrawExecutionFees(outsider, 1 ether);
        assertEq(address(kitchen).balance, 1 ether, "a refused withdrawal moves nothing");
    }

    function test_withdrawalRejectsTheZeroRecipientAndOverdrafts() public {
        vm.deal(address(kitchen), 1 ether);

        vm.prank(operator);
        vm.expectRevert(Kitchen.ZeroRecipient.selector);
        kitchen.withdrawExecutionFees(address(0), 1 ether);

        // Named rather than left to the low-level call, whose failure cannot say which side was
        // wrong — and the numbers are in the error, so the caller sees both.
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Kitchen.InsufficientBalance.selector, 2 ether, 1 ether));
        kitchen.withdrawExecutionFees(makeAddr("recipient"), 2 ether);

        assertEq(address(kitchen).balance, 1 ether, "neither refusal moves anything");
    }

    function test_aRecipientThatRefusesValueRevertsTheWholeWithdrawal() public {
        vm.deal(address(kitchen), 1 ether);
        RejectsValue recipient = new RejectsValue();

        vm.prank(operator);
        vm.expectRevert(Kitchen.WithdrawalFailed.selector);
        kitchen.withdrawExecutionFees(address(recipient), 1 ether);

        // The fees stay put rather than being partially released: the owner retries to a recipient
        // that can take them.
        assertEq(address(kitchen).balance, 1 ether);
    }

    function test_aRecipientPastTheTransferStipendStillReceives() public {
        // The reason this is `call` and not `transfer`. `transfer` forwards 2300 gas, which is not
        // enough for the writes below — and an owner collecting fees is typically a multisig, whose
        // `receive` costs more than a bare EOA's.
        vm.deal(address(kitchen), 1 ether);
        ExpensiveReceiver recipient = new ExpensiveReceiver();

        vm.prank(operator);
        kitchen.withdrawExecutionFees(address(recipient), 1 ether);

        assertEq(address(recipient).balance, 1 ether);
    }

    function test_holdingAndReleasingFeesCannotMoveAPot() public {
        // Pot addresses commit to the Kitchen and salt, not to its balance.
        address owner = makeAddr("potOwner");
        bytes32 salt = bytes32(uint256(7));
        address predicted = kitchen.predictPot(owner, salt);

        vm.deal(address(kitchen), 9 ether);
        assertEq(kitchen.predictPot(owner, salt), predicted, "holding fees moved a Pot address");

        vm.prank(operator);
        kitchen.withdrawExecutionFees(makeAddr("recipient"), 9 ether);
        assertEq(kitchen.predictPot(owner, salt), predicted, "releasing fees moved a Pot address");

        // And the address the derivation predicts is still the one a deploy lands on.
        assertEq(kitchen.deployPot(owner, salt), predicted, "the deployed Pot left the predicted address");
    }

    function test_feesCollectedByCooksAreWithdrawable() public {
        // End to end over the path that actually funds the Kitchen: `Pot.cook` remits the fee here,
        // and the owner collects it. Each cook is charged `executionFee`, so the Kitchen's balance
        // after two is what the withdrawal must be able to release.
        address potOwner = makeAddr("potOwner");
        Pot pot = Pot(payable(kitchen.deployPot(potOwner, bytes32(uint256(1)))));
        uint256 fee = kitchen.executionFee();
        vm.deal(potOwner, 10 * fee);

        // An engine that returns immediately: this test is about where the fee lands, not execution.
        address engine = makeAddr("engine");
        vm.etch(engine, hex"3d3d3d3d3d3d3d3d3d3d3df3");

        // A one-byte STOP: `cook` refuses an empty program, and what the program does is beside the
        // point here.
        //
        // A RAW call, as {Pot.cook}'s own doc requires: it bubbles the runtime's output verbatim
        // with no ABI wrapper, so the typed call site decodes empty returndata as `bytes` and
        // reverts with no frame to point at.
        bytes memory program = hex"00";
        bytes memory call_ = abi.encodeWithSelector(Pot.cook.selector, engine, program);
        vm.startPrank(potOwner);
        (bool first,) = address(pot).call{ value: fee }(call_);
        (bool second,) = address(pot).call{ value: fee }(call_);
        vm.stopPrank();
        assertTrue(first && second, "both cooks must succeed for the fee assertion to mean anything");

        assertEq(address(kitchen).balance, 2 * fee, "both cooks remitted to the Kitchen");

        address recipient = makeAddr("recipient");
        vm.prank(operator);
        kitchen.withdrawExecutionFees(recipient, 2 * fee);
        assertEq(recipient.balance, 2 * fee, "the collected fees reach the owner's recipient");
        assertEq(address(kitchen).balance, 0);
    }
}
