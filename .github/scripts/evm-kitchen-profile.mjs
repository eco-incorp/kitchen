// CREATE3 code identity is independent of prediction. Keep the canonical profile hash shared with SDKs.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
// Foundry is already required by EVM release checks; SVM readers never invoke this hash.

export const POT_PROXY_HASH = "0x21c35dbe1b344a2488cf3321d6ce542f8e9f305544ff09e4993a62319a497c1f";
export const IMMUTABLES = ["owner", "userSalt", "gateSalt", "kitchen", "fixedRouter", "domainSeparator", "domainChainId"];
// Dispatcher releases add one Pot immutable; profiles without it keep their historical hash.
const immutablesOf = (profile) => Object.hasOwn(profile.immutableReferences ?? {}, "dispatcher") ? [...IMMUTABLES, "dispatcher"] : IMMUTABLES;
const hash = (bytes) => {
  try {
    const result = execFileSync("cast", ["keccak", `0x${Buffer.from(bytes).toString("hex")}`], {
      env: { PATH: process.env.PATH }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000,
    }).trim();
    if (digest(result)) return result;
  } catch {
    // Child output may contain sensitive diagnostics.
  }
  throw new Error("Pot profile hash command failed");
};
const bytes = (hex) => Buffer.from(hex.slice(2), "hex");
const word = (value, size) => value.slice(2).toLowerCase().padStart(size * 2, "0");
const address = (value) => /^0x[0-9a-f]{40}$/i.test(value ?? "");
const nonzeroAddress = (value) => address(value) && !/^0x0{40}$/i.test(value);
const digest = (value) => /^0x[0-9a-f]{64}$/i.test(value ?? "");
const same = (a, b, label) => {
  if (typeof a !== "string" || typeof b !== "string" || a.toLowerCase() !== b.toLowerCase()) throw new Error(`${label} mismatch`);
};

export function profileHash(profile) {
  if (profile?.scheme !== "create3" || profile.potProxyInitCodeHash?.toLowerCase() !== POT_PROXY_HASH
      || !Number.isSafeInteger(profile.runtimeSize) || profile.runtimeSize <= 0 || profile.runtimeSize > 24576
      || !digest(profile.runtimeTemplateHash)
      || Object.keys(profile.immutableReferences ?? {}).length !== immutablesOf(profile).length) throw new Error("invalid CREATE3 Pot profile");
  const covered = new Set();
  const fields = immutablesOf(profile).map((name) => {
    const ranges = profile.immutableReferences[name];
    if (!Array.isArray(ranges) || !ranges.length) throw new Error(`missing Pot immutable: ${name}`);
    return [name, [...ranges].sort((a, b) => a.start - b.start).map(({ start, length }) => {
      if (!Number.isSafeInteger(start) || start < 1 || length !== 32 || start + length > profile.runtimeSize) throw new Error(`invalid Pot immutable: ${name}`);
      for (let i = start; i < start + length; ++i) {
        if (covered.has(i)) throw new Error("overlapping Pot immutable references");
        covered.add(i);
      }
      return [start, length];
    })];
  });
  return hash(Buffer.from(JSON.stringify([profile.scheme, POT_PROXY_HASH, profile.runtimeSize, profile.runtimeTemplateHash.toLowerCase(), fields])));
}

export function profileDescriptor(path) {
  const content = readFileSync(path);
  return { artifact: "pot-profile.json", sha256: createHash("sha256").update(content).digest("hex"),
    profileHash: profileHash(JSON.parse(content)) };
}

// Profile layout and bounds are already validated against the release manifest. Bind the template
// to bytes obtained by executing the released Pot constructor, not to a second metadata digest.
export function validatePotRuntime(profile, runtime, { owner, kitchen, router, salt, fixed, chainId, target, dispatcher }) {
  if (!/^0x(?:[0-9a-f]{2})+$/i.test(runtime) || runtime.length !== 2 + 2 * profile.runtimeSize) {
    throw new Error("Kitchen Pot runtime size mismatch");
  }
  const chainWord = word(`0x${chainId.toString(16)}`, 32);
  const domainFields = [
    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)",
    "Sauce Pot",
    "1",
  ].map(text => hash(Buffer.from(text)).slice(2));
  const domainSeparator = hash(bytes(`0x${domainFields.join("")}${chainWord}${word(target, 32)}`));
  const expected = {
    owner: word(owner, 32),
    userSalt: word(salt, 32),
    gateSalt: potGateSalt(owner, salt, fixed).slice(2),
    kitchen: word(kitchen, 32),
    fixedRouter: fixed ? word(router, 32) : "0".repeat(64),
    domainSeparator: domainSeparator.slice(2),
    domainChainId: chainWord,
    // A fixed Pot ignores the Dispatcher; a dynamic Private Pot keeps it in code.
    dispatcher: fixed || !dispatcher ? "0".repeat(64) : word(dispatcher, 32),
  };
  const template = bytes(runtime);

  for (const [name, ranges] of Object.entries(profile.immutableReferences)) {
    const value = Buffer.from(expected[name], "hex");

    for (const { start, length } of ranges) {
      if (template[start - 1] !== 0x7f) throw new Error(`Kitchen Pot immutable ${name} layout mismatch`);
      if (!template.subarray(start, start + length).equals(value)) {
        throw new Error(`Kitchen Pot immutable ${name} mismatch`);
      }
      template.fill(0, start, start + length);
    }
  }
  same(hash(template), profile.runtimeTemplateHash, "Kitchen Pot runtime template");
}

export function validateProfileRelease(dir, manifest, addresses) {
  if (manifest.package !== "kitchen-evm") throw new Error("not a kitchen-evm release");
  const expected = manifest.potProfile;
  if (!expected || expected.artifact !== "pot-profile.json") throw new Error("missing CREATE3 Pot profile artifact");
  const actual = profileDescriptor(`${dir}/pot-profile.json`);
  same(expected.sha256, actual.sha256, "Pot profile digest");
  same(expected.profileHash, actual.profileHash, "Pot profile hash");
  const binding = addresses.pot;
  if (binding?.scheme !== "create3") throw new Error("missing CREATE3 binding");
  same(binding.potProfileHash, actual.profileHash, "Pot profile binding");
  same(binding.potProxyInitCodeHash, POT_PROXY_HASH, "Pot proxy");
  if (!nonzeroAddress(binding.fixedRouter)) throw new Error("invalid fixed Router anchor");
  if (addresses.contracts?.router?.addressing !== "content"
      || !digest(addresses.contracts.router.initCodeHash)) throw new Error("CREATE3 release needs Router creation content identity");
  same(binding.fixedRouter, addresses.contracts?.router?.address, "Kitchen fixed Router");
  same(binding.deployer, addresses.contracts?.kitchen?.address, "Kitchen Pot deployer");
  return binding;
}

const potGateSalt = (owner, salt, fixed) =>
  hash(bytes(`0x${word(owner, 32)}${word(salt, 32)}${fixed ? word("0x01", 32) : ""}`));

export function predictPotProxy(kitchen, owner, salt, fixed = false) {
  if (!address(kitchen) || !digest(salt) || !address(owner) || typeof fixed !== "boolean") throw new Error("invalid Pot prediction identity");
  const gateSalt = potGateSalt(owner, salt, fixed);

  return `0x${hash(bytes(`0xff${word(kitchen, 20)}${gateSalt.slice(2)}${POT_PROXY_HASH.slice(2)}`)).slice(-40)}`;
}

export function predictPot(kitchen, owner, salt, fixed = false) {
  const proxy = predictPotProxy(kitchen, owner, salt, fixed);

  return `0x${hash(bytes(`0xd694${proxy.slice(2)}01`)).slice(-40)}`;
}
export function requireCreate3Activation({ scheme, acknowledged }) {
  if (scheme !== "create3") throw new Error("historical CREATE2 factory activation is not supported; verification remains available");
  if (acknowledged !== "true") throw new Error("acknowledge the scoped CREATE3 factory semantic break");
}

if (process.argv[1] && realpathSync(new URL(import.meta.url)) === realpathSync(process.argv[1])) {
  const arg = (name) => {
    const index = process.argv.indexOf(`--${name}`);
    if (index < 0 || !process.argv[index + 1] || process.argv[index + 1].startsWith("--")) throw new Error(`missing --${name}`);
    return process.argv[index + 1];
  };
  const manifestPath = arg("manifest"), addressesPath = arg("addresses");
  const manifest = JSON.parse(readFileSync(manifestPath));
  const addresses = JSON.parse(readFileSync(addressesPath));
  if (manifest.package !== "kitchen-evm") throw new Error("not a kitchen-evm release");
  const profilePath = arg("profile");
  manifest.potProfile = profileDescriptor(profilePath);
  validateProfileRelease(dirname(profilePath), manifest, addresses);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}
