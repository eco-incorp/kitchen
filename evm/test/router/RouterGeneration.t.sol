// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Dispatcher } from "../../src/Dispatcher.sol";
import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { InfinityPoolKey } from "../../src/interfaces/IPancakeInfinity.sol";
import { IRouter } from "../../src/interfaces/IRouter.sol";
import { Currency, PoolKey } from "../../src/interfaces/IUniswapV4.sol";
import { PotFixture } from "../helpers/PotFixture.sol";
import { MockRefusingRouter } from "../mocks/MockRefusingRouter.sol";
import "forge-std/Test.sol";

/// @title The Router generation's premise
/// @notice `routerGeneration` in `.github/evm-deploy-identity.json` is 4: generations 1, 2 and 3 are
///         occupied by older immutable Routers, and a CREATE3 address cannot be redeployed. These
///         runtime hashes pin why none of the three occupied addresses can host this tree, and the
///         selector tables pin what generation 4 must answer — and must no longer answer.
/// @dev The generation-1 address is `0xE1A4a7FfbFf9f66D614fC755CE4D33B457dA0A74`. Base held 22,902
///      bytes there at block 51,183,404, keccak `0x32f0…87c3` — taken twice over and agreeing:
///      `keccak256(eth_getCode)`, and the `codeHash` that address's `eth_getProof` reports out of
///      the state trie. Generations 2 and 3 are the `codeHashes.router` of kitchen-evm 1.0.0 and 1.1.0
///      release artifacts, respectively.
///
///      Only the negative is asserted about occupancy. Whether generation 4 is unoccupied on each
///      target chain is a live fact the deploy's occupancy check must re-establish per run.
contract RouterGenerationTest is Test {
    bytes32 internal constant GENERATION_1_RUNTIME_KECCAK =
        0x32f0bd7a7c3fd2eefdcaddf87f4337fb9f0b60897d0119dc15c41b376b3087c3;
    bytes32 internal constant GENERATION_2_RUNTIME_KECCAK =
        0x063caec69943bcbb067ed90f4d6f0ba0daf7e29522b08a2d6aed57bf04e5dd94;
    bytes32 internal constant GENERATION_3_RUNTIME_KECCAK =
        0x0102f36ae22c6e12599edeb7e8fb225382036e0690fad525a6e203fdde96b996;
    /// @dev How many selectors a Pot answers natively: the eleven functions in {Pot}'s ABI.
    uint256 internal constant POT_SELECTORS = 13;

    // =========================================================================
    //  The occupied generations hold Routers this tree no longer builds
    // =========================================================================

    /// @notice If this tree still built the Router occupying an earlier generation, the bump would have
    ///         abandoned a live address for nothing — and relocated nothing, since a generation moves
    ///         no Pot, but stranded that address's venues on old code for good.
    function test_generation1HoldsARouterThisTreeNoLongerBuilds() public {
        assertTrue(
            keccak256(address(new Router()).code) != GENERATION_1_RUNTIME_KECCAK,
            "generation 1 holds exactly this Router - the bump abandoned an address for nothing"
        );
    }

    function test_generation2HoldsARouterThisTreeNoLongerBuilds() public {
        assertTrue(
            keccak256(address(new Router()).code) != GENERATION_2_RUNTIME_KECCAK,
            "generation 2 holds exactly this Router - the bump abandoned an address for nothing"
        );
    }

    /// @notice Generation 3 is the live Router on mainnet: the one the 1.1.0 Kitchen records.
    function test_generation3HoldsARouterThisTreeNoLongerBuilds() public {
        assertTrue(
            keccak256(address(new Router()).code) != GENERATION_3_RUNTIME_KECCAK,
            "generation 3 holds exactly this Router - the bump abandoned an address for nothing"
        );
    }

    // =========================================================================
    //  What generation 4 answers
    // =========================================================================

    /// @notice Pin every supported pool callback by dispatch. Omitting one breaks that venue at the deployed address.
    /// @dev Literals, cross-checked against their signatures, so neither a rename in `IRouter` nor in
    ///      `Router` can move the list with it. With no swap in flight each is refused by its handler's
    ///      guard; a selector the Router did not dispatch would reach its fallback instead and revert
    ///      {Router.UnknownSelector}.
    function test_generation4AnswersEveryPoolCallback() public {
        Router router = new Router();
        bytes4[9] memory selectors = [
            bytes4(0xfa461e33),
            bytes4(0x23a69e75),
            bytes4(0x2c8958f6),
            bytes4(0x13abb0ca),
            bytes4(0x82800e84),
            bytes4(0xfa85398b),
            bytes4(0x91dd7346),
            bytes4(0xab6291fe),
            bytes4(0x67ca7c91)
        ];
        string[9] memory signatures = [
            "uniswapV3SwapCallback(int256,int256,bytes)",
            "pancakeV3SwapCallback(int256,int256,bytes)",
            "algebraSwapCallback(int256,int256,bytes)",
            "synthraV3SwapCallback(int256,int256,bytes)",
            "unitFlowV3SwapCallback(int256,int256,bytes)",
            "hyperswapV3SwapCallback(int256,int256,bytes)",
            "unlockCallback(bytes)",
            "lockAcquired(bytes)",
            "maverickV2SwapCallback(address,uint256,uint256,bytes)"
        ];

        for (uint256 i = 0; i < selectors.length; i++) {
            assertEq(selectors[i], bytes4(keccak256(bytes(signatures[i]))), signatures[i]);

            bytes memory args = abi.encode(int256(1), int256(-1), bytes(""));
            if (i == 6 || i == 7) {
                args = abi.encode(bytes(""));
            } else if (i == 8) {
                args = abi.encode(address(0), uint256(1), uint256(0), bytes(""));
            }
            (bool ok, bytes memory ret) = address(router).call(abi.encodePacked(selectors[i], args));
            assertFalse(ok, signatures[i]);
            assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCallback.selector), signatures[i]);
        }
    }

    /// @notice The six generation-4 entrypoints, the selectors a compiled program carries. Each is
    ///         dispatched (refused by `onlySelf`, not by "no such function") to anyone but the Pot.
    /// @dev Literals cross-checked against signatures and against `IRouter`, so a signature change —
    ///      which strands every program compiled against this one — fails here first.
    function test_generation4EntrypointsAreDispatchedAndOnlySelf() public {
        Router router = new Router();
        (bytes4[6] memory selectors, string[6] memory signatures) = _entrypoints();
        bytes4[6] memory declared = [
            IRouter.swapV3.selector,
            IRouter.swapV4.selector,
            IRouter.swapMaverickV2.selector,
            IRouter.swapInfinityCL.selector,
            IRouter.swapInfinityBin.selector,
            IRouter.flash.selector
        ];

        PoolKey memory v4Key = PoolKey({
            currency0: Currency.wrap(address(1)),
            currency1: Currency.wrap(address(2)),
            fee: 500,
            tickSpacing: 10,
            hooks: address(0)
        });
        InfinityPoolKey memory infKey = InfinityPoolKey({
            currency0: Currency.wrap(address(1)),
            currency1: Currency.wrap(address(2)),
            hooks: address(0),
            poolManager: address(3),
            fee: 500,
            parameters: bytes32(0)
        });
        bytes memory v3Call = abi.encodeCall(IRouter.swapV3, (address(3), address(1), true, 1, 0, address(this)));
        bytes[6] memory args = [
            abi.encode(address(3), address(1), true, uint256(1), uint160(0), address(this)),
            abi.encode(address(3), v4Key, address(1), true, uint256(1), uint160(0), address(this)),
            abi.encode(address(3), address(1), true, uint256(1), int32(0), address(this)),
            abi.encode(address(3), infKey, address(1), true, uint256(1), uint160(0), address(this)),
            abi.encode(address(3), infKey, address(1), true, uint256(1), address(this)),
            abi.encode(bytes(hex"01"), v3Call)
        ];

        for (uint256 i = 0; i < selectors.length; i++) {
            assertEq(selectors[i], bytes4(keccak256(bytes(signatures[i]))), signatures[i]);
            assertEq(selectors[i], declared[i], signatures[i]);

            (bool ok, bytes memory ret) = address(router).call(abi.encodePacked(selectors[i], args[i]));
            assertFalse(ok, signatures[i]);
            assertEq(ret, abi.encodeWithSelector(Router.UnauthorizedCaller.selector), signatures[i]);
        }
    }

    // =========================================================================
    //  What generation 4 no longer answers
    // =========================================================================

    /// @notice Every generation-3 entrypoint is gone: each reaches the fallback and reverts
    ///         {Router.UnknownSelector} naming it — on the bare Router and through a Pot, as the Pot. A program
    /// compiled for generation 3 and cooked on a generation-4 Pot fails at its first swap, loudly, rather
    ///         than being misread by an entrypoint that happens to share a selector.
    /// @dev Literals cross-checked against the generation-3 signatures (origin's `IRouter` before
    ///      this generation): `SwapParams` and `QuoteParams` are spelled out as tuples.
    function test_generation3EntrypointsAreUnknownSelectors() public {
        Router router = new Router();
        Pot pot = PotFixture.deploy(address(this), address(router));
        string memory swapParams =
            "(uint8,address,(address,address,uint24,int24,address),address,address,int256,uint160,address,address,bytes)";
        string memory quoteParams =
            "(uint8,address,(address,address,uint24,int24,address),address,address,address,int256,uint160)";
        string memory infKey = "(address,address,address,address,uint24,bytes32)";

        bytes4[12] memory selectors = [
            bytes4(0x719b4468),
            bytes4(0x67a6265e),
            bytes4(0x55d880f3),
            bytes4(0xcebb6f4e),
            bytes4(0xa5e2989d),
            bytes4(0x7c9e9da3),
            bytes4(0x0249b0f6),
            bytes4(0xc3b093a8),
            bytes4(0x400f5106),
            bytes4(0x92b16866),
            bytes4(0xeb55e6f1),
            bytes4(0x469067b2)
        ];
        string[12] memory signatures = [
            string.concat("swap(", swapParams, ")"),
            string.concat("quote(", quoteParams, ")"),
            string.concat("swapMaverickV2Bounded(", swapParams, ",int32)"),
            string.concat("quoteMaverickV2Bounded(", quoteParams, ",int32)"),
            "swapV3(address,address,address,int256,uint160,address,address)",
            "swapV4(address,(address,address,uint24,int24,address),bool,int256,uint160,address,address)",
            string.concat("swapInfinityCL(address,", infKey, ",bool,int256,uint160,address,address,bytes)"),
            string.concat("swapInfinityBin(address,", infKey, ",bool,int128,address,address,bytes)"),
            string.concat("quoteInfinityCL(address,", infKey, ",bool,int256,uint160)"),
            string.concat("quoteInfinityBin(address,", infKey, ",bool,int128)"),
            string.concat("simulateSwap(", quoteParams, ")"),
            string.concat("simulateMaverickV2Bounded(", quoteParams, ",int32)")
        ];

        for (uint256 i = 0; i < selectors.length; i++) {
            assertEq(selectors[i], bytes4(keccak256(bytes(signatures[i]))), signatures[i]);
            bytes memory call_ = abi.encodePacked(selectors[i], new bytes(512));
            bytes memory unknown = abi.encodeWithSelector(Router.UnknownSelector.selector, selectors[i]);

            (bool ok, bytes memory ret) = address(router).call(call_);
            assertFalse(ok, signatures[i]);
            assertEq(ret, unknown, string.concat("bare Router answered ", signatures[i]));

            vm.prank(address(pot));
            (ok, ret) = address(pot).call(call_);
            assertFalse(ok, signatures[i]);
            assertEq(ret, unknown, string.concat("a Pot answered ", signatures[i]));
        }
    }

    // =========================================================================
    //  Nothing the Router answers is shadowed by the Pot
    // =========================================================================

    /// @notice The Pot dispatches its own selectors BEFORE falling through to the Router, so a Router
    ///         function sharing one would be unreachable — and a pool callback sharing one would send
    ///         the pool to a Pot getter instead. No generation-4 selector collides with any of them.
    function test_noGeneration4SelectorIsShadowedByThePot() public pure {
        bytes4[14] memory shadowed = _shadowedSelectors();
        bytes4[17] memory routed = [
            Dispatcher.addHandler.selector,
            Dispatcher.handler.selector,
            Router.swapV3.selector,
            Router.swapV4.selector,
            Router.swapMaverickV2.selector,
            Router.swapInfinityCL.selector,
            Router.swapInfinityBin.selector,
            Router.flash.selector,
            Router.uniswapV3SwapCallback.selector,
            Router.pancakeV3SwapCallback.selector,
            Router.algebraSwapCallback.selector,
            Router.synthraV3SwapCallback.selector,
            Router.unitFlowV3SwapCallback.selector,
            Router.hyperswapV3SwapCallback.selector,
            Router.maverickV2SwapCallback.selector,
            Router.unlockCallback.selector,
            Router.lockAcquired.selector
        ];
        for (uint256 i = 0; i < routed.length; i++) {
            for (uint256 j = 0; j < shadowed.length; j++) {
                assertTrue(routed[i] != shadowed[j], "a Router selector is shadowed by the Pot's own dispatch");
            }
        }
    }

    /// @notice Every selector the gate above calls shadowed is one a real {Pot} actually answers
    ///         before its fallback, so a rename turns the gate red instead of leaving it guarding a
    ///         selector nothing dispatches.
    function test_potDispatchesEveryShadowedSelector() public {
        Pot pot = PotFixture.deploy(address(this), address(new MockRefusingRouter()));
        bytes4[7] memory live = [
            Pot.inFlightEngine.selector,
            bytes4(keccak256("gateSalt()")),
            Pot.router.selector,
            bytes4(keccak256("dispatcher()")),
            bytes4(keccak256("userSalt()")),
            bytes4(keccak256("kitchen()")),
            bytes4(keccak256("owner()"))
        ];
        for (uint256 i = 0; i < live.length; i++) {
            (bool ok, bytes memory ret) = address(pot).staticcall(abi.encodePacked(live[i]));
            assertTrue(ok, "the Pot does not dispatch a selector the gate calls shadowed");
            assertEq(ret.length, 32, "a native getter returns a word; the fallback would not");
        }

        // The native mutators, which answer no word: each is refused by the Pot's own gate, which
        // the fallback (delegatecalling a Router that reverts with its own error) would not answer
        // with. `eval` is reachable only from the engine of a cook in flight, and there is none.
        // `upgradeRouter` reaches the Dispatcher by the Pot's own hand, not the fallback's.
        vm.startPrank(makeAddr("stranger"));
        vm.expectRevert(Pot.RouterUpgradeOnly.selector);
        pot.setRouter(address(this));
        vm.expectRevert(Pot.NotOwner.selector);
        pot.upgradeRouter();
        vm.expectRevert(Pot.NotInFlightEngine.selector);
        pot.eval("");
        vm.expectRevert(Pot.NotOwner.selector);
        pot.invalidateNonces(0, 1);
        vm.expectRevert(Pot.Expired.selector);
        pot.cookSigned(address(this), hex"00", 0, 0, 0, address(0), "");
        vm.stopPrank();
    }

    /// @notice Every selector the Pot's dispatcher holds is one the gate above knows about. The two
    ///         tests above each close the loop in one direction only — both start from the written
    ///         list, so a selector ADDED to the Pot shadows a Router selector with nothing here to
    ///         notice, which is how `eval(bytes)` arrived. The dispatcher itself is the list: solc
    ///         emits each selector it dispatches as a PUSH4 immediate in the runtime.
    function test_everySelectorThePotDispatchesIsShadowed() public {
        Pot pot = PotFixture.deploy(address(this), address(new MockRefusingRouter()));
        bytes4[14] memory shadowed = _shadowedSelectors();
        bytes4[] memory dispatched = _dispatchedSelectors(address(pot));

        // Asserts the scan found the dispatcher rather than nothing: a scan that walked past it
        // would satisfy every assertion below by having no selector to test.
        assertEq(dispatched.length, POT_SELECTORS, "the Pot's dispatcher does not hold the selectors it answers");

        for (uint256 i = 0; i < dispatched.length; i++) {
            bool listed;
            for (uint256 j = 0; j < shadowed.length; j++) {
                listed = listed || dispatched[i] == shadowed[j];
            }
            assertTrue(listed, "a selector the Pot dispatches is not in the shadowed set the gate checks");
        }
    }

    // =========================================================================
    //  Helpers
    // =========================================================================

    /// @dev Every selector a Pot answers before its fallback, so a Router function sharing one would
    ///      be unreachable. Both gates above read this one list.
    function _shadowedSelectors() internal pure returns (bytes4[14] memory shadowed) {
        shadowed = [
            Pot.cook.selector,
            Pot.cookSigned.selector,
            Pot.invalidateNonces.selector,
            Pot.eval.selector,
            Pot.inFlightEngine.selector,
            bytes4(keccak256("gateSalt()")),
            Pot.router.selector,
            Pot.setRouter.selector,
            bytes4(keccak256("upgradeRouter()")),
            bytes4(keccak256("dispatcher()")),
            bytes4(keccak256("userSalt()")),
            bytes4(keccak256("kitchen()")),
            bytes4(keccak256("owner()")),
            bytes4(0xbcb485b8) // cook(bytes[]) — retired, kept so a pre-rename Pot is covered too
        ];
    }

    /// @dev The PUSH4 immediates in a Pot's runtime, deduplicated, less the four-byte constants it
    ///      pushes for something other than dispatch ({_notDispatched}): solc's dispatcher pushes each
    ///      selector it compares against. Every PUSH's own immediate is skipped, so a selector-shaped
    ///      constant inside one is never read as an instruction.
    function _dispatchedSelectors(
        address pot
    ) internal view returns (bytes4[] memory dispatched) {
        bytes memory code = pot.code;
        dispatched = new bytes4[](code.length);
        // Stop at the CBOR metadata solc appends, whose last two bytes are its length: its hash is
        // data, and a 0x63 byte in it would read as a PUSH4 of four bytes of the hash.
        uint256 end = code.length - 2 - (uint256(uint8(code[code.length - 2])) << 8 | uint8(code[code.length - 1]));
        uint256 found;
        uint256 i;
        while (i < end) {
            uint8 op = uint8(code[i]);
            if (op == 0x63 && i + 4 < end) {
                bytes4 selector = bytes4(
                    uint32(uint8(code[i + 1])) << 24 | uint32(uint8(code[i + 2])) << 16 | uint32(uint8(code[i + 3]))
                        << 8 | uint32(uint8(code[i + 4]))
                );
                bool seen = _notDispatched(selector);
                for (uint256 j = 0; j < found; j++) {
                    seen = seen || dispatched[j] == selector;
                }
                if (!seen) {
                    dispatched[found++] = selector;
                }
            }
            i += op >= 0x60 && op <= 0x7F ? uint256(op) - 0x5E : 1;
        }
        assembly {
            mstore(dispatched, found)
        }
    }

    /// @dev The Pot's four-byte constants that are not selectors it answers: the errors it reverts with
    ///      as four-byte immediates, the Kitchen's `executionFee()` it calls, and the ERC-1271
    ///      `isValidSignature` it calls and whose magic value it compares with. One added to the Pot
    ///      without being listed here shows up as a dispatched selector, and the count above fails.
    function _notDispatched(
        bytes4 constant_
    ) internal pure returns (bool) {
        bytes4[18] memory others = [
            Pot.NotOwner.selector,
            Pot.EmptyProgram.selector,
            Pot.EngineHasNoCode.selector,
            Pot.RouterUpgradeOnly.selector,
            Pot.UnapprovedRouter.selector,
            Pot.RouterMissingDecline.selector,
            bytes4(0xc2a825f5), // UnknownSelector(bytes4), the decline the guard compares
            bytes4(0xffffffff), // the probe selector
            Pot.RouterFixed.selector,
            Pot.FeeNotPaid.selector,
            Pot.FeeTransferFailed.selector,
            Pot.NotInFlightEngine.selector,
            Pot.Expired.selector,
            Pot.WrongSubmitter.selector,
            Pot.BadSignature.selector,
            Pot.NonceUsed.selector,
            bytes4(keccak256("executionFee()")),
            bytes4(keccak256("isValidSignature(bytes32,bytes)"))
        ];
        for (uint256 i = 0; i < others.length; i++) {
            if (constant_ == others[i]) {
                return true;
            }
        }
        return false;
    }

    function _entrypoints() internal pure returns (bytes4[6] memory selectors, string[6] memory signatures) {
        selectors = [
            bytes4(0xcc58aa32),
            bytes4(0xd30d30ce),
            bytes4(0xbd7d3caa),
            bytes4(0x36aef335),
            bytes4(0x377367ea),
            bytes4(0x6e46ce3e)
        ];
        signatures = [
            "swapV3(address,address,bool,uint256,uint160,address)",
            "swapV4(address,(address,address,uint24,int24,address),address,bool,uint256,uint160,address)",
            "swapMaverickV2(address,address,bool,uint256,int32,address)",
            "swapInfinityCL(address,(address,address,address,address,uint24,bytes32),address,bool,uint256,uint160,address)",
            "swapInfinityBin(address,(address,address,address,address,uint24,bytes32),address,bool,uint256,address)",
            "flash(bytes,bytes)"
        ];
    }
}
