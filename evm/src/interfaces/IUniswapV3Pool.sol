// SPDX-License-Identifier: GPL-2.0-or-later
// Declares a subset of the Uniswap V3 pool interface published in Uniswap/v3-core
// (GPL-2.0-or-later); `slot0` has PancakeSwap V3's return shape from
// pancakeswap/pancake-v3-contracts (GPL-2.0-or-later). Upstream sources, revisions and notices:
// THIRD_PARTY_NOTICES.md.
pragma solidity >=0.7.5;

interface IUniswapV3Pool {
    function slot0()
        external
        view
        returns (
            uint160 sqrtPriceX96,
            int24 tick,
            uint16 observationIndex,
            uint16 observationCardinality,
            uint16 observationCardinalityNext,
            uint32 feeProtocol,
            bool unlocked
        );

    function liquidity() external view returns (uint128);
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);

    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);
}
