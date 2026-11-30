// SPDX-License-Identifier: LicenseRef-Eco-Proprietary-1.1
// Copyright (c) 2025-2026 Eco, Inc. Licensed under the Eco, Inc. Proprietary License 1.1; see LICENSE.md.
pragma solidity ^0.8.22;

import { ERC1967Proxy } from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

/// @dev Keep proxy metadata independent of the replaceable Kitchen implementation's source.
interface IKitchenInitializer {
    function initialize(
        address initialOwner,
        uint256 initialExecutionFee
    ) external;
}

/// @title KitchenProxy
/// @notice The {Kitchen}'s permanent address. Its implementation is replaceable; this address is not.
/// @dev Pots derive from this proxy through CREATE2, keyed by their owner, salt and Pot initcode hash.
///      Kitchen's router is an implementation immutable. OpenZeppelin ownership and initialization
///      state live in separate ERC-7201 namespaces in proxy storage.
///
///      Construction atomically initializes the explicit owner and nonzero execution fee. Kitchen inherits
/// OpenZeppelin's UUPS upgrade mechanism and two-step Ownable access control: the owner authorizes upgrades through
///      this proxy, and ownership transfer is two-step (`transferOwnership` nominates, the nominee
///      must `acceptOwnership`) while `renounceOwnership` reverts — this address can never move, so it
///      must not be losable to a mistyped transfer or a renounce. Every implementation must preserve
///      that authorization and the namespaces it uses.
///
///      The Router is deployed once and never proxied: its code executes inside each Pot with the
///      Pot's funds. Kitchen upgrades can change future Pot predictions. A deployed Pot's immutable
///      owner and router remain fixed at construction.
///
///      The deploy pipeline compares Pot predictions before and after upgrades because changing the
///      implementation's router or Pot initcode moves the addresses clients derive. This proxy fixes
///      the factory address; it does not fix those other inputs.
contract KitchenProxy is ERC1967Proxy {
    constructor(
        address logic,
        address initialOwner,
        uint256 initialExecutionFee
    ) ERC1967Proxy(logic, abi.encodeCall(IKitchenInitializer.initialize, (initialOwner, initialExecutionFee))) { }
}
