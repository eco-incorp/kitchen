# HyperCore activation

Dispatch **HyperCore activation** (`activate-hypercore.yml`) from the default branch for
`hyperevm-testnet` (the default) or `hyperevm-mainnet`. Leave `activate` off to rehearse
the EVM approval and deposit sequence on an isolated Anvil fork. The `hypercore-activation`
protected environment supplies `KITCHEN_PREFLIGHT_ALCHEMY_API_KEY`. The rehearsal does
not load a deployer signing key or send a live transaction.

The rehearsal checks a 2 USDC deposit; a 5 USDC fork balance leaves 3 USDC. Anvil cannot
execute HyperCore, so the result is not proof of Core activation or credit.

Each deposit-history scan allows ten minutes, including request timeouts, pacing, and retries.
For an inactive account, that budget admits at most 500 blocks. If more history is needed
or a window cannot be read, the check fails as inconclusive. It never skips blocks or treats
an incomplete scan as proof that no deposit occurred. Use a complete local dry run, or review
a newer checkpoint backed by complete prior history. Neither path authorizes a live deposit.

## Live activation

Live activation requires `eco-incorp/kitchen` to have `main` as its default branch.
Before using `activate: true`, create the `hypercore-activation-write` environment with
required reviewers and restrict deployments to `main`. Set
`KITCHEN_HYPERCORE_WRITE_ALCHEMY_API_KEY` for the selected network's configured Alchemy RPC
and `KITCHEN_HYPERCORE_DEPLOYER_PRIVATE_KEY` for the expected deployer. Store these only
in the write environment. Store `KITCHEN_PREFLIGHT_ALCHEMY_API_KEY` for this workflow only
in `hypercore-activation`. Do not set these credentials as repository or organization secrets.

Live runs first use `hypercore-activation` to check the selected live network without a signer.
An already-active account ends the run without a deposit or a writer slot. An inactive account
needs a complete, bounded deposit-history scan from the configured checkpoint. Once the
read-only check passes, the job rehearses the approval and deposit on an isolated Anvil fork.
Only a successful rehearsal of the deposit queues for protected approval and the shared
`kitchen-production-writes` lock.

Under the lock, the write job repeats the rehearsal on a fresh fork with the write environment's
RPC credential but without the signing key. Only a successful rehearsal enables the signing
step, which rechecks the live chain, role, deposit history, and balances before any approval or
deposit. The run stops if the history now exceeds the budget or a rehearsal fails, and skips
the deposit if the account is now active.

This workflow is not qualified for live mainnet activation. A successful rehearsal does not
guarantee that live chain state will stay the same. If a run stops after submission, reconcile
both approval and deposit onchain and check Core role and spot credit before retrying.

| Network | Chain ID | Native USDC                                  | Circle CoreDepositWallet                     |
| ------- | -------- | -------------------------------------------- | -------------------------------------------- |
| Mainnet | 999      | `0xb88339CB7199b77E23DB6E890353E22632Ba630f` | `0x6B9E773128f453f5c2C60935Ee2DE2CBc5390A24` |
| Testnet | 998      | `0x2B3370eE501B4a559b57D449569354196457D8Ab` | `0x0B80659a4076E9E93C7DbE0f10675A16a3e5C206` |

The chain table pins the RPC host, Circle contract, implementation hash and deposit-history
checkpoint separately for each network. The helper checks the configured forwarding fee and
recognizes already-active accounts. An EVM receipt alone is not activation evidence:
the helper requires the Core `user` role and at least 1 USDC of spot credit to confirm
a new live activation.

References: [Circle deposit implementation](https://github.com/circlefin/hyperevm-circle-contracts/blob/master/src/CoreDepositWallet.sol),
[Core activation fee](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/activation-gas-fee),
[Core/EVM transfers](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/hypercore-less-than-greater-than-hyperevm-transfers).
