# Deploy Kitchen

Build from the [pinned projects](README.md), publish an approved [Kitchen release](../../.agents/skills/kitchen-release/SKILL.md), and follow the [deployment skill](../../.agents/skills/kitchen-deploy/SKILL.md). Neither CI nor release takes a counterpart dependency.

## Preflight and apply

Run **Check Kitchen compatibility** on `main` for an unsigned check. Select the family and a target from the [registry](chains.md), an exact Kitchen `version`, and the exact installed `engine_version`. EVM and Solana deploy run the same preflight; leave `apply` off to rehearse without writing.

- `rehearsal`: the exact published Kitchen release and the identified installed counterpart produce the known answer in an unsigned cook. This can use simulated candidate Kitchen state.
- `installed-pair`: exact Kitchen bytes, address or program ID, and relevant state were independently verified on the target; an unsigned cook succeeded with no candidate overrides or local clone. The manual check reports this separately when the exact stack and probe are present. Otherwise it reports the installed pair as not verified.

The workflow outputs separate status and digest fields for each phase. A rehearsal digest is never an installed-pair result.

The protected job rechecks the approved plan and cook under `kitchen-production-writes` before exposing signers. It rejects a changed EVM approval block or a Solana RPC behind the approved finalized slot. Deploy, fee apply and HyperCore activation share the lock. It does not serialize other repositories' writes. Actions may replace pending jobs; do not dispatch a second write to queue it.

- **EVM:** Supply `kitchen_owner` and select `chain`. A chain-writing deploy requires the owner and the sole signer to match the published issuance deployer. Unsigned checks still verify the supplied owner against on-chain state without imposing that write rule. `initial_execution_fee_wei` applies only to bootstrap; upgrades preserve the current fee. `dry_run` overrides `apply`. Before any chain write, review predictions, record exposure in the [cutover guide](../kitchen-cutover-inventory.md), and enable `pot_hash_change_acknowledged`. The fixed verification Pot's salt includes the Router, so a Router-only release checks a new Pot without touching existing Pots. The [explorer workflow](release-addresses.md#kitchen-explorer-verification) uses the confirmed record and reads its Pot constructor from deployment evidence.
- **Solana:** Supply `solana_upgrade_authority` and a positive `initial_execution_fee_lamports`. The workflow checks the cluster genesis, released program ID, program and ProgramData ownership, authority and capacity. It rehearses the released executable on a local validator. Bootstrap needs the existing keypair for the released program ID. Identical executable bytes allow missing fee-account repair without reinstalling the program. An existing canonical fee, including zero, is preserved. Finalized readback must match the released bytes, authority and fee account.

An installed-state mismatch or inconclusive rehearsal fails the workflow. EVM repeats the compatibility proof before each write. Solana rechecks before loader upload and activation, including the exact finalized buffer. The workflow reports the public buffer address before uploading; inspect and recover a stranded buffer through the approved authority, rather than retrying blindly. A paired apply must verify the installed Kitchen and finish an unsigned cook before publishing its record.

### Unpaired bootstrap and repair

Omit the counterpart version only after verified absence on an eligible first bootstrap, narrow repair, or record-only recovery. EVM can resume bootstrap with byte-identical Router or implementation components already installed. If its exact proxy is present, repair can finish a zero Router, or mint only the missing fixed verification Pot when the exact released Router is already active. Solana repair only initializes a missing fee account on identical installed bytes. These operations do not verify a pair. Run the compatibility check after the counterpart is installed.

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

Set `KITCHEN_COMPATIBILITY_TARGETS` to a JSON array of approved target records: `family` (`evm` or `svm`), registered target `name`, canonical `identity` (EVM chain ID string or Solana genesis), and `releases` keyed by exact approved version. An EVM value is `{}`; a Solana value contains only `authority` (the approved loader public key or `null` for immutable). The optional `absence` array must cover every known and any other managed counterpart address. On Solana all counterpart program and ProgramData accounts are checked in one finalized response; an inventory that cannot fit or an incomplete snapshot fails. A version without tracked runtime identity and a reviewed probe cannot pass regardless of target configuration.

On EVM, the RPC must support `eth_call` state overrides on a pinned block. Only candidate Kitchen accounts are overlaid. On Solana, identical Kitchen bytes can use an unsigned finalized RPC simulation. Changed bytes need an isolated loopback validator. An immutable counterpart uses explicit genesis accounts, and readback must prove no authority and the exact ELF. The validator holds authenticated public chain bytes in private ephemeral scratch. Never log, cache, upload, or commit them. These checks trust the approved chain RPC and the isolated runner. No counterpart package is fetched by a workflow, and no simulation signs or broadcasts.

## Owner setup

Protect `main`. Create each environment explicitly with a `main`-only deployment branch rule. A workflow reference alone can create an unprotected environment. Require reviewers and disable administrator bypass on **write** environments. Enable **Prevent self-review** if the owner wants to require a different reviewer. Reviewer approval is optional on unsigned **read-only** environments. Check that the repository's GitHub plan supports the required rules.

Each write job verifies a fresh dispatch, the current reviewer rule, and a GitHub approval for that run and environment. Bypassing the waiting jobs is not approval. If GitHub does not report a valid approval or policy, the job stops. This also gates record-only recovery and anonymous Blockscout submission; neither needs another secret. Redispatch for a fresh approval instead of using **Re-run failed jobs**.

| Environment | Access | Secrets |
| --- | --- | --- |
| `kitchen-evm-deploy-preflight` | Read-only | `ALCHEMY_API_KEY` |
| `kitchen-svm-deploy-preflight` | Read-only | `ALCHEMY_API_KEY` on mainnet and devnet; none on testnet |
| `kitchen-fee-preflight` | Read-only | `ALCHEMY_API_KEY` for Alchemy-backed networks |
| `kitchen-evm-verification-preflight` | Read-only | `ETHERSCAN_API_KEY` for Etherscan; none for Blockscout |
| `hypercore-activation` | Read-only | `ALCHEMY_API_KEY` |
| `kitchen-evm-release`, `kitchen-svm-release` | Write | None; built-in job token |
| `kitchen-evm-deploy-apply` | Write | `ALCHEMY_API_KEY`; `EVM_DEPLOYER_PRIVATE_KEY` for the issuance deployer, which must also own the Kitchen for chain writes |
| `kitchen-svm-deploy` | Write | `ALCHEMY_API_KEY` on mainnet and devnet; `SOLANA_DEPLOYER_PRIVATE_KEY` for chain writes and `SOLANA_KITCHEN_PROGRAM_KEYPAIR` only for bootstrap |
| `kitchen-fee-apply` | Write | `ALCHEMY_API_KEY` for Alchemy-backed networks; `EVM_DEPLOYER_PRIVATE_KEY` for the EVM Kitchen owner or `SOLANA_DEPLOYER_PRIVATE_KEY` for the Solana upgrade authority |
| `hypercore-activation-write` | Write | `ALCHEMY_API_KEY` and `EVM_DEPLOYER_PRIVATE_KEY` |
| `kitchen-evm-verification-write` | Write | `ETHERSCAN_API_KEY` for Etherscan; none for Blockscout |

`KITCHEN_COMPATIBILITY_TARGETS` is a public repository variable used to approve compatible targets. Store chain signing secrets only in the listed write environments, with no repository or organization fallback. The `main`-only Router archive job needs `ALCHEMY_API_KEY` at repository scope or scoped organization access. Both deploy and both manual compatibility callers pass only that named credential to the reusable preflight. GitHub selects the preflight environment's value over a shared value. Without either value, Alchemy targets fail; public Solana testnet needs no key. No PR CI job receives a provider key or signer.

Fund the EVM deployment caller and Solana authority for simulation. On HyperEVM, prepare the authorized signer for the required HyperCore identity and big-block opt-in. EVM fee apply uses its own environment's `EVM_DEPLOYER_PRIVATE_KEY` and checks the live Kitchen owner, which need not be the issuance deployer. Solana keys use CLI JSON keypair format. Record recovery uses no chain signing key.

GitHub supplies a short-lived, job-scoped `GITHUB_TOKEN`, not an environment secret. Deployment record upload uses `contents: write`; publishing uses `contents: write` and `packages: write`. Only protected writer jobs get those scopes. The manual compatibility and deploy preflights share the same separate read-only workflow. Grant this repository **Write** Actions access to each existing package; that grant does not create a token. Tag and release operations using `GITHUB_TOKEN` do not trigger additional Actions runs.

Seed no tag from a workflow. Repository owners must select and approve real baseline tags before release planning can advance. Configure package access and environments before exercising a protected job. In the first authorized preflight, confirm credential resolution for both Alchemy and public testnet. Before exercising a writer, confirm its built-in token can read the run, environment rule, and recorded approval in GitHub. Offline fixtures cannot prove either hosted behavior.

Deployment records are appended to the corresponding Kitchen release without replacing artifacts. If an immutable release is missing the record, the workflow refuses before any deployment. Reconcile the record policy with the release owner; do not replace tagged assets.
