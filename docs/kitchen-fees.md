# Kitchen fee preflight

Run **Kitchen fee preflight** to quote and simulate a fee change without applying it.
Select an EVM network or Solana cluster from [chains.json](../.github/chains.json).
On `tempo-*`, which has no gas token, the only accepted fee is `0`; see
[Known gaps](kitchen/chains.md#known-gaps).

| Input | Meaning |
| --- | --- |
| `chain` | Network or cluster to check |
| `fee_usd` | USD per cook, for example `1` or `0.25`; `0` skips the price quote |
| `kitchen_version` | Kitchen release supplying the address and, for Solana, the IDL |
| `solana_upgrade_authority` | Public address of the current upgrade authority; required only on Solana |

Each run fetches the native asset's Coinbase USD spot price and rounds the conversion
up to one wei (EVM) or lamport (Solana), without floating-point arithmetic. A `fee_usd` of
`0` is zero at every price, so no quote is fetched and the run's report carries none. Arc uses
**18-decimal native USDC**, not the ERC-20's six decimals. Testnets use their mainnet
asset's price for the same conversion; testnet tokens themselves have no assumed USD value.
Price lookup failures stop the preflight.

The stored fee is a **fixed native amount**, not a live dollar peg. A later run gets a
new quote, so the same dollar input can produce a different fee. If the native fee is
already equal, the run skips the transaction. Raising fees can cause cooks carrying an
older `max_execution_fee` limit to revert until callers refresh their fee quote.

Configure `KITCHEN_PREFLIGHT_ALCHEMY_API_KEY` only in `kitchen-fee-preflight`.
Do not set it at the repository or organization level.
Solana testnet uses a public RPC. The preflight validates chain ID or genesis hash, then checks
Kitchen identity and authority. EVM uses the public deployer from `evm-deploy-identity.json`;
Solana uses the supplied public authority. Neither path reads a signing key.

Only Kitchen metadata is downloaded: manifest, addresses, the Solana IDL, and
`pot-profile.json` when declared. CREATE3 profiles are digest- and binding-checked.
The report shows the quote, current and proposed fees, and simulation result. It
does not submit a transaction, initialize a missing deployment or publish a record.
