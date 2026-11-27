// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {
    Ownable2StepUpgradeable
} from "../../../lib/openzeppelin-contracts-upgradeable/contracts/access/Ownable2StepUpgradeable.sol";
import { UUPSUpgradeable } from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import { Create2 } from "@openzeppelin/contracts/utils/Create2.sol";

/// @dev The generation-2 Kitchen implementation as `kitchen-evm-v1.0.0` shipped it — live behind the
///      UUPS proxy on every mainnet — reduced to what an upgrade away from it depends on: the
///      Router as an IMPLEMENTATION IMMUTABLE baked into the Pot's constructor arguments, the same
///      ERC-7201 fee namespace (one field), the same transient callback slots, and the same
///      ownership and UUPS bases. `src/Kitchen.sol` and `src/Pot.sol` at that tag are its source.
interface IKitchenDeployerV1 {
    function potParameters() external view returns (address owner, bytes32 salt);

    function executionFee() external view returns (uint256);
}

/// @dev The 1.0.0 Pot's identity surface: owner and salt by callback, the Router as its one
///      constructor argument and an immutable, and a fallback that delegatecalls it.
contract PotV1 {
    address public immutable owner;
    bytes32 public immutable userSalt;
    address public immutable router;
    address public immutable kitchen;

    constructor(
        address router_
    ) {
        (address o, bytes32 s) = IKitchenDeployerV1(msg.sender).potParameters();
        owner = o;
        userSalt = s;
        router = router_;
        kitchen = msg.sender;
    }

    fallback() external payable {
        address impl = router;
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), impl, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}

contract KitchenV1 is IKitchenDeployerV1, Ownable2StepUpgradeable, UUPSUpgradeable {
    address public immutable router;
    bytes32 public immutable potInitCodeHash;

    /// @custom:storage-location erc7201:sauce.storage.Kitchen
    struct KitchenStorage {
        uint256 executionFee;
    }

    bytes32 private constant KITCHEN_STORAGE_LOCATION =
        0x5384a20a2274531eff1a9d6e0fd4a21c7fd0f38287b942efdb9af2a20efe5a00;
    uint256 private constant CTX_OWNER = 0xc70011;
    uint256 private constant CTX_SALT = 0xc70022;

    function _kitchenStorage() private pure returns (KitchenStorage storage $) {
        assembly {
            $.slot := KITCHEN_STORAGE_LOCATION
        }
    }

    constructor(
        address router_
    ) {
        _disableInitializers();
        router = router_;
        potInitCodeHash = keccak256(abi.encodePacked(type(PotV1).creationCode, abi.encode(router_)));
    }

    function initialize(
        address initialOwner,
        uint256 initialExecutionFee
    ) external initializer {
        __Ownable_init(initialOwner);
        _kitchenStorage().executionFee = initialExecutionFee;
    }

    function executionFee() external view returns (uint256) {
        return _kitchenStorage().executionFee;
    }

    function deployPot(
        address owner,
        bytes32 salt
    ) external returns (address pot) {
        pot = Create2.computeAddress(keccak256(abi.encode(owner, salt)), potInitCodeHash, address(this));
        if (pot.code.length == 0) {
            assembly {
                tstore(CTX_OWNER, owner)
                tstore(CTX_SALT, salt)
            }
            new PotV1{ salt: keccak256(abi.encode(owner, salt)) }(router);
            assembly {
                tstore(CTX_OWNER, 0)
                tstore(CTX_SALT, 0)
            }
        }
    }

    function potParameters() external view returns (address owner, bytes32 salt) {
        assembly {
            owner := tload(CTX_OWNER)
            salt := tload(CTX_SALT)
        }
    }

    function _authorizeUpgrade(
        address
    ) internal override onlyOwner { }
}
