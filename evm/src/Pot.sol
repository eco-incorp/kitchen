// SPDX-License-Identifier: LicenseRef-Eco-Proprietary-1.1
// Copyright (c) 2025-2026 Eco, Inc. Licensed under the Eco, Inc. Proprietary License 1.1; see LICENSE.md.
pragma solidity ^0.8.19;

import { IKitchenDeployer } from "./interfaces/IKitchenDeployer.sol";

/// @title Pot
/// @notice Proxy that holds funds and executes sauce bytecode in its own context, while still
///         reaching the swap surface for pool interactions. A Private Pot runs its owner's programs
///         only; a Shared Pot, which has no owner, runs anyone's.
/// @dev A Pot is deployed deterministically by the {Kitchen}, one (or more, via salt) per owner.
///      Execution is split across TWO implementations:
///
///        - the engine — the standalone v12 Huff interpreter, named per {cook} call rather than
///          held. {cook} delegatecalls into it. The PRODUCTION engine is the GATED runtime, which
///          interprets only when `address(this)` is a canonical Pot — so the only way to reach it
///          is through {cook}, which is where the flat execution fee is charged. The engine's gate
///          authenticates this Pot's compiled runtime and immutable identity, then re-derives its
///          CREATE3 address. At the engine's own address it only relays EVAL back to {eval}.
///        - {router} — the Router this Pot swaps through. A fixed Private or Shared Pot's {fallback}
///          delegatecalls the Kitchen's Router of its mint directly. A dynamic Private Pot's
///          {fallback} delegatecalls the Kitchen's {Dispatcher}, fixed at mint ({dispatcher}), which
///          forwards to the Pot's venue Router ({router}):
///          the Kitchen's Router at mint, and afterwards the Kitchen's Router whenever the owner
///          calls {upgradeRouter}. No owner names a Router of their own.
///
///      ONE BYTECODE, TWO SETTINGS. Every Pot is this contract, and its immutables set what kind:
///
///        - {owner}: who may {cook}. Zero makes the Pot SHARED: anyone may cook it, and the Kitchen's
///          fee is charged all the same.
///        - `fixedRouter` or `dispatcher`, exactly one of them nonzero: where the {fallback} goes.
///          `fixedRouter` FIXES the Router: the fallback runs that address and nothing else, and
///          {upgradeRouter} refuses. `dispatcher` keeps the venue Router in storage, where it
///          stays, or moves only to the Kitchen's current Router.
///
///      A Shared Pot always has a fixed Router; the constructor refuses one that does not. On a
///      dynamic Private Pot the venue Router is storage, upgradable to the Kitchen's current Router,
///      and every cook, nested ones included, must end with the venue it started with or the
///      Kitchen's current Router ({_cook}). A Pot that runs anyone's programs keeps its Router in
///      code. A Private
///      Pot may fix its Router too ({Kitchen.deployPot} with `routerFixed`), for an owner who cooks
///      programs others wrote.
///
///      ANYTHING A SHARED POT HOLDS BETWEEN TRANSACTIONS IS ANYONE'S. Whoever cooks it next can move
///      it, and an allowance left behind can be spent by any contract a later program calls into. A
///      program cooked on a Shared Pot must leave nothing behind. Within one transaction the same
///      goes for its transient storage: a cook earlier in the transaction can leave any transient
///      slot set for a later one, the Router's callback context included, so a program holding
///      funds on a Shared Pot must not hand control to a contract it does not trust.
///
///      SIGNED COOKS. A Private Pot's owner may sign a cook off-chain, as EIP-712 typed data, and
///      anyone may submit it with {cookSigned}: a relayer paying the gas, a solver delivering funds
///      and running the owner's program in the same transaction, a keeper later on. The Pot runs it
///      exactly as it runs the owner's own {cook}, if and only if the owner signed that engine, that
///      program, that value, that fee ceiling, that nonce, that deadline and that submitter, for this
///      Pot on this chain. Each nonce runs once (an unordered bitmap, as Permit2's), and the owner
///      cancels outstanding ones with {invalidateNonces}. A Shared Pot takes none — it has no owner
///      to sign: see {cookSigned}.
///
///      EXPLICIT CONSTRUCTION IDENTITY. The Kitchen passes owner, salt, fixed flag, Router and its
///      Dispatcher to its CREATE3 proxy atomically. The constructor accepts only the proxy derived
///      under that Kitchen and identity, at its nonce-one child address. The proxy never forwards
///      runtime calls. Changing Pot code moves no prediction, but an occupied address cannot be
///      reused for another runtime.
///
///      Neither Router nor Dispatcher is an address input. Existing Pots keep their bindings: a
///      Kitchen Router change reaches future construction. A dynamic Private Pot adopts it only
///      through {upgradeRouter}, called by its owner or the Pot itself, or through a cook that ends
///      on it.
contract Pot {
    error NotOwner();
    error EmptyProgram();
    error EngineHasNoCode();
    error WrongDeployer();
    /// @notice The legacy `setRouter(address)` selector, which every Pot of this generation refuses.
    ///         {upgradeRouter} adopts the Kitchen's Router instead.
    error RouterUpgradeOnly();
    /// @notice A Router about to become a dynamic Private Pot's venue, at mint or at the end of a
    ///         cook, did not decline an unknown selector exactly, so its {Dispatcher} could not tell a
    ///         handler's selector from the Router's.
    error RouterMissingDecline();
    /// @notice Thrown at construction when a dynamic Pot is given a Dispatcher address with no code.
    error DispatcherHasNoCode();
    /// @notice The Kitchen had no Router when this Pot was being minted: a fresh proxy before its
    ///         first `setRouter`, or an upgrade that did not pass one.
    error RouterUnset();
    /// @notice {upgradeRouter} on a Pot whose Router is fixed, every Shared Pot included: nothing
    ///         moves it.
    error RouterFixed();
    /// @notice A cook on a dynamic Private Pot ended with neither the venue it started with nor the
    ///         Kitchen's current Router, as a clean address with code. `router` is the low 160 bits of
    ///         the venue word the cook ended with.
    error UnapprovedRouter(address router);
    /// @notice The Kitchen asked for a Pot with no owner and a Router in storage: a Shared Pot's
    ///         Router must be fixed. No Kitchen implementation can mint it.
    error SharedRouterNotFixed();
    /// @notice {cook} was sent less than the Kitchen's {IKitchenDeployer.executionFee}; or, for
    ///         {cookSigned}, the fee is above the smaller of the Pot's balance and the signed
    ///         `maxExecutionFee`, which is `provided`.
    error FeeNotPaid(uint256 required, uint256 provided);
    /// @notice The Kitchen refused the forwarded fee.
    error FeeTransferFailed();
    /// @notice {eval} was called by something other than the engine this Pot's in-flight {cook}
    ///         delegatecalls, or outside a cook.
    error NotInFlightEngine();
    /// @notice {cookSigned} after the `deadline` its owner signed.
    error Expired();
    /// @notice {cookSigned} from a caller other than the `submitter` its owner signed.
    error WrongSubmitter();
    /// @notice {cookSigned}'s signature is not the owner's over this cook, on this Pot and chain. A
    ///         `msg.value` other than the signed `value` lands here too: the Pot hashes what it was
    ///         sent.
    error BadSignature();
    /// @notice {cookSigned} with a nonce already used, or cancelled through {invalidateNonces}.
    error NonceUsed();

    /// @notice A signed cook ran: its owner's `nonce`, submitted by `submitter`. The owner learns from
    ///         it when, and by whom, each signature was used.
    event SignedCook(uint256 indexed nonce, address indexed submitter);
    /// @notice {invalidateNonces} set `mask` in the bitmap `word`.
    event NoncesInvalidated(uint256 indexed word, uint256 mask);

    /// @notice The Pot now swaps through `router`. Emitted at construction with the Router the Pot
    ///         starts on, by {upgradeRouter} when it moves a dynamic Pot's Router, and by a cook that
    ///         ends with the Router changed (see {_cook}). A fixed Pot emits it once, at construction.
    ///         The Kitchen emits the same event when ITS Router changes; the emitting address tells
    ///         the two apart. ADVISORY: events are a history, not the state, and may repeat or lag the
    ///         Router a Pot runs. Read {router} for that.
    event RouterSet(address indexed router);

    /// @notice The only external address allowed to {cook} or {upgradeRouter} (besides the Pot
    ///         itself, for the VM's self-calls), and the one whose signature a {cookSigned} carries;
    ///         or zero for a Shared Pot, which anyone may cook. Sourced from the Kitchen at
    ///         construction.
    address public immutable owner;
    /// @notice The caller-chosen user salt this Pot was deployed with. Part of {gateSalt}.
    bytes32 public immutable userSalt;
    /// @notice CREATE3 proxy salt: keccak256(abi.encode(owner, userSalt)) for dynamic Private Pots,
    ///         or keccak256(abi.encode(owner, userSalt, true)) for fixed Private and Shared Pots.
    /// @dev The gate validates this immutable against owner/userSalt/fixed Router after authenticating
    ///      the full runtime. This getter remains available for existing callers; it is not attestation.
    bytes32 public immutable gateSalt;
    /// @notice The {Kitchen} that deployed this Pot and receives the execution fee.
    address public immutable kitchen;
    /// @dev The Router, when it is fixed: the Kitchen's at mint, and the only one {fallback} runs.
    ///      Zero when it is not. Code, so nothing a program does to this account's storage reaches
    ///      it. Not public: {router} names it on a fixed Pot, and the fixed flag is in the address
    ///      ({gateSalt}).
    address private immutable fixedRouter;
    /// @dev The Kitchen's {Dispatcher} on a dynamic Private Pot, and the only code {fallback} runs
    ///      there; zero on a fixed one. Code, like `fixedRouter`: a program can move the venue the
    ///      Dispatcher forwards to, never the Dispatcher.
    address public immutable dispatcher;
    /// @dev Separate immutable domain and construction chain let the gate authenticate both without
    ///      changing signed-cook refusal on a fork whose chain ID differs.
    bytes32 private immutable domainSeparator;
    uint256 private immutable domainChainId;

    /// @dev Transient slot holding the engine of the in-flight {cook}. See {inFlightEngine}.
    bytes32 private constant ENGINE_SLOT = keccak256("V12Pot.engine");

    /// @dev `keccak256("Cook(address engine,bytes program,uint256 value,uint256 maxExecutionFee,uint256
    ///      nonce,uint256 deadline,address submitter)")`, written out because assembly reads it.
    bytes32 private constant COOK_TYPEHASH = 0xee063c16caa92a203b808bd65797df72ea8c821b890805ab457c5fdb28c7fc67;

    /// @notice ERC-7201 namespaced storage for the signed-cook nonces: bit `nonce & 255` of word
    ///         `nonce >> 8` is set once that nonce is used or cancelled. Nothing in the Pot clears one.
    /// @dev Its own namespace, not a field beside the venue Router, whose whole-word store would zero
    ///      a field packed beside it. {cookSigned} is refused on Pots whose programs are not
    ///      their owner's own.
    /// @custom:storage-location erc7201:sauce.storage.CookNonces
    struct CookNonces {
        mapping(uint256 word => uint256 bits) bitmap;
    }

    // keccak256(abi.encode(uint256(keccak256("sauce.storage.CookNonces")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant COOK_NONCES_LOCATION = 0x08184ababcb38dd115581f50f6ee2ae87aeba9473b07b25b94798bbfbf936b00;

    /// @notice ERC-7201 namespace `sauce.storage.VenueRouter`: a dynamic Private Pot's venue Router,
    ///         the one its {Dispatcher} forwards to. A whole word of its own; the Dispatcher declares
    ///         the same constant and is its only other reader and writer.
    /// @dev Written by the constructor and by {upgradeRouter}, and read by every Dispatcher call. On
    ///      a fixed Pot nothing writes it and nothing reads it. Not the slot of earlier Pots'
    ///      `sauce.storage.Pot` namespace, so a Pot of an earlier generation that names the Dispatcher
    ///      as its Router reads it as unset and fails closed, unless a program of its own has already
    ///      written that slot.
    ///
    ///      Namespaced, not slot 0, because this account's storage is shared. The engine's SSTORE
    ///      writes whatever key a cooked program supplies. On a dynamic Private Pot a cook must end
    ///      with the venue it started with or the Kitchen's current Router; otherwise it reverts
    ///      {UnapprovedRouter} (see {_cook}). On a fixed Pot — every Shared Pot — nothing reads the
    ///      slot. What the namespace buys is that a program deriving its
    ///      keys by hashing, as `docs/runtime/storage.md` requires, reaches it only through a keccak
    ///      preimage. CI keeps `forge inspect Pot storageLayout` empty, so the Pot declares nothing
    ///      at a sequential slot that a program's constant key could hit.
    // keccak256(abi.encode(uint256(keccak256("sauce.storage.VenueRouter")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 internal constant VENUE_ROUTER_LOCATION =
        0xc373053acda6881bd682c6da4aa683e9cf83dc1a32aaf03951cc35e29f5e0d00;

    /// @dev Kitchen passes construction identity explicitly through its fixed CREATE3 proxy.
    ///      Only that identity's proxy may construct this Pot, and only at its nonce-one address.
    ///      Router zero is unset; Shared Pots must fix a nonzero Router. Kitchen checks Router and
    ///      Dispatcher code before selecting them. A fixed Pot keeps the Router in code and ignores
    ///      `dispatcher_`; a dynamic Private Pot keeps `dispatcher_` in code and initializes its venue
    ///      slot with the Router, which must decline an unknown selector as the Dispatcher expects.
    constructor(
        address kitchen_,
        address owner_,
        bytes32 salt_,
        bool routerFixed,
        address startingRouter,
        address dispatcher_
    ) {
        if (startingRouter == address(0)) {
            revert RouterUnset();
        }
        if (owner_ == address(0) && !routerFixed) {
            revert SharedRouterNotFixed();
        }
        owner = owner_;
        userSalt = salt_;
        gateSalt = routerFixed ? keccak256(abi.encode(owner_, salt_, true)) : keccak256(abi.encode(owner_, salt_));
        address potProxy = address(
            uint160(
                uint256(
                    keccak256(
                        abi.encodePacked(
                            hex"ff",
                            kitchen_,
                            gateSalt,
                            bytes32(0x21c35dbe1b344a2488cf3321d6ce542f8e9f305544ff09e4993a62319a497c1f)
                        )
                    )
                )
            )
        );
        address canonical = address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", potProxy, hex"01")))));
        if (msg.sender != potProxy || address(this) != canonical) {
            revert WrongDeployer();
        }
        kitchen = kitchen_;
        if (routerFixed) {
            fixedRouter = startingRouter;
            emit RouterSet(startingRouter);
        } else {
            (bool ok, bytes memory answer) = startingRouter.staticcall(hex"ffffffff");
            if (ok || keccak256(answer) != keccak256(abi.encodeWithSelector(0xc2a825f5, bytes4(0xffffffff)))) {
                revert RouterMissingDecline();
            }
            if (dispatcher_.code.length == 0) {
                revert DispatcherHasNoCode();
            }
            dispatcher = dispatcher_;
            assembly {
                sstore(VENUE_ROUTER_LOCATION, startingRouter)
            }
            emit RouterSet(startingRouter);
        }
        domainChainId = block.chainid;
        domainSeparator = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Sauce Pot"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
    }

    /// @notice Execute a sauce program in this Pot's context, charging the flat execution fee. The
    ///         owner or the Pot itself only, unless the Pot is Shared: then anyone.
    /// @dev The fee is in the DOOR, not the engine: it is charged here regardless of which `engine`
    ///      the caller passes, so a fee-stripped forked engine cannot dodge it. The gated production
    ///      engine additionally refuses to run outside a Pot, so `cook` is the only path to it.
    ///
    ///      On a Shared Pot `engine` is the caller's choice like everything else, so anyone may have
    ///      this Pot delegatecall any code. That reaches this account's storage, transient storage
    ///      and funds, but cannot rewrite its immutable code. SELFDESTRUCT can still delete a Pot
    ///      in its creation transaction, permanently exhausting that CREATE3 identity.
    ///
    ///      CALLERS MUST USE A RAW CALL AND NOT ABI-DECODE THE RESULT — the runtime's output is
    ///      bubbled verbatim with no ABI wrapper (see the prior Pot revision's note; unchanged).
    function cook(
        address engine,
        bytes calldata program
    ) external payable returns (bytes memory) {
        address o = owner;
        if (msg.sender != o && msg.sender != address(this) && o != address(0)) {
            _refuse(NotOwner.selector);
        }
        return _answer(_cook(engine, program, msg.value));
    }

    /// @notice Run a cook this Pot's owner signed, for whoever submits it. The program runs exactly as
    ///         under the owner's own {cook}: as this Pot, on `engine`, with `msg.sender` the submitter
    ///         and `msg.value` the signed value, its output answered raw.
    /// @dev The owner signs, under the EIP-712 domain `{ name: "Sauce Pot", version: "1", chainId,
    ///      verifyingContract: this Pot }`:
    ///
    ///        Cook(address engine, bytes program, uint256 value, uint256 maxExecutionFee,
    ///             uint256 nonce, uint256 deadline, address submitter)
    ///
    ///      - `engine`: what runs with this Pot's whole authority, so a submitter cannot name another.
    ///      - `program`: the bytecode with its entry arguments appended, exactly what the engine runs.
    ///      - `value`: what `msg.value` must be. There is no parameter: the Pot hashes what it was sent.
    ///      - `maxExecutionFee`: the most of the Kitchen's fee this Pot pays for it. The fee is the
    ///        Kitchen owner's to change, and here it comes out of the Pot's balance (which includes
    ///        `msg.value`), so the owner caps it. A fee above the smaller of the two refuses with
    ///        {FeeNotPaid}.
    ///      - `nonce`: each runs once, in any order; bit `nonce & 255` of word `nonce >> 8`.
    ///      - `deadline`: the last second it runs, inclusive.
    ///      - `submitter`: the only caller that may submit it, or zero for anyone.
    ///
    ///      The signature is the owner's 65-byte `r ‖ s ‖ v`, with `s` in the lower half of the curve
    ///      order and `v` 27 or 28; when that does not recover the owner and the owner has code (a
    ///      contract wallet, or an EIP-7702 account whose delegate answers), the owner's ERC-1271
    ///      `isValidSignature(digest, signature)`, of any length. ecrecover comes first so an EIP-7702
    ///      account's own key always works, whatever its delegate implements.
    ///
    ///      The nonce is spent, and {SignedCook} emitted, before the engine runs: the program, or
    ///      anything it calls, cannot submit the same signature again within it. Everything is all
    ///      or nothing — a refusal or a failed program reverts the whole call, the nonce stays unused
    ///      and no fee is paid, and the same signature may be submitted again until its deadline.
    ///
    ///      REFUSED ON A SHARED POT ({NotOwner}): there is no owner to have signed, and anyone may
    ///      {cook} it directly. That is also the condition the signature check itself rests on — with
    ///      no owner, a failed `ecrecover` leaves zero where the recovered address is compared, so
    ///      every malformed signature would verify. The gate states it rather than inheriting it.
    ///
    ///      A PRIVATE POT TAKES THEM WHETHER OR NOT ITS ROUTER IS FIXED. The nonce bitmap lives in
    ///      this account's storage and a cooked program can write any of it, so a program the owner
    ///      cooks can clear a spent bit and leave an unexpired signature — public in the calldata
    ///      that spent it — to run again for whoever resubmits it. That exposure is the owner's own,
    ///      and an owner who signs nothing carries none of it. Fixing the Router answers a different
    ///      question, and keying this on it would be permanent: `routerFixed` is in the CREATE3 proxy
    ///      salt, so there is no re-minting at the same address without it.
    ///
    ///      As with {cook}, CALLERS MUST USE A RAW CALL AND NOT ABI-DECODE THE RESULT.
    function cookSigned(
        address engine,
        bytes calldata program,
        uint256 maxExecutionFee,
        uint256 nonce,
        uint256 deadline,
        address submitter,
        bytes calldata signature
    ) external payable returns (bytes memory) {
        if (!_hasOwner()) {
            _refuse(NotOwner.selector);
        }
        if (block.timestamp > deadline) {
            _refuse(Expired.selector);
        }
        if (submitter != address(0) && submitter != msg.sender) {
            _refuse(WrongSubmitter.selector);
        }
        bytes32 domain = domainSeparator ^ bytes32(domainChainId ^ block.chainid);
        bytes32 digest;
        assembly {
            let m := mload(0x40)
            calldatacopy(m, program.offset, program.length)
            let programHash := keccak256(m, program.length)
            mstore(m, COOK_TYPEHASH)
            mstore(add(m, 0x20), engine)
            mstore(add(m, 0x40), programHash)
            mstore(add(m, 0x60), callvalue())
            mstore(add(m, 0x80), maxExecutionFee)
            mstore(add(m, 0xa0), nonce)
            mstore(add(m, 0xc0), deadline)
            mstore(add(m, 0xe0), submitter)
            let structHash := keccak256(m, 0x100)
            mstore(m, 0x1901)
            mstore(add(m, 0x20), domain)
            mstore(add(m, 0x40), structHash)
            digest := keccak256(add(m, 0x1e), 0x42)
        }
        if (!_signedByOwner(digest, signature)) {
            _refuse(BadSignature.selector);
        }
        uint256 bit = 1 << (nonce & 255);
        if (_spendNonces(nonce >> 8, bit) & bit != 0) {
            _refuse(NonceUsed.selector);
        }
        emit SignedCook(nonce, msg.sender);

        uint256 available = address(this).balance;
        return _answer(_cook(engine, program, available < maxExecutionFee ? available : maxExecutionFee));
    }

    /// @notice Spend every nonce `mask` names in bitmap `word`, used or not, so no signature for one
    ///         of them runs. The owner, or the Pot itself — so a cook, a signed one included, can
    ///         cancel others. Bits are only ever set. Refused on a Shared Pot, which spends no nonce.
    /// @dev A word holds nonces `word << 8` to `(word << 8) | 255`. Read one with `eth_getStorageAt`
    ///      at `keccak256(abi.encode(word, COOK_NONCES_LOCATION))`.
    function invalidateNonces(
        uint256 word,
        uint256 mask
    ) external {
        _requireOwnerOrSelf();
        _spendNonces(word, mask);
        emit NoncesInvalidated(word, mask);
    }

    /// @notice The legacy Router setter, refused on every Pot of this generation
    ///         ({RouterUpgradeOnly}). Declared so the selector never falls through to a Router or
    ///         handler, and so an old client learns why.
    function setRouter(
        address
    ) external pure {
        _refuse(RouterUpgradeOnly.selector);
    }

    /// @notice Move this Pot's venue Router to the Kitchen's current Router. The owner, or the Pot
    ///         itself, on a dynamic Private Pot only; a fixed Pot refuses everyone ({RouterFixed}).
    /// @dev The {Dispatcher} runs it, by delegatecall, as for any call it answers: it checks the
    ///      caller and that no swap or flash leg is in flight, reads the Kitchen's Router once,
    ///      refuses one with no code or without the exact decline, and does nothing when the venue
    ///      is already that Router. The owner chooses whether and when to follow the Kitchen, never
    ///      which Router: governance may republish an earlier one. This form follows whatever the
    ///      Kitchen names when it executes.
    function upgradeRouter() external {
        _upgradeRouter();
    }

    /// @notice The Router this Pot swaps through: a fixed Pot's Router, or the venue Router a
    ///         dynamic Private Pot's {dispatcher} forwards to.
    function router() external view returns (address venue) {
        venue = fixedRouter;
        if (venue == address(0)) {
            assembly {
                venue := sload(VENUE_ROUTER_LOCATION)
            }
        }
    }

    /// @notice Run `program` AS this Pot, read-only: how an EVAL in a program this Pot is cooking
    ///         gets back in.
    /// @dev EVAL STATICCALLs the engine at its own address, where the engine never interprets. It
    ///      relays the program to its caller — this Pot — and the program runs here, by DELEGATECALL
    ///      into that same engine:
    ///
    ///        program, AS this Pot (cook's DELEGATECALL)
    ///          EVAL: STATICCALL engine(program)              the relay, at the engine's address
    ///                  STATICCALL this.eval(program)         msg.sender = the engine
    ///                    DELEGATECALL engine(program)        the inner program, AS this Pot
    ///
    ///      So the inner program reads this Pot's storage, balance and address, and changes none of
    ///      them: every frame below the first STATICCALL is static. Its `msg.sender` is the engine.
    ///
    ///      Only the engine {cook} is delegatecalling may call this: no other account, contract or
    ///      engine, not this Pot itself, and nothing outside a cook, where {inFlightEngine} is zero.
    ///      That engine reaches here only through its relay, which STATICCALLs: its interpreter runs
    ///      only as a Pot, so no program can make a call whose sender is the engine. (An engine the
    ///      owner names that does otherwise already runs as this Pot, with everything {cook} hands
    ///      it, so it gains nothing here.)
    ///
    ///      No fee is charged — the cook that reached here paid it — and nothing is written: the
    ///      frame is static. As with {cook}, the output and revert data are bubbled verbatim, with no
    ///      ABI wrapper, and an empty program is not refused: the engine answers it as it answers any
    ///      program that stops at once.
    function eval(
        bytes calldata program
    ) external returns (bytes memory) {
        if (msg.sender != _inFlightEngine()) {
            _refuse(NotInFlightEngine.selector);
        }
        assembly {
            let len := program.length
            calldatacopy(0, program.offset, len)
            let ok := delegatecall(gas(), caller(), 0, len, 0, 0)
            returndatacopy(0, 0, returndatasize())

            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }

    /// @notice The engine the in-flight {cook} is delegatecalling, or the zero address outside one. A
    ///         {cookSigned} arms it the same way.
    /// @dev Read by the {Router} when it arms a flash-callback continuation, and by {eval}, which
    ///      accepts no other caller.
    function inFlightEngine() external view returns (address) {
        return _inFlightEngine();
    }

    /// @notice Accept plain ETH transfers (e.g. WETH unwraps, native swap proceeds).
    receive() external payable { }

    /// @notice Pool swap callbacks and the sauce VM's swap self-calls land here.
    /// @dev Open forwarder to the Router ({fixedRouter}, or {dispatcher} on a dynamic Pot); the Router applies its own
    /// onlySelf and per-pool callback guards. The self-call fee is NOT charged here — only {cook} charges, so the
    /// VM's own swap
    ///      self-calls (which land in this fallback) run within the one paid cook.
    fallback() external payable {
        _delegateToRouter();
    }

    /// @dev The engine slot {cook} arms, read raw.
    function _inFlightEngine() private view returns (address armed) {
        bytes32 slot = ENGINE_SLOT;
        assembly {
            armed := tload(slot)
        }
    }

    /// @dev Whether anyone could have authorised anything here. Zero is SHARED: anyone may {cook} it,
    ///      so no signature stands behind it — and {cookSigned}'s check cannot tell on its own, since a
    ///      failed `ecrecover` writes nothing and leaves the zero the recovered address is compared to.
    function _hasOwner() private view returns (bool) {
        return owner != address(0);
    }

    /// @dev Whether {fallback} runs a Router fixed in code rather than the {Dispatcher}, which is
    ///      what makes {upgradeRouter} refuse. A SEPARATE QUESTION from {_hasOwner}: a Private Pot
    ///      may be either, and a Shared one is always fixed ({SharedRouterNotFixed}). Nothing may read
    ///      one for the other.
    function _isRouterFixed() private view returns (bool) {
        return fixedRouter != address(0);
    }

    /// @dev {upgradeRouter}: refuse a fixed Pot here, so it answers {RouterFixed} rather than
    ///      its Router's decline, and hand a dynamic one to its {Dispatcher} with the calldata
    ///      unchanged.
    function _upgradeRouter() private {
        if (_isRouterFixed()) {
            _refuse(RouterFixed.selector);
        }
        _delegateToRouter();
    }

    /// @dev {invalidateNonces}'s gate, and {cook}'s on a Private Pot. There must BE an owner:
    ///      `msg.sender` is never `address(0)`, so on a Shared Pot the later tests already refuse
    ///      every caller but the Pot itself — which any cooked program reaches with a call to its own
    ///      address. Without {_hasOwner} such a program could {invalidateNonces} on a Pot that spends
    ///      none, emitting a cancellation no owner authorised.
    function _requireOwnerOrSelf() private view {
        if (!_hasOwner() || (msg.sender != owner && msg.sender != address(this))) {
            _refuse(NotOwner.selector);
        }
    }

    /// @dev The owner's signature over `digest`: ecrecover, then ERC-1271 when the owner has code
    ///      (see {cookSigned}). Never asked on a Shared Pot, so the owner is never zero, and a
    ///      signature that recovers no key (zero) cannot match it.
    ///
    ///      The ERC-1271 answer must be the magic value in a whole word, its other 28 bytes zero, as
    ///      OpenZeppelin's `SignatureChecker` requires: an owner whose fallback echoes its calldata
    ///      returns the selector followed by the digest, and must not pass. Not that library itself,
    ///      whose pinned version takes one path by the owner's code size and would send an EIP-7702
    ///      account only to its delegate.
    function _signedByOwner(
        bytes32 digest,
        bytes calldata signature
    ) private view returns (bool signed) {
        address o = owner;
        assembly {
            let m := mload(0x40)
            if eq(signature.length, 65) {
                let s := calldataload(add(signature.offset, 0x20))
                let v := byte(0, calldataload(add(signature.offset, 0x40)))
                if and(
                    iszero(gt(s, 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0)),
                    or(eq(v, 27), eq(v, 28))
                ) {
                    mstore(m, digest)
                    mstore(add(m, 0x20), v)
                    mstore(add(m, 0x40), calldataload(signature.offset))
                    mstore(add(m, 0x60), s)
                    mstore(0, 0)
                    pop(staticcall(gas(), 1, m, 0x80, 0, 0x20))
                    signed := eq(mload(0), o)
                }
            }
            if and(iszero(signed), iszero(iszero(extcodesize(o)))) {
                // isValidSignature(bytes32,bytes): the selector in the last four bytes of the first
                // word, so the call starts 28 bytes in; the signature zero-padded to a whole word.
                let len := signature.length
                mstore(m, 0x1626ba7e)
                mstore(add(m, 0x20), digest)
                mstore(add(m, 0x40), 0x40)
                mstore(add(m, 0x60), len)
                calldatacopy(add(m, 0x80), signature.offset, len)
                mstore(add(add(m, 0x80), len), 0)
                mstore(0, 0)
                let ok := staticcall(gas(), o, add(m, 0x1c), add(0x64, and(add(len, 31), not(31))), 0, 0x20)
                let answer := mload(0)
                signed := and(
                    and(ok, gt(returndatasize(), 0x1f)),
                    and(eq(shr(224, answer), 0x1626ba7e), iszero(shl(32, answer)))
                )
            }
        }
    }

    /// @dev Set `mask` in nonce bitmap `word` ({CookNonces}), answering the word as it was before.
    function _spendNonces(
        uint256 word,
        uint256 mask
    ) private returns (uint256 before) {
        assembly {
            mstore(0, word)
            mstore(0x20, COOK_NONCES_LOCATION)
            let slot := keccak256(0, 0x40)
            before := sload(slot)
            sstore(slot, or(before, mask))
        }
    }

    /// @dev Revert with `error`'s selector and nothing else: the same bytes as `revert Error()`, which
    ///      the compiler writes as a 32-byte constant per site, where this takes four. Every Pot ever
    ///      minted pays 200 gas a byte for its runtime, so the difference is paid once per Pot.
    function _refuse(
        bytes4 error
    ) private pure {
        assembly {
            mstore(0, shr(224, error))
            revert(0x1c, 4)
        }
    }

    /// @dev Collect the Kitchen's flat execution fee out of `paid` and remit it. A zero fee is a no-op
    ///      (no value required, no transfer), so an un-priced Kitchen cooks for free. `paid` is
    ///      `msg.value` for {cook}, and for {cookSigned} the smaller of the Pot's balance and its
    ///      signed `maxExecutionFee`.
    ///
    ///      In assembly for size, behaving as the Solidity it replaced did: a Kitchen whose
    ///      `executionFee()` reverts has its revert bubbled, one that answers less than a word
    ///      reverts with nothing, and the remittance forwards all gas. Unlike that Solidity it copies
    ///      no return data from the remittance, which nothing read.
    function _chargeFee(
        uint256 paid
    ) private {
        address k = kitchen;
        uint256 feeSelector = uint32(IKitchenDeployer.executionFee.selector);
        uint256 notPaid = uint32(FeeNotPaid.selector);
        uint256 transferFailed = uint32(FeeTransferFailed.selector);
        assembly {
            mstore(0, feeSelector)
            if iszero(staticcall(gas(), k, 0x1c, 4, 0, 0x20)) {
                returndatacopy(0, 0, returndatasize())
                revert(0, returndatasize())
            }
            if lt(returndatasize(), 0x20) { revert(0, 0) }
            let fee := mload(0)
            if fee {
                if lt(paid, fee) {
                    mstore(0, notPaid)
                    mstore(0x20, fee)
                    mstore(0x40, paid)
                    revert(0x1c, 0x44)
                }
                if iszero(call(gas(), k, fee, 0, 0, 0, 0)) {
                    mstore(0, transferFailed)
                    revert(0x1c, 4)
                }
            }
        }
    }

    /// @dev The door's tail, shared by {cook} and {cookSigned} once each has decided the caller may
    ///      cook: refuse an engine with no code and an empty program, charge the fee out of `paid`,
    ///      then delegatecall the runtime with `program` as the entire calldata, restoring the
    ///      previous engine slot around the call so a nested cook does not leave its engine armed for
    ///      the outer one. Answers whether the runtime succeeded, its output left as the return data
    ///      for {_answer}.
    ///
    ///      VENUE RULE. On a dynamic Private Pot a successful cook must end with the venue it started
    ///      with ({VENUE_ROUTER_LOCATION}) or the Kitchen's current Router, as a clean address with
    ///      code; otherwise it reverts {UnapprovedRouter}. A new venue must also decline an unknown
    ///      selector exactly, or the cook reverts {RouterMissingDecline}. {cook}, {cookSigned} and
    ///      handler cooks all come through here. An unchanged venue costs one more read and no
    ///      Kitchen call; a changed one is checked and announced with {RouterSet}.
    ///
    ///      Returns rather than halting on the common paths, unlike {_answer}: the compiler copies a
    ///      function that always halts into each of its callers, and this is the bulk of the door.
    ///      A changed slot halts here, returning the runtime's output itself, since the Kitchen call
    ///      overwrites the return data {_answer} would bubble.
    function _cook(
        address impl,
        bytes calldata program,
        uint256 paid
    ) private returns (bool ok) {
        if (impl.code.length == 0) {
            _refuse(EngineHasNoCode.selector);
        }
        if (program.length == 0) {
            _refuse(EmptyProgram.selector);
        }
        _chargeFee(paid);

        bytes32 slot = ENGINE_SLOT;
        bool guarded = !_isRouterFixed();
        address k = kitchen;
        uint256 routerSelector = uint32(IKitchenDeployer.router.selector);
        uint256 unapproved = uint32(UnapprovedRouter.selector);
        uint256 missingDecline = uint32(RouterMissingDecline.selector);
        bytes32 upgraded = RouterSet.selector;
        assembly {
            let before := 0
            if guarded { before := sload(VENUE_ROUTER_LOCATION) }
            let previous := tload(slot)
            tstore(slot, impl)

            let len := program.length
            calldatacopy(0, program.offset, len)
            ok := delegatecall(gas(), impl, 0, len, 0, 0)

            tstore(slot, previous)

            if and(ok, guarded) {
                let current := sload(VENUE_ROUTER_LOCATION)
                if iszero(eq(current, before)) {
                    let size := returndatasize()
                    returndatacopy(0x40, 0, size)
                    mstore(0, routerSelector)
                    let answered := staticcall(gas(), k, 0x1c, 4, 0, 0x20)
                    // Only a clean address word with code, equal to the Kitchen's answer, is accepted.
                    let ok_ := and(and(answered, gt(returndatasize(), 0x1f)), eq(mload(0), current))
                    if iszero(and(and(ok_, iszero(shr(160, current))), gt(extcodesize(current), 0))) {
                        mstore(0, unapproved)
                        mstore(0x20, and(current, 0xffffffffffffffffffffffffffffffffffffffff))
                        revert(0x1c, 0x24)
                    }
                    // And it must decline an unknown selector exactly, as mint and {upgradeRouter} require.
                    mstore(0, shl(224, 0xffffffff))
                    let answeredProbe := staticcall(gas(), current, 0, 4, 0, 0)
                    let declined := 0
                    if and(iszero(answeredProbe), eq(returndatasize(), 36)) {
                        returndatacopy(0, 0, 36)
                        declined := and(eq(shr(224, mload(0)), 0xc2a825f5), eq(mload(4), shl(224, 0xffffffff)))
                    }
                    if iszero(declined) {
                        mstore(0, missingDecline)
                        revert(0x1c, 4)
                    }
                    log2(0, 0, upgraded, current)
                    return(0x40, size)
                }
            }
        }
    }

    /// @dev Bubble the runtime's raw return/revert data verbatim, as {_cook} left it: nothing runs a
    ///      call between the two.
    function _answer(
        bool ok
    ) private pure returns (bytes memory) {
        assembly {
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }

    /// @dev Forward the full calldata via delegatecall and bubble its raw return/revert
    ///      data verbatim: `fixedRouter` on a fixed Pot, `dispatcher` on any other. Both are code,
    ///      so this reads no storage.
    function _delegateToRouter() private {
        address fixed_ = fixedRouter;
        address dispatcher_ = dispatcher;
        assembly {
            let impl := fixed_
            if iszero(impl) { impl := dispatcher_ }
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), impl, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}
