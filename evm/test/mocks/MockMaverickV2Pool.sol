// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import { IMaverickV2Pool, IMaverickV2SwapCallback } from "../../src/interfaces/IMaverickV2Pool.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @dev Minimal optimistic-transfer Maverick V2 pool — symmetric to MockV3Pool. The pool sends output
///      FIRST, then re-enters maverickV2SwapCallback so the caller pays the input; a post-callback
///      balance check is the repayment gate (a pay transfer that never lands, or lands short, reverts
///      the swap). Non-empty `data` selects this callback funding mode; empty data is Maverick's
///      pre-paid mode, which this mock refuses so a caller that sends it is caught.
/// @dev `rate` prices the pair in both directions from one number, so the two directions pay
///      different amounts: a swap the wrong way round cannot land on the right output.
contract MockMaverickV2Pool {
    using SafeERC20 for IERC20;

    address public immutable tokenA;
    address public immutable tokenB;
    uint256 public immutable rate; // 1e18 tokenA => `rate` tokenB (scaled by 1e18)

    /// @dev A pool that calls `afterCallbackTarget` with `afterCallbackData` once, after the callback
    ///      has been paid and before `swap` returns.
    address public afterCallbackTarget;
    bytes public afterCallbackData;

    function setAfterCallback(
        address target,
        bytes calldata data
    ) external {
        afterCallbackTarget = target;
        afterCallbackData = data;
    }

    /// @dev Run the hook before the callback instead of after it: a pool that acts first.
    bool public hookBeforeCallback;

    function setBeforeCallback(
        address target,
        bytes calldata data
    ) external {
        afterCallbackTarget = target;
        afterCallbackData = data;
        hookBeforeCallback = true;
    }

    function _afterCallback() internal {
        address target = afterCallbackTarget;
        if (target == address(0)) {
            return;
        }
        afterCallbackTarget = address(0);
        (bool ok, bytes memory reason) = target.call(afterCallbackData);
        if (!ok) {
            assembly {
                revert(add(reason, 32), mload(reason))
            }
        }
    }

    error InsufficientInput();

    /// @dev The most input a swap fills when its tick limit is anything but the full-range sentinel
    ///      for its direction (`type(int32).max` tokenA-in, `type(int32).min` tokenB-in): the input at
    ///      which the pool reaches that tick. 0 means the limit is never reached. `noLiquidity` fills
    ///      nothing and returns `(0, 0)` without calling back, as a pool with nothing in range does.
    uint256 public depth;
    bool public noLiquidity;

    /// @dev Fills nothing but calls back anyway, asking for zero. `noLiquidity` returns without a
    ///      callback, which is what a real pool is believed to do — this is the shape the Router
    ///      must survive if one does not.
    bool public zeroFillCallsBack;

    /// @dev Malicious-pool knobs, off by default: re-enter the callback `extraCallbacks` more times,
    ///      ask for `inputSurcharge` more than it filled, name `namedToken` instead of the input token
    ///      in the callback, hand back `tamperedData`, or hand out the output and return without
    ///      calling back (or checking repayment).
    uint8 public extraCallbacks;
    uint256 public inputSurcharge;
    bool public skipCallback;
    address public namedToken;
    bool public tamper;
    bytes public tamperedData;

    bool public recording;
    int32 public lastTickLimit;
    bool public lastTokenAIn;
    uint256 public lastAmount;
    bytes public lastData;

    constructor(
        address _tokenA,
        address _tokenB,
        uint256 _rate
    ) {
        tokenA = _tokenA;
        tokenB = _tokenB;
        rate = _rate;
    }

    function setDepth(
        uint256 _depth
    ) external {
        depth = _depth;
    }

    function setNoLiquidity(
        bool _none
    ) external {
        noLiquidity = _none;
    }

    function setZeroFillCallsBack(
        bool _calls
    ) external {
        zeroFillCallsBack = _calls;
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

    function setInputSurcharge(
        uint256 surcharge
    ) external {
        inputSurcharge = surcharge;
    }

    function setNamedToken(
        address token
    ) external {
        namedToken = token;
    }

    function setTamperedData(
        bytes calldata _data
    ) external {
        tamper = true;
        tamperedData = _data;
    }

    function setRecording(
        bool _recording
    ) external {
        recording = _recording;
    }

    function swap(
        address recipient,
        IMaverickV2Pool.SwapParams calldata params,
        bytes calldata data
    ) external returns (uint256 amountIn, uint256 amountOut) {
        require(!params.exactOutput, "exact-in only");
        require(data.length != 0, "pre-paid mode");
        if (recording) {
            lastTickLimit = params.tickLimit;
            lastTokenAIn = params.tokenAIn;
            lastAmount = params.amount;
            lastData = data;
        }
        if (noLiquidity) {
            return (0, 0);
        }
        if (zeroFillCallsBack) {
            IMaverickV2SwapCallback(msg.sender).maverickV2SwapCallback(IERC20(tokenA), 0, 0, data);

            return (0, 0);
        }

        amountIn = params.amount;
        bool fullRange = params.tickLimit == (params.tokenAIn ? type(int32).max : type(int32).min);
        if (!fullRange && depth != 0 && amountIn > depth) {
            amountIn = depth;
        }
        (address tokenInAddr, address tokenOutAddr) = params.tokenAIn ? (tokenA, tokenB) : (tokenB, tokenA);
        amountOut = params.tokenAIn ? (amountIn * rate) / 1e18 : (amountIn * 1e18) / rate;

        // Step 1: optimistically transfer output to the recipient FIRST.
        IERC20(tokenOutAddr).safeTransfer(recipient, amountOut);

        if (skipCallback) {
            _afterCallback();
            return (amountIn, amountOut);
        }

        // Step 2: callback the caller to pay the input.
        uint256 asked = amountIn + inputSurcharge;
        uint256 balBefore = IERC20(tokenInAddr).balanceOf(address(this));
        address named = namedToken == address(0) ? tokenInAddr : namedToken;
        bytes memory handedBack = data;
        if (tamper) {
            handedBack = tamperedData;
        }
        if (hookBeforeCallback) {
            _afterCallback();
        }
        for (uint256 i = 0; i <= extraCallbacks; ++i) {
            IMaverickV2SwapCallback(msg.sender).maverickV2SwapCallback(IERC20(named), asked, amountOut, handedBack);
        }
        _afterCallback();

        // Step 3: repayment gate — the pay transfer inside the callback must have delivered `asked`.
        if (IERC20(tokenInAddr).balanceOf(address(this)) - balBefore < asked) {
            revert InsufficientInput();
        }
    }
}
