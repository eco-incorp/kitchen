// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Kitchen } from "../../src/Kitchen.sol";
import { Pot } from "../../src/Pot.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Program, StubEngine } from "../helpers/StubEngine.sol";
import { MarkerRouter } from "./PotRouter.t.sol";
import { TwoOfTwoWallet } from "./PotSignedCook.t.sol";
import "forge-std/Test.sol";

/// @title Signed-cook gas
/// @notice What a signed cook costs beside the owner's own cook of the same program, and what a Pot
///         costs to mint. One program (`return 7`), one priced Kitchen, a stand-in engine: the
///         differences between the cases are the Pot's own, and an absolute figure includes whatever
///         the engine in use costs.
/// @dev RUN WITH `--isolate`: each measured call is then its own transaction from a cooled state, and
///      `gasTotalUsed` is the transaction's (intrinsic + calldata + execution, before refund). Each
///      case logs `GAS,<case>,<gas>`.
contract PotSignedCookGasTest is Test {
    uint256 internal constant FEE = 1234;
    uint256 internal constant OWNER_KEY = 0xA11CE;
    bytes32 internal constant COOK_TYPEHASH = keccak256(
        "Cook(address engine,bytes program,uint256 value,uint256 maxExecutionFee,uint256 nonce,uint256 deadline,address submitter)"
    );

    address internal owner;
    address internal relayer = makeAddr("relayer");
    Kitchen internal kitchen;
    address internal engine;
    Pot internal pot;
    bytes internal program;

    function setUp() public {
        owner = vm.addr(OWNER_KEY);
        kitchen = KitchenFixture.deploy(address(new MarkerRouter("A")));
        kitchen.setExecutionFee(FEE);
        engine = address(new StubEngine());
        pot = Pot(payable(kitchen.deployPot(owner, bytes32(0))));
        vm.deal(address(pot), 1 ether);
        vm.deal(owner, 1 ether);
        program = Program.build(Program.word(7));
    }

    function test_signedCookGas() public {
        uint256 ownerCook =
            _measure("owner cook", owner, FEE, address(pot), abi.encodeCall(Pot.cook, (engine, program)));

        uint256 freshWord =
            _measure("signed cook, nonce opens a word", relayer, 0, address(pot), _signed(pot, 0, OWNER_KEY));
        uint256 usedWord =
            _measure("signed cook, nonce in a used word", relayer, 0, address(pot), _signed(pot, 1, OWNER_KEY));

        TwoOfTwoWallet wallet = new TwoOfTwoWallet(vm.addr(0x1111), vm.addr(0x2222));
        Pot walletPot = Pot(payable(kitchen.deployPot(address(wallet), bytes32(0))));
        vm.deal(address(walletPot), 1 ether);
        vm.prank(address(wallet));
        walletPot.invalidateNonces(0, 1);
        uint256 contractOwner = _measure(
            "signed cook, ERC-1271 owner, used word", relayer, 0, address(walletPot), _signedByWallet(walletPot, 1)
        );

        uint256 mint = _measure(
            "mint a Pot",
            relayer,
            0,
            address(kitchen),
            abi.encodeWithSignature("deployPot(address,bytes32)", owner, bytes32(uint256(1)))
        );

        console.log(string.concat("DELTA,signed over owner cook (used word),", vm.toString(usedWord - ownerCook)));
        console.log(string.concat("DELTA,signed over owner cook (fresh word),", vm.toString(freshWord - ownerCook)));
        console.log(string.concat("DELTA,ERC-1271 over EOA (used word),", vm.toString(contractOwner - usedWord)));
        console.log(string.concat("RUNTIME,Pot,", vm.toString(address(pot).code.length)));
        assertGt(usedWord, ownerCook, "a signed cook costs more than the owner's");
        assertGt(freshWord, usedWord, "a fresh bitmap word costs more than a used one");
        assertGt(mint, 0);
    }

    function _measure(
        string memory label,
        address from,
        uint256 value,
        address target,
        bytes memory data
    ) internal returns (uint256 gas) {
        vm.cool(address(pot));
        vm.cool(engine);
        vm.cool(address(kitchen));
        vm.cool(target);
        vm.prank(from);
        (bool ok, bytes memory ret) = target.call{ value: value }(data);
        Vm.Gas memory g = vm.lastCallGas();
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        gas = g.gasTotalUsed;
        console.log(string.concat("GAS,", label, ",", vm.toString(gas)));
    }

    function _digest(
        Pot p,
        uint256 nonce,
        uint256 deadline
    ) internal view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Sauce Pot"),
                keccak256("1"),
                block.chainid,
                address(p)
            )
        );
        return keccak256(
            abi.encodePacked(
                hex"1901",
                domain,
                keccak256(abi.encode(COOK_TYPEHASH, engine, keccak256(program), 0, FEE, nonce, deadline, address(0)))
            )
        );
    }

    function _signed(
        Pot p,
        uint256 nonce,
        uint256 key
    ) internal view returns (bytes memory) {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, _digest(p, nonce, deadline));
        return abi.encodeCall(
            Pot.cookSigned, (engine, program, FEE, nonce, deadline, address(0), abi.encodePacked(r, s, v))
        );
    }

    function _signedByWallet(
        Pot p,
        uint256 nonce
    ) internal view returns (bytes memory) {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = _digest(p, nonce, deadline);
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(0x1111, digest);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(0x2222, digest);
        return abi.encodeCall(
            Pot.cookSigned,
            (engine, program, FEE, nonce, deadline, address(0), abi.encodePacked(r1, s1, v1, r2, s2, v2))
        );
    }
}
