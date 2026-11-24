# Updating Kitchen fees

Run **Update Kitchen fee** in GitHub Actions, once per network.
It supports every EVM mainnet/testnet in [chains.json](../.github/chains.json), plus
`solana-mainnet`, `solana-devnet` and `solana-testnet`. On `tempo-*`, which has no gas token, the only fee it will
set is `0` — see [Known gaps](kitchen/chains.md#known-gaps).

| Input             | Meaning                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `chain`           | Network to update; defaults to `base-testnet`                                              |
| `fee_usd`         | USD per cook, e.g. `1` or `0.25`; `0` makes the Kitchen fee zero (chain gas still applies), and is the only value `tempo-*` accepts |
| `kitchen_version` | Kitchen release supplying the address and, for Solana, the IDL                    |
| `dry_run`         | Defaults to `true`; simulate first, review the summary, then run with `false`              |

Each run fetches the native asset's Coinbase USD spot price and rounds the conversion
up to one wei (EVM) or lamport (Solana), without floating-point arithmetic. A `fee_usd` of
`0` is zero at every price, so no quote is fetched and the run's report carries none. Arc uses
**18-decimal native USDC**, not the ERC-20's six decimals. Testnets use their mainnet
asset's price for the same conversion; testnet tokens themselves have no assumed USD value.
Price lookup failures stop the run. A quote older than five minutes cannot be submitted.

The stored fee is a **fixed native amount**, not a live dollar peg. A later run gets a
new quote, so the same dollar input can produce a different fee. If the native fee is
already equal, the run skips the transaction. Raising fees can cause cooks carrying an
older `max_execution_fee` limit to revert until callers refresh their fee quote.

The workflow uses `ALCHEMY_API_KEY`, except for Solana testnet’s public RPC, and validates
the chain ID or genesis hash. It checks
the existing Kitchen and signer authority before simulating. EVM dry runs use the public
deployer in `evm-deploy-identity.json` and receive no signing key. Live runs require
`EVM_DEPLOYER_PRIVATE_KEY` to match that identity and own the Kitchen.
`SOLANA_DEPLOYER_PRIVATE_KEY` must be its Solana upgrade authority (JSON keypair format);
Solana dry runs read that key to check the signer, but do not sign or broadcast.
Missing deployments or Solana fee PDAs must be initialized through the Kitchen
deployment workflow first. No program keypair is needed for fee updates.

Live runs submit only the fee setter, wait for confirmation, and read the resulting fee.
Solana records finalization before readback and retries minimum-context-slot lag up to five
times with exponential backoff, retaining the finalized commitment and minimum slot without resending.
HyperEVM uses the larger big/small-block gas quote with the same 2× cap and zero priority
fee as deployment. EVM balance checks use the fee cap actually submitted; OP Stack checks
also budget L1 data and operator fees with a 20% margin. Read-only EVM RPCs retry transient
failures; transaction submission does not. Kitchen updates and deployments share a concurrency
lock. Avoid running engine deployments concurrently with fee changes: their cook checks use the live fee.

The Actions summary and `kitchen-fee-update.json` artifact record the USD quote, old/new
native fees, authority, and transaction/block or slot. Artifacts are retained for 90 days;
save the receipt longer if needed. A submitted transaction followed by a timeout is an
**unknown outcome**: check its receipt and current fee before rerunning. The updater does
not change the historical deployment manifests or perform any source verification.
Only Kitchen metadata is downloaded: manifest and addresses, the Solana IDL for SVM, and
`pot-profile.json` when the manifest declares it. CREATE3 profiles are digest- and binding-checked
before a fee update. EVM runs install Foundry because profile hashing and address derivation use
`cast`; SVM metadata preparation needs no Foundry. No engine source or artifacts are checked out
or uploaded.
