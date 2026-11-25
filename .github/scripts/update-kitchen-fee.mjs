import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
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
import { json, KITCHEN_REPO, validateRelease, version } from "./release-artifacts.mjs";
import { rpcUrl } from "./chain-rpc.mjs";
import { feeQuote, nativeFee } from "./kitchen-fee-quote.mjs";
import { updateEvmFee } from "./evm-update-kitchen-fee.mjs";
import { updateSvmFee } from "./svm-update-kitchen-fee.mjs";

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
  if (publicAuthority && (!preflight || family !== "svm"))
    throw new Error("SOLANA_UPGRADE_AUTHORITY is only supported for Solana with --preflight");
  if (preflight && (process.env.EVM_DEPLOYER_PRIVATE_KEY || process.env.SOLANA_DEPLOYER_PRIVATE_KEY))
    throw new Error("Fee preflight does not accept deployer signing keys");
  version(releaseVersion);
  const chain = table[family][name];
  rpcUrl(chain, "validate-endpoint");
  const decimals = family === "evm" ? 18 : 9;
  nativeFee(usd, "1", decimals);
  const packageName = `kitchen-${family}`;
  const files = family === "svm" ? ["kitchen-idl.json"] : [];
  if (prepare) {
    mkdirSync("kitchen-release", { recursive: true });
    execFileSync(
      "gh",
      [
        "release",
        "download",
        `${packageName}-v${releaseVersion}`,
        "--repo",
        KITCHEN_REPO,
        "--dir",
        "kitchen-release",
        ...["manifest.json", "addresses.json", ...files].flatMap((file) => [
          "--pattern",
          file,
        ]),
      ],
      { stdio: "inherit" },
    );
    if (json("kitchen-release/manifest.json").potProfile) {
      execFileSync(
        "gh",
        ["release", "download", `${packageName}-v${releaseVersion}`, "--repo",
          KITCHEN_REPO, "--dir", "kitchen-release", "--pattern", "pot-profile.json"],
        { stdio: "inherit" },
      );
    }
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
      }),
    );
  } else {
    const clients = createEvmFeeClients({
      rpc,
      chain,
      name,
      account: target.account,
    });
    record(await updateEvmFee({ ...options, ...clients }));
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
    if (preflight) {
      const value = env.SOLANA_UPGRADE_AUTHORITY;
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value ?? ""))
        throw new Error("SOLANA_UPGRADE_AUTHORITY must be a Solana public key");
      const publicKey = new PublicKey(value);
      if (publicKey.toBase58() !== value || publicKey.equals(PublicKey.default))
        throw new Error("SOLANA_UPGRADE_AUTHORITY must be a nonzero canonical Solana public key");

      return { idl, authority: { publicKey } };
    }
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
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        ),
      );
    } catch (error) {
      throw new Error(
        `Kitchen address derivation failed: ${error.stderr?.toString().trim() || error.message}`,
      );
    }
    const kitchen = addresses.contracts?.kitchen?.address;
    if (
      !kitchen ||
      !isAddressEqual(kitchen, predicted.contracts.kitchen.address)
    )
      throw new Error(
        "Kitchen address differs from configured CREATE3 identity",
      );
    const { deployer: authority } = json(
      join(root, ".github/evm-deploy-identity.json"),
    );
    if (!apply) return { kitchen, authority };
    const secret = env.EVM_DEPLOYER_PRIVATE_KEY ?? "";
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(secret))
      throw new Error("EVM_DEPLOYER_PRIVATE_KEY must be a 32-byte hex key");
    const account = privateKeyToAccount(
      secret.startsWith("0x") ? secret : `0x${secret}`,
    );
    if (!isAddressEqual(account.address, authority))
      throw new Error("EVM deployer key differs from configured identity");
    return { kitchen, authority, account };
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
