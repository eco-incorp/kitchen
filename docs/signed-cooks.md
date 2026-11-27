# Signed cooks

A Private Pot's owner signs a cook off-chain, and anyone submits it with `cookSigned`: a relayer paying
the gas, a solver delivering funds and running the owner's program in the same transaction, a keeper
later on. The Pot runs it exactly as it runs the owner's own `cook`, if and only if the owner signed that
engine, that program with its arguments, that value, that fee ceiling, that nonce, that deadline and that
submitter, for that Pot, on that chain.

The owner signs once, with any wallet:

```ts
const signature = await wallet.signTypedData({
  domain: { name: "Sauce Pot", version: "1", chainId: 8453, verifyingContract: pot },
  types: {
    Cook: [
      { name: "engine", type: "address" },
      { name: "program", type: "bytes" },
      { name: "value", type: "uint256" },
      { name: "maxExecutionFee", type: "uint256" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" },
      { name: "submitter", type: "address" },
    ],
  },
  primaryType: "Cook",
  message: { engine, program, value: 0n, maxExecutionFee, nonce, deadline, submitter: zeroAddress },
});
```

A relayer submits it to the Pot, sending the signed value (here none) and paying the gas:

```solidity
(bool ok, bytes memory output) = pot.call(
    abi.encodeCall(Pot.cookSigned, (engine, program, maxExecutionFee, nonce, deadline, address(0), signature))
);
```

The engine receives the immediate submitter as `msg.sender`.

As with `cook`, the output is the engine's, raw: call the Pot with a raw call and do not ABI-decode it.

## What is signed

The domain is `{ name: "Sauce Pot", version: "1", chainId, verifyingContract: the Pot }`, and the type:

```
Cook(address engine,bytes program,uint256 value,uint256 maxExecutionFee,uint256 nonce,uint256 deadline,address submitter)
```

| Field | Meaning |
| --- | --- |
| `engine` | The contract the Pot delegatecalls. It runs with the Pot's authority, so the owner signs its address. |
| `program` | The exact calldata passed to that contract. |
| `value` | What `msg.value` must be. `cookSigned` takes no parameter for it: the Pot hashes what the call carries, so another amount is a bad signature. The program sees it as `msg.value`. |
| `maxExecutionFee` | The most of the Kitchen's fee the Pot pays for this cook (below). |
| `nonce` | Each runs once, in any order (below). |
| `deadline` | The last block timestamp at which it runs, inclusive. |
| `submitter` | The only caller that may submit it, or zero for anyone. It is the Pot's immediate caller: through a bundler or forwarding contract, that contract. |

A Private Pot has the same address on every chain, so the domain's `chainId` is what keeps a signature to
one chain, and `verifyingContract` to one of the owner's Pots. The Pot hashes its domain once, when it is
minted; on a chain whose id later changes (a fork), no signature runs.

Not signed: who submits when `submitter` is zero, when (up to the deadline), the gas, and the
transaction's position in its block.

## Signers

The signature is checked against the Pot's `owner`:

1. **ecrecover**: a 65-byte `r ‖ s ‖ v`, with `s` in the lower half of the curve order and `v` 27 or 28.
2. **ERC-1271**, when that does not recover the owner and the owner has code: the owner's
   `isValidSignature(digest, signature)`, the signature passed as given, of any length. The answer must
   be `0x1626ba7e` in a whole word, its other 28 bytes zero.

This covers an EOA, a contract wallet such as a Safe, and an EIP-7702 account. Because ecrecover comes
first, a 7702 account's own key always works, whatever its delegate implements, and its delegate's
ERC-1271 (a session key, say) works as well. OpenZeppelin's `SignatureChecker`, at the pinned version,
picks one path by the owner's code size, and would send a 7702 account only to its delegate.

## Nonces and cancelling

Nonces are unordered, as Permit2's: bit `nonce & 255` of word `nonce >> 8` is set when the nonce is used.
Any order works, and a failed or held-back cook blocks no other. The bit is set before the engine runs, so
the program, or a contract it calls, cannot submit the same signature again within it.

- **Allocate densely.** The first nonce in a word writes a zero word, about 17k gas more than one in a
  word already written. Take the lowest free bit of a word in use, not a random 256-bit nonce.
- **Read a word** with `eth_getStorageAt(pot, keccak256(abi.encode(word, COOK_NONCES_LOCATION)))`, where
  `COOK_NONCES_LOCATION` is the ERC-7201 slot of `sauce.storage.CookNonces`,
  `0x08184ababcb38dd115581f50f6ee2ae87aeba9473b07b25b94798bbfbf936b00`.
- **Cancel** with `invalidateNonces(word, mask)`, which sets every bit of `mask` in `word`. The owner
  may call it, and so may the Pot itself, so a cook cancels others; a signed cook submitted by a relayer
  is a gasless cancellation. Bits are only ever set.

`SignedCook(nonce, submitter)` is emitted when a signature is used, and `NoncesInvalidated(word, mask)`
when nonces are cancelled.

## The Kitchen's fee

A signed cook pays the Kitchen's fee once, as a cook does, but out of the Pot's balance, which includes
the call's value. It pays at most the signed `maxExecutionFee`: the Kitchen's owner sets the fee and may
raise it after the owner signs. A fee above the smaller of the balance and the ceiling refuses with
`FeeNotPaid(fee, thatSmallerAmount)`. An owner whose Pot holds no native coin signs a `value` that
covers the fee, and the submitter sends it.

## All or nothing

A refusal, or a program that fails, reverts the whole call: the nonce stays unused, no fee is paid,
nothing moves. The same signature may be submitted again until its deadline or its cancellation. Nothing
catches a failure and keeps the nonce, so a submitter that sends too little gas wastes only its own.

A relayer is paid by the program it submits, and only if that program succeeds. Simulate
`cookSigned` before sending it.

## Refusals

| Error | When |
| --- | --- |
| `NotOwner()` | The Pot is Shared, so no owner could have signed (below). |
| `Expired()` | `block.timestamp` is past the deadline. |
| `WrongSubmitter()` | `submitter` is set and the caller is not it. |
| `BadSignature()` | The signature is not the owner's over this cook, on this Pot and chain, or the call's value is not the signed one. |
| `NonceUsed()` | The nonce was used or cancelled. |
| `EngineHasNoCode()`, `EmptyProgram()` | As for `cook`. |
| `FeeNotPaid(fee, available)` | The fee is above the smaller of the Pot's balance and `maxExecutionFee`. |
| `FeeTransferFailed()` | As for `cook`. |

**Only a Shared Pot takes none.** It has no owner to have signed, and anyone may `cook` it directly. That
is also the condition the signature check itself depends on: with no owner, a failed `ecrecover` writes no
output and leaves zero in the word the recovered address is compared against, so every malformed signature
would verify. The gate states the condition rather than inheriting it.

**Every Private Pot takes them, fixed Router or not.** Know what the nonce bitmap costs you: it lives in
the Pot's storage, and a cooked program can write any of it. So a program you cook can clear a spent bit
and leave a signature of yours that has not expired — public in the calldata that spent it — to run again
for whoever resubmits it. Cancel what you no longer want with `invalidateNonces`, sign short deadlines, and
treat a program you did not write as able to do this. The exposure is your own, as `setRouter`'s is, and an
owner who signs nothing carries none of it. Fixing the Router answers a different question — whether
`setRouter` may run. Pot kind enters address derivation, so changing it requires a new Pot.

## Cost

Historical whole-transaction measurements with `forge test --isolate`, a program returning a
constant, and a 1,234 wei fee. The stand-in engine tests check signed-cook behavior, not these prices:

| | Gas |
| --- | ---: |
| The owner's `cook` | 47,925 |
| `cookSigned`, a nonce in a word already written | 63,328 |
| `cookSigned`, a nonce opening a word | 80,416 |
| `cookSigned`, a two-of-two ERC-1271 owner, a word already written | 68,638 |

The Pot's runtime is 2,795 bytes, and minting a Pot costs 655,559 gas. The Pot before signed cooks was
2,202 bytes and 536,136 gas; the same release reverts with four-byte selectors and charges the fee in
assembly, which alone brings it to 1,733 bytes.

## Which Pots have it

`cookSigned` first shipped in Kitchen 1.3.0. That release changed Pot creation code and the addresses
of newly minted Pots. Older Pots keep their bytecode, do not answer `cookSigned`, and continue using
their original execution bindings. A caller that needs signed cooks uses a Pot minted after the upgrade.

## Solana

The SVM Kitchen needs nothing for relaying: its cook instructions take the owner as a signer and the
fee `payer` as a separate one, with a signed `max_execution_fee`, and the transaction's fee payer can be
any signer. The owner signs the transaction and a sponsor pays. The sponsor is fixed when the owner signs,
since the owner's signature covers the whole message, and a signature expires with its recent blockhash
unless it uses a durable nonce account.
