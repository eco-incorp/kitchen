# Kitchen networks

[.github/chains.json](../../.github/chains.json) is the deploy input. CI checks these tables against it. See [historical deployment snapshots](deployments/README.md) for recorded deployments.

## Naming

`<chain>-mainnet` and `<chain>-testnet`, ours rather than a vendor's. A dispatch says `base-testnet`,
never `base-sepolia`; `polygon-testnet`, never `polygon-amoy`; `solana-mainnet`, never
`mainnet-beta`. Those are rollups' and clusters' own names, they differ per chain for no reason a
reader of ours should have to carry, and two of them have already changed under us. The endpoint slug
is a column here and a field there, and it is the only place the vendor's spelling appears.

## Addresses are the same on every EVM chain

One address set covers all of them. A CREATE3 address is a function of the factory, the deployer and
the salt, and byte 20 of the salt is `0x00` — CreateX's chain-independent branch — so the same
release lands at the same address everywhere. Each release publishes them as `addresses.json` before
anything is deployed, and every deploy re-derives them and refuses a mismatch.

Kitchen deploys check the network identity and the pinned CreateX factory. The EVM Router requires transient storage for its callback context.

## EVM

| network | chain id | gas token | Alchemy slug |
| --- | --- | --- | --- |
| `ethereum-mainnet` | 1 | ETH | `eth-mainnet` |
| `ethereum-testnet` | 11155111 | ETH | `eth-sepolia` |
| `optimism-mainnet` | 10 | ETH | `opt-mainnet` |
| `optimism-testnet` | 11155420 | ETH | `opt-sepolia` |
| `bsc-mainnet` | 56 | BNB | `bnb-mainnet` |
| `bsc-testnet` | 97 | BNB | `bnb-testnet` |
| `unichain-mainnet` | 130 | ETH | `unichain-mainnet` |
| `unichain-testnet` | 1301 | ETH | `unichain-sepolia` |
| `polygon-mainnet` | 137 | POL | `polygon-mainnet` |
| `polygon-testnet` | 80002 | POL | `polygon-amoy` |
| `monad-mainnet` | 143 | MON | `monad-mainnet` |
| `monad-testnet` | 10143 | MON | `monad-testnet` |
| `sonic-mainnet` | 146 | S | `sonic-mainnet` |
| `sonic-testnet` | 14601 | S | `sonic-testnet` |
| `worldchain-mainnet` | 480 | ETH | `worldchain-mainnet` |
| `worldchain-testnet` | 4801 | ETH | `worldchain-sepolia` |
| `hyperevm-mainnet` | 999 | HYPE | `hyperliquid-mainnet` |
| `hyperevm-testnet` | 998 | HYPE | `hyperliquid-testnet` |
| `tempo-mainnet` | 4217 | — | `tempo-mainnet` |
| `tempo-testnet` | 42431 | — | `tempo-moderato` |
| `robinhood-mainnet` | 4663 | ETH | `robinhood-mainnet` |
| `robinhood-testnet` | 46630 | ETH | `robinhood-testnet` |
| `arc-mainnet` | 5042 | USDC | `arc-mainnet` |
| `arc-testnet` | 5042002 | USDC | `arc-testnet` |
| `base-mainnet` | 8453 | ETH | `base-mainnet` |
| `base-testnet` | 84532 | ETH | `base-sepolia` |
| `plasma-mainnet` | 9745 | XPL | `plasma-mainnet` |
| `plasma-testnet` | 9746 | XPL | `plasma-testnet` |
| `arbitrum-mainnet` | 42161 | ETH | `arb-mainnet` |
| `arbitrum-testnet` | 421614 | ETH | `arb-sepolia` |
| `celo-mainnet` | 42220 | CELO | `celo-mainnet` |
| `celo-testnet` | 11142220 | CELO | `celo-sepolia` |
| `ink-mainnet` | 57073 | ETH | `ink-mainnet` |
| `ink-testnet` | 763373 | ETH | `ink-sepolia` |
## Solana

| network | chain id | gas token | Alchemy slug or public RPC |
| --- | --- | --- | --- |
| `solana-mainnet` | — | SOL | `solana-mainnet` |
| `solana-devnet` | — | SOL | `solana-devnet` |
| `solana-testnet` | — | SOL | `https://api.testnet.solana.com` |

Solana deploys check the cluster genesis hash. All clusters use the same `kitchen.so` and fixed program ID. Testnet uses the public RPC, which is rate-limited and may reset. A dry run must pass before a live deploy.

On a fresh test cluster, initialize a positive fee. Set it to zero with **Update Kitchen fee** afterward. Deployments preserve existing configuration, including zero.

## Known gaps

- HyperEVM Router deployment needs a big block. Follow the deploy workflow's big-block preflight.
- Tempo has no native gas token. The only usable fee is zero. EVM Kitchen initialization requires
  a positive value; deploy first, then set the fee to zero before enabling cooks. The fee updater
  accepts zero without a price quote and refuses nonzero targets.
- Tron lacks the transient storage the Router requires.

The network table does not attest current rollout status.
