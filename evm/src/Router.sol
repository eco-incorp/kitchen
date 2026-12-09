// SPDX-License-Identifier: LicenseRef-Eco-Proprietary-1.1
// Copyright (c) 2025-2026 Eco, Inc. Licensed under the Eco, Inc. Proprietary License 1.1; see LICENSE.md.
pragma solidity ^0.8.19;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import { IHandlers } from "./interfaces/IHandlers.sol";
import { IMaverickV2Pool } from "./interfaces/IMaverickV2Pool.sol";
import {
    CLSwapParams,
    IBinPoolManager,
    ICLPoolManager,
    IVault,
    InfinityPoolKey
} from "./interfaces/IPancakeInfinity.sol";
import { IRouter } from "./interfaces/IRouter.sol";
import { IUniswapV3Pool } from "./interfaces/IUniswapV3Pool.sol";
import { BalanceDelta, Currency, IPoolManager, PoolKey, SwapParams as V4SwapParams } from "./interfaces/IUniswapV4.sol";

/// @dev Minimal view of the hosting {Pot}. The Router always executes as a delegatecall in the Pot's
///      context, so `IPot(address(this))` is the Pot: `inFlightEngine()` reads the engine the Pot's
///      in-flight `cook` is executing — the one a flash callback was written for, since the engine
///      is a `cook` argument rather than a constant — and a handler's call-mode run is a `cook` the
///      Pot makes of itself.
interface IPot {
    function inFlightEngine() external view returns (address);
    function owner() external view returns (address);
    function userSalt() external view returns (bytes32);
    function gateSalt() external view returns (bytes32);
    function cook(
        address engine,
        bytes calldata program
    ) external payable returns (bytes memory);
}

/// @title Router
/// @notice The Pot's swap surface: one exact-input method per callback venue family, and {flash};
///         and, through its fallback, the programs a Private Pot's owner registers to answer any
///         other selector ({IHandlers}).
/// @dev Generation 4. See {IRouter} for the contract every swap method shares, and
///      `docs/router-gen4.md` for why the surface is shaped this way. `docs/pot-handlers.md` covers
///      the handlers.
///
///      HOW A SWAP IS PAID. Every venue here sends its output and then calls back to be paid. Before
///      calling the venue, the swap records in transient storage which venue may call back and what
///      it may be paid: `tokenIn`, at most `amountIn`. The callback refuses any other caller and
///      consumes the record before anything else runs, so one swap pays at most once.
///
///      NO COOK-MODE HANDLER RUNS INSIDE A SWAP. That record, and what the callback paid, stay in
///      transient storage until the venue returns, so a cook-mode handler, which may swap, is refused
///      while one of the Pot's swaps or flashes is in flight ({_openLeg}, {SwapInFlight}).
///
///      NAMESPACE. Every transient slot below lives in the EXECUTING account's namespace, which under
///      a {Pot} is shared with everything that delegatecalls into it, the Sauce engine included. A
///      program running in the Pot must derive its own transient keys by hashing and must not write
///      these. The "SauceRouter.*" preimages name a contract that no longer exists; each string IS
///      its slot, so they are opaque identifiers rather than names to keep current.
contract Router is IRouter {
    using SafeERC20 for IERC20;

    // =============================================================================
    // Errors
    // =============================================================================

    /// @notice A callback came from an address that is not the venue the in-flight swap is driving.
    error UnauthorizedCallback();
    /// @notice A swap method was called by anything but the Pot itself.
    error UnauthorizedCaller();
    /// @notice A venue's deltas do not describe an exact-input swap: it asked to be paid on the output
    ///         lane, or reported owing input. Both lanes are as the venue reported them — the V3
    ///         family reports what the Pot owes as positive, V4 and Infinity as negative.
    error SettleDeltasNotExactInput(int256 inputDelta, int256 outputDelta);
    /// @notice A venue asked for more `tokenIn` than `amountIn`.
    error InputExceedsAuthorized(uint256 requested, uint256 authorized);
    /// @notice `amountIn` does not fit the venue's signed amount as a positive exact input.
    error AmountInTooLarge(uint256 amountIn);
    /// @notice {flash} was handed no program to run.
    error EmptyProgram();
    /// @notice {flash}'s `swap` is not a call to one of the five swap methods.
    error UnknownSwap(bytes4 selector);

    /// @notice The key's currency for the requested direction is not the token the caller named.
    error InputTokenMismatch(address named, address keyed);

    /// @notice An unlock/lock payload whose slices do not lie inside it.
    /// @dev Its own error rather than {UnauthorizedCallback}: the sender gates raise that one, so
    ///      sharing it left the tamper tests unable to tell "bounds check fired" from "sender check
    ///      fired" by the revert data alone.
    error PayloadOutOfBounds();
    /// @notice The venue handed back a callback program other than the one {flash} armed.
    error CallbackMismatch();
    /// @notice The venue of a {flash} swap never called back, so its callback program never ran.
    error CallbackNotRun();

    /// @notice The Pot was called with a selector that neither it nor this Router declares, and no
    ///         handler answers it.
    error UnknownSelector(bytes4 selector);
    /// @notice A handler or an interface was registered, or a handler reached, on a Shared Pot.
    error SharedPot();
    /// @notice A handler or an interface was registered, or a handler reached, on a Private Pot whose
    ///         Router is fixed.
    error RouterFixed();
    /// @notice {IHandlers.setHandler} or {IHandlers.setInterface} from anything but the Pot's owner or
    ///         the Pot itself.
    error NotOwner();
    /// @notice {IHandlers.setHandler} named an engine with no code.
    error EngineHasNoCode();
    /// @notice {IHandlers.setHandler}'s program does not fit one contract's code beside its engine.
    error ProgramTooLarge(uint256 length, uint256 max);
    /// @notice The CREATE2 of a handler's code contract failed.
    error HandlerNotDeployed();
    /// @notice A cook-mode handler was reached while one of this Pot's swaps or flashes was in
    ///         flight: something the leg called, called the Pot back.
    error SwapInFlight();

    // =============================================================================
    // Constants
    // =============================================================================

    /// @dev The sqrt-price range of a V3/V4/Infinity CL pool (Uniswap V3 TickMath, ticks ±887272).
    ///      A price limit of 0 means none, and becomes the boundary one step inside this range.
    uint160 internal constant MIN_SQRT_RATIO = 4_295_128_739;
    uint160 internal constant MAX_SQRT_RATIO = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342;

    /// @dev Maverick's callback-funding mode needs non-empty swap data; empty data selects its
    ///      pre-paid mode, which never calls back. A plain swap sends this one byte.
    bytes internal constant MAVERICK_CALLBACK_MODE = hex"01";

    /// @dev V3 context: [0] the pool (the gate), [1] `tokenIn` with `zeroForOne` in bit 160,
    ///      [2] `amountIn`, the most the callback may pay.
    bytes32 private constant V3_CONTEXT_SLOT = keccak256("SauceRouter.v3Context");
    /// @dev Maverick context: [0] the pool (the gate), [1] `tokenIn`, [2] `amountIn`.
    bytes32 private constant MAVERICK_CONTEXT_SLOT = keccak256("SauceRouter.maverickV2Context");
    /// @dev The PoolManager the in-flight V4 unlock was sent to.
    bytes32 private constant V4_CONTEXT_SLOT = keccak256("SauceRouter.v4Context");
    /// @dev The Vault the in-flight Infinity lock was sent to.
    bytes32 private constant INFINITY_CONTEXT_SLOT = keccak256("SauceRouter.infinityContext");
    /// @dev `keccak256(keccak256(program), venue)` of what {flash} armed, or 0. The program itself
    ///      travels through the venue — see {flash} — so only this word is held here, binding the
    ///      program to the venue whose callback may run it.
    bytes32 private constant CALLBACK_SLOT = keccak256("SauceRouter.flashFragment");
    /// @dev Nonzero while one of this Pot's swaps or flashes is in flight ({_openLeg}). A cook-mode
    ///      handler is refused while it is set ({SwapInFlight}).
    bytes32 private constant SWAP_IN_FLIGHT_SLOT = keccak256("SauceRouter.swapInFlight");

    /// @dev A handler's code contract opens with STOP and its engine: the program starts here.
    uint256 private constant PROGRAM_OFFSET = 21;
    /// @dev EIP-170's ceiling on deployed code, which a handler's code contract must fit.
    uint256 private constant MAX_CODE_SIZE = 24_576;
    /// @dev Init code returning everything after its own 10 bytes: PUSH2 <size> DUP1 PUSH1 0x0a
    ///      RETURNDATASIZE CODECOPY RETURNDATASIZE RETURN. `<size>` is spliced in by {_deployHandler}.
    bytes7 private constant COPY_RETURN_TAIL = 0x80600a3d393df3;
    /// @dev ERC-165's own interface id, and the one id ERC-165 requires every contract to deny.
    bytes4 private constant ERC165_ID = 0x01ffc9a7;
    bytes4 private constant INVALID_ID = 0xffffffff;

    /// @dev A selector's handler: the code contract `0x00 ++ engine ++ program` its program is kept
    ///      in, and whether it runs as a view (read-only, no fee) or as a cook. One storage word, the
    ///      flag in the byte above the address. (`view` is a reserved word, hence `isView`.)
    struct Handler {
        address bytecode;
        bool isView;
    }

    /// @notice ERC-7201 namespaced storage for the handler records, in the Pot's storage.
    /// @dev Written by {_setHandler}, read by the fallback, {_runReadOnly} and {_handler}.
    ///
    ///      The Router declares no sequential storage (CI holds it to that), and this is why it
    ///      matters: whatever the Router stores, it stores in every Pot that runs it, written on
    ///      behalf of whoever reaches the code that writes it. Only {_setHandler} writes here, and
    ///      only for the Pot's owner or the Pot itself.
    /// @custom:storage-location erc7201:sauce.storage.Handlers
    struct HandlerStorage {
        mapping(bytes4 selector => Handler) handlers;
    }

    // keccak256(abi.encode(uint256(keccak256("sauce.storage.Handlers")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant HANDLERS_LOCATION = 0x3ede71929532386d53b5e25665f65f4ad4a552935973d8ba46f290dd0524c500;

    /// @notice ERC-7201 namespaced storage for the interfaces the Pot declares through ERC-165.
    /// @dev Written by {_setInterface} alone, for the Pot's owner or the Pot itself; read by
    ///      {_supportsInterface}.
    /// @custom:storage-location erc7201:sauce.storage.Interfaces
    struct InterfaceStorage {
        mapping(bytes4 interfaceId => bool) supported;
    }

    // keccak256(abi.encode(uint256(keccak256("sauce.storage.Interfaces")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant INTERFACES_LOCATION = 0x99b3efc2afff06a288b0539bd1133d6df6b4bb3a023c886d2f313f67c9b57800;

    // =============================================================================
    // Modifiers
    // =============================================================================

    /// @dev Under a {Pot}'s delegatecall `address(this)` is the Pot, so only code executing as the Pot
    ///      — a program its owner cooked — passes. Pools, tokens and outside callers do not.
    modifier onlySelf() {
        if (msg.sender != address(this)) {
            revert UnauthorizedCaller();
        }
        _;
    }

    /// @dev Marks one of this Pot's swap legs in flight until {_closeLeg}: the call to its venue,
    ///      every callback the venue makes, the payment made inside them and a {flash} program's
    ///      run. The fallback refuses a cook-mode handler while the mark is set ({SwapInFlight}),
    ///      so nothing the leg calls — the venue, a hook, a token, the program itself — can run
    ///      one that swaps or flashes over the leg's transient record: its venue, what it may pay,
    ///      what it paid, the armed program's hash.
    ///
    ///      OPENED AFTER THE CHECKS, NOT ON ENTRY. {_swapV3}, {_swapMaverickV2}, {_unlock} and
    ///      {_lock} are the only code that calls a venue, for the five swap methods and {flash}
    ///      alike. Each opens the leg after the checks that answer without a write, right before
    ///      it writes the venue's context, and closes it as soon as the venue returns; {flash} arms
    ///      its program's hash before that, with no call in between. So whatever answered a static
    ///      caller before the mark still does: a swap of nothing returns (0, 0) having written
    ///      nothing, and {AmountInTooLarge} and {flash}'s {EmptyProgram} revert with their own
    ///      data.
    ///
    ///      SAVED AND RESTORED, not set and cleared. A {flash} program runs legs of its own as the
    ///      Pot; each marks itself and, returning, puts back the mark it found, so the outer leg is
    ///      still marked when its program goes on. A leg that reverts takes its mark with it. A view
    ///      handler needs no check: it runs under a STATICCALL, which can write no transient storage,
    ///      so it can neither open a leg nor disturb one.
    ///
    ///      Answers the mark it found: nonzero inside another leg, zero otherwise.
    function _openLeg() private returns (uint256 outer) {
        bytes32 inFlightSlot = SWAP_IN_FLIGHT_SLOT;
        assembly ("memory-safe") {
            outer := tload(inFlightSlot)
            tstore(inFlightSlot, 1)
        }
    }

    /// @dev {_openLeg}'s other half, as soon as the leg's venue returns: put back the mark it
    ///      found.
    function _closeLeg(
        uint256 outer
    ) private {
        bytes32 inFlightSlot = SWAP_IN_FLIGHT_SLOT;
        assembly ("memory-safe") {
            tstore(inFlightSlot, outer)
        }
    }

    receive() external payable { }

    // =============================================================================
    // Swaps
    // =============================================================================

    /// @inheritdoc IRouter
    function swapV3(
        address pool,
        address tokenIn,
        bool zeroForOne,
        uint256 amountIn,
        uint160 sqrtPriceLimitX96,
        address recipient
    ) external onlySelf returns (uint256 amountInUsed, uint256 amountOut) {
        return _swapV3(pool, tokenIn, zeroForOne, amountIn, sqrtPriceLimitX96, recipient, "");
    }

    /// @inheritdoc IRouter
    function swapMaverickV2(
        address pool,
        address tokenIn,
        bool tokenAIn,
        uint256 amountIn,
        int32 tickLimit,
        address recipient
    ) external onlySelf returns (uint256 amountInUsed, uint256 amountOut) {
        return _swapMaverickV2(pool, tokenIn, tokenAIn, amountIn, tickLimit, recipient, MAVERICK_CALLBACK_MODE);
    }

    /// @inheritdoc IRouter
    function swapV4(
        address poolManager,
        PoolKey calldata,
        address,
        bool,
        uint256 amountIn,
        uint160,
        address
    ) external onlySelf returns (uint256 amountInUsed, uint256 amountOut) {
        return _unlock(poolManager, amountIn);
    }

    /// @inheritdoc IRouter
    function swapInfinityCL(
        address vault,
        InfinityPoolKey calldata,
        address,
        bool,
        uint256 amountIn,
        uint160,
        address
    ) external onlySelf returns (uint256 amountInUsed, uint256 amountOut) {
        return _lock(vault, amountIn, uint256(type(int256).max));
    }

    /// @inheritdoc IRouter
    function swapInfinityBin(
        address vault,
        InfinityPoolKey calldata,
        address,
        bool,
        uint256 amountIn,
        address
    ) external onlySelf returns (uint256 amountInUsed, uint256 amountOut) {
        return _lock(vault, amountIn, uint256(uint128(type(int128).max)));
    }

    /// @inheritdoc IRouter
    /// @dev The program rides the venue's own callback channel: the `data` argument a V3 or Maverick
    ///      pool hands back to its callback, and for V4 and Infinity the unlock/lock payload, which is
    ///      this call's calldata. A venue forwards those bytes, but nothing stops a dishonest one
    ///      from forwarding others, and the callback runs them AS THE POT. So {flash} records the
    ///      program's hash, bound to the swap's venue, before the swap, and the callback runs only
    ///      bytes matching it from that venue, clearing the record first. Carrying the hash rather
    ///      than the program in transient storage costs one slot however long the program is.
    ///
    ///      `swap` is decoded and dispatched here rather than re-entered, so the swap runs through
    ///      the same internal path its plain method does, with the program as its venue data.
    function flash(
        bytes calldata callback,
        bytes calldata swap
    ) external onlySelf returns (uint256 amountInUsed, uint256 amountOut) {
        if (callback.length == 0) {
            revert EmptyProgram();
        }
        bytes32 slot = CALLBACK_SLOT;
        bytes32 armed;
        bytes32 outerArmed;
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            calldatacopy(ptr, callback.offset, callback.length)
            // The venue is the first word of every swap's arguments: the pool, manager or vault. A
            // short `swap` reverts in its decode below, whatever is armed here.
            let venue
            if gt(swap.length, 35) {
                venue := and(calldataload(add(swap.offset, 4)), 0xffffffffffffffffffffffffffffffffffffffff)
            }
            mstore(0, keccak256(ptr, callback.length))
            mstore(0x20, venue)
            armed := keccak256(0, 0x40)
            // What this flash found armed, put back below: a flash run inside an outer flash's venue
            // call would otherwise leave the outer one disarmed, and its venue paid.
            outerArmed := tload(slot)
            tstore(slot, armed)
        }

        if (swap.length < 4) {
            revert UnknownSwap(bytes4(swap));
        }
        bytes4 selector = bytes4(swap);
        bytes calldata args = swap[4:];
        if (selector == IRouter.swapV3.selector) {
            (address pool, address tokenIn, bool zeroForOne, uint256 amountIn, uint160 limit, address recipient) =
                abi.decode(args, (address, address, bool, uint256, uint160, address));
            (amountInUsed, amountOut) = _swapV3(pool, tokenIn, zeroForOne, amountIn, limit, recipient, callback);
        } else if (selector == IRouter.swapMaverickV2.selector) {
            (address pool, address tokenIn, bool tokenAIn, uint256 amountIn, int32 tickLimit, address recipient) =
                abi.decode(args, (address, address, bool, uint256, int32, address));
            (amountInUsed, amountOut) =
                _swapMaverickV2(pool, tokenIn, tokenAIn, amountIn, tickLimit, recipient, callback);
        } else if (selector == IRouter.swapV4.selector) {
            (address poolManager,,,, uint256 amountIn) = abi.decode(args, (address, PoolKey, address, bool, uint256));
            (amountInUsed, amountOut) = _unlock(poolManager, amountIn);
        } else if (selector == IRouter.swapInfinityCL.selector) {
            (address vault,,,, uint256 amountIn) = abi.decode(args, (address, InfinityPoolKey, address, bool, uint256));
            (amountInUsed, amountOut) = _lock(vault, amountIn, uint256(type(int256).max));
        } else if (selector == IRouter.swapInfinityBin.selector) {
            (address vault,,,, uint256 amountIn) = abi.decode(args, (address, InfinityPoolKey, address, bool, uint256));
            (amountInUsed, amountOut) = _lock(vault, amountIn, uint256(uint128(type(int128).max)));
        } else {
            revert UnknownSwap(selector);
        }

        // Still armed means no callback ran it: the venue never called back, or was never called
        // (a zero `amountIn`).
        assembly ("memory-safe") {
            armed := tload(slot)
            tstore(slot, outerArmed)
        }
        if (armed != 0) {
            revert CallbackNotRun();
        }
    }

    // =============================================================================
    // Uniswap V3 family
    // =============================================================================

    function _swapV3(
        address pool,
        address tokenIn,
        bool zeroForOne,
        uint256 amountIn,
        uint160 sqrtPriceLimitX96,
        address recipient,
        bytes memory data
    ) private returns (uint256 amountInUsed, uint256 amountOut) {
        uint256 paid;
        uint256 outerReceipt;
        if (amountIn == 0) {
            return (0, 0);
        }
        // Positive is exact input to the V3 family; an `amountIn` past int256's range would wrap into
        // a negative amount, which the pool reads as an exact output.
        if (amountIn > uint256(type(int256).max)) {
            revert AmountInTooLarge(amountIn);
        }
        bytes32 slot = V3_CONTEXT_SLOT;
        uint256 outer = _openLeg();
        assembly ("memory-safe") {
            // The receipt this leg found, put back below: the slot is per account, not per frame, so
            // a leg run inside an outer leg's pool call would otherwise leave its own payment there.
            outerReceipt := tload(add(slot, 3))
            tstore(slot, pool)
            tstore(add(slot, 1), or(tokenIn, shl(160, zeroForOne)))
            tstore(add(slot, 2), amountIn)
            // Cleared, not merely written by the callback: a pool that never calls back must leave
            // zero here rather than an earlier leg's figure.
            tstore(add(slot, 3), 0)
        }

        (int256 amount0, int256 amount1) = IUniswapV3Pool(pool)
            .swap(recipient, zeroForOne, int256(amountIn), _priceLimit(sqrtPriceLimitX96, zeroForOne), data);

        // The callback closed the gate; close it again for a pool that never called back.
        assembly ("memory-safe") {
            tstore(slot, 0)
        }
        _closeLeg(outer);

        (int256 inputDelta, int256 outputDelta) = zeroForOne ? (amount0, amount1) : (amount1, amount0);
        if (inputDelta < 0 || outputDelta > 0) {
            revert SettleDeltasNotExactInput(inputDelta, outputDelta);
        }
        // `amountInUsed` IS WHAT THIS ROUTER PAID, not what the pool reports it took. The callback
        // pays whatever `inputDelta` the pool asks for there, and nothing ties that to the deltas
        // returned here: a dishonest pool can take the full `amountIn` in the callback and then
        // return (0, 0), which passes the check above. A consumer splitting an aggregate across
        // legs with `remaining -= amountInUsed` would re-offer input the Pot has already spent,
        // and an output-only floor cannot see it.
        assembly ("memory-safe") {
            paid := tload(add(slot, 3))
            tstore(add(slot, 3), outerReceipt)
        }
        return (paid, uint256(-outputDelta));
    }

    /// @notice Uniswap V3 swap callback. Guarded by {_handleV3Callback}.
    function uniswapV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external {
        _handleV3Callback(amount0Delta, amount1Delta, data);
    }

    /// @notice PancakeSwap V3 swap callback. Guarded by {_handleV3Callback}.
    function pancakeV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external {
        _handleV3Callback(amount0Delta, amount1Delta, data);
    }

    /// @notice Algebra swap callback (Camelot V3, QuickSwap V3 and other Algebra forks). Algebra's
    ///         pool `swap` has Uniswap V3's selector; only the re-entry is renamed.
    function algebraSwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external {
        _handleV3Callback(amount0Delta, amount1Delta, data);
    }

    /// @notice Synthra V3 swap callback: a Uniswap V3 fork with Uniswap's pool selectors and a
    ///         renamed re-entry taking Uniswap's arguments.
    function synthraV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external {
        _handleV3Callback(amount0Delta, amount1Delta, data);
    }

    /// @notice UnitFlow V3 swap callback: the same shape as Synthra's.
    function unitFlowV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external {
        _handleV3Callback(amount0Delta, amount1Delta, data);
    }

    /// @notice HyperSwap V3 swap callback: a Uniswap V3 fork on HyperEVM, the same shape as
    ///         Synthra's. Its pools call back under this name only.
    function hyperswapV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external {
        _handleV3Callback(amount0Delta, amount1Delta, data);
    }

    /// @dev The one handler behind all six V3-family names. In order:
    ///        1. `msg.sender` must be the pool the in-flight swap is driving.
    ///        2. The gate is closed before anything else runs, so the record pays ONE callback; a
    ///           second, under any of the six names, is refused.
    ///        3. Only the requested input lane is paid, only in `tokenIn`, never more than
    ///           `amountIn`. WHICH lane is the input is the direction the swap recorded, never read
    ///           off the deltas, so the pool cannot choose it.
    ///        4. A {flash} program runs after all of that and before the payment, so it pays out of
    ///           what the Pot holds by then. Every field is in locals first, so a nested swap inside
    ///           the program can reuse the record without changing this payment.
    function _handleV3Callback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) private {
        bytes32 slot = V3_CONTEXT_SLOT;
        address expectedPool;
        assembly ("memory-safe") {
            expectedPool := tload(slot)
        }
        if (msg.sender != expectedPool) {
            revert UnauthorizedCallback();
        }
        uint256 packed;
        uint256 allowance;
        assembly ("memory-safe") {
            tstore(slot, 0)
            packed := tload(add(slot, 1))
            allowance := tload(add(slot, 2))
        }

        (int256 inputDelta, int256 outputDelta) =
            (packed >> 160) != 0 ? (amount0Delta, amount1Delta) : (amount1Delta, amount0Delta);
        // Both lanes are checked here as {_swapV3} checks the deltas it is returned: an input lane
        // below zero is a pool owing the Pot, which an exact-input swap never asks, and recorded below
        // it would read as an enormous spend.
        if (inputDelta < 0 || outputDelta > 0) {
            revert SettleDeltasNotExactInput(inputDelta, outputDelta);
        }
        // `allowance` is at most int256's maximum: the swap refused anything larger.
        if (inputDelta > int256(allowance)) {
            revert InputExceedsAuthorized(uint256(inputDelta), allowance);
        }

        _runCallback(data);

        // RECORDED UNCONDITIONALLY, and only the transfer is guarded. Writing this inside the
        // guard leaves a zero-paying leg reporting whatever is already in the slot rather than the
        // zero it was cleared to. {_swapV3} must report zero for a leg that moved nothing; a leg
        // run by the program or the pool restores the figure it found when it ends.
        assembly ("memory-safe") {
            tstore(add(slot, 3), inputDelta)
        }
        if (inputDelta > 0) {
            IERC20(address(uint160(packed))).safeTransfer(msg.sender, uint256(inputDelta));
        }
    }

    // =============================================================================
    // Maverick V2
    // =============================================================================

    function _swapMaverickV2(
        address pool,
        address tokenIn,
        bool tokenAIn,
        uint256 amountIn,
        int32 tickLimit,
        address recipient,
        bytes memory data
    ) private returns (uint256 amountInUsed, uint256 amountOut) {
        if (amountIn == 0) {
            return (0, 0);
        }
        bytes32 slot = MAVERICK_CONTEXT_SLOT;
        uint256 outerReceipt;
        uint256 outer = _openLeg();
        assembly ("memory-safe") {
            // Restored below, as in {_swapV3}.
            outerReceipt := tload(add(slot, 3))
            tstore(slot, pool)
            tstore(add(slot, 1), tokenIn)
            tstore(add(slot, 2), amountIn)
            tstore(add(slot, 3), 0)
        }

        // `exactOutput` is the one place this venue could be asked for an exact output, and it is a
        // constant.
        (amountInUsed, amountOut) = IMaverickV2Pool(pool)
            .swap(
                recipient,
                IMaverickV2Pool.SwapParams({
                    amount: amountIn, tokenAIn: tokenAIn, exactOutput: false, tickLimit: tickLimit
                }),
                data
            );

        // As for {_swapV3}: the pool's `amountIn` is its own claim, while the callback pays what
        // the pool asked for there. Report what left the Pot.
        assembly ("memory-safe") {
            tstore(slot, 0)
            amountInUsed := tload(add(slot, 3))
            tstore(add(slot, 3), outerReceipt)
        }
        _closeLeg(outer);
    }

    /// @notice Maverick V2 swap callback.
    /// @dev Guarded like {_handleV3Callback}: the in-flight pool only, once, at most `amountIn`. The
    ///      token paid is the swap's `tokenIn`, never the token this callback names.
    function maverickV2SwapCallback(
        IERC20,
        uint256 amountIn,
        uint256,
        bytes calldata data
    ) external {
        bytes32 slot = MAVERICK_CONTEXT_SLOT;
        address expectedPool;
        assembly ("memory-safe") {
            expectedPool := tload(slot)
        }
        if (msg.sender != expectedPool) {
            revert UnauthorizedCallback();
        }
        address tokenIn;
        uint256 allowance;
        assembly ("memory-safe") {
            tstore(slot, 0)
            tokenIn := tload(add(slot, 1))
            allowance := tload(add(slot, 2))
        }
        if (amountIn > allowance) {
            revert InputExceedsAuthorized(amountIn, allowance);
        }

        _runCallback(data);

        // Recorded unconditionally, for the reason {_handleV3Callback} gives.
        assembly ("memory-safe") {
            tstore(add(slot, 3), amountIn)
        }
        // Zero is free here too, as it is for V3 (`inputDelta > 0`) and V4/Infinity (`owed != 0`):
        // a token that rejects a zero-value transfer must not fail a swap that moved nothing.
        if (amountIn != 0) {
            IERC20(tokenIn).safeTransfer(msg.sender, amountIn);
        }
    }

    // =============================================================================
    // Uniswap V4 and PancakeSwap Infinity (flash accounting)
    // =============================================================================

    /// @dev The unlock payload is this call's own calldata — a `swapV4` call, or a {flash} call
    ///      carrying one — so the arguments are encoded once, by the program, and decoded once, in
    ///      {unlockCallback}.
    function _unlock(
        address poolManager,
        uint256 amountIn
    ) private returns (uint256 amountInUsed, uint256 amountOut) {
        if (amountIn == 0) {
            return (0, 0);
        }
        // Negative is exact input to V4; past int256's range the negation would not be negative.
        if (amountIn > uint256(type(int256).max)) {
            revert AmountInTooLarge(amountIn);
        }
        bytes32 slot = V4_CONTEXT_SLOT;
        uint256 outer = _openLeg();
        assembly ("memory-safe") {
            tstore(slot, poolManager)
        }
        bytes memory result = IPoolManager(poolManager).unlock(msg.data);
        assembly ("memory-safe") {
            tstore(slot, 0)
        }
        _closeLeg(outer);
        return abi.decode(result, (uint256, uint256));
    }

    /// @dev {_unlock}'s Infinity twin: the lock payload is this call's calldata. `maxAmountIn` is the
    ///      largest input the pool type's signed amount carries as a negative.
    function _lock(
        address vault,
        uint256 amountIn,
        uint256 maxAmountIn
    ) private returns (uint256 amountInUsed, uint256 amountOut) {
        if (amountIn == 0) {
            return (0, 0);
        }
        if (amountIn > maxAmountIn) {
            revert AmountInTooLarge(amountIn);
        }
        bytes32 slot = INFINITY_CONTEXT_SLOT;
        uint256 outer = _openLeg();
        assembly ("memory-safe") {
            tstore(slot, vault)
        }
        bytes memory result = IVault(vault).lock(msg.data);
        assembly ("memory-safe") {
            tstore(slot, 0)
        }
        _closeLeg(outer);
        return abi.decode(result, (uint256, uint256));
    }

    /// @notice Uniswap V4 unlock callback: swap, take the output, run any {flash} program, settle.
    /// @dev `msg.sender` must be the manager the in-flight swap unlocked, and it is answered once: the
    ///      record is consumed before the swap. TRUST, as in generation 3: the payload is the
    ///      manager's to forward and is decoded, not pinned. The canonical PoolManager forwards it
    ///      verbatim, so against it the only adversary is a hook, and {_settleExactInput} refuses what
    ///      a hook could ask for beyond the swap. A program naming any OTHER manager trusts it with
    ///      every balance and allowance the Pot holds, since such a manager can forge the key, and so
    ///      the currency paid.
    function unlockCallback(
        bytes calldata data
    ) external returns (bytes memory) {
        address expected;
        bytes32 slot = V4_CONTEXT_SLOT;
        assembly ("memory-safe") {
            expected := tload(slot)
        }
        if (msg.sender != expected) {
            revert UnauthorizedCallback();
        }
        // Consumed before the swap, as the V3 and Maverick gates are: one unlock, one callback.
        assembly ("memory-safe") {
            tstore(slot, 0)
        }

        (bytes4 selector, bytes calldata args, bytes calldata callback) = _payload(data);
        // The structural check `lockAcquired` performs for its two pool types, which this family
        // skipped: a manager forwarding a `swapInfinityBin`- or `flash`-shaped payload was
        // mis-decoded as a six-tuple rather than refused. Same trust boundary either way, but one
        // comparison says so.
        if (selector != IRouter.swapV4.selector) {
            revert UnknownSwap(selector);
        }
        (
            ,
            PoolKey memory key,
            address tokenIn,
            bool zeroForOne,
            uint256 amountIn,
            uint160 sqrtPriceLimitX96,
            address recipient
        ) = abi.decode(args, (address, PoolKey, address, bool, uint256, uint160, address));

        BalanceDelta delta = IPoolManager(msg.sender)
            .swap(
                key,
                V4SwapParams({
                    zeroForOne: zeroForOne,
                    amountSpecified: -int256(amountIn),
                    sqrtPriceLimitX96: _priceLimit(sqrtPriceLimitX96, zeroForOne)
                }),
                ""
            );
        return
            _settleExactInput(key.currency0, key.currency1, tokenIn, zeroForOne, delta, amountIn, recipient, callback);
    }

    /// @notice PancakeSwap Infinity lock callback, for both pool types: the payload's selector says
    ///         which. Otherwise {unlockCallback}'s, Vault for PoolManager, trust included — the swap
    ///         goes to the manager named in the key, which the Vault forwards.
    function lockAcquired(
        bytes calldata data
    ) external returns (bytes memory) {
        address expected;
        bytes32 slot = INFINITY_CONTEXT_SLOT;
        assembly ("memory-safe") {
            expected := tload(slot)
        }
        if (msg.sender != expected) {
            revert UnauthorizedCallback();
        }
        // Consumed before the swap, as the V3 and Maverick gates are: one lock, one callback.
        assembly ("memory-safe") {
            tstore(slot, 0)
        }

        (bytes4 selector, bytes calldata args, bytes calldata callback) = _payload(data);
        InfinityPoolKey memory key;
        address tokenIn;
        bool zeroForOne;
        uint256 amountIn;
        address recipient;
        BalanceDelta delta;
        if (selector == IRouter.swapInfinityCL.selector) {
            uint160 sqrtPriceLimitX96;
            (, key, tokenIn, zeroForOne, amountIn, sqrtPriceLimitX96, recipient) =
                abi.decode(args, (address, InfinityPoolKey, address, bool, uint256, uint160, address));
            delta = ICLPoolManager(key.poolManager)
                .swap(
                    key,
                    CLSwapParams({
                        zeroForOne: zeroForOne,
                        amountSpecified: -int256(amountIn),
                        sqrtPriceLimitX96: _priceLimit(sqrtPriceLimitX96, zeroForOne)
                    }),
                    ""
                );
        } else if (selector == IRouter.swapInfinityBin.selector) {
            (, key, tokenIn, zeroForOne, amountIn, recipient) =
                abi.decode(args, (address, InfinityPoolKey, address, bool, uint256, address));
            delta = IBinPoolManager(key.poolManager).swap(key, zeroForOne, -int128(int256(amountIn)), "");
        } else {
            revert UnknownSwap(selector);
        }
        return
            _settleExactInput(key.currency0, key.currency1, tokenIn, zeroForOne, delta, amountIn, recipient, callback);
    }

    /// @dev The swap call inside an unlock/lock payload, and the {flash} program riding with it. The
    ///      payload is the entry point's calldata: a swap call, or a {flash} call wrapping one.
    ///
    ///      The offsets are read raw because Solidity decodes `bytes` only into memory. They are the
    ///      ABI head of a {flash} call this Router already accepted, so they were bounds-checked on
    ///      the way in; a payload a manager altered is held to the same bounds here, and a slice that
    ///      would start or end outside `data` is refused.
    function _payload(
        bytes calldata data
    ) private pure returns (bytes4 selector, bytes calldata args, bytes calldata callback) {
        selector = bytes4(data);
        if (selector != IRouter.flash.selector) {
            return (selector, data[4:], data[0:0]);
        }
        bytes calldata swap;
        bool inBounds;
        assembly ("memory-safe") {
            // An ABI head's offsets count from the arguments, which start after the selector. Each
            // slice is measured from there and held to what is left after it, so no sum can wrap and
            // every slice lies inside `data`. A failed term zeroes `inBounds`, so the terms after it
            // may compute garbage without mattering.
            let head := add(data.offset, 4)
            let size := sub(data.length, 4)
            inBounds := gt(size, 63)
            let rel := calldataload(head)
            inBounds := and(inBounds, iszero(gt(rel, sub(size, 32))))
            callback.length := calldataload(add(head, rel))
            callback.offset := add(add(head, rel), 32)
            inBounds := and(inBounds, iszero(gt(callback.length, sub(sub(size, rel), 32))))
            rel := calldataload(add(head, 32))
            inBounds := and(inBounds, iszero(gt(rel, sub(size, 32))))
            swap.length := calldataload(add(head, rel))
            swap.offset := add(add(head, rel), 32)
            inBounds := and(inBounds, iszero(gt(swap.length, sub(sub(size, rel), 32))))
            inBounds := and(inBounds, iszero(lt(swap.length, 4)))
        }
        if (!inBounds) {
            revert PayloadOutOfBounds();
        }
        return (bytes4(swap), swap[4:], callback);
    }

    /// @dev Settle one exact-input swap's deltas, V4 and Infinity alike (the Vault answers the same
    ///      `take`/`sync`/`settle` as the PoolManager, which is `msg.sender` here):
    ///        1. The input lane must be owed and the output lane owing, and the input owed must not
    ///           exceed `amountIn`. A hook's return delta can move either lane; what it moves past an
    ///           exact input is refused rather than paid.
    ///        2. TAKE the output, then run any {flash} program, then SETTLE the input. The manager
    ///           checks deltas only when the unlock/lock exits, so for a plain swap the order is
    ///           immaterial; for a flash it is what lets the program spend the output to raise the
    ///           input, and the exit check is what fails a program that left the Pot short.
    function _settleExactInput(
        Currency currency0,
        Currency currency1,
        address tokenIn,
        bool zeroForOne,
        BalanceDelta delta,
        uint256 amountIn,
        address recipient,
        bytes calldata callback
    ) private returns (bytes memory) {
        int256 amount0;
        int256 amount1;
        // BalanceDelta packs amount0 in the upper 128 bits and amount1 in the lower.
        assembly ("memory-safe") {
            amount0 := sar(128, delta)
            amount1 := signextend(15, delta)
        }
        (int256 inputDelta, int256 outputDelta) = zeroForOne ? (amount0, amount1) : (amount1, amount0);
        if (inputDelta > 0 || outputDelta < 0) {
            revert SettleDeltasNotExactInput(inputDelta, outputDelta);
        }
        uint256 owed = uint256(-inputDelta);
        if (owed > amountIn) {
            revert InputExceedsAuthorized(owed, amountIn);
        }
        uint256 out = uint256(outputDelta);
        (Currency currencyIn, Currency currencyOut) = zeroForOne ? (currency0, currency1) : (currency1, currency0);
        // WHICH TOKEN LEAVES THE POT IS THE CALLER'S TO NAME, as it is for V3 and Maverick. Without
        // this, `zeroForOne` alone picks it: a key sorted on a different view of the pair than the
        // caller's — a native-keyed pool whose caller sorted the wrapped token — flips the
        // direction, and the Pot settles up to `amountIn` of the currency it did not mean to sell,
        // which for a pair of unequal decimals is not even a comparable amount.
        if (Currency.unwrap(currencyIn) != tokenIn) {
            revert InputTokenMismatch(tokenIn, Currency.unwrap(currencyIn));
        }

        IPoolManager manager = IPoolManager(msg.sender);
        if (out != 0) {
            manager.take(currencyOut, recipient, out);
        }

        _runCallback(callback);

        if (owed != 0) {
            address token = Currency.unwrap(currencyIn);
            if (token == address(0)) {
                // Native input: the manager credits `msg.value`, and the Pot must already hold it.
                manager.settle{ value: owed }();
            } else {
                manager.sync(currencyIn);
                IERC20(token).safeTransfer(address(manager), owed);
                manager.settle();
            }
        }
        return abi.encode(owed, out);
    }

    // =============================================================================
    // Handlers
    // =============================================================================

    /// @notice Every selector neither the Pot nor this Router declares. {IHandlers}' own five are
    ///         answered here; any other runs the program the Pot's owner registered for it, as a view
    ///         or as a cook, and answers what it returns.
    /// @dev {IHandlers} is answered here rather than as functions so that the swaps' dispatcher keeps
    ///      its shape: declared there, its five functions would add to the dispatch every swap leg
    ///      pays, which no handler run needs. Here they cost a handler run a few comparisons.
    ///
    ///      A handler runs only on a Private Pot whose Router is not fixed ({_requireOpen}), and is
    ///      refused otherwise. Calldata shorter than a selector, and a selector with no record, revert
    ///      {UnknownSelector}. The record is read first, so that a call to the Router at its own
    ///      address, where there are no records, never calls itself for `owner()`.
    ///
    ///      VIEW: STATICCALL the Pot's {IHandlers.runReadOnly} with `(msg.sender, msg.value,
    ///      msg.data)`. Static from there down, so neither the program nor anything it calls can
    ///      write, whether or not this call was itself static.
    ///
    ///      COOK: `cook(engine, program ++ abi.encode(msg.sender, msg.value, msg.data))` on the Pot,
    ///      sending the Pot's whole balance as value, the call's value included. `cook` charges its
    ///      fee out of that and the rest never leaves the Pot, so a Pot short of the fee is refused
    ///      by `cook` itself, `FeeNotPaid(fee, balance)`, and the Router reads no fee. `cook` accepts
    ///      the Pot as its caller, checks the engine and arms the in-flight engine as for any cook,
    ///      and saves and restores the one already armed, so a handler reached from inside a cook —
    ///      a program calls out, and the callee calls the Pot back — is a nested cook that leaves the
    ///      outer one as it found it. `cook` answers the engine's output raw, and so does this. It is
    ///      refused, {SwapInFlight}, while one of the Pot's swaps or flashes is in flight
    ///      ({_openLeg}): a cook run from inside a leg could swap or flash over the leg's transient
    ///      record.
    ///
    ///      NO BRANCH FALLS THROUGH. {_supportsInterface}, {_runReadOnly}, {_handler}, {_answerView}
    ///      and {_answerByCook} end the call in assembly, `return` or `revert`, on every path, so
    ///      control never comes back here after one of them; solc's control-flow analysis reports any
    ///      statement placed after one of those calls as unreachable code. Only `setHandler` and
    ///      `setInterface` come back, and they return explicitly. A `return` after the others would
    ///      be unreachable, and an `if`/`else if` chain would move the swap dispatcher's layout, so
    ///      neither is written.
    ///
    ///      Should one of the five ever return normally, the call would go on to the record lookup:
    ///      it would run the program registered for that selector, or a view's record as a cook with
    ///      the fee. `PotHandlers.t.sol` fails on either. `test_theHandlersSurfaceNeverRunsARecord`
    ///      registers a counting, fee-paying record for each of the five selectors and holds each
    ///      native answer to its exact bytes, and the view tests hold each view's answer and its fee.
    fallback() external payable {
        if (msg.data.length < 4) {
            revert UnknownSelector(msg.sig);
        }
        bytes4 selector = msg.sig;
        if (selector == ERC165_ID) {
            _supportsInterface(abi.decode(msg.data[4:], (bytes4)));
        }
        if (selector == IHandlers.runReadOnly.selector) {
            _runReadOnly();
        }
        if (selector == IHandlers.setHandler.selector) {
            (bytes4 target, address engine, bytes memory program, bool readOnly) =
                abi.decode(msg.data[4:], (bytes4, address, bytes, bool));
            _setHandler(target, engine, program, readOnly);
            return;
        }
        if (selector == IHandlers.setInterface.selector) {
            (bytes4 interfaceId, bool supported) = abi.decode(msg.data[4:], (bytes4, bool));
            _setInterface(interfaceId, supported);
            return;
        }
        if (selector == IHandlers.handler.selector) {
            _handler(abi.decode(msg.data[4:], (bytes4)));
        }

        Handler memory stored = _handlers().handlers[selector];
        if (stored.bytecode == address(0)) {
            revert UnknownSelector(selector);
        }
        _requireOpen();
        _requireCode(stored.bytecode, selector);
        if (stored.isView) {
            _answerView();
        }
        _requireNoSwapInFlight();
        _answerByCook(stored.bytecode);
    }

    /// @dev {IHandlers.setHandler}. The Pot's owner, or the Pot itself, on a Pot {_requireOpen}
    ///      accepts: nobody may register on a Shared Pot or on a Private Pot whose Router is fixed.
    function _setHandler(
        bytes4 selector,
        address engine,
        bytes memory program,
        bool readOnly
    ) private {
        _requireOwnerOrSelf(_requireOpen());
        // An empty program clears the record, whatever `engine` and `readOnly` say.
        bool registers = program.length != 0;
        if (registers && engine.code.length == 0) {
            revert EngineHasNoCode();
        }
        address bytecode = registers ? _deployHandler(engine, program) : address(0);
        readOnly = readOnly && registers;
        _handlers().handlers[selector] = Handler({ bytecode: bytecode, isView: readOnly });
        emit IHandlers.HandlerSet(selector, bytecode, readOnly);
    }

    /// @dev {IHandlers.setInterface}, on the same terms as {_setHandler}.
    function _setInterface(
        bytes4 interfaceId,
        bool supported
    ) private {
        _requireOwnerOrSelf(_requireOpen());
        _interfaces().supported[interfaceId] = supported;
        emit IHandlers.InterfaceSet(interfaceId, supported);
    }

    /// @dev {IHandlers.supportsInterface}, answered as one ABI word: never returns to the fallback.
    ///      Never reverts on a Pot, so ERC-165 probes read every refusal as `false`. `0xffffffff` is
    ///      always false, as ERC-165 requires, and costs no read. Any other id is true only on a Pot
    ///      {_isOpen} accepts: ERC-165's own id always, another id when the owner set it. The set is
    ///      read before the Pot is asked what kind it is, so an id nobody set costs one read.
    function _supportsInterface(
        bytes4 interfaceId
    ) private view {
        bool supported;
        if (interfaceId != INVALID_ID && (interfaceId == ERC165_ID || _interfaces().supported[interfaceId])) {
            (, supported) = _isOpen();
        }
        assembly ("memory-safe") {
            mstore(0, supported)
            return(0, 32)
        }
    }

    /// @dev {IHandlers.handler}, answered ABI-encoded: never returns to the fallback.
    function _handler(
        bytes4 selector
    ) private view {
        address engine;
        bytes memory program;
        Handler memory stored = _handlers().handlers[selector];
        if (stored.bytecode != address(0)) {
            address bytecode = _requireCode(stored.bytecode, selector);
            uint256 length = bytecode.code.length - PROGRAM_OFFSET;
            program = new bytes(length);
            assembly ("memory-safe") {
                extcodecopy(bytecode, 0, 1, 20)
                engine := shr(96, mload(0))
                extcodecopy(bytecode, add(program, 32), PROGRAM_OFFSET, length)
            }
        }
        bytes memory answer = abi.encode(engine, program, stored.isView);
        assembly ("memory-safe") {
            return(add(answer, 32), mload(answer))
        }
    }

    /// @dev {IHandlers.runReadOnly}: never returns to the fallback. The Pot itself only, as the swap
    ///      methods are. Only a view record runs here, so a program the owner registered to run as a
    ///      cook is never run fee-free by this path, statically or not.
    ///
    ///      Every block from here down writes only scratch space and memory past the free memory
    ///      pointer, and ends the call. The contract's other assembly is memory-safe too, and one block
    ///      that is not makes the optimizer treat memory conservatively for every function, the swaps
    ///      included.
    function _runReadOnly() private {
        if (msg.sender != address(this)) {
            revert UnauthorizedCaller();
        }
        // Decoded as the ABI declares it, so the selector looked up is the one the program will read
        // as `data` from these same bytes.
        (,, bytes memory data) = abi.decode(msg.data[4:], (address, uint256, bytes));
        bytes4 selector = bytes4(data);
        Handler memory stored = _handlers().handlers[selector];
        if (!stored.isView) {
            revert UnknownSelector(selector);
        }
        address bytecode = _requireCode(stored.bytecode, selector);
        assembly ("memory-safe") {
            // The engine's 20 bytes into scratch space, then the program, then this call's arguments
            // as they arrived: they are already `abi.encode(caller, value, data)`.
            extcodecopy(bytecode, 0, 1, 20)
            let engine := shr(96, mload(0))
            let input := mload(0x40)
            let programLength := sub(extcodesize(bytecode), PROGRAM_OFFSET)
            extcodecopy(bytecode, input, PROGRAM_OFFSET, programLength)
            let argsLength := sub(calldatasize(), 4)
            calldatacopy(add(input, programLength), 4, argsLength)

            let ok := delegatecall(gas(), engine, input, add(programLength, argsLength), 0, 0)
            returndatacopy(input, 0, returndatasize())
            switch ok
            case 0 { revert(input, returndatasize()) }
            default { return(input, returndatasize()) }
        }
    }

    /// @dev The view half of the fallback: never returns to it. The handler's program runs by
    ///      delegatecall into its engine, as a flash callback's does, inside this STATICCALL. It
    ///      cannot run as an EVAL: `Pot.eval` answers only the engine a `cook` armed in transient
    ///      storage, and a static caller can neither arm one nor pay a `cook`. The STATICCALL is what
    ///      makes an EVAL read-only, and it is what makes this run read-only.
    function _answerView() private view {
        bytes4 selector = IHandlers.runReadOnly.selector;
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, selector)
            mstore(add(ptr, 4), caller())
            mstore(add(ptr, 36), callvalue())
            mstore(add(ptr, 68), 0x60)
            mstore(add(ptr, 100), calldatasize())
            calldatacopy(add(ptr, 132), 0, calldatasize())
            // Zero the tail of the last word, so `data` is padded as `abi.encode` pads it.
            mstore(add(add(ptr, 132), calldatasize()), 0)
            let size := add(132, and(add(calldatasize(), 31), not(31)))

            let ok := staticcall(gas(), address(), ptr, size, 0, 0)
            returndatacopy(ptr, 0, returndatasize())
            switch ok
            case 0 { revert(ptr, returndatasize()) }
            default { return(ptr, returndatasize()) }
        }
    }

    /// @dev The cook half of the fallback: never returns to it. Builds `cook`'s calldata in place —
    ///      selector, engine, the offset and length of its `bytes`, then the program out of the code
    ///      contract and the arguments after it — rather than through `abi.encodeCall`, which would
    ///      copy the program a second time.
    function _answerByCook(
        address bytecode
    ) private {
        bytes4 selector = IPot.cook.selector;
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, selector)
            mstore(add(ptr, 4), 0)
            extcodecopy(bytecode, add(ptr, 16), 1, 20)
            mstore(add(ptr, 36), 0x40)
            let programLength := sub(extcodesize(bytecode), PROGRAM_OFFSET)
            let argsLength := add(0x80, and(add(calldatasize(), 31), not(31)))
            let inputLength := add(programLength, argsLength)
            mstore(add(ptr, 68), inputLength)

            let input := add(ptr, 100)
            extcodecopy(bytecode, input, PROGRAM_OFFSET, programLength)
            let args := add(input, programLength)
            mstore(args, caller())
            mstore(add(args, 32), callvalue())
            mstore(add(args, 64), 0x60)
            mstore(add(args, 96), calldatasize())
            calldatacopy(add(args, 128), 0, calldatasize())
            mstore(add(add(args, 128), calldatasize()), 0)
            // And the tail of `cook`'s own `bytes` argument, whose length the program's leaves odd.
            mstore(add(input, inputLength), 0)
            let size := add(100, and(add(inputLength, 31), not(31)))

            let ok := call(gas(), address(), selfbalance(), ptr, size, 0, 0)
            returndatacopy(ptr, 0, returndatasize())
            switch ok
            case 0 { revert(ptr, returndatasize()) }
            default { return(ptr, returndatasize()) }
        }
    }

    /// @dev Refuse the cook half while one of this Pot's swaps or flashes is in flight
    ///      ({_openLeg}). The view half never asks: it runs under a STATICCALL, which can open no
    ///      leg and change none.
    function _requireNoSwapInFlight() private view {
        bytes32 inFlightSlot = SWAP_IN_FLIGHT_SLOT;
        uint256 mark;
        assembly ("memory-safe") {
            mark := tload(inFlightSlot)
        }
        if (mark != 0) {
            revert SwapInFlight();
        }
    }

    /// @dev Whether the Pot this runs as may hold handlers and interfaces: a Private Pot whose Router
    ///      is not fixed. Read off the Pot's immutables, which nothing a program does can change.
    ///      A Pot's `gateSalt` is `keccak256(abi.encode(owner, userSalt))` when its Router is not
    ///      fixed and `keccak256(abi.encode(owner, userSalt, true))` when it is, and a Shared Pot's
    ///      owner is zero (and its Router always fixed).
    ///
    ///      NOT the Pot's Router slot. A Pot whose Router is fixed never writes or reads it, which is
    ///      exactly why it cannot be trusted here: a program cooked on such a Pot writes any storage
    ///      it likes, that slot and these records alike.
    ///
    ///      WHY A FIXED ROUTER REFUSES. A Private Pot fixes its Router for an owner who cooks
    ///      programs other people wrote. Any of them can write a handler record directly, and a
    ///      record outlives the cook that wrote it: it would run again for whoever calls its
    ///      selector, a backdoor that program left behind. Before handlers, nothing a program wrote
    ///      ever ran again. On a Pot whose Router is not fixed, a program can already rewrite the
    ///      Router slot, so a record is no new power; that owner cooks only programs they trust.
    function _isOpen() private view returns (address owner, bool open) {
        IPot pot = IPot(address(this));
        owner = pot.owner();
        open = owner != address(0) && pot.gateSalt() == keccak256(abi.encode(owner, pot.userSalt()));
    }

    /// @dev {_isOpen}, as a refusal; answers the owner.
    function _requireOpen() private view returns (address owner) {
        bool open;
        (owner, open) = _isOpen();
        if (!open && owner == address(0)) {
            revert SharedPot();
        }
        if (!open) {
            revert RouterFixed();
        }
    }

    /// @dev `owner` or the Pot itself, the gate `Pot.setRouter` keeps.
    function _requireOwnerOrSelf(
        address owner
    ) private view {
        if (msg.sender != owner && msg.sender != address(this)) {
            revert NotOwner();
        }
    }

    /// @dev Deploy, or find, the code contract `0x00 ++ engine ++ program`: CREATE2 from the Pot with
    ///      salt zero, so its address is a function of its bytes, and only the Pot can occupy it.
    ///      Found already deployed, it is those bytes: its init code returns them and nothing else,
    ///      and a contract opening with STOP runs nothing, so nothing can have removed or changed it.
    ///      Checked before the CREATE2, which on an occupied address would fail having spent all the
    ///      gas it was given.
    function _deployHandler(
        address engine,
        bytes memory program
    ) private returns (address code) {
        uint256 size = PROGRAM_OFFSET + program.length;
        if (size > MAX_CODE_SIZE) {
            revert ProgramTooLarge(program.length, MAX_CODE_SIZE - PROGRAM_OFFSET);
        }
        bytes memory initCode =
            abi.encodePacked(bytes1(0x61), uint16(size), COPY_RETURN_TAIL, bytes1(0x00), engine, program);
        code = address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(0), keccak256(initCode)))))
        );
        if (code.code.length != 0) {
            return code;
        }
        assembly ("memory-safe") {
            code := create2(0, add(initCode, 0x20), mload(initCode), 0)
        }
        if (code == address(0)) {
            revert HandlerNotDeployed();
        }
    }

    /// @dev `bytecode` held to the shape {_deployHandler} deploys: at least the STOP and the engine.
    ///      Anything shorter is a record no registration wrote — a cooked program's store into the
    ///      namespace — and is refused as no record at all, rather than read with a length that
    ///      underflows.
    function _requireCode(
        address bytecode,
        bytes4 selector
    ) private view returns (address) {
        if (bytecode.code.length < PROGRAM_OFFSET) {
            revert UnknownSelector(selector);
        }
        return bytecode;
    }

    function _handlers() private pure returns (HandlerStorage storage $) {
        assembly {
            $.slot := HANDLERS_LOCATION
        }
    }

    function _interfaces() private pure returns (InterfaceStorage storage $) {
        assembly {
            $.slot := INTERFACES_LOCATION
        }
    }

    // =============================================================================
    // Shared
    // =============================================================================

    /// @dev Run the program {flash} armed, if it is the one this venue handed back. Unarmed — every
    ///      plain swap — this is one transient read and venue data is never run. Armed, the program
    ///      and the calling venue must hash to the armed value (`keccak256(keccak256(program), venue)`,
    ///      the venue being the one the swap named), so a program armed for one venue runs for no
    ///      other; the record is cleared BEFORE it runs, so a nested callback
    ///      cannot run it again and {flash} can see that it ran. It runs by delegatecall into the
    ///      in-flight cook's engine, as the Pot, and its revert is bubbled.
    function _runCallback(
        bytes calldata callback
    ) private {
        bytes32 slot = CALLBACK_SLOT;
        bytes32 armed;
        assembly ("memory-safe") {
            armed := tload(slot)
        }
        if (armed == 0) {
            return;
        }
        // Read before the program is copied out: the call writes from the free memory pointer. No
        // engine is a host that is not mid-cook; a delegatecall to it would succeed having run
        // nothing, so the swap would be paid as though the program had.
        address engine = IPot(address(this)).inFlightEngine();
        if (engine == address(0)) {
            revert CallbackNotRun();
        }
        bool matches;
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            calldatacopy(ptr, callback.offset, callback.length)
            // Bound to the venue calling back: a program armed for one venue runs for no other.
            mstore(0, keccak256(ptr, callback.length))
            mstore(0x20, caller())
            matches := eq(keccak256(0, 0x40), armed)
            if matches {
                tstore(slot, 0)
                if iszero(delegatecall(gas(), engine, ptr, callback.length, 0, 0)) {
                    returndatacopy(ptr, 0, returndatasize())
                    revert(ptr, returndatasize())
                }
            }
        }
        if (!matches) {
            revert CallbackMismatch();
        }
    }

    /// @dev A price limit of 0 means none: the boundary one step inside the sqrt-price range, on the
    ///      side the swap walks toward.
    function _priceLimit(
        uint160 sqrtPriceLimitX96,
        bool zeroForOne
    ) private pure returns (uint160) {
        if (sqrtPriceLimitX96 != 0) {
            return sqrtPriceLimitX96;
        }
        return zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1;
    }
}
