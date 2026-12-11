import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  isAddressEqual,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { dispatchSource, ghDownload, json, KITCHEN_REPO, requireSourceLine, validateRelease, version } from "./release-artifacts.mjs";
import { rpcUrl } from "./chain-rpc.mjs";
import { feeQuote, nativeFee } from "./kitchen-fee-quote.mjs";
import { updateEvmFee } from "./evm-update-kitchen-fee.mjs";
import { updateSvmFee } from "./svm-update-kitchen-fee.mjs";
import { childEnvironment } from "./cast-deploy.mjs";
import { checkedDeployRelease, prepareDeployRelease } from "./kitchen-deploy-release.mjs";
import { releasedArtifact } from "./svm-kitchen-deploy.mjs";

async function main() {
  const {
    CHAIN: name,
    FEE_USD: usd,
    KITCHEN_VERSION: releaseVersion,
    DRY_RUN: dryRun,
    SOLANA_UPGRADE_AUTHORITY: publicAuthority,
  } = process.env;
  const table = json(".github/chains.json");
  const family = Object.hasOwn(table.evm, name)
    ? "evm"
    : Object.hasOwn(table.svm, name)
      ? "svm"
      : undefined;
  if (!family)
    throw new Error("select a configured EVM network or Solana cluster");
  const args = process.argv.slice(2);
  const prepare = args.includes("--prepare");
  const preflight = args.includes("--preflight");
  if (prepare && preflight)
    throw new Error("--prepare and --preflight cannot be combined");
  if (args.length > 1 || (args.length && !prepare && !preflight))
    throw new Error("Expected --prepare, --preflight, or no option");
  if (preflight && dryRun !== undefined && dryRun !== "true")
    throw new Error("Fee preflight is read-only; DRY_RUN must be true when set");
  if (!preflight && !(prepare && dryRun === undefined) && !["true", "false"].includes(dryRun))
    throw new Error("DRY_RUN must be true or false");
  if (publicAuthority && (prepare || family !== "svm"))
    throw new Error("SOLANA_UPGRADE_AUTHORITY is only supported for a Solana fee operation");
  if (preflight && (process.env.EVM_DEPLOYER_PRIVATE_KEY || process.env.SOLANA_DEPLOYER_PRIVATE_KEY))
    throw new Error("Fee preflight does not accept deployer signing keys");
  version(releaseVersion);
  const chain = table[family][name];
  rpcUrl(chain, "validate-endpoint");
  const decimals = family === "evm" ? 18 : 9;
  nativeFee(usd, "1", decimals);
  const packageName = `kitchen-${family}`;
  // Only Kitchen EVM runs on a maintenance line, and there only for that line's releases.
  requireSourceLine(dispatchSource(process.env.GITHUB_REF, packageName), releaseVersion);
  const files = family === "svm" ? ["kitchen-idl.json"] : [];
  const authenticated = process.env.KITCHEN_AUTHENTICATED_RELEASE === "true" ||
    (family === "svm" && dryRun === "false");
  if (prepare) {
    if (authenticated) {
      prepareDeployRelease(packageName, releaseVersion, "kitchen-release");
      return;
    }
    mkdirSync("kitchen-release", { recursive: true });
    const download = [`${packageName}-v${releaseVersion}`, "--repo", KITCHEN_REPO, "--dir", "kitchen-release"];
    ghDownload([...download, ...["manifest.json", "addresses.json", ...files].flatMap((file) => ["--pattern", file])]);
    if (json("kitchen-release/manifest.json").potProfile) ghDownload([...download, "--pattern", "pot-profile.json"]);
    validateRelease("kitchen-release", packageName, releaseVersion, files);

    return;
  }
  const { addresses } = validateRelease(
    "kitchen-release",
    packageName,
    releaseVersion,
    files,
  );
  const key = process.env.ALCHEMY_API_KEY;
  const rpc = rpcUrl(chain, preflight ? key?.trim() : key);
  const apply = !preflight && dryRun === "false";
  let image;
  if (authenticated) checkedDeployRelease(packageName, releaseVersion, "kitchen-release");
  if (family === "svm" && authenticated) {
    const dir = "kitchen-release";
    const expectedProgram = readFileSync(new URL("../../svm/Anchor.toml", import.meta.url), "utf8")
      .match(/^kitchen = "([1-9A-HJ-NP-Za-km-z]+)"$/m)?.[1];
    ({ image } = releasedArtifact(dir, releaseVersion, expectedProgram));
  }
  const target = resolveFeeAuthority({
    family,
    addresses,
    releaseVersion,
    apply,
    preflight,
  });
  const quote = await feeQuote({ usd, name, chain, family, decimals });
  const record = (result) => {
    const report = {
      chain: name,
      kitchenRelease: `${packageName}-v${releaseVersion}`,
      ...result,
    };
    writeFileSync(
      "kitchen-fee-update.json",
      `${JSON.stringify(report, null, 2)}\n`,
    );
    console.log(JSON.stringify(report));
    if (!preflight && process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`,
      );
  };
  const options = { chain, quote, apply, record, ...target };
  if (family === "svm") {
    record(
      await updateSvmFee({
        ...options,
        connection: new Connection(rpc, "confirmed"),
        expectedImage: image,
      }),
    );
  } else {
    const clients = createEvmFeeClients({
      rpc,
      chain,
      name,
      account: target.account,
    });
    const result = await updateEvmFee({ ...options, ...clients });
    record(result);
    if (preflight && process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `evm_owner=${result.authority}\n`);
  }
}

export function resolveFeeAuthority({
  family,
  addresses,
  releaseVersion,
  apply,
  preflight = false,
  env = process.env,
  root = ".",
}) {
  if (family === "svm") {
    const idl = json(join(root, "kitchen-release/kitchen-idl.json"));
    if (idl.address !== addresses.programs?.kitchen?.programId)
      throw new Error("Kitchen IDL address differs from the release");
    const value = env.SOLANA_UPGRADE_AUTHORITY;
    let approved;
    if (preflight || value || (apply && env.KITCHEN_AUTHENTICATED_RELEASE === "true")) {
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value ?? ""))
        throw new Error("SOLANA_UPGRADE_AUTHORITY must be a Solana public key");
      approved = new PublicKey(value);
      if (approved.toBase58() !== value || approved.equals(PublicKey.default))
        throw new Error("SOLANA_UPGRADE_AUTHORITY must be a nonzero canonical Solana public key");
    }
    if (preflight) return { idl, authority: { publicKey: approved } };
    let secret;
    try {
      secret = JSON.parse(env.SOLANA_DEPLOYER_PRIVATE_KEY ?? "null");
    } catch {
      throw new Error(
        "SOLANA_DEPLOYER_PRIVATE_KEY must be a Solana JSON keypair",
      );
    }
    if (
      !Array.isArray(secret) ||
      secret.length !== 64 ||
      secret.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)
    ) {
      throw new Error(
        "SOLANA_DEPLOYER_PRIVATE_KEY must be a Solana JSON keypair",
      );
    }
    const authority = Keypair.fromSecretKey(Uint8Array.from(secret));
    if (approved && !approved.equals(authority.publicKey))
      throw new Error("Solana signer differs from the approved upgrade authority");

    return { idl, authority };
  } else {
    let predicted;
    try {
      predicted = JSON.parse(
        execFileSync(
          process.execPath,
          [
            fileURLToPath(new URL("./evm-addresses.mjs", import.meta.url)),
            "--package",
            "kitchen-evm",
            "--version",
            releaseVersion,
            "--commit",
            addresses.commit,
            "--identity",
            join(root, ".github/evm-deploy-identity.json"),
          ],
          { env: childEnvironment(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 },
        ),
      );
    } catch (error) {
      const detail = error.stderr?.toString() ?? "";
      for (const known of ["pre-release version has no encoding in 3 bytes", "deployer in the identity file is not an address"]) {
        if (detail.includes(known)) throw new Error(`Kitchen address derivation failed: ${known}`);
      }
      throw new Error("Kitchen address derivation failed; verify the release version and configured identity");
    }
    const kitchen = addresses.contracts?.kitchen?.address;
    if (
      !kitchen ||
      !isAddressEqual(kitchen, predicted.contracts.kitchen.address)
    )
      throw new Error(
        "Kitchen address differs from configured CREATE3 identity",
      );
    // The selected release's implementation and Router identify the installed release behind the shared proxy.
    const installed = {
      implementation: addresses.contracts?.kitchenImplementation?.address,
      router: addresses.contracts?.router?.address,
    };
    for (const key of ["implementation", "router"]) {
      const derived = predicted.contracts[key === "implementation" ? "kitchenImplementation" : "router"]?.address;
      if (!installed[key] || !derived || !isAddressEqual(installed[key], derived))
        throw new Error(`Kitchen ${key} address differs from the selected release`);
    }
    if (!apply) return { kitchen, installed };
    const approved = env.APPROVED_EVM_FEE_OWNER;
    if ((approved || env.KITCHEN_AUTHENTICATED_RELEASE === "true") && !/^0x[0-9a-fA-F]{40}$/.test(approved ?? ""))
      throw new Error("Missing or invalid EVM Kitchen owner from fee preflight");
    const secret = env.EVM_DEPLOYER_PRIVATE_KEY ?? "";
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(secret))
      throw new Error("EVM_DEPLOYER_PRIVATE_KEY must be a 32-byte hex key");
    const account = privateKeyToAccount(
      secret.startsWith("0x") ? secret : `0x${secret}`,
    );
    if (approved && !isAddressEqual(account.address, approved))
      throw new Error("EVM signing key differs from the approved Kitchen owner");
    return { kitchen, installed, authority: account.address, account };
  }
}

export function createEvmFeeClients({ rpc, chain, name, account }) {
  const definition = defineChain({
    id: chain.id,
    name,
    // viem wants a gas token even where the chain has none; it is display metadata, and a fee
    // update there is always zero, so nothing reads it.
    nativeCurrency: chain.native === null
      ? { name: "none", symbol: "NONE", decimals: 18 }
      : { name: chain.native, symbol: chain.native, decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  return {
    client: createPublicClient({
      chain: definition,
      transport: http(rpc, { timeout: 30_000 }),
    }),
    // Only writes disable retries; receipt polling and readbacks retain the default retries.
    wallet: account
      ? createWalletClient({
          account,
          chain: definition,
          transport: http(rpc, { retryCount: 0, timeout: 30_000 }),
        })
      : undefined,
  };
}

if (process.argv[1] && realpathSync(new URL(import.meta.url)) === realpathSync(process.argv[1]))
  main().catch((error) => {
    // Provider errors may contain authenticated URLs or serialized requests.
    let message = error.shortMessage ?? error.message ?? "unknown error";
    for (const key of [
      process.env.ALCHEMY_API_KEY?.trim(),
      process.env.EVM_DEPLOYER_PRIVATE_KEY,
      process.env.SOLANA_DEPLOYER_PRIVATE_KEY,
    ]) {
      if (key) message = message.replaceAll(key, "[REDACTED]");
    }
    const preflight = process.argv.includes("--preflight");
    console.error(`Fee ${preflight ? "preflight" : "update"} failed: ${message}`);
    if (!preflight && process.env.DRY_RUN === "false")
      console.error(
        "If submission started, inspect the recorded transaction and current on-chain fee before retrying.",
      );
    process.exitCode = 1;
  });
