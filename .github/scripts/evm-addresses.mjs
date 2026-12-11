// Publish chain-independent CREATE3 identities without RPCs. See docs/kitchen/release-addresses.md.
// Pass --router-creation and --kitchen-creation for content identity.
// --dispatcher-creation adds the Dispatcher and binds the Kitchen implementation initcode to its address.
// Omitting those flags retains the legacy version/generation scheme for historical releases.
// --pot-profile binds the Kitchen's current Pot artifact; --pot-creation is historical CREATE2.
// --kitchen-proxy prints only the stable proxy address, independent of release version and code.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { keccak_256 } from "@noble/hashes/sha3.js";
import { POT_PROXY_HASH, profileHash } from "./evm-kitchen-profile.mjs";
import { childEnvironment } from "./cast-deploy.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SALT_SCRIPT = resolve(HERE, "evm-create3-salt.mjs");
const IDENTITY = resolve(HERE, "..", "evm-deploy-identity.json");

// CreateX's `_PROXY_CHILD_BYTECODE`: the 16-byte contract the factory CREATE2s, whose only job is to
// CREATE the real contract with its own nonce 1. That indirection is what makes a CREATE3 address
// independent of the initcode.
const PROXY_CHILD_BYTECODE = "0x67363d3d37363d34f03d5260086018f3";

const arg = (name, { required = true } = {}) => {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1 || !process.argv[index + 1]) {
    if (required) {
      throw new Error(`missing --${name}`);
    }

    return undefined;
  }

  return process.argv[index + 1];
};

const bytes = (hex) => {
  if (!/^0x([0-9a-fA-F]{2})*$/.test(hex)) {
    throw new Error(`not 0x-prefixed hex of whole bytes: ${hex.slice(0, 24)}`);
  }

  return Buffer.from(hex.slice(2), "hex");
};

const hex = (buffer) => `0x${Buffer.from(buffer).toString("hex")}`;
const keccak = (...parts) => hex(keccak_256(Buffer.concat(parts.map(bytes))));

// EIP-55, because every other address in this repo's records and workflows is checksummed and a
// consumer comparing strings must not have to normalise first.
const checksum = (address) => {
  const lower = address.slice(2).toLowerCase();
  const digest = keccak(hex(Buffer.from(lower, "utf8"))).slice(2);

  return `0x${[...lower]
    .map((char, index) => (Number.parseInt(digest[index], 16) >= 8 ? char.toUpperCase() : char))
    .join("")}`;
};

const word = (address) => `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
const lastTwenty = (hash) => checksum(`0x${hash.slice(26)}`);

const create2 = (deployer, salt, initCodeHash) => lastTwenty(keccak("0xff", deployer, salt, initCodeHash));

// RLP of `[address, 1]` is `0xd6 0x94 <20 bytes> 0x01` — the only nonce this file needs, since both
// CREATEs it derives are each deployment proxy's first.
const createNonceOne = (deployer) => lastTwenty(keccak("0xd694", deployer, "0x01"));

// The raw salt comes from `evm-create3-salt.mjs` rather than being re-encoded here: it owns the
// layout, refuses a name that does not fit and a `0.0.x` version, and the deploy workflows build the
// salt they actually send with the same script. Two encoders would be two salts.
const rawSalt = (deployer, saltArgs) => {
  try {
    return execFileSync(process.execPath, [SALT_SCRIPT, "--deployer", deployer, ...saltArgs], {
      env: childEnvironment(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000,
    }).trim();
  } catch {
    throw new Error("Kitchen CREATE3 salt derivation failed");
  }
};

// `deployCreate3` guards the raw salt internally; `computeCreate3Address` does not guard at all. The
// guarded salt is what the address derives from, so both are recorded — confusing them predicts an
// address nothing will ever occupy.
const create3 = ({ deployer, factory, saltArgs, describe }) => {
  const raw = rawSalt(deployer, saltArgs);
  const guarded = keccak(word(deployer), raw);
  const proxy = create2(factory, guarded, keccak(PROXY_CHILD_BYTECODE));

  return {
    address: createNonceOne(proxy),
    ...describe,
    rawSalt: raw,
    guardedSalt: guarded,
    derivation: "CREATE(CREATE2(factory, guardedSalt, keccak256(CreateX proxy initcode)), 1)",
  };
};
const named = ({ deployer, factory, name, trailer }) =>
  create3({
    deployer,
    factory,
    saltArgs: ["--name", name, ...trailer],
    describe: { saltName: name },
  });

const identity = JSON.parse(readFileSync(arg("identity", { required: false }) ?? IDENTITY, "utf8"));
const { deployer, create3Factory: factory, routerGeneration, kitchenGeneration } = identity;
for (const [key, value] of Object.entries({
  deployer,
  create3Factory: factory,
})) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value ?? "")) {
    throw new Error(`${key} in the identity file is not an address: ${value}`);
  }
}

const kitchenProxy = () => named({
  deployer,
  factory,
  name: "Kitchen",
  trailer: ["--fixed", "--generation", String(kitchenGeneration)],
});

if (process.argv.includes("--kitchen-proxy")) {
  console.log(kitchenProxy().address);
  process.exit(0);
}

const packageName = arg("package");
if (packageName !== "kitchen-evm") throw new Error(`--package must be kitchen-evm — got ${packageName}`);
const version = arg("version");
// The SAME shape `evm-create3-salt.mjs` enforces, deliberately — not a looser semver. That script
// owns the encoding and refuses a pre-release ("no encoding in 3 bytes"); accepting one here would
// pass its own validation and then die inside `execFileSync` with a subprocess trace instead of the
// named refusal. The tighter check is the correct one for anything that reaches a salt.
if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) {
  throw new Error(
    `--version must be major.minor.patch, got '${version}'` +
      (version.includes("-") ? " — a pre-release version has no encoding in 3 bytes" : ""),
  );
}

// The one asset a consumer reads to know where a release lives. `chainIndependent` is stated rather
// than implied because it is the property that makes a single address per contract correct at all.
const common = {
  package: packageName,
  version,
  commit: arg("commit"),
  chainIndependent: true,
  factory,
  deployer,
};

const creationCode = (creation) => {
  const code = readFileSync(creation, "utf8").trim();
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(code)) throw new Error("empty or invalid creation bytecode");

  return code;
};

const creationHash = (creation) => keccak(creationCode(creation));

const content = (creation, args = "") => {
  const initCodeHash = keccak(creationCode(creation) + args);

  return create3({
    deployer,
    factory,
    saltArgs: ["--content", initCodeHash],
    describe: { addressing: "content", initCodeHash },
  });
};

const kitchen = () => {
  const routerCreation = arg("router-creation", { required: false });
  const router = routerCreation
    ? content(routerCreation)
    : named({
        deployer,
        factory,
        name: "Router",
        trailer: ["--fixed", "--generation", String(routerGeneration)],
      });
  // The Dispatcher takes no constructor arguments; the Kitchen implementation binds it instead.
  const dispatcherCreation = arg("dispatcher-creation", { required: false });
  const dispatcher = dispatcherCreation ? content(dispatcherCreation) : undefined;
  const proxy = kitchenProxy();
  // Content-addressed when the release hands over the implementation's creation code. A Dispatcher
  // release appends the Dispatcher address word, which the implementation constructor takes. Releases
  // up to 1.0.0 derive by version, whose addresses are live and must keep deriving where they were deployed.
  const kitchenCreation = arg("kitchen-creation", { required: false });
  if (dispatcher && !kitchenCreation) throw new Error("Dispatcher requires a content-addressed Kitchen implementation");
  const implementation = kitchenCreation
    ? content(kitchenCreation, dispatcher ? dispatcher.address.slice(2).toLowerCase().padStart(64, "0") : "")
    : create3({
        deployer,
        factory,
        saltArgs: ["--name", "KitchenI", "--version", version],
        describe: { saltName: "KitchenI", addressing: "version" },
      });

  // A Pot's address is a function of the PROXY, not of whichever implementation is current — the
  // property the whole design rests on. It cannot be enumerated, since it takes an owner and a
  // salt, so the ingredients ship instead and a consumer derives its own.
  const potCreation = arg("pot-creation", { required: false });
  const profilePath = arg("pot-profile", { required: false });
  if (profilePath && (!routerCreation || !kitchenCreation)) throw new Error("CREATE3 Pot profile needs Router and Kitchen creation content");
  const pot = profilePath
    ? {
        scheme: "create3",
        deployer: proxy.address,
        potProxyInitCodeHash: POT_PROXY_HASH,
        potProfileHash: profileHash(JSON.parse(readFileSync(profilePath, "utf8"))),
        fixedRouter: router.address,
        saltFormula: "keccak256(abi.encode(owner, salt)) or keccak256(abi.encode(owner, salt, true)) for fixed/Shared",
        derivation: "CREATE(CREATE2(kitchen, gateSalt, potProxyInitCodeHash), 1)",
      }
    : potCreation ? {
        deployer: proxy.address,
        initCodeHash: creationHash(potCreation),
        saltFormula: "keccak256(abi.encode(owner, salt))",
        derivation: "CREATE2(kitchen, keccak256(abi.encode(owner, salt)), initCodeHash)",
      } : undefined;

  return {
    ...common,
    contracts: {
      router,
      ...(dispatcher ? { dispatcher } : {}),
      // The address to call, and the one every Pot derives from. Fixed for the same reason.
      kitchen: {
        ...proxy,
        proxyKind: "uups",
        generation: kitchenGeneration,
        note: profilePath
          ? "Stable UUPS Kitchen. New Pots use CREATE3 under this proxy. Code changes do not move predictions or replace occupants. Existing Pots keep their bindings. Fixed/Shared Pots retain their mint-time Router."
          : "Historical CREATE2 release: future Pot predictions depend on the published initCodeHash. Existing deployed Pots retain their bindings.",
      },
      kitchenImplementation: implementation,
    },
    ...(pot ? { pot } : {}),
  };
};

const addresses = kitchen();
const out = arg("out", { required: false });
const rendered = `${JSON.stringify(addresses, null, 2)}\n`;
if (out) {
  writeFileSync(out, rendered);
}
process.stdout.write(rendered);
