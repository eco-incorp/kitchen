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

The local interface tests use a stand-in execution program. Deployment uses the exact Kitchen release and independently verifies the installed Kitchen. Start with the unsigned preflight in the [deployment guide](deployment.md); a package version alone does not prove on-chain identity.

- [Networks](chains.md), [historical deployment snapshots](deployments/README.md), and [address identity](release-addresses.md)
- [Compatibility](compatibility.md), [fees](../kitchen-fees.md), and [signed cooks](../signed-cooks.md)
- [Router generation 4](../router-gen4.md) and [Maverick swaps](../maverick-bounded-swaps.md)
