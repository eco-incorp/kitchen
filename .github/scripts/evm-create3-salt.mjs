// Builds the CREATE3 raw salt a v12-evm contract is deployed with.
//
//   raw salt = <deployer: 20 bytes> ‖ <0x00> ‖ <payload: 11 bytes>
//
// The payload takes one of three shapes, and its own bytes say which:
//
//   version  <name: 8 bytes ASCII, NUL-padded> ‖ <M m p>     `--name N --version M.m.p`
//   fixed    <name: 8 bytes ASCII, NUL-padded> ‖ <00 00 G>   `--name N --fixed --generation G`
//   content  <0x00> ‖ <keccak256(initcode)[0:10]>             `--content <initcode keccak>`
//
// A released version is always at least 0.1.0, so `0.0.x` is refused in version mode and a leading
// `00 00` in the trailer means "fixed address". A name always starts with a letter, so a payload whose
// FIRST byte is NUL can only be a content salt. No two shapes can produce the same payload.
//
// A CREATE3 address is `f(factory, salt)` and NEVER a function of the initcode, so the salt is the
// whole of a contract's identity. What goes in it therefore decides when an address moves, and there
// are only 11 bytes to put it in — the first 21 belong to the factory's own guard, not to us.
//
// THE NAME, for the two shapes that carry one, because several contracts share this scheme. A salt
// carrying only the version would have Router and Kitchen derive the engine's address: the first to
// deploy would take it and the rest would revert on an occupied address. Namespacing by contract is
// what keeps them apart, and a name that does not fit is refused rather than truncated, since a
// truncated name is a silent collision.
//
// VERSION is retained for legacy engine and Kitchen implementation releases. GENERATION remains
// the stable Kitchen proxy identity and the legacy Router scheme. CONTENT identifies new engine,
// Router and Kitchen implementation artifacts.
// Hashing the initcode instead gives a release whose implementation bytes are unchanged the address
// already deployed, and the deploy finds it there. Any real bytecode change is a new address, as a
// version bump was. The initcode, not the runtime: UUPS bakes the implementation's own address into
// its runtime (`__self`), so a salt over the runtime would be circular, and the initcode is exactly
// what the deploy sends. No name: the content separates contracts by itself, and two contracts with
// identical initcode are the same contract. Ten bytes of hash is 80 bits; only the deployer can use
// these salts (the guard), so the one risk is an accidental collision between two of our own builds —
// about N²/2⁸¹ for N builds — and even that is refused by the deploy's code comparison rather than
// installed. The caller hashes (`cast keccak` or `@noble/hashes`): keccak is not in node's crypto,
// and this script stays dependency-free because the deploy workflows run it without an install.
//
// Eight bytes of ASCII name and one byte per version component, rather than ASCII throughout,
// because `Kitchen` + `0.4.0` in ASCII is 12 bytes and does not fit. The consequences are that a
// component over 255 and a pre-release version have no encoding here, and both are refused.
//
// Byte 20 is `0x00`, NOT `0x01`. CreateX's `_parseSalt` reads it as a redeploy-protection flag, and
// with salt[0:20] == msg.sender the branches differ in exactly the way that decides this design:
//
//   0x01 -> keccak256(abi.encode(msg.sender, block.chainid, salt))   CHAIN-DEPENDENT
//   0x00 -> keccak256(abi.encodePacked(bytes32(msg.sender), salt))   chain-independent
//
// 0x01 would give a different address on every chain, destroying the single property CREATE3 was
// chosen for. 0x00 still keeps the deployer in the derivation, which is the anti-squatting half.
//
// Only the RAW salt is built here. The guarded salt is a keccak the deploy workflow takes with
// `cast`, because `deployCreate3` guards the raw salt internally while `computeCreate3Address` does
// not guard at all — so the raw salt goes to the deploy and the guarded one to the prediction.

const arg = (name) => {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1 || !process.argv[index + 1]) {
    throw new Error(`missing --${name}`);
  }

  return process.argv[index + 1];
};
const has = (name) => process.argv.includes(`--${name}`);

const deployer = arg("deployer");
if (!/^0x[0-9a-fA-F]{40}$/.test(deployer)) {
  throw new Error(`--deployer is not an address: ${deployer}`);
}

const fixed = has("fixed");
const content = has("content");
if ([fixed, content, has("version")].filter(Boolean).length > 1) {
  throw new Error("--fixed, --version and --content are mutually exclusive: a salt has one kind");
}

const payload = () => {
  if (content) {
    if (has("name")) {
      throw new Error("--content takes no --name: a content salt is the initcode's hash alone");
    }
    const hash = arg("content");
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      throw new Error(`--content must be the initcode's 32-byte keccak256, got '${hash}'`);
    }
    process.stderr.write(`content ${hash}\n`);

    return Buffer.concat([Buffer.of(0), Buffer.from(hash.slice(2, 22), "hex")]);
  }

  const name = arg("name");
  // ASCII letters and digits only. The salt is read in hex dumps and quoted in deployment records, so
  // a name needing an encoding decision would make two readers disagree about the same salt.
  if (!/^[A-Za-z][A-Za-z0-9]{0,7}$/.test(name)) {
    throw new Error(
      `--name must be 1-8 ASCII alphanumerics starting with a letter, got '${name}' (${name.length} chars)`,
    );
  }

  const trailer = () => {
    if (fixed) {
      // REQUIRED, not defaulted. A default was invisible while it happened to name the live
      // generation; it stops being invisible the moment one is abandoned, because the default then
      // points at an address that is occupied and can never be deployed into again. The generation
      // has exactly one home — `.github/evm-deploy-identity.json` — and a value this script invents
      // when the flag is missing is a second one.
      if (!has("generation")) {
        throw new Error("--fixed requires --generation: a fixed address carries one, and there is no safe default");
      }
      const generation = Number(arg("generation"));
      if (!Number.isInteger(generation) || generation < 1 || generation > 255) {
        throw new Error(`--generation must be 1-255, got '${generation}'`);
      }

      return [0, 0, generation];
    }

    const version = arg("version");
    const parts = /^([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(version);
    if (!parts) {
      throw new Error(
        `--version must be major.minor.patch, got '${version}'` +
          (version.includes("-") ? " — a pre-release version has no encoding in 3 bytes" : ""),
      );
    }
    const components = parts.slice(1).map(Number);
    const tooBig = components.find((component) => component > 255);
    if (tooBig !== undefined) {
      throw new Error(`version component ${tooBig} does not fit in one byte`);
    }
    // Reserved for --fixed, so that a salt's own bytes say which kind of address it is.
    // semantic-release never produces 0.0.x, so nothing legitimate is being refused.
    if (components[0] === 0 && components[1] === 0) {
      throw new Error(`0.0.x is reserved for fixed addresses (--fixed), got '${version}'`);
    }

    return components;
  };

  const components = trailer();
  const encoded = Buffer.concat([Buffer.from(name.padEnd(8, "\0"), "ascii"), Buffer.from(components)]);
  process.stderr.write(`name    ${name} -> ${encoded.subarray(0, 8).toString("hex")}\n`);
  process.stderr.write(
    `${fixed ? "fixed  " : "version"} ${components.join(".")} -> ${encoded.subarray(8).toString("hex")}\n`,
  );

  return encoded;
};

const salt = Buffer.concat([Buffer.from(deployer.slice(2), "hex"), Buffer.of(0), payload()]);
// A salt that is not exactly 32 bytes would be silently mangled downstream by `cast`, so it is
// asserted here where the encoding is, not there where it is used.
if (salt.length !== 32) {
  throw new Error(`assembled ${salt.length} bytes, expected 32`);
}

process.stdout.write(`0x${salt.toString("hex")}\n`);
