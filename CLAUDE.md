# Kitchen

Build and test from [`evm/` and `svm/`](docs/kitchen/README.md). Keep project-relative source paths, compiler options, and dependency pins stable. Changes to deployed Solidity comments and imported files change creation code. Use the checked-in Pot profile generator, never edit its outputs by hand.

- Release preflight: follow [Kitchen release checks](.agents/skills/kitchen-release/SKILL.md) for version planning and artifact validation. Never seed a missing baseline tag or publish from a preflight.
- Deployments and upgrades: read [compatibility](docs/kitchen/compatibility.md) and the target's deployment record. Qualify the exact released pair before a byte-changing upgrade or Router switch. Verify the installed pair before claiming success. Keep bootstrap and identical-byte fee repair distinct from qualification.
- Keep only Kitchen source and fixtures, approved interface and package references, and upstream dependencies here. Review every added file, binary fixture, commit message, and PR description before publishing. Keep private source, artifacts, and validation tooling outside this repository.
