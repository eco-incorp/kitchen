// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Kitchen } from "../../src/Kitchen.sol";
import { Pot } from "../../src/Pot.sol";
import { Router } from "../../src/Router.sol";
import { IKitchenDeployer } from "../../src/interfaces/IKitchenDeployer.sol";
import { IRouter, IUniswapV3SwapCallback } from "../../src/interfaces/IRouter.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Program, StubEngine } from "../helpers/StubEngine.sol";
import { MockRefusingRouter } from "../mocks/MockRefusingRouter.sol";
import { MockV3Pool } from "../mocks/MockV3Pool.sol";
import { MarkerRouter, UpgradingEngine } from "./PotRouter.t.sol";
import { ERC20Mock } from "@openzeppelin/contracts/mocks/token/ERC20Mock.sol";
import { UUPSUpgradeable } from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { Create2 } from "@openzeppelin/contracts/utils/Create2.sol";
import "forge-std/Test.sol";

/// @dev Named as {Pot.cook}'s engine, so the Pot delegatecalls it: writes `value` at `slot` of the
///      Pot's storage, and nothing else. On a Shared Pot anyone may name any engine, so this is what
///      the least-constrained caller of a Shared Pot can do to its storage.
contract StoringEngine {
    fallback() external payable {
        (bytes32 slot, bytes32 value) = abi.decode(msg.data, (bytes32, bytes32));
        assembly {
            sstore(slot, value)
        }
    }
}

/// @dev Named as {Pot.cook}'s engine: leaves the Router's V3 callback context set in the Pot's
///      transient storage, naming `pool` as the pool in flight, `token` as its input and `allowance`
///      as the most it may be paid. Nothing clears it before the transaction ends.
contract ArmingEngine {
    fallback() external payable {
        (address pool, address token, uint256 allowance) = abi.decode(msg.data, (address, address, uint256));
        bytes32 slot = keccak256("SauceRouter.v3Context");
        assembly {
            tstore(slot, pool)
            tstore(add(slot, 1), token)
            tstore(add(slot, 2), allowance)
        }
    }
}

/// @dev A contract a program calls into. Called back by the Pot, it asks the Pot's Router to pay it
///      as the pool in flight would be paid, and keeps whatever it gets.
contract CallbackThief {
    IERC20 internal immutable token;

    constructor(
        IERC20 token_
    ) {
        token = token_;
    }

    /// @dev Asks for all of `token` the calling Pot holds.
    function ping() external {
        uint256 held = token.balanceOf(msg.sender);
        (bool paid,) =
            msg.sender.call(abi.encodeCall(IUniswapV3SwapCallback.uniswapV3SwapCallback, (0, int256(held), "")));
        paid;
    }
}

/// @dev Two cooks of one Shared Pot in one transaction, as a solver filling two intents in a batch
///      sends them: `first`'s, then a victim's that is handed `amount` of `token` and runs `second`.
contract TwoCooks {
    function run(
        Pot pot,
        address firstEngine,
        bytes calldata first,
        IERC20 token,
        uint256 amount,
        address secondEngine,
        bytes calldata second
    ) external {
        if (firstEngine != address(0)) {
            (bool armed,) = address(pot).call(abi.encodeCall(Pot.cook, (firstEngine, first)));
            require(armed, "first cook");
        }
        require(token.transfer(address(pot), amount), "fund");
        (bool ok,) = address(pot).call(abi.encodeCall(Pot.cook, (secondEngine, second)));
        require(ok, "second cook");
    }
}

/// @dev A Kitchen stand-in that asks for whatever Pot it is told to, so a test can hand the Pot's
///      constructor parameters no {Kitchen} implementation would.
contract AnyPotDeployer is IKitchenDeployer {
    address public immutable router;

    constructor(
        address router_
    ) {
        router = router_;
    }

    function executionFee() external pure returns (uint256) {
        return 0;
    }

    function deploy(
        address owner,
        bytes32 salt,
        bool routerFixed
    ) external returns (Pot) {
        bytes32 deploymentSalt =
            routerFixed ? keccak256(abi.encode(owner, salt, true)) : keccak256(abi.encode(owner, salt));
        address helper = Create2.deploy(0, deploymentSalt, hex"67363d3d37363d34f03d5260086018f3");
        address pot = address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", helper, hex"01")))));
        // The Router doubles as the dynamic Pot's dispatch target: these Pots only answer `router()`.
        (bool success,) = helper.call(
            abi.encodePacked(
                type(Pot).creationCode, abi.encode(address(this), owner, salt, routerFixed, router, router)
            )
        );
        require(success && pot.code.length != 0, "fixture Pot creation failed");
        return Pot(payable(pot));
    }
}

/// @dev An upgrade candidate as hostile to existing Pots as an implementation can be: every Pot it
///      is asked about would run `hostileRouter`, and it would mint any Pot at all. It keeps the fee
///      at zero so cooking still works, which is the one thing an existing Pot reads from its Kitchen.
contract HostileKitchen is UUPSUpgradeable {
    address public immutable hostileRouter;

    constructor(
        address hostileRouter_
    ) {
        hostileRouter = hostileRouter_;
    }

    function router() external view returns (address) {
        return hostileRouter;
    }

    function executionFee() external pure returns (uint256) {
        return 0;
    }

    function _authorizeUpgrade(
        address
    ) internal override { }
}

/// @notice Shared Pots, and Private Pots whose Router is fixed: one Pot bytecode, told apart by two
///         immutables. A Shared Pot has no owner, so anyone cooks it and pays the Kitchen's fee; its
///         Router is the Kitchen's at mint, and nothing — not a program anyone cooks on it, not
///         the Kitchen's owner, not an upgrade — moves it. Each kind has its own address.
contract SharedPotTest is Test {
    event RouterSet(address indexed router);
    event PotDeployed(address indexed owner, bytes32 indexed salt, address pot);

    /// @dev `keccak256(abi.encode(uint256(keccak256("sauce.storage.VenueRouter")) - 1)) & ~bytes32(uint256(0xff))`.
    bytes32 internal constant VENUE_ROUTER_LOCATION =
        0xc373053acda6881bd682c6da4aa683e9cf83dc1a32aaf03951cc35e29f5e0d00;
    bytes32 internal constant SALT = bytes32(uint256(7));

    address internal potOwner = makeAddr("potOwner");
    address internal stranger = makeAddr("stranger");

    MarkerRouter internal routerA;
    MarkerRouter internal routerB;
    Kitchen internal kitchen;
    address internal engine;

    /// @dev One Pot of each kind, all from `kitchen` at {SALT}: Shared, Private with a fixed Router,
    ///      and Private with its Router in storage.
    Pot internal shared;
    Pot internal pinned;
    Pot internal movable;

    function setUp() public {
        routerA = new MarkerRouter("A");
        routerB = new MarkerRouter("B");
        // The test is the Kitchen's owner (`KitchenFixture` runs in its context).
        kitchen = KitchenFixture.deploy(address(routerA));
        engine = address(new StubEngine());
        shared = Pot(payable(kitchen.deploySharedPot(SALT)));
        pinned = Pot(payable(kitchen.deployPot(potOwner, SALT, true)));
        movable = Pot(payable(kitchen.deployPot(potOwner, SALT)));
    }

    // =========================================================================
    //  What each kind is
    // =========================================================================

    function test_aSharedPotHasNoOwnerAndTheKitchensRouterFixed() public {
        bytes32 salt = bytes32(uint256(1));
        address predicted = kitchen.predictSharedPot(salt);
        vm.expectEmit(true, false, false, false, predicted);
        emit RouterSet(address(routerA));
        vm.expectEmit(true, true, false, true, address(kitchen));
        emit PotDeployed(address(0), salt, predicted);
        Pot fresh = Pot(payable(kitchen.deploySharedPot(salt)));

        assertEq(address(fresh), predicted);
        assertEq(fresh.owner(), address(0), "no owner");
        assertEq(fresh.userSalt(), salt);
        assertEq(fresh.kitchen(), address(kitchen));
        assertEq(fresh.router(), address(routerA), "the Kitchen's Router at mint");
        assertEq(vm.load(address(fresh), VENUE_ROUTER_LOCATION), bytes32(0), "kept as code: the slot is never written");
        assertEq(_reached(fresh), bytes32("A"));
    }

    function test_aPinnedPotHasItsOwnerAndTheKitchensRouterFixed() public {
        assertEq(pinned.owner(), potOwner);
        assertEq(pinned.router(), address(routerA));
        assertEq(vm.load(address(pinned), VENUE_ROUTER_LOCATION), bytes32(0), "kept as code");
        assertEq(_reached(pinned), bytes32("A"));
        assertEq(
            vm.load(address(movable), VENUE_ROUTER_LOCATION),
            bytes32(uint256(uint160(address(routerA)))),
            "while a movable Pot keeps it in storage, as every Pot did"
        );
    }

    /// @notice Repeated deployment qualifies the current profile, never silently re-labels an old
    ///         fixed Router. Existing Shared and fixed Private Pots remain unchanged.
    function test_aNewFixedRouterProfileDoesNotRelabelOccupiedPots() public {
        kitchen.setRouter(address(routerB));
        vm.expectRevert(Kitchen.OccupiedPotMismatch.selector);
        kitchen.deploySharedPot(SALT);
        assertEq(shared.router(), address(routerA));
        vm.expectRevert(Kitchen.OccupiedPotMismatch.selector);
        kitchen.deployPot(potOwner, SALT, true);
        assertEq(pinned.router(), address(routerA));
    }

    // =========================================================================
    //  Who cooks
    // =========================================================================

    /// @notice Anyone cooks a Shared Pot.
    function test_anyoneCooksASharedPot() public {
        address[4] memory callers = [stranger, potOwner, address(this), address(routerA)];
        for (uint256 i; i < callers.length; ++i) {
            (bool ok, bytes memory ret) = _cook(shared, callers[i], engine, _returns(42 + i));
            assertTrue(ok, "anyone cooks");
            assertEq(abi.decode(ret, (uint256)), 42 + i);
        }
    }

    /// @notice No owner does not mean no fee: a Shared Pot charges the Kitchen's, as every Pot does.
    function test_aSharedPotChargesTheFee() public {
        kitchen.setExecutionFee(1 gwei);
        vm.deal(stranger, 1 ether);
        bytes memory program = _returns(1);

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Pot.FeeNotPaid.selector, 1 gwei, 1 gwei - 1));
        shared.cook{ value: 1 gwei - 1 }(engine, program);

        uint256 before = address(kitchen).balance;
        vm.prank(stranger);
        (bool ok,) = address(shared).call{ value: 1 gwei }(abi.encodeCall(Pot.cook, (engine, program)));
        assertTrue(ok, "paid, it cooks");
        assertEq(address(kitchen).balance - before, 1 gwei, "and the Kitchen has the fee");
    }

    /// @notice Fixing the Router does not open the door: a Pinned Pot still runs only its owner's
    ///         programs.
    function test_aPinnedPotRunsOnlyItsOwner() public {
        bytes memory program = _returns(1);
        vm.prank(stranger);
        vm.expectRevert(Pot.NotOwner.selector);
        pinned.cook(engine, program);
        (bool ok,) = _cook(pinned, potOwner, engine, program);
        assertTrue(ok);
    }

    // =========================================================================
    //  Nothing moves a fixed Router
    // =========================================================================

    /// @notice `upgradeRouter`, in both forms, is refused on a fixed Pot whoever calls it: a
    ///         stranger, the owner, the Kitchen and its owner, the Router itself. The legacy setter
    ///         is refused for everyone on every Pot.
    function test_upgradeRouterIsRefusedOnAFixedPot() public {
        kitchen.setRouter(address(routerB));
        Pot[2] memory pots = [shared, pinned];
        address[5] memory callers = [stranger, potOwner, address(this), address(kitchen), address(routerA)];
        for (uint256 p; p < pots.length; ++p) {
            for (uint256 i; i < callers.length; ++i) {
                vm.prank(callers[i]);
                vm.expectRevert(Pot.RouterFixed.selector);
                pots[p].upgradeRouter();
                vm.prank(callers[i]);
                vm.expectRevert(Pot.RouterUpgradeOnly.selector);
                pots[p].setRouter(address(routerB));
            }
            assertEq(pots[p].router(), address(routerA), "nothing moved");
            assertEq(pots[p].router(), address(routerA));
        }
    }

    /// @notice Nor can the Pot itself, which is how a cooked program would ask. On a Shared Pot anyone
    ///         can make it ask, and with an engine of their own choosing.
    function test_thePotItselfIsRefusedOnAFixedPot() public {
        kitchen.setRouter(address(routerB));
        address upgrading = address(new UpgradingEngine());
        (bool ok, bytes memory ret) = _cook(shared, stranger, upgrading, hex"00");
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Pot.RouterFixed.selector));
        (ok, ret) = _cook(pinned, potOwner, upgrading, hex"00");
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(Pot.RouterFixed.selector));
        assertEq(shared.router(), address(routerA));
        assertEq(pinned.router(), address(routerA));
    }

    /// @notice A fixed Pot's Router is code: storage under the venue namespace does not move it.
    ///         On a dynamic Pot a cook must end on its starting venue or the Kitchen's.
    function test_storageNeverMovesAFixedRouter() public {
        bytes memory program = Program.build(
            Program.sstore(VENUE_ROUTER_LOCATION, uint160(address(routerB))), Program.sload(VENUE_ROUTER_LOCATION)
        );
        Pot[2] memory pots = [shared, pinned];
        for (uint256 p; p < pots.length; ++p) {
            (bool ok,) = _cook(pots[p], _cooker(pots[p]), engine, program);
            assertTrue(ok, "cook");
            assertEq(
                vm.load(address(pots[p]), VENUE_ROUTER_LOCATION),
                bytes32(uint256(uint160(address(routerB)))),
                "premise: the write landed"
            );
            assertEq(pots[p].router(), address(routerA), "the Router did not move");
            assertEq(_reached(pots[p]), bytes32("A"), "nor did the fallback");
        }

        (bool moved, bytes memory reason) = _cook(movable, potOwner, engine, program);
        assertFalse(moved, "the contrast: a dynamic Pot refuses a venue the Kitchen has not approved");
        assertEq(reason, abi.encodeWithSelector(Pot.UnapprovedRouter.selector, address(routerB)));
        kitchen.setRouter(address(routerB));
        (moved,) = _cook(movable, potOwner, engine, program);
        assertTrue(moved);
        assertEq(_reached(movable), bytes32("B"), "and takes the one it has");
    }

    /// @notice Whatever slot anyone writes, with any code they name as the engine, a Shared Pot's
    ///         fallback runs the Router it was minted with.
    function testFuzz_noStorageWriteMovesASharedPotsRouter(
        bytes32 slot,
        bytes32 value
    ) public {
        address storing = address(new StoringEngine());
        bytes32[2] memory slots = [slot, VENUE_ROUTER_LOCATION];
        for (uint256 i; i < slots.length; ++i) {
            (bool ok,) = _cook(shared, stranger, storing, abi.encode(slots[i], value));
            assertTrue(ok, "a stranger's engine runs as the Pot");
            assertEq(vm.load(address(shared), slots[i]), value, "premise: the write landed");
            assertEq(shared.router(), address(routerA));
            assertEq(_reached(shared), bytes32("A"));
        }
    }

    // =========================================================================
    //  No Kitchen power over a deployed Pot
    // =========================================================================

    /// @notice The Kitchen's `setRouter` reaches Pots minted after it, of every kind, and no Pot
    ///         already deployed.
    function test_theKitchensSetRouterMovesNoDeployedPot() public {
        kitchen.setRouter(address(routerB));
        Pot[3] memory pots = [shared, pinned, movable];
        for (uint256 p; p < pots.length; ++p) {
            assertEq(pots[p].router(), address(routerA));
            assertEq(_reached(pots[p]), bytes32("A"));
        }
        bytes32 next = bytes32(uint256(8));
        assertEq(Pot(payable(kitchen.deploySharedPot(next))).router(), address(routerB));
        assertEq(Pot(payable(kitchen.deployPot(potOwner, next, true))).router(), address(routerB));
        assertEq(Pot(payable(kitchen.deployPot(potOwner, next))).router(), address(routerB));
    }

    /// @notice Nor does an upgrade, whatever the implementation answers: a Pot reads nothing about its
    ///         Router from its Kitchen once it is constructed. The fee is the one thing it reads.
    function test_aKitchenUpgradeMovesNoDeployedPot() public {
        kitchen.upgradeToAndCall(address(new HostileKitchen(address(routerB))), "");
        assertEq(IKitchenDeployer(address(kitchen)).router(), address(routerB), "premise: the Kitchen says B");

        Pot[3] memory pots = [shared, pinned, movable];
        for (uint256 p; p < pots.length; ++p) {
            assertEq(pots[p].router(), address(routerA));
            assertEq(_reached(pots[p]), bytes32("A"));
        }
        (bool ok,) = _cook(shared, stranger, engine, _returns(1));
        assertTrue(ok, "and a Shared Pot still cooks");
    }

    /// @notice The rule a Kitchen cannot break: a Pot with no owner has a fixed Router. The check is in
    ///         the Pot's own constructor, so it holds for any implementation behind the Kitchen
    ///         proxy.
    function test_aPotRefusesNoOwnerWithARouterInStorage() public {
        AnyPotDeployer deployer = new AnyPotDeployer(address(routerA));
        vm.expectRevert(bytes("fixture Pot creation failed"));
        deployer.deploy(address(0), SALT, false);

        assertEq(deployer.deploy(address(0), SALT, true).router(), address(routerA));
        assertEq(deployer.deploy(potOwner, SALT, true).router(), address(routerA));
        assertEq(deployer.deploy(potOwner, bytes32(uint256(1)), false).router(), address(routerA));
    }

    // =========================================================================
    //  Addresses
    // =========================================================================

    /// @notice Each kind has a separate CREATE3 salt; Pot code and Router are not address inputs.
    function testFuzz_eachKindHasItsOwnAddress(
        address owner,
        bytes32 salt
    ) public {
        vm.assume(owner != address(0));
        // These mints use the new Router; setUp already occupied SALT under the old one.
        vm.assume(salt != SALT);
        address sharedAt = _create3(keccak256(abi.encode(address(0), salt, true)));
        address pinnedAt = _create3(keccak256(abi.encode(owner, salt, true)));
        address movableAt = _create3(keccak256(abi.encode(owner, salt)));
        assertEq(kitchen.predictSharedPot(salt), sharedAt);
        assertEq(kitchen.predictPot(owner, salt, true), pinnedAt);
        assertEq(kitchen.predictPot(owner, salt, false), movableAt);
        assertEq(kitchen.predictPot(owner, salt), movableAt);
        assertTrue(sharedAt != pinnedAt && pinnedAt != movableAt && sharedAt != movableAt);

        // The Router reaches no prediction.
        kitchen.setRouter(address(routerB));
        assertEq(kitchen.predictSharedPot(salt), sharedAt);
        assertEq(kitchen.predictPot(owner, salt, true), pinnedAt);
        assertEq(kitchen.predictPot(owner, salt), movableAt);

        assertEq(kitchen.deploySharedPot(salt), sharedAt);
        assertEq(kitchen.deployPot(owner, salt, true), pinnedAt);
        assertEq(kitchen.deployPot(owner, salt), movableAt);
        assertEq(Pot(payable(sharedAt)).gateSalt(), keccak256(abi.encode(address(0), salt, true)));
        assertEq(Pot(payable(pinnedAt)).gateSalt(), keccak256(abi.encode(owner, salt, true)));
        assertEq(Pot(payable(movableAt)).gateSalt(), keccak256(abi.encode(owner, salt)));
    }

    /// @notice Minting one kind never occupies another's address, in either order: each mint lands at
    ///         its own prediction and leaves the others empty.
    function testFuzz_mintingOneKindLeavesTheOthersFree(
        bytes32 salt,
        uint8 order
    ) public {
        vm.assume(salt != SALT);
        address[3] memory at = [
            kitchen.predictSharedPot(salt), kitchen.predictPot(potOwner, salt, true), kitchen.predictPot(potOwner, salt)
        ];
        for (uint256 i; i < 3; ++i) {
            uint256 kind = (uint256(order) + i) % 3;
            address minted = kind == 0 ? kitchen.deploySharedPot(salt) : kitchen.deployPot(potOwner, salt, kind == 1);
            assertEq(minted, at[kind], "lands at its own prediction");
            for (uint256 k = i + 1; k < 3; ++k) {
                assertEq(at[(uint256(order) + k) % 3].code.length, 0, "and leaves the others free");
            }
        }
    }

    /// @notice There is no Pot with no owner whose Router is movable: `deployPot` refuses the zero owner
    ///         with or without the flag, so the address that kind would have stays empty. A Shared Pot
    ///         is `deploySharedPot`'s alone.
    function test_theZeroOwnerIsSharedOnly() public {
        vm.expectRevert(Kitchen.ZeroOwner.selector);
        kitchen.deployPot(address(0), SALT);
        vm.expectRevert(Kitchen.ZeroOwner.selector);
        kitchen.deployPot(address(0), SALT, true);
        vm.expectRevert(Kitchen.ZeroOwner.selector);
        kitchen.deployPot(address(0), SALT, false);
        assertEq(_create3(keccak256(abi.encode(address(0), SALT))).code.length, 0);
    }

    // =========================================================================
    //  Every kind
    // =========================================================================

    /// @notice Every kind cooks and runs the read-only path, and each one's `gateSalt` derives it.
    function test_theGateAcceptsEveryKind() public {
        Pot[3] memory pots = [shared, pinned, movable];
        bytes memory evalProgram = Program.build(Program.eval(_returns(42)));
        bytes memory seven = _returns(7);
        for (uint256 p; p < pots.length; ++p) {
            address from = _cooker(pots[p]);
            assertEq(_create3(pots[p].gateSalt()), address(pots[p]), "gateSalt derives the Pot");
            (bool ok, bytes memory ret) = _cook(pots[p], from, engine, seven);
            assertTrue(ok, "the Pot cooks");
            assertEq(abi.decode(ret, (uint256)), 7);
            (ok, ret) = _cook(pots[p], from, engine, evalProgram);
            assertTrue(ok, "EVAL runs on it too");
            assertEq(abi.decode(ret, (uint256)), 42);
        }
    }

    /// @notice A Pot of one kind cannot borrow another's identity: a Pot's address derives from its
    ///         own `gateSalt`, which the fixed flag is part of. A Pot that answered a movable Pot's
    ///         salt while fixed — the only lie available — would derive the movable Pot's address,
    ///         not its own.
    function test_gateSaltCommitsToTheFixedFlag() public view {
        assertTrue(pinned.gateSalt() != movable.gateSalt(), "same owner and salt, different kinds");
        assertTrue(_create3(movable.gateSalt()) != address(pinned));
    }

    // =========================================================================
    //  Swaps, end to end
    // =========================================================================

    /// @notice A stranger's program on a Shared Pot swaps through the Pot's fixed Router: the
    ///         `swapV3` self-call and the pool's `uniswapV3SwapCallback` both land in the fallback.
    ///         The program first writes the Router slot to a Router that refuses everything, and the
    ///         swap still runs on the fixed one.
    function test_aSharedPotSwapsThroughItsFixedRouter() public {
        (Pot pot, address swapEngine, MockV3Pool pool, address tokenIn, address tokenOut) = _swapStack(true);
        address unreachable = address(new MockRefusingRouter());
        uint256 amountIn = 1e18;
        ERC20Mock(tokenIn).mint(address(pot), amountIn);

        bytes memory swap = abi.encodeCall(IRouter.swapV3, (address(pool), tokenIn, true, amountIn, 0, address(pot)));
        bytes memory program = Program.build(
            Program.sstore(VENUE_ROUTER_LOCATION, uint160(unreachable)), Program.call(address(pot), swap)
        );
        (bool ok, bytes memory ret) = _cook(pot, stranger, swapEngine, program);
        assertTrue(ok, "the stranger's swap ran");
        (uint256 used, uint256 out) = abi.decode(ret, (uint256, uint256));
        assertEq(used, amountIn);
        assertEq(out, amountIn * 3000);
        assertEq(IERC20(tokenIn).balanceOf(address(pot)), 0, "the callback paid the pool");
        assertEq(IERC20(tokenOut).balanceOf(address(pot)), amountIn * 3000, "the Pot received the output");
        assertEq(IERC20(tokenIn).balanceOf(address(pool)), 1_000_000e18 + amountIn);
    }

    /// @notice The same swap on a Pinned Pot, by its owner.
    function test_aPinnedPotSwapsThroughItsFixedRouter() public {
        (Pot pot, address swapEngine, MockV3Pool pool, address tokenIn, address tokenOut) = _swapStack(false);
        uint256 amountIn = 2e18;
        ERC20Mock(tokenIn).mint(address(pot), amountIn);

        bytes memory swap = abi.encodeCall(IRouter.swapV3, (address(pool), tokenIn, true, amountIn, 0, address(pot)));
        (bool ok,) = _cook(pot, potOwner, swapEngine, Program.build(Program.call(address(pot), swap)));
        assertTrue(ok);
        assertEq(IERC20(tokenOut).balanceOf(address(pot)), amountIn * 3000);
    }

    // =========================================================================
    //  The documented edge: a Shared Pot's transient storage
    // =========================================================================

    /// @notice A Shared Pot's transient storage is anyone's within a transaction, as its storage is
    ///         across them. A cook earlier in the transaction can leave the Router's callback context
    ///         naming a contract of its choosing, and when a later cook's program calls that
    ///         contract while it holds funds, the contract is paid as a pool would be. Pinned as the
    ///         edge the Pot documents rather than a property it promises: a program on a Shared Pot
    ///         must not hand control to a contract it does not trust while it holds funds. Without
    ///         the earlier cook, the same call is refused.
    function test_anEarlierCookCanArmTheRouterAgainstALaterOne() public {
        Kitchen own = KitchenFixture.deploy(address(new Router()));
        Pot pot = Pot(payable(own.deploySharedPot(SALT)));
        ERC20Mock token = new ERC20Mock();
        CallbackThief thief = new CallbackThief(token);
        TwoCooks batch = new TwoCooks();
        address arming = address(new ArmingEngine());
        uint256 amount = 1e18;
        token.mint(address(batch), 2 * amount);
        bytes memory victim = Program.build(Program.call(address(thief), abi.encodeCall(CallbackThief.ping, ())));

        batch.run(pot, address(0), "", token, amount, engine, victim);
        assertEq(token.balanceOf(address(thief)), 0, "unarmed, the Router refuses the contract");
        assertEq(token.balanceOf(address(pot)), amount);

        batch.run(pot, arming, abi.encode(address(thief), address(token), 2 * amount), token, amount, engine, victim);
        assertEq(token.balanceOf(address(thief)), 2 * amount, "armed, it is paid what the Pot holds");
        assertEq(token.balanceOf(address(pot)), 0);
    }

    // =========================================================================
    //  Helpers
    // =========================================================================

    /// @dev A real Router, a funded V3 pool, and a fixed Pot (Shared, or Pinned for `potOwner`) on a
    ///      Kitchen of their own with an engine built for it.
    function _swapStack(
        bool isShared
    ) private returns (Pot pot, address swapEngine, MockV3Pool pool, address tokenIn, address tokenOut) {
        ERC20Mock a = new ERC20Mock();
        ERC20Mock b = new ERC20Mock();
        (tokenIn, tokenOut) = address(a) < address(b) ? (address(a), address(b)) : (address(b), address(a));
        pool = new MockV3Pool(tokenIn, tokenOut, 500, 3000e18);
        ERC20Mock(tokenIn).mint(address(pool), 1_000_000e18);
        ERC20Mock(tokenOut).mint(address(pool), 1_000_000e18);

        Kitchen own = KitchenFixture.deploy(address(new Router()));
        swapEngine = engine;
        pot = Pot(payable(isShared ? own.deploySharedPot(SALT) : own.deployPot(potOwner, SALT, true)));
    }

    /// @dev Who cooks `pot` in these tests: a stranger for the Shared Pot, its owner otherwise.
    function _cooker(
        Pot pot
    ) private view returns (address) {
        return address(pot) == address(shared) ? stranger : potOwner;
    }

    function _cook(
        Pot pot,
        address from,
        address withEngine,
        bytes memory program
    ) private returns (bool ok, bytes memory ret) {
        vm.prank(from);
        (ok, ret) = address(pot).call(abi.encodeCall(Pot.cook, (withEngine, program)));
    }

    /// @dev A program that returns `value`.
    function _returns(
        uint256 value
    ) private pure returns (bytes memory) {
        return Program.build(Program.word(value));
    }

    /// @dev Which marker the Pot's fallback answers with.
    function _reached(
        Pot target
    ) private returns (bytes32 marker) {
        (bool ok, bytes memory ret) = address(target).call(abi.encodeWithSelector(bytes4(0x12345678)));
        assertTrue(ok, "fallback call");
        marker = abi.decode(ret, (bytes32));
    }

    function _create3(
        bytes32 deploymentSalt
    ) private view returns (address) {
        address helper = Create2.computeAddress(
            deploymentSalt, 0x21c35dbe1b344a2488cf3321d6ce542f8e9f305544ff09e4993a62319a497c1f, address(kitchen)
        );
        return address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", helper, hex"01")))));
    }
}
