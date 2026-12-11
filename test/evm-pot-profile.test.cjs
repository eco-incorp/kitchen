const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtempSync, writeFileSync, rmSync, symlinkSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join, resolve } = require("node:path");
const { spawnSync } = require("node:child_process");
const library = import("../.github/scripts/evm-kitchen-profile.mjs");
const address = (byte) => `0x${byte.repeat(20)}`;
const digest = (byte) => `0x${byte.repeat(32)}`;
const fixture = ({ POT_PROXY_HASH, IMMUTABLES }) => ({ scheme: "create3", potProxyInitCodeHash: POT_PROXY_HASH,
  runtimeSize: 256, runtimeTemplateHash: digest("12"),
  immutableReferences: Object.fromEntries(IMMUTABLES.map((name, i) => [name, [{ start: i * 33 + 1, length: 32 }]])) });

test("canonical profile hash binds code and every immutable, independent of JSON key order", async () => {
  const api = await library;
  const { keccak_256 } = await import("@noble/hashes/sha3.js");
  const p = fixture(api);
  const canonical = [p.scheme, p.potProxyInitCodeHash, p.runtimeSize, p.runtimeTemplateHash,
    api.IMMUTABLES.map((name) => [name, p.immutableReferences[name].map(({ start, length }) => [start, length])])];
  const expected = `0x${Buffer.from(keccak_256(Buffer.from(JSON.stringify(canonical)))).toString("hex")}`;
  assert.equal(api.profileHash(p), expected);
  const reversed = { ...p, immutableReferences: Object.fromEntries(Object.entries(p.immutableReferences).reverse()) };
  assert.equal(api.profileHash(reversed), expected);
  assert.notEqual(api.profileHash({ ...p, runtimeTemplateHash: digest("34") }), expected);
  assert.notEqual(api.profileHash({ ...p, runtimeSize: 257 }), expected);
  for (const name of api.IMMUTABLES) {
    const changed = structuredClone(p);
    changed.immutableReferences[name][0].start += 1;
    assert.notEqual(api.profileHash(changed), expected, name);
    delete changed.immutableReferences[name];
    assert.throws(() => api.profileHash(changed), /profile|immutable/, name);
  }
  assert.throws(() => api.profileHash({ ...p, potProxyInitCodeHash: digest("56") }), /profile/);
  const overlap = structuredClone(p);
  overlap.immutableReferences.owner = overlap.immutableReferences.kitchen;
  assert.throws(() => api.profileHash(overlap), /overlapping/);
  // A Dispatcher release adds one immutable; it is bound like the others, and older profiles keep their hash.
  const extended = { ...structuredClone(p), runtimeSize: 300 };
  extended.immutableReferences.dispatcher = [{ start: 7 * 33 + 1, length: 32 }];
  const extendedHash = api.profileHash(extended);
  assert.notEqual(extendedHash, api.profileHash({ ...p, runtimeSize: 300 }));
  extended.immutableReferences.dispatcher[0].start += 1;
  assert.notEqual(api.profileHash(extended), extendedHash);
});

test("Pot profile hashing gives cast only the tool path and hides child failures", async t => {
  const api = await library;
  const dir = mkdtempSync(join(tmpdir(), "kitchen-cast-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cast = join(dir, "cast");
  const script = resolve(__dirname, "../.github/scripts/evm-kitchen-profile.mjs");
  const expected = digest("12");
  const argv = ["--input-type=module", "-e", `import { profileHash } from ${JSON.stringify(script)};
    try { console.log(profileHash(${JSON.stringify(fixture(api))})); }
    catch (error) { console.error(error.message); process.exitCode = 1; }`];
  const run = () => spawnSync(process.execPath, argv, {
    env: { PATH: `${dir}:${dirname(process.execPath)}`, HOME: dir, KITCHEN_RELEASE_TOKEN: "fixture",
      ENVIRONMENT_SIGNER_SECRET: "fixture", NODE_AUTH_TOKEN: "fixture" },
    encoding: "utf8",
  });
  writeFileSync(cast, `#!${process.execPath}
if (process.argv[2] !== "keccak" ||
    ["KITCHEN_RELEASE_TOKEN", "ENVIRONMENT_SIGNER_SECRET", "NODE_AUTH_TOKEN"].some(key => key in process.env)) process.exit(1);
console.log(${JSON.stringify(expected)});
`, { mode: 0o700 });
  const isolated = run();
  assert.equal(isolated.status, 0, isolated.stderr);
  assert.equal(isolated.stdout.trim(), expected);
  writeFileSync(cast, "#!/bin/sh\nprintf 'untrusted child output\\n' >&2\nexit 1\n");
  const failure = run();
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /Pot profile hash command failed/);
  assert.doesNotMatch(failure.stderr, /untrusted child output/);
});

test("Pot runtime matches each named immutable and every copy", async () => {
  const { validatePotRuntime } = await library;
  const { keccak_256 } = await import("@noble/hashes/sha3.js");
  const context = { owner: address("12"), kitchen: address("34"), router: address("56"),
    salt: digest("78"), fixed: true, chainId: 31337n, target: address("ab") };
  const word = (hex) => hex.slice(2).padStart(64, "0");
  const keccak = (data) => Buffer.from(keccak_256(data)).toString("hex");
  const typeHash = keccak(Buffer.from("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"));
  const chainWord = word("0x7a69");
  const values = {
    owner: word(context.owner), kitchen: word(context.kitchen), fixedRouter: word(context.router),
    userSalt: word(context.salt), domainChainId: chainWord,
    gateSalt: keccak(Buffer.from(word(context.owner) + word(context.salt) + word("0x1"), "hex")),
    domainSeparator: keccak(Buffer.from(typeHash + keccak(Buffer.from("Sauce Pot"))
      + keccak(Buffer.from("1")) + chainWord + word(context.target), "hex")),
  };
  const fields = [...Object.keys(values), "owner"];
  const immutableReferences = Object.fromEntries(Object.keys(values).map(name => [name, []]));
  const code = Buffer.from(fields.map(name => `7f${values[name]}`).join(""), "hex");
  fields.forEach((name, index) => immutableReferences[name].push({ start: index * 33 + 1, length: 32 }));
  const profile = { immutableReferences, runtimeSize: code.length,
    runtimeTemplateHash: `0x${keccak(Buffer.from(fields.map(() => `7f${"00".repeat(32)}`).join(""), "hex"))}` };
  const validate = (bytes = code, p = profile) => validatePotRuntime(p, `0x${bytes.toString("hex")}`, context);
  validate();

  for (const [name, ranges] of Object.entries(immutableReferences)) {
    const changed = Buffer.from(code);
    // Change all copies together. Consistent copies and the template hash still aren't proof.
    for (const { start } of ranges) changed[start] ^= 1;
    assert.throws(() => validate(changed), new RegExp(`Kitchen Pot immutable ${name} mismatch`));
  }

  const swapped = structuredClone(profile);
  [swapped.immutableReferences.kitchen, swapped.immutableReferences.fixedRouter] =
    [swapped.immutableReferences.fixedRouter, swapped.immutableReferences.kitchen];
  assert.throws(() => validate(code, swapped), /Kitchen Pot immutable .* mismatch/);

  const badCopy = Buffer.from(code);
  badCopy[immutableReferences.owner[1].start] ^= 1;
  assert.throws(() => validate(badCopy), /Kitchen Pot immutable owner mismatch/);
  const wrongPush = Buffer.from(code);
  wrongPush[0] = 0x7e;
  assert.throws(() => validate(wrongPush), /Kitchen Pot immutable owner layout mismatch/);
  assert.throws(() => validate(code.subarray(1)), /Kitchen Pot runtime size mismatch/);
});

// Published CREATE3 profile engines still authenticate the Pot code and fixed Router.
test("Pot CREATE3 prediction uses Kitchen, not CreateX, and keeps kind salts distinct", async () => {
  const api = await library;
  const { keccak_256 } = await import("@noble/hashes/sha3.js");
  const hash = (hex) => Buffer.from(keccak_256(Buffer.from(hex, "hex"))).toString("hex");
  const kitchen = address("12"), owner = address("34"), salt = digest("56");
  for (const fixed of [false, true]) {
    const gateSalt = hash(owner.slice(2).padStart(64, "0") + salt.slice(2) + (fixed ? "1".padStart(64, "0") : ""));
    const potProxy = hash("ff" + kitchen.slice(2) + gateSalt + api.POT_PROXY_HASH.slice(2)).slice(-40);
    assert.equal(api.predictPot(kitchen, owner, salt, fixed), "0x" + hash("d694" + potProxy + "01").slice(-40));
  }
  assert.notEqual(api.predictPot(kitchen, owner, salt), api.predictPot(kitchen, owner, salt, true));
  assert.notEqual(api.predictPot(kitchen, owner, salt), api.predictPot(address("ab"), owner, salt));
  assert.notEqual(api.predictPot(kitchen, owner, salt), api.predictPot(kitchen, address("ab"), salt));
  assert.throws(() => api.predictPot(kitchen, owner, "0x12"), /invalid/);
});

test("CREATE3 activation requires acknowledging the factory behavior change", async () => {
  const { requireCreate3Activation } = await library;
  const activation = { scheme: "create3", acknowledged: "true" };
  requireCreate3Activation(activation);
  assert.throws(() => requireCreate3Activation({ ...activation, scheme: "create2" }), /historical CREATE2 factory activation/);
  assert.throws(() => requireCreate3Activation({ ...activation, acknowledged: "false" }), /semantic break/);
});

test("release CLI entrypoints execute through directory and file symlinks, including macOS /tmp", () => {
  const directory = mkdtempSync("/tmp/sauce-entrypoints-");
  const scripts = resolve(__dirname, "../.github/scripts");
  symlinkSync(scripts, join(directory, "scripts"), "dir");
  try {
    for (const [name, args, error] of [
      ["evm-kitchen-profile.mjs", [], /missing --manifest/],
      ["release-artifacts.mjs", [], /missing --package/],
    ]) {
      const linked = join(directory, name);
      symlinkSync(join(scripts, name), linked);
      for (const entrypoint of [linked, join(directory, "scripts", name)]) {
        const result = spawnSync(process.execPath, [entrypoint, ...args], { encoding: "utf8", timeout: 5000 });
        assert.equal(result.status, 1, `${entrypoint}: ${result.stderr}`);
        assert.match(result.stderr, error, entrypoint);
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
