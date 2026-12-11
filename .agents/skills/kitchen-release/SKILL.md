---
name: kitchen-release
description: Use when planning, validating, or publishing a standalone Kitchen EVM or SVM package release.
---

# Kitchen releases

1. Select `release-kitchen-evm.yml` or `release-kitchen-svm.yml` for the package. Use `main` and the owner-approved existing baseline tag for that package, or, for an EVM patch, a [maintenance branch](#maintenance-patches). If the baseline is absent, wrong for the package, below its released version floor, or not in the dispatched branch's history, stop. Never synthesize or push a baseline tag.
2. Keep `publish` off for preflight. Set `plan_only` to compute the version without building. Otherwise the preflight builds and validates the candidate, if any. Report the baseline, source commit, planned version, and checks performed. Preflight needs no write credentials and uploads nothing.
3. After explicit authorization, dispatch with `publish: true` and `plan_only: false`. Approve only the intended source and baseline. The protected job rebuilds, tests and stages the exact manifest and artifacts in a draft. It rechecks the dispatched branch tip, the candidate tag, the approved baseline, and every package tag before promoting the draft. GitHub marks the release Latest only when no published version of the package is higher. Confirm the GitHub Release asset digests, the Latest readback, exact npm metadata, committed `LICENSE.md`, tarball integrity and `release-<version>` tag. The publisher does not move npm `latest`, and refuses a lower maintenance patch that npm `latest` points at.
4. If publication fails after creating a tag, inspect the tag, GitHub Release and exact npm version before recovery. Do not delete or move the tag to retry. Report only what the readbacks confirmed.

## Maintenance patches

An EVM patch for an older line is released, deployed and verified on its protected branch `releases/kitchen-evm/<major>.<minor>.x`, using that branch's tooling. A repository admin cuts the branch at the line's latest release tag; nobody else can create release branches. Release, deploy, verification and their approvals accept only `main` or that exact branch shape, for `kitchen-evm` only, and a job on a line handles only that line's releases.

- The branch rules must restrict creation, deletion and force-push and require a pull request with at least one approval ([owner setup](../../../docs/kitchen/deployment.md#owner-setup)). The publisher reads them before creating any tag, and deploy reads them again; either refuses an unprotected line, including one under classic branch protection only.
- The baseline must be the latest stable tag of the branch's line, and the commits since it may only need a patch. A `feat` or breaking change fails the plan; ship it as a minor from `main`.
- On any branch, a planned patch may not land below any tag of its line, prereleases included; only stable tags choose the baseline, so `1.5.1` still ships after `1.5.1-rc.1`. If `main` would plan `1.5.1` after `kitchen-evm-v1.5.2` shipped from a maintenance branch, the plan fails: release a minor from `main` instead.
- A release is GitHub Latest only if no published, non-prerelease GitHub Release of its package is higher; npm `latest` stays where it is. EVM and SVM publication share one concurrency group because Latest is repository-wide: dispatch one publisher at a time, since a newly queued one cancels one already pending.
- Deploy, verify and update the EVM fee of the patch by dispatching `deploy-kitchen-evm.yml`, `verify-kitchen-evm.yml` and `update-kitchen-fee.yml` (EVM chains only) on the same line. `main` refuses a line's tag, and a line refuses another line's tag. Record its installed-pair receipt with `kitchen-pair-receipt.mjs record --branch releases/kitchen-evm/<major>.<minor>.x` by pull request into that line.

## Baseline releases

A version that is installed and already on the package registry but has no release in this repository (EVM 1.5.0, SVM 1.1.0) is staged on GitHub by hand, only with the owner's authorization. Nothing is published to npm or GitHub Packages, no dist-tag changes, and the release workflows are not dispatched: at a baseline they plan no version.

1. The owner tags `<package>-v<version>` on the `main` commit whose sources reproduce the installed bytes. Never move the tag.
2. From a clean checkout of the tag, build with the toolchains pinned in the release workflow, exactly as its build step does. EVM: run the build step's `forge` commands, extract `abis.json` and copy `release-artifacts/pot-profile.json`; the Kitchen, KitchenProxy, Pot and Router creation code must match the installed deployment. SVM: run `solana-verify build <tag:svm export> --base-image "$VERIFY_IMAGE"` with no `--library-name`, then `anchor idl build -p kitchen -o <stage>/kitchen-idl.json -- --locked`. `kitchen.so` must equal the `soSha256` in the [deployment snapshot](../../../docs/kitchen/deployments/README.md); record `solana-verify get-executable-hash` as `EXECUTABLE_HASH`.
3. Run `node .github/scripts/kitchen-release-preflight.mjs assemble <stage> [program ID]` with `RELEASE_PACKAGE`, `VERSION`, `COMMIT` set to the tagged commit, and, for SVM, the build step's provenance variables. It writes `addresses.json` and a manifest with `sourceTag`, `addressesSha256` and every artifact digest.
4. Create the published release with `gh release create <tag> --verify-tag --title <tag>` and the staged manifest, addresses and artifacts, then read back every asset digest against the manifest. Never run the publisher for a baseline.

The regenerated IDL, `addresses.json` and manifest differ in bytes from the registry package of the same version: their doc comments and identity fields are this repository's. Program and contract bytes are the same. Registry consumers keep that package's digests; this repository's tooling reads the GitHub Release. Later releases build from `main` normally, with no obligation to keep a baseline's source layout.

## Owner setup

Configure `release-deploy` per [owner setup](../../../docs/kitchen/deployment.md#owner-setup). It uses one reviewer policy for all writes; the publish job uses the built-in token and no signing key. Grant the repository Write Actions access to each existing package, confirm consumer read access, and approve existing baseline tags before publishing.

Use [release address identity](../../../docs/kitchen/release-addresses.md) for package inputs. Release and CI do not depend on a counterpart or compatibility check. Do not dispatch from a review task.
