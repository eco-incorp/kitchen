---
name: kitchen-deploy
description: Use when rehearsing, approving, or verifying a Kitchen EVM or Solana deployment, upgrade, or first bootstrap.
---

# Kitchen deployments

1. Select `deploy-kitchen-evm.yml` or `deploy-kitchen-svm.yml` on `main`, or for a Kitchen EVM maintenance patch `deploy-kitchen-evm.yml` on its own line `releases/kitchen-evm/<major>.<minor>.x`. Select the canonical network and exact published Kitchen and counterpart versions. Verify the canonical Kitchen release, source tag on the dispatched branch, manifest and artifact digests. Do not select `latest` or infer one version from the other.
2. Leave `apply` off. Review the unsigned cook, CREATE3 cutover for EVM, and program identity, authority, capacity and fee plan for Solana. A dry run is not permission to write.
3. Allow unpaired bootstrap or narrow repair only when the target satisfies the [documented state and absence checks](../../../docs/kitchen/deployment.md#unpaired-bootstrap-and-repair). Report it as unpaired; check compatibility after the counterpart is installed.
4. With explicit authorization, enable `apply` and approve `release-deploy` for the exact plan. EVM chain writes require the sole issuance signer to own the Kitchen. Deploy, fee apply and activation share the writer lock. The job revalidates authority, state, artifacts and compatibility before signing. No release or CI step triggers this workflow.
5. After submission, check the separate `installed-pair` outcome; rehearsal is not installed proof. Record the run's [installed-pair receipt](../../../docs/kitchen/deployment.md#installed-pair-receipt) by pull request; for an already installed pair, use a `receipt_only` dispatch, which never deploys or publishes. If chain writes landed but record publication failed, use the documented `record_only` path. Recover any stranded buffer before retrying. Never overwrite a release record or a recorded receipt.

See [deployment inputs and owner setup](../../../docs/kitchen/deployment.md) and [compatibility](../../../docs/kitchen/compatibility.md). Use the manual check to verify exact released versions without signing or broadcasting. Deploy uses the same check, repeats it under the protected lock, and verifies installed state. Stop on missing identity, unknown target, or inconclusive simulation. Never substitute a manual pass flag or obtain cross-repository credentials. This skill is not deployment authorization.
