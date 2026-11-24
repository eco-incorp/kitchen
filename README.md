# Kitchen

Kitchen creates and manages Pots on EVM and Solana. Pots run a caller-supplied execution program. The EVM Router handles swap callbacks on behalf of a Pot. This repository does not ship an execution engine.

- [`evm/`](evm): Solidity Kitchen, KitchenProxy, Pot and Router.
- [`svm/`](svm): Solana Kitchen program and Pot accounts.
- [Build and test](docs/kitchen/README.md): pinned toolchains and commands, run from the respective project root.
- [Networks](docs/kitchen/chains.md), [deployment snapshots](docs/kitchen/deployments/README.md), and [release address identity](docs/kitchen/release-addresses.md).
- [Compatibility and upgrades](docs/kitchen/compatibility.md), [signed cooks](docs/signed-cooks.md), and [Router integration](docs/router-gen4.md).

Pin `@eco-incorp/kitchen-evm` for the EVM ABI or `@eco-incorp/kitchen-svm` for the Solana IDL to the version matching the target deployment. The historical snapshots identify original release tags and on-chain records; this repository did not host those releases. Confirm live code, account and Router identity before signing or funding.

Deployments on both targets require the mandatory checks against a matching released Kitchen and execution engine. Local stand-in tests are not a substitute. Run the released-pair preflight before deployment and the paired cook check before reporting success.

See [LICENSE.md](LICENSE.md).
