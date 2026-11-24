// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

/// @title MockRevertingTarget
/// @notice Always reverts, with a payload of its own choosing rather than an ABI-encoded string.
/// @dev The payload is generated in code, not read from storage, so the same bytes come back under
/// `CALL`, `STATICCALL` and `DELEGATECALL` alike — a storage-held payload would resolve against the
/// *caller's* storage under a delegatecall and come back empty, which would silently make the
/// delegate arm of a test prove nothing.
///
/// The payload spans ABI padding and leaves room for callers that inspect longer return slices.
contract MockRevertingTarget {
    uint256 internal constant PAYLOAD_LEN = 0x100;

    /// @dev The bytes a caller must expect to see in `returndata`.
    function payload() external pure returns (bytes memory) {
        return _payload();
    }

    fallback() external payable {
        bytes memory data = _payload();
        assembly {
            revert(add(data, 0x20), mload(data))
        }
    }

    function _payload() private pure returns (bytes memory data) {
        data = new bytes(PAYLOAD_LEN);
        for (uint256 k = 0; k < PAYLOAD_LEN; k++) {
            data[k] = 0xEE;
        }
    }
}
