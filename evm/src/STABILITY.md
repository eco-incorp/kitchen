# kitchen-evm v1 stability declaration

## Pending v1 exception: Pot Routers only the Kitchen approves

On Pots minted by an implementation built from this tree, the Router moves only to the
Kitchen's current Router, and every cook must end on the Router it started with or the Kitchen's
current Router. This breaks the Pot ABI and behavior of new Pots, and needs explicit
approval before release. It covers exactly these changes:

- **Every new dynamic Private Pot runs the Kitchen's `Dispatcher`,** bound at mint in code and
  named by the new `dispatcher()`. `router()` names the Router the Pot swaps through: on a dynamic
  Pot its venue Router, the Kitchen's Router at mint, kept under the ERC-7201 namespace
  `sauce.storage.VenueRouter`; on Fixed Private and Shared Pots the Kitchen's Router, bound
  directly as before. `dispatcher()` is zero on a fixed Pot.
- **`setRouter(address)` reverts** `RouterUpgradeOnly()` for every caller on every new Pot.
  `upgradeRouter()` (owner or the Pot itself, never while a swap or flash leg is in flight) moves
  the venue to the Kitchen's current Router. Fixed and Shared Pots refuse it (`RouterFixed()`).
  There is no owner-chosen Router and no rollback.
- **A cook ends on an approved venue.** On a dynamic Private Pot, a `cook`, `cookSigned` or handler
  run must end with the venue it started with or the Kitchen's current Router; otherwise it reverts
  `UnapprovedRouter(router)`. One that ends on a new venue emits `RouterSet`, as `upgradeRouter()` and the constructor do.
- **A Router without the exact decline** (`UnknownSelector(0xffffffff)` for the bare probe) cannot
  be a dynamic Pot's venue: `Kitchen.setRouter` refuses it, minting a dynamic Pot on it fails,
  `upgradeRouter` refuses it, and a cook that ends on it reverts `RouterMissingDecline()` (about 400
  gas, only on a cook that ends on a new venue). The deploy rehearsal mints a dynamic Pot too, so
  such a Router stops a release before apply.
- **A Dispatcher with no code** cannot be a dynamic Pot's: the Pot constructor refuses it with the
  new error `Pot.DispatcherHasNoCode()`, as the Kitchen constructor already refuses one with
  `Kitchen.DispatcherHasNoCode()`. Both Pot refusals at mint reach a `deployPot` caller as
  `Kitchen.PotDeploymentFailed()`, not under their own names.
- **Identity.** The `Dispatcher` takes no constructor argument, so its content address does not
  depend on the Router. The Kitchen implementation takes the Dispatcher as its one constructor
  argument and exposes `dispatcher()`; its content address binds it, so the Dispatcher deploys
  first. The Pot constructor takes the Dispatcher too, and the Pot profile gains a `dispatcher`
  immutable. A different Dispatcher needs a new implementation, after which a repeat `deployPot`
  for an existing dynamic Pot reverts `OccupiedPotMismatch`; the Pot itself is unchanged.
- **Engine.** The Pot runtime changes, so this ships with the next engine release.

Pots minted earlier keep their code, and their `setRouter`. A Pot of an earlier
release that names the Dispatcher as its Router fails closed (`VenueRouterUnset()`).

## Unreleased: Pot handlers through a Dispatcher

A new `Dispatcher` contract is what every new dynamic Private Pot's fallback runs (see the entry above). It offers every call to the Router
first, then runs the sauce program the Pot's owner registered for the selector, through the Pot's own
`cook` with the Kitchen's fee ([Pot handlers](../../docs/pot-handlers.md)). No v1 exception is
claimed: the ABI changes are additive, and the failure-data change below is classed as compatible.

- **Additive:** the `Dispatcher` contract and ABI (`addHandler`, `handler`, `upgradeRouter`, a payable
  `fallback`, its events and errors), shipped in `abis.json`. On `Router`, a payable `fallback` and
  the `UnknownSelector(bytes4)` error. No `Router` or `IRouter` function changes.
- **Failure data:** through this Router, a selector that neither the Pot nor the Router declares,
  and calldata of one to three bytes, reverted with empty data. It now reverts
  `UnknownSelector(bytes4)`, on every Pot that runs this Router, fixed and Shared ones included.
- **Swaps:** each swap method and `flash` marks its leg in flight in the Pot's transient storage
  (`keccak256("SauceRouter.swapInFlight")`), and the Dispatcher refuses a handler while the mark is
  set (`SwapInFlight()`). Swap and flash results and their failure data are unchanged: the mark opens
  after each swap's own checks. Each leg pays for the mark in gas.
- **Persisted schema:** handlers live in the Pot's storage under the ERC-7201 namespace
  `sauce.storage.Dispatcher`, as `selector => { address code; uint256 feeCap; }`, each program in a
  code contract `0x00 ++ engine ++ program`. Handlers outlive a Router switch, so a later Dispatcher
  that reads this namespace must read it this way.
- **Argument layout:** a handler's program receives `program ++ abi.encode(caller, value, data) ++
  uint256(programLength)`. Programs written for it depend on this layout.
- **Identity:** the Router's content address moves. An engine that binds a fixed Router must be
  paired with this Router before fixed Private or Shared Pots are minted on it. How dynamic Private
  Pots reach the Dispatcher is the entry above. Deploying a release built from this tree moves the
  Kitchen's Router to the new Router; the Kitchen's Router is never the Dispatcher.
- **Release dependency:** the Dispatcher ships with the next compatible engine release. The deploy
  pipeline publishes and verifies the Dispatcher; the handler round trip runs on an installed pair
  always with a provenance-gated engine, and with a profile-gated engine only when its pin matches
  (a mismatch is recorded as skipped with both hashes). An engine that declares neither, or both,
  fails preflight.

## Unreleased: a flash program runs only on the engine that armed it

`Router.flash` now records `keccak256(keccak256(program), venue, engine)`, the engine being the one
the Pot reports in flight when `flash` is called, and the venue's callback compares the same triple
with the venue calling back and the engine in flight then. A callback reached while a cook on
another engine is in flight used to run the program on that engine; it now reverts
`CallbackMismatch()` before any engine is called.

- **Unchanged:** a plain swap (nothing armed), a flash whose callback arrives on the engine that
  armed it, and a callback with no engine in flight, which still reverts `CallbackNotRun()`.
- **Gas:** about 640 to 800 more per flash, for one `inFlightEngine()` read and one more word in
  each hash. A plain swap costs the same.
- **Identity:** the Router's creation code changes, so it deploys at a new content address and
  reaches only Pots that move to it. Kitchen and Pot bytecode, the Pot profile, storage layout and
  the ABI are unchanged.

## Unreleased: license headers

Kitchen, Pot, Router and the generated Pot profile library now name the Eco, Inc. Proprietary
License 1.1 in their SPDX headers, and the interface files that mirror third-party protocols point to
`THIRD_PARTY_NOTICES.md`. `KitchenProxy.sol` keeps the MIT license it was released under, as the
Kitchen repository notice at the end of `LICENSE.md` states. It is a plain ERC-1967 proxy, and its
file is byte-identical to `kitchen-evm-v1.5.0`, so it compiles to that release's creation and runtime
bytes and deployment checks are unchanged. A read-only sample of the installed proxy on 12 of the 19
deployed chains matched that runtime. The other chains were not re-checked. No published ABI or
storage layout changes, and no contract logic changes. The one known behavior difference is the
factory retry below. No released tag or artifact is rewritten:
`kitchen-evm-v1.5.0` and its `abis.json`, `pot-profile.json` and addresses stay exact. Source text
is part of each contract's compiler metadata, so the Pot and Router runtimes differ only in their
metadata hash. The Kitchen implementation embeds the Pot's creation code, and its generated
`PotProfile` library embeds the Pot runtime template hash (not the release's `profileHash`), so its
executable bytes change too. A release built from this tree therefore has new identities:

- **Router and Kitchen implementation.** New content addresses, as for any Router or implementation
  change.
- **Pot profile.** The release's `pot-profile.json` has a new `runtimeTemplateHash` and, derived from
  it, a new `profileHash`, though no Pot address moves. An engine that binds the Pot profile must be
  paired with the new one before Pots are minted on it. The Pot init-code hash that `potInitCodeHash()`
  exposes (the keccak of the Pot creation code) changes too; CREATE3 Pot address predictions for the
  same inputs do not, since they do not depend on the init code.
- **Factory retries under the 1.4.0/1.5.0 CREATE3 profile.** Kitchen 1.4.0 introduced that Pot
  profile and 1.5.0 kept it (`profileHash`
  `0x1ca6981b8c987e444f750b8c3c7224aee18696dfb2ceea3bbee2c086edbc9167`). After the Kitchen is
  upgraded to this implementation, a repeat `deployPot` or `deploySharedPot` for a Pot minted under
  that profile reverts `OccupiedPotMismatch` instead of returning it, because that Pot's runtime no
  longer hashes to the embedded template. The prediction for the same inputs, the Pot itself, its
  address and its Router are unchanged.
- **Solidity imports.** `IUniswapV4.sol` no longer declares `IUniversalRouter` or `V4Commands`.
  Source that imports either name from it no longer compiles. Nothing in this tree used them, no
  published ABI contains them, and its other declarations are unchanged.

## Unreleased: CREATE3 factory cutover

New EVM Pot creation and prediction use CREATE3 through the existing factory selectors.
This is a breaking address-semantic change, not a source-compatible replacement or a new
historical CREATE2 construction lane. `potInitCodeHash` remains introspection, not CREATE3
identity. `IKitchenDeployer.potParameters()` is removed: nothing calls it, since the new Pot constructor
takes explicit arguments.

Already deployed Pots retain ordinary new work with their original code, execution bindings and
Router policy. No default update, deprecation timer, automatic salt change or forced migration
follows. New services explicitly deploy, authenticate the paired code and identity, persist their
binding, then fund or sign. Stale clients and unresolved funded counterfactual addresses block rollout.

This change covers factory derivation only, not removal of other supported APIs.
The exceptions below are historical, not blanket permission for another minor-release exception.
Consult [Kitchen compatibility and retirement](../../docs/kitchen/compatibility.md) before API changes.

## Historical v1 exception: signed cooks and content-addressed Router

Kitchen 1.3.0 adds [signed cooks](../../docs/signed-cooks.md) and changes the Pot address family and
Router deployment identity. Existing Pots keep their original execution bindings. Other changes
are additive:

- **Pot address family.** The Pot's creation code changes, so `potInitCodeHash` and the address of
  every Pot minted after the upgrade move, and those Pots need the engine built for the new hash.
  Pots minted before it keep their addresses, their Router and their engine, and never answer
  `cookSigned`: their owners sign cooks for a Pot minted after the upgrade.
- **Historical execution compatibility.** The release's new engine refused already deployed Pots.
- **The Router's CREATE3 salt hashes its creation code** rather than `Router ‖ generation`.
  Its bytes do not change, but 1.3.0 is the first release to address it by content
  ([release address identity](../../docs/kitchen/release-addresses.md)), so it names a new address for the
  generation-4 Router. Read it from the release's `addresses.json`; `routerGeneration` in
  `.github/evm-deploy-identity.json` now serves only legacy reruns. No Pot address moves for it, since
  the Pot's creation code carries no Router, and an existing Pot keeps its Router until its owner
  calls `Pot.setRouter`.
- **Additive:** `cookSigned(address,bytes,uint256,uint256,uint256,address,bytes)` and
  `invalidateNonces(uint256,uint256)`; the `SignedCook` and `NoncesInvalidated` events; the
  `Expired`, `WrongSubmitter`, `BadSignature` and `NonceUsed` errors. `cook` keeps its selector and
  its behaviour, and the revert data of every existing error is unchanged.

The implementation address changes because Kitchen embeds the Pot's creation code. The proxy,
owner and fee remain. Apply the [compatibility policy](../../docs/kitchen/compatibility.md) before an upgrade.

## Historical v1 exception: Private and Shared Pots

This rollout changed the Pot address family and extended `potParameters()` by one return value.
Other ABI changes were additive:

- **Pot address family.** The Pot's creation code changes, so `potInitCodeHash` and the address of
  every Pot minted after the upgrade move, and those Pots need the engine built for the new hash.
  Older Pots retain their original addresses and bindings. The rollout added the `fixedRouter`
  immutable, allowed zero owners for Shared Pots, and added `eval(bytes)`.
- **Historical execution compatibility.** Old Pots keep their previous compatible engine.
- **`IKitchenDeployer.potParameters()`** returns `(owner, salt, routerFixed)`, one value more. It is
  the Pot's construction callback; a Kitchen implementation that mints this Pot must answer it.
- **Additive:** `Kitchen.deployPot(address,bytes32,bool)`, `predictPot(address,bytes32,bool)`,
  `deploySharedPot(bytes32)` and `predictSharedPot(bytes32)`; the Pot's `RouterFixed()` and
  `SharedRouterNotFixed()` errors. `deployPot(address,bytes32)` and `predictPot(address,bytes32)`
  keep their selectors and their CREATE2 salt formula. `Pot.gateSalt()` keeps its selector and its
  value for a Pot whose Router is not fixed, and is now a public immutable.

  `eval(bytes)` is additive on the Pot and reachable only from the engine of a cook in flight.

A Pot's `owner` may be zero (Shared: anyone cooks) only with a fixed Router, which the Pot's own
constructor enforces. Neither the Kitchen nor its owner can move a deployed Pot's Router.

`eval(bytes)` executes read-only in the Pot context. It accepts only the engine of the running cook.

Check each Kitchen's nonce before upgrading. A nonce of one or less means it has minted no Pot.

## Approved v1 exception: Router generation 4

Router generation 3 → 4 changes the Router and IRouter ABIs incompatibly. Before switching the
Kitchen's Router, migrate consumers as described in [the generation 4 guide](../../docs/router-gen4.md).

The exception covers exactly these changes:

- **Removed:** `swap(SwapParams)`, `swapMaverickV2Bounded`, every `quote*` and `simulate*` function,
  and the `SwapPoolType`, `SwapParams` and `QuoteParams` types.
- **Changed:** `swapV3`, `swapV4`, `swapInfinityCL` and `swapInfinityBin` take an unsigned `amountIn`
  and no payer, and return `(amountInUsed, amountOut)`.
- **Added:** `swapMaverickV2` and `flash`.

Pot, Kitchen and KitchenProxy bytecode and ABIs are unchanged. Existing Pots keep their Router
until their owner calls `Pot.setRouter`.

## Historical v1 exception: bounded Maverick swaps and the settable Router

Router generation 2 → 3 shipped alongside settable Routers for Pot and Kitchen. This rollout
changed the Pot address family and removed the Router constructor argument from Pot and Kitchen.
Other ABI changes were additive:

- **Pot address family.** The Pot's creation code changes, so `potInitCodeHash`
  and every future Pot address move once, and a Pot needs the engine built for the
  new hash. The Router is no longer hashed into that creation code, nor into the
  Kitchen implementation. The owner's `setRouter` changes the default for new Pots without
  moving the implementation or existing Pots. Existing movable Pots switch through their own `Pot.setRouter`.
- **Pot ABI**, additively: `router()` keeps its selector (`0xf887ea40`) and now
  reads the Pot's storage; the owner-gated `setRouter(address)`, its
  `RouterSet(address)` event, and the `RouterHasNoCode()` and `RouterUnset()`
  errors are added.
- **Constructor arguments**, the one removal. The Pot's constructor no longer takes
  the Router, and neither does the Kitchen implementation's, so both constructors
  leave the published `abis.json` with no inputs. This is not additive and it is
  load-bearing: a deployer still appending `cast abi-encode 'constructor(address)'`
  from the bundle sends 32 dead bytes, which for the Pot is a different CREATE2
  address. Read constructor arguments from the release's own ABI to distinguish the two eras.
- **Kitchen ABI**, additively: `setRouter(address)`, its `RouterSet(address)` event
  and `RouterHasNoCode()` error. `router()` keeps its name and now reads proxy
  storage. `IKitchenDeployer` declares `router()`.

Check that existing Pots will retain a supported deployment before upgrading. See
[the migration instructions](../../docs/maverick-bounded-swaps.md).

## General stability policy

Version 1.0.0 starts the stable compatibility policy documented in this package’s
release notes. The commitment covers the published Router, IRouter, Pot, Kitchen, and KitchenProxy ABIs and their CREATE3 address derivation contract. Incompatible ABI or address-family changes require a major version.

This declaration intentionally promotes the existing implementation to v1; it does
not change runtime behavior. Documented differences between EVM and SVM remain.
See [release address identity](../../docs/kitchen/release-addresses.md). The EVM Kitchen
implementation's address derives from its initcode from the release after 1.0.0 — so
a release that leaves the implementation's bytes unchanged, such as a Router-only
release, reuses the one already deployed — and from its version up to 1.0.0, whose
address is live and unchanged. Implementation addresses are not part of the
compatibility promise either way. The SVM Kitchen remains at its fixed program address.
