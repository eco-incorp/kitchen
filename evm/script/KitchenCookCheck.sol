// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

interface IInstalledKitchen {
    function executionFee() external view returns (uint256);
    function router() external view returns (address);
    function dispatcher() external view returns (address);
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
    function dispatcher() external view returns (address);
}

/// @notice Deploy-time check of an installed Kitchen and execution engine. It runs only as the
///         creation code of an unsigned `eth_call` and is never deployed. Inside that one call it
///         mints a dynamic Private Pot it owns and the Shared Pot at `salt` through the installed
///         Kitchen, checks the dynamic Pot runs `dispatcher` when one is named, reads each Pot's
///         Router, and cooks `program` on `engine` in each.
/// @dev Returns `abi.encode(kitchenRouter, privatePot, privateRouter, sharedPot, sharedRouter,
///      privateAnswer, sharedAnswer)` as its creation result, the Routers being each Pot's `router()`.
///      Each answer is the Pot's raw cook output. `dispatcher` is zero for a release without one, whose
///      Kitchen and Pots have no `dispatcher()`. Send twice the execution fee, or three times the fee
///      when `checkHandler` is set and the probe also checks a handler on the dynamic Private Pot,
///      which it registers on the Dispatcher the Pot was minted on, never by moving the Pot.
contract KitchenCookCheck {
    constructor(
        IInstalledKitchen kitchen,
        address engine,
        bytes memory program,
        bytes32 salt,
        address dispatcher,
        bool checkHandler
    ) payable {
        uint256 fee = kitchen.executionFee();
        address privatePot = kitchen.deployPot(address(this), salt, false);
        address sharedPot = kitchen.deploySharedPot(salt);
        if (dispatcher != address(0)) {
            require(kitchen.dispatcher() == dispatcher, "Kitchen Dispatcher mismatch");
            require(IInstalledPot(privatePot).dispatcher() == dispatcher, "dynamic Pot not on the Dispatcher");
        }
        bytes memory result = abi.encode(
            kitchen.router(),
            privatePot,
            IInstalledPot(privatePot).router(),
            sharedPot,
            IInstalledPot(sharedPot).router(),
            _cook(privatePot, engine, program, fee),
            _cook(sharedPot, engine, program, fee)
        );
        require(!checkHandler || dispatcher != address(0), "handler check needs a Dispatcher");
        if (checkHandler) {
            _checkHandler(kitchen, privatePot, engine, fee);
        }
        assembly ("memory-safe") {
            return(add(result, 32), mload(result))
        }
    }

    function _checkHandler(
        IInstalledKitchen kitchen,
        address pot,
        address engine,
        uint256 fee
    ) private {
        bytes4 selector = bytes4(keccak256("kitchenDispatcherProbe()"));
        // A known-answer program: write a word and return 1.
        bytes memory program = hex"012a0107c50101d001208ae1d18905200000000031";
        (bool registered,) = pot.call(
            abi.encodeWithSignature(
                "addHandler(bytes4,address,bytes,uint256,bool)", selector, engine, program, fee, false
            )
        );
        require(registered, "handler registration failed");
        uint256 beforeFee = address(kitchen).balance;
        (bool ok, bytes memory answer) = pot.call{ value: fee }(abi.encodePacked(selector));
        require(ok && keccak256(answer) == keccak256(abi.encode(uint256(1))), "handler answer mismatch");
        require(address(kitchen).balance - beforeFee == fee, "handler fee mismatch");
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
