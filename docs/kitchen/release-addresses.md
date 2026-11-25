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

Run **Kitchen EVM explorer preflight** from `eco-incorp/kitchen` on `main`, which must be the
default branch. It checks a named Kitchen release and its smoke-tested deployment record.
Supply the release version, the chain key from `.github/chains.json`, and the representative Pot
address. The preflight binds the named tag to the release manifest commit and checks the
deployment record against the release addresses. It checks Router, Kitchen implementation,
KitchenProxy, and Pot against tagged Kitchen source and public creation data. The proxy's
constructor arguments come from its original deployment, not its current implementation slot.

Leave `submit` off for a read-only preflight. It does not submit source or mutate deployment records.
The release and its record must be in this repository; historical snapshots are not a substitute.
For Etherscan V2 lookups, configure `KITCHEN_PREFLIGHT_ETHERSCAN_API_KEY` only in
`kitchen-evm-verification-preflight`.
Do not set it at the repository or organization level.
Ink mainnet and Arc testnet use their Blockscout instances.

To enable submissions, repository owners must create `kitchen-evm-verification-write` with
required reviewers and a deployment branch rule allowing only `main`. Add a
nonempty random `KITCHEN_EVM_VERIFICATION_WRITE_TOKEN` as a secret in that environment only.
Do not set this secret at the repository or organization level. The job checks it locally and
never sends it to an explorer. This guard also covers Blockscout, which accepts anonymous
submissions and would otherwise be reachable from an automatically created environment.
For Etherscan, also add `KITCHEN_WRITE_ETHERSCAN_API_KEY` to the write environment only.

Set `submit` to true when dispatching a run that should submit source. A successful preflight and
write-environment approval are required. The write job rechecks the tagged source, release assets,
sanitized deployment record, and public creation bytes against the preflight before submitting.
The job reports verification only after an independent read confirms it at the exact
address. A queue success, an “already verified” submission response, or a Blockscout
bytecode twin is not proof. If polling ends before readback confirms the address, the
job fails and reports which addresses are still pending. Once the explorer publishes
verification at those addresses, rerun the workflow; it skips verified addresses.

## Recover a package mirror

If the GitHub Release was published but the npm mirror failed, the release workflow does not replay promotion. Reconcile the exact package version and `release-<version>` tag using the approved release manifest, digests and license. If the npm version is missing, only the package owner may publish the verified mirror with separate approval. Never move or delete the existing Git tag to retry.
