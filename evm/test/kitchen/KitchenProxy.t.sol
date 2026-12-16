// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {
    Ownable2StepUpgradeable
} from "../../lib/openzeppelin-contracts-upgradeable/contracts/access/Ownable2StepUpgradeable.sol";
import {
    OwnableUpgradeable
} from "../../lib/openzeppelin-contracts-upgradeable/contracts/access/OwnableUpgradeable.sol";
import { Kitchen } from "../../src/Kitchen.sol";
import { KitchenProxy } from "../../src/KitchenProxy.sol";
import { Pot } from "../../src/Pot.sol";
import { IKitchenDeployer } from "../../src/interfaces/IKitchenDeployer.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Program, StubEngine } from "../helpers/StubEngine.sol";
import { ERC1967Utils } from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import { Initializable } from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import { UUPSUpgradeable } from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import { Create2 } from "@openzeppelin/contracts/utils/Create2.sol";
import "forge-std/Test.sol";

contract NonUUPSImplementation { }

contract WrongUUIDImplementation {
    function proxiableUUID() external pure returns (bytes32) {
        return bytes32(uint256(1));
    }
}

/// @dev A Pot whose bytecode differs from {Pot}'s and whose behaviour does not: the stand-in for an
///      edit to `Pot.sol`, or anything else that recompiles it (a remapping, a compiler setting).
contract AlteredPot is Pot {
    constructor(
        address kitchen_,
        address owner_,
        bytes32 salt_,
        address router_
    ) Pot(kitchen_, owner_, salt_, false, router_, router_) { }

    function altered() external pure returns (bool) {
        return true;
    }
}

/// @dev A test-only upgrade candidate that constructs changed Pot code through the same CREATE3
///      helper. It preserves shared ownership, fee and Router storage.
contract AlteredPotKitchen is IKitchenDeployer, Ownable2StepUpgradeable, UUPSUpgradeable {
    bytes32 public immutable potInitCodeHash;

    constructor() {
        _disableInitializers();
        potInitCodeHash = keccak256(type(AlteredPot).creationCode);
    }

    function router() external view returns (address current) {
        assembly {
            current := sload(add(0x5384a20a2274531eff1a9d6e0fd4a21c7fd0f38287b942efdb9af2a20efe5a00, 1))
        }
    }

    function executionFee() external view returns (uint256 fee) {
        assembly {
            fee := sload(0x5384a20a2274531eff1a9d6e0fd4a21c7fd0f38287b942efdb9af2a20efe5a00)
        }
    }

    function deployPot(
        address potOwner,
        bytes32 salt
    ) external returns (address pot) {
        bytes32 deploymentSalt = keccak256(abi.encode(potOwner, salt));
        address helper = Create2.deploy(0, deploymentSalt, hex"67363d3d37363d34f03d5260086018f3");
        pot = address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", helper, hex"01")))));
        (bool success,) = helper.call(
            abi.encodePacked(type(AlteredPot).creationCode, abi.encode(address(this), potOwner, salt, this.router()))
        );
        require(success && pot.code.length != 0, "altered Pot creation failed");
    }

    function _authorizeUpgrade(
        address
    ) internal override onlyOwner { }
}

/// @notice Authorization, initialization and CREATE2 invariants across Kitchen UUPS upgrades.
contract KitchenProxyTest is Test {
    address internal router = makeAddr("router");
    address internal operator = makeAddr("operator");
    address internal potOwner = makeAddr("potOwner");
    bytes32 internal salt = bytes32(uint256(7));

    Kitchen internal implementation;
    Kitchen internal kitchen;

    function setUp() public {
        implementation = KitchenFixture.implementation();
        kitchen = Kitchen(payable(new KitchenProxy(address(implementation), operator, 1 gwei)));
        // `setRouter` refuses a codeless Router. These suites never reach a Pot's fallback, so any
        // code will do.
        vm.etch(router, KitchenFixture.DECLINING_ROUTER);
        vm.prank(operator);
        kitchen.setRouter(router);
    }

    /// @notice A bare implementation can never carry a fee: `_disableInitializers` in its
    ///         constructor means `initialize` cannot run on it, so its own `executionFee` is
    ///         permanently 0 and `setExecutionFee` has no owner to authorize.
    /// @dev A trap for whoever writes the next fee test. A fixture built with `KitchenFixture.implementation()`
    ///      rather than through a proxy is un-priceable, so an assertion about fee behaviour
    ///      written against one passes no matter what `_chargeFee` does. Since the Router moved into
    ///      proxy storage it cannot mint a Pot either — its Router is zero and a Pot refuses that —
    ///      which is why the suites build through `test/helpers/KitchenFixture.sol`.
    function test_aBareImplementationCannotBePriced() public {
        assertEq(implementation.executionFee(), 0, "an implementation's own fee storage is never written");

        vm.expectRevert(abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, address(this)));
        implementation.setExecutionFee(1 gwei);

        vm.expectRevert(Initializable.InvalidInitialization.selector);
        implementation.initialize(operator, 1 gwei);

        assertEq(implementation.router(), address(0), "nor a Router");
        vm.expectRevert(Pot.RouterUnset.selector);
        implementation.deployPot(potOwner, salt);
    }

    function test_constructorInitializesOwnerWithoutProxyAdmin() public view {
        assertEq(kitchen.owner(), operator);
        assertEq(vm.load(address(kitchen), ERC1967Utils.ADMIN_SLOT), bytes32(0));
        assertEq(vm.getNonce(address(kitchen)), 1, "construction must not create a ProxyAdmin");
        assertEq(kitchen.router(), router);
        assertEq(implementation.owner(), address(0));
    }

    function test_zeroOwnerCannotDeployProxy() public {
        vm.expectRevert(abi.encodeWithSelector(OwnableUpgradeable.OwnableInvalidOwner.selector, address(0)));
        new KitchenProxy(address(implementation), address(0), 1 gwei);
    }

    function test_zeroInitialFeeCannotDeployProxy() public {
        vm.expectRevert(Kitchen.ZeroInitialExecutionFee.selector);
        new KitchenProxy(address(implementation), operator, 0);
    }

    function testFuzz_initialFeeIsQuotedExactly(
        uint256 initialFee
    ) public {
        vm.assume(initialFee > 0);
        Kitchen quoted = Kitchen(payable(new KitchenProxy(address(implementation), operator, initialFee)));
        vm.prank(makeAddr("integrator"));
        assertEq(quoted.executionFee(), initialFee);
    }

    function test_quoteTracksFeeUpdatesAndBoundsPayment() public {
        address integrator = makeAddr("integrator");
        vm.prank(integrator);
        uint256 staleQuote = kitchen.executionFee();
        assertEq(staleQuote, 1 gwei);

        Pot pot = Pot(payable(kitchen.deployPot(potOwner, salt)));
        address engine = makeAddr("noopEngine");
        vm.etch(engine, hex"00");
        vm.deal(potOwner, 10 gwei);

        vm.prank(operator);
        kitchen.setExecutionFee(2 gwei);
        vm.prank(potOwner);
        vm.expectRevert(abi.encodeWithSelector(Pot.FeeNotPaid.selector, 2 gwei, staleQuote));
        pot.cook{ value: staleQuote }(engine, hex"00");
        assertEq(address(kitchen).balance, 0);
        assertEq(address(pot).balance, 0);

        vm.prank(integrator);
        uint256 currentQuote = kitchen.executionFee();
        assertEq(currentQuote, 2 gwei);
        vm.prank(potOwner);
        // Pot.cook returns raw engine bytes; the caller must not ABI-decode them.
        (bool ok,) = address(pot).call{ value: currentQuote }(abi.encodeCall(Pot.cook, (engine, hex"00")));
        assertTrue(ok);
        assertEq(address(kitchen).balance, currentQuote);
        assertEq(address(pot).balance, 0);

        vm.prank(operator);
        kitchen.setExecutionFee(0);
        vm.prank(integrator);
        assertEq(kitchen.executionFee(), 0, "only initialization requires a positive fee");
    }

    function test_implementationInitializationIsDisabled() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        implementation.initialize(operator, 1 gwei);
        vm.prank(operator);
        vm.expectRevert(_unauthorized(operator));
        implementation.transferOwnership(potOwner);
    }

    function test_proxyCannotBeInitializedAgain() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        kitchen.initialize(potOwner, 1 gwei);
        vm.prank(operator);
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        kitchen.initialize(potOwner, 1 gwei);
        assertEq(kitchen.owner(), operator);
    }

    function test_potDerivesFromProxyRatherThanImplementation() public view {
        assertEq(_implementation(), address(implementation));
        assertNotEq(kitchen.predictPot(potOwner, salt), implementation.predictPot(potOwner, salt));
    }

    function test_deployPotLandsAtThePrediction() public {
        address predicted = kitchen.predictPot(potOwner, salt);
        address deployed = kitchen.deployPot(potOwner, salt);
        assertEq(deployed, predicted);
        assertGt(predicted.code.length, 0);
        assertEq(Pot(payable(deployed)).owner(), potOwner);
    }

    function test_upgradePreservesOwnershipAndInitialization() public {
        Kitchen next = KitchenFixture.implementation();
        vm.prank(operator);
        kitchen.upgradeToAndCall(address(next), "");
        assertEq(_implementation(), address(next));
        assertEq(kitchen.owner(), operator);
        assertEq(next.owner(), address(0), "implementation storage is independent");
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        kitchen.initialize(potOwner, 1 gwei);
    }

    /// The flat execution fee is ERC-7201 namespaced state in the proxy — gate state ({Pot.cook}
    /// reads it and remits it), not implementation state — so a UUPS upgrade must preserve it.
    function test_upgradePreservesTheExecutionFee() public {
        vm.prank(operator);
        kitchen.setExecutionFee(0.01 ether);
        assertEq(kitchen.executionFee(), 0.01 ether);

        Kitchen next = KitchenFixture.implementation();
        vm.prank(operator);
        kitchen.upgradeToAndCall(address(next), "");

        assertEq(kitchen.executionFee(), 0.01 ether, "fee must survive the upgrade");
    }

    /// Only the owner sets the fee, and that authority follows the two-step ownership transfer: the
    /// nominee cannot set it until it accepts, and the old owner loses the power once it does.
    function test_feeAuthorityFollowsTwoStepOwnership() public {
        address nextOwner = makeAddr("nextOwner");

        // A stranger can never set the fee.
        vm.prank(potOwner);
        vm.expectRevert(_unauthorized(potOwner));
        kitchen.setExecutionFee(1);

        vm.prank(operator);
        kitchen.transferOwnership(nextOwner);
        // Authority has NOT moved until the nominee accepts.
        vm.prank(nextOwner);
        vm.expectRevert(_unauthorized(nextOwner));
        kitchen.setExecutionFee(1);

        vm.prank(nextOwner);
        kitchen.acceptOwnership();

        // Now the new owner controls the fee; the old owner does not.
        vm.prank(nextOwner);
        kitchen.setExecutionFee(2);
        assertEq(kitchen.executionFee(), 2);
        vm.prank(operator);
        vm.expectRevert(_unauthorized(operator));
        kitchen.setExecutionFee(3);
    }

    function test_ownershipTransferMovesUpgradeAuthority() public {
        address nextOwner = makeAddr("nextOwner");
        // Two-step: the transfer only nominates a pending owner; authority does not move until the
        // nominee accepts, so a mistyped address cannot capture the one contract that can never move.
        vm.prank(operator);
        kitchen.transferOwnership(nextOwner);
        assertEq(kitchen.owner(), operator, "authority stays with the operator until the transfer is accepted");
        assertEq(kitchen.pendingOwner(), nextOwner);
        vm.prank(nextOwner);
        kitchen.acceptOwnership();
        assertEq(kitchen.owner(), nextOwner);
        Kitchen next = KitchenFixture.implementation();
        vm.prank(operator);
        vm.expectRevert(_unauthorized(operator));
        kitchen.upgradeToAndCall(address(next), "");
        vm.prank(nextOwner);
        kitchen.upgradeToAndCall(address(next), "");
        assertEq(kitchen.owner(), nextOwner);
        assertEq(_implementation(), address(next));
    }

    function test_onlyOwnerCanTransferOwnership() public {
        vm.prank(potOwner);
        vm.expectRevert(_unauthorized(potOwner));
        kitchen.transferOwnership(potOwner);
        assertEq(kitchen.owner(), operator);
    }

    function test_pendingOwnerCannotUpgradeBeforeAccepting() public {
        address nextOwner = makeAddr("nextOwner");
        vm.prank(operator);
        kitchen.transferOwnership(nextOwner);
        // Nominated but not yet accepted — authority has not moved, so the nominee cannot upgrade.
        Kitchen next = KitchenFixture.implementation();
        vm.prank(nextOwner);
        vm.expectRevert(_unauthorized(nextOwner));
        kitchen.upgradeToAndCall(address(next), "");
        assertEq(_implementation(), address(implementation));
    }

    function test_renunciationIsDisabled() public {
        // The Kitchen's address is committed to by every Pot's CREATE2 derivation, so renouncing —
        // freezing upgrades behind a dead owner forever — is refused outright. The upgrade authority
        // it carries stays intact.
        Kitchen next = KitchenFixture.implementation();
        vm.startPrank(operator);
        vm.expectRevert(Kitchen.OwnershipIsPermanent.selector);
        kitchen.renounceOwnership();
        kitchen.upgradeToAndCall(address(next), "");
        vm.stopPrank();
        assertEq(kitchen.owner(), operator);
        assertEq(_implementation(), address(next));
    }

    function test_authorityAndStateAreSpecificToEachProxy() public {
        address otherOwner = makeAddr("otherOwner");
        Kitchen other = Kitchen(payable(new KitchenProxy(address(implementation), otherOwner, 2 gwei)));
        Kitchen next = KitchenFixture.implementation();
        assertEq(other.owner(), otherOwner);
        vm.prank(operator);
        vm.expectRevert(_unauthorized(operator));
        other.upgradeToAndCall(address(next), "");
        vm.startPrank(otherOwner);
        vm.expectRevert(_unauthorized(otherOwner));
        kitchen.upgradeToAndCall(address(next), "");
        other.upgradeToAndCall(address(next), "");
        vm.stopPrank();
        assertEq(kitchen.owner(), operator);
        assertEq(_implementation(), address(implementation));
    }

    function test_upgradePreservesPotAddressesAndExistingPots() public {
        address before = kitchen.predictPot(potOwner, salt);
        address pot = kitchen.deployPot(potOwner, salt);
        Kitchen next = KitchenFixture.implementation(implementation.dispatcher());
        vm.prank(operator);
        kitchen.upgradeToAndCall(address(next), "");

        assertEq(_implementation(), address(next));
        assertEq(kitchen.predictPot(potOwner, salt), before);
        assertEq(kitchen.router(), router);
        assertEq(pot, before);
        assertEq(Pot(payable(pot)).owner(), potOwner);
        assertEq(kitchen.deployPot(potOwner, salt), pot);
    }

    function test_nonOwnerCannotUpgrade() public {
        Kitchen next = KitchenFixture.implementation();
        vm.prank(potOwner);
        vm.expectRevert(_unauthorized(potOwner));
        kitchen.upgradeToAndCall(address(next), "");
        assertEq(_implementation(), address(implementation));
    }

    function test_upgradeAndCallUsesOwnerAndProxyStorage() public {
        Kitchen next = KitchenFixture.implementation();
        vm.prank(operator);
        kitchen.upgradeToAndCall(address(next), abi.encodeCall(OwnableUpgradeable.transferOwnership, (potOwner)));
        // The setup call runs in PROXY storage: the two-step nomination lands on the proxy
        // (pendingOwner), not on the implementation's own storage.
        assertEq(kitchen.owner(), operator, "two-step transfer leaves the owner until acceptance");
        assertEq(kitchen.pendingOwner(), potOwner);
        assertEq(next.pendingOwner(), address(0), "the implementation's own storage is untouched");
        assertEq(_implementation(), address(next));
    }

    function test_failedUpgradeCallRollsBackImplementationAndState() public {
        Kitchen next = KitchenFixture.implementation();
        vm.prank(operator);
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        kitchen.upgradeToAndCall(address(next), abi.encodeCall(Kitchen.initialize, (potOwner, 1 gwei)));
        assertEq(_implementation(), address(implementation));
        assertEq(kitchen.owner(), operator);
    }

    function test_nonUUPSImplementationIsRejected() public {
        address next = address(new NonUUPSImplementation());
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(ERC1967Utils.ERC1967InvalidImplementation.selector, next));
        kitchen.upgradeToAndCall(next, "");
        assertEq(_implementation(), address(implementation));
    }

    function test_wrongProxiableUUIDIsRejected() public {
        address next = address(new WrongUUIDImplementation());
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(UUPSUpgradeable.UUPSUnsupportedProxiableUUID.selector, bytes32(uint256(1)))
        );
        kitchen.upgradeToAndCall(next, "");
        assertEq(_implementation(), address(implementation));
    }

    function test_proxyCannotBeUsedAsAnImplementation() public {
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(ERC1967Utils.ERC1967InvalidImplementation.selector, address(kitchen)));
        kitchen.upgradeToAndCall(address(kitchen), "");
        assertEq(_implementation(), address(implementation));
    }

    function test_upgradeRequiresProxyContext() public {
        Kitchen next = KitchenFixture.implementation();
        vm.prank(operator);
        vm.expectRevert(UUPSUpgradeable.UUPSUnauthorizedCallContext.selector);
        implementation.upgradeToAndCall(address(next), "");
    }

    function test_proxiableUUIDRequiresImplementationContext() public {
        assertEq(implementation.proxiableUUID(), ERC1967Utils.IMPLEMENTATION_SLOT);
        vm.expectRevert(UUPSUpgradeable.UUPSUnauthorizedCallContext.selector);
        kitchen.proxiableUUID();
    }

    function _implementation() private view returns (address) {
        return address(uint160(uint256(vm.load(address(kitchen), ERC1967Utils.IMPLEMENTATION_SLOT))));
    }

    function _unauthorized(
        address caller
    ) private pure returns (bytes memory) {
        return abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, caller);
    }

    /// @notice Changed Pot code preserves CREATE3 prediction. Existing occupied addresses cannot be
    ///         replaced and existing Pots keep cooking. Whether an engine accepts the changed code
    ///         is that engine's to decide, so nothing here asks one.
    function test_changedPotCodePreservesPredictionAndExistingCook() public {
        address engine = address(new StubEngine());
        // The fee is not what this is about, and this suite's proxy is born priced.
        vm.prank(operator);
        kitchen.setExecutionFee(0);
        bytes32 hashBefore = kitchen.potInitCodeHash();

        Pot beforeUpgrade = Pot(payable(kitchen.deployPot(potOwner, salt)));
        assertTrue(_cooks(beforeUpgrade, engine), "the original Pot cooks");
        address futurePrediction = kitchen.predictPot(potOwner, bytes32(uint256(8)));

        // Premise: a candidate implementation carries no Router at all, so the Router is no longer a
        // way to move the hash. Different Pot bytecode is.
        assertEq(KitchenFixture.implementation().potInitCodeHash(), hashBefore, "premise: Router-independent");
        AlteredPotKitchen next = new AlteredPotKitchen();
        vm.prank(operator);
        kitchen.upgradeToAndCall(address(next), "");
        assertTrue(kitchen.potInitCodeHash() != hashBefore, "a Pot bytecode change must move the hash");
        vm.expectRevert();
        kitchen.deployPot(potOwner, salt);
        assertEq(beforeUpgrade.owner(), potOwner, "an occupied salt cannot replace its Pot");

        // Same owner, a different user salt, so this is a genuinely new Pot rather than the one
        // already deployed at the old address.
        Pot afterUpgrade = Pot(payable(kitchen.deployPot(potOwner, bytes32(uint256(8)))));
        assertEq(address(afterUpgrade), futurePrediction, "different target code does not move CREATE3 prediction");
        assertTrue(AlteredPot(payable(address(afterUpgrade))).altered(), "premise: the new Pot is the altered one");

        assertTrue(_cooks(beforeUpgrade, engine), "and Pots minted before the upgrade keep cooking");
    }

    function _cooks(
        Pot pot,
        address engine
    ) private returns (bool ok) {
        vm.prank(potOwner);
        (ok,) = address(pot).call(abi.encodeCall(Pot.cook, (engine, Program.none())));
    }
}
