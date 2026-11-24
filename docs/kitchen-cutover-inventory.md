# Kitchen CREATE3 cutover inventory

New EVM Pot creation and prediction use CREATE3 rather than CREATE2, while retaining the factory ABI. An old SDK can still call a retained selector or fund an obsolete offline prediction. Selector compatibility is not a funds-safety gate.

`.github/scripts/kitchen-cutover-inventory.mjs` checks an **offline JSON inventory model**. It has no RPC, signing, deployment, address derivation, remediation, or publication path. It reads one local file and writes a JSON report to stdout. It does not fetch evidence references, verify their digests against source files, authenticate approvers, discover omitted consumers, or establish live completeness. No live inventory has been performed by adding this tool.

## Run locally

Requires Node.js 18 or newer; no packages, credentials, or environment variables are needed.

```sh
node .github/scripts/kitchen-cutover-inventory.mjs /absolute/private/path/inventory.json
```

Exactly one file argument is accepted. Exit `0` means the supplied model has no blockers. Exit `1` means invalid input, missing evidence, incomplete collection, or an unsafe/unresolved assertion. The report contains:

- `modelValid`: JSON/schema validity only. A valid schema can still have evidence or safety blockers.
- `inventoryModelSafe`: no model blockers, **not** permission to cut over.
- `liveCompletenessVerified: false` and `rolloutReady: false`: always false, including exit `0`.
- `counts`: declared chains, services, callers, and counterfactuals.
- `blockers`: `{ code, path, message }` records. Paths point into the input; every listed issue blocks this model.

Blocker codes are `INPUT`, `SCHEMA`, `EVIDENCE`, `INCOMPLETE`, `APPROVAL`, `BINDING_CHANGED`, `MISSING_POT`, `IDENTITY_CONFLICT`, `STALE_CALLER`, `UNKNOWN_EXPOSURE`, and `UNRESOLVED_EXPOSURE`. Parse, usage, and file-read errors also produce JSON on stdout and exit `1`.

Behavior tests, for the parent/integrator to run separately:

```sh
node --test test/kitchen-cutover-inventory.test.cjs
```

The only accepted sample is the deterministic synthetic fixture in that test. Its addresses, zero-exposure assertions, and approvals are invented test data, not chain observations. Do not copy them into an operational inventory. No production inventory or presumed-zero balances are shipped.

## Input schema version 1

All fields below are required unless explicitly marked optional. Unknown fields fail closed, including misspelled fields. Arrays may be empty only where stated. IDs are case-sensitive, nonempty strings; service, caller, and counterfactual IDs must be unique across all three lists. Evidence IDs have their own unique namespace.

| Root field | Value |
| --- | --- |
| `schemaVersion` | Number `1` |
| `environment` | Named inventory environment, not an inferred default |
| `evidence` | Nonempty array of provenance records |
| `chains` | Nonempty array of chain snapshots; one Kitchen scope per chain |
| `completeness` | Named manual completeness attestation |
| `coverage` | Exactly one row for every required category on every declared chain |
| `services` | Existing deployed service bindings; empty only with evidenced complete collection |
| `callers` | Direct/indirect factory consumers and existing-Pot-only clients; same empty-list rule |
| `counterfactuals` | Known old CREATE2 undeployed predictions; same empty-list rule |

Use canonical decimal **strings** for `chainId` and `blockNumber`, never JSON floating-point numbers. Chain IDs are positive; block zero is permitted. EVM addresses are `0x` plus 40 hex digits; hashes are `0x` plus 64 hex digits. SHA-256 digests use 64 lowercase hex digits without `0x`. Timestamps use valid UTC ISO format `YYYY-MM-DDTHH:mm:ssZ` or `YYYY-MM-DDTHH:mm:ss.sssZ`. Blank strings and the exact placeholders `unknown`, `tbd`, `todo`, and `unverified` are not identity/provenance values.

### Provenance, scope, and completeness

An evidence record has `id`, `source`, `sha256`, `collectedBy`, `collectedAt`, and `scope`. `source` identifies the retained local export, query record, approved manifest, or review decision. It is a label/reference, never executed or fetched. `sha256` binds the retained source bytes; the reviewer must independently check it. `scope` must describe environment, chain/block or source revision, query bounds, entities, and exclusions relevant to that source. Store credentials and sensitive work payloads outside the inventory; reference access-controlled exports instead.

Every `evidence` or `resolutionEvidence` field in other records is a nonempty array of distinct evidence IDs. A missing list, empty list, dangling ID, or duplicate reference blocks the model. A valid-looking digest or a named person is not cryptographic proof of truth or authority.

Evidence exports and WASM artifacts must be nonempty: zero placeholders and the SHA-256 digest of empty content are refused. This rejects missing artifacts, not forged provenance; source verification remains manual.

A chain snapshot has `chainId`, `kitchen`, `blockNumber`, `blockHash`, and `evidence`. Record the stable Kitchen proxy, not a helper, implementation, or external deployment factory. Evidence must establish snapshot consistency and finality under that chain's approved policy.

`completeness` has `status`, `by`, `at`, `evidence`, and `blindSpots`. To clear model blockers, `status` must be `attested`, the named reviewer must supply a timestamp and evidence, and `blindSpots` must be an empty array. Record unresolved limitations as strings in `blindSpots`; do not remove them merely to get exit `0`. The attestation must cover the intended environment and all required chains and sources, not merely whatever rows happened to be entered. An omitted chain cannot be discovered by this offline tool.

Each coverage row has `chainId`, `category`, `status`, and `evidence`. `status` must be `complete`; partial, unknown, omitted, or duplicate rows block the model. Required categories on **each** chain:

```text
services direct-callers counterfactuals native erc20 allowances deployments
signed queued inflight retry withdraw refund artifacts
```

A complete empty category needs affirmative collection evidence, including searched sources and bounds. Absence of a row, token list, log event, queue item, or discovered address does not prove zero exposure. Evidence from a prior snapshot cannot establish absence of later work.

### Existing services and artifact bindings

A service record has `id`, `chainId`, `pot`, `owner`, `salt`, `kind`, `status`, `binding`, `baseline`, and `evidence`. `status` must be `deployed`; any missing or unknown expected deployment blocks the model. `kind` is `private-dynamic`, `private-fixed`, or `shared`. Only `shared` has zero owner. Salt is the original user salt, not a derived replacement.

The service's Pot must differ from that chain's Kitchen, even when its approved baseline repeats the same address.

`binding` contains:

| Fields | Meaning |
| --- | --- |
| `release`, `compiler`, `wasmSha256`, `isa` | Explicit release/compiler/WASM/ISA pairing, including archived artifacts |
| `engine`, `engineCodeHash` | Pinned engine address and authenticated deployed runtime hash |
| `router`, `routerCodeHash`, `routerPolicy` | Current explicitly approved Router binding and runtime hash; policy `dynamic` only for `private-dynamic`, otherwise `fixed` |
| `potCodeHash`, `profile`, `wire`, `storage` | Authenticated Pot runtime and bytecode/profile, wire, and storage compatibility identities |

Deployed engine, Router and Pot code hashes must be neither zero nor `keccak256("")`.
The validator rejects both in observed and baseline bindings; they cannot establish deployed code.
This format check still does not authenticate the hash against a chain or retained artifact.

`baseline` has `chainId`, `pot`, `owner`, `salt`, `kind`, `binding`, and its own `evidence`. This is the approved persisted pre-cutover service binding, established from independent configuration/artifact history, not copied from a candidate default. Observed service identity and binding must equal it. The verifier compares these fields exactly, including hex casing; retain consistent representations. Different services may share a deployed Pot only with identical identity and binding. No undeployed prediction may overlap a deployed Pot or another prediction, even under an alias ID or different address casing.

Keep existing deployed Pots, engines, Router policy, compiler/WASM, and artifacts available for ordinary **new work** as well as pending work. Updating an SDK or factory default must not rebind a service. Missing code or an ambiguous artifact identity is a blocker, never a reason to derive, auto-deploy, change salt, select a new engine, or rewrite the baseline. This tool intentionally does not approve a service migration or dynamically changed Router: establish any separately authorized explicit change before creating a new truthful baseline.

### Direct callers, SDKs, and automation

A caller has `id`, `chainId`, `classification`, `resolution`, `serviceIds`, and `evidence`. `serviceIds` references declared services on the same chain; it may be empty for standalone factory consumers.

- `stale-create2`: a consumer discovered using old prediction/deployment semantics or an old-engine new-Pot path. Retain this classification after remediation to preserve the audit trail. `resolution` must be `paused` or `updated`. Both require `resolutionEvidence` and `approval`.
- `create3`: already qualified for the paired CREATE3 path. `resolution` is `unchanged`; evidence must identify the exact SDK/compiler/engine build and deploy-before-fund behavior.
- `existing-pot-only`: only uses persisted deployed bindings, not factory prediction or implicit deployment. `resolution` is `unchanged` and at least one known `serviceId` is required. Existing old-Pot activity is not a stale caller merely because its engine is old.

`resolutionEvidence` and `approval` are optional for the latter two classifications, but validated if supplied. Unknown/unclassified consumers block the schema. A stale caller's pause proof must identify all enabled instances, schedules, retries, queue producers, operator scripts, and funding/signing paths; a paused UI alone is insufficient. Update proof must pin the deployed consumer revision, show removal of CREATE2/implicit deployment paths, pair the approved artifacts, and demonstrate pre-funding authentication and stale queued-work handling under a separately authorized test plan. A planned edit or communication alone is not proof of either state.

### CREATE2 counterfactual exposures

A counterfactual has `id`, `chainId`, `address`, `owner`, `salt`, `kind`, `scheme`, `status`, `evidence`, `dependencies`, and `resolution`. `scheme` is `create2`; `status` is `undeployed`. Its Kitchen is the declared chain snapshot's Kitchen. Evidence must retain the original derivation/artifact inputs and prove the address has no deployed code at the snapshot. The verifier neither derives nor materializes it.

`dependencies` must contain **all ten** keys: `native`, `erc20`, `allowances`, `deployments`, `signed`, `queued`, `inflight`, `retry`, `withdraw`, and `refund`. Each value has exactly `state` and `evidence`. State is `none`, `present`, or `unknown`. `unknown` always blocks, even with a recovery approval. Evidence for `present` must retain quantities, assets, allowance owner/spender/direction, work identifiers, counterparties, signature domains, nonces, and recovery conditions as relevant. This intentionally uses evidence-backed exposure classifications rather than summing unlike assets or pretending a universal on-chain token/allowance scan exists.

`resolution` has `type`, `evidence`, and optional `approval`:

- `no-exposure`: allowed only if every dependency is evidenced `none`.
- `resolved`: requires proof that every identified exposure was resolved under separate authorization and a scoped manual approval. Preserve historical `present` classifications and link the completion records; do not erase the original exposure.
- `approved-recovery`: requires an explicitly reviewed recovery plan and scoped manual approval for all identified exposure. This records an accepted manual resolution path, not execution, recovery success, or permission for the tool to move funds.

An `approval` has `by`, `at`, `decision`, `scope`, and `evidence`. `decision` must be `approved`, and `scope` must equal the caller/counterfactual record ID. Its retained signed/reviewed source must identify the authorized reviewer, complete exposure set, chosen disposition, conditions, operational owner, and why withdrawal/refund/retry rights remain safe. Approvals do not waive unknown or missing evidence. No automatic cancellation, forfeiture, expiry, drain, withdrawal, refund, or deployment follows from an inventory entry. No deadline or default disposition is implied.

## Future read-only collection: separate authorization required

**Do not execute collection under this local implementation assignment.** Before a future collection, obtain explicit authorization naming the environment, chains/Kitchen addresses, read-only endpoints/accounts, source systems, confidentiality destination, snapshot/finality policy, and query bounds. Resolve access and archive/history availability before calling anything. No signer, private key, transaction submission, workflow dispatch, deployment, secret export, or remediation permission is part of read-only collection.

1. **Establish the universe.** Obtain authoritative service/configuration inventories and their owners, all current and historical consumer repositories/builds, SDK distributions, operator scripts, CI/deployment automations, schedules, queue producers/consumers, retry/dead-letter stores, and signing/funding systems. Include dormant and direct factory callers, not only active solver configuration. Reconcile these independent source lists; document gaps rather than claiming global discovery from contract events.
2. **Pin snapshots and provenance.** Under the approved read-only access, record `eth_chainId`, block number/hash/finality, Kitchen proxy and implementation identity, and approved manifests/configuration revisions. Export source query parameters, time/block ranges, pagination completion, collector, timestamp, and digest. Historical state requires an authorized archive endpoint. Align off-chain exports to the snapshot or explain and reconcile intervening changes.
3. **Check deployed services.** Read `eth_getCode` and approved identity getters/storage for each persisted Pot, engine, and Router at the pinned block. Match known runtime hashes and the archived release/compiler/WASM/ISA/profile/wire/storage artifacts against the approved baseline. Confirm original chain/Kitchen/owner/salt/kind and Router policy. Save evidence of artifact availability and ordinary old-service operation in the separate compatibility test record. A numerical prediction or getter shell is not code authentication.
4. **Enumerate counterfactuals from real intent sources.** Export historical predictions and salts/artifacts from configuration, API records, funding instructions, deployment requests, signatures, and queued jobs. Use their historical derivation inputs in an independently reviewed offline calculation; do not infer old addresses from a new default. Check code absence and native balance with pinned-block read-only calls. Query token balances only for the evidenced asset universe and query both incoming and outgoing allowance relationships for known owner/token/spender tuples. Reconcile token transfer/approval logs over explicitly complete ranges and token registries/accounting sources; logs alone do not enumerate arbitrary tokens, nonstandard contracts, or all allowances. Unknown asset/spender/history coverage blocks completeness.
5. **Reconcile work exposure.** Export signed payload metadata and domain/chain/address/nonce bindings without private keys. Inspect deployment queues, normal/retry/dead-letter queues, in-flight transaction records and receipts/pending status, and withdraw/refund obligations. Follow references across source systems. Unknown broadcasts and pending work stay unknown until reconciled; never resend, cancel, or mutate queues as collection. Record counterparties and assets even if the target's current balance is zero.
6. **Prove stale-caller exclusion.** Obtain evidence for each pause/update from the responsible operator, including offline distributions and unattended automation. A retained selector or old engine rejection does not stop prefunding/signing at an obsolete CREATE2 prediction. Record reviewed communication/update reach and unresolved third-party/offline reach as blind spots. Existing-Pot-only callers retain normal service.
7. **Review and attest.** An authorized reviewer checks source digests, scope, pagination, snapshot consistency, historical coverage, all categories, baseline provenance, and manual exposure resolutions. Record truthful unresolved blind spots and incomplete rows. Keep evidence private and access-controlled. The JSON verifier can then find model gaps, but it cannot replace this review or certify the live inventory.

Collection snapshots are not a perpetual safety guarantee. Before an actual cutover, a separately approved change-control procedure must reconcile intervening deposits, signatures, jobs, consumer deployments, and state changes. This document imposes no arbitrary expiry or calendar kill switch.

## Resolution, rollout, and rollback boundaries

Funded/approved/signed/queued CREATE2 exposure blocks live cutover until an authorized owner approves and evidences a concrete safe disposition. Options require case-specific review: separately authorized pre-cutover materialization/drain, or an explicitly reviewed recovery plan. Do not preserve an active legacy CREATE2 factory lane as an implicit fallback. No resolution may silently abandon withdrawal/refund rights or convert unknown exposure to zero.

Existing service A keeps P1/E1, its Router policy, and exact compiler/artifact pairing. Explicit new-service opt-in is a separate sequence: operator chooses a fresh salt; deploy current qualified CREATE3 code; authenticate returned code/profile/identity and paired engine; persist the verified binding; only then fund, grant allowances, sign, or enqueue work. A profile race or occupied address fails before money/work exposure. No automatic salt increment or default rebind is allowed. SVM is unchanged by this EVM-only cutover.

Before rollout, separately qualify a rollback implementation that retains CREATE3 recognition/support and old deployed-Pot execution, shared fee/storage semantics, and active new profiles. Retain old/new manifests and compiler/engine artifacts. Do not roll back to an old factory binary that cannot recognize activated new Pots, re-enable stale consumers, or repin existing services. Code rollback does not undo storage writes, nonces, transfers, allowances, queued work, or signatures. Use separately reviewed simulations and old-service/new-service compatibility evidence; an offline inventory pass is never that proof.

## Design limits

The deliberately small schema covers one Kitchen per chain per inventory and EVM only. Multiple Kitchen scopes need separate inventories and a manually reconciled environment-level completeness review. It stores references and categorical exposure, not credentials, raw signatures, an asset accounting framework, or a generic RPC scanner. It performs no automatic deadline checks or disposition decisions. Native JSON parsing and strict field validation are used; reviewers should generate canonical JSON with unique object keys rather than relying on duplicate-key parser behavior.

A dishonest or incomplete evidence export can still produce an internally consistent model. Both live completeness and release readiness therefore remain false in every tool output. Release additionally requires paired runtime/SDK/solver artifacts, independent security review, authorized compatibility/simulation evidence, stale-caller exclusion, and approved rollout/rollback controls. None is implied by this tool's exit status.
