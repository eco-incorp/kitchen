# Deploy Kitchen

Build from the [pinned projects](README.md), publish an approved [Kitchen release](../../.agents/skills/kitchen-release/SKILL.md), and follow the [deployment skill](../../.agents/skills/kitchen-deploy/SKILL.md). Neither CI nor release takes a counterpart dependency.

## Preflight and apply

Run **Check Kitchen compatibility** on `main` for an unsigned check. Select the family and a target from the [registry](chains.md), an exact Kitchen `version`, and the exact installed `engine_version`. EVM and Solana deploy run the same preflight; leave `apply` off to rehearse without writing.

- `rehearsal`: the exact published Kitchen release and the identified installed counterpart produce the known answer in an unsigned cook. This can use simulated candidate Kitchen state.
- `installed-pair`: exact Kitchen bytes, address or program ID, and relevant state were independently verified on the target; an unsigned cook succeeded with no candidate overrides or local clone. The manual check reports this separately when the exact stack and probe are present. Otherwise it reports the installed pair as not verified.

The workflow outputs separate status and digest fields for each phase. A rehearsal digest is never an installed-pair result. On EVM the rehearsal cooks the fixed verification Pot. The installed check also mints a dynamic Private Pot and the Shared Pot at a salt bound to the pinned block and cooks each, inside one unsigned call that creates nothing on chain, and requires every Pot's Router to be the release's. On Solana every compatibility cook runs twice in unsigned simulations: inline, and from a finalized code buffer created inside the simulated transaction. Every cook must return the known answer.

The protected job rechecks the approved plan and cook under `kitchen-production-writes` before exposing signers. It rejects a changed EVM approval block or a Solana RPC behind the approved finalized slot. Deploy, fee apply and HyperCore activation share the lock. It does not serialize other repositories' writes. Actions may replace pending jobs; do not dispatch a second write to queue it.

- **EVM:** Supply `kitchen_owner` and select `chain`. A chain-writing deploy requires the owner and the sole signer to match the published issuance deployer. Unsigned checks still verify the supplied owner against on-chain state without imposing that write rule. `initial_execution_fee_wei` applies only to bootstrap; upgrades preserve the current fee. `dry_run` overrides `apply`. Before any chain write, review predictions, record exposure in the [cutover guide](../kitchen-cutover-inventory.md), and enable `pot_hash_change_acknowledged`. The fixed verification Pot's salt includes the Router, so a Router-only release checks a new Pot without touching existing Pots. The [explorer workflow](release-addresses.md#kitchen-explorer-verification) uses the confirmed record and reads its Pot constructor from deployment evidence.
- **Solana:** Supply `solana_upgrade_authority` and a positive `initial_execution_fee_lamports`. The workflow checks the cluster genesis, released program ID, program and ProgramData ownership, authority and capacity. It rehearses the released executable on a local validator. Bootstrap needs the existing keypair for the released program ID. Identical executable bytes allow missing fee-account repair without reinstalling the program. An existing canonical fee, including zero, is preserved. Finalized readback must match the released bytes, authority and fee account.

An installed-state mismatch or inconclusive rehearsal fails the workflow. EVM repeats the compatibility proof before each write. Solana rechecks before loader upload and activation, including the exact finalized buffer. The workflow reports the public buffer address before uploading; inspect and recover a stranded buffer through the approved authority, rather than retrying blindly. A paired apply must verify the installed Kitchen and finish its unsigned cooks before it writes its record and installed-pair receipt.

### Installed-pair receipt

A paired apply, record recovery or receipt-only run that passes the installed check writes `installed-pair-v1-<target>-kitchen-<version>-counterpart-<version>-<digest>.json` and uploads it, unarchived, as an artifact of that run, before any deployment record is published. `<digest>` is the first 16 hex digits of the receipt's SHA-256, so a different installed Kitchen of the same versions on one target is a separate receipt. GitHub records the artifact's SHA-256, which the job compares with the file before it finishes. The deployment record's `smokeTested` field covers the Kitchen smoke check and makes no pair claim. The receipt binds:

- the target: family, name, and EVM chain ID or Solana genesis hash;
- the installed Kitchen: release version and its manifest, artifact and addresses digests, plus the EVM Router, implementation, Kitchen and fixed verification Pot addresses, or the Solana program ID, ProgramData address and upgrade authority;
- the counterpart: exact version, address or program ID, runtime digest and probe, plus the Solana ELF length and observed loader authority;
- the cooks that passed: `fixed-private:installed-pot`, `dynamic-private:simulated-mint` and `shared:simulated-mint` on EVM, or `inline:installed-program` and `staged:installed-program` on Solana. All are unsigned; a simulated mint created its Pot only inside the call.

It holds no fee, plan, block, slot, run or counterpart bytes, so rerunning the same pair reproduces it, including after a fee change. The manual check prints the receipt but uploads nothing.

Unpaired bootstrap, repair and unpaired record recovery verify no pair and never have a receipt, whatever artifacts a run keeps. A missing receipt is not evidence that a pair failed.

**Receipt-only runs.** To produce a receipt for a pair that is already installed, dispatch the deploy workflow with `receipt_only` and the exact Kitchen and counterpart versions. It runs instead of the preflight and apply jobs: after a `release-deploy` approval it checks the exact release, target, chain ID or genesis, and the supplied owner or upgrade authority, requires the exact installed stack (EVM, including the fixed verification Pot) or the exact installed program with an initialized fee (Solana), and runs the installed check with unsigned reads and simulations. It has no signing key and no `contents: write`, and it never deploys or publishes or reads a deployment record, whatever `apply`, `dry_run` or `record_only` say. It does not need a mutable release, an earlier record or its fee snapshot, so it also recovers a receipt after an earlier run's record upload failed. To pair an install that was bootstrapped unpaired, run it once the counterpart is installed. A dispatch that combines `receipt_only` with `apply` or `record_only`, or omits `engine_version`, stops in the first job, before any approval.

**Recording.** Receipts are recorded by pull request under [`deployments/receipts`](deployments/receipts/README.md), within the artifact's 90-day retention. With a token that can read this repository's Actions, run `node .github/scripts/kitchen-pair-receipt.mjs record --run <run ID> --name <receipt file>`. It refuses unless the run is a successful first-attempt `workflow_dispatch` of the matching deploy workflow on `main` with an approval for `release-deploy`, its commit is on `main`, and the downloaded artifact equals the digest GitHub reports for it. It then writes the receipt and a provenance file naming the repository, workflow, commit, run ID and attempt, artifact ID and digest. Recording the same receipt again, from a replay of its run or a later run of the same install, keeps the first provenance and changes nothing; an interrupted recording completes when rerun.

**Checking.** Config CI checks every recorded receipt offline against its provenance and refuses changes to one already on the base branch; the README may change. `receipt-provenance.yml` verifies each receipt pair a pull request adds against its GitHub run and artifact, so the artifact must still be retained. It runs on `pull_request_target` from the base branch: it checks out the base commit only, compares the receipts directory of the event's exact head commit with its merge base through the Git object API, reads each added receipt pair as blobs by object ID with a read-only token, accepts only added regular files, and refuses any change to an existing receipt pair. Until it is on the base branch, Config CI refuses added receipts. Merged receipts stay checked offline after their artifacts expire, and `verify --name <receipt file>` repeats the GitHub check by hand. GitHub runs both checks on every pull request but blocks a merge on them only if the owner makes them required status checks, which this repository does not configure; until then, merging a receipt relies on the protected-`main` review, and administrator bypass still applies. This trusts GitHub's run, approval and artifact records; it is not a signature by the deploy job. No receipt has been produced or verified on GitHub yet.

### Unpaired bootstrap and repair

Omit the counterpart version only after verified absence on an eligible first bootstrap, narrow repair, or record-only recovery. Absence means every counterpart address in the tracked release registry is unoccupied on the target, at the pinned EVM block or in one finalized Solana snapshot. If any tracked address is occupied, select and prove its exact version. A counterpart that is not in the registry is not detected; track its release before relying on absence. EVM can resume bootstrap with byte-identical Router or implementation components already installed. If its exact proxy is present, repair can finish a zero Router, or mint only the missing fixed verification Pot when the exact released Router is already active. Solana repair only initializes a missing fee account on identical installed bytes. These operations do not verify a pair and have no installed-pair receipt. Run the compatibility check after the counterpart is installed.

### Recover a deployment record

If chain writes landed but the release record did not, use the same exact release and target with `record_only`. First leave `apply` off. EVM requires the exact fully installed stack and fixed Pot. Solana requires exact installed program and fee state plus the original public finalized `deployment_signature`; check the loader signature and ProgramData slot from the prior run. The approved recovery run publishes the missing record without accessing chain signing keys. If component readback or a cook is inconclusive, inspect the target rather than forcing recovery. An existing different record or an immutable release without a record remains fail-closed; never overwrite or recreate its release assets.

On an ordinary Solana rerun or fee-only repair, supply the same finalized loader signature if no exact published record supplies it. Missing or inconclusive loader history stops apply before signing or publishing. The record's `smokeTested` field confirms the Kitchen smoke check only, even on an unpaired run.

### Counterpart identity and unsigned cook

Kitchen resolves the exact published, non-draft release in this repository and checks that its tag resolves to the manifest commit on `main`. GitHub Release asset digests pin the manifest and downloaded files. The manifest also binds the addresses and build artifacts. Apply refetches and matches the approved release binding. This trusts GitHub and authorized release writers; the manifest is not a separate publisher signature.

The [tracked public release registry](../../.github/compatibility-releases.json) binds counterpart versions to deployed runtime digests and a reviewed known-answer probe where verified; it does not restrict Kitchen to a historical version. On EVM, require the exact [SDK fixed-Router association](https://github.com/eco-incorp/sauce/blob/1f7e2fa2be44a9350b1ff9ba18bcbc86f5e4bd2f/sdk/src/deployments/releases.json) and read the fixed Pot's actual `router()` before `cook()`. A successful arithmetic result alone does not certify a different Router, a venue, or a callback path. On Solana, use the digest-verified Kitchen IDL and canonical program ID, exact counterpart ELF and loader state, and inspect return data from that exact counterpart program. [Solana testnet uses the devnet variant](https://github.com/eco-incorp/sauce/blob/1f7e2fa2be44a9350b1ff9ba18bcbc86f5e4bd2f/docs/reference/deployments.md). An address, EVM creation-code hash, or operator-supplied digest is not deployed runtime evidence.

To reproduce the EVM 1.5.0 runtime digest, evaluate the [catalogued creation code](https://github.com/eco-incorp/sauce/blob/1f7e2fa2be44a9350b1ff9ba18bcbc86f5e4bd2f/sdk/src/deployments/releases.json#L281-L294) at its canonical address and hash the runtime bytes. The [integrity-pinned public SDK archive](https://www.npmjs.com/package/@eco-incorp/sauce/v/1.2.0) supplies those bytes and both Solana 1.4.1 variants. Each ELF is 201,440 bytes and matches its [catalogued digest](https://github.com/eco-incorp/sauce/blob/1f7e2fa2be44a9350b1ff9ba18bcbc86f5e4bd2f/sdk/src/deployments/releases.json#L309-L317). The exact historical EVM 1.5.0 pair and both Solana 1.4.1 variants passed the arithmetic probe in loopback; the Solana reproduction used Agave 3.1.14. This does not prove a live installation, a Router callback, or compatibility with a future Kitchen release.

Compile this probe with the public compiler version pinned in the registry for the selected counterpart. Pass `19` as a 32-byte big-endian word; the result must be the exact 32-byte word `144`.

```typescript
function main(seed: Uint256): Uint256 {
  return seed * 7 + 11;
}
```

No repository variable or per-target approval list is used. The target must be a network in the tracked [registry](chains.md), and the provider must report its chain ID or Solana genesis. Any tracked target accepts a counterpart version whose registry entry carries a runtime digest and a reviewed probe. Earlier tracked releases without those pins deliberately stop the run, whether selected or found installed when the version is omitted.

On Solana, the counterpart loader authority (a public key, or none when immutable) is read from the same finalized ProgramData snapshot that proves the exact ELF. A mainnet counterpart must be immutable. On devnet and testnet it must be immutable or held by the supplied Kitchen upgrade authority. Any other authority stops the run, before a write and on the installed pair. The observed authority is bound into the preflight and apply digests and read again before each write, so a change stops the run. The manual check reports an installed pair only when its digest matches the rehearsal. Dispatch inputs never supply counterpart identity; the Kitchen authority input only limits which observed authority is acceptable. All tracked counterpart program and ProgramData accounts are checked in one finalized response when the version is omitted; an incomplete snapshot fails.

On EVM, the RPC must support `eth_call` state overrides on a pinned block. Only candidate Kitchen accounts are overlaid. On Solana, identical Kitchen bytes can use an unsigned finalized RPC simulation. Changed bytes need an isolated loopback validator. An immutable counterpart uses explicit genesis accounts, and readback must prove no authority and the exact ELF. The validator holds authenticated public chain bytes in private ephemeral scratch. Never log, cache, upload, or commit them. These checks trust the approved chain RPC and the isolated runner. No counterpart package is fetched by a workflow, and no simulation signs or broadcasts.

## Owner setup

Protect `main`. Create the single `release-deploy` environment explicitly. Restrict it to the `main` branch and require reviewers. This is one reviewer policy for all write jobs. Administrator bypass may stay enabled: a write job still requires a GitHub-recorded approval for the same run from a configured reviewer, so a bypassed wait without that approval stops the job before any write. Enable **Prevent self-review** if a different reviewer is required. A workflow reference alone can create an unprotected environment; check that the repository's GitHub plan supports the required rules.

Each write job verifies a fresh dispatch, the current reviewer rule, and a GitHub-recorded approval for that run and `release-deploy`. If GitHub does not report valid approval or policy, the job stops. Release publishing, record-only recovery, and anonymous Blockscout submission also require approval; they need no chain signer. Redispatch for a fresh approval instead of using **Re-run failed jobs**.

**Kitchen EVM maintenance lines.** A patch for an older EVM line is published from `releases/kitchen-evm/<major>.<minor>.x` (see the [release skill](../../.agents/skills/kitchen-release/SKILL.md#maintenance-patches)). Publishing and deploy read the line's branch rules and refuse it unless all of these hold:

- **Restrict creations** comes from its own ruleset, separate from the review rules. Creating a line needs a bypass actor, and a bypass in the review ruleset would also skip review.
- The ruleset with **Restrict deletions**, **Block force pushes** and **Require a pull request** (at least one approval) has no bypass actor set to *always*. The rules API does not report bypass lists, so the tooling cannot check this; the owner keeps it true.
- Only rulesets count. Classic branch protection is not reported by the rules API, so a line protected that way is refused.

The environment that approves publishing must allow `releases/kitchen-evm/*`. Dispatch one release publisher at a time: EVM and SVM share the `kitchen-release` concurrency group, and GitHub keeps one pending run per group, so a newly queued publisher cancels one already pending.

| Secret | Scope | Used by |
| --- | --- | --- |
| `ALCHEMY_API_KEY` | Repository | Alchemy-backed RPC reads, including the `main`-only Router archive check; not needed for public Solana testnet |
| `ETHERSCAN_API_KEY` | Repository | Etherscan lookup and submission; not needed for Blockscout |
| `EVM_DEPLOYER_PRIVATE_KEY` | `release-deploy` only | EVM deploy, fee apply, and HyperCore activation |
| `SOLANA_DEPLOYER_PRIVATE_KEY` | `release-deploy` only | Solana deployment, fee change or explorer verification PDA by the confirmed upgrade authority |
| `SOLANA_KITCHEN_PROGRAM_KEYPAIR` | `release-deploy` only | Initial Solana deployment for the released program ID |

These workflows read no repository variable. Do not define chain signing keys at repository or organization scope. Read-only jobs do not use an environment. Both deploy and both manual compatibility callers pass only the named `ALCHEMY_API_KEY` to the reusable preflight. No PR CI job receives a provider key or signer.

Fund the EVM deployment caller and Solana authority for simulation. On HyperEVM, prepare the authorized signer for the required HyperCore identity and big-block opt-in. The shared EVM key must match the issuance deployer for deployment and the live Kitchen owner for fee apply. The fee workflow refuses if that key does not match the owner. Solana keys use CLI JSON keypair format. Record recovery uses no chain signing key.

GitHub supplies a short-lived, job-scoped `GITHUB_TOKEN`, not an environment secret. Deployment record upload uses `contents: write`; publishing uses `contents: write` and `packages: write`. Only protected writer jobs get those scopes. The manual compatibility and deploy preflights share the same separate read-only workflow. Grant this repository **Write** Actions access to each existing package; that grant does not create a token. Tag and release operations using `GITHUB_TOKEN` do not trigger additional Actions runs.

Seed no tag from a workflow. Repository owners must select and approve real baseline tags before release planning can advance. Configure package access and `release-deploy` before exercising a protected job. In the first authorized preflight, confirm repository credential resolution for both Alchemy and public testnet. Before exercising a writer, confirm its built-in token can read the run, environment rule, and recorded approval in GitHub. Offline fixtures cannot prove either hosted behavior.

Deployment records are appended to the corresponding Kitchen release without replacing artifacts. If an immutable release is missing the record, the workflow refuses before any deployment. Reconcile the record policy with the release owner; do not replace tagged assets. Installed-pair receipts are not release assets.

## Cutover evidence

Offline tests cannot prove these; check them at cutover.

- **Installed releases:** deploy, fee update, explorer verification and record recovery select only Kitchen releases published in this repository. An installed version (EVM 1.5.0, Solana 1.1.0) is selectable only after owner-approved baseline tags and a Kitchen release for that version exist. A Solana fee update also requires the installed executable to equal the selected release's ELF byte for byte. Upgrading to a later Kitchen release does not need the installed version's release. Stage those baselines as in the [release skill](../../.agents/skills/kitchen-release/SKILL.md#baseline-releases); at the Solana 1.1.0 baseline the workspace build reproduces the installed executable.
- **Hosted runs:** a dry run of each release, deploy, fee, activation, explorer and compatibility workflow, and an installed-pair result on each served target, before any writer is used.
- **Immutable releases:** an immutable release accepts no new deployment record, so it cannot add a target. Installed-pair receipts are unaffected. Settle the immutability policy before enabling it.
- **Receipts:** no receipt exists until a paired deploy or receipt-only run on GitHub. That run's artifact upload and digest, the first `record`, and Config CI's online verification of an added receipt are unproven offline.
