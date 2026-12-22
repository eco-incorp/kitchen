# Signed cook specification

## Purpose

Source-derived EVM baseline at `eco-incorp/kitchen@45fbedaf6263955a556542ab06c5886c83e4190f`. This is not a new PRD, audit certification, SVM coverage or deployed compatibility receipt. Test links identify existing suites, not executed results.

## Requirements

### Requirement: kitchen.cook.R001 | Bind signed execution

A signed cook SHALL require an owned Pot, a valid owner signature and an unexpired deadline. It SHALL bind engine, program hash, call value, maximum execution fee, nonce, deadline and submitter in its digest and use the chain-adjusted domain.

#### Scenario: Restricted submitter differs

- **WHEN** the signed submitter is nonzero and differs from the caller
- **THEN** the cook is rejected with `WrongSubmitter` before execution.

#### Scenario: Expired signature

- **WHEN** the timestamp exceeds the signed deadline
- **THEN** the cook is rejected with `Expired`.

### Requirement: kitchen.cook.R002 | Spend nonce before execution atomically

A signed cook SHALL reject an already spent nonce and spend its nonce before invoking the engine. A reverted whole call SHALL roll back the nonce spend with its execution effects. This does not promise protection against arbitrary owner-authorized programs rewriting Pot storage; that trust boundary remains explicit in the source.

#### Scenario: Reentrant replay during execution

- **WHEN** the same signed nonce is submitted after its spend within the executing call
- **THEN** nonce validation rejects that replay.

### Requirement: kitchen.cook.R003 | Keep the fixed Router immutable on Pots without a Dispatcher

On Pots minted by a Kitchen without a Dispatcher, `setRouter` SHALL reject a fixed Pot before owner-or-self authorization and SHALL otherwise require owner-or-self authorization and a Router address with code. On the kitchen-evm 1.5.x line from 1.5.1 onward, that address SHALL also be the Kitchen's current Router.

#### Scenario: Fixed Router setter call

- **WHEN** any caller invokes `setRouter` on a fixed Pot minted by a Kitchen without a Dispatcher
- **THEN** it rejects with `RouterFixed`.

### Requirement: kitchen.cook.R004 | Adopt only the Kitchen's Router on Dispatcher-generation Pots

Every Pot of this generation SHALL reject `setRouter(address)` with `RouterUpgradeOnly`. A dynamic Private Pot SHALL change venue only to the Kitchen's current Router, through `upgradeRouter()` called by the owner or Pot itself, or through a cook that ends on that Router. Fixed Private and Shared Pots SHALL retain their original Router.

#### Scenario: Router change

- **WHEN** the Kitchen changes its Router
- **THEN** existing Pots keep their Router until a dynamic Private Pot adopts the new Router through an allowed path; fixed Private and Shared Pots cannot adopt it.

## Source and test evidence

| Requirement | Source at pinned revision | Existing suites |
| --- | --- | --- |
| R001 | `evm/src/Pot.sol:333-373` | `evm/test/kitchen/PotSignedCook.t.sol` |
| R002 | `evm/src/Pot.sol:314-330,374-381` | `evm/test/kitchen/PotSignedCook.t.sol` |
| R003 | `evm/src/Pot.sol:419-430` | `evm/test/kitchen/SharedPot.t.sol` |
| R004 | Dispatcher generation: `evm/src/Pot.sol` (`setRouter`, `upgradeRouter`, `_cook`) | `evm/test/kitchen/PotRouter.t.sol` |

## Review boundary

Link accepted product IDs for changes; team and independent-agent technical-spec review precedes implementation-spec review, which precedes development. Keep source paths, compiler settings and generated Pot profiles unchanged unless that compatibility impact is expressly in scope. Forge coverage measures EVM only; SVM Rust, scripts, fork-case execution coverage and live counterpart qualification remain separate.
