// SPDX-License-Identifier: LicenseRef-Eco-Proprietary-1.1
// Copyright (c) 2025-2026 Eco, Inc. Licensed under the Eco, Inc. Proprietary License 1.1; see LICENSE.md.
pragma solidity ^0.8.24;

import {
    Ownable2StepUpgradeable
} from "../lib/openzeppelin-contracts-upgradeable/contracts/access/Ownable2StepUpgradeable.sol";
import { Pot } from "./Pot.sol";
import { IKitchenDeployer } from "./interfaces/IKitchenDeployer.sol";
import { PotProfile } from "./libraries/PotProfile.generated.sol";
import { UUPSUpgradeable } from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import { Create2 } from "@openzeppelin/contracts/utils/Create2.sol";

/// @title Kitchen
/// @notice Factory / entry point that deterministically deploys {Pot} proxies: Private Pots, each
///         run by its owner, and Shared Pots, which anyone may cook.
/// @dev A fixed CREATE2 proxy under this Kitchen CREATE-deploys each Pot at proxy nonce one.
///      Owner, user salt and fixed flag select the proxy salt; Pot code, Router and Dispatcher do
///      not select the address. Explicit constructor arguments bind Kitchen identity, owner, salt,
///      Router and {dispatcher}. The engine independently authenticates the CREATE3 derivation.
///
///      THREE KINDS, ONE BYTECODE. {deployPot} mints a dynamic Private Pot: it runs this
///      implementation's {dispatcher}, which forwards to the Pot's venue Router, starting on the
///      Kitchen's {router}. {deployPot} with `routerFixed` mints a Private Pot whose Router is the
///      Kitchen's at mint, for good. {deploySharedPot} mints a Pot with no owner, which anyone may
///      cook, and always with a fixed Router (see {Pot}). The fixed flag is in the CREATE3 proxy
///      salt, so the three never share an address, and minting one cannot occupy another's.
///
///      The Kitchen Router is mutable state. Updating it changes future construction, not existing
///      Pot addresses or Routers. A dynamic Private Pot adopts it only through {Pot.upgradeRouter},
///      called by its owner or the Pot itself, or through a cook that ends on it; no owner can name
///      a Router of their own. Fixed Pots keep their original Router in code. A different current
///      fixed-Router profile requires an explicitly selected fresh salt.
///
///      The Kitchen also owns the flat execution fee: {Pot.cook} reads {executionFee} and remits it
///      here. The owner controls the fee, the Router and UUPS upgrades; initialization requires a nonzero fee.
/// Ownership is two-step (via {Ownable2StepUpgradeable}) and renouncing is disabled — this proxy's
///      address is baked into every Pot's CREATE3 derivation, so an owner lost to a fat-fingered
///      transfer or a renounce cannot be recovered without abandoning the whole Pot family.
contract Kitchen is IKitchenDeployer, Ownable2StepUpgradeable, UUPSUpgradeable {
    /// @notice Hash of this implementation's Pot creation code, retained for introspection.
    /// @dev Constructor arguments are separate. This hash is neither CREATE3 prediction input nor
    ///      the new engine's authentication anchor.
    bytes32 public immutable potInitCodeHash;

    /// @notice ERC-7201 namespaced storage for the Kitchen's mutable state.
    /// @dev The Kitchen sits behind a proxy, and namespaced storage is how OpenZeppelin's
    ///      upgradeable contracts keep mutable state out of the sequential-slot layout a proxy must
    ///      preserve. Each namespace and the layout within it must remain stable across upgrades. It
    ///      also keeps `forge inspect Kitchen storageLayout` empty, so the "declares no storage" CI
    ///      guard stands as "all mutable state must be namespaced". `executionFee` is set atomically
    ///      during initialization and updated via {setExecutionFee}. Ownership and initialization state use
    ///      OpenZeppelin's separate ERC-7201 namespaces in the same proxy storage.
    ///
    ///      `router` was APPENDED, so `executionFee` keeps offset 0 and a proxy initialized by an
    ///      implementation that held the Router as an immutable reads this field as zero until an
    ///      upgrade sets it. The deploy pipeline upgrades with `upgradeToAndCall(new, setRouter(r))`,
    ///      which does both in one transaction; {Pot}'s constructor refuses an unset Router, so a
    ///      zero here can never mint a Pot.
    /// @custom:storage-location erc7201:sauce.storage.Kitchen
    struct KitchenStorage {
        uint256 executionFee;
        address router;
    }

    // keccak256(abi.encode(uint256(keccak256("sauce.storage.Kitchen")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant KITCHEN_STORAGE_LOCATION =
        0x5384a20a2274531eff1a9d6e0fd4a21c7fd0f38287b942efdb9af2a20efe5a00;

    function _kitchenStorage() private pure returns (KitchenStorage storage $) {
        assembly {
            $.slot := KITCHEN_STORAGE_LOCATION
        }
    }

    /// @notice Thrown when {deployPot} is asked for the zero owner. A Pot with no owner is a Shared
    ///         Pot, which anyone may cook: {deploySharedPot} mints it, always with a fixed Router.
    error ZeroOwner();
    error ZeroInitialExecutionFee();
    error PotDeploymentFailed();
    error OccupiedPotMismatch();

    /// @notice The proxy already consumed nonce one, but its Pot no longer exists. This identity
    ///         cannot be deployed again; select a fresh salt and verify deployment before funding.
    error PotNamespaceExhausted();

    /// @notice Thrown by {renounceOwnership}: the Kitchen's owner is the only party that can ever
    ///         authorize an upgrade, and every Pot's CREATE3 address commits to this proxy, so a
    ///         renounce would freeze the implementation behind a dead address with no recovery.
    error OwnershipIsPermanent();

    /// @notice Thrown when a withdrawal names the zero address, which would burn the fees.
    error ZeroRecipient();

    /// @notice Thrown when a withdrawal asks for more than the Kitchen holds. Explicit rather than
    ///         leaving it to the low-level call, whose failure cannot say which side was wrong.
    error InsufficientBalance(uint256 requested, uint256 available);

    /// @notice Thrown when the recipient rejects the transfer. The whole withdrawal reverts, so the
    ///         fees stay put rather than being partially released.
    error WithdrawalFailed();

    /// @notice Thrown by {setRouter} for an address with no code. A Pot started on one would answer
    ///         every swap self-call and pool callback with a silent, empty success.
    error RouterHasNoCode();
    /// @notice Thrown at construction for a Dispatcher with no code: every dynamic Private Pot
    ///         minted would delegatecall it and answer every call with an empty success.
    error DispatcherHasNoCode();

    event PotDeployed(address indexed owner, bytes32 indexed salt, address pot);
    event ExecutionFeeSet(uint256 fee);
    event RouterSet(address indexed router);
    event ExecutionFeesWithdrawn(address indexed recipient, uint256 amount);

    /// @notice The {Dispatcher} every dynamic Private Pot this implementation mints is bound to.
    ///         Fixed in this implementation's code: a new Dispatcher takes a new implementation.
    address public immutable dispatcher;

    /// @dev No Router: this implementation's bytecode is a function of the Pot creation code, its
    ///      own address and its Dispatcher, and of nothing a Router rollout changes. The Dispatcher
    ///      takes no Router either, so a Router rollout moves neither.
    constructor(
        address dispatcher_
    ) {
        if (dispatcher_.code.length == 0) {
            revert DispatcherHasNoCode();
        }
        _disableInitializers();
        dispatcher = dispatcher_;
        potInitCodeHash = keccak256(type(Pot).creationCode);
    }

    /// @notice Initialize the proxy's owner and nonzero execution fee during KitchenProxy construction.
    /// @dev The owner is explicit because CREATE3 deploys through a proxy contract. The Router is not
    ///      an argument because the call is fixed by `KitchenProxy`'s constructor, which is live at
    ///      generation 2 and cannot change without moving the proxy. A fresh deploy therefore sets it
    ///      with {setRouter} straight after, and {Pot}'s constructor refuses to mint in between.
    function initialize(
        address initialOwner,
        uint256 initialExecutionFee
    ) external initializer {
        if (initialExecutionFee == 0) {
            revert ZeroInitialExecutionFee();
        }
        __Ownable_init(initialOwner);
        _kitchenStorage().executionFee = initialExecutionFee;
        emit ExecutionFeeSet(initialExecutionFee);
    }

    /// @inheritdoc IKitchenDeployer
    /// @dev Integrators should read this on the Kitchen proxy before every cook and include the
    ///      quoted wei amount in msg.value. If the fee rises before execution, cook reverts.
    function executionFee() external view returns (uint256) {
        return _kitchenStorage().executionFee;
    }

    /// @inheritdoc IKitchenDeployer
    /// @dev Zero until {setRouter} runs on this proxy, and then whatever the owner last set.
    function router() external view returns (address) {
        return _kitchenStorage().router;
    }

    /// @notice Accept the execution fee remitted by Pots.
    receive() external payable { }

    /// @notice Deploy a dynamic Private Pot for `owner` at the given salt, or return a matching
    ///         deployed Pot. It runs {dispatcher}, on the Kitchen's {router} as its venue, and its
    ///         owner moves that venue only to a later Kitchen {router}, with {Pot.upgradeRouter}.
    /// @dev Reverts for an incompatible occupant or an exhausted CREATE3 identity.
    function deployPot(
        address owner,
        bytes32 salt
    ) external returns (address pot) {
        return deployPot(owner, salt, false);
    }

    /// @notice Deploy a Private Pot for `owner` at the given salt, or return a matching deployed Pot.
    ///         With `routerFixed`, its Router is the Kitchen's {router} at mint and nothing ever moves
    ///         it; without, this is {deployPot}`(owner, salt)`.
    /// @dev The same owner and salt derive a different address with and without `routerFixed`.
    ///      Reverts for an incompatible occupant or an exhausted CREATE3 identity.
    function deployPot(
        address owner,
        bytes32 salt,
        bool routerFixed
    ) public returns (address pot) {
        if (owner == address(0)) {
            revert ZeroOwner();
        }
        return _deploy(owner, salt, routerFixed);
    }

    /// @notice Deploy the Shared Pot at `salt`, or return a matching deployed Pot. It has no owner,
    ///         anyone may cook it, the Kitchen's fee is charged on every cook, and its Router is the
    ///         Kitchen's {router} at mint, for good.
    /// @dev Anyone may call this, as anyone may call {deployPot}. Whoever mints it first fixes its
    ///      Router to the Kitchen's at that moment; the address does not depend on which.
    ///      Reverts for an incompatible occupant or an exhausted CREATE3 identity.
    function deploySharedPot(
        bytes32 salt
    ) external returns (address pot) {
        return _deploy(address(0), salt, true);
    }

    /// @notice Predict the address of the Private Pot {deployPot}`(owner, salt)` deploys.
    function predictPot(
        address owner,
        bytes32 salt
    ) external view returns (address) {
        return _predict(owner, salt, false);
    }

    /// @notice Predict the address of the Private Pot {deployPot}`(owner, salt, routerFixed)`
    ///         deploys.
    function predictPot(
        address owner,
        bytes32 salt,
        bool routerFixed
    ) external view returns (address) {
        return _predict(owner, salt, routerFixed);
    }

    /// @notice Predict the address of the Shared Pot {deploySharedPot}`(salt)` deploys.
    function predictSharedPot(
        bytes32 salt
    ) external view returns (address) {
        return _predict(address(0), salt, true);
    }

    /// @notice Set the {Router} that Pots minted from now on start on. Owner only.
    /// @dev No power the owner lacked: a UUPS upgrade could already install an implementation that
    ///      mints Pots on anything, and this reaches exactly as far — Pots minted after it, and the
    ///      dynamic Private Pots whose owners then call {Pot.upgradeRouter}. Nothing moves a fixed
    ///      one. Refuses a Router that does not decline an unknown selector exactly
    ///      ({Pot.RouterMissingDecline}): every dynamic Private Pot is minted on it, and its
    ///      {Dispatcher} requires that decline.
    ///
    ///      Also the upgrade's call: `upgradeToAndCall(newImplementation, setRouter(router))` installs
    ///      an implementation and its Router in one transaction, which is how a proxy initialized
    ///      before the Router moved into storage gets one.
    function setRouter(
        address newRouter
    ) external onlyOwner {
        if (newRouter.code.length == 0) {
            revert RouterHasNoCode();
        }
        // Every dynamic Private Pot is minted on this Router, and its Dispatcher needs the exact decline.
        (bool answered, bytes memory answer) = newRouter.staticcall(hex"ffffffff");
        if (answered || keccak256(answer) != keccak256(abi.encodeWithSelector(0xc2a825f5, bytes4(0xffffffff)))) {
            revert Pot.RouterMissingDecline();
        }
        _kitchenStorage().router = newRouter;
        emit RouterSet(newRouter);
    }

    /// @notice Set the flat execution fee. Owner only.
    function setExecutionFee(
        uint256 fee
    ) external onlyOwner {
        _kitchenStorage().executionFee = fee;
        emit ExecutionFeeSet(fee);
    }

    /// @notice Withdraw collected execution fees to `recipient`. Owner only.
    /// @param recipient Where the fees go. Not stored: a destination the owner fixes in advance is a
    ///        different design (a permissionless pull to a set treasury), and storing one here
    ///        without that would only add state.
    /// @param amount How much to send, in wei. Pass the balance to sweep; there is deliberately no
    ///        "withdraw everything" sentinel, so the transaction that moves funds says how much.
    /// @dev PULL, not push. The alternative — forwarding each fee to a configured treasury inside
    ///      {Pot._chargeFee} — puts an owner-settable address on the cook path, where a recipient
    ///      that reverts or burns gas makes every cook more expensive or impossible and nothing can
    ///      route around it. Here the cook path still pays into this contract's empty {receive},
    ///      which is known-good, and collection is a separate owner action that can fail harmlessly.
    ///
    ///      `call` rather than `transfer`: the 2300-gas stipend fails against a multisig or any
    ///      recipient with a non-trivial `receive`, which is what an owner withdrawing fees usually
    ///      is.
    ///
    ///      Checks-effects-interactions, though this contract holds no state the call could reenter
    ///      into — the balance is the state, and it is read before the transfer. It is the
    ///      Kitchen's only outbound value transfer, and the ordering is kept so it stays that way.
    ///
    ///      Holding or releasing funds cannot move a Pot: its address derives from the owner, the user
    ///      salt, whether its Router is fixed, this proxy's address and the fixed proxy hash, and a
    ///      balance appears in none of them.
    function withdrawExecutionFees(
        address recipient,
        uint256 amount
    ) external onlyOwner {
        if (recipient == address(0)) {
            revert ZeroRecipient();
        }
        uint256 available = address(this).balance;
        if (amount > available) {
            revert InsufficientBalance(amount, available);
        }

        emit ExecutionFeesWithdrawn(recipient, amount);

        (bool ok,) = recipient.call{ value: amount }("");
        if (!ok) {
            revert WithdrawalFailed();
        }
    }

    /// @dev UUPS invokes this check before changing the proxy's implementation.
    function _authorizeUpgrade(
        address
    ) internal override onlyOwner { }

    /// @dev Ownership transfer is two-step (via {Ownable2StepUpgradeable}) and renouncing is
    ///      disabled: this proxy's address is baked into every Pot's CREATE3 derivation. Losing the
    ///      only upgrade authority cannot be recovered by replacing the implementation elsewhere.
    function renounceOwnership() public pure override {
        revert OwnershipIsPermanent();
    }

    /// @dev An occupied salt is idempotent only for this compiled runtime and protected identity.
    ///      A Pot destroyed in its creation transaction permanently consumes its proxy's nonce one.
    function _deploy(
        address owner,
        bytes32 salt,
        bool routerFixed
    ) private returns (address pot) {
        pot = _predict(owner, salt, routerFixed);
        if (pot.code.length == 0) {
            address potProxy = _potProxy(owner, salt, routerFixed);
            if (potProxy.code.length != 0) {
                revert PotNamespaceExhausted();
            }
            if (_kitchenStorage().router == address(0)) {
                revert Pot.RouterUnset();
            }
            bytes memory initcode = abi.encodePacked(
                type(Pot).creationCode,
                abi.encode(address(this), owner, salt, routerFixed, _kitchenStorage().router, dispatcher)
            );
            Create2.deploy(0, _salt(owner, salt, routerFixed), hex"67363d3d37363d34f03d5260086018f3");
            (bool success,) = potProxy.call(initcode);
            if (!success || pot.code.length == 0) {
                revert PotDeploymentFailed();
            }
            emit PotDeployed(owner, salt, pot);
        }
        if (!PotProfile.matches(
                pot,
                address(this),
                owner,
                salt,
                routerFixed,
                _kitchenStorage().router,
                routerFixed ? address(0) : dispatcher
            )) {
            revert OccupiedPotMismatch();
        }
    }

    function _predict(
        address owner,
        bytes32 salt,
        bool routerFixed
    ) private view returns (address) {
        return address(
            uint160(uint256(keccak256(abi.encodePacked(hex"d694", _potProxy(owner, salt, routerFixed), hex"01"))))
        );
    }

    function _potProxy(
        address owner,
        bytes32 salt,
        bool routerFixed
    ) private view returns (address) {
        return Create2.computeAddress(
            _salt(owner, salt, routerFixed),
            0x21c35dbe1b344a2488cf3321d6ce542f8e9f305544ff09e4993a62319a497c1f,
            address(this)
        );
    }

    /// @dev Owner/user salt select the proxy; fixed Pots append true. Router and Pot code are not
    ///      address inputs. The engine validates the same identity salt before deriving proxy nonce one.
    function _salt(
        address owner,
        bytes32 salt,
        bool routerFixed
    ) private pure returns (bytes32) {
        if (!routerFixed) {
            return keccak256(abi.encode(owner, salt));
        }
        return keccak256(abi.encode(owner, salt, true));
    }
}
