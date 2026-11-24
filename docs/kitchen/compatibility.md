# Kitchen compatibility and retirement

ABI and IDL, signed data, storage layout and account derivation are independent contracts. A version bump does not preserve any of them. Apply [EVM stability](../../evm/src/STABILITY.md) and [Solana stability](../../svm/programs/kitchen/STABILITY.md).

## Decide before changing behavior

1. Select every applicable scenario below. Inventory callers and persisted state before choosing retain, replace, migrate, or remove.
2. Record retained behavior and executable regression evidence against the actual old and new artifacts. A source-text assertion, unchanged selector, or passing new-client test is not compatibility proof.
3. Specify replacement, opt-in migration, deprecation signal, approvals, release gates, and removal evidence. Unknown inventory or missing proof blocks the affected release/removal, not investigation.
4. Record the scenario and proof in the future PR: artifact/commit pins, inventory scope and gaps, tests/results, operator decisions, and remaining gates. This guide does not authorize a PR, release, deployment, live inventory, or transaction.

## Inventory and proof

Inventory deployed and predicted Pots separately, including code identity, owner, salt, kind and Router policy. Include direct callers, pinned SDKs and offline automation. Inventory funds, allowances, signed messages and queued or retry work. An idle service can still hold funds and authorizations.

| Change | Required evidence |
| --- | --- |
| Additive ABI/IDL or compatible fix | Old client calls retain dispatch, authorization, return, error and event behavior. Include malformed inputs and failures. |
| Broken signature, semantics or layout | Inventory each affected caller, persisted field and signed payload. Prove retained behavior against old state and simulate the upgrade and rollback. |
| Replacement or removal | Separate opt-in from default changes. Keep the old path available for ordinary new work until all affected bindings and obligations are resolved. |
| Router or callback | Test authorization, value context, one-use callbacks, continuation, fee limits and caps. Existing fixed and Shared Pots retain their Router. |
| Solana instructions or account ownership | Pin old and new artifacts. Test discriminators, account order and privileges, PDA seeds, fees, buffers, signed work and ownership. A different execution program cannot write old program-owned Pots. |

## CREATE3 cutover boundary

The approved design keeps Kitchen's stable EVM proxy address and existing factory signatures. New creation/prediction uses the fixed Solady CREATE3 proxy deployed under Kitchen; no family/version/registry selector is added. Historical CREATE2 predictions are not a supported future factory option.

CREATE3 prediction does not authenticate code, select a historical constructor, or upgrade an occupied address. The same salt has one target; an incompatible occupant requires an explicit user-selected fresh salt, never automatic salt increment or replacement. `potInitCodeHash` is introspection, not a CREATE3 address input.

Factory reuse deliberately revalidates the current code/owner/Router profile, including on idempotent calls.
An occupied address alone is not identity proof. Reduce implementation overhead without removing those checks.

An existing Pot proxy without its nonce-one Pot permanently exhausts that CREATE3 identity; the factory
reports `PotNamespaceExhausted` rather than deploying a different child. An advertised but undeployed Shared
address is not a reserved identity.
Funds sent to an exhausted address are not recoverable through this factory. Use an explicitly
selected fresh salt after reviewing any funds or authorizations at the original address. Verify code
after the deployment transaction before persisting or funding a new service.

Existing Pots keep their code, addresses, storage and chosen execution bindings. Their engines remain caller-selected; upgrading Kitchen does not rewrite an existing Pot's methods. Use `predictPot` or `predictSharedPot` for new addresses. No active factory path deploys historical CREATE2 predictions. Reconcile funds, signatures and allowances at those predictions before the switch. `potParameters()` is gone; the Pot constructor takes explicit arguments. `pot-profile.json` publishes `potProxyInitCodeHash`.

Verify the deployment transaction and active Kitchen implementation, not just the numerical prediction or a getter. Persist the result before funding or signing. Canary only opted-in new services and verify rollback against deployed CREATE3 profiles and existing work. Rollback cannot reverse state, transfers or signatures. Nothing about this EVM cutover changes the Solana Kitchen.

Use the [cutover inventory](../kitchen-cutover-inventory.md) to reconcile exposure. Local fixtures do not prove a live inventory is empty or authorize any deploy.

## Released-pair rollout

For an installed Kitchen switching to a new engine, prepare the exact candidate pair first.
Deploy or verify the compatible engine before upgrading the Kitchen or switching its Router.
Then verify the installed pair. A compatible engine that already passes candidate qualification
does not need to be deployed again for a Kitchen-only change.

Pin both releases and verify their manifest digests. EVM requires a successful candidate factory
cook for an upgrade or Router switch. Solana checks the installed engine's authority, identity and
cluster variant, and requires the exact-artifact candidate rehearsal before replacing Kitchen
bytes. Verify both inline and staged cooks after installation. A missing or failed check blocks
the next step; a candidate rehearsal is not proof that the installed pair works.

On a new network, bootstrap Kitchen before installing the first engine. Without an engine, EVM
allows only first bootstrap or finishing it with the same implementation and a zero Router.
Solana allows only bootstrap or identical-byte fee repair. Neither exception records a verified
pair.
