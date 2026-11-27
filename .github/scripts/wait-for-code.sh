#!/usr/bin/env bash
# Reads deployed code, tolerating an RPC that has not caught up yet. Prints the code, or fails after
# roughly 30 seconds with nothing on stdout.
#
#   CODE=$(.github/scripts/wait-for-code.sh "$ADDRESS" "$RPC") || { ...refuse... }
#
# WHY THIS IS NOT JUST `cast code`. A provider endpoint load-balances across nodes. `cast send`
# returns as soon as ONE node gives it a receipt, and the next read can land on a node that has not
# seen that block — so `eth_getCode` answers `0x` for a contract that exists. Measured on Base
# mainnet: the Router's `deployCreate3` returned status 1 with 5,097,751 gas used, the very next
# `cast code` on the predicted address returned `0x`, the step refused with "nothing deployed" — and
# the same address answered 22,902 bytes moments later. The deploy was correct and the assertion was
# wrong, which is the worst way round.
#
# Reading at the receipt's block number is the other candidate fix and is worse: a lagging node
# cannot answer for a block it does not have, so it errors or answers from an earlier state, and the
# retry is still needed underneath.
#
# Only for reads AFTER a write. The pre-deploy state checks deliberately do not use this: `0x` there
# means "will deploy", and if that is wrong CREATE3 reverts on an occupied address, which is loud.
set -eo pipefail

ADDRESS="${1:?usage: wait-for-code.sh <address> <rpc-url>}"
RPC="${2:?usage: wait-for-code.sh <address> <rpc-url>}"

# The read is tested by the `if`, never assigned bare: `set -e` gives an assignment the exit status
# of its command substitution, so `CODE=$(cast code …)` on its own line ends this script on the
# first failing read rather than retrying it. And `cast code` fails on exactly what this loop is
# for — a 429 from the load balancer, a 5xx, a reset, a timeout — so the failures are counted and
# named below instead.
ERRORS=0
for _ in $(seq 1 10); do
  if CODE=$(cast code "$ADDRESS" --rpc-url "$RPC" 2>/dev/null); then
    if [ "$CODE" != "0x" ]; then
      printf '%s' "$CODE"
      exit 0
    fi
  else
    ERRORS=$((ERRORS + 1))
  fi
  sleep 3
done

# To stderr, so a caller capturing stdout gets an empty string rather than a diagnostic it would
# then compare bytes against. The two outcomes are named separately because they want different
# responses: an address that stayed empty is a deploy that did not happen, while ten transport
# failures say nothing about the chain at all.
if [ "$ERRORS" -gt 0 ]; then
  echo "$ERRORS of 10 reads of $ADDRESS failed at the transport; the rest returned no code" >&2
else
  echo "no code at $ADDRESS after 10 attempts over ~30s" >&2
fi
exit 1
