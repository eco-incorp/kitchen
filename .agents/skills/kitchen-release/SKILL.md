---
name: kitchen-release
description: Use when planning, validating, or publishing a standalone Kitchen EVM or SVM package release.
---

# Kitchen releases

1. Select `release-kitchen-evm.yml` or `release-kitchen-svm.yml` for the package. Use `main` and the owner-approved existing baseline tag for that package. If the baseline is absent, wrong for the package, below its released version floor, or not in `main` history, stop. Never synthesize or push a baseline tag.
2. Keep `publish` off for preflight. Set `plan_only` to compute the version without building. Otherwise the preflight builds and validates the candidate, if any. Report the baseline, source commit, planned version, and checks performed. Preflight needs no write credentials and uploads nothing.
3. After explicit authorization, dispatch with `publish: true` and `plan_only: false`. Approve only the intended source and baseline. The protected job rebuilds, tests and stages the exact manifest and artifacts in a draft. It rechecks `main`, the candidate tag, the approved baseline, and every package tag before promoting the draft. Confirm the GitHub Release asset digests, exact npm metadata, committed `LICENSE.md`, tarball integrity and `release-<version>` tag. The publisher does not move `latest`.
4. If publication fails after creating a tag, inspect the tag, GitHub Release and exact npm version before recovery. Do not delete or move the tag to retry. Report only what the readbacks confirmed.

## Baseline releases

A version that is installed and already on the package registry but has no release in this repository (EVM 1.5.0, SVM 1.1.0) is staged on GitHub by hand, only with the owner's authorization. Nothing is published to npm or GitHub Packages, no dist-tag changes, and the release workflows are not dispatched: at a baseline they plan no version.

1. The owner tags `<package>-v<version>` on the `main` commit whose sources reproduce the installed bytes. Never move the tag.
2. From a clean checkout of the tag, build with the toolchains pinned in the release workflow, exactly as its build step does. EVM: run the build step's `forge` commands, extract `abis.json` and copy `release-artifacts/pot-profile.json`; the Kitchen, Pot and Router creation code must match the installed deployment, and the KitchenProxy must match the installed proxy, which is the `kitchen-evm-v1.5.0` build pinned in `.github/evm-installed-proxy.json` when the tag builds a different one. SVM: run `solana-verify build <tag:svm export> --base-image "$VERIFY_IMAGE"` with no `--library-name`, then `anchor idl build -p kitchen -o <stage>/kitchen-idl.json -- --locked`. `kitchen.so` must equal the `soSha256` in the [deployment snapshot](../../../docs/kitchen/deployments/README.md); record `solana-verify get-executable-hash` as `EXECUTABLE_HASH`.
3. Run `node .github/scripts/kitchen-release-preflight.mjs assemble <stage> [program ID]` with `RELEASE_PACKAGE`, `VERSION`, `COMMIT` set to the tagged commit, and, for SVM, the build step's provenance variables. It writes `addresses.json` and a manifest with `sourceTag`, `addressesSha256` and every artifact digest.
4. Create the published release with `gh release create <tag> --verify-tag --title <tag>` and the staged manifest, addresses and artifacts, then read back every asset digest against the manifest. Never run the publisher for a baseline.

The regenerated IDL, `addresses.json` and manifest differ in bytes from the registry package of the same version: their doc comments and identity fields are this repository's. Program and contract bytes are the same. Registry consumers keep that package's digests; this repository's tooling reads the GitHub Release. Later releases build from `main` normally, with no obligation to keep a baseline's source layout.

## Owner setup

Configure `release-deploy` per [owner setup](../../../docs/kitchen/deployment.md#owner-setup). It uses one reviewer policy for all writes; the publish job uses the built-in token and no signing key. Grant the repository Write Actions access to each existing package, confirm consumer read access, and approve existing baseline tags before publishing.

Use [release address identity](../../../docs/kitchen/release-addresses.md) for package inputs. Release and CI do not depend on a counterpart or compatibility check. Do not dispatch from a review task.
