# Kitchen address identity

Versions select artifacts. Identical immutable creation bytes reuse a content-derived address. Read the addresses from the release; do not derive them from semver.

| Component | Address input |
| --- | --- |
| EVM Router | keccak256 of released Router creation bytecode |
| EVM Kitchen implementation | keccak256 of initcode, as used after Kitchen 1.0.0 |
| EVM Kitchen proxy | Fixed Kitchen generation; upgrades preserve its address and state |
| EVM Pot | CREATE3 under Kitchen: owner, user salt and fixed kind, fixed proxy hash and proxy nonce one |
| Solana Kitchen | Fixed program ID; upgrades preserve its fee and Pot PDAs |

CreateX content salts encode the deployer (20 bytes), a chain-independent guard (1 byte), a zero content marker (1 byte), and the first 10 bytes of keccak256(initcode). The factory and deployer remain address inputs. `addresses.json` carries full hashes and salts. Deployment refuses a different runtime at an occupied address. Current Router and Kitchen constructors take no arguments.

Kitchen, not external CreateX, deploys the Pot's fixed proxy. The Pot constructor takes Kitchen, owner, salt, fixed kind and Router explicitly. `potInitCodeHash` is introspection, not CREATE3 prediction. A code or profile change cannot move the same numerical prediction or replace an occupied Pot. A fresh profile needs an explicitly chosen fresh salt; see [compatibility](compatibility.md).

`routerAddressing: content` identifies the content scheme. Historical releases without this marker use the published generation salt. The first content-addressed release uses a new address even when it has unchanged bytes. Historical assets and deployed contracts are not rewritten.

## Kitchen explorer verification

Run **Verify EVM Kitchen** from `eco-incorp/kitchen` on `main`, which must be the
default branch. It checks a named Kitchen release and its smoke-tested deployment record.
Supply the release version, the chain key from `.github/chains.json`, and the representative Pot
address. The preflight binds the named tag to the release manifest commit and checks the
deployment record against the release addresses. It checks Router, Kitchen implementation,
KitchenProxy, and Pot against tagged Kitchen source and public creation data. The proxy's
constructor arguments come from its original deployment, not its current implementation slot.

Leave `submit` off for a read-only preflight. It does not submit source or mutate deployment records.
The release and its record must be in this repository; historical snapshots are not a substitute.
For Etherscan V2, configure the repository secret `ETHERSCAN_API_KEY`.
Ink mainnet and Arc testnet use their Blockscout instances.

Configure `release-deploy` with the protections in [owner setup](deployment.md#owner-setup).
The submission checks GitHub's recorded approval for the fresh dispatch before contacting the explorer.
Etherscan uses the same repository key for submission. Blockscout needs no explorer secret;
it still requires the same protected GitHub approval.

Set `submit` to true when dispatching a run that should submit source. A successful preflight and
write-environment approval are required. The write job rechecks the tagged source, release assets,
sanitized deployment record, and public creation bytes against the preflight before submitting.
The job reports verification only after an independent read confirms it at the exact
address. A queue success, an “already verified” submission response, or a Blockscout
bytecode twin is not proof. If polling ends before readback confirms the address, the
job fails and reports which addresses are still pending. Once the explorer publishes
verification at those addresses, dispatch a fresh run; it skips verified addresses.

## Solana Kitchen verification

Run **Verify SVM Kitchen** from `eco-incorp/kitchen` on `main`, which must be the default branch.
Supply the release version and the Solana cluster. The preflight is read-only and needs no
environment; mainnet and devnet read through the repository `ALCHEMY_API_KEY`, testnet through its
public endpoint. It works while the repository is private.

The preflight binds the `kitchen-svm-v<version>` tag to the release manifest commit and checks every
downloaded asset against its GitHub digest. The release must carry the cluster's
`deployment-kitchen-<cluster>.json` record; historical snapshots are not a substitute. The record must
name exactly this release, cluster, program, ProgramData, fee account and upgrade authority. The job
exports `svm` from the tagged commit and rebuilds it with the release's recipe: the pinned
`solana-verify` and verifiable-build image, as a workspace build with no `--library-name`. The rebuild
must equal the released `kitchen.so` byte for byte. In one finalized snapshot, the deployed ProgramData
must hold exactly those bytes plus zero padding, under the recorded upgrade authority. The report gives
the executable hash, which is what `solana-verify get-program-hash` computes.

Explorer verification is mainnet-only: OtterSec's API verifies mainnet programs, and Solana Explorer,
Solscan and SolanaFM show its result. On mainnet the preflight also reports OtterSec's current status. It
counts as verified only when the upgrade authority's entry names this repository, the release commit
and the executable hash.

Set `submit` to true to verify on the explorer. The preflight refuses it on another cluster or while
the repository is private, because OtterSec clones the tagged source anonymously. With `submit`, the
preflight also rebuilds with the explorer's recorded recipe, `--library-name kitchen -- --workspace`.
That rebuild must match too: a library build alone selects only the Kitchen package and produces
different bytes. After `release-deploy` approval, the submit job:

1. Rechecks the release, record and deployed program against the preflight.
2. Exports the otter-verify PDA transaction with `solana-verify export-pda-tx`.
3. Accepts the transaction only if it is a priority fee plus one PDA write for this program, naming this
   repository, commit, deployed slot and recipe.
4. Signs it with `SOLANA_DEPLOYER_PRIVATE_KEY`, which must be the upgrade authority.
5. Queues the OtterSec job with `solana-verify remote submit-job`, then reads OtterSec's status again.

A queued or completed job is not proof. The run succeeds only when that status read confirms this exact
build. Otherwise it fails with the job link; rerun the preflight to read the status later. A run that
finds the build already verified submits nothing. If the upgrade authority moves to a multisig, the
workflow cannot sign. Export the same transaction for the multisig with `solana-verify export-pda-tx`
(repository, `--commit-hash` and the arguments in `pdaArgs` of `svm-verify-kitchen.mjs`), then run
`remote submit-job` once it lands.

## Recover a package mirror

If the GitHub Release was published but the npm mirror failed, the release workflow does not replay promotion. Reconcile the exact package version and `release-<version>` tag using the approved release manifest, digests and license. If the npm version is missing, only the package owner may publish the verified mirror with separate approval. Never move or delete the existing Git tag to retry.
