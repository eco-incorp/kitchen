const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { test } = require("node:test");

const { keccak_256 } = require("@noble/hashes/sha3.js");

const SCRIPT = resolve(__dirname, "..", ".github", "scripts", "evm-addresses.mjs");
const IDENTITY = require(resolve(__dirname, "..", ".github", "evm-deploy-identity.json"));

// The identity Base was deployed under. Only the generations differ from the committed file, and
// they are written out rather than spread from it so that a future bump cannot silently follow.
const BASE_IDENTITY = { ...IDENTITY, routerGeneration: 1, kitchenGeneration: 1 };

const run = (args) =>
  JSON.parse(execFileSync("node", [SCRIPT, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));

// `--identity` is the script's own hook for this: the file is data it reads, not a constant it
// carries, which is what lets a test name the generations instead of inheriting them.
const runAs = (identity, args) => {
  const dir = mkdtempSync(join(tmpdir(), "evm-addresses-identity-"));
  try {
    const file = join(dir, "identity.json");
    writeFileSync(file, JSON.stringify(identity));

    return run([...args, "--identity", file]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const refuses = (args) => {
  try {
    execFileSync("node", [SCRIPT, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    return error.stderr ?? "";
  }

  return null;
};

test("CREATE3 derivation reproduces the historical generation-1 addresses", () => {
  const addresses = runAs(BASE_IDENTITY, [
    "--package",
    "kitchen-evm",
    "--version",
    "0.5.0",
    "--commit",
    "0".repeat(40),
  ]);
  const { router, kitchen, kitchenImplementation } = addresses.contracts;

  assert.equal(router.address, "0xE1A4a7FfbFf9f66D614fC755CE4D33B457dA0A74");
  assert.equal(kitchen.address, "0xB7123F22a65cFF970f6BAE3687a9ED4EB76aE357");
  assert.equal(kitchenImplementation.address, "0x689C44cC7E798a89E3ee9c945B3D4327DFD4c28d");
  assert.equal(Object.hasOwn(addresses.contracts, "proxyAdmin"), false, "UUPS releases deploy no ProxyAdmin");
});

// The Router and the proxy carry a GENERATION rather than a version, which is the property every
// Pot address depends on: a kitchen release must not move them. Asserted by deriving two versions
// and comparing — under the version derivation of releases up to 1.0.0 the implementation must move,
// the other two must not.
test("by version, as up to kitchen-evm 1.0.0, a version moves only the implementation", () => {
  const of = (version) =>
    run(["--package", "kitchen-evm", "--version", version, "--commit", "0".repeat(40)]).contracts;
  const first = of("0.5.0");
  const second = of("0.9.3");

  assert.equal(first.router.address, second.router.address, "the Router must not move");
  assert.equal(first.kitchen.address, second.kitchen.address, "the proxy must not move");
  assert.equal(Object.hasOwn(first, "proxyAdmin"), false);
  assert.equal(Object.hasOwn(second, "proxyAdmin"), false);
  assert.notEqual(
    first.kitchenImplementation.address,
    second.kitchenImplementation.address,
    "the implementation must move with the version",
  );
});

// A generation is the one input that abandons a LIVE address on purpose, so the committed value and
// the address it lands on are pinned together: the test above proves generation 1 is what Base
// holds, and this proves the Router has moved off it and says where to. Reverting the field, or
// bumping it again without meaning to, fails here rather than at a deploy that cannot be undone.
test("the committed Router and UUPS Kitchen generations move off their historical addresses", () => {
  const { router, kitchen } = run([
    "--package",
    "kitchen-evm",
    "--version",
    "1.0.0",
    "--commit",
    "0".repeat(40),
  ]).contracts;

  assert.equal(IDENTITY.routerGeneration, 4, "premise: the committed Router generation");
  assert.equal(router.address, "0x0542D51Fc0b7666B4FF7Ea12646BF30d1D2C4E49");
  assert.notEqual(
    router.address.toLowerCase(),
    "0xe1a4a7ffbff9f66d614fc755ce4d33b457da0a74",
    "generation 4 must not land on the occupied generation-1 address",
  );
  const at = (routerGeneration) =>
    runAs({ ...IDENTITY, routerGeneration }, ["--package", "kitchen-evm", "--version", "1.0.0", "--commit", "0".repeat(40)])
      .contracts;
  const previous = at(3);
  assert.equal(previous.router.address, "0x9201aF06536Cb4819cf1F08aE7063c5997D87459");
  assert.notEqual(router.address, previous.router.address, "generation 3 is occupied by the live SwapParams Router");
  assert.equal(at(2).router.address, "0xB820759EDD59318C2BD8B303C51Ad0E5176B608D", "generation 2 is occupied too");
  assert.equal(kitchen.address, previous.kitchen.address, "the existing UUPS proxy stays put");
  assert.equal(IDENTITY.kitchenGeneration, 2, "UUPS needs a new immutable proxy runtime");
  assert.equal(kitchen.address, "0x19845b22989150E6B09dE55a661295Dd9188506b");
  assert.notEqual(kitchen.address, "0xB7123F22a65cFF970f6BAE3687a9ED4EB76aE357");
  assert.equal(kitchen.proxyKind, "uups");
  assert.equal(kitchen.generation, 2);
});

const bytes = (hex) => Buffer.from(hex.slice(2), "hex");
const keccak = (...parts) => `0x${Buffer.from(keccak_256(Buffer.concat(parts.map(bytes)))).toString("hex")}`;
const word = (address) => `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;

// kitchen-evm 1.0.0's implementation is live on every generation-2 mainnet at the address its VERSION
// derives (the release's `addresses.json`). Content addressing is for the releases after it; this is
// what keeps a rerun of 1.0.0, and anything reading its record, pointed where it was deployed.
test("kitchen-evm 1.0.0's implementation keeps its live, version-derived address", () => {
  const { kitchenImplementation } = run([
    "--package",
    "kitchen-evm",
    "--version",
    "1.0.0",
    "--commit",
    "0".repeat(40),
  ]).contracts;

  assert.equal(kitchenImplementation.address, "0x07E7dfc8389269EC5cd796E55e408aDB98D365c2");
  assert.equal(kitchenImplementation.rawSalt, "0x6ab56944462222a2405ffb87d01a29e37890abc3004b69746368656e49010000");
  assert.equal(kitchenImplementation.addressing, "version");
});

// From the release after 1.0.0 the implementation's salt is its initcode's hash: `0x00` where a name
// would start (a name always starts with a letter, so no named salt can match) and then the first
// ten bytes of keccak256(initcode). One build, one address — whatever the version and whichever
// Router generation ships beside it — and any byte change a new one.
test("a content-addressed implementation moves with its bytes and with nothing else", () => {
  const dir = mkdtempSync(join(tmpdir(), "evm-addresses-kitchen-"));
  try {
    const creation = (body) => {
      const file = join(dir, `${body}.hex`);
      writeFileSync(file, `0x6080604052${body}\n`);
      return file;
    };
    const derive = (version, file, identity = IDENTITY) =>
      runAs(identity, [
        "--package",
        "kitchen-evm",
        "--version",
        version,
        "--commit",
        "0".repeat(40),
        "--kitchen-creation",
        file,
      ]).contracts;
    const same = creation("0101");
    const first = derive("1.1.0", same);
    const routerOnly = derive("1.2.0", same, { ...IDENTITY, routerGeneration: IDENTITY.routerGeneration + 1 });
    const changed = derive("1.2.0", creation("0102"));

    const hash = keccak("0x60806040520101");
    assert.equal(first.kitchenImplementation.addressing, "content");
    assert.equal(first.kitchenImplementation.initCodeHash, hash);
    const deployer = IDENTITY.deployer.slice(2).toLowerCase();
    assert.equal(first.kitchenImplementation.rawSalt, `0x${deployer}0000${hash.slice(2, 22)}`);
    assert.equal(Object.hasOwn(first.kitchenImplementation, "saltName"), false, "a content salt carries no name");

    assert.notEqual(routerOnly.router.address, first.router.address, "premise: a new Router generation");
    const implementation = first.kitchenImplementation.address;
    assert.equal(routerOnly.kitchenImplementation.address, implementation, "one build, one address");
    assert.equal(routerOnly.kitchen.address, first.kitchen.address);
    assert.notEqual(changed.kitchenImplementation.address, implementation, "new bytes, new address");

    const byVersion = run(["--package", "kitchen-evm", "--version", "1.1.0", "--commit", "0".repeat(40)]).contracts;
    assert.notEqual(byVersion.kitchenImplementation.address, implementation, "the two derivations never meet");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


// Historical CREATE2 artifact readers keep their original creation-code ingredient.
test("historical CREATE2 address data retains its published Pot init-code hash", () => {
  const dir = mkdtempSync(join(tmpdir(), "evm-addresses-"));
  try {
    const creation = `0x${"60".repeat(64)}`;
    const potFile = join(dir, "Pot.creation.hex");
    writeFileSync(potFile, `${creation}\n`);

    const { pot, contracts } = run([
      "--package",
      "kitchen-evm",
      "--version",
      "0.5.0",
      "--commit",
      "0".repeat(40),
      "--pot-creation",
      potFile,
    ]);

    assert.equal(pot.initCodeHash, keccak(creation));
    // Both earlier formulas: the Router as the one constructor argument (kitchen-evm up to 1.0.0),
    // and owner and Router before that.
    assert.notEqual(pot.initCodeHash, keccak(creation, word(contracts.router.address)), "the Router must not reach the hash");
    for (const owner of [IDENTITY.deployer, `0x${"ab".repeat(20)}`]) {
      assert.notEqual(pot.initCodeHash, keccak(creation, word(owner), word(contracts.router.address)));
    }
    // And the property that buys: a Router generation bump publishes the same Pot hash.
    const bumped = runAs({ ...IDENTITY, routerGeneration: IDENTITY.routerGeneration + 1 }, [
      "--package",
      "kitchen-evm",
      "--version",
      "0.5.0",
      "--commit",
      "0".repeat(40),
      "--pot-creation",
      potFile,
    ]);
    assert.notEqual(bumped.contracts.router.address, contracts.router.address, "premise: the Router moved");
    assert.equal(bumped.pot.initCodeHash, pot.initCodeHash, "a Router generation must not move the Pot hash");
    assert.equal(pot.deployer, contracts.kitchen.address, "Pots derive from the PROXY, not the implementation");
    assert.equal(pot.saltFormula, "keccak256(abi.encode(owner, salt))");
    assert.equal(Object.hasOwn(pot, "initCodeHashOwner"), false, "the hash must not claim to be owner-specific");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("current release addresses bind runtime profile and content Router without an initcode prediction anchor", async () => {
  const { POT_PROXY_HASH, IMMUTABLES, profileHash, predictPot } = await import("../.github/scripts/evm-kitchen-profile.mjs");
  const dir = mkdtempSync(join(tmpdir(), "evm-create3-profile-"));
  try {
    const file = (name, content) => {
      const path = join(dir, name); writeFileSync(path, content); return path;
    };
    const profile = {scheme: "create3", potProxyInitCodeHash: POT_PROXY_HASH, runtimeSize: 256,
      runtimeTemplateHash: `0x${"12".repeat(32)}`,
      immutableReferences: Object.fromEntries(IMMUTABLES.map((name, i) => [name, [{start: 1 + i * 33, length: 32}]]))};
    const profilePath = file("pot-profile.json", JSON.stringify(profile));
    const kitchenCode = file("Kitchen.hex", "0x6001");
    const routerCode = file("Router.hex", "0x6002");
    const args = ["--package", "kitchen-evm", "--version", "1.4.0", "--commit", "a".repeat(40),
      "--pot-profile", profilePath, "--kitchen-creation", kitchenCode, "--router-creation", routerCode];
    const first = run(args);
    assert.equal(first.pot.scheme, "create3");
    assert.equal(first.pot.potProfileHash, profileHash(profile));
    assert.equal(first.pot.potProxyInitCodeHash, POT_PROXY_HASH);
    assert.equal(first.pot.deployer, first.contracts.kitchen.address);
    assert.equal(first.pot.fixedRouter, first.contracts.router.address);
    assert.equal(Object.hasOwn(first.pot, "initCodeHash"), false);
    profile.runtimeTemplateHash = `0x${"34".repeat(32)}`;
    writeFileSync(profilePath, JSON.stringify(profile));
    writeFileSync(routerCode, "0x6003");
    const changed = run(args);
    assert.notEqual(changed.pot.potProfileHash, first.pot.potProfileHash);
    assert.notEqual(changed.pot.fixedRouter, first.pot.fixedRouter);
    assert.equal(changed.pot.deployer, first.pot.deployer);
    const owner = `0x${"56".repeat(20)}`, salt = `0x${"78".repeat(32)}`;
    assert.equal(predictPot(changed.pot.deployer, owner, salt), predictPot(first.pot.deployer, owner, salt));
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

// Historical CREATE2 fixture: even though that release used the old owner/router constructor, its
// fixed hash still checks the unchanged salt/address derivation — which the Router-free hash kept. Given that hash, the published
// deployer and the published salt formula derive the probe Pot that the Base deployment recorded.
// Anything wrong with the shape of what the asset publishes — a `keccak256(abi.encodePacked)` salt,
// the implementation as the CREATE2 deployer, an unhashed salt — lands somewhere else.
test("a consumer derives Base's recorded probe Pot from what the asset publishes", () => {
  // keccak256(Pot creation ‖ owner ‖ Router) for the `abis.json` on `v12-evm-v0.5.0`, which is what
  // this script computes from `--pot-creation` on a real release. Recorded here rather than
  // recomputed, since the bytecode it hashes is a release asset.
  const initCodeHash = "0x938a71fb730d190504092a4db83dd6ae2519ed5c1d641213b8f5c52a360521ab";
  const { contracts, pot } = runAs(BASE_IDENTITY, [
    "--package",
    "kitchen-evm",
    "--version",
    "0.5.0",
    "--commit",
    "0".repeat(40),
  ]);
  const kitchen = contracts.kitchen.address;
  const owner = IDENTITY.deployer;
  const salt = `0x${"0".repeat(64)}`;

  // `pot` is absent without `--pot-creation`: the ingredients only exist where the artifact does.
  assert.equal(pot, undefined, "premise: no Pot block without the creation code");

  const create2Salt = keccak(word(owner), salt);
  const derived = keccak("0xff", kitchen, create2Salt, initCodeHash);

  assert.equal(
    `0x${derived.slice(26)}`.toLowerCase(),
    "0x79722a774db01e1e8ab5efab576926bfb1b31d15",
    "the published deployer and salt formula must derive the recorded probe Pot",
  );
});

// The asset claims one address per contract for every chain. That is only true because byte 20 of
// the salt is `0x00`, which selects CreateX's chain-independent guard; `0x01` would mix in
// `block.chainid` and make every address per-chain, turning this asset into a lie.
test("the asset's chain-independence claim matches the salt it derives from", () => {
  const addresses = run(["--package", "kitchen-evm", "--version", "0.5.0", "--commit", "0".repeat(40)]);
  assert.equal(addresses.chainIndependent, true);
  for (const [label, { rawSalt }] of Object.entries(addresses.contracts)) {
    // Byte 20 selects the chain-independent CreateX guard.
    assert.equal(rawSalt.slice(42, 44), "00", `${label} salt byte 20`);
  }
});

test("--out writes exactly what it prints", () => {
  const dir = mkdtempSync(join(tmpdir(), "evm-addresses-"));
  try {
    const out = join(dir, "addresses.json");
    const identity = join(dir, "identity.json");
    writeFileSync(identity, JSON.stringify(BASE_IDENTITY));
    const printed = execFileSync(
      "node",
      [SCRIPT, "--package", "kitchen-evm", "--version", "0.5.0", "--commit", "0".repeat(40), "--identity", identity, "--out", out],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );

    assert.equal(readFileSync(out, "utf8"), printed);
    assert.equal(JSON.parse(printed).contracts.kitchen.address, "0xB7123F22a65cFF970f6BAE3687a9ED4EB76aE357");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A wrong package or a malformed version must fail rather than produce addresses under the wrong
// name — this asset is what a consumer trusts to know where a release lives.
test("it refuses an unknown package and a malformed version", () => {
  assert.match(refuses(["--package", "unknown", "--version", "0.1.0", "--commit", "x"]) ?? "", /--package must be kitchen-evm/);
  assert.match(refuses(["--package", "kitchen-evm", "--version", "0.1", "--commit", "x"]) ?? "", /must be major\.minor\.patch/);
  assert.match(refuses(["--package", "kitchen-evm", "--commit", "x"]) ?? "", /missing --version/);
});

// A pre-release has no encoding in the salt's three version bytes, and this script's check has to
// be the one that says so: a looser regex here would pass, then die inside the salt script's
// `execFileSync` with a subprocess trace instead of a refusal naming the reason.
test("a pre-release version is refused here, with the reason", () => {
  const stderr = refuses(["--package", "kitchen-evm", "--version", "0.6.0-rc.1", "--commit", "x"]) ?? "";

  assert.match(stderr, /must be major\.minor\.patch/);
  assert.match(stderr, /no encoding in 3 bytes/);
  assert.doesNotMatch(stderr, /execFileSync|ENOENT|Command failed/, "must not surface as a subprocess failure");
});

// The identity file is the whole of every address's public input, so a corrupted one must stop the
// release rather than publish addresses derived from a partial read.
test("it refuses an identity file whose deployer is not an address", () => {
  const dir = mkdtempSync(join(tmpdir(), "evm-addresses-"));
  try {
    const identity = join(dir, "identity.json");
    writeFileSync(identity, JSON.stringify({ ...IDENTITY, deployer: "0xnope" }));

    assert.match(
      refuses([
        "--package",
        "kitchen-evm",
        "--version",
        "0.1.0",
        "--commit",
        "x",
        "--identity",
        identity,
      ]) ?? "",
      /deployer in the identity file is not an address/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("all creation-code inputs reject empty and malformed bytes", () => {
  const directory = mkdtempSync(join(tmpdir(), "evm-invalid-creation-"));
  try {
    const file = join(directory, "creation.hex");
    for (const contract of ["router", "kitchen", "pot"]) {
      for (const invalid of ["", "0x", "0x0", "0xzz"]) {
        writeFileSync(file, invalid);
        const packageName = "kitchen-evm";
        assert.match(refuses(["--package", packageName, "--version", "1.4.0", "--commit", "a".repeat(40),
          `--${contract}-creation`, file]), /empty or invalid creation bytecode/, `${contract}: ${invalid}`);
      }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
