// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Kitchen } from "../../src/Kitchen.sol";
import { Pot } from "../../src/Pot.sol";
import { KitchenFixture } from "../helpers/KitchenFixture.sol";
import { Program, StubEngine } from "../helpers/StubEngine.sol";
import { Test } from "forge-std/Test.sol";

/// @dev Keeps deployment and cooking in one transaction, including under forge --isolate.
contract PotLifecycle {
    function deployAndCook(
        Kitchen kitchen,
        uint256 kind,
        bytes32 salt,
        address engine,
        bytes memory program
    ) external returns (address pot) {
        pot = kind == 2 ? kitchen.deploySharedPot(salt) : kitchen.deployPot(address(this), salt, kind == 1);
        cook(pot, engine, program);
    }

    function cook(
        address pot,
        address engine,
        bytes memory program
    ) public {
        (bool ok, bytes memory reason) = pot.call(abi.encodeCall(Pot.cook, (engine, program)));
        if (!ok) {
            assembly {
                revert(add(reason, 32), mload(reason))
            }
        }
    }
}

contract KitchenCreate3Test is Test {
    bytes32 private constant POT_PROXY_HASH = 0x21c35dbe1b344a2488cf3321d6ce542f8e9f305544ff09e4993a62319a497c1f;

    struct Reference {
        uint256 length;
        uint256 start;
    }

    function test_factoryUsesKitchenScopedCreate3ForEveryPotKind() public {
        address router = makeAddr("router");
        vm.etch(router, KitchenFixture.DECLINING_ROUTER);
        Kitchen kitchen = KitchenFixture.deploy(router);
        address owner = makeAddr("owner");
        bytes32 salt = keccak256("create3");
        for (uint256 kind; kind < 3; ++kind) {
            address expectedOwner = kind == 2 ? address(0) : owner;
            bool fixedRouter = kind != 0;
            bytes32 deploymentSalt = fixedRouter
                ? keccak256(abi.encode(expectedOwner, salt, true))
                : keccak256(abi.encode(expectedOwner, salt));
            address potProxy = address(
                uint160(uint256(keccak256(abi.encodePacked(hex"ff", address(kitchen), deploymentSalt, POT_PROXY_HASH))))
            );
            address expected = address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", potProxy, hex"01")))));
            address predicted =
                kind == 2 ? kitchen.predictSharedPot(salt) : kitchen.predictPot(owner, salt, fixedRouter);
            assertEq(predicted, expected, "prediction must use the fixed CREATE3 proxy");
            address deployed = kind == 2 ? kitchen.deploySharedPot(salt) : kitchen.deployPot(owner, salt, fixedRouter);
            assertEq(deployed, expected);
            assertEq(potProxy.code, hex"363d3d37363d34f0");
            Pot pot = Pot(payable(deployed));
            assertEq(pot.owner(), expectedOwner);
            assertEq(pot.kitchen(), address(kitchen), "the proxy must not become the Kitchen");
            assertEq(pot.userSalt(), salt);
            assertEq(pot.gateSalt(), deploymentSalt);
            assertEq(pot.router(), router);
            assertEq(
                pot.dispatcher(), kind == 0 ? kitchen.dispatcher() : address(0), "a dynamic Pot runs the Dispatcher"
            );
            assertEq(kind == 2 ? kitchen.deploySharedPot(salt) : kitchen.deployPot(owner, salt, fixedRouter), deployed);
        }
    }

    function test_factoryRefusesAnOccupiedAddressWithForeignCode() public {
        address router = makeAddr("router");
        vm.etch(router, KitchenFixture.DECLINING_ROUTER);
        Kitchen kitchen = KitchenFixture.deploy(router);
        address owner = makeAddr("owner");
        address occupied = kitchen.predictPot(owner, bytes32(0));
        vm.etch(occupied, hex"00");
        vm.expectRevert(Kitchen.OccupiedPotMismatch.selector);
        kitchen.deployPot(owner, bytes32(0));
    }

    function test_constructorRefusesUnrelatedDeployer() public {
        address router = makeAddr("router");
        vm.etch(router, KitchenFixture.DECLINING_ROUTER);
        Kitchen kitchen = KitchenFixture.deploy(router);
        vm.expectRevert(Pot.WrongDeployer.selector);
        new Pot(address(kitchen), makeAddr("owner"), bytes32(0), false, router, router);
    }

    /// @dev The ownerless non-fixed check runs before the proxy authentication, so a direct
    ///      construction reaches it. A Pot made through the proxy cannot show this reason: the proxy
    ///      swallows the child's revert data.
    function test_constructorRefusesOwnerlessPotWithAMutableRouter() public {
        address router = makeAddr("router");
        vm.etch(router, KitchenFixture.DECLINING_ROUTER);
        Kitchen kitchen = KitchenFixture.deploy(router);
        vm.expectRevert(Pot.SharedRouterNotFixed.selector);
        new Pot(address(kitchen), address(0), bytes32(0), false, router, router);
    }

    function test_constructorRefusesLaterChildrenOfTheCanonicalPotProxy() public {
        address router = makeAddr("router");
        vm.etch(router, KitchenFixture.DECLINING_ROUTER);
        Kitchen kitchen = KitchenFixture.deploy(router);
        address owner = makeAddr("owner");
        bytes32 salt = keccak256("later child");
        for (uint256 kind; kind < 3; ++kind) {
            address expectedOwner = kind == 2 ? address(0) : owner;
            bool fixedRouter = kind != 0;
            bytes32 deploymentSalt = fixedRouter
                ? keccak256(abi.encode(expectedOwner, salt, true))
                : keccak256(abi.encode(expectedOwner, salt));
            address potProxy = address(
                uint160(uint256(keccak256(abi.encodePacked(hex"ff", address(kitchen), deploymentSalt, POT_PROXY_HASH))))
            );
            address canonical = kind == 2 ? kitchen.deploySharedPot(salt) : kitchen.deployPot(owner, salt, fixedRouter);
            address later = address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", potProxy, hex"02")))));
            assertEq(vm.getNonce(potProxy), 2);
            (bool ok,) = potProxy.call(
                abi.encodePacked(
                    type(Pot).creationCode, abi.encode(address(kitchen), expectedOwner, salt, fixedRouter, router)
                )
            );
            assertTrue(ok, "the proxy does not bubble failed CREATE");
            assertEq(vm.getNonce(potProxy), 3, "the second CREATE was attempted");
            assertEq(later.code.length, 0, "only the nonce-one child may construct a Pot");
            assertEq(Pot(payable(canonical)).owner(), expectedOwner);
        }
    }

    /// @dev Unused metadata can leave execution intact without matching the Kitchen's Pot profile.
    function test_anUnusedMetadataByteChangeLeavesPotExecutionIntact() public {
        address router = makeAddr("router");
        vm.etch(router, KitchenFixture.DECLINING_ROUTER);
        Kitchen kitchen = KitchenFixture.deploy(router);
        address engine = address(new StubEngine());
        address pot = kitchen.deployPot(address(this), bytes32(0), true);
        (bool accepted,) = pot.call(abi.encodeCall(Pot.cook, (engine, Program.none())));
        assertTrue(accepted, "the genuine Pot cooks");

        bytes memory changed = pot.code;
        uint256 metadataLength =
            uint256(uint8(changed[changed.length - 2])) * 256 + uint256(uint8(changed[changed.length - 1]));
        assertGt(metadataLength, 0, "the runtime has a metadata trailer");
        assertLt(metadataLength + 2, changed.length);
        changed[changed.length - 3] = bytes1(uint8(changed[changed.length - 3]) ^ 1);
        vm.etch(pot, changed);

        address returningEngine = makeAddr("returningEngine");
        vm.etch(returningEngine, hex"602a5f5260205ff3");
        bytes memory result;
        (accepted, result) = pot.call(abi.encodeCall(Pot.cook, (returningEngine, hex"00")));
        assertTrue(accepted, "the unused-byte change leaves cook executable");
        assertEq(abi.decode(result, (uint256)), 42);
        vm.expectRevert(Kitchen.OccupiedPotMismatch.selector);
        kitchen.deployPot(address(this), bytes32(0), true);
    }

    function test_fixedRouterOccupantIsNotReturnedAsCurrentProfileAfterRouterChange() public {
        address router = makeAddr("router");
        address nextRouter = makeAddr("nextRouter");
        vm.etch(router, KitchenFixture.DECLINING_ROUTER);
        vm.etch(nextRouter, KitchenFixture.DECLINING_ROUTER);
        Kitchen kitchen = KitchenFixture.deploy(router);
        address owner = makeAddr("owner");
        address existing = kitchen.deployPot(owner, bytes32(0), true);
        kitchen.setRouter(nextRouter);
        assertEq(kitchen.predictPot(owner, bytes32(0), true), existing, "prediction never selects code");
        vm.expectRevert(Kitchen.OccupiedPotMismatch.selector);
        kitchen.deployPot(owner, bytes32(0), true);
        assertEq(Pot(payable(existing)).router(), router, "existing fixed Pot retains its Router");
        assertEq(Pot(payable(kitchen.deployPot(owner, bytes32(uint256(1)), true))).router(), nextRouter);
    }

    /// @dev The factory compares an occupant with the Pot it would have built, immutables included,
    ///      so one changed copy of any of them is another contract.
    function test_factoryRefusesAnOccupantWithAnyChangedImmutableCopy() public {
        address router = makeAddr("router");
        vm.etch(router, KitchenFixture.DECLINING_ROUTER);
        Kitchen kitchen = KitchenFixture.deploy(router);
        address owner = makeAddr("owner");
        address pot = kitchen.deployPot(owner, bytes32(0), true);
        assertEq(kitchen.deployPot(owner, bytes32(0), true), pot, "genuine occupied Pot qualifies");
        bytes memory original = pot.code;
        string memory descriptor = vm.readFile("release-artifacts/pot-profile.json");
        string[7] memory names =
            ["owner", "userSalt", "gateSalt", "kitchen", "fixedRouter", "domainSeparator", "domainChainId"];
        for (uint256 field; field < names.length; ++field) {
            Reference[] memory positions = abi.decode(
                vm.parseJson(descriptor, string.concat(".immutableReferences.", names[field])), (Reference[])
            );
            assertGt(positions.length, 0, names[field]);
            for (uint256 index; index < positions.length; ++index) {
                bytes memory singleCopyChanged = bytes.concat(original);
                singleCopyChanged[positions[index].start + positions[index].length - 1] ^= bytes1(uint8(1));
                vm.etch(pot, singleCopyChanged);
                vm.expectRevert(Kitchen.OccupiedPotMismatch.selector);
                kitchen.deployPot(owner, bytes32(0), true);
            }
        }
    }
}

/// @dev The Dispatcher binding of a dynamic Private Pot, checked like any other immutable.
contract KitchenCreate3DispatcherTest is Test {
    struct Reference {
        uint256 length;
        uint256 start;
    }

    /// @notice A dynamic occupant whose `dispatcher` immutable differs is another contract: one
    ///         changed copy fails the copies-agree check, and every copy changed alike fails the
    ///         comparison with this implementation's Dispatcher.
    function test_factoryRefusesADynamicOccupantWithAnotherDispatcher() public {
        address router = makeAddr("router");
        vm.etch(router, KitchenFixture.DECLINING_ROUTER);
        Kitchen kitchen = KitchenFixture.deploy(router);
        address owner = makeAddr("owner");
        address pot = kitchen.deployPot(owner, bytes32(0), false);
        assertEq(kitchen.deployPot(owner, bytes32(0), false), pot, "genuine occupied Pot qualifies");
        bytes memory original = pot.code;
        Reference[] memory positions = abi.decode(
            vm.parseJson(vm.readFile("release-artifacts/pot-profile.json"), ".immutableReferences.dispatcher"),
            (Reference[])
        );
        assertGt(positions.length, 1, "premise: the Dispatcher is held in more than one copy");

        bytes memory everyCopyChanged = bytes.concat(original);
        for (uint256 index; index < positions.length; ++index) {
            uint256 last = positions[index].start + positions[index].length - 1;
            bytes memory singleCopyChanged = bytes.concat(original);
            singleCopyChanged[last] ^= bytes1(uint8(1));
            everyCopyChanged[last] ^= bytes1(uint8(1));
            vm.etch(pot, singleCopyChanged);
            vm.expectRevert(Kitchen.OccupiedPotMismatch.selector);
            kitchen.deployPot(owner, bytes32(0), false);
        }

        vm.etch(pot, everyCopyChanged);
        vm.expectRevert(Kitchen.OccupiedPotMismatch.selector);
        kitchen.deployPot(owner, bytes32(0), false);
    }
}

/// @dev setUp commits before each test: real SELFDESTRUCT deletion, not an etched approximation.
contract KitchenCreate3LifecycleTest is Test {
    bytes32 private constant POT_PROXY_HASH = 0x21c35dbe1b344a2488cf3321d6ce542f8e9f305544ff09e4993a62319a497c1f;
    bytes32 private constant DEAD_SALT = keccak256("destroyed at creation");
    bytes32 private constant DELEGATE_SALT = keccak256("destroyed through an engine");
    bytes32 private constant LIVE_SALT = keccak256("survives creation");
    Kitchen private kitchen;
    PotLifecycle private lifecycle;
    address private destroyer;
    address private engine;
    address[3] private destroyed;
    address[3] private delegateDestroyed;
    address[3] private live;

    function setUp() public {
        address router = makeAddr("router");
        vm.etch(router, KitchenFixture.DECLINING_ROUTER);
        kitchen = KitchenFixture.deploy(router);
        lifecycle = new PotLifecycle();
        destroyer = makeAddr("destroyer");
        vm.etch(destroyer, hex"61deadff");
        engine = address(new StubEngine());
        for (uint256 kind; kind < 3; ++kind) {
            destroyed[kind] = lifecycle.deployAndCook(kitchen, kind, DEAD_SALT, destroyer, hex"00");
            delegateDestroyed[kind] = lifecycle.deployAndCook(
                kitchen, kind, DELEGATE_SALT, engine, Program.build(Program.delegatecall(destroyer, ""))
            );
            live[kind] = kind == 2
                ? kitchen.deploySharedPot(LIVE_SALT)
                : kitchen.deployPot(address(lifecycle), LIVE_SALT, kind == 1);
        }
    }

    function test_destroyedNonceOneTargetsFailClosedForEveryPotKind() public {
        for (uint256 kind; kind < 3; ++kind) {
            _assertExhausted(kind, DEAD_SALT, destroyed[kind]);
            _assertExhausted(kind, DELEGATE_SALT, delegateDestroyed[kind]);
            assertGt(
                lifecycle.deployAndCook(kitchen, kind, keccak256("fresh identity"), engine, Program.none()).code.length,
                0
            );
        }
    }

    function _assertExhausted(
        uint256 kind,
        bytes32 salt,
        address pot
    ) private {
        assertEq(pot.code.length, 0, "creation-transaction SELFDESTRUCT deletes the Pot");
        address owner = kind == 2 ? address(0) : address(lifecycle);
        bytes32 deploymentSalt =
            kind == 0 ? keccak256(abi.encode(owner, salt)) : keccak256(abi.encode(owner, salt, true));
        address potProxy = address(
            uint160(uint256(keccak256(abi.encodePacked(hex"ff", address(kitchen), deploymentSalt, POT_PROXY_HASH))))
        );
        assertEq(potProxy.code, hex"363d3d37363d34f0", "the proxy survives");
        assertEq(vm.getNonce(potProxy), 2, "nonce one has been consumed");
        assertEq(
            kind == 2 ? kitchen.predictSharedPot(salt) : kitchen.predictPot(owner, salt, kind == 1),
            pot,
            "prediction must not drift to a later proxy nonce"
        );
        vm.expectRevert(Kitchen.PotNamespaceExhausted.selector);
        if (kind == 2) {
            kitchen.deploySharedPot(salt);
        } else {
            kitchen.deployPot(owner, salt, kind == 1);
        }
    }

    function test_existingPotsSurviveLaterTransactionDestructionForEveryPotKind() public {
        for (uint256 kind; kind < 3; ++kind) {
            bytes32 originalHash = live[kind].codehash;
            assertGt(live[kind].code.length, 0);
            lifecycle.cook(live[kind], destroyer, hex"00");
            assertEq(live[kind].codehash, originalHash, "Cancun preserves Pots created in a prior transaction");
            assertEq(
                kind == 2
                    ? kitchen.deploySharedPot(LIVE_SALT)
                    : kitchen.deployPot(address(lifecycle), LIVE_SALT, kind == 1),
                live[kind],
                "an existing Pot remains idempotent"
            );
        }
    }

    function test_deployAndCookRemainAtomicForEveryPotKind() public {
        for (uint256 kind; kind < 3; ++kind) {
            address pot = lifecycle.deployAndCook(kitchen, kind, keccak256("atomic cook"), engine, Program.none());
            assertGt(pot.code.length, 0);
            assertEq(Pot(payable(pot)).kitchen(), address(kitchen));
        }
    }
}
