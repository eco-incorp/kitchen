// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

interface IInstalledKitchen {
    function executionFee() external view returns (uint256);
    function router() external view returns (address);
    function deployPot(
        address owner,
        bytes32 salt,
        bool routerFixed
    ) external returns (address);
    function deploySharedPot(
        bytes32 salt
    ) external returns (address);
}

interface IInstalledPot {
    function router() external view returns (address);
}

/// @notice Deploy-time check of an installed Kitchen and execution engine. It runs only as the
///         creation code of an unsigned `eth_call` and is never deployed. Inside that one call it
///         mints a dynamic Private Pot it owns and the Shared Pot at `salt` through the installed
///         Kitchen, reads each Pot's Router, and cooks `program` on `engine` in each.
/// @dev Returns `abi.encode(kitchenRouter, privatePot, privateRouter, sharedPot, sharedRouter,
///      privateAnswer, sharedAnswer)` as its creation result. Each answer is the Pot's raw cook
///      output. A failed mint or cook reverts with the callee's revert data. Send twice the
///      Kitchen's execution fee.
contract InstalledPairProbe {
    constructor(
        IInstalledKitchen kitchen,
        address engine,
        bytes memory program,
        bytes32 salt
    ) payable {
        uint256 fee = kitchen.executionFee();
        address privatePot = kitchen.deployPot(address(this), salt, false);
        address sharedPot = kitchen.deploySharedPot(salt);
        bytes memory result = abi.encode(
            kitchen.router(),
            privatePot,
            IInstalledPot(privatePot).router(),
            sharedPot,
            IInstalledPot(sharedPot).router(),
            _cook(privatePot, engine, program, fee),
            _cook(sharedPot, engine, program, fee)
        );
        assembly ("memory-safe") {
            return(add(result, 32), mload(result))
        }
    }

    function _cook(
        address pot,
        address engine,
        bytes memory program,
        uint256 fee
    ) private returns (bytes memory answer) {
        bool ok;
        (ok, answer) = pot.call{ value: fee }(abi.encodeWithSignature("cook(address,bytes)", engine, program));
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(answer, 32), mload(answer))
            }
        }
    }
}
