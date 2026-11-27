#!/usr/bin/env bash
# Runs a read repeatedly until it answers an expected value, tolerating an RPC that has not caught
# up. Prints what it last saw, and fails after roughly 30 seconds.
#
#   ACTUAL=$(.github/scripts/wait-for-value.sh "$EXPECTED" cast call "$A" "sig()(type)" --rpc-url "$R") \
#     || { ...refuse, reporting $ACTUAL... }
#
# WHY THIS EXISTS ALONGSIDE wait-for-code.sh. That one loops while a read says `0x`, which is
# unambiguous: nothing is there. These reads are worse — a node that has not seen the block answers
# with the PREVIOUS value, which is a well-formed answer. On the kitchen's upgrade path that is the
# whole exposure: the proxy's code predates the upgrade, so waiting for code returns on attempt 1
# regardless, and the implementation-slot read one line later can hand back the OLD implementation.
# The step then refuses a correct upgrade, after the transaction is already broadcast.
#
# RETRYING A MISMATCH IS SOUND HERE, AND ONLY HERE, because the expected value is one this pipeline
# just wrote. A mismatch is either a lagging node — which the retry fixes — or someone else changing
# the same thing underneath us, which the retry does not hide: after the bound it fails with the same
# verdict it would have reached immediately, and prints what it saw. Do not use this to wait for a
# value nobody has committed to.
#
# Comparison is case-insensitive, since `cast` checksums addresses and callers pass them either way.
set -eo pipefail

EXPECTED="${1:?usage: wait-for-value.sh <expected> <command...>}"
shift
[ "$#" -gt 0 ] || { echo "usage: wait-for-value.sh <expected> <command...>" >&2; exit 2; }

lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

ACTUAL=""
ERRORS=0
for _ in $(seq 1 10); do
  # In the `if` rather than assigned bare: under `set -e` an assignment takes its substitution's
  # status, so one transport failure would end the loop this exists to run. A failure is counted
  # instead, so the diagnostic can say whether the reads disagreed or never landed.
  if ACTUAL=$("$@" 2>/dev/null); then
    if [ "$(lower "$ACTUAL")" = "$(lower "$EXPECTED")" ]; then
      printf '%s' "$ACTUAL"
      exit 0
    fi
  else
    ACTUAL=""
    ERRORS=$((ERRORS + 1))
  fi
  sleep 3
done

# On stdout as well, so the caller can name what it actually saw in its own refusal.
printf '%s' "$ACTUAL"
if [ "$ERRORS" -gt 0 ]; then
  echo "expected $EXPECTED; $ERRORS of 10 reads failed at the transport, last value '$ACTUAL'" >&2
else
  echo "expected $EXPECTED, last saw '$ACTUAL' after 10 attempts over ~30s" >&2
fi
exit 1
