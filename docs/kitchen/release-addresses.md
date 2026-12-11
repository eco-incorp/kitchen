# Kitchen address identity

Versions select artifacts. Identical immutable creation bytes reuse a content-derived address. Read the addresses from the release; do not derive them from semver.

| Component | Address input |
| --- | --- |
| EVM Router | keccak256 of released Router creation bytecode |
| EVM Kitchen implementation | keccak256 of initcode, as used after Kitchen 1.0.0; includes the Dispatcher address when the release has one |
| EVM Dispatcher | keccak256 of released Dispatcher creation bytecode |
| EVM Kitchen proxy | Fixed Kitchen generation; upgrades preserve its address and state |
| EVM Pot | CREATE3 under Kitchen: owner, user salt and fixed kind, fixed proxy hash and proxy nonce one |
| Solana Kitchen | Fixed program ID; upgrades preserve its fee and Pot PDAs |

CreateX content salts encode the deployer (20 bytes), a chain-independent guard (1 byte), a zero content marker (1 byte), and the first 10 bytes of keccak256(initcode). The factory and deployer remain address inputs. `addresses.json` carries full hashes and salts. Deployment refuses a different runtime at an occupied address. The Router and Dispatcher constructors take no arguments; a Dispatcher release's Kitchen implementation takes the Dispatcher address.

Kitchen, not external CreateX, deploys the Pot's fixed proxy. The Pot constructor takes Kitchen, owner, salt, fixed kind, Router and Dispatcher explicitly. `potInitCodeHash` is introspection, not CREATE3 prediction. A code or profile change cannot move the same numerical prediction or replace an occupied Pot. A fresh profile needs an explicitly chosen fresh salt; see [compatibility](compatibility.md).

`routerAddressing: content` identifies the content scheme. Historical releases without this marker use the published generation salt. The first content-addressed release uses a new address even when it has unchanged bytes. Historical assets and deployed contracts are not rewritten.

Dispatcher-enabled releases publish `contracts.dispatcher` in `addresses.json`. The Dispatcher
constructor takes no arguments, so its content salt hashes its creation bytecode alone and does not
depend on the Router. The Kitchen implementation constructor takes the Dispatcher address: its
initcode is the Kitchen creation bytecode followed by the ABI-encoded Dispatcher address, so a new
Dispatcher moves the implementation, while a Router-only change moves neither. Deploy or verify the
Dispatcher before the Kitchen implementation; the Router is independent of both. Deploy preflight
and apply reuse an exact runtime match and refuse a mismatch. The deployment record carries the
Dispatcher for explorer verification, and explorer verification checks the implementation creation
input binds the released Dispatcher. New dynamic Private Pots bind the Dispatcher at mint; fixed and
Shared Pots keep the fixed-Router compatibility anchor.

## Kitchen explorer verification

Run **Verify EVM Kitchen** from `eco-incorp/kitchen` on `main`, which must be the
default branch, or for a maintenance release on its own `releases/kitchen-evm/<major>.<minor>.x` line; either refuses a
release whose tag is not on the dispatched branch. It checks a named Kitchen release and its smoke-tested deployment record.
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
environment; mainnet and devnet read through the repository `ALCHEMY_API_KEY`. On testnet the read-only
preflight reads through its pinned public endpoint and, when that does not answer (it often returns HTTP
503), once through `https://solana-testnet-rpc.publicnode.com`. Every testnet endpoint used must return
the pinned testnet genesis; one that returns another genesis fails the run. The fallback is for the
read-only preflight only: the jobs that sign, the IDL upload and the explorer submission, read and send
through the configured endpoint and never use it. The submission's `solana-verify` calls (`export-pda-tx`
and `remote submit-job`) separately read mainnet's public endpoint, `https://api.mainnet-beta.solana.com`,
as before. It works while the repository is private.

The preflight binds the `kitchen-svm-v<version>` tag to the release manifest commit and checks every
downloaded asset against its GitHub digest. The release must carry the cluster's
`deployment-kitchen-<cluster>.json` record; historical snapshots are not a substitute. The record must
name exactly this release, cluster, program, ProgramData, fee account and upgrade authority. Its asset ID
and digest are pinned with the release inputs, so a replaced or removed record stops a later step. The
job exports `svm` from the tagged commit and rebuilds it with the release's recipe: the pinned
`solana-verify` and verifiable-build image, as a workspace build with no `--library-name`. The rebuild
must equal the released `kitchen.so` byte for byte.

In one finalized snapshot, the deployed ProgramData must hold exactly those bytes plus zero padding, under
the recorded upgrade authority. Its deployment slot and capacity must equal the record's `slot` and
`maxLen`, and the record's `deploymentSignature` must be the finalized loader transaction for that slot.
The testnet fallback endpoint keeps no transaction history, so through it the signature is reported as
unconfirmed rather than confirmed when its one status entry is null or it returns Agave's
history-unavailable error (`-32011`). A reply without exactly one entry, any other error, or a returned
transaction that does not match fails the run. The report gives the
cluster, the RPC used, the finalized slot it read and that slot's block time, and the executable hash,
which is what `solana-verify get-program-hash` computes. A snapshot more than 10 minutes old, or of
unknown time, gets its own line saying the endpoint or cluster may be stalled and the match describes
that snapshot only.

The report then gives, without changing the byte comparison's outcome:

- **Explorer status.** OtterSec keeps a verified-build registry for mainnet and a separate one for devnet,
  which is what Solana Explorer, Solscan and SolanaFM read; testnet has none. The status counts as
  verified only when the upgrade authority's single entry is marked verified, has `is_closed: false`, and
  names this repository, the release commit, and the executable hash as both the on-chain and the built
  hash. The status is unknown, never unverified, if the registry cannot be reached, the reply is not an
  HTTP 200 JSON array, any entry has a `signer` that is neither a public key nor null (historical rows),
  lacks a string `on_chain_hash`, `executable_hash`, `repo_url` or `commit` (rows without one report
  `"None"`) or a boolean `is_verified` or `is_closed`, or the authority has more than one entry.
- **IDL status.** Whether the program's canonical Program Metadata IDL holds exactly this release's
  `kitchen-idl.json`; holds those bytes but with a delegated authority that can still change them; holds
  another program IDL (a JSON object with an `instructions` array); is not published; holds something the
  workflow cannot read as a program IDL (another owner or program, an unfinished buffer, undecodable or
  non-IDL content; reported without upload advice, to inspect first); or cannot be published because the
  cluster has no Program Metadata program. A failed read is reported as unknown.

| Cluster | Byte verification | Explorer registry | Explorer submission | On-chain IDL upload |
| --- | --- | --- | --- | --- |
| mainnet | yes | read | yes, public repository only | yes |
| devnet | yes | read | no | yes |
| testnet | yes; signature unconfirmed through the fallback | none | no | no Program Metadata program |

Set `submit` to true to verify on the explorer. The preflight refuses it on another cluster, because the
pinned `solana-verify` 0.5.2 submits only to mainnet's registry, and while the repository is private, because OtterSec clones the tagged source anonymously. With `submit`, the
preflight also rebuilds the way OtterSec's worker does: the repository root mounted with
`--workspace-path svm --library-name kitchen -- --workspace`. That rebuild must match too. A library
build without `--workspace` selects only the Kitchen package and produces different bytes. After
`release-deploy` approval, the submit job:

1. Rechecks the release, record and deployed program against the preflight, and stops if OtterSec's
   status is unknown.
2. Reuses the finalized PDA if it is the otter-verify `BuildParams` account at its derived bump and
   records this exact build. Otherwise it exports the transaction with `solana-verify export-pda-tx`. It
   accepts the transaction only if it is a priority fee plus one otter-verify Initialize, or Update for
   an existing PDA, for this program. That instruction must name this repository, commit, deployed slot
   and recipe.
3. Immediately before signing, rereads the release on GitHub and the finalized ProgramData. It stops if
   the slot, executable hash, upgrade authority or record binding changed. It then signs with
   `SOLANA_DEPLOYER_PRIVATE_KEY`, which must be the upgrade authority, and checks the finalized PDA the
   same way as a reused one.
4. Repeats the release and ProgramData check, queues the OtterSec job with `solana-verify remote
   submit-job`, then reads OtterSec's status again.

A queued or completed job is not proof. The run succeeds only when that status read confirms this exact
build. Otherwise it fails with the job link; a rerun reuses the PDA and queues the job again. A run that
finds the build already verified submits nothing.

If the upgrade authority is a multisig, the workflow cannot sign. The multisig vault must be the upgrade
authority both on chain and in the cluster's deployment record. If the authority was transferred after
the record was written, the record is stale and the preflight refuses; do not hand off. Otherwise run
the preflight with `submit` off and pin mainnet for both commands. Export the transaction for the vault:
`solana-verify export-pda-tx https://github.com/eco-incorp/kitchen -u https://api.mainnet-beta.solana.com
--program-id <Kitchen program ID> --uploader <multisig vault> --commit-hash <release commit>
--workspace-path svm --library-name kitchen --base-image <release image> -- --workspace`. The program ID
and release image come from the release's `addresses.json` and manifest. After the multisig transaction
finalizes, read the PDA back with `solana-verify get-program-pda -u https://api.mainnet-beta.solana.com
--program-id <Kitchen program ID> --signer <multisig vault>`. Confirm it names exactly that repository,
commit, arguments and the deployed slot, then run `solana-verify remote submit-job -u
https://api.mainnet-beta.solana.com --program-id <Kitchen program ID> --uploader <multisig vault>`.

### On-chain IDL

Set `upload_idl` to true to publish the release's `kitchen-idl.json` as the program's canonical Program
Metadata account (program `ProgM6JCCvbYkfKqJYHePx4xxSUSqJp7rh8Lyv7nk7S`, seed `idl`), where Anchor 1.x
clients and explorers read it. The Program Metadata program must be deployed on the cluster. It is on
mainnet and devnet but not on testnet, so on testnet the job stops before signing and the preflight's
read-only verification is what that cluster supports. The upload works while the repository is private
and needs no deployment record, so an IDL-only run skips the preflight.

After `release-deploy` approval, the `upload-idl` job checks every downloaded release asset against its
GitHub digest and the IDL's address against the release and executable. It then requires the finalized
ProgramData to hold exactly the released executable and `SOLANA_DEPLOYER_PRIVATE_KEY` to be its current
upgrade authority, checks the Program Metadata program is an executable account, and rechecks the
release on GitHub before the first signature.

The upload rereads both IDL accounts before every finalized transaction and stops on any account it
does not own. A first upload allocates the canonical account, writes each zlib-compressed chunk and
initializes it. A different IDL is written to the `idl-scratch` buffer, copied over with `set_data` and the
buffer closed, so the canonical account always holds a whole IDL. Only content the preflight reports as
another program IDL is replaced: content it calls unrecognized is refused before anything is funded or
signed. One `set_data` can grow the account by
at most 10 KiB; a larger growth is refused before the scratch buffer is created or funded. A delegated
IDL authority is removed, and before a different IDL is written, because `set_data` keeps it; the account
is then read again before the replacement. Before it initializes or replaces the canonical IDL or removes an authority,
and before it reports any result, the job rechecks the release on GitHub and that the program still runs
exactly the released executable under the same upgrade authority. A mismatch stops the run and nothing
further is published; chunks already written stay in an unpublished buffer. A stopped run resumes from
what the chain holds, and a run that finds the release IDL already in place sends nothing. With `submit`
also set, the upload starts only after the preflight succeeds, and the explorer submission only after the
upload succeeds. A refused, failed or cancelled earlier job starts neither write, and a cancelled run
starts no write at all.

## Recover a package mirror

If the GitHub Release was published but the npm mirror failed, the release workflow does not replay promotion. Reconcile the exact package version and `release-<version>` tag using the approved release manifest, digests and license. If the npm version is missing, only the package owner may publish the verified mirror with separate approval. Never move or delete the existing Git tag to retry.
