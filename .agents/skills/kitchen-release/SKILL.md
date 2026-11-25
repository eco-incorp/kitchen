---
name: kitchen-release
description: Use when planning, validating, or publishing a standalone Kitchen EVM or SVM package release.
---

# Kitchen releases

1. Select `release-kitchen-evm.yml` or `release-kitchen-svm.yml` for the package. Use `main` and the owner-approved existing baseline tag for that package. If the baseline is absent, wrong for the package, below its released version floor, or not in `main` history, stop. Never synthesize or push a baseline tag.
2. Keep `publish` off for preflight. Set `plan_only` to compute the version without building. Otherwise the preflight builds and validates the candidate, if any. Report the baseline, source commit, planned version, and checks performed. Preflight needs no write credentials and uploads nothing.
3. After explicit authorization, dispatch with `publish: true` and `plan_only: false`. Approve only the intended source and baseline. The protected job rebuilds, tests, signs the exact manifest and stages the release artifacts in a draft. It rechecks `main`, the candidate tag, the approved baseline, and every package tag before promoting the draft. Confirm the uploaded bytes, signature, exact npm metadata, committed `LICENSE.md`, tarball integrity and `release-<version>` tag. The publisher does not move `latest`.
4. If publication fails after creating a tag, inspect the tag, GitHub Release and exact npm version before recovery. Do not delete or move the tag to retry. Report only what the readbacks confirmed.

## Owner setup

Create `kitchen-evm-release` and `kitchen-svm-release` with required reviewers and a `main` branch restriction. Only those environments get the Kitchen release and package write credentials and `KITCHEN_RELEASE_SIGNING_KEY`. Pin the matching Ed25519 public key in `KITCHEN_RELEASE_PUBLIC_KEY`; never take a verification key from release contents. Confirm package ownership, repository linkage and consumer read access. The approved baseline tags must already exist in Kitchen.

Use [release address identity](../../../docs/kitchen/release-addresses.md) for package inputs. Release and CI do not depend on a counterpart or compatibility check. Do not dispatch from a review task.
