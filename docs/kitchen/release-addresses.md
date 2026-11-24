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

Non-dry-run EVM Kitchen deployments queue explorer verification
after publishing the smoke-tested deployment record and minting the representative Pot. If the
mint fails, the smoke-tested record and any previously recorded Pot address are retained. Rerun
deployment to retry the mint. Automatic verification reads an immutable record from its triggering
deploy run; manual verification reads the latest smoke-tested record on the release. The separate
verification workflow reports its own result and does not use the deployer key.

To backfill or retry manually, supply the Kitchen release version, the chain key from
`.github/chains.json`, and a deployed Pot address for that release. The workflow verifies Router,
Kitchen implementation, KitchenProxy, and Pot using tagged source and actual creation data.
The proxy's constructor args are from its original
deployment, not the current ERC1967 implementation slot.

The deploy job mints one unfunded private Pot for the Kitchen it just installed and records its
address for explorer verification. The salt is derived from Pot creation bytecode, so retries and releases
with unchanged Pot bytecode reuse the same address. This step does not redeploy old releases.
Publication is limited to approved Kitchen sources and imports, excluding the execution engine.

Set the repository secret `ETHERSCAN_API_KEY` for Etherscan V2 creation lookup and verification.
Ink mainnet and Arc testnet use their Blockscout instances. Pending verification requests are
polled by GUID. Explorer failures leave the deployed contracts available.
