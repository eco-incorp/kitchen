# Kitchen

Kitchen creates and manages Pots on EVM and Solana. Pots run a caller-supplied execution program. The EVM Router handles swap callbacks on behalf of a Pot. This repository does not ship an execution engine or its source; test fixtures include compiled engine bytecode.

- [`evm/`](evm): Solidity Kitchen, KitchenProxy, Pot and Router.
- [`svm/`](svm): Solana Kitchen program and Pot accounts.
- [Build and test](docs/kitchen/README.md): pinned toolchains and commands, run from the respective project root.
- [Networks](docs/kitchen/chains.md), [deployment snapshots](docs/kitchen/deployments/README.md), and [release address identity](docs/kitchen/release-addresses.md).
- [Compatibility and upgrades](docs/kitchen/compatibility.md), [signed cooks](docs/signed-cooks.md), and [Router integration](docs/router-gen4.md).

Pin `@eco-incorp/kitchen-evm` for the EVM ABI or `@eco-incorp/kitchen-svm` for the Solana IDL to the version matching the target deployment. The historical snapshots identify original release tags and on-chain records; this repository did not host those releases. Confirm live code, account and Router identity before signing or funding.

Kitchen CI and release run independently. [Deployment](docs/kitchen/deployment.md) runs the same unsigned compatibility check as the manual workflow. A successful rehearsal does not verify an installed pair.

The owner-approved Solana baseline tag marks the repository import, not the deployed 1.1.0 executable. See the [Kitchen release skill](.agents/skills/kitchen-release/SKILL.md) before planning a release.

Kitchen is source-available, not open source: see [LICENSE.md](LICENSE.md), the Eco, Inc.
Proprietary License 1.1. Among Kitchen's deployable contracts, the one exception is
`evm/src/KitchenProxy.sol`, a plain ERC-1967 proxy that keeps the MIT license it was released under.
The Kitchen repository notice at the end of `LICENSE.md` states this exception with the MIT terms. The
file is unchanged from `kitchen-evm-v1.5.0` and compiles to that release's proxy bytes. Other files,
such as interfaces and tests, declare their own licenses in their headers. Interfaces that third
parties publish under their own licenses are listed, with their notices, in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
