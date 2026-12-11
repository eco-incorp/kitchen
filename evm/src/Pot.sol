// SPDX-License-Identifier: MIT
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
///        - {router} — the {Router} swap surface this Pot was minted with, unless it has since
///          adopted the Kitchen's Router, through {upgradeRouter} or a cook that left it there. The {fallback}
/// delegatecalls into it. The names are the Kitchen's own, and mean the same thing one level down: the Kitchen's
///          Router is the one its new Pots start on, a Pot's is the one it runs.
///
///      ONE BYTECODE, TWO SETTINGS. Every Pot is this contract, and two immutables set what kind:
///
///        - {owner}: who may {cook}. Zero makes the Pot SHARED: anyone may cook it, and the Kitchen's
///          fee is charged all the same.
///        - `fixedRouter`: where the {fallback} goes. Nonzero FIXES the Router: the fallback runs
///          that address and nothing else, and {upgradeRouter} refuses. Zero keeps it in {PotStorage},
///          where it moves only to the Kitchen's current Router.
///
///      A Shared Pot always has a fixed Router; the constructor refuses one that does not. A program
///      runs with this account's storage, so a Router held there is one every cooked program can
///      write. On a dynamic Private Pot a cook must leave the slot as it found it or on the
///      Kitchen's current Router ({_cook}), and storage keeps the Router upgradable to it. A Pot that runs anyone's
/// programs gets no slot to write at all: its Router is code. A Private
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
///      EXPLICIT CONSTRUCTION IDENTITY. The Kitchen passes owner, salt, fixed flag and Router to its
///      CREATE3 proxy atomically. The constructor accepts only the proxy derived under that Kitchen
///      and identity, at its nonce-one child address. The proxy never forwards runtime calls. Changing
///      Pot code moves no prediction, but an occupied address cannot be reused for another runtime.
///
///      The Router is not an address input. Existing fixed Pots retain theirs; a new engine profile
///      authenticates its release's fixed Router independently. A dynamic Private Pot's Router lives
///      in storage and moves only to the Kitchen's current Router ({upgradeRouter}). A Kitchen Router
///      change reaches future construction, and a deployed dynamic Pot only when its owner adopts it.
contract Pot {
    error NotOwner();
    error EmptyProgram();
    error EngineHasNoCode();
    error WrongDeployer();
    /// @notice {upgradeRouter} found a Kitchen Router with no code. A delegatecall to one succeeds and returns
    ///         nothing, so every swap self-call and pool callback would look like it ran. The
    ///         Kitchen's `setRouter` refuses with the same error.
    error RouterHasNoCode();
    /// @notice The Kitchen had no Router when this Pot was being minted: a fresh proxy before its
    ///         first `setRouter`, or an upgrade that did not pass one.
    error RouterUnset();
    /// @notice {upgradeRouter} on a Pot whose Router is fixed: nothing moves it. Every Shared Pot
    ///         is one.
    error RouterFixed();

    /// @notice The legacy setter cannot select a Router.
    error RouterUpgradeOnly();
    /// @notice The Kitchen asked for a Pot with no owner and a Router in storage: one anyone could
    ///         cook, and so one any program could re-route. No Kitchen implementation can mint it.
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
    /// @notice A cook left this dynamic Private Pot's Router slot changed, and not holding exactly
    ///         the Kitchen's current Router as a clean address with code. `router` is the address bits
    ///         of the slot word, so a dirty word over the Kitchen's Router reports that Router. The
    ///         cook reverts, so its program cannot install a Router of its owner's own.
    error UnapprovedRouter(address router);

    /// @notice A signed cook ran: its owner's `nonce`, submitted by `submitter`. The owner learns from
    ///         it when, and by whom, each signature was used.
    event SignedCook(uint256 indexed nonce, address indexed submitter);
    /// @notice {invalidateNonces} set `mask` in the bitmap `word`.
    event NoncesInvalidated(uint256 indexed word, uint256 mask);

    /// @notice {fallback} now delegatecalls `router`. Emitted at construction with the Router the Pot
    ///         starts on, by {upgradeRouter} when it moves the Router, and by a cook that ends with the
    ///         Router changed (see {_cook}). A fixed Pot emits it once, at construction. The Kitchen
    ///         emits the same event when ITS Router changes; the emitting address tells the two apart.
    ///         ADVISORY: a program may move the slot within a cook without an event, so a cook
    ///         that upgrades and then puts the slot back leaves this event naming a Router the Pot
    ///         no longer runs, and a cook that ends on a Router other than its start emits once more, at its end, for
    ///         each cook frame that changed it (twice for one upgrade inside a cook, more when nested). Read {router}
    /// for the Router a Pot runs; the events are a history, not the state.
    event RouterSet(address indexed router);

    /// @notice The only external address allowed to {cook} or {upgradeRouter} (besides the Pot itself,
    ///         for the VM's self-calls), and the one whose signature a {cookSigned} carries; or zero
    ///         for a Shared Pot, which anyone may cook. Sourced from the Kitchen at construction.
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
    ///      Zero when it is not, and {router} is then the one in {PotStorage}. Code, so nothing a
    ///      program does to this account's storage reaches it. Not public: {router} answers which
    ///      Router runs either way, and the fixed flag is in the address ({gateSalt}).
    address private immutable fixedRouter;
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
    /// @dev Its own namespace, not a field of {PotStorage}, whose whole-word {_storeRouter} would zero
    ///      a field packed beside the Router. A cooked program can write these words, as it can
    ///      {PotStorage}, which is why {cookSigned} is refused where the programs a Pot runs are not
    ///      its owner's own.
    /// @custom:storage-location erc7201:sauce.storage.CookNonces
    struct CookNonces {
        mapping(uint256 word => uint256 bits) bitmap;
    }

    // keccak256(abi.encode(uint256(keccak256("sauce.storage.CookNonces")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant COOK_NONCES_LOCATION = 0x08184ababcb38dd115581f50f6ee2ae87aeba9473b07b25b94798bbfbf936b00;

    /// @notice ERC-7201 namespaced storage for the Pot's one mutable setting.
    /// @dev `router` is written by the constructor and by {upgradeRouter}, and read by every {fallback}
    ///      call, on a Pot whose Router is not fixed. On a fixed Pot nothing writes it and nothing
    ///      reads it.
    ///
    ///      Namespaced, not slot 0, because this account's storage is shared. The engine's SSTORE
    ///      writes whatever key a cooked program supplies, and whatever {router} is executes here too.
    ///      A cooked program CAN write this slot, and on a Private Pot whose Router is not fixed the
    ///      write moves {fallback} for the rest of that cook. A cook may not end that way: unless it
    ///      leaves the slot as it found it or on the Kitchen's current Router, it reverts
    ///      {UnapprovedRouter} (see {_cook}), so no program installs a Router the Kitchen has not
    ///      approved. On a fixed Pot — every Shared Pot — the write changes nothing, since {fallback}
    ///      never reads the slot. What the namespace buys
    ///      is that a program deriving its keys by hashing, as `docs/runtime/storage.md` requires,
    ///      reaches it only through a keccak preimage. CI keeps `forge inspect Pot storageLayout`
    ///      empty, so the Pot declares nothing at a sequential slot that a program's constant key
    ///      could hit.
    /// @custom:storage-location erc7201:sauce.storage.Pot
    struct PotStorage {
        address router;
    }

    // keccak256(abi.encode(uint256(keccak256("sauce.storage.Pot")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant POT_STORAGE_LOCATION = 0x5dcf1afeb37fe4804d4db2aa42e07f76a76c328b0f50beb6b52ea4daec1f5f00;

    function _potStorage() private pure returns (PotStorage storage $) {
        assembly {
            $.slot := POT_STORAGE_LOCATION
        }
    }

    /// @dev A whole-word store. The typed `_potStorage().router = ...` would first SLOAD the slot to
    ///      preserve its other twelve bytes, and nothing else lives there — at construction that read
    ///      alone is a cold 2,100 gas on every Pot.
    ///
    ///      Which makes the slot the Router's alone, and that is a constraint on {PotStorage}, not
    ///      a detail of this function. A field of twelve bytes or fewer added to the struct packs in
    ///      beside `router` and is zeroed here by each Router change and every Pot constructor —
    ///      silently, with no warning and nothing to fail. A new field needs its own ERC-7201
    ///      namespace, or this store has to become the typed one and pay the SLOAD.
    function _storeRouter(
        address newRouter
    ) private {
        assembly {
            sstore(POT_STORAGE_LOCATION, newRouter)
        }
    }

    /// @dev Kitchen passes construction identity explicitly through its fixed CREATE3 proxy.
    ///      Only that identity's proxy may construct this Pot, and only at its nonce-one address.
    ///      Router zero is unset; Shared Pots must fix a nonzero Router. Kitchen checks Router code
    ///      before selecting it. A fixed Pot stores Router in code; a dynamic Private Pot initializes {PotStorage}.
    constructor(
        address kitchen_,
        address owner_,
        bytes32 salt_,
        bool routerFixed,
        address startingRouter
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
        fixedRouter = routerFixed ? startingRouter : address(0);
        if (!routerFixed) {
            _storeRouter(startingRouter);
        }
        emit RouterSet(startingRouter);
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
    ///      that spent it — to run again for whoever resubmits it. That exposure is the owner's own, and an owner who
    /// signs nothing carries none of it. Fixing the Router answers a different question, and keying this on it would be
    /// permanent: `routerFixed` is
    ///      in the CREATE3 proxy salt, so there is no re-minting at the same address without it.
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

    /// @notice The legacy setter is disabled; use {upgradeRouter}.
    function setRouter(
        address
    ) external pure {
        revert RouterUpgradeOnly();
    }

    /// @notice Adopt the Kitchen's current Router. Only the owner or the Pot itself may call.
    /// @dev Follows whatever the Kitchen names when the call executes. An unchanged Router writes
    ///      and emits nothing, even when a program wrote the Kitchen's Router into the slot directly:
    ///      that cook announced it with {RouterSet} itself (see {_cook}). The Pot cannot go back to
    ///      the Router it started on unless the Kitchen names that Router again.
    function upgradeRouter() external {
        if (_isRouterFixed()) {
            _refuse(RouterFixed.selector);
        }
        _requireOwnerOrSelf();
        address newRouter = IKitchenDeployer(kitchen).router();
        if (newRouter.code.length == 0) {
            _refuse(RouterHasNoCode.selector);
        }
        if (newRouter == _potStorage().router) {
            return;
        }
        _storeRouter(newRouter);
        emit RouterSet(newRouter);
    }

    /// @notice Where {fallback} delegatecalls: the Router this Pot was minted with, unless it has
    ///         since adopted the Kitchen's Router, through {upgradeRouter} or a cook that left it there. A fixed Pot's
    /// never moves.
    function router() external view returns (address) {
        address fixed_ = fixedRouter;
        return fixed_ != address(0) ? fixed_ : _potStorage().router;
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
    /// @dev Open forwarder to {router}; the Router applies its own onlySelf and per-pool callback
    ///      guards. The self-call fee is NOT charged here — only {cook} charges, so the VM's own swap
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

    /// @dev Whether {fallback} reads its Router out of code rather than storage, which is what makes
    ///      {upgradeRouter} refuse. A SEPARATE QUESTION from {_hasOwner}: a Private Pot may be either, and
    ///      a Shared one is always fixed ({SharedRouterNotFixed}). Nothing may read one for the other.
    function _isRouterFixed() private view returns (bool) {
        return fixedRouter != address(0);
    }

    /// @dev {upgradeRouter}'s gate, and {cook}'s on a Private Pot. There must BE an owner: `msg.sender` is
    ///      never `address(0)`, so on a Shared Pot the later tests already refuse every caller but the
    ///      Pot itself — which any cooked program reaches with a call to its own address. Without
    ///      {_hasOwner} such a program could {invalidateNonces} on a Pot that spends none, emitting a
    ///      cancellation no owner authorised. {upgradeRouter}'s path is unchanged: a Shared Pot's Router is
    ///      fixed by construction, so {RouterFixed} refuses there before this runs.
    ///
    ///      The call costs 32 bytes of runtime — a second call site is one too many for the optimizer
    ///      to inline it — and that is paid deliberately. This contract shipped a predicate answering
    ///      two questions; two spellings of ONE predicate, in the two gates that ask it, is the same
    ///      hazard written smaller.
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
    ///      ROUTER GUARD. The program runs with this Pot's storage, so it can write {PotStorage}
    ///      directly. On a dynamic Private Pot a successful cook that leaves the Router slot changed
    ///      must leave it on the Kitchen's current Router, or it reverts {UnapprovedRouter}: the only
    ///      Router a dynamic Pot can move to, by {upgradeRouter} or by a raw write, is the one the
    ///      Kitchen approves. Every path that runs a program as this Pot comes through here: {cook}
    ///      and {cookSigned} directly, a Router flash continuation inside one of them, and {eval}
    ///      only under a STATICCALL. An unchanged slot costs one more read of it and no Kitchen call.
    ///      A changed and approved one is announced with {RouterSet}, so a raw write of the Kitchen's
    ///      Router leaves indexers as current as {upgradeRouter} does. Within the cook the program
    ///      may still point the slot anywhere, as it may delegatecall anything: that runs inside the
    ///      cook it paid for, and only the slot it leaves behind outlives the cook.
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
        bytes32 routerSet = RouterSet.selector;
        assembly {
            let before := 0
            if guarded { before := sload(POT_STORAGE_LOCATION) }
            let previous := tload(slot)
            tstore(slot, impl)

            let len := program.length
            calldatacopy(0, program.offset, len)
            ok := delegatecall(gas(), impl, 0, len, 0, 0)

            tstore(slot, previous)

            if and(ok, guarded) {
                let current := sload(POT_STORAGE_LOCATION)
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
                    log2(0, 0, routerSet, current)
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

    /// @dev Forward the full calldata to {router} via delegatecall and bubble its raw return/revert
    ///      data verbatim. A fixed Pot takes `fixedRouter` and never reads storage; any other reads
    ///      the slot raw rather than through {router}: DELEGATECALL takes the low 160 bits of its
    ///      address operand, which is exactly what the getter's masked read reports, so the mask
    ///      would only cost gas on every call.
    function _delegateToRouter() private {
        address fixed_ = fixedRouter;
        assembly {
            let impl := fixed_
            if iszero(impl) { impl := sload(POT_STORAGE_LOCATION) }
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), impl, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}
