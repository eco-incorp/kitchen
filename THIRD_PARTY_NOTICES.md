# Third-party notices

Kitchen is licensed under the Eco, Inc. Proprietary License 1.1 in [LICENSE.md](LICENSE.md). It is
source-available, not open source. This file covers the third-party declarations mirrored in the
interface files listed below. The Router uses those declarations to call the protocols and answer
their callbacks, and the third parties publish them under their own licenses. For each listed file it
records what the Kitchen file declares, which upstream file declares the same thing, and three
separate license facts: the identifier in the Kitchen file, the identifier in the upstream file, and
the license file at the upstream repository's root. The upstream notices are reproduced below. This
is a record of comparisons, not a legal opinion.

The Kitchen history does not record which upstream revision each declaration was first written
against. Each link names the revision the declarations were compared with on 2026-11-30 (UTC). A
declaration "matches" when its name, parameter and return types (and, for structs, field types and
order) agree with the upstream file at that revision; differences are listed.

OpenZeppelin Contracts and forge-std are Git submodules under `evm/lib`, each with its own license
file. Release-artifact notices require an inventory of the OpenZeppelin contracts and Rust crates
included in those builds, such as the OpenZeppelin code linked into the EVM bytecode and the crates
linked into `kitchen.so`.

## `evm/src/interfaces/IUniswapV3Pool.sol`

- **Kitchen SPDX:** `GPL-2.0-or-later`.
- **Declares:** `IUniswapV3Pool` with `slot0`, `liquidity`, `token0`, `token1`, `fee`, `swap`.
- **Compares:** `liquidity` in [`IUniswapV3PoolState.sol`][v3-state], `token0`, `token1` and `fee`
  in [`IUniswapV3PoolImmutables.sol`][v3-imm], and `swap` in [`IUniswapV3PoolActions.sol`][v3-actions]
  match. Kitchen's `slot0` returns `uint32 feeProtocol` where Uniswap's returns `uint8`; it matches
  `slot0` in PancakeSwap's [`IPancakeV3PoolState.sol`][pk-state].
- **Upstream file SPDX:** `GPL-2.0-or-later` in all four (notice B).
- **Upstream repository license:** `Uniswap/v3-core`'s root [`LICENSE`][v3-license] is the Business
  Source License 1.1, which its interface files do not use. `pancakeswap/pancake-v3-contracts` has
  no license file at its root or in `projects/v3-core` at that revision.

## `evm/src/interfaces/IUniswapV4.sol`

- **Kitchen SPDX:** `GPL-2.0-or-later`.
- **Declares and compares:**
  - `Currency` in [`Currency.sol`][v4-currency], `PoolId` and `PoolIdLibrary.toId` in
    [`PoolId.sol`][v4-poolid], `PoolKey` in [`PoolKey.sol`][v4-poolkey], and `BalanceDelta` and
    `BalanceDeltaLibrary.amount0`/`amount1` in [`BalanceDelta.sol`][v4-bd] match. Kitchen's `toId`
    hashes `abi.encode(poolKey)`; upstream hashes the same 160 bytes in assembly. Kitchen's `PoolKey`
    types `hooks` as `address`, upstream as `IHooks`, which encode identically.
  - Kitchen's `CurrencyLibrary` shares the name of the library in [`Currency.sol`][v4-currency], but
    its members (`NATIVE`, `wrap`, `unwrap`) are not in that file, whose zero-address constant is
    `ADDRESS_ZERO`.
  - `SwapParams` matches the struct in [`PoolOperation.sol`][v4-poolop], which
    [`IPoolManager.sol`][v4-pm] imports.
  - `IPoolManager`'s `unlock`, `swap`, `sync`, `take` and `settle` match [`IPoolManager.sol`][v4-pm].
    Kitchen also declares an external `currencyDelta(address,Currency)` there. Neither that file nor
    `PoolManager.sol` declares such a function; the name appears in
    [`TransientStateLibrary.sol`][v4-tsl] as an internal library function that reads `exttload`.
    The Router does not call it.
  - `IUnlockCallback` matches [`IUnlockCallback.sol`][v4-ucb].
  - `IStateView.getSlot0` and `getLiquidity(PoolId)` match v4-periphery's
    [`IStateView.sol`][v4p-stateview].
  - `IV4Quoter.QuoteExactSingleParams` and `quoteExactInputSingle` match v4-periphery's
    [`IV4Quoter.sol`][v4p-quoter].
  - `ExactInputSingleParamsInline` is Kitchen's own encoding struct. Compared with
    `IV4Router.ExactInputSingleParams` in v4-periphery's [`IV4Router.sol`][v4p-router], it types the
    amount as `bytes32 amountInInline` instead of `uint128 amountIn` and has no `minHopPriceX36`.
  - `IPermit2.approve` matches `approve` in Permit2's [`IAllowanceTransfer.sol`][p2-at].
- **Upstream file SPDX:** `MIT` in each linked file: `Currency.sol`, `PoolId.sol`, `PoolKey.sol`,
  `BalanceDelta.sol`, `PoolOperation.sol`, `IPoolManager.sol`, `TransientStateLibrary.sol` and
  `IUnlockCallback.sol` in v4-core; `IStateView.sol`, `IV4Quoter.sol` and `IV4Router.sol` in
  v4-periphery; and `IAllowanceTransfer.sol` in Permit2. `PoolManager.sol`, named above only to note
  what it does not declare, is `BUSL-1.1`; Kitchen declares nothing from it.
- **Upstream repository license:** `Uniswap/v4-core` has no root license file; its
  [`licenses/MIT_LICENSE`][v4-mit] is notice A, beside a `BUSL_LICENSE` that no linked file uses.
  `Uniswap/v4-periphery`'s root [`LICENSE`][v4p-license] is notice A. `Uniswap/permit2`'s root
  [`LICENSE`][p2-license] is notice C.
- **Removed:** `IUniversalRouter.execute(bytes,bytes[],uint256)` and `V4Commands`, which nothing in
  the tree used. `execute` matches [`IUniversalRouter.sol`][ur-iur] and `V4Commands.V4_SWAP` (`0x10`)
  matches [`Commands.sol`][ur-commands], both `GPL-3.0-or-later` in `Uniswap/universal-router`,
  whose root [`LICENSE`][ur-license] is the GNU GPL version 3. `V4Commands`' action bytes
  `SWAP_EXACT_IN_SINGLE` (`0x06`) and `SETTLE_ALL` (`0x0c`) match v4-periphery's
  [`Actions.sol`][v4p-actions]; its `SETTLE` (`0x09`) and `TAKE_ALL` (`0x0d`) do not, where that file
  has `0x0b` and `0x0f`.

## `evm/src/interfaces/IPancakeInfinity.sol`

- **Kitchen SPDX:** `GPL-2.0-or-later`.
- **Declares and compares:**
  - `InfinityPoolKey` matches `PoolKey` in [`PoolKey.sol`][inf-poolkey]; Kitchen types `hooks` and
    `poolManager` as `address`, upstream as `IHooks` and `IPoolManager`, which encode identically.
  - `CLSwapParams` matches the nested `ICLPoolManager.SwapParams` in [`ICLPoolManager.sol`][inf-cl].
  - `IVault`'s `lock`, `sync`, `settle`, `settleFor`, `take` and `currencyDelta` match
    [`IVault.sol`][inf-vault].
  - `ICLPoolManager`'s `swap` and `getSlot0` match [`ICLPoolManager.sol`][inf-cl], and
    `IBinPoolManager`'s `swap` and `getSlot0` match [`IBinPoolManager.sol`][inf-bin].
  - Upstream, both managers inherit `poolIdToPoolKey` from [`IPoolManager.sol`][inf-pm], which
    returns the six key fields as separate values. Kitchen returns them as one struct of the same six
    static types; the selector and the return encoding are the same.
  - `ILockCallback` matches [`ILockCallback.sol`][inf-lcb].
- **Upstream file SPDX:** `MIT`, with no copyright line, in each linked file: `PoolKey.sol`,
  `IVault.sol`, `IPoolManager.sol`, `ICLPoolManager.sol`, `IBinPoolManager.sol` and
  `ILockCallback.sol`. The MIT permission notice and disclaimer for these declarations are notice D.
- **Upstream repository license:** the root [`LICENSE`][inf-license] is the GNU GPL version 2
  (notice B).

## `evm/src/interfaces/IMaverickV2Pool.sol`

- **Kitchen SPDX:** `GPL-2.0-or-later`.
- **Declares and compares:** `IMaverickV2Pool.SwapParams` and `swap` match
  [`IMaverickV2Pool.sol`][mav-pool]; Kitchen's `tokenA` and `tokenB` return `address` where
  upstream returns `IERC20`, which encode identically. `IMaverickV2SwapCallback` matches
  [`IMaverickV2SwapCallback.sol`][mav-cb].
- **Upstream file SPDX:** `GPL-2.0-or-later` (notice B). Both upstream headers add: "As the copyright
  holder of this work, Ubiquity Labs retains the right to distribute, use, and modify this code under
  any license of their choosing, in addition to the terms of the GPL-v2 or later."
- **Upstream repository license:** the root [`LICENSE`][mav-license] is the GNU GPL version 2
  (notice B).

## `evm/src/interfaces/IRouter.sol`, the V3-family callbacks

- **Kitchen SPDX:** `MIT`, the file's identifier for the Router's own interface.
- **Declares and compares:** `IUniswapV3SwapCallback.uniswapV3SwapCallback(int256,int256,bytes)`
  matches [`IUniswapV3SwapCallback.sol`][v3-cb], and `IPancakeV3SwapCallback.pancakeV3SwapCallback`
  matches [`IPancakeV3SwapCallback.sol`][pk-cb]. The Algebra, Synthra, UnitFlow and HyperSwap
  callbacks are Kitchen's declarations of the same parameters under other names.
- **Upstream file SPDX:** `GPL-2.0-or-later` in both (notice B).
- **Upstream repository license:** as for `IUniswapV3Pool.sol` above.

[v3-state]: https://github.com/Uniswap/v3-core/blob/5ea68a77cb541c6b3812df783be71ba8c081e25f/contracts/interfaces/pool/IUniswapV3PoolState.sol
[v3-imm]: https://github.com/Uniswap/v3-core/blob/5ea68a77cb541c6b3812df783be71ba8c081e25f/contracts/interfaces/pool/IUniswapV3PoolImmutables.sol
[v3-actions]: https://github.com/Uniswap/v3-core/blob/5ea68a77cb541c6b3812df783be71ba8c081e25f/contracts/interfaces/pool/IUniswapV3PoolActions.sol
[v3-cb]: https://github.com/Uniswap/v3-core/blob/5ea68a77cb541c6b3812df783be71ba8c081e25f/contracts/interfaces/callback/IUniswapV3SwapCallback.sol
[v3-license]: https://github.com/Uniswap/v3-core/blob/5ea68a77cb541c6b3812df783be71ba8c081e25f/LICENSE
[pk-state]: https://github.com/pancakeswap/pancake-v3-contracts/blob/986847948755cba528324d41be19480731c36c2a/projects/v3-core/contracts/interfaces/pool/IPancakeV3PoolState.sol
[pk-cb]: https://github.com/pancakeswap/pancake-v3-contracts/blob/986847948755cba528324d41be19480731c36c2a/projects/v3-core/contracts/interfaces/callback/IPancakeV3SwapCallback.sol
[v4-currency]: https://github.com/Uniswap/v4-core/blob/bea7f6d1c11cd5dc4f0d5151ffa37a1c239feee6/src/types/Currency.sol
[v4-poolid]: https://github.com/Uniswap/v4-core/blob/bea7f6d1c11cd5dc4f0d5151ffa37a1c239feee6/src/types/PoolId.sol
[v4-poolkey]: https://github.com/Uniswap/v4-core/blob/bea7f6d1c11cd5dc4f0d5151ffa37a1c239feee6/src/types/PoolKey.sol
[v4-bd]: https://github.com/Uniswap/v4-core/blob/bea7f6d1c11cd5dc4f0d5151ffa37a1c239feee6/src/types/BalanceDelta.sol
[v4-poolop]: https://github.com/Uniswap/v4-core/blob/bea7f6d1c11cd5dc4f0d5151ffa37a1c239feee6/src/types/PoolOperation.sol
[v4-pm]: https://github.com/Uniswap/v4-core/blob/bea7f6d1c11cd5dc4f0d5151ffa37a1c239feee6/src/interfaces/IPoolManager.sol
[v4-tsl]: https://github.com/Uniswap/v4-core/blob/bea7f6d1c11cd5dc4f0d5151ffa37a1c239feee6/src/libraries/TransientStateLibrary.sol
[v4-ucb]: https://github.com/Uniswap/v4-core/blob/bea7f6d1c11cd5dc4f0d5151ffa37a1c239feee6/src/interfaces/callback/IUnlockCallback.sol
[v4-mit]: https://github.com/Uniswap/v4-core/blob/bea7f6d1c11cd5dc4f0d5151ffa37a1c239feee6/licenses/MIT_LICENSE
[v4p-stateview]: https://github.com/Uniswap/v4-periphery/blob/c6e4754dab11bd38c6f08ac51c3c868569e93d64/src/interfaces/IStateView.sol
[v4p-quoter]: https://github.com/Uniswap/v4-periphery/blob/c6e4754dab11bd38c6f08ac51c3c868569e93d64/src/interfaces/IV4Quoter.sol
[v4p-router]: https://github.com/Uniswap/v4-periphery/blob/c6e4754dab11bd38c6f08ac51c3c868569e93d64/src/interfaces/IV4Router.sol
[v4p-license]: https://github.com/Uniswap/v4-periphery/blob/c6e4754dab11bd38c6f08ac51c3c868569e93d64/LICENSE
[v4p-actions]: https://github.com/Uniswap/v4-periphery/blob/c6e4754dab11bd38c6f08ac51c3c868569e93d64/src/libraries/Actions.sol
[ur-iur]: https://github.com/Uniswap/universal-router/blob/3be05ae044039af7610414da0ac36e4944eea566/contracts/interfaces/IUniversalRouter.sol
[ur-commands]: https://github.com/Uniswap/universal-router/blob/3be05ae044039af7610414da0ac36e4944eea566/contracts/libraries/Commands.sol
[ur-license]: https://github.com/Uniswap/universal-router/blob/3be05ae044039af7610414da0ac36e4944eea566/LICENSE
[p2-at]: https://github.com/Uniswap/permit2/blob/cc56ad0f3439c502c246fc5cfcc3db92bb8b7219/src/interfaces/IAllowanceTransfer.sol
[p2-license]: https://github.com/Uniswap/permit2/blob/cc56ad0f3439c502c246fc5cfcc3db92bb8b7219/LICENSE
[inf-poolkey]: https://github.com/pancakeswap/infinity-core/blob/3c5ef1be1f71442d8bc60cc6fd11f9c677b714df/src/types/PoolKey.sol
[inf-vault]: https://github.com/pancakeswap/infinity-core/blob/3c5ef1be1f71442d8bc60cc6fd11f9c677b714df/src/interfaces/IVault.sol
[inf-pm]: https://github.com/pancakeswap/infinity-core/blob/3c5ef1be1f71442d8bc60cc6fd11f9c677b714df/src/interfaces/IPoolManager.sol
[inf-cl]: https://github.com/pancakeswap/infinity-core/blob/3c5ef1be1f71442d8bc60cc6fd11f9c677b714df/src/pool-cl/interfaces/ICLPoolManager.sol
[inf-bin]: https://github.com/pancakeswap/infinity-core/blob/3c5ef1be1f71442d8bc60cc6fd11f9c677b714df/src/pool-bin/interfaces/IBinPoolManager.sol
[inf-lcb]: https://github.com/pancakeswap/infinity-core/blob/3c5ef1be1f71442d8bc60cc6fd11f9c677b714df/src/interfaces/ILockCallback.sol
[inf-license]: https://github.com/pancakeswap/infinity-core/blob/3c5ef1be1f71442d8bc60cc6fd11f9c677b714df/LICENSE
[mav-pool]: https://github.com/maverickprotocol/v2-common/blob/d91e8714a20b65913166d6b6608590ff822c3f06/contracts/interfaces/IMaverickV2Pool.sol
[mav-cb]: https://github.com/maverickprotocol/v2-common/blob/d91e8714a20b65913166d6b6608590ff822c3f06/contracts/interfaces/IMaverickV2SwapCallback.sol
[mav-license]: https://github.com/maverickprotocol/v2-common/blob/d91e8714a20b65913166d6b6608590ff822c3f06/LICENSE

## Notice A: MIT (Uniswap v4-core and v4-periphery)

The text of [`Uniswap/v4-core/licenses/MIT_LICENSE`][v4-mit] and
[`Uniswap/v4-periphery/LICENSE`][v4p-license], which are identical apart from a final newline. The
copyright line's trailing space is omitted:

```text
Copyright 2023 Universal Navigation Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the “Software”), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## Notice B: GNU General Public License, version 2

The license the `GPL-2.0-or-later` upstream files above name, and the license of the
[`pancakeswap/infinity-core`][inf-license] and [`maverickprotocol/v2-common`][mav-license]
repositories. Their `LICENSE` files carry this version with a postal address where this text has
<https://fsf.org/>, and in infinity-core's case a different line layout. This text is
<https://www.gnu.org/licenses/old-licenses/gpl-2.0.txt>:

```text
                    GNU GENERAL PUBLIC LICENSE
                       Version 2, June 1991

 Copyright (C) 1989, 1991 Free Software Foundation, Inc.,
 <https://fsf.org/>
 Everyone is permitted to copy and distribute verbatim copies
 of this license document, but changing it is not allowed.

                            Preamble

  The licenses for most software are designed to take away your
freedom to share and change it.  By contrast, the GNU General Public
License is intended to guarantee your freedom to share and change free
software--to make sure the software is free for all its users.  This
General Public License applies to most of the Free Software
Foundation's software and to any other program whose authors commit to
using it.  (Some other Free Software Foundation software is covered by
the GNU Lesser General Public License instead.)  You can apply it to
your programs, too.

  When we speak of free software, we are referring to freedom, not
price.  Our General Public Licenses are designed to make sure that you
have the freedom to distribute copies of free software (and charge for
this service if you wish), that you receive source code or can get it
if you want it, that you can change the software or use pieces of it
in new free programs; and that you know you can do these things.

  To protect your rights, we need to make restrictions that forbid
anyone to deny you these rights or to ask you to surrender the rights.
These restrictions translate to certain responsibilities for you if you
distribute copies of the software, or if you modify it.

  For example, if you distribute copies of such a program, whether
gratis or for a fee, you must give the recipients all the rights that
you have.  You must make sure that they, too, receive or can get the
source code.  And you must show them these terms so they know their
rights.

  We protect your rights with two steps: (1) copyright the software, and
(2) offer you this license which gives you legal permission to copy,
distribute and/or modify the software.

  Also, for each author's protection and ours, we want to make certain
that everyone understands that there is no warranty for this free
software.  If the software is modified by someone else and passed on, we
want its recipients to know that what they have is not the original, so
that any problems introduced by others will not reflect on the original
authors' reputations.

  Finally, any free program is threatened constantly by software
patents.  We wish to avoid the danger that redistributors of a free
program will individually obtain patent licenses, in effect making the
program proprietary.  To prevent this, we have made it clear that any
patent must be licensed for everyone's free use or not licensed at all.

  The precise terms and conditions for copying, distribution and
modification follow.

                    GNU GENERAL PUBLIC LICENSE
   TERMS AND CONDITIONS FOR COPYING, DISTRIBUTION AND MODIFICATION

  0. This License applies to any program or other work which contains
a notice placed by the copyright holder saying it may be distributed
under the terms of this General Public License.  The "Program", below,
refers to any such program or work, and a "work based on the Program"
means either the Program or any derivative work under copyright law:
that is to say, a work containing the Program or a portion of it,
either verbatim or with modifications and/or translated into another
language.  (Hereinafter, translation is included without limitation in
the term "modification".)  Each licensee is addressed as "you".

Activities other than copying, distribution and modification are not
covered by this License; they are outside its scope.  The act of
running the Program is not restricted, and the output from the Program
is covered only if its contents constitute a work based on the
Program (independent of having been made by running the Program).
Whether that is true depends on what the Program does.

  1. You may copy and distribute verbatim copies of the Program's
source code as you receive it, in any medium, provided that you
conspicuously and appropriately publish on each copy an appropriate
copyright notice and disclaimer of warranty; keep intact all the
notices that refer to this License and to the absence of any warranty;
and give any other recipients of the Program a copy of this License
along with the Program.

You may charge a fee for the physical act of transferring a copy, and
you may at your option offer warranty protection in exchange for a fee.

  2. You may modify your copy or copies of the Program or any portion
of it, thus forming a work based on the Program, and copy and
distribute such modifications or work under the terms of Section 1
above, provided that you also meet all of these conditions:

    a) You must cause the modified files to carry prominent notices
    stating that you changed the files and the date of any change.

    b) You must cause any work that you distribute or publish, that in
    whole or in part contains or is derived from the Program or any
    part thereof, to be licensed as a whole at no charge to all third
    parties under the terms of this License.

    c) If the modified program normally reads commands interactively
    when run, you must cause it, when started running for such
    interactive use in the most ordinary way, to print or display an
    announcement including an appropriate copyright notice and a
    notice that there is no warranty (or else, saying that you provide
    a warranty) and that users may redistribute the program under
    these conditions, and telling the user how to view a copy of this
    License.  (Exception: if the Program itself is interactive but
    does not normally print such an announcement, your work based on
    the Program is not required to print an announcement.)

These requirements apply to the modified work as a whole.  If
identifiable sections of that work are not derived from the Program,
and can be reasonably considered independent and separate works in
themselves, then this License, and its terms, do not apply to those
sections when you distribute them as separate works.  But when you
distribute the same sections as part of a whole which is a work based
on the Program, the distribution of the whole must be on the terms of
this License, whose permissions for other licensees extend to the
entire whole, and thus to each and every part regardless of who wrote it.

Thus, it is not the intent of this section to claim rights or contest
your rights to work written entirely by you; rather, the intent is to
exercise the right to control the distribution of derivative or
collective works based on the Program.

In addition, mere aggregation of another work not based on the Program
with the Program (or with a work based on the Program) on a volume of
a storage or distribution medium does not bring the other work under
the scope of this License.

  3. You may copy and distribute the Program (or a work based on it,
under Section 2) in object code or executable form under the terms of
Sections 1 and 2 above provided that you also do one of the following:

    a) Accompany it with the complete corresponding machine-readable
    source code, which must be distributed under the terms of Sections
    1 and 2 above on a medium customarily used for software interchange; or,

    b) Accompany it with a written offer, valid for at least three
    years, to give any third party, for a charge no more than your
    cost of physically performing source distribution, a complete
    machine-readable copy of the corresponding source code, to be
    distributed under the terms of Sections 1 and 2 above on a medium
    customarily used for software interchange; or,

    c) Accompany it with the information you received as to the offer
    to distribute corresponding source code.  (This alternative is
    allowed only for noncommercial distribution and only if you
    received the program in object code or executable form with such
    an offer, in accord with Subsection b above.)

The source code for a work means the preferred form of the work for
making modifications to it.  For an executable work, complete source
code means all the source code for all modules it contains, plus any
associated interface definition files, plus the scripts used to
control compilation and installation of the executable.  However, as a
special exception, the source code distributed need not include
anything that is normally distributed (in either source or binary
form) with the major components (compiler, kernel, and so on) of the
operating system on which the executable runs, unless that component
itself accompanies the executable.

If distribution of executable or object code is made by offering
access to copy from a designated place, then offering equivalent
access to copy the source code from the same place counts as
distribution of the source code, even though third parties are not
compelled to copy the source along with the object code.

  4. You may not copy, modify, sublicense, or distribute the Program
except as expressly provided under this License.  Any attempt
otherwise to copy, modify, sublicense or distribute the Program is
void, and will automatically terminate your rights under this License.
However, parties who have received copies, or rights, from you under
this License will not have their licenses terminated so long as such
parties remain in full compliance.

  5. You are not required to accept this License, since you have not
signed it.  However, nothing else grants you permission to modify or
distribute the Program or its derivative works.  These actions are
prohibited by law if you do not accept this License.  Therefore, by
modifying or distributing the Program (or any work based on the
Program), you indicate your acceptance of this License to do so, and
all its terms and conditions for copying, distributing or modifying
the Program or works based on it.

  6. Each time you redistribute the Program (or any work based on the
Program), the recipient automatically receives a license from the
original licensor to copy, distribute or modify the Program subject to
these terms and conditions.  You may not impose any further
restrictions on the recipients' exercise of the rights granted herein.
You are not responsible for enforcing compliance by third parties to
this License.

  7. If, as a consequence of a court judgment or allegation of patent
infringement or for any other reason (not limited to patent issues),
conditions are imposed on you (whether by court order, agreement or
otherwise) that contradict the conditions of this License, they do not
excuse you from the conditions of this License.  If you cannot
distribute so as to satisfy simultaneously your obligations under this
License and any other pertinent obligations, then as a consequence you
may not distribute the Program at all.  For example, if a patent
license would not permit royalty-free redistribution of the Program by
all those who receive copies directly or indirectly through you, then
the only way you could satisfy both it and this License would be to
refrain entirely from distribution of the Program.

If any portion of this section is held invalid or unenforceable under
any particular circumstance, the balance of the section is intended to
apply and the section as a whole is intended to apply in other
circumstances.

It is not the purpose of this section to induce you to infringe any
patents or other property right claims or to contest validity of any
such claims; this section has the sole purpose of protecting the
integrity of the free software distribution system, which is
implemented by public license practices.  Many people have made
generous contributions to the wide range of software distributed
through that system in reliance on consistent application of that
system; it is up to the author/donor to decide if he or she is willing
to distribute software through any other system and a licensee cannot
impose that choice.

This section is intended to make thoroughly clear what is believed to
be a consequence of the rest of this License.

  8. If the distribution and/or use of the Program is restricted in
certain countries either by patents or by copyrighted interfaces, the
original copyright holder who places the Program under this License
may add an explicit geographical distribution limitation excluding
those countries, so that distribution is permitted only in or among
countries not thus excluded.  In such case, this License incorporates
the limitation as if written in the body of this License.

  9. The Free Software Foundation may publish revised and/or new versions
of the General Public License from time to time.  Such new versions will
be similar in spirit to the present version, but may differ in detail to
address new problems or concerns.

Each version is given a distinguishing version number.  If the Program
specifies a version number of this License which applies to it and "any
later version", you have the option of following the terms and conditions
either of that version or of any later version published by the Free
Software Foundation.  If the Program does not specify a version number of
this License, you may choose any version ever published by the Free Software
Foundation.

  10. If you wish to incorporate parts of the Program into other free
programs whose distribution conditions are different, write to the author
to ask for permission.  For software which is copyrighted by the Free
Software Foundation, write to the Free Software Foundation; we sometimes
make exceptions for this.  Our decision will be guided by the two goals
of preserving the free status of all derivatives of our free software and
of promoting the sharing and reuse of software generally.

                            NO WARRANTY

  11. BECAUSE THE PROGRAM IS LICENSED FREE OF CHARGE, THERE IS NO WARRANTY
FOR THE PROGRAM, TO THE EXTENT PERMITTED BY APPLICABLE LAW.  EXCEPT WHEN
OTHERWISE STATED IN WRITING THE COPYRIGHT HOLDERS AND/OR OTHER PARTIES
PROVIDE THE PROGRAM "AS IS" WITHOUT WARRANTY OF ANY KIND, EITHER EXPRESSED
OR IMPLIED, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE.  THE ENTIRE RISK AS
TO THE QUALITY AND PERFORMANCE OF THE PROGRAM IS WITH YOU.  SHOULD THE
PROGRAM PROVE DEFECTIVE, YOU ASSUME THE COST OF ALL NECESSARY SERVICING,
REPAIR OR CORRECTION.

  12. IN NO EVENT UNLESS REQUIRED BY APPLICABLE LAW OR AGREED TO IN WRITING
WILL ANY COPYRIGHT HOLDER, OR ANY OTHER PARTY WHO MAY MODIFY AND/OR
REDISTRIBUTE THE PROGRAM AS PERMITTED ABOVE, BE LIABLE TO YOU FOR DAMAGES,
INCLUDING ANY GENERAL, SPECIAL, INCIDENTAL OR CONSEQUENTIAL DAMAGES ARISING
OUT OF THE USE OR INABILITY TO USE THE PROGRAM (INCLUDING BUT NOT LIMITED
TO LOSS OF DATA OR DATA BEING RENDERED INACCURATE OR LOSSES SUSTAINED BY
YOU OR THIRD PARTIES OR A FAILURE OF THE PROGRAM TO OPERATE WITH ANY OTHER
PROGRAMS), EVEN IF SUCH HOLDER OR OTHER PARTY HAS BEEN ADVISED OF THE
POSSIBILITY OF SUCH DAMAGES.

                     END OF TERMS AND CONDITIONS

            How to Apply These Terms to Your New Programs

  If you develop a new program, and you want it to be of the greatest
possible use to the public, the best way to achieve this is to make it
free software which everyone can redistribute and change under these terms.

  To do so, attach the following notices to the program.  It is safest
to attach them to the start of each source file to most effectively
convey the exclusion of warranty; and each file should have at least
the "copyright" line and a pointer to where the full notice is found.

    <one line to give the program's name and a brief idea of what it does.>
    Copyright (C) <year>  <name of author>

    This program is free software; you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation; either version 2 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License along
    with this program; if not, see <https://www.gnu.org/licenses/>.

Also add information on how to contact you by electronic and paper mail.

If the program is interactive, make it output a short notice like this
when it starts in an interactive mode:

    Gnomovision version 69, Copyright (C) year name of author
    Gnomovision comes with ABSOLUTELY NO WARRANTY; for details type `show w'.
    This is free software, and you are welcome to redistribute it
    under certain conditions; type `show c' for details.

The hypothetical commands `show w' and `show c' should show the appropriate
parts of the General Public License.  Of course, the commands you use may
be called something other than `show w' and `show c'; they could even be
mouse-clicks or menu items--whatever suits your program.

You should also get your employer (if you work as a programmer) or your
school, if any, to sign a "copyright disclaimer" for the program, if
necessary.  Here is a sample; alter the names:

  Yoyodyne, Inc., hereby disclaims all copyright interest in the program
  `Gnomovision' (which makes passes at compilers) written by James Hacker.

  <signature of Moe Ghoul>, 1 April 1989
  Moe Ghoul, President of Vice

This General Public License does not permit incorporating your program into
proprietary programs.  If your program is a subroutine library, you may
consider it more useful to permit linking proprietary applications with the
library.  If this is what you want to do, use the GNU Lesser General
Public License instead of this License.
```

## Notice C: MIT (Uniswap Permit2)

The text of [`Uniswap/permit2/LICENSE`][p2-license]:

```text
MIT License

Copyright (c) 2022 Uniswap Labs

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Notice D: MIT permission notice (PancakeSwap infinity-core files)

The six linked `pancakeswap/infinity-core` files declare `SPDX-License-Identifier: MIT` and carry no
copyright line, and the repository has no MIT license file. This is the MIT License permission
notice and disclaimer as published by [SPDX][spdx-mit], without a copyright line:

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

[spdx-mit]: https://spdx.org/licenses/MIT.html
