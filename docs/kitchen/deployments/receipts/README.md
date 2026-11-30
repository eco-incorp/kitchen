# Installed-pair receipts

Each receipt records that a protected Kitchen deploy run verified one exact installed Kitchen with one exact counterpart on one target. `installed-pair-v1-<target>-kitchen-<version>-counterpart-<version>-<digest>.json` is the receipt, byte for byte as the run uploaded it; `<digest>` starts its SHA-256. The `.provenance.json` beside it names the run, its attempt, the workflow and commit, and the artifact ID and digest GitHub recorded.

Add receipts only with `node .github/scripts/kitchen-pair-receipt.mjs record`, in a pull request, while the run's artifact is retained. Config CI checks every receipt against its provenance and refuses any change to a receipt already on the base branch; `receipt-provenance.yml`, run from the base branch, verifies newly added ones against their GitHub run and artifact. See [installed-pair receipt](../../deployment.md#installed-pair-receipt) for what a receipt binds and how it is checked.

Bootstrap, repair and unpaired record recovery verify no pair and have no receipt. A missing receipt is not evidence that a pair failed.
