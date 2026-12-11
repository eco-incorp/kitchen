// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Kitchen } from "../../src/Kitchen.sol";
import { Pot } from "../../src/Pot.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Do, Program, StubEngine } from "../helpers/StubEngine.sol";
import { Echo, MarkerRouter } from "./PotRouter.t.sol";
import { ERC20Mock } from "@openzeppelin/contracts/mocks/token/ERC20Mock.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "forge-std/Test.sol";

/// @dev A contract wallet that owns a Pot, as a two-of-two Safe would: either owner makes it call, and
///      its ERC-1271 signature is both owners' 65-byte signatures, the first's then the second's.
contract TwoOfTwoWallet {
    address public immutable first;
    address public immutable second;

    constructor(
        address first_,
        address second_
    ) {
        first = first_;
        second = second_;
    }

    function execute(
        address to,
        bytes calldata data
    ) external returns (bytes memory) {
        require(msg.sender == first || msg.sender == second, "not an owner");
        (bool ok, bytes memory result) = to.call(data);
        require(ok, "call failed");
        return result;
    }

    function isValidSignature(
        bytes32 hash,
        bytes calldata signature
    ) external view returns (bytes4) {
        if (
            signature.length == 130
                && ecrecover(hash, uint8(signature[64]), bytes32(signature[0:32]), bytes32(signature[32:64])) == first
                && ecrecover(hash, uint8(signature[129]), bytes32(signature[65:97]), bytes32(signature[97:129]))
                    == second
        ) {
            return 0x1626ba7e;
        }
        return 0xffffffff;
    }
}

/// @dev Owners whose ERC-1271 answer must not pass, each for its own reason.
contract WrongMagicWallet {
    function isValidSignature(
        bytes32,
        bytes calldata
    ) external pure returns (bytes4) {
        return 0x1626ba7f;
    }
}

contract ShortAnswerWallet {
    fallback() external {
        assembly {
            mstore(0, 0x1626ba7e00000000000000000000000000000000000000000000000000000000)
            return(0, 4)
        }
    }
}

contract RevertingWallet {
    fallback() external {
        assembly {
            mstore(0, 0x1626ba7e00000000000000000000000000000000000000000000000000000000)
            revert(0, 32)
        }
    }
}

/// @dev Answers every call with its own calldata: `isValidSignature`'s selector, then the digest. Its
///      first word starts with the magic value, and must still not pass.
contract EchoWallet {
    fallback() external {
        assembly {
            calldatacopy(0, 0, calldatasize())
            return(0, calldatasize())
        }
    }
}

/// @dev An EIP-7702 delegate with no ERC-1271: an account delegating to it still signs with its key.
contract PlainDelegate {
    function ping() external pure returns (uint256) {
        return 1;
    }
}

/// @dev An EIP-7702 delegate whose ERC-1271 accepts a session key's signatures for the account.
contract SessionKeyDelegate {
    address public immutable sessionKey;

    constructor(
        address sessionKey_
    ) {
        sessionKey = sessionKey_;
    }

    function isValidSignature(
        bytes32 hash,
        bytes calldata signature
    ) external view returns (bytes4) {
        if (
            signature.length == 65
                && ecrecover(hash, uint8(signature[64]), bytes32(signature[0:32]), bytes32(signature[32:64]))
                    == sessionKey
        ) {
            return 0x1626ba7e;
        }
        return 0xffffffff;
    }
}

/// @dev Submits a stored call to a Pot when a program calls it, and keeps what came back, so a test
///      can see a signed cook submitted from inside another.
contract Resubmitter {
    bytes public lastRevert;
    bool public lastOk;
    address public engineSeen;

    function arm(
        bytes calldata call_
    ) external {
        stored = call_;
    }

    bytes internal stored;

    function go() external {
        (bool ok, bytes memory ret) = msg.sender.call(stored);
        lastOk = ok;
        lastRevert = ok ? bytes("") : ret;
        engineSeen = Pot(payable(msg.sender)).inFlightEngine();
    }
}

/// @dev Reverts until flipped, so one signed program can fail and then succeed unchanged.
contract Toggle {
    bool public open;

    function flip() external {
        open = true;
    }

    function check() external view {
        require(open, "closed");
    }
}

/// @dev Submits a signed cook on someone's behalf, as a bundler or multicall contract would.
contract Forwarder {
    function forward(
        address pot,
        bytes calldata data
    ) external payable returns (bool ok, bytes memory ret) {
        (ok, ret) = pot.call{ value: msg.value }(data);
    }
}

/// @title Signed cooks
/// @notice A Private Pot's owner signs a cook off-chain; anyone submits it with {Pot.cookSigned}, and
///         the Pot runs it as it runs the owner's own {Pot.cook} — if and only if the owner signed that
///         engine, program, value, fee ceiling, nonce, deadline and submitter, for that Pot, on that
///         chain. Every program here runs on a stand-in engine, on Pots a real Kitchen minted.
contract PotSignedCookTest is Test {
    event SignedCook(uint256 indexed nonce, address indexed submitter);
    event NoncesInvalidated(uint256 indexed word, uint256 mask);

    bytes32 internal constant COOK_TYPEHASH = keccak256(
        "Cook(address engine,bytes program,uint256 value,uint256 maxExecutionFee,uint256 nonce,uint256 deadline,address submitter)"
    );
    /// @dev `keccak256(abi.encode(uint256(keccak256("sauce.storage.CookNonces")) - 1)) & ~bytes32(uint256(0xff))`.
    bytes32 internal constant COOK_NONCES_LOCATION = 0x08184ababcb38dd115581f50f6ee2ae87aeba9473b07b25b94798bbfbf936b00;
    uint256 internal constant SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;
    bytes32 internal constant SALT = bytes32(uint256(7));

    struct Cook {
        address engine;
        bytes program;
        uint256 value;
        uint256 maxExecutionFee;
        uint256 nonce;
        uint256 deadline;
        address submitter;
    }

    /// @dev `keccak256(abi.encode(uint256(keccak256("sauce.storage.Pot")) - 1)) & ~bytes32(uint256(0xff))`.
    bytes32 internal constant POT_STORAGE_LOCATION = 0x5dcf1afeb37fe4804d4db2aa42e07f76a76c328b0f50beb6b52ea4daec1f5f00;

    uint256 internal ownerKey = 0xA11CE;
    address internal potOwner;
    address internal relayer = makeAddr("relayer");
    address internal stranger = makeAddr("stranger");

    Kitchen internal kitchen;
    address internal engine;
    Pot internal pot;

    function setUp() public {
        potOwner = vm.addr(ownerKey);
        // The test owns the Kitchen (`KitchenFixture` runs in its context), unpriced until a test
        // prices it.
        kitchen = KitchenFixture.deploy(address(new MarkerRouter("A")));
        engine = address(new StubEngine());
        pot = Pot(payable(kitchen.deployPot(potOwner, SALT)));
    }

    // =========================================================================
    //  It runs, for anyone, as the owner's own cook would
    // =========================================================================

    function test_aStrangerRunsTheOwnersSignedCook() public {
        Cook memory c = _cook(_returns(42));
        bytes memory signature = _sign(ownerKey, pot, c);

        vm.expectEmit(true, true, false, true, address(pot));
        emit SignedCook(c.nonce, relayer);
        (bool ok, bytes memory ret) = _submit(relayer, pot, c, signature);

        assertTrue(ok, "a stranger submits the owner's signed cook");
        assertEq(abi.decode(ret, (uint256)), 42, "and gets the engine's output, raw");
    }

    /// @notice A signed cook is held to the same Router rule as {Pot.cook}.
    function test_aSignedCookEndingOnAnUnapprovedRouterReverts() public {
        address unapproved = makeAddr("unapproved Router");
        Cook memory c = _cook(Program.build(Program.sstore(POT_STORAGE_LOCATION, uint160(unapproved))));
        (bool ok, bytes memory ret) = _submit(relayer, pot, c, _sign(ownerKey, pot, c));
        assertFalse(ok, "the signed cook reverted");
        assertEq(ret, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, unapproved));
        assertEq(pot.router(), kitchen.router(), "nothing moved");
    }

    /// @notice A signed cook that ends on a new approved Router answers with the engine's complete
    ///         raw output.
    function test_aRouterChangingSignedCookAnswersWithTheRawOutput() public {
        bytes memory payload = new bytes(100);
        for (uint256 i; i < payload.length; ++i) {
            payload[i] = bytes1(uint8(0xa0 + i));
        }
        address next = address(new MarkerRouter("B"));
        kitchen.setRouter(next);
        Cook memory c = _cook(
            Program.build(
                Program.sstore(POT_STORAGE_LOCATION, uint160(next)), Program.call(address(new Echo()), payload)
            )
        );
        (bool ok, bytes memory ret) = _submit(relayer, pot, c, _sign(ownerKey, pot, c));
        assertTrue(ok, "the signed cook ran");
        assertEq(ret, payload, "the complete raw output");
        assertEq(pot.router(), next);
    }

    /// @notice The digest the Pot checks is `eth_signTypedData_v4`'s for the documented typed data, so
    ///         any wallet signs it as it is.
    function test_theDigestIsTheWalletsTypedData() public {
        Cook memory c = _cook(_returns(1));
        c.value = 3;
        c.maxExecutionFee = 5;
        c.nonce = 513;
        c.submitter = relayer;
        string memory json = string.concat(
            '{"types":{"EIP712Domain":[{"name":"name","type":"string"},{"name":"version","type":"string"},',
            '{"name":"chainId","type":"uint256"},{"name":"verifyingContract","type":"address"}],',
            '"Cook":[{"name":"engine","type":"address"},{"name":"program","type":"bytes"},',
            '{"name":"value","type":"uint256"},{"name":"maxExecutionFee","type":"uint256"},',
            '{"name":"nonce","type":"uint256"},{"name":"deadline","type":"uint256"},',
            '{"name":"submitter","type":"address"}]},"primaryType":"Cook",',
            '"domain":{"name":"Sauce Pot","version":"1","chainId":',
            vm.toString(block.chainid),
            ',"verifyingContract":"',
            vm.toString(address(pot)),
            '"},"message":{"engine":"',
            vm.toString(c.engine),
            '","program":"',
            vm.toString(c.program),
            '","value":3,"maxExecutionFee":5,"nonce":513,"deadline":',
            vm.toString(c.deadline),
            ',"submitter":"',
            vm.toString(relayer),
            '"}}'
        );
        bytes32 walletDigest = vm.eip712HashTypedData(json);
        assertEq(walletDigest, _digest(pot, c), "the test's digest is the wallet's");

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, walletDigest);
        vm.deal(relayer, 3);
        (bool ok,) = _submit(relayer, pot, c, abi.encodePacked(r, s, v));
        assertTrue(ok, "the Pot accepts a signature over the wallet's digest");
    }

    /// @notice `msg.sender` is the submitter and `msg.value` the signed value, as under the owner's own
    ///         cook, where they are the owner and what the owner sent.
    function test_theProgramSeesTheSubmitterAndTheSignedValue() public {
        Cook memory c = _cook(Program.build(Program.read(Do.CALLER)));
        (bool ok, bytes memory ret) = _submit(relayer, pot, c, _sign(ownerKey, pot, c));
        assertTrue(ok);
        assertEq(address(uint160(abi.decode(ret, (uint256)))), relayer, "msg.sender is the submitter");

        c = _cook(Program.build(Program.read(Do.VALUE)));
        c.nonce = 1;
        c.value = 7;
        vm.deal(relayer, 7);
        (ok, ret) = _submit(relayer, pot, c, _sign(ownerKey, pot, c));
        assertTrue(ok);
        assertEq(abi.decode(ret, (uint256)), 7, "msg.value is the signed value");
        assertEq(address(pot).balance, 7, "and it stays in the Pot");
    }

    /// @notice A program run by a signed cook EVALs as one run by `cook` does: the engine is armed in
    ///         flight, and disarmed after.
    function test_evalRunsInsideASignedCook() public {
        Cook memory c = _cook(Program.build(Program.eval(_returns(1337))));
        (bool ok, bytes memory ret) = _submit(relayer, pot, c, _sign(ownerKey, pot, c));
        assertTrue(ok, "EVAL reaches Pot.eval, which answers the armed engine");
        assertEq(abi.decode(ret, (uint256)), 1337);
        assertEq(pot.inFlightEngine(), address(0), "disarmed after");
    }

    /// @notice The owner's own cook is unchanged: the owner or the Pot only, the fee out of `msg.value`.
    function test_theOwnersCookIsUnchanged() public {
        kitchen.setExecutionFee(1 gwei);
        vm.deal(potOwner, 1 ether);
        bytes memory program = _returns(9);

        vm.prank(potOwner);
        (bool ok, bytes memory ret) = address(pot).call{ value: 1 gwei }(abi.encodeCall(Pot.cook, (engine, program)));
        assertTrue(ok);
        assertEq(abi.decode(ret, (uint256)), 9);
        assertEq(address(kitchen).balance, 1 gwei);

        vm.prank(potOwner);
        (ok, ret) = address(pot).call{ value: 1 gwei - 1 }(abi.encodeCall(Pot.cook, (engine, program)));
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Pot.FeeNotPaid.selector, 1 gwei, 1 gwei - 1));

        vm.prank(stranger);
        (ok, ret) = address(pot).call(abi.encodeCall(Pot.cook, (engine, program)));
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Pot.NotOwner.selector));
    }

    // =========================================================================
    //  What the signature binds
    // =========================================================================

    /// @notice Change any field the owner signed, and the signature no longer covers the cook.
    function test_everySignedFieldIsBound() public {
        Cook memory signed = _cook(_returns(5));
        signed.value = 2;
        signed.maxExecutionFee = 1 ether;
        signed.nonce = 11;
        bytes memory signature = _sign(ownerKey, pot, signed);
        vm.deal(relayer, 10);

        Cook memory c = _copy(signed);
        c.engine = address(new StubEngine()); // another engine, with code
        _refused(relayer, pot, c, signature, Pot.BadSignature.selector, "another engine");

        c = _copy(signed);
        c.program[c.program.length - 1] ^= 0x01;
        _refused(relayer, pot, c, signature, Pot.BadSignature.selector, "a program byte");

        c = _copy(signed);
        c.program = bytes.concat(c.program, abi.encode(uint256(1)));
        _refused(relayer, pot, c, signature, Pot.BadSignature.selector, "an appended argument");

        c = _copy(signed);
        c.value = 3;
        _refused(relayer, pot, c, signature, Pot.BadSignature.selector, "another msg.value");

        c = _copy(signed);
        c.maxExecutionFee += 1;
        _refused(relayer, pot, c, signature, Pot.BadSignature.selector, "the fee ceiling");

        c = _copy(signed);
        c.nonce += 1;
        _refused(relayer, pot, c, signature, Pot.BadSignature.selector, "the nonce");

        c = _copy(signed);
        c.deadline += 1;
        _refused(relayer, pot, c, signature, Pot.BadSignature.selector, "the deadline");

        c = _copy(signed);
        c.submitter = relayer; // the caller, so it passes the submitter check and reaches the signature
        _refused(relayer, pot, c, signature, Pot.BadSignature.selector, "the submitter");

        (bool ok,) = _submit(relayer, pot, signed, signature);
        assertTrue(ok, "and the cook as signed still runs");
    }

    function test_anotherSignerIsRefused() public {
        Cook memory c = _cook(_returns(1));
        _refused(relayer, pot, c, _sign(0xB0B, pot, c), Pot.BadSignature.selector, "not the owner");
    }

    /// @notice A signature for one of the owner's Pots does not run on another.
    function test_aSignatureForAnotherPotIsRefused() public {
        Pot other = Pot(payable(kitchen.deployPot(potOwner, bytes32(uint256(8)))));
        Cook memory c = _cook(_returns(1));
        _refused(relayer, other, c, _sign(ownerKey, pot, c), Pot.BadSignature.selector, "another Pot");
    }

    /// @notice The domain carries the chain: a signature for another chain is refused here, and on a
    ///         chain whose id changed after the Pot was minted (a fork), no signature runs.
    function test_aSignatureForAnotherChainIsRefused() public {
        Cook memory c = _cook(_returns(1));
        // A literal, not `block.chainid`: the optimizer may read that again after `vm.chainId`.
        uint256 here = 31_337;
        vm.chainId(here);

        vm.chainId(here + 1);
        bytes memory forOther = _sign(ownerKey, pot, c);
        vm.chainId(here);
        _refused(relayer, pot, c, forOther, Pot.BadSignature.selector, "signed for another chain");

        bytes memory forHere = _sign(ownerKey, pot, c);
        vm.chainId(here + 1);
        _refused(relayer, pot, c, forHere, Pot.BadSignature.selector, "this chain's, on a fork");
        _refused(relayer, pot, c, forOther, Pot.BadSignature.selector, "the fork's own, on the fork");

        vm.chainId(here);
        (bool ok,) = _submit(relayer, pot, c, forHere);
        assertTrue(ok);
    }

    /// @notice Only the canonical 65-byte form recovers: the high-`s` twin, which the ecrecover
    ///         precompile itself accepts, a `v` other than 27 or 28, `r` = 0, and other lengths are
    ///         refused for an owner with no code.
    function test_onlyACanonicalSignatureRecovers() public {
        Cook memory c = _cook(_returns(1));
        bytes32 digest = _digest(pot, c);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, digest);

        bytes32 twinS = bytes32(SECP256K1_N - uint256(s));
        uint8 twinV = v == 27 ? 28 : 27;
        assertEq(ecrecover(digest, twinV, r, twinS), potOwner, "the precompile recovers the owner from the twin");
        _refused(relayer, pot, c, abi.encodePacked(r, twinS, twinV), Pot.BadSignature.selector, "high s");
        _refused(relayer, pot, c, abi.encodePacked(r, s, v - 27), Pot.BadSignature.selector, "v 0/1");
        _refused(relayer, pot, c, abi.encodePacked(bytes32(0), s, v), Pot.BadSignature.selector, "r = 0");
        _refused(relayer, pot, c, abi.encodePacked(r, s), Pot.BadSignature.selector, "64 bytes");
        _refused(relayer, pot, c, abi.encodePacked(r, s, v, uint8(0)), Pot.BadSignature.selector, "66 bytes");
        _refused(relayer, pot, c, "", Pot.BadSignature.selector, "none");

        (bool ok,) = _submit(relayer, pot, c, abi.encodePacked(r, s, v));
        assertTrue(ok, "the canonical one runs");
    }

    // =========================================================================
    //  Who may submit, and until when
    // =========================================================================

    function test_aBoundSubmitterIsTheOnlyOne() public {
        Cook memory c = _cook(_returns(1));
        c.submitter = relayer;
        bytes memory signature = _sign(ownerKey, pot, c);

        _refused(stranger, pot, c, signature, Pot.WrongSubmitter.selector, "a stranger");
        _refused(potOwner, pot, c, signature, Pot.WrongSubmitter.selector, "even the owner");
        (bool ok,) = _submit(relayer, pot, c, signature);
        assertTrue(ok, "the bound submitter");
    }

    /// @notice The submitter is the Pot's immediate caller: through a forwarding contract, that
    ///         contract.
    function test_theSubmitterIsTheImmediateCaller() public {
        Forwarder forwarder = new Forwarder();
        Cook memory c = _cook(_returns(1));
        c.submitter = relayer;
        bytes memory data = _calldata(c, _sign(ownerKey, pot, c));

        vm.prank(relayer);
        (bool ok, bytes memory ret) = forwarder.forward(address(pot), data);
        assertFalse(ok, "the relayer's signature, forwarded");
        assertEq(ret, abi.encodeWithSelector(Pot.WrongSubmitter.selector));

        c.submitter = address(forwarder);
        data = _calldata(c, _sign(ownerKey, pot, c));
        vm.prank(relayer);
        (ok,) = forwarder.forward(address(pot), data);
        assertTrue(ok, "bound to the forwarder");
    }

    function test_theDeadlineIsInclusive() public {
        Cook memory c = _cook(_returns(1));
        c.deadline = block.timestamp + 100;
        bytes memory signature = _sign(ownerKey, pot, c);

        vm.warp(c.deadline + 1);
        _refused(relayer, pot, c, signature, Pot.Expired.selector, "a second late");
        vm.warp(c.deadline);
        (bool ok,) = _submit(relayer, pot, c, signature);
        assertTrue(ok, "at the deadline");
    }

    // =========================================================================
    //  Each nonce once
    // =========================================================================

    function test_aSignedCookRunsOnce() public {
        Cook memory c = _cook(_returns(1));
        bytes memory signature = _sign(ownerKey, pot, c);
        (bool ok,) = _submit(relayer, pot, c, signature);
        assertTrue(ok);
        _refused(relayer, pot, c, signature, Pot.NonceUsed.selector, "again");
        _refused(stranger, pot, c, signature, Pot.NonceUsed.selector, "by anyone");
    }

    /// @notice Nonces are unordered: any order, any word, each once.
    function test_noncesRunInAnyOrder() public {
        uint256[6] memory nonces = [uint256(300), 5, 256, 255, 0, 2 ** 200 + 17];
        for (uint256 i; i < nonces.length; ++i) {
            Cook memory c = _cook(_returns(i));
            c.nonce = nonces[i];
            (bool ok,) = _submit(relayer, pot, c, _sign(ownerKey, pot, c));
            assertTrue(ok, "each nonce once, in any order");
        }
        for (uint256 i; i < nonces.length; ++i) {
            Cook memory c = _cook(_returns(i));
            c.nonce = nonces[i];
            _refused(relayer, pot, c, _sign(ownerKey, pot, c), Pot.NonceUsed.selector, "spent");
        }
        assertEq(_bitmap(pot, 1), (1 << 44) | 1, "word 1 holds 300 and 256");
        assertEq(_bitmap(pot, 0), (1 << 255) | (1 << 5) | 1, "word 0 holds 255, 5 and 0");
        assertEq(_bitmap(pot, (2 ** 200 + 17) >> 8), 1 << 17);
    }

    /// @notice All or nothing: a program that fails reverts the whole call, its nonce stays unused and
    ///         no fee is paid, and the same signature runs once the program can succeed.
    function test_aFailedSignedCookSpendsNothing() public {
        kitchen.setExecutionFee(1 gwei);
        vm.deal(address(pot), 1 ether);
        Toggle toggle = new Toggle();
        Cook memory c = _cook(_calls(address(toggle), abi.encodeCall(Toggle.check, ())));
        c.nonce = 77;
        bytes memory signature = _sign(ownerKey, pot, c);

        (bool ok,) = _submit(relayer, pot, c, signature);
        assertFalse(ok, "the program fails");
        assertEq(_bitmap(pot, 0), 0, "the nonce is unused");
        assertEq(address(kitchen).balance, 0, "no fee was paid");
        assertEq(address(pot).balance, 1 ether);

        toggle.flip();
        (ok,) = _submit(relayer, pot, c, signature);
        assertTrue(ok, "the same signature, once the program can succeed");
        assertEq(address(kitchen).balance, 1 gwei);
        assertEq(_bitmap(pot, 0), 1 << 77);
    }

    /// @notice The nonce is spent before the program runs, so the program — or anything it calls — cannot
    ///         submit the same signature again within it. A different signed cook nests, and leaves the
    ///         outer one's engine armed.
    function test_aProgramCannotResubmitItsOwnSignature() public {
        Resubmitter resubmitter = new Resubmitter();
        Cook memory outer = _cook(_calls(address(resubmitter), abi.encodeCall(Resubmitter.go, ())));
        bytes memory outerSignature = _sign(ownerKey, pot, outer);
        resubmitter.arm(_calldata(outer, outerSignature));

        (bool ok,) = _submit(relayer, pot, outer, outerSignature);
        assertTrue(ok, "the outer cook runs");
        assertFalse(resubmitter.lastOk(), "its own signature, resubmitted from inside it");
        assertEq(resubmitter.lastRevert(), abi.encodeWithSelector(Pot.NonceUsed.selector));

        Cook memory nested = _cook(_returns(3));
        nested.nonce = 1;
        resubmitter.arm(_calldata(nested, _sign(ownerKey, pot, nested)));
        outer.nonce = 2;
        (ok,) = _submit(relayer, pot, outer, _sign(ownerKey, pot, outer));
        assertTrue(ok);
        assertTrue(resubmitter.lastOk(), "another signed cook nests");
        assertEq(resubmitter.engineSeen(), engine, "and leaves the outer one's engine armed");
        assertEq(pot.inFlightEngine(), address(0));
    }

    // =========================================================================
    //  Cancelling
    // =========================================================================

    function test_theOwnerCancels() public {
        Cook memory c = _cook(_returns(1));
        c.nonce = 7;
        bytes memory signature = _sign(ownerKey, pot, c);

        vm.expectEmit(true, false, false, true, address(pot));
        emit NoncesInvalidated(0, 1 << 7);
        vm.prank(potOwner);
        pot.invalidateNonces(0, 1 << 7);

        _refused(relayer, pot, c, signature, Pot.NonceUsed.selector, "cancelled");
    }

    function test_aStrangerCannotCancel() public {
        vm.prank(stranger);
        vm.expectRevert(Pot.NotOwner.selector);
        pot.invalidateNonces(0, type(uint256).max);
    }

    /// @notice A cook — the owner's, or a signed one a relayer submits — cancels others: gasless
    ///         cancellation.
    function test_aCookCancels() public {
        Cook memory target = _cook(_returns(1));
        target.nonce = 9;
        bytes memory targetSignature = _sign(ownerKey, pot, target);

        Cook memory canceller = _cook(_calls(address(pot), abi.encodeCall(Pot.invalidateNonces, (0, 1 << 9))));
        canceller.nonce = 10;
        (bool ok,) = _submit(relayer, pot, canceller, _sign(ownerKey, pot, canceller));
        assertTrue(ok, "a signed cook cancels another");
        _refused(relayer, pot, target, targetSignature, Pot.NonceUsed.selector, "cancelled");

        // Built first: the program builder makes calls of its own, which a prank would go to.
        bytes memory program = _calls(address(pot), abi.encodeCall(Pot.invalidateNonces, (4, 6)));
        vm.prank(potOwner);
        (ok,) = address(pot).call(abi.encodeCall(Pot.cook, (engine, program)));
        assertTrue(ok);
        assertEq(_bitmap(pot, 4), 6, "and so does the owner's own cook");
    }

    // =========================================================================
    //  The Kitchen's fee
    // =========================================================================

    /// @notice The fee comes out of the Pot's balance, once, and the relayer sends nothing.
    function test_theFeeComesOutOfThePot() public {
        kitchen.setExecutionFee(1 gwei);
        vm.deal(address(pot), 1 ether);
        Cook memory c = _cook(_returns(1));
        c.maxExecutionFee = 1 gwei;
        (bool ok,) = _submit(relayer, pot, c, _sign(ownerKey, pot, c));
        assertTrue(ok);
        assertEq(address(kitchen).balance, 1 gwei, "charged once");
        assertEq(address(pot).balance, 1 ether - 1 gwei, "from the Pot");
    }

    /// @notice A fee above the owner's ceiling is refused, whatever the Pot holds, so raising the fee
    ///         after signing cannot charge more than was signed for.
    function test_aFeeAboveTheCeilingIsRefused() public {
        vm.deal(address(pot), 1 ether);
        Cook memory c = _cook(_returns(1));
        c.maxExecutionFee = 1 gwei;
        bytes memory signature = _sign(ownerKey, pot, c);

        kitchen.setExecutionFee(1 gwei + 1);
        (bool ok, bytes memory ret) = _submit(relayer, pot, c, signature);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Pot.FeeNotPaid.selector, 1 gwei + 1, 1 gwei), "the fee and the ceiling");

        kitchen.setExecutionFee(1 gwei);
        (ok,) = _submit(relayer, pot, c, signature);
        assertTrue(ok, "at the ceiling");
    }

    /// @notice A Pot short of the fee is refused, unless the signed value brings it.
    function test_aPotShortOfTheFeeIsRefusedUnlessTheValueBringsIt() public {
        kitchen.setExecutionFee(1 gwei);
        Cook memory c = _cook(_returns(1));
        (bool ok, bytes memory ret) = _submit(relayer, pot, c, _sign(ownerKey, pot, c));
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Pot.FeeNotPaid.selector, 1 gwei, 0), "the fee and the balance");

        c.value = 1 gwei;
        vm.deal(relayer, 1 gwei);
        (ok,) = _submit(relayer, pot, c, _sign(ownerKey, pot, c));
        assertTrue(ok, "the value covers it");
        assertEq(address(kitchen).balance, 1 gwei);
        assertEq(address(pot).balance, 0);
    }

    function test_anUnpricedKitchenChargesNothing() public {
        vm.deal(address(pot), 1 ether);
        Cook memory c = _cook(_returns(1));
        c.maxExecutionFee = 0;
        (bool ok,) = _submit(relayer, pot, c, _sign(ownerKey, pot, c));
        assertTrue(ok);
        assertEq(address(pot).balance, 1 ether);
    }

    /// @notice A relayer pays the gas for an owner who holds nothing outside the Pot; the Pot pays the
    ///         fee, and the program pays the relayer in a token.
    function test_aRelayerPaysTheGasAndTheProgramPaysTheRelayer() public {
        kitchen.setExecutionFee(1 gwei);
        ERC20Mock token = new ERC20Mock();
        token.mint(address(pot), 1000);
        vm.deal(address(pot), 1 gwei);
        address recipient = makeAddr("recipient");
        assertEq(potOwner.balance, 0, "the owner holds no native coin");

        Cook memory c = _cook(
            Program.build(
                Program.call(address(token), abi.encodeCall(IERC20.transfer, (recipient, 900))),
                Program.callWithCaller(address(token), abi.encodePacked(IERC20.transfer.selector), 100)
            )
        );
        c.maxExecutionFee = 1 gwei;
        (bool ok,) = _submit(relayer, pot, c, _sign(ownerKey, pot, c));

        assertTrue(ok);
        assertEq(token.balanceOf(recipient), 900);
        assertEq(token.balanceOf(relayer), 100, "the submitter is paid");
        assertEq(address(kitchen).balance, 1 gwei, "the Pot paid the fee");
        assertEq(potOwner.balance, 0);
    }

    // =========================================================================
    //  Pots that take none
    // =========================================================================

    /// @notice Fixing the Router settles whether {Pot.upgradeRouter} may run, not whether anyone signed.
    ///         A fixed Private Pot has an owner, so it takes that owner's signed cooks — and it has to
    ///         take them here or never: `routerFixed` is in the CREATE2 salt, so an owner refused one
    ///         cannot re-mint without it at the same address.
    function test_aFixedRouterPrivatePotTakesTheOwnersSignedCook() public {
        Pot pinned = Pot(payable(kitchen.deployPot(potOwner, SALT, true)));
        Cook memory c = _cook(_returns(9));

        (bool ok, bytes memory ret) = _submit(relayer, pinned, c, _sign(ownerKey, pinned, c));

        assertTrue(ok, "a fixed-Router Private Pot runs its owner's signed cook");
        assertEq(abi.decode(ret, (uint256)), 9, "and answers with the engine's output");
    }

    /// @notice A Shared Pot has no owner to sign, and anyone may cook it directly.
    function test_aSharedPotTakesNoSignedCook() public {
        Pot shared = Pot(payable(kitchen.deploySharedPot(SALT)));
        Cook memory c = _cook(_returns(1));
        _refused(relayer, shared, c, _sign(ownerKey, shared, c), Pot.NotOwner.selector, "shared");
    }

    /// @notice The owner gate is what refuses, not the signature check — which on an owner-less Pot
    ///         would ACCEPT this. A failed `ecrecover` returns nothing, leaving the zeroed scratch word
    ///         the recovered address is compared against, and `address(0)` is the owner. So the gate
    ///         has to state the condition rather than inherit it from a fixed Router.
    function test_aSharedPotRefusesASignatureThatTheCheckAloneWouldAccept() public {
        Pot shared = Pot(payable(kitchen.deploySharedPot(SALT)));
        Cook memory c = _cook(_returns(1));
        // Canonical v, s below the halfway point, r = 0: `ecrecover` fails and writes no output.
        bytes memory unrecoverable = abi.encodePacked(bytes32(0), bytes32(0), uint8(27));

        _refused(relayer, shared, c, unrecoverable, Pot.NotOwner.selector, "unrecoverable on a shared Pot");
    }

    /// @notice A Shared Pot cancels nothing either. It spends no nonce, and {Pot.invalidateNonces}
    ///         admits the Pot itself — which any cooked program reaches with a call to its own address
    ///         — so without the owner gate a program could emit a cancellation no owner authorised.
    function test_aSharedPotInvalidatesNoNonces() public {
        Pot shared = Pot(payable(kitchen.deploySharedPot(SALT)));

        vm.prank(address(shared));
        (bool ok, bytes memory ret) = address(shared).call(abi.encodeCall(Pot.invalidateNonces, (0, 1)));

        assertFalse(ok, "a Shared Pot invalidates no nonces, not even for itself");
        assertEq(ret, abi.encodeWithSelector(Pot.NotOwner.selector), "shared invalidateNonces");
    }

    /// @notice An engine the owner signed must have code, as `cook` requires; so must the program be
    ///         non-empty.
    function test_theSignedEngineAndProgramAreCheckedAsCookChecksThem() public {
        Cook memory c = _cook(_returns(1));
        c.engine = makeAddr("no code");
        _refused(relayer, pot, c, _sign(ownerKey, pot, c), Pot.EngineHasNoCode.selector, "no code");

        c = _cook("");
        _refused(relayer, pot, c, _sign(ownerKey, pot, c), Pot.EmptyProgram.selector, "empty");
    }

    // =========================================================================
    //  Owners with code
    // =========================================================================

    /// @notice A contract wallet owns a Pot: its ERC-1271 answer is the signature, of any length.
    function test_aContractWalletSignsThroughERC1271() public {
        uint256 firstKey = 0x1111;
        uint256 secondKey = 0x2222;
        TwoOfTwoWallet wallet = new TwoOfTwoWallet(vm.addr(firstKey), vm.addr(secondKey));
        Pot walletPot = Pot(payable(kitchen.deployPot(address(wallet), SALT)));
        Cook memory c = _cook(_returns(4));
        bytes32 digest = _digest(walletPot, c);

        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(firstKey, digest);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(secondKey, digest);
        _refused(relayer, walletPot, c, abi.encodePacked(r1, s1, v1), Pot.BadSignature.selector, "one owner");
        (bool ok, bytes memory ret) = _submit(relayer, walletPot, c, abi.encodePacked(r1, s1, v1, r2, s2, v2));
        assertTrue(ok, "both owners, 130 bytes");
        assertEq(abi.decode(ret, (uint256)), 4);
    }

    /// @notice Only the magic value, in a whole word, passes: not another value, not four bytes, not a
    ///         revert carrying it, and not an owner that echoes its calldata.
    function test_onlyAWholeWordMagicValuePasses() public {
        address[4] memory owners = [
            address(new WrongMagicWallet()),
            address(new ShortAnswerWallet()),
            address(new RevertingWallet()),
            address(new EchoWallet())
        ];
        for (uint256 i; i < owners.length; ++i) {
            Pot p = Pot(payable(kitchen.deployPot(owners[i], SALT)));
            Cook memory c = _cook(_returns(1));
            _refused(relayer, p, c, abi.encode(uint256(1)), Pot.BadSignature.selector, "not magic");
        }
    }

    /// @notice An EIP-7702 account signs with its own key whatever its delegate implements — here one
    ///         with no ERC-1271 at all, which a check by code size alone would send to its delegate.
    function test_anEIP7702AccountSignsWithItsOwnKey() public {
        vm.signAndAttachDelegation(address(new PlainDelegate()), ownerKey);
        assertGt(potOwner.code.length, 0, "the owner has a delegation");
        Cook memory c = _cook(_returns(6));
        (bool ok, bytes memory ret) = _submit(relayer, pot, c, _sign(ownerKey, pot, c));
        assertTrue(ok, "its key");
        assertEq(abi.decode(ret, (uint256)), 6);
    }

    /// @notice And through its delegate's ERC-1271 when the delegate answers for it: a session key.
    function test_anEIP7702AccountSignsThroughItsDelegate() public {
        uint256 sessionKey = 0x5E55;
        vm.signAndAttachDelegation(address(new SessionKeyDelegate(vm.addr(sessionKey))), ownerKey);
        Cook memory c = _cook(_returns(8));
        (bool ok,) = _submit(relayer, pot, c, _sign(sessionKey, pot, c));
        assertTrue(ok, "the session key, through the delegate");
        c.nonce = 1;
        _refused(relayer, pot, c, _sign(0xBAD, pot, c), Pot.BadSignature.selector, "another key");
    }

    // =========================================================================
    //  Storage
    // =========================================================================

    /// @notice The bitmap is where the documentation says, in its own ERC-7201 namespace.
    function test_theBitmapIsInItsNamespace() public {
        assertEq(
            COOK_NONCES_LOCATION,
            keccak256(abi.encode(uint256(keccak256("sauce.storage.CookNonces")) - 1)) & ~bytes32(uint256(0xff))
        );
        vm.prank(potOwner);
        pot.invalidateNonces(12, 0xf0);
        vm.prank(potOwner);
        pot.invalidateNonces(12, 0x0f);
        assertEq(_bitmap(pot, 12), 0xff, "bits are only ever set");
    }

    // =========================================================================
    //  Helpers
    // =========================================================================

    function _cook(
        bytes memory program
    ) internal view returns (Cook memory c) {
        c.engine = engine;
        c.program = program;
        c.maxExecutionFee = 1 ether;
        c.deadline = block.timestamp + 1 hours;
    }

    function _copy(
        Cook memory c
    ) internal pure returns (Cook memory) {
        return Cook(c.engine, bytes.concat(c.program), c.value, c.maxExecutionFee, c.nonce, c.deadline, c.submitter);
    }

    function _digest(
        Pot p,
        Cook memory c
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
        bytes32 structHash = keccak256(
            abi.encode(
                COOK_TYPEHASH,
                c.engine,
                keccak256(c.program),
                c.value,
                c.maxExecutionFee,
                c.nonce,
                c.deadline,
                c.submitter
            )
        );
        return keccak256(abi.encodePacked(hex"1901", domain, structHash));
    }

    function _sign(
        uint256 key,
        Pot p,
        Cook memory c
    ) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, _digest(p, c));
        return abi.encodePacked(r, s, v);
    }

    function _calldata(
        Cook memory c,
        bytes memory signature
    ) internal pure returns (bytes memory) {
        return abi.encodeCall(
            Pot.cookSigned, (c.engine, c.program, c.maxExecutionFee, c.nonce, c.deadline, c.submitter, signature)
        );
    }

    /// @dev A raw call: the output is the engine's, unwrapped.
    function _submit(
        address from,
        Pot p,
        Cook memory c,
        bytes memory signature
    ) internal returns (bool ok, bytes memory ret) {
        vm.prank(from);
        (ok, ret) = address(p).call{ value: c.value }(_calldata(c, signature));
    }

    function _refused(
        address from,
        Pot p,
        Cook memory c,
        bytes memory signature,
        bytes4 error,
        string memory what
    ) internal {
        (bool ok, bytes memory ret) = _submit(from, p, c, signature);
        assertFalse(ok, what);
        assertEq(ret, abi.encodeWithSelector(error), what);
    }

    function _bitmap(
        Pot p,
        uint256 word
    ) internal view returns (uint256) {
        return uint256(vm.load(address(p), keccak256(abi.encode(word, COOK_NONCES_LOCATION))));
    }

    function _returns(
        uint256 value
    ) internal pure returns (bytes memory) {
        return Program.build(Program.word(value));
    }

    function _calls(
        address target,
        bytes memory data
    ) internal pure returns (bytes memory) {
        return Program.build(Program.call(target, data));
    }
}
