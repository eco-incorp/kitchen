# Pot handlers

A Private Pot can answer calls it was never written for. Its owner registers a program per
selector, and the [Router](../evm/src/Router.sol)'s `fallback` runs it. Examples are a messenger's
`handle(uint32,bytes32,bytes)` delivery, an owner-signed program a relayer submits, and a view
another contract asks, such as `isValidSignature` or an endpoint's path check. Beside the
handlers, the Pot answers ERC-165 natively for the interfaces its owner declares.

The interface is [`IHandlers`](../evm/src/interfaces/IHandlers.sol), shipped in `abis.json`
beside `IRouter`. Every function is called on the Pot.

## Dispatch

Empty calldata never reaches the Router: the Pot's `receive` takes it as a plain transfer. The
Pot's own functions answer first, then the Router's, then the Router's `fallback`. A real function
always wins, so a record for a Pot or Router selector never runs. The fallback answers in this
order:

| Calldata | Answer |
| --- | --- |
| one to three bytes | `UnknownSelector(msg.sig)` |
| one of the five `IHandlers` selectors | the native answer below |
| a selector with no record | `UnknownSelector(selector)` |
| a record on a Shared Pot | `SharedPot()` |
| a record on a Private Pot whose Router is fixed | `RouterFixed()` |
| a view record | the program's output, static and with no fee |
| a cook record | the program's output, through `cook` with the fee; `SwapInFlight()` while one of the Pot's swaps or flashes is in flight |

Each native answer and each mode ends the call on every path; none falls through to the record
lookup. `PotHandlers.t.sol` registers a fee-paying record for each of the five `IHandlers`
selectors and checks that none of them runs.

## `IHandlers`

| Function | Behavior |
| --- | --- |
| `setHandler(bytes4 selector, address engine, bytes program, bool readOnly)` | The owner or the Pot itself, on a Private Pot whose Router is not fixed. Refused on Shared (`SharedPot`) and fixed-Router (`RouterFixed`) Pots before the caller is checked. Deploys, by CREATE2 from the Pot with salt zero, a code contract whose runtime is `0x00 ++ engine ++ program`; the same engine and program share one. Writes the record and emits `HandlerSet`. An empty program clears the record. The engine must have code (`EngineHasNoCode`), the program must fit one contract (`ProgramTooLarge`, at most 24,555 bytes), and a failed CREATE2 reverts `HandlerNotDeployed`. |
| `handler(bytes4 selector)` | The record read back: `(engine, program, readOnly)`, or `(address(0), "", false)` when none was registered. A record whose code contract is missing or shorter than its header reverts `UnknownSelector`. |
| `runReadOnly(address caller, uint256 value, bytes data)` | The Pot itself only (`UnauthorizedCaller`), and only view records (`UnknownSelector` for a cook record). The fallback reaches it by STATICCALL. |
| `setInterface(bytes4 interfaceId, bool supported)` | On `setHandler`'s terms. Emits `InterfaceSet`. |
| `supportsInterface(bytes4 interfaceId)` | Answered natively, within ERC-165's 30,000-gas probe. True for `0x01ffc9a7` and declared ids on a Private Pot whose Router is not fixed; false for `0xffffffff`, undeclared ids, and every id on a Shared or fixed Pot. Never reverts on a Pot. |

A cooked program can register, as it can call `Pot.setRouter`. The bare Router, at its own
address, has no `owner()`, so every registration there reverts.

**Value.** The ABI marks `setHandler`, `setInterface` and `runReadOnly` non-payable and `handler` and
`supportsInterface` view, so ABI-driven clients send no value and may STATICCALL the two views.
On-chain, all five reach the Pot's payable `fallback` and the Router's payable `fallback`, and none
checks `msg.value`: a raw call that sends value succeeds, and the value stays in the Pot's balance.
Send none. The Router keeps this as ported; it is not a refund or payment path.

## Records

Records live in the Pot's storage, not the Router's, under ERC-7201 namespaces:

- `sauce.storage.Handlers`: `selector => { address bytecode; bool isView; }`, one word. The engine
  lives in the code contract's header.
- `sauce.storage.Interfaces`: `interfaceId => bool`.

They outlive a Router switch: a Pot that switches away keeps them unrun, and switching back runs them
again. A later Router that reads these namespaces must read them this way.

## Modes

The record alone chooses the mode, never the caller.

| | Cook | View (`readOnly`) |
| --- | --- | --- |
| Path | the Router calls `cook(engine, program ++ abi.encode(msg.sender, msg.value, msg.data))` on the Pot itself, with the Pot's whole balance as value | the Router STATICCALLs the Pot's `runReadOnly(msg.sender, msg.value, msg.data)`, which delegatecalls the engine with `program ++ abi.encode(caller, value, data)` |
| Fee | `cook`'s own: the Kitchen's current fee, taken from the Pot's balance; `FeeNotPaid(fee, balance)` when short | none; value sent with the call stays in the Pot |
| Writes | yes | no: every frame from the STATICCALL down is static |
| While a swap or flash is in flight | refused, `SwapInFlight()` | answered |
| The engine's caller and value | the Pot, and the Pot's whole balance | the Pot, and zero |
| Return | the engine's output, raw | the engine's output, raw |

A program reads who called and what they sent from the appended `abi.encode(caller, value, data)`,
where `data` is the whole calldata, selector included.

A view cannot run as an EVAL: `Pot.eval` answers only the engine a `cook` armed, and a static caller
can neither arm one nor pay for a cook. The view delegatecalls the engine directly inside the
Router's STATICCALL, so an EVAL inside a view handler works only when the Pot is reached from inside
a cook.

## The fee

A cook-mode handler pays the Kitchen's fee as it stands when the call arrives, out of the Pot's whole
balance. The record carries no ceiling. Each successful trigger costs the Pot one fee, whoever sends
it; a program that refuses its caller reverts, and the fee with it.

Elsewhere a fee takes at most what its payer chose: an owner's `msg.value`, a `cookSigned`'s
`maxExecutionFee`, a Shared caller's value. A cook-mode handler hands `cook` the Pot's whole balance,
so the Kitchen's fee setter can take up to that balance per successful run. A handler can check the
fall in the Pot's native balance since the Router handed `cook` its balance. That bounds the net
decrease, not the gross fee: native value arriving while the fee is paid offsets it.

## Security

- **Only a Private Pot whose Router is not fixed holds handlers or interfaces.** A Shared Pot runs
  anyone's programs, and a Private Pot fixes its Router for an owner who cooks programs other people
  wrote. On either, a program could write a record directly, and the record would run again for
  whoever calls its selector. So registration is refused there, a record found there is refused in
  either mode, and `supportsInterface` answers false. The Router reads the Pot's kind from its
  immutables: `gateSalt() == keccak256(abi.encode(owner(), userSalt()))` and a nonzero owner. It never
  reads the Router slot, which a program cooked on a fixed Pot could write.
- **Handlers must authenticate their caller.** Anyone can send the Pot any calldata, and the Router
  authenticates nobody. A messenger handler checks the messenger and that the origin sender is this
  Pot. A signature handler checks a signature bound to this Pot and chain, a deadline and a nonce or
  salt. A handler that delegates a carried program hands it the Pot's full authority in the same
  cook, so it authenticates first.
- **A handler's `data` is untrusted input**, the first a third party writes into a program the owner
  registered on a Pot holding the owner's funds. `caller` and `value` are authentic but anyone's.
- **An ERC-1271 handler must check a signature bound to this Pot.** A check over the raw hash lets
  any signature the owner's key makes for another account act for this Pot.
- **Register a selector that callers STATICCALL as a view.** A cook writes, so a STATICCALL that
  reaches a cook record halts in a static frame and consumes the gas it forwarded. The same holds
  for a view that tries to write.
- **`runReadOnly` runs only views**, so not even the Pot's own code can run a cook record without
  the fee. Called directly by code already running as the Pot, it is not forced static; only the
  fallback's STATICCALL makes it static.
- **`Pot.setRouter`'s argument still holds.** No outside caller makes the Pot call itself with a
  selector of the caller's choosing. The fallback's self-calls have fixed selectors: `cook` with the
  registered program, `runReadOnly`, and the views `owner`, `userSalt` and `gateSalt`. A handler that
  forwards arbitrary self-calls would hand `cook` and `setRouter` to its callers.

### Swaps in flight

Each swap method and `flash` marks its leg in the Pot's transient storage from after its own checks
until its venue returns, and the fallback refuses a cook record while the mark is set. A leg keeps
its venue, what it may pay, what it paid and an armed flash program in transient storage until the
venue returns. A handler that swaps writes the same slots, and anything the leg calls (the venue, a
hook, a token, the flash program) can reach one. While the venue's callback is still pending, such
a handler could close the venue's callback gate or run a flash's program on another engine.

- The mark is saved and restored, so a flash program's own legs still run and the outer leg stays
  marked after them. A leg that returns or reverts leaves none.
- A view handler is answered mid-leg: it is static and can neither open a leg nor disturb one.
- A swap of nothing, `AmountInTooLarge` and `EmptyProgram` answer as before: the mark opens after
  those checks.
- A cook record reached from inside a cook, outside a leg, is a nested cook. `cook` restores the
  in-flight engine afterward.
- A caller that propagates the refusal reverts its swap. A handler that must answer a callback, such
  as a lender's `onFlashLoan`, is the outer layer, with any Router flash inside it.

The mark is not a reentrancy lock: the Pot's own `cook` and `cookSigned` never meet it.

## Compatibility

Handlers change no Pot or Kitchen byte. `Pot.sol`, `Kitchen.sol` and `IKitchenDeployer.sol` are
unchanged, so no Pot address, Pot profile or Kitchen implementation moves. The Router's content
address moves, as for any Router change.

**Handler support belongs to a Router release, not to generation 4.** Generation-4 Routers released
before this change have no `fallback`: there, an `IHandlers` call or an unknown selector reverts with
empty data. Identify a Pot's support by `pot.router()` against the `addresses.json` of a release that
includes it.

- **Dynamic Private Pots**, the only kind that holds handlers, move to this Router only through their
  owner's `Pot.setRouter`. The local suites exercise it with the Pot built from this tree. A Pot
  minted by an earlier Kitchen release runs other Pot code; no test here qualifies that code with
  this Router's released bytes. Qualify the exact pair before such an owner opts in. A cook-mode
  handler names its engine, which must accept the Pot.
- **Fixed Private and Shared Pots** keep the Router they were minted with and never hold handlers.
  Pots minted after the Kitchen's `setRouter` to this Router need an engine that accepts it wherever
  the engine binds a fixed Router; qualify that pair before switching the Kitchen's default.
- **Failure data** changes for callers that relied on it: an unknown selector reverts
  `UnknownSelector(selector)` instead of empty data, and `supportsInterface` answers instead of
  reverting. See [EVM stability](../evm/src/STABILITY.md).

**Running the factory again after the Kitchen's Router changes moves no Pot.** For an existing
dynamic Private Pot, `deployPot(owner, salt)` returns the same Pot, still on its own Router and
records (`test_aRepeatDeployAfterARouterChangeMovesNoPot`). For an existing fixed Private or Shared
Pot, `deployPot(owner, salt, true)` and `deploySharedPot(salt)` revert `OccupiedPotMismatch`, because
the Pot's fixed Router is no longer the Kitchen's, and the Pot is unchanged
(`SharedPot.t.sol`'s `test_aNewFixedRouterProfileDoesNotRelabelOccupiedPots`,
`KitchenCreate3.t.sol`'s `test_fixedRouterOccupantIsNotReturnedAsCurrentProfileAfterRouterChange`).
A new salt mints a Pot on the new Router.

Apply the [compatibility policy](kitchen/compatibility.md) before switching a Kitchen's Router.

## Local tests

From `evm`, `forge test --match-path 'test/kitchen/PotHandlers*.t.sol'` runs the handler suites
through a real Kitchen, Pot and Router, with the stand-in engine:

- `PotHandlers.t.sol`: dispatch, both modes, the fee, registration and its refusals, value sent to
  the `IHandlers` functions, ERC-165, fixed and Shared Pots holding planted records, the V3 swap
  mark, nested cooks, Router switches and a repeat factory deploy.
- `PotHandlersInFlight.t.sol`: the swap mark on Maverick V2, Uniswap V4, and PancakeSwap Infinity CL
  and Bin legs, and a nested leg putting back the outer leg's mark.

They qualify this Router with this tree's Pot and Kitchen under local mocks. A deployed or legacy
pair still needs the [deploy-time compatibility check](kitchen/compatibility.md#deploy-time-compatibility).
