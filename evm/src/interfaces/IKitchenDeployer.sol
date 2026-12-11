// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

/// @title IKitchenDeployer
/// @notice Kitchen fee and Router interfaces retained by deployed Pots and existing callers.
/// @dev Current CREATE3 constructors receive identity explicitly through their proxy, so there is no
///      construction callback.
interface IKitchenDeployer {
    /// @notice Router selected for future construction, and the only Router a deployed dynamic
    ///         Private Pot of this release can adopt ({Pot.upgradeRouter}). Fixed Pots retain theirs.
    function router() external view returns (address);

    /// @notice The flat fee, in wei, that {Pot.cook} must collect and remit to the Kitchen.
    function executionFee() external view returns (uint256);
}
