// SPDX-License-Identifier: LicenseRef-Eco-Proprietary-1.1
// Copyright (c) 2025-2026 Eco, Inc. Licensed under the Eco, Inc. Proprietary License 1.1; see LICENSE.md.
pragma solidity ^0.8.19;

import { IKitchenDeployer } from "./interfaces/IKitchenDeployer.sol";

/// @dev Minimal view of the hosting {Pot}. The Dispatcher always executes as a delegatecall in the
///      Pot's context, so `IDispatchingPot(address(this))` is the Pot.
interface IDispatchingPot {
    function owner() external view returns (address);
    function userSalt() external view returns (bytes32);
    function gateSalt() external view returns (bytes32);
    function kitchen() external view returns (address);
    function cook(
        address engine,
        bytes calldata program
    ) external payable returns (bytes memory);
}

/// @title Dispatcher
/// @notice The dispatch target of every new dynamic Private Pot: it forwards to the Pot's venue
///         Router, and answers selectors the Router declines with sauce programs the Pot's owner
///         registers. The Kitchen pins it, and each dynamic Private Pot is bound to it at mint, for
///         good. Fixed and Shared Pots bind their Router directly and never reach it. See
///         `docs/pot-handlers.md`.
/// @dev Runs only by delegatecall, as the Pot. A call the Pot does not declare reaches the fallback:
///
///        1. The Pot's venue Router ({VENUE_ROUTER_LOCATION}) gets it first, by delegatecall, with
///           the calldata unchanged. Its success is returned as is. A Pot with no venue Router fails
///           closed ({VenueRouterUnset}).
///        2. A revert from it is bubbled as is, UNLESS it is exactly the 36 bytes
///           `UnknownSelector(msg.sig)`: the Router declining the call. Any other revert ends the
///           call, so a swap's own failures, the Router's `onlySelf` refusal and a venue callback's
///           guards all come back unchanged.
///        3. On a decline, recheck the selector against that same venue Router before running any
///           stored handler. The Pot cooks the program with value `min(selfbalance(), feeCap)`.
///        4. With no handler, the call reverts `UnknownSelector(msg.sig)`.
///
///      NOBODY IS AUTHENTICATED AT DISPATCH. Anyone may call a registered selector, with any
///      calldata and value, and each call that runs costs the Pot one execution fee. A handler that
///      must only answer certain callers checks the caller in its own program.
///
///      The venue Router is per Pot: the Kitchen's Router when the Pot was minted, and afterwards the
///      Kitchen's Router after {upgradeRouter} (called by its owner or the Pot itself) or a cook
///      that ends on that Router. A cook on the Pot must end on
///      the venue it started with or the Kitchen's current Router ({Pot}). The Dispatcher's own
///      functions ({addHandler}, {handler}, {upgradeRouter}) are answered before the Router,
///      like the Pot's own functions are answered before the Dispatcher.
contract Dispatcher {
    // =============================================================================
    // Errors
    // =============================================================================

    /// @notice Neither the Pot, the Router nor a handler answers this selector. The same error as
    ///         `Router.UnknownSelector`, so it reads the same from both.
    error UnknownSelector(bytes4 selector);
    /// @notice A handler or {upgradeRouter} was reached while one of the Pot's swaps or flashes was in
    ///         flight: something the leg called, called the Pot back.
    error SwapInFlight();
    /// @notice {addHandler} or {upgradeRouter} from anything but the Pot's owner or the Pot itself.
    error NotOwner();
    /// @notice {addHandler} or {upgradeRouter} on a Shared Pot.
    error SharedPot();
    /// @notice {addHandler} or {upgradeRouter} on a Private Pot whose Router is fixed.
    error RouterFixed();
    /// @notice {addHandler} without `upsert` for a selector that already has a handler.
    error HandlerExists(bytes4 selector);
    /// @notice {addHandler} without `upsert` and with an empty program: clearing needs `upsert`.
    error EmptyProgram();
    /// @notice {addHandler} named an engine with no code.
    error EngineHasNoCode();
    /// @notice {addHandler}'s program does not fit one contract's code beside its engine.
    error ProgramTooLarge(uint256 length, uint256 max);
    /// @notice The CREATE of a handler's code contract failed.
    error HandlerNotDeployed();
    /// @notice {addHandler} for a selector the Router declares. The Router answers it first, so a
    ///         handler for it could only run on a revert the Router passes up from a callee.
    error RouterSelector(bytes4 selector);
    /// @notice The Kitchen's Router has no code: a delegatecall to it would succeed having run
    ///         nothing, so every call would answer as an empty success.
    error RouterHasNoCode();
    /// @notice The Kitchen's Router did not return the exact decline for an unknown selector, so
    ///         no handler could ever be told apart from it.
    error RouterMissingDecline();
    /// @notice The Pot has no venue Router: it was not minted bound to this Dispatcher.
    error VenueRouterUnset();
    /// @notice A registration named one of the Dispatcher's own selectors.
    error DispatcherSelector(bytes4 selector);

    // =============================================================================
    // Events
    // =============================================================================

    /// @notice `selector` had no handler and now runs the program kept in `code` on `engine`.
    event HandlerAdded(bytes4 indexed selector, address indexed engine, address code, uint256 feeCap);
    /// @notice `selector`'s handler was replaced by the program kept in `code` on `engine`.
    event HandlerReplaced(bytes4 indexed selector, address indexed engine, address code, uint256 feeCap);
    /// @notice `selector` no longer has a handler.
    event HandlerCleared(bytes4 indexed selector);
    /// @notice {upgradeRouter} moved the Pot to venue Router `router`. Emitted by the Pot, whose code
    ///         runs this; the same event as {Pot.RouterSet}.
    event RouterSet(address indexed router);

    // =============================================================================
    // Constants and storage
    // =============================================================================

    /// @dev Written by every Router swap leg while it is in flight; see `Router._openLeg`. The
    ///      preimage is the Router's, so both read the same transient slot of the Pot.
    bytes32 private constant SWAP_IN_FLIGHT_SLOT = keccak256("SauceRouter.swapInFlight");
    /// @dev A handler's code contract opens with STOP and its engine: the program starts here.
    uint256 private constant PROGRAM_OFFSET = 21;
    /// @dev EIP-170's ceiling on deployed code, which a handler's code contract must fit.
    uint256 private constant MAX_CODE_SIZE = 24_576;

    /// @dev A selector's handler: the code contract `0x00 ++ engine ++ program` its program is kept
    ///      in, and the most one run may hand `cook` as value.
    struct Handler {
        address code;
        uint256 feeCap;
    }

    /// @notice ERC-7201 namespaced storage for the handlers, in the Pot's storage.
    /// @dev Written by {addHandler} alone, for the Pot's owner or the Pot itself. The Dispatcher
    ///      declares no sequential storage: whatever it stored, it would store in every Pot that runs
    ///      it.
    /// @custom:storage-location erc7201:sauce.storage.Dispatcher
    struct DispatcherStorage {
        mapping(bytes4 selector => Handler) handlers;
    }

    // keccak256(abi.encode(uint256(keccak256("sauce.storage.Dispatcher")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant DISPATCHER_LOCATION = 0x13a95b18ae695f4c11e70850dfb7590e3f12237cfbeb782445b8a1491de35600;

    /// @dev The Pot's venue Router, in the Pot's storage under ERC-7201 namespace
    ///      `sauce.storage.VenueRouter`, a whole word of its own. The Pot's constructor writes it at
    ///      mint and {upgradeRouter} rewrites it; nothing else here writes it. `Pot` declares the same
    ///      constant.
    // keccak256(abi.encode(uint256(keccak256("sauce.storage.VenueRouter")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 internal constant VENUE_ROUTER_LOCATION =
        0xc373053acda6881bd682c6da4aa683e9cf83dc1a32aaf03951cc35e29f5e0d00;

    // =============================================================================
    // Router upgrades
    // =============================================================================

    /// @notice Move this Pot's venue Router to the Kitchen's current one. The Pot's owner, or the Pot
    ///         itself, on a dynamic Private Pot only, and never while a swap or flash leg is in
    ///         flight. Follows whatever the Kitchen names when it runs.
    function upgradeRouter() external {
        _upgradeRouter();
    }

    // =============================================================================
    // Registration
    // =============================================================================

    /// @notice Register, replace or clear the handler for `selector`. The Pot's owner, or the Pot
    ///         itself, on a dynamic Private Pot only.
    /// @param selector The selector the handler answers once the Router declines it. A selector the
    ///        Router declares is refused ({RouterSelector}).
    /// @param engine The engine the Pot cooks the program on. Name immutable engine code only: the
    ///        handler runs whatever code sits at this address when it is called.
    /// @param program The sauce program. Empty clears the handler, and then requires `upsert`.
    /// @param feeCap The most one run hands `cook` as value: the Pot pays the Kitchen's fee out of
    ///        `min(selfbalance(), feeCap)`, and the rest stays in the Pot. Below the fee, every run
    ///        reverts `FeeNotPaid`.
    /// @param upsert False refuses a selector that already has a handler ({HandlerExists}); true
    ///        inserts or replaces.
    /// @return code The code contract the program is kept in, or zero when cleared.
    function addHandler(
        bytes4 selector,
        address engine,
        bytes calldata program,
        uint256 feeCap,
        bool upsert
    ) external returns (address code) {
        _requireOwnerOnOpenPot();
        Handler storage stored = _handlers()[selector];
        address previous = stored.code;
        if (!upsert && previous != address(0)) {
            revert HandlerExists(selector);
        }

        if (program.length == 0) {
            if (!upsert) {
                revert EmptyProgram();
            }
            if (previous != address(0)) {
                delete _handlers()[selector];
                emit HandlerCleared(selector);
            }
            return address(0);
        }

        if (
            selector == Dispatcher.addHandler.selector || selector == Dispatcher.handler.selector
                || selector == bytes4(keccak256("upgradeRouter()"))
        ) {
            revert DispatcherSelector(selector);
        }
        if (engine.code.length == 0) {
            revert EngineHasNoCode();
        }
        if (_routerDeclares(_venueRouter(), selector)) {
            revert RouterSelector(selector);
        }
        code = _deployHandler(engine, program);
        stored.code = code;
        stored.feeCap = feeCap;

        if (previous == address(0)) {
            emit HandlerAdded(selector, engine, code, feeCap);
            return code;
        }
        emit HandlerReplaced(selector, engine, code, feeCap);
    }

    /// @notice The handler registered for `selector`: its engine, the code contract its program is
    ///         kept in, and its fee cap. All zero when there is none.
    function handler(
        bytes4 selector
    ) external view returns (address engine, address code, uint256 feeCap) {
        Handler storage stored = _handlers()[selector];
        code = stored.code;
        if (code == address(0)) {
            return (address(0), address(0), 0);
        }
        feeCap = stored.feeCap;
        engine = _engineOf(code);
    }

    // =============================================================================
    // Dispatch
    // =============================================================================

    /// @notice Unreachable under a Pot, whose own `receive` answers plain transfers first; declared
    ///         so a plain transfer is never mistaken for a selector.
    receive() external payable { }

    /// @notice Every selector the Pot and this contract do not declare: the Router first, then the
    ///         registered handler. See the contract's notes.
    fallback() external payable {
        address router = _venueRouter();
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            calldatacopy(ptr, 0, calldatasize())
            let ok := delegatecall(gas(), router, ptr, calldatasize(), 0, 0)
            if ok {
                returndatacopy(ptr, 0, returndatasize())
                return(ptr, returndatasize())
            }

            // A decline is exactly `UnknownSelector(msg.sig)`, 36 bytes. Anything else is the
            // Router's answer, and is bubbled.
            let declined := 0
            if eq(returndatasize(), 36) {
                returndatacopy(0, 0, 36)
                // `UnknownSelector(bytes4)` is 0xc2a825f5. Its argument word must be this call's
                // selector, left-aligned and zero below, all 32 bytes of it.
                let sig := and(calldataload(0), shl(224, 0xffffffff))
                declined := and(eq(shr(224, mload(0)), 0xc2a825f5), eq(mload(4), sig))
            }
            if iszero(declined) {
                returndatacopy(ptr, 0, returndatasize())
                revert(ptr, returndatasize())
            }
        }
        _runHandler(msg.sig, router);
    }

    /// @dev Cook `selector`'s handler, or refuse. Never returns to the fallback.
    function _runHandler(
        bytes4 selector,
        address router
    ) private {
        Handler storage stored = _handlers()[selector];
        address code = stored.code;
        if (code == address(0)) {
            revert UnknownSelector(selector);
        }
        // Registration checked this against the venue Router of its day, but a handler survives
        // {upgradeRouter}. Behind this Router, a selector it declares can only arrive here as a
        // callee's revert the Router passed up: that revert is the answer.
        if (_routerDeclares(router, selector)) {
            revert UnknownSelector(selector);
        }
        _requireNoSwapInFlight();
        uint256 feeCap = stored.feeCap;
        _cookHandler(code, feeCap);
    }

    /// @dev Build `cook(engine, program ++ abi.encode(caller, value, data) ++ uint256(programLength))`
    ///      in place and call the Pot with it, value `min(selfbalance(), feeCap)`. Bubbles `cook`'s
    ///      raw answer. The trailing word is how a compiled program finds where it ends and its
    ///      arguments begin: it reads the last 32 bytes of its calldata.
    function _cookHandler(
        address code,
        uint256 feeCap
    ) private {
        bytes4 selector = IDispatchingPot.cook.selector;
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, selector)
            // The engine: the 20 bytes after the code contract's leading STOP, right-aligned.
            mstore(add(ptr, 4), 0)
            extcodecopy(code, add(ptr, 16), 1, 20)
            mstore(add(ptr, 36), 0x40)

            let programLength := sub(extcodesize(code), PROGRAM_OFFSET)
            let paddedData := and(add(calldatasize(), 31), not(31))
            // abi.encode(caller, value, data): three head words, the length, the padded data.
            let argsLength := add(0x80, paddedData)
            let inputLength := add(add(programLength, argsLength), 0x20)
            mstore(add(ptr, 68), inputLength)

            let input := add(ptr, 100)
            extcodecopy(code, input, PROGRAM_OFFSET, programLength)
            let args := add(input, programLength)
            // Zero the data's last word before anything is copied, so its padding is zero.
            mstore(add(add(args, 0x60), paddedData), 0)
            mstore(args, caller())
            mstore(add(args, 0x20), callvalue())
            mstore(add(args, 0x40), 0x60)
            mstore(add(args, 0x60), calldatasize())
            calldatacopy(add(args, 0x80), 0, calldatasize())
            mstore(add(args, argsLength), programLength)
            // And the tail of `cook`'s own `bytes` argument, whose length the program's leaves odd.
            mstore(add(input, inputLength), 0)
            let size := add(100, and(add(inputLength, 31), not(31)))

            let value := selfbalance()
            if lt(feeCap, value) { value := feeCap }
            let ok := call(gas(), address(), value, ptr, size, 0, 0)
            returndatacopy(ptr, 0, returndatasize())
            switch ok
            case 0 { revert(ptr, returndatasize()) }
            default { return(ptr, returndatasize()) }
        }
    }

    // =============================================================================
    // Internals
    // =============================================================================

    /// @dev {upgradeRouter}'s body. Every check runs before the no-op test, so an unchanged venue
    ///      answers the same refusals a changed one would.
    function _upgradeRouter() private {
        _requireOwnerOnOpenPot();
        _requireNoSwapInFlight();
        // Only a Pot minted on this Dispatcher has a venue to move. A Pot of an earlier generation
        // that names this contract as its Router stays unset: it does not adopt a venue here.
        address previous = _venueRouter();
        address current = IKitchenDeployer(IDispatchingPot(address(this)).kitchen()).router();
        if (current.code.length == 0) {
            revert RouterHasNoCode();
        }
        if (_routerDeclares(current, 0xffffffff)) {
            revert RouterMissingDecline();
        }
        if (current == previous) {
            return;
        }
        bytes32 slot = VENUE_ROUTER_LOCATION;
        assembly ("memory-safe") {
            sstore(slot, current)
        }
        emit RouterSet(current);
    }

    /// @dev The Pot's venue Router, read once per call frame; refuses an unset one, which would
    ///      otherwise delegatecall the zero address and answer every call with an empty success.
    function _venueRouter() private view returns (address router) {
        bytes32 slot = VENUE_ROUTER_LOCATION;
        assembly ("memory-safe") {
            router := sload(slot)
        }
        if (router == address(0)) {
            revert VenueRouterUnset();
        }
    }

    /// @dev {DispatcherStorage.handlers}, its only member, so at the namespace's own slot.
    function _handlers() private pure returns (mapping(bytes4 => Handler) storage handlers) {
        assembly ("memory-safe") {
            handlers.slot := DISPATCHER_LOCATION
        }
    }

    /// @dev The engine a handler's code contract names.
    function _engineOf(
        address code
    ) private view returns (address engine) {
        assembly ("memory-safe") {
            mstore(0, 0)
            extcodecopy(code, 12, 1, 20)
            engine := mload(0)
        }
    }

    /// @dev Whether the Router declares `selector`. The Router answers its own selectors first, so a
    ///      handler for one could only run when the Router passes up a callee's revert that happens
    ///      to read `UnknownSelector(selector)`, such as a venue's. The Router, called at its own
    ///      address with the bare selector, answers exactly `UnknownSelector(selector)` only from
    ///      its `fallback`: every function it declares takes arguments, so a bare call to one reverts
    ///      another way. Anything but that exact answer counts as declared, so this fails closed.
    function _routerDeclares(
        address router,
        bytes4 selector
    ) private view returns (bool) {
        (bool ok, bytes memory answer) = router.staticcall(abi.encodePacked(selector));
        return ok || keccak256(answer) != keccak256(abi.encodeWithSelector(UnknownSelector.selector, selector));
    }

    /// @dev Refuse while one of the Pot's swap legs is in flight. A view caller passes: it can open
    ///      no leg, and its handler cannot pay a fee anyway.
    function _requireNoSwapInFlight() private view {
        bytes32 slot = SWAP_IN_FLIGHT_SLOT;
        uint256 mark;
        assembly ("memory-safe") {
            mark := tload(slot)
        }
        if (mark != 0) {
            revert SwapInFlight();
        }
    }

    /// @dev The Pot's owner or the Pot itself, on a Private Pot whose Router is not fixed. The Pot's
    ///      kind is read from its immutables: a Private Pot with a movable Router has
    ///      `gateSalt == keccak256(abi.encode(owner, userSalt))`; a fixed one adds `true`, and a
    ///      Shared one has no owner. Neither ever delegates here, so this guards only against a
    ///      Router of theirs that does.
    function _requireOwnerOnOpenPot() private view {
        IDispatchingPot pot = IDispatchingPot(address(this));
        address owner = pot.owner();
        if (owner == address(0)) {
            revert SharedPot();
        }
        if (pot.gateSalt() != keccak256(abi.encode(owner, pot.userSalt()))) {
            revert RouterFixed();
        }
        if (msg.sender != owner && msg.sender != address(this)) {
            revert NotOwner();
        }
    }

    /// @dev CREATE a code contract `0x00 ++ engine ++ program`. Its leading STOP means calling it
    ///      runs nothing.
    function _deployHandler(
        address engine,
        bytes calldata program
    ) private returns (address code) {
        uint256 max = MAX_CODE_SIZE - PROGRAM_OFFSET;
        if (program.length > max) {
            revert ProgramTooLarge(program.length, max);
        }
        // PUSH2 <size> DUP1 PUSH1 0x0c PUSH1 0 CODECOPY PUSH1 0 RETURN: returns everything after
        // its own 12 bytes.
        bytes memory init = abi.encodePacked(
            hex"61", uint16(PROGRAM_OFFSET + program.length), hex"80600c6000396000f3", hex"00", engine, program
        );
        assembly ("memory-safe") {
            code := create(0, add(init, 0x20), mload(init))
        }
        if (code == address(0)) {
            revert HandlerNotDeployed();
        }
    }
}
