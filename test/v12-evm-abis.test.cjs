// Unit tests for `.github/scripts/v12-evm-abis.mjs`, the extractor that turns a `forge build` into
// the release's `abis.json`. What they pin is the guard that has no other observer: the bundle names
// a SOURCE, not a filename, and `out/<base>.sol/<Name>.json` is keyed by the declaring file's
// basename — so two same-named files anywhere in the tree contend for one artifact path and the
// bundle would ship whichever the compilation happened to reach.
//
// CI runs the extractor against a real `out/`, which proves the paths resolve on the
// tree as it stands. It cannot prove the source assertion FIRES, because a green tree is exactly the
// case where it does not — hence synthetic artifacts here.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const SCRIPT = join(__dirname, "..", ".github", "scripts", "v12-evm-abis.mjs");

// What the release ships, with the artifact path each is read from and the source that must have
// produced it. Restated rather than imported: the script is ESM and this suite is CJS, and a test
// that reads its expectation out of the code under test asserts nothing.
const BUNDLED = {
  IHandlers: { file: "IHandlers.sol", source: "src/interfaces/IHandlers.sol", deployable: false },
  IRouter: { file: "IRouter.sol", source: "src/interfaces/IRouter.sol", deployable: false },
  Kitchen: { file: "Kitchen.sol", source: "src/Kitchen.sol", deployable: true },
  KitchenProxy: { file: "KitchenProxy.sol", source: "src/KitchenProxy.sol", deployable: true },
  Pot: { file: "Pot.sol", source: "src/Pot.sol", deployable: true },
  Router: { file: "Router.sol", source: "src/Router.sol", deployable: true },
};

const artifact = (name, source, deployable, viaIR = true) => ({
  abi: [{ type: "function", name: `probe${name}`, inputs: [], outputs: [] }],
  // An interface compiles to empty bytecode, which is what makes `bytecode` absent from its bundle
  // entry rather than present as "0x".
  bytecode: { object: deployable ? "0xdeadbeef" : "0x", linkReferences: {} },
  metadata: {
    compiler: { version: "0.8.27+commit.40a35a09" },
    settings: {
      compilationTarget: { [source]: name },
      evmVersion: "cancun",
      optimizer: { enabled: true, runs: 1000 },
      viaIR,
    },
  },
});

// A synthetic `out/` tree. `edit` receives each artifact before it is written, so a case states the
// single thing it breaks and inherits a well-formed tree for everything else.
// `out/` in a real build also holds every test contract, mock and transitively-compiled dependency
// interface, so the fixture carries some: without them, "and nothing else" is a claim the tree
// cannot contradict, and a script that shipped whatever it found would still pass.
const DECOYS = {
  IERC20: { file: "IERC20.sol", source: "lib/openzeppelin-contracts/contracts/token/ERC20/IERC20.sol" },
  KitchenSwapTest: { file: "KitchenSwap.t.sol", source: "test/kitchen/KitchenSwap.t.sol" },
  MockV3Pool: { file: "MockV3Pool.sol", source: "test/mocks/MockV3Pool.sol" },
};

const write = (dir, file, name, json) => {
  mkdirSync(join(dir, file), { recursive: true });
  writeFileSync(join(dir, file, `${name}.json`), JSON.stringify(json));
};

const outTree = (edit = () => {}) => {
  const dir = mkdtempSync(join(tmpdir(), "v12-evm-abis-"));

  for (const [name, { file, source, deployable, viaIR }] of Object.entries(BUNDLED)) {
    const json = artifact(name, source, deployable, viaIR);
    edit(name, json);
    write(dir, file, name, json);
  }
  for (const [name, { file, source }] of Object.entries(DECOYS)) {
    write(dir, file, name, artifact(name, source, true));
  }

  return dir;
};

const extract = (dir) => {
  const outFile = join(dir, "abis.json");
  const stdout = execFileSync(process.execPath, [SCRIPT, dir, outFile], {
    encoding: "utf8",
    env: { ...process.env, VERSION: "0.0.0-test", COMMIT: "0".repeat(40) },
  });

  return { bundle: JSON.parse(readFileSync(outFile, "utf8")), stdout };
};

// The expected message is asserted, not only a non-zero exit. Every guard here is one `if` away from
// being a *different* failure — an undefined `abi` still crashes the summary line, a fabricated
// artifact still trips the toolchain comparison — so "it exited non-zero" cannot distinguish the
// guard firing from the damage surfacing two lines later, and a removed guard would look caught.
const failure = (dir, message) =>
  assert.throws(
    () => extract(dir),
    (error) => {
      assert.ok(error.status > 0, `must exit non-zero, got ${error.status}`);
      assert.match(error.stderr, message);

      return true;
    },
  );

test("the bundle holds sauce's own contracts and nothing else", () => {
  const dir = outTree();
  try {
    const { bundle } = extract(dir);

    // A literal, not `Object.keys(BUNDLED)`: the fixture also writes DECOYS, so the point of this
    // assertion is that the bundle holds these and none of those.
    assert.deepEqual(Object.keys(bundle.contracts), ["IHandlers", "IRouter", "Kitchen", "KitchenProxy", "Pot", "Router"]);
    for (const [name, { source, deployable }] of Object.entries(BUNDLED)) {
      assert.equal(bundle.contracts[name].source, source, name);
      assert.equal("bytecode" in bundle.contracts[name], deployable, name);
    }
    // The KITCHEN's package: these contracts version with it, and the deploy pipeline refuses a
    // release whose manifest names another package.
    assert.equal(bundle.package, "kitchen-evm");
    assert.equal(bundle.toolchain.solc, "0.8.27+commit.40a35a09");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The finding this exists for. `Router.sol` is not a unique name in a Foundry tree — a test, a
// submodule, or a submodule's own submodule may declare one, and forge writes them all to
// `out/Router.sol/Router.json`. Reading the artifact whose path resolves is not the same as reading
// the artifact the release means, and the difference is invisible in a green build.
test("an artifact compiled from another same-named file is fatal", () => {
  const dir = outTree((name, json) => {
    if (name === "Router") {
      json.metadata.settings.compilationTarget = { "lib/somewhere/Router.sol": "Router" };
    }
  });
  try {
    failure(dir, /Router: artifact was compiled from lib\/somewhere\/Router\.sol, expected src\/Router\.sol/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The complement: an entry that stops being emitted at all — a rename, a file split — must fail here
// rather than produce a bundle a consumer discovers is short at runtime.
test("a missing artifact is fatal", () => {
  const dir = outTree();
  try {
    rmSync(join(dir, "Pot.sol"), { recursive: true });
    failure(dir, /Pot: cannot read .*Pot\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Every artifact in one `forge build` shares its compiler settings, so disagreement means `out/`
// mixes builds — and the bundle's `toolchain` block would then describe only whichever it read first.
test("artifacts from two different builds are fatal", () => {
  const dir = outTree((name, json) => {
    if (name === "Pot") {
      json.metadata.settings.optimizer = { enabled: true, runs: 200 };
    }
  });
  try {
    failure(dir, /out\/ mixes builds/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A cached transparent-proxy artifact from the former legacy profile must not enter a UUPS bundle.
test("a legacy-codegen KitchenProxy artifact is fatal", () => {
  const dir = outTree((name, json) => {
    if (name === "KitchenProxy") {
      json.metadata.settings.viaIR = false;
    }
  });
  try {
    failure(dir, /out\/ mixes builds/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Reject unlinked creation bytecode before a consumer tries to deploy it.
test("unlinked library references are fatal", () => {
  const dir = outTree((name, json) => {
    if (name === "Router") {
      json.bytecode.linkReferences = { "src/L.sol": { L: [{ start: 0, length: 20 }] } };
    }
  });
  try {
    failure(dir, /Router: bytecode has unlinked library references/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The two shape guards. Either omission would otherwise reach the bundle as a missing key, and a
// consumer discovers it at `encodeFunctionData` or `deployContract` time rather than here.
test("an artifact with no abi array is fatal", () => {
  const dir = outTree((name, json) => {
    if (name === "IRouter") {
      delete json.abi;
    }
  });
  try {
    failure(dir, /IRouter: artifact has no abi array/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an artifact with no bytecode.object is fatal", () => {
  const dir = outTree((name, json) => {
    if (name === "Router") {
      json.bytecode = {};
    }
  });
  try {
    failure(dir, /Router: artifact has no bytecode\.object/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
