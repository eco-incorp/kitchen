# HyperCore activation

The `Activate HyperCore deployer` workflow deposits **2 native USDC**
from the Sauce deployer on the selected HyperEVM network into the same address's HyperCore spot
balance. A 5 USDC refill leaves 3 USDC on HyperEVM. HYPE pays transaction gas.

1. Select `hyperevm-mainnet` or `hyperevm-testnet` (default: testnet). Fund
   `0x6Ab56944462222A2405ffb87d01A29e37890abC3` with native USDC and HYPE on
   that network using the addresses below.
2. Dispatch `activate-hypercore.yml` with `dry_run=true`. It executes an
   exact approval and deposit on an Anvil fork of the selected network without loading the signer
   secret. A fork cannot execute HyperCore, so this proves only the EVM steps.
3. After that run succeeds, dispatch the same revision with `dry_run=false`.
   The live step uses `EVM_DEPLOYER_PRIVATE_KEY`, approves exactly 2 USDC and calls
   `deposit(2000000, 4294967295)` on Circle's CoreDepositWallet
   for the selected network.
4. Success requires `userRole=user` and at least 1 USDC credited to HyperCore spot.
   Save the workflow's transaction record locally with the deployment records.
   Then run the Kitchen deployment preflight, including its mandatory released-pair check.

| Network | Chain ID | Native USDC                                  | Circle CoreDepositWallet                     |
| ------- | -------- | -------------------------------------------- | -------------------------------------------- |
| Mainnet | 999      | `0xb88339CB7199b77E23DB6E890353E22632Ba630f` | `0x6B9E773128f453f5c2C60935Ee2DE2CBc5390A24` |
| Testnet | 998      | `0x2B3370eE501B4a559b57D449569354196457D8Ab` | `0x0B80659a4076E9E93C7DbE0f10675A16a3e5C206` |

Alchemy RPC hosts come from the chain table and both fork and live runs use the existing
`ALCHEMY_API_KEY` secret. The matching Hyperliquid Core API is used for account status.
Contract identities, per-network implementation hashes and deposit-history
checkpoints live in `.github/chains.json` under each HyperEVM entry's `activation`
field. Core API URLs are derived from each entry's `bigBlocksApi`. Both networks use
the existing deployer secret; the derived signer must match the pinned deployer.
Selecting one network cannot activate the account on the other.

The protocol documents a 1 quote-token activation fee. The workflow also checks
Circle's forwarding-fee setting (in 8-decimal Core units) and refuses a setting
above 1 USDC. The actual Core credit is read back rather than inferred from the
EVM receipt. The deployed Circle implementation hash is pinned; an upgrade requires
review before proceeding.

Reruns skip already-active accounts. A successful deposit event after the pinned
pre-activation block prevents another deposit even if Core activation is delayed.
A timeout or an uncertain broadcast is not a reason to resend: inspect the saved
transaction hash, wallet pending nonce and Core state first. Do not run other
HyperEVM transactions from the deployer concurrently. There are no automatic
transaction retries. Sequential transactions use explicit consecutive nonces, advancing
only after a successful receipt. Receipt polling follows only the submitted hash
and tolerates a pending receipt while the RPC index catches up. The duplicate-deposit log scan is paced and retries rate-limited
read requests up to three times with backoff; exhausted retries stop before approval. This workflow never enables big blocks itself.

The checkout includes only the activation script and chain table. No engine
source or binaries are built, fetched, verified on explorers, or uploaded.

References: [Circle deposit implementation](https://github.com/circlefin/hyperevm-circle-contracts/blob/master/src/CoreDepositWallet.sol),
[Core activation fee](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/activation-gas-fee),
[Core/EVM transfers](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/hypercore-less-than-greater-than-hyperevm-transfers).
