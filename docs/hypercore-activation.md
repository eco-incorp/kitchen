# HyperCore activation

The **Rehearse HyperCore activation** workflow checks the EVM approval and deposit sequence
on an isolated Anvil fork. Dispatch `activate-hypercore.yml` for `hyperevm-testnet`
(the default) or `hyperevm-mainnet`. The `hypercore-activation` protected environment
supplies `KITCHEN_PREFLIGHT_ALCHEMY_API_KEY`. Do not set it at the repository or organization level.
The rehearsal does not load a deployer signing key or send a live transaction.

The rehearsal checks a 2 USDC deposit; a 5 USDC fork balance leaves 3 USDC. Anvil cannot
execute HyperCore, so the result is not proof of Core activation or credit. This repository
does not provide a live activation or deployment workflow.

The workflow budgets ten minutes for deposit-history reads, including request timeouts, pacing,
and retries, within the 15-minute job. For an inactive account, the current budget admits at
most 500 blocks. If more history is needed or a window cannot be read, the rehearsal fails as
inconclusive. It never skips blocks or treats an incomplete scan as proof that no deposit
occurred. Use a complete local dry run, or review a newer checkpoint backed by complete prior
history. Neither path authorizes a live deposit.

| Network | Chain ID | Native USDC                                  | Circle CoreDepositWallet                     |
| ------- | -------- | -------------------------------------------- | -------------------------------------------- |
| Mainnet | 999      | `0xb88339CB7199b77E23DB6E890353E22632Ba630f` | `0x6B9E773128f453f5c2C60935Ee2DE2CBc5390A24` |
| Testnet | 998      | `0x2B3370eE501B4a559b57D449569354196457D8Ab` | `0x0B80659a4076E9E93C7DbE0f10675A16a3e5C206` |

The chain table pins the RPC host, Circle contract, implementation hash and deposit-history
checkpoint separately for each network. The helper checks the configured forwarding fee and
recognizes already-active accounts. For any future live operation, an EVM receipt alone is not
activation evidence: check the Core role and spot credit separately before claiming success.

References: [Circle deposit implementation](https://github.com/circlefin/hyperevm-circle-contracts/blob/master/src/CoreDepositWallet.sol),
[Core activation fee](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/activation-gas-fee),
[Core/EVM transfers](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/hypercore-less-than-greater-than-hyperevm-transfers).
