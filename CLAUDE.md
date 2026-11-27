# Kitchen

Build and test from [`evm/` and `svm/`](docs/kitchen/README.md). Keep project-relative source paths, compiler options, and dependency pins stable. Changes to deployed Solidity comments and imported files change creation code. Use the checked-in Pot profile generator, never edit its outputs by hand.

- Release, baseline, or package publication: use [Kitchen release](.agents/skills/kitchen-release/SKILL.md). Release does not depend on a counterpart.
- Deployment, upgrade, bootstrap, or a manual compatibility check: use [Kitchen deploy](.agents/skills/kitchen-deploy/SKILL.md). Require an unsigned cook against the exact deployed counterpart, or prove absence for an eligible bootstrap or repair. Verify the installed Kitchen in either case.
- Keep only Kitchen source and fixtures, approved interface and package references, and upstream dependencies here. Review every added file, binary fixture, commit message, and PR description before publishing. Keep private source, artifacts, and validation tooling outside this repository.
