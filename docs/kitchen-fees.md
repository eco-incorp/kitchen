# Kitchen fee updates

Run **Kitchen fee update** from the default branch, or for an EVM chain running a Kitchen EVM maintenance release, from that release's `releases/kitchen-evm/<major>.<minor>.x` line. The EVM update checks that the Kitchen proxy's live implementation and Router are the selected release's before preflight and again before signing. By default it quotes and
simulates a fee change without applying it.
Select an EVM network or Solana cluster from [chains.json](../.github/chains.json).
On `tempo-*`, which has no gas token, the only accepted fee is `0`; see
[Known gaps](kitchen/chains.md#known-gaps).

| Input | Meaning |
| --- | --- |
| `chain` | Network or cluster to check |
| `fee_usd` | USD per cook, for example `1` or `0.25`; `0` skips the price quote |
| `kitchen_version` | Kitchen release supplying the address and, for Solana, the IDL |
| `solana_upgrade_authority` | Public address of the current upgrade authority; required only on Solana |
| `apply` | Defaults to `false`; `true` requests an on-chain update after preflight and approval |

Each quote uses the native asset's Coinbase USD spot price and rounds the conversion
up to one wei (EVM) or lamport (Solana), without floating-point arithmetic. A `fee_usd` of
`0` is zero at every price, so no quote is fetched and the run's report carries none. Arc uses
**18-decimal native USDC**, not the ERC-20's six decimals. Testnets use their mainnet
asset's price for the same conversion; testnet tokens themselves have no assumed USD value.
Price lookup failures stop the preflight.

The stored fee is a **fixed native amount**, not a live dollar peg. A later run gets a
new quote, so the same dollar input can produce a different fee. If the native fee is
already equal, the run skips the transaction. Raising fees can cause cooks carrying an
older `max_execution_fee` limit to revert until callers refresh their fee quote.

## Unsigned preflight

Configure `ALCHEMY_API_KEY` for Alchemy-backed networks as described in
[owner setup](kitchen/deployment.md#owner-setup).
Solana testnet uses a public RPC. Preflight validates chain ID or genesis hash,
Kitchen identity and authority. On EVM, it reads the live Kitchen owner; the
CREATE3 deployer is not assumed to own it. On Solana it checks the supplied
public upgrade authority. Neither path reads a signing key.

The workflow pins the exact published release, source tag, manifest, addresses and required artifact digests.
EVM binds the CREATE3 inputs. Solana checks the released executable and IDL.
The report shows the quote, current and proposed fees, and simulation result. It
does not submit a transaction, initialize a missing deployment or publish a record.

## Protected apply

Configure `release-deploy` per [owner setup](kitchen/deployment.md#owner-setup).
Store chain signers only there. Set `ALCHEMY_API_KEY` at repository scope.

| Secret | Used by |
| --- | --- |
| `EVM_DEPLOYER_PRIVATE_KEY` | Shared EVM key; the fee workflow requires it to match the live Kitchen owner |
| `SOLANA_DEPLOYER_PRIVATE_KEY` | Current Solana upgrade authority; JSON keypair |
| `ALCHEMY_API_KEY` | Alchemy-backed networks; not used for Solana testnet |

Set `apply` to `true` only when you intend to send a transaction. After approval,
apply rechecks the same release and authority, re-quotes, and re-simulates.
On Solana, a bounded finalized reread must reach the simulated slot and still
match the program, authority and previous fee before signing. Both paths check
the transaction result and read back the fee. If a run fails after submission,
check the recorded transaction and current on-chain fee before retrying.
