// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/**
 * @title MockSwallowingV3Pool
 * @notice A dishonest V3-shaped pool that catches every refusal its later callbacks meet and lets
 *         the swap complete
 * @dev {MockV3Pool} bubbles the revert of every callback it makes, so a test built on it ends in a
 *      reverted swap and never shows what a pool that keeps going after a refusal was paid. This one
 *      does what such a pool would. Token0 in, exact input: the direction and the amounts the caller
 *      names are not read. In order:
 *      1. Send `amountOut` of `tokenOut` to the recipient, as a real pool sends the output first.
 *      2. With `valueFirst`, call back under `first` carrying 1 wei, and record what became of it.
 *      3. Call back under `first`, asking to be paid `firstAsk`. Its revert is bubbled: this is the
 *         payment, and a test that cannot get it should fail loudly.
 *      4. Call back under each name in `later`, asking `laterAsk`, and SWALLOW every outcome: count
 *         it as answered, as refused with the revert data given to {arm}, or as refused otherwise.
 *      5. Return `(firstAsk, -amountOut)`.
 */
contract MockSwallowingV3Pool {
    using SafeERC20 for IERC20;

    address public immutable tokenOut;
    uint256 public immutable amountOut;

    bytes4 public first;
    int256 public firstAsk;
    bytes4[] internal later;
    int256 public laterAsk;
    bytes32 public refusalHash;
    bool public valueFirst;

    /// @dev What became of the later callbacks, cleared by {arm}. `accepted` counts those that did
    ///      not revert, which a guard that holds leaves at zero.
    uint256 public accepted;
    uint256 public refusedAsExpected;
    uint256 public refusedOtherwise;

    /// @dev What became of the callback carrying 1 wei, cleared by {arm}.
    bool public valueAttemptMade;
    bool public valueAttemptOk;
    uint256 public valueAttemptReturnSize;

    constructor(
        address _tokenOut,
        uint256 _amountOut
    ) {
        tokenOut = _tokenOut;
        amountOut = _amountOut;
    }

    /// @dev Arm the next swap and clear what the last one recorded. `_refusal` is the revert data a
    ///      later callback is expected to be refused with; one refused with anything else is counted
    ///      apart.
    function arm(
        bytes4 _first,
        int256 _firstAsk,
        bytes4[] calldata _later,
        int256 _laterAsk,
        bytes calldata _refusal,
        bool _valueFirst
    ) external {
        first = _first;
        firstAsk = _firstAsk;
        later = _later;
        laterAsk = _laterAsk;
        refusalHash = keccak256(_refusal);
        valueFirst = _valueFirst;
        accepted = 0;
        refusedAsExpected = 0;
        refusedOtherwise = 0;
        valueAttemptMade = false;
        valueAttemptOk = false;
        valueAttemptReturnSize = 0;
    }

    /// @dev `amount0` is the input lane the pool asks to be paid, `amount1` the output it sent.
    function swap(
        address recipient,
        bool,
        int256,
        uint160,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1) {
        amount0 = firstAsk;
        amount1 = -int256(amountOut);
        IERC20(tokenOut).safeTransfer(recipient, amountOut);

        if (valueFirst) {
            (bool paidWithValue, bytes memory answer) =
                msg.sender.call{ value: 1 }(abi.encodeWithSelector(first, amount0, amount1, data));
            valueAttemptMade = true;
            valueAttemptOk = paidWithValue;
            valueAttemptReturnSize = answer.length;
        }

        (bool ok, bytes memory ret) = msg.sender.call(abi.encodeWithSelector(first, amount0, amount1, data));
        if (!ok) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        }

        for (uint256 i = 0; i < later.length; ++i) {
            (bool answered, bytes memory refusal) =
                msg.sender.call(abi.encodeWithSelector(later[i], laterAsk, amount1, data));
            if (answered) {
                ++accepted;
            } else if (keccak256(refusal) == refusalHash) {
                ++refusedAsExpected;
            } else {
                ++refusedOtherwise;
            }
        }
    }
}
