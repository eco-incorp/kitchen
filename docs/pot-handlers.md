# Pot handlers

A dynamic Private Pot can answer calls it was never written for. Every dynamic Private Pot is
minted on the Kitchen's [Dispatcher](../evm/src/Dispatcher.sol), and its owner registers a sauce
program per selector. Examples are a messenger's `handle(uint32,bytes32,bytes)` delivery, an owner-signed
program a relayer submits, or a token's receive hook.

Fixed Private and Shared Pots are unchanged. Their Router is fixed at mint and is never a
Dispatcher. A Dispatcher runs whatever handler record its Pot's storage holds; registration is
limited to the owner of a dynamic Private Pot, so the guarantee that other Pots hold no handlers
rests on a Kitchen Router that is never a Dispatcher. No release workflow sets one.
`Kitchen.setRouter` refuses one, but a bare `upgradeToAndCall(implementation, "")` keeps the Router
the previous implementation stored, and earlier implementations accepted any Router with code. An
upgrade into this implementation therefore passes `setRouter(router)` as its call, as the release
workflow does.

## The Dispatcher and the venue Router

A Kitchen implementation pins one Dispatcher, which takes no constructor arguments: its address
does not depend on any Router. A dynamic Private Pot is bound to that Dispatcher at mint, in code,
and `Pot.dispatcher()` names it for good. The Router its swaps and callbacks run is the Pot's
**venue Router**, kept in the Pot's storage under the ERC-7201 namespace
`sauce.storage.VenueRouter` and read with `Pot.router()`, as on every Pot. The Pot is minted on the Kitchen's
Router as its venue, which must decline `0xffffffff` with the exact `UnknownSelector` error.

The venue moves only to the Kitchen's current Router: through `upgradeRouter()`, called by the
Pot's owner or the Pot itself, which follows whatever Router the Kitchen names when it runs, or by
a cook that ends on that Router.

`upgradeRouter()` refuses while a swap or flash leg is in flight (`SwapInFlight`), and refuses a
Kitchen Router with no code (`RouterHasNoCode`) or without the exact decline
(`RouterMissingDecline`). When the venue is already that Router it writes and emits nothing;
otherwise the Pot emits `RouterSet(router)`, as it does at mint. A Kitchen Router change alone
moves no Pot. There is no owner-chosen Router and no rollback: the Kitchen may publish
an earlier Router that carries the decline again, and each owner may follow it. A Router from
before the decline comes back only together with its implementation (see [Rollout](#rollout)).
Fixed and Shared Pots refuse it (`RouterFixed`). The legacy `setRouter(address)` selector reverts
`RouterUpgradeOnly` on every Pot of this generation.

`upgradeRouter()` takes no expected address: it adopts whatever the Kitchen names when it runs. A
cook that must land on a known Router calls `upgradeRouter()` and then checks `router()`; a
mismatch reverts the cook, and the adoption with it.

On a dynamic Private Pot, a cook must end with the venue it started with or the Kitchen's current
Router; otherwise it reverts `UnapprovedRouter(router)`. A new venue must also decline an unknown
selector exactly, or the cook reverts `RouterMissingDecline()`. This costs every cook on a dynamic
Pot two reads of the venue, and a Kitchen call and decline check only when it changed.

A Pot with no venue Router fails closed: the Dispatcher's fallback, `upgradeRouter`, and
`addHandler` registering or replacing a handler, revert `VenueRouterUnset`, and nothing adopts a venue on first call. That is what a Pot of an earlier
generation meets if its owner names this Dispatcher with its own `setRouter`.

The Dispatcher's ABI ships in `abis.json`. Its functions are called on the Pot.

## Dispatch

One to three calldata bytes are zero-padded on the right to form the selector. For example,
`0x00` can reach a handler registered for `0x00000000`.

Empty calldata never reaches the Dispatcher: the Pot's `receive` takes it as a plain transfer. The
Pot's own functions answer first, then the Dispatcher's own (`addHandler`, `handler`, and the
`upgradeRouter` the Pot hands over).
Every other call reaches the Dispatcher's `fallback`:

1. **The venue Router first.** The Dispatcher reads the Pot's venue Router once, and delegatecalls
   it with the calldata unchanged. A success is returned as is. So swaps, `flash` and every venue callback behave exactly
   as on the Router alone.
2. **Only an exact decline continues.** The Router's `fallback` reverts `UnknownSelector(msg.sig)`
   for any selector it does not declare. The Dispatcher treats exactly those 36 bytes, naming this
   call's selector, as "not mine". Any other revert is the Router's answer and is bubbled unchanged:
   a swap's own failure, `onlySelf`'s `UnauthorizedCaller`, a callback's guard. A revert of another
   length, or naming another selector, is bubbled too.
3. **Then the handler for `msg.sig`,** run as below.
4. **No handler:** `UnknownSelector(msg.sig)`.

A handler can never take over a selector the Pot or the Router declares. `addHandler` refuses a
selector the Router declares (`RouterSelector`). Handlers survive `upgradeRouter`, so before running one
the Dispatcher asks the current venue Router again, and for a selector that Router declares it answers
`UnknownSelector(msg.sig)` and runs nothing. A venue whose revert happens to read
`UnknownSelector(msg.sig)` under a swap therefore never reaches a handler, whichever Router the
handler was registered behind. The check costs one static call to the Router per handler run. A later Router that declares a
selector an owner already registered will answer it instead: precedence, not an error.

## Running a handler

The Pot cooks the program through its own `cook`, calling itself:

```
cook(engine, program ++ abi.encode(caller, value, data) ++ uint256(programLength))
```

with value `min(selfbalance(), feeCap)`.

- `caller` and `value` are this call's `msg.sender` and `msg.value`. `data` is the whole calldata,
  selector included.
- **The trailing word is the program's own length.** A compiled program cannot know where its own
  bytes end, so it reads the last 32 bytes of its calldata to find where the arguments start. It
  then decodes `(bytes32 caller, bytes32 value, bytes data)` from there, as flat parameters, not as
  a tuple. `PotDispatcherEngine.t.sol` checks this with compiled programs on an engine built for the
  test Pot profile, not a deployed engine.
- **The fee is `cook`'s own.** `cook` charges the Kitchen's execution fee as it stands when the call
  arrives. `feeCap` is only the most one run may hand `cook`. The fee is paid out of
  `min(selfbalance(), feeCap)`, and the rest never leaves the Pot. When that is below the fee, the
  run reverts `FeeNotPaid(fee, min(balance, feeCap))`. A cap of zero runs only while the Kitchen
  charges no fee.
- The program runs as the Pot, with the engine armed as for any cook, so it may swap, flash and
  EVAL. It is a nested cook when the call arrives from inside another, and `cook` restores the outer
  engine afterward.
- `cook`'s raw output is the answer. A revert is bubbled unchanged.

**A static call cannot run a handler.** `cook` writes transient storage even with zero fee and
zero cap. Under STATICCALL the handler halts and can consume the forwarded gas. ERC-165
`supportsInterface` and ERC-1271 `isValidSignature` cannot be implemented by these handlers.

Mint and `upgradeRouter` check that the venue Router declines `0xffffffff` with the exact
`UnknownSelector` error. Registration refuses the Dispatcher's own selectors (`DispatcherSelector`); the Pot's own selectors always
shadow handlers, even if an owner registers one.

## Registration

`addHandler(bytes4 selector, address engine, bytes program, uint256 feeCap, bool upsert)`:

- **Only the Pot's owner, or the Pot itself** (a program its owner cooks), on a Private Pot whose
  Router is not fixed (`NotOwner`, `SharedPot`, `RouterFixed`). The Pot's kind is read from its
  immutables, never from the Router slot.
- `upsert = false` refuses a selector that already has a handler (`HandlerExists`). `upsert = true`
  inserts or replaces.
- An empty `program` clears the handler, and requires `upsert = true` (`EmptyProgram`).
- A selector the Router declares is refused (`RouterSelector`). The Dispatcher asks the Router at
  its own address, with the bare selector, and accepts only its exact `UnknownSelector` answer.
- The program is kept in a code contract the Pot CREATEs, whose code is `0x00 ++ engine ++ program`.
  Its leading STOP means calling it runs nothing. The engine must have code (`EngineHasNoCode`), and
  the program must fit beside it (`ProgramTooLarge`, at most 24,555 bytes).
- Events: `HandlerAdded`, `HandlerReplaced`, `HandlerCleared`.

`handler(bytes4)` answers `(engine, code, feeCap)`, all zero when there is none.

Handlers live in the Pot's storage under the ERC-7201 namespace `sauce.storage.Dispatcher`:
`selector => { address code; uint256 feeCap; }`. A later Dispatcher that reads them must read them
this way.

## Security

- **The Dispatcher authenticates nobody.** Anyone can call any registered selector, with any
  calldata and value, and every run that succeeds costs the Pot one execution fee, up to `feeCap`.
  A handler that must answer only certain callers checks the caller in its own program and reverts
  otherwise; the fee is refunded with the revert. `PotDispatcherEngine.t.sol` has a compiled example.
- **`data` is untrusted input:** the first thing a third party writes into a program the owner
  registered, on a Pot holding the owner's funds. `caller` and `value` are authentic but anyone's.
- **Messenger handlers.** Check that the messenger delivered the message, and check the origin
  sender. "The origin sender is this Pot's address" binds only the owner's address, and `deployPot`
  mints for any owner. For a key owner that is the same party on every chain. For a contract owner,
  such as a multisig or a smart account, the same address on another chain may hold different code
  or signers. Such an owner should authenticate an explicit (origin chain, sender) pair.
- **Signature handlers** check a signature bound to this Pot and chain, a deadline, and a nonce or
  salt. A check over a raw hash lets any signature the owner's key made for another account act for
  this Pot.
- **Name only immutable engine code.** A handler pins its engine by address and runs whatever code
  sits there when it is called. `cook` refuses an address with no code (`EngineHasNoCode`).
- **The Pot's self-call rule still holds.** No outside caller makes the Pot call itself with a
  selector of the caller's choosing. The Dispatcher's only state-changing self-call is `cook`, with
  the registered program. A handler program that forwards arbitrary self-calls hands the Pot's own
  functions to its callers.
- **The owner selects no Router.** A Pot's venue is the Kitchen's Router at mint or at an
  `upgradeRouter`, never an address the owner supplies. A program the owner cooks can still write the
  venue slot, as it can any of the Pot's storage.

### Swaps in flight

Each swap method and `flash` marks its leg in the Pot's transient storage, from after its own checks
until its venue returns. The Dispatcher refuses every handler while the mark is set (`SwapInFlight`).
A leg keeps its venue, what it may pay, what it paid and an armed flash program in transient storage
until the venue returns. A handler that swaps writes the same slots, and anything the leg calls (the
venue, a hook, a token, the flash program) can reach one.

- The Router answers first, so venue callbacks never meet the refusal.
- The mark is saved and restored, so a flash program's own legs still run, and the outer leg stays
  marked after them. A leg that returns, or reverts, leaves none.
- A token hook fired inside a leg is refused. A caller that propagates the refusal reverts its swap.
  A handler that must answer a callback, such as a lender's `onFlashLoan`, is the outer layer, with
  any Router flash inside it.
- The mark is not a reentrancy lock: the Pot's own `cook` and `cookSigned` never meet it.

## Rollout

The order of the on-chain pieces:

1. Release the Router, the Dispatcher and a Kitchen implementation pinning that Dispatcher, in
   `addresses.json`. The Router and the Dispatcher deploy first, then the implementation.
2. Upgrade the Kitchen to the implementation and move its Router to the new Router (owner writes in
   the same deployment). Dynamic Private Pots minted from then on run the Dispatcher, and new Pots of
   every kind start on the new Router. The Kitchen's Router is never the Dispatcher.

**Rolling back.** Once this implementation is installed, `Kitchen.setRouter` accepts only a Router
that declines `0xffffffff` with the exact `UnknownSelector` error. Earlier Routers have no such
fallback, so an owner `setRouter` cannot move back to one. A rollback installs the earlier
implementation and its Router together, in one `upgradeToAndCall(implementation, setRouter(router))`
call, the earlier implementation's own `setRouter` taking the earlier Router.

**Pots from earlier releases** keep their own code and their owner-set Router; they do not adopt
this Dispatcher. `PotDispatcherRollout.t.sol` checks that a Pot minted by the kitchen-evm 1.1.0
implementation which names it fails closed (`VenueRouterUnset`) and can still name its old Router.

**Engines.** A handler's engine must accept the Pot. The released 1.5.0 engine's gate holds the
1.5.0 Pot profile, and this tree's Pot has a new profile (see [EVM stability](../evm/src/STABILITY.md)).
A handler on a Pot from this tree needs an engine that accepts it: one whose gate authenticates the
Pot's CREATE3 provenance, or one qualified for this profile.
`PotDispatcherEngine.t.sol` runs compiled programs on a local engine fixture bound to a test
Kitchen; it is not a deployed engine.
This feature ships with the next compatible engine release. The deploy gate runs the handler round
trip on an installed pair as the selected engine's gate allows: always for an engine that
authenticates a Pot by its CREATE3 provenance (`gate: "provenance"` in the release registry); for an
engine that pins a Pot profile, only when that pin is this release's profile, recording an explicit
mismatch as skipped with both hashes. An engine that declares neither, or both, fails preflight.

Earlier Pots keep using an engine compatible with their profile and a client that uses
`setRouter(address)` for supported Router changes. Pots of this generation need an engine
qualified for this generation and a client that uses `upgradeRouter()` for dynamic Private Pots.
Upgrade the Kitchen to mint these Pots only after both are available.

**Failure data.** Through this Router, an unknown selector reverts `UnknownSelector(selector)`
instead of empty data, on every Pot that runs it, fixed and Shared ones included. See
[EVM stability](../evm/src/STABILITY.md).

## Local tests

From `evm`, `forge test --match-path 'test/kitchen/PotDispatcher*.t.sol'`:

- `PotDispatcher.t.sol`: dispatch order, the exact-decline rule, the fee and its cap, static calls,
  the appended arguments, registration and its refusals, an unset venue, selectors, and the swap
  path's gas.
- `PotDispatcherEngine.t.sol`: compiled programs on a local engine fixture bound to a test Kitchen, not
  a deployed engine.
- `PotDispatcherInFlight.t.sol`: the swap mark on every venue family, before and after a callback
  pays, under nesting, and after a reverted leg.
- `PotDispatcherRollout.t.sol`: a 1.1.0 Pot that names the Dispatcher fails closed.

The Router cases have their own command, `forge test --match-path test/kitchen/PotRouter.t.sol`:

- `PotRouter.t.sol`: minting on the Dispatcher, `upgradeRouter` and its refusals, the Router rule
  at the end of a cook, and the legacy setter.
