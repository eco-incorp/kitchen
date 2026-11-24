# Kitchen, Pot and Router

The EVM Kitchen creates Pots, and the Router handles venue callbacks. A Pot calls a separate execution engine selected by the cook. The Solana Kitchen creates Pot accounts, stages code, and invokes the supplied program with the Pot signed. Kitchen does not ship an execution engine.

## Build and test

Install the pinned Foundry and EVM dependencies. In `evm`:

```sh
forge build src/Pot.sol
node script/generate-kitchen-pot-profile.mjs --check
forge build src/Kitchen.sol src/KitchenProxy.sol src/Pot.sol src/Router.sol
forge test --match-path 'test/{kitchen,router}/**'
forge test --isolate --match-contract '^KitchenCreate3LifecycleTest$'
```

Router fork suites need `RUN_FORK_TESTS` and their own archive RPCs. Ordinary tests need neither.
In `svm`, use the pinned Rust and Solana tools and the checked-in workspace lockfile.
Do not resolve dependencies from scratch.

```sh
cargo build-sbf --manifest-path programs/kitchen/Cargo.toml -- --locked
cargo test -p kitchen --locked
```

These local tests use a stand-in execution program. They do not replace the mandatory released-pair checks for EVM and Solana deployments. Run the deployment preflight with the matching released Kitchen and execution engine, and require the post-deploy cook check before recording a successful deployment. Start rehearsals with `dry_run`. Do not infer on-chain identity from a package version.

- [Networks](chains.md), [historical deployment snapshots](deployments/README.md), and [address identity](release-addresses.md)
- [Compatibility](compatibility.md), [fees](../kitchen-fees.md), and [signed cooks](../signed-cooks.md)
- [Router generation 4](../router-gen4.md) and [Maverick swaps](../maverick-bounded-swaps.md)
