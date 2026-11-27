// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import { CLSwapParams, ILockCallback, InfinityPoolKey } from "../../src/interfaces/IPancakeInfinity.sol";
import {
    BalanceDelta,
    Currency,
    IUnlockCallback,
    PoolKey,
    SwapParams as V4SwapParams
} from "../../src/interfaces/IUniswapV4.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @dev The flash-accounting ledger Uniswap V4's PoolManager and PancakeSwap Infinity's Vault share:
///      a swap accrues per-currency deltas for the one in-flight unlock/lock, `take` sends what the
///      caller is owed, `sync` + `settle` credit what it paid (native by `msg.value`), and the
///      unlock/lock reverts CurrencyNotSettled unless every delta is back to zero. Deltas are from
///      the caller's side: negative is owed to the manager, positive is owed to the caller.
///
///      Pricing is one constant rate, currency1 per currency0 (scaled by 1e18). `depth` caps an
///      exact-input fill when the caller set a price limit, as V3's mock does.
///
///      Misbehaviour knobs, off by default, model what a hook's return deltas or a dishonest manager
///      could do: `hookOutputTake` subtracts from the output lane (driving it negative once it exceeds
///      the output), `hookInputCharge` adds to the input owed, `reportOwedInput` reports the input
///      lane as owed TO the caller, `extraCallbacks` re-enters the callback, `tamperedData` replaces
///      the payload handed back, and `skipCallback` never calls back at all.
abstract contract MockFlashAccounting {
    using SafeERC20 for IERC20;

    uint160 internal constant MIN_SQRT_RATIO = 4_295_128_739;
    uint160 internal constant MAX_SQRT_RATIO = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342;

    uint256 public rate;
    uint256 public depth;

    bool public skipCallback;
    uint8 public extraCallbacks;
    uint256 public hookOutputTake;
    uint256 public hookInputCharge;
    bool public reportOwedInput;
    bool public tamper;
    bytes public tamperedData;

    /// @dev A call the manager makes once before it calls back: a hook, or a venue acting first.
    address public beforeCallbackTarget;
    bytes public beforeCallbackData;

    bool public recording;
    bool public lastZeroForOne;
    int256 public lastAmountSpecified;
    uint160 public lastSqrtPriceLimitX96;
    bytes public lastHookData;
    bytes public lastPayload;

    mapping(address => int256) internal delta;
    address[] internal touched;
    address internal synced;
    uint256 internal syncedBalance;

    error CurrencyNotSettled();

    constructor(
        uint256 _rate
    ) {
        rate = _rate;
    }

    receive() external payable { }

    function setDepth(
        uint256 _depth
    ) external {
        depth = _depth;
    }

    function setSkipCallback(
        bool skip
    ) external {
        skipCallback = skip;
    }

    function setExtraCallbacks(
        uint8 count
    ) external {
        extraCallbacks = count;
    }

    function setHookOutputTake(
        uint256 take_
    ) external {
        hookOutputTake = take_;
    }

    function setHookInputCharge(
        uint256 charge
    ) external {
        hookInputCharge = charge;
    }

    function setReportOwedInput(
        bool owed
    ) external {
        reportOwedInput = owed;
    }

    function setTamperedData(
        bytes calldata data
    ) external {
        tamper = true;
        tamperedData = data;
    }

    function setRecording(
        bool _recording
    ) external {
        recording = _recording;
    }

    function setBeforeCallback(
        address target,
        bytes calldata data
    ) external {
        beforeCallbackTarget = target;
        beforeCallbackData = data;
    }

    /// @dev Run `callback` once per configured callback with the (possibly tampered) payload, then
    ///      enforce net-zero on exit.
    function _enter(
        bytes calldata data,
        function(bytes memory) internal returns (bytes memory) callback
    ) internal returns (bytes memory result) {
        if (recording) {
            lastPayload = data;
        }
        if (skipCallback) {
            return abi.encode(uint256(0), uint256(0));
        }
        bytes memory payload = data;
        if (tamper) {
            payload = tamperedData;
        }
        address target = beforeCallbackTarget;
        if (target != address(0)) {
            beforeCallbackTarget = address(0);
            (bool ok, bytes memory reason) = target.call(beforeCallbackData);
            if (!ok) {
                assembly {
                    revert(add(reason, 32), mload(reason))
                }
            }
        }
        for (uint256 i = 0; i <= extraCallbacks; ++i) {
            result = callback(payload);
        }
        for (uint256 i = 0; i < touched.length; ++i) {
            if (delta[touched[i]] != 0) {
                revert CurrencyNotSettled();
            }
        }
        delete touched;
    }

    /// @dev Price an exact-input swap, accrue its deltas and return them packed (amount0 in the upper
    ///      128 bits, as V4 and Infinity both pack).
    function _swap(
        Currency currency0,
        Currency currency1,
        bool zeroForOne,
        int256 amountSpecified,
        bool limited
    ) internal returns (BalanceDelta) {
        require(amountSpecified < 0, "exact-in only");
        uint256 amountIn = uint256(-amountSpecified);
        if (limited && depth != 0 && amountIn > depth) {
            amountIn = depth;
        }
        uint256 amountOut = zeroForOne ? (amountIn * rate) / 1e18 : (amountIn * 1e18) / rate;

        int256 inputLane = reportOwedInput ? int256(1) : -int256(amountIn + hookInputCharge);
        int256 outputLane = int256(amountOut) - int256(hookOutputTake);
        (address tokenIn, address tokenOut) = zeroForOne
            ? (Currency.unwrap(currency0), Currency.unwrap(currency1))
            : (Currency.unwrap(currency1), Currency.unwrap(currency0));
        // ACCUMULATED, NOT ASSIGNED. The exit check walks `touched`, so overwriting it left only
        // the last swap's two currencies covered — and a nested swap on the same manager would
        // drop the outer swap's, which is the one mechanism that makes these flash tests
        // non-vacuous.
        _touch(tokenIn);
        _touch(tokenOut);
        delta[tokenIn] += inputLane;
        delta[tokenOut] += outputLane;

        (int256 a0, int256 a1) = zeroForOne ? (inputLane, outputLane) : (outputLane, inputLane);
        BalanceDelta d;
        assembly {
            d := or(shl(128, a0), and(a1, 0xffffffffffffffffffffffffffffffff))
        }
        return d;
    }

    function _touch(
        address token
    ) private {
        for (uint256 i = 0; i < touched.length; i++) {
            if (touched[i] == token) {
                return;
            }
        }
        touched.push(token);
    }

    function take(
        Currency currency,
        address to,
        uint256 amount
    ) external {
        address token = Currency.unwrap(currency);
        delta[token] -= int256(amount);
        if (token == address(0)) {
            (bool ok,) = to.call{ value: amount }("");
            require(ok, "native take");
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }

    function sync(
        Currency currency
    ) external {
        synced = Currency.unwrap(currency);
        syncedBalance = IERC20(synced).balanceOf(address(this));
    }

    function settle() external payable returns (uint256 paid) {
        if (msg.value != 0) {
            paid = msg.value;
            delta[address(0)] += int256(paid);
            return paid;
        }
        paid = IERC20(synced).balanceOf(address(this)) - syncedBalance;
        delta[synced] += int256(paid);
        synced = address(0);
    }

    function _limited(
        uint160 sqrtPriceLimitX96,
        bool zeroForOne
    ) internal pure returns (bool) {
        return sqrtPriceLimitX96 != (zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1);
    }
}

/// @dev A Uniswap V4 PoolManager: `unlock` re-enters `unlockCallback`, `swap` accrues deltas.
contract MockV4PoolManager is MockFlashAccounting {
    constructor(
        uint256 _rate
    ) MockFlashAccounting(_rate) { }

    function unlock(
        bytes calldata data
    ) external returns (bytes memory) {
        return _enter(data, _unlockCallback);
    }

    function _unlockCallback(
        bytes memory payload
    ) internal returns (bytes memory) {
        return IUnlockCallback(msg.sender).unlockCallback(payload);
    }

    function swap(
        PoolKey memory key,
        V4SwapParams memory params,
        bytes calldata hookData
    ) external returns (BalanceDelta) {
        if (recording) {
            lastZeroForOne = params.zeroForOne;
            lastAmountSpecified = params.amountSpecified;
            lastSqrtPriceLimitX96 = params.sqrtPriceLimitX96;
            lastHookData = hookData;
        }
        return _swap(
            key.currency0,
            key.currency1,
            params.zeroForOne,
            params.amountSpecified,
            _limited(params.sqrtPriceLimitX96, params.zeroForOne)
        );
    }
}

/// @dev A PancakeSwap Infinity Vault that is also the pool manager its keys name (`key.poolManager`
///      == this), so one ledger serves both roles: `lock` re-enters `lockAcquired`, and both the CL and
///      the Bin `swap` accrue deltas. Bin pools take no price limit, so `depth` never applies to them.
contract MockInfinityVault is MockFlashAccounting {
    constructor(
        uint256 _rate
    ) MockFlashAccounting(_rate) { }

    function lock(
        bytes calldata data
    ) external returns (bytes memory) {
        return _enter(data, _lockAcquired);
    }

    function _lockAcquired(
        bytes memory payload
    ) internal returns (bytes memory) {
        return ILockCallback(msg.sender).lockAcquired(payload);
    }

    /// @dev CL swap.
    function swap(
        InfinityPoolKey calldata key,
        CLSwapParams calldata params,
        bytes calldata hookData
    ) external returns (BalanceDelta) {
        if (recording) {
            lastZeroForOne = params.zeroForOne;
            lastAmountSpecified = params.amountSpecified;
            lastSqrtPriceLimitX96 = params.sqrtPriceLimitX96;
            lastHookData = hookData;
        }
        return _swap(
            key.currency0,
            key.currency1,
            params.zeroForOne,
            params.amountSpecified,
            _limited(params.sqrtPriceLimitX96, params.zeroForOne)
        );
    }

    /// @dev Bin swap.
    function swap(
        InfinityPoolKey calldata key,
        bool swapForY,
        int128 amountSpecified,
        bytes calldata hookData
    ) external returns (BalanceDelta) {
        if (recording) {
            lastZeroForOne = swapForY;
            lastAmountSpecified = amountSpecified;
            lastHookData = hookData;
        }
        return _swap(key.currency0, key.currency1, swapForY, amountSpecified, false);
    }
}
