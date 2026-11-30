// Bundles the v12-evm contract ABIs (plus creation bytecode, where there is any) into the single
// `abis.json` asset attached to the Kitchen release.
//
// Usage: node .github/scripts/v12-evm-abis.mjs <forge-out-dir> <output-file>
//        VERSION and COMMIT are read from the environment.
//
// WHY THIS EXISTS. A consumer that only needs static JSON — the ABI to encode a call, the creation
// bytecode to deploy a local instance — had to install Foundry and `forge build` the Solidity tree
// out of a pinned git checkout to get it. The release now carries it, so the toolchain is this
// pipeline's problem rather than every downstream package's.
//
// WHY NOT THE FORGE ARTIFACT VERBATIM. `out/<File>.sol/<Name>.json` also carries `deployedBytecode`,
// `sourceMap`, `methodIdentifiers`, `rawMetadata` and the full solc metadata blob — an order of
// magnitude of bytes nothing downstream reads, and the metadata records the compilation's source
// paths. Only `abi` and `bytecode.object` are extracted.
//
// WHY ONE BUNDLE RATHER THAN ONE FILE PER CONTRACT. A consumer fetches one asset instead of four and
// cannot end up with a half-synced set, and the release's asset list stays short enough to read.
// Output is pretty-printed with sorted contract keys, so two releases still diff as ordinary text,
// and splitting the bundle back into per-contract files is one `jq` line (see the release notes).
//
// SAUCE'S OWN CONTRACTS ONLY. An OpenZeppelin or Uniswap interface has nothing to do with the
// kitchen version, and this release is not their distribution channel — a consumer that wants
// `IERC20` takes it from OpenZeppelin. They are in `out/` because `Router` imports them, not because
// they belong to this release.
//
// CONTRACTS is EXPLICIT, and a missing entry is fatal. `out/` also holds every test contract, mock
// and transitively-compiled dependency interface, so a glob would ship them; and an ABI that
// silently stops being emitted — a rename, a file split — must fail rather than produce a bundle a
// consumer discovers is short at runtime. CI runs this on every PR for that reason.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// name -> the artifact's path within the forge out/ tree, and the source that must have produced it.
//
// The `source` half is load-bearing, not documentation. `out/<base>.sol/<Name>.json` is keyed by the
// declaring file's BASENAME, so it is not unique per source: any two `Foo.sol` anywhere in the tree —
// `src/`, a test, a submodule, a submodule's own submodule — write the same artifact path, and which
// one is there depends on which the compilation happened to reach. Asserting the pair against solc's
// `compilationTarget` is what makes the bundle name a source rather than a filename.
const CONTRACTS = {
  IHandlers: { path: "IHandlers.sol/IHandlers.json", source: "src/interfaces/IHandlers.sol" },
  IRouter: { path: "IRouter.sol/IRouter.json", source: "src/interfaces/IRouter.sol" },
  Kitchen: { path: "Kitchen.sol/Kitchen.json", source: "src/Kitchen.sol" },
  KitchenProxy: { path: "KitchenProxy.sol/KitchenProxy.json", source: "src/KitchenProxy.sol" },
  Pot: { path: "Pot.sol/Pot.json", source: "src/Pot.sol" },
  Router: { path: "Router.sol/Router.json", source: "src/Router.sol" },
};

const [outDir, outFile] = process.argv.slice(2);
if (!outDir || !outFile) {
  console.error("usage: v12-evm-abis.mjs <forge-out-dir> <output-file>");
  process.exit(1);
}

const version = process.env.VERSION;
const commit = process.env.COMMIT;
if (!version || !commit) {
  console.error("VERSION and COMMIT must be set");
  process.exit(1);
}

const readArtifact = (name, relative) => {
  const path = resolve(outDir, relative);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (cause) {
    throw new Error(`${name}: cannot read ${path} — did \`forge build\` run? (${cause.message})`);
  }
};

// solc's `compilationTarget` is repo-relative (`src/Pot.sol`, `lib/openzeppelin-contracts/…`), so it
// names the source without leaking the build machine's filesystem — and it is the only thing in the
// artifact that says which of several same-named files this one came from.
const sourceOf = (name, expected, artifact) => {
  const targets = Object.entries(artifact.metadata?.settings?.compilationTarget ?? {});
  const entry = targets.find(([, contract]) => contract === name);
  if (!entry) {
    throw new Error(`${name}: artifact declares no compilationTarget for it`);
  }
  if (entry[0] !== expected) {
    throw new Error(
      `${name}: artifact was compiled from ${entry[0]}, expected ${expected} — ` +
        "a same-named file elsewhere in the tree now owns this artifact path",
    );
  }

  return entry[0];
};

// Reject unlinked library placeholders before shipping creation bytecode the consumer cannot deploy.
const creationBytecode = (name, artifact) => {
  const { object, linkReferences } = artifact.bytecode ?? {};
  if (typeof object !== "string" || !object.startsWith("0x")) {
    throw new Error(`${name}: artifact has no bytecode.object`);
  }
  if (Object.keys(linkReferences ?? {}).length > 0) {
    throw new Error(`${name}: bytecode has unlinked library references`);
  }

  // Interfaces compile to empty bytecode. Omitted rather than shipped as `"0x"`, so `bytecode`
  // being absent is what tells a consumer the entry is not deployable.
  return object === "0x" ? undefined : object;
};

// Read from the artifacts rather than declared here: this is the compiler that actually produced
// these bytes, and a build config change cannot leave the record stale. Every artifact in one
// `forge build` shares them, so a disagreement means the out/ tree mixes builds.
const toolchainOf = (artifact) => {
  const { compiler, settings } = artifact.metadata ?? {};

  return {
    solc: compiler?.version,
    evmVersion: settings?.evmVersion,
    optimizer: settings?.optimizer,
    viaIR: settings?.viaIR === true,
  };
};

const contracts = {};
const toolchains = {};
for (const [name, { path, source }] of Object.entries(CONTRACTS)) {
  const artifact = readArtifact(name, path);
  const bytecode = creationBytecode(name, artifact);

  if (!Array.isArray(artifact.abi)) {
    throw new Error(`${name}: artifact has no abi array`);
  }

  contracts[name] = {
    source: sourceOf(name, source, artifact),
    abi: artifact.abi,
    ...(bytecode === undefined ? {} : { bytecode }),
  };
  toolchains[name] = toolchainOf(artifact);
}

// Every bundled contract now uses the same IR compiler profile, including the UUPS proxy.
const [reference] = Object.keys(CONTRACTS);
const toolchain = toolchains[reference];
for (const [name, actual] of Object.entries(toolchains)) {
  if (JSON.stringify(actual) !== JSON.stringify(toolchain)) {
    throw new Error(
      `${name}: compiled with ${JSON.stringify(actual)}, ` +
        `${reference} with ${JSON.stringify(toolchain)} — out/ mixes builds, rebuild clean`,
    );
  }
}

if (!toolchain?.solc) {
  throw new Error("could not determine the solc version that produced these artifacts");
}

// Provenance travels with the bundle, not only in the sibling manifest: a consumer that vendors
// `abis.json` into its own tree can still answer which kitchen version these ABIs came from. The
// package name is the Kitchen's — these contracts version with it, not with the execution engine.
writeFileSync(
  outFile,
  `${JSON.stringify({ package: "kitchen-evm", version, commit, toolchain, contracts }, null, 2)}\n`,
);

for (const [name, entry] of Object.entries(contracts)) {
  const size = entry.bytecode === undefined ? "interface" : `${(entry.bytecode.length - 2) / 2} bytes`;
  console.log(`${name.padEnd(16)} ${String(entry.abi.length).padStart(3)} abi entries  ${size.padEnd(12)} ${entry.source}`);
}
console.log(`wrote ${outFile} — ${Object.keys(contracts).length} contracts, solc ${toolchain.solc}`);
