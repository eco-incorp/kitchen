---
name: kitchen-release
description: Use to compute the next Kitchen package version or validate standalone EVM and Solana release artifacts.
---

# Kitchen release preflight

1. Select `release-kitchen-evm.yml` or `release-kitchen-svm.yml` for the package. Use `main` and the owner-approved existing baseline tag for that package. If the baseline is absent, wrong for the package, below its released version floor, or not in `main` history, stop. Never synthesize or push a baseline tag.
2. Check the planned version against the existing package history. Preserve project-relative build paths and pinned toolchains. EVM evidence must include the affected Kitchen contracts, ABI bundle, address identity and Pot profile. Solana evidence must include the pinned SBF build, tests against the verifiable program artifact and generated IDL identity.
3. Report the selected baseline, source commit, planned version, and the checks actually performed. Preflight is read-only against GitHub and the chain. It does not publish a package, release, tag or deployment record, and cannot qualify an installed pair.

Use [release address identity](../../../docs/kitchen/release-addresses.md) to verify package inputs and [compatibility](../../../docs/kitchen/compatibility.md) for the separate rollout checks. Do not dispatch from a review task. Publication and production deployment are not available through these workflows.
