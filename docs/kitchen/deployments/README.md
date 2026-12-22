# Kitchen deployment snapshots

| Network | Kitchen | Snapshot |
| --- | --- | --- |
| 16 deployed EVM mainnets | 1.5.2 | [EVM mainnet](evm-mainnet.json) |
| Ethereum Sepolia, Base Sepolia, Arc testnet | 1.5.2 | [EVM testnet](evm-testnet.json) |
| Solana mainnet | 1.1.0 | [Solana mainnet](solana-mainnet.json) |
| Solana devnet | 1.1.0 | [Solana devnet](solana-devnet.json) |
| Solana testnet | 1.1.0 | [Solana testnet](solana-testnet.json) |

Tempo was undeployed at the time of the EVM snapshot. These historical records are not a live registry. Verify current on-chain state before operating on a deployment.

`provenance: historical-release` identifies a record from an earlier Kitchen release. `release`
names its historical tag; it is not a download location. The snapshots retain public transaction
evidence and explorer links. Recorded fees are native base units (18 decimals on EVM, 9 on Solana).

On EVM, `kitchenTransactions` identifies the original proxy deployment and `kitchenUpgrades` records later changes. Kitchen 1.4.0 adopted CREATE3 for new Pots. Kitchen 1.5.0 installed a new default Router without changing the proxy, implementation or Pot profile. Kitchen 1.5.2 installed a new Router and implementation at the same proxy and changed the Pot runtime for new Pots. Existing fixed and Shared Pots kept their Router. The same Router generation can appear at different addresses across releases; resolve the exact release entry and chain record, not just the generation number.

On Solana, `deploymentSignature` identifies original creation and `upgrades` records subsequent upgrades at the same program ID. The version, binary hash and verification in the `kitchen` record identify the Kitchen at the time of the snapshot.

Installed-pair receipts recorded from deploy runs are in [receipts](receipts/README.md). A maintenance line keeps the receipts of its own deploy runs: those for 1.5.2 are on [`releases/kitchen-evm/1.5.x`](https://github.com/eco-incorp/kitchen/tree/releases/kitchen-evm/1.5.x/docs/kitchen/deployments/receipts).
