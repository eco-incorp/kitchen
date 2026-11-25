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

## Kitchen explorer verification preflight

The manual workflow checks a named Kitchen release and its smoke-tested deployment record.
Supply the release version, the chain key from `.github/chains.json`, and the representative Pot
address. The preflight binds the named tag to the release manifest commit and checks the
deployment record against the release addresses. It checks Router, Kitchen implementation,
KitchenProxy, and Pot against tagged Kitchen source and public creation data. The proxy's
constructor arguments come from its original deployment, not its current implementation slot.

The preflight does not submit source or mutate deployment records. It needs the release and its
record in this repository; historical snapshots are not a substitute. For Etherscan V2 lookups,
configure `KITCHEN_PREFLIGHT_ETHERSCAN_API_KEY` only in `kitchen-evm-verification-preflight`.
Do not set it at the repository or organization level.
Ink mainnet and Arc testnet use their Blockscout instances.
