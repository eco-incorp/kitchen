# kitchen-evm v1 stability declaration

## Pending v1 exception (patch release): Kitchen-approved Pot Router upgrades

This change breaks the Pot ABI and behavior of new Pots, and ships in a patch release as a
declared exception. A new Pot runs only Routers the Kitchen approves. The exception needs explicit approval before release, and covers
exactly these changes, for Pots minted by an implementation built from this tree:

- **`setRouter(address)` reverts** `RouterUpgradeOnly()` for every caller on every new Pot. A
  client that calls it to move a Pot must call `upgradeRouter()` instead, which adopts the Kitchen's
  current Router (owner or the Pot itself; `RouterFixed()` on fixed Private and Shared Pots;
  `RouterHasNoCode()` for a Kitchen Router without code). An unchanged Router writes and emits
  nothing.
- **No owner-chosen Router, and no rollback.** A Pot can no longer return to the Router it started
  on, or to any Router, unless the Kitchen names it again.
- **A cook ends on an approved Router.** On a dynamic Private Pot, a `cook` or `cookSigned` must end
  with the Router it started with or the Kitchen's current Router; otherwise it reverts
  `UnapprovedRouter(router)`. A cook that ends on a new Router emits `RouterSet`. A cook on a
  dynamic Pot reads the Router before and after: about 2,300 more gas when
  the cook touches nothing else, about 350 when it also swaps. Only a changed Router calls the
  Kitchen. This check adds 307 bytes to the Pot runtime (about 61,400 more gas to mint any Pot);
  the whole change adds 731 bytes over 1.5.0 (about 146,200 gas).
- **Pot runtime.** The Pot runtime changes, so the previously released engine does not run these
  Pots. New Pots need the paired engine patch release, which ships first.
- **Repeat deployment of an earlier Pot.** After the Kitchen proxy is upgraded to this
  implementation, `deployPot` or `deploySharedPot` for an owner and salt whose Pot an earlier
  implementation minted reverts `OccupiedPotMismatch()`. `predictPot` and `predictSharedPot` still
  answer that Pot's address. Callers check for code at the predicted address before deploying.

Already deployed Pots keep their code, and their `setRouter`: this change does not
reach them. The Router, the Kitchen proxy, storage layout and CREATE3 address derivation are
unchanged.

| Pot | `setRouter(address)` | `upgradeRouter()` | `cook`, `cookSigned` | Engine |
| --- | --- | --- | --- | --- |
| Earlier dynamic Private | Owner or the Pot moves it to any Router with code (unchanged) | Not a Pot function | Unchanged | The engine it runs today |
| Earlier fixed Private, Shared | `RouterFixed()` (unchanged) | Not a Pot function | Unchanged | The engine it runs today |
| New dynamic Private | `RouterUpgradeOnly()` | Owner or the Pot adopts `Kitchen.router()`; no-op when unchanged | Must end on the starting Router or the Kitchen's current Router, else `UnapprovedRouter(router)` | The paired engine patch release |
| New fixed Private, Shared | `RouterUpgradeOnly()` | `RouterFixed()` | Unchanged | The paired engine patch release |

Clients that send `setRouter` to move a Pot keep working for earlier Pots and must send
`upgradeRouter()` for new dynamic Pots; a call batch that starts with `setRouter` on a new Pot
reverts. That migration ships with the paired release.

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
