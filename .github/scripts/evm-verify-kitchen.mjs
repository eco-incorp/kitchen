import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { INSTALLED_PROXY, pinnedProxyArtifact, releaseBuildsInstalledProxy } from "./evm-installed-proxy.mjs";
import { fetchRelease, json, KITCHEN_REPO, validateRelease, version } from "./release-artifacts.mjs";
import { requireWriteApproval } from "./kitchen-write-approval.mjs";

const api = "https://api.etherscan.io/v2/api";
const blockscout = new Map([
  [57073, "https://explorer.inkonchain.com"],
  [5042002, "https://explorer.testnet.arc.io"],
]);
const pollInterval = 15_000;
const pollAttempts = 32;
// Monotonic from CLI startup, including preparation; reserve time for the workflow's setup and teardown.
const submitDeadline = 40 * 60_000;
const isAddress = (value) => typeof value === "string" && /^0x[0-9a-f]{40}$/i.test(value);
const isBytecode = (value) => typeof value === "string" && /^0x([0-9a-f]{2})+$/i.test(value);
const matchesCreation = (bytecode, creation) =>
  isBytecode(bytecode) && isBytecode(creation) && creation.toLowerCase().startsWith(bytecode.toLowerCase());

const kitchenContracts = new Map([
  ["Router", "src/Router.sol"],
  ["Kitchen", "src/Kitchen.sol"],
  ["KitchenProxy", "src/KitchenProxy.sol"],
  ["Pot", "src/Pot.sol"],
]);
const kitchenSources = new Set([
  ...kitchenContracts.values(),
  "src/libraries/PotProfile.generated.sol",
  "src/interfaces/IKitchenDeployer.sol",
  "src/interfaces/IMaverickV2Pool.sol",
  "src/interfaces/IPancakeInfinity.sol",
  "src/interfaces/IRouter.sol",
  "src/interfaces/IUniswapV3Pool.sol",
  "src/interfaces/IUniswapV4.sol",
]);

export function assertKitchenSources(sources) {
  for (const path of Object.keys(sources)) {
    if (!kitchenSources.has(path) && !/^lib\/openzeppelin-contracts(?:-upgradeable)?\/contracts\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.sol$/.test(path)) {
      throw new Error(`Refusing to publish ${path}: source outside the Kitchen scope`);
    }
  }
}

export function stackTargets(record, releaseVersion, chain, chainId) {
  if (record.package !== "kitchen-evm" || record.version !== releaseVersion || record.chain !== chain
      || record.chainId !== chainId || record.smokeTested !== true) {
    throw new Error(`Expected a smoke-tested kitchen-evm ${releaseVersion} deployment record for ${chain} (${chainId})`);
  }

  const targets = [["Router", record.router], ["Kitchen", record.implementation], ["KitchenProxy", record.kitchen]];
  for (const [name, address] of targets) {
    if (!isAddress(address)) throw new Error(`Invalid ${name} address in deployment record`);
  }
  return targets;
}

// The proxy can already have been upgraded. Only the creation initcode contains its original args.
export function constructorArgs(name, artifact, creation) {
  if (!matchesCreation(artifact?.bytecode, creation)) {
    throw new Error(`${name}: on-chain creation bytecode does not match this release`);
  }

  const args = creation.slice(artifact.bytecode.length);
  const inputs = artifact.abi.find((entry) => entry.type === "constructor")?.inputs ?? [];
  if (inputs.some(({ type }) => !["address", "uint256", "bytes32", "bool"].includes(type))
      || args.length !== inputs.length * 64) {
    throw new Error(`${name}: unexpected constructor args in creation bytecode`);
  }
  return `0x${args}`;
}

export async function loadCreation(targets, chainId, key, { request = fetch, pause = delay } = {}) {
  const addresses = targets.map(([, address]) => address.toLowerCase());
  const query = new URLSearchParams({ chainid: String(chainId), module: "contract", action: "getcontractcreation",
    contractaddresses: addresses.join(","), apikey: key });
  let reason;

  // A successful RPC smoke check can precede the explorer's creation index.
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await pause(15_000);
    const response = await request(`${api}?${query}`, { redirect: "error", signal: AbortSignal.timeout(30_000) })
      .catch((error) => {
        if (!(error instanceof TypeError) && error?.name !== "TimeoutError") throw error;
        reason = error.name === "TimeoutError" ? "request timed out" : "network request failed";
        return null;
      });
    if (!response) continue;
    if (!response.ok) {
      reason = `HTTP ${response.status}`;
      if (response.status === 429 || response.status >= 500) continue;
      throw new Error(`Etherscan creation lookup on chain ${chainId}: ${reason}`);
    }

    const body = await response.json().catch((error) => {
      if (!(error instanceof TypeError) && error?.name !== "TimeoutError") throw error;
      reason = error.name === "TimeoutError" ? "response body timed out" : "response body read failed";
      return undefined;
    });
    if (body === undefined) continue;
    const { status, result } = body;
    if (status === "1" && Array.isArray(result)) {
      const creation = new Map(result.filter(({ contractAddress, creationBytecode }) =>
        isAddress(contractAddress) && isBytecode(creationBytecode)).map(({ contractAddress, creationBytecode }) =>
        [contractAddress.toLowerCase(), creationBytecode]));
      const missing = addresses.filter((address) => !creation.has(address));
      if (missing.length === 0) return creation;
      reason = `creation bytecode not indexed for ${missing.join(", ")}`;
      continue;
    }

    reason = typeof result === "string" ? result : "invalid response";
    if (status !== "0" || (!/^no (data|records|transactions) found/i.test(reason) && !isThrottled(body))) {
      throw new Error(`Etherscan creation lookup on chain ${chainId}: ${reason}`);
    }
  }
  throw new Error(`Etherscan creation lookup on chain ${chainId} exhausted attempts: ${reason}`);
}

// Etherscan's license types include MIT (3) and No License (1); none names a custom proprietary license. The type follows
// the SPDX identifier in the submitted contract's own source, so a historical MIT source stays MIT.
const explorerLicenses = new Map([["MIT", "3"], ["LicenseRef-Eco-Proprietary-1.1", "1"]]);
export function explorerLicense(name, sources) {
  const content = sources?.[kitchenContracts.get(name)]?.content;
  const spdx = /^\/\/ SPDX-License-Identifier: (\S+)\r?$/m.exec(typeof content === "string" ? content : "")?.[1];
  const type = explorerLicenses.get(spdx);
  if (!type) throw new Error(`${name}: no explorer license type for its source's SPDX identifier`);
  return type;
}

function prepareContract(name, address, artifact, creation, root) {
  const args = constructorArgs(name, artifact, creation);
  const contract = `${kitchenContracts.get(name)}:${name}`;
  const inspect = (field) => {
    try {
      return execFileSync("forge", ["inspect", contract, field, "--root", root], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
        env: { PATH: process.env.PATH, FOUNDRY_FFI: "false" },
      });
    } catch {
      throw new Error(`${name}: forge inspect ${field} failed`);
    }
  };
  const built = inspect("bytecode").trim();
  if (built.toLowerCase() !== artifact.bytecode.toLowerCase()) {
    throw new Error(`${name}: tagged source does not reproduce the released creation bytecode`);
  }

  const sourceCode = inspect("standardJson");
  const input = JSON.parse(sourceCode);
  assertKitchenSources(input.sources);
  const metadata = JSON.parse(inspect("metadata"));
  const compiler = /^(\d+\.\d+\.\d+\+commit\.[0-9a-f]{8})(?:\.|$)/.exec(metadata.compiler?.version)?.[1];
  if (!compiler) throw new Error(`${name}: could not determine the exact Solidity compiler build`);

  return {
    contractaddress: address, contractname: contract, sourceCode,
    compilerversion: `v${compiler}`, codeformat: "solidity-standard-json-input",
    constructorArguments: args.slice(2), optimizationUsed: input.settings?.optimizer?.enabled ? "1" : "0",
    runs: String(input.settings?.optimizer?.runs ?? 200), evmVersion: input.settings?.evmVersion ?? "default",
    licenseType: explorerLicense(name, input.sources),
  };
}

function explorerFor(chainId, key) {
  const host = blockscout.get(chainId);
  if (host) return { host, endpoint: `${host}/api`, params: {} };
  if (!key) throw new Error("ETHERSCAN_API_KEY is required for this explorer");

  return { endpoint: api, params: { chainid: String(chainId), apikey: key } };
}

async function readExplorer(request, url, body) {
  let response;
  try {
    response = await request(url, { method: body ? "POST" : "GET", body,
      redirect: "error", signal: AbortSignal.timeout(20_000) });
  } catch {
    return { transient: "request failed or timed out" };
  }
  if (response.status === 429 || response.status >= 500) return { transient: `HTTP ${response.status}` };
  if (!response.ok) throw new Error(`explorer returned HTTP ${response.status}`);
  try {
    return await response.json();
  } catch {
    return { transient: "invalid explorer response" };
  }
}

function callExplorer(explorer, request, action, params, body) {
  const query = new URLSearchParams({ ...explorer.params, module: "contract", action, ...params });

  return readExplorer(request, `${explorer.endpoint}?${query}`, body && new URLSearchParams(body));
}

async function readBlockscoutContract(explorer, address, request, pause) {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await pause(pollInterval);
    const result = await readExplorer(request, `${explorer.host}/api/v2/smart-contracts/${address}`);
    if (isBytecode(result.creation_bytecode)) return result;
  }
  throw new Error(`Blockscout did not return creation bytecode for ${address}`);
}

async function blockscoutCreation(explorer, targets) {
  const entries = await Promise.all(targets.map(async ([, address]) => {
    const result = await readBlockscoutContract(explorer, address, fetch, delay);
    return [address.toLowerCase(), result.creation_bytecode];
  }));

  return new Map(entries);
}

const explorerMessage = (reply) => reply.transient ?? (typeof reply.result === "string" ? reply.result : reply.message);
const rateLimit = /^(HTTP 429|max (?:rate limit|calls per sec rate limit))/i;
const isThrottled = (reply) => rateLimit.test(explorerMessage(reply))
  || /^(query timeout|unexpected err, timeout occurred or server too busy)/i.test(explorerMessage(reply));
const alreadyVerified = (result) => /^(already verified|contract source code already verified|smart-contract already verified\.?)[.!]?$/i.test(result);

async function readPublished(explorer, request, address) {
  // Blockscout's getabi can resolve an implementation or a bytecode twin.
  if (explorer.host) {
    const reply = await readExplorer(request, `${explorer.host}/api/v2/smart-contracts/${address}`);
    if (reply?.transient) return undefined;
    if (typeof reply?.is_verified === "boolean") {
      return reply.is_verified && !reply.verified_twin_address_hash;
    }
    throw new Error(`Blockscout did not return verification status for ${address}`);
  }

  const reply = await callExplorer(explorer, request, "getabi", { address });
  if (reply.transient || isThrottled(reply)) return undefined;
  if (reply.status === "1" && typeof reply.result === "string" && Array.isArray(JSON.parse(reply.result))) return true;
  if (reply.status === "0" && /^contract source code not verified\.?$/i.test(explorerMessage(reply))) return false;
  throw new Error(`Could not check source verification for ${address}: ${explorerMessage(reply)}`);
}

async function isPublished(explorer, request, pause, address) {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await pause(pollInterval);
    const published = await readPublished(explorer, request, address);
    if (published !== undefined) return published;
  }
  throw new Error(`Explorer verification lookup exhausted attempts for ${address}`);
}

async function submitVerification(explorer, request, pause, contract) {
  // The Etherscan API documents the corrected spelling. Its legacy client also sends the typo.
  const body = explorer.host ? contract : { ...contract, constructorArguements: contract.constructorArguments };
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await pause(pollInterval);
    const reply = await callExplorer(explorer, request, "verifysourcecode", {}, body);
    const message = explorerMessage(reply);
    if (rateLimit.test(message) && (reply.transient === "HTTP 429" || reply.status === "0")) continue;
    if (alreadyVerified(message)) return null;
    if (reply.status === "1" && typeof reply.result === "string" && /^[a-z0-9]{10,128}$/i.test(reply.result)) return reply.result;
    // A lost POST response can still leave a submission queued.
    throw new Error(`${contract.contractname}: verification submission failed: ${message}`);
  }
  throw new Error(`${contract.contractname}: explorer kept rate-limiting the submission`);
}

export async function verifySources(explorer, contracts, { request = fetch, pause = delay, attempts = pollAttempts,
  verified = () => {}, deadline = Infinity, now = () => performance.now() } = {}) {
  const pending = new Set(contracts.map((contract) => ({ contract, guid: undefined })));
  const remaining = () => deadline - now();
  const budgetExpired = new Error("Explorer verification deadline reached");
  const checkBudget = () => {
    const left = remaining();
    if (left <= 0) throw budgetExpired;
    return left;
  };
  const reportVerified = (job) => {
    pending.delete(job);
    verified(job.contract);
  };
  let expired = false;

  try {
    const deadlineSignal = deadline === Infinity ? undefined : AbortSignal.timeout(Math.ceil(checkBudget()));
    const boundedRequest = deadlineSignal ? (url, options) => {
      checkBudget();
      return request(url, { ...options, signal: AbortSignal.any([options.signal, deadlineSignal]) });
    } : request;
    const boundedPause = async (ms) => {
      await pause(Math.min(ms, checkBudget()));
      checkBudget();
    };

    for (const job of pending) {
      const published = await isPublished(explorer, boundedRequest, boundedPause, job.contract.contractaddress);
      checkBudget();
      if (published) reportVerified(job);
      else job.guid = await submitVerification(explorer, boundedRequest, boundedPause, job.contract);
      checkBudget();
    }

    for (let attempt = 0; pending.size && attempt < attempts; attempt++) {
      if (attempt) await boundedPause(pollInterval);
      for (const job of pending) {
        if (job.guid) {
          const reply = await callExplorer(explorer, boundedRequest, "checkverifystatus", { guid: job.guid });
          checkBudget();
          const message = explorerMessage(reply);
          if ((message === "Pass - Verified" && reply.status === "1") || alreadyVerified(message)) {
            job.guid = null;
          } else if (reply.transient || isThrottled(reply) || message === "Pending in queue") {
            continue;
          } else {
            throw new Error(`${job.contract.contractname}: verification failed: ${message}`);
          }
        }
        const published = await readPublished(explorer, boundedRequest, job.contract.contractaddress);
        checkBudget();
        if (published) reportVerified(job);
      }
    }
  } catch (error) {
    if (error !== budgetExpired && remaining() > 0) throw error;
    expired = true;
  }
  if (pending.size) {
    const targets = [...pending].map(({ contract, guid }) => {
      const status = guid === undefined ? "submission not confirmed" : guid ? "queue pending" : "address readback pending";
      return `${contract.contractname} ${contract.contractaddress} (${status})`;
    });
    const reason = expired ? "Explorer verification deadline reached; " : "";
    throw new Error(`${reason}Explorer source not yet verified at exact addresses: ${targets.join(", ")}. Check the explorer and rerun; verified addresses are skipped.`);
  }
}

const recordFields = new Set([
  "package", "version", "chain", "chainId", "smokeTested", "abisSha256",
  "router", "implementation", "kitchen", "verificationPot",
]);

function recordTargets(dir, recordName, { manifest, addresses }, releaseVersion, chain, chainId, pot, sanitized) {
  const record = json(join(dir, recordName));
  if (!record || (sanitized && Object.keys(record).some((field) => !recordFields.has(field)))) {
    throw new Error("Deployment record is not Kitchen-only");
  }

  const targets = stackTargets(record, releaseVersion, chain, chainId);
  if (sanitized) {
    const releaseContracts = { Router: "router", Kitchen: "kitchenImplementation", KitchenProxy: "kitchen" };
    for (const [name, address] of targets) {
      const released = addresses.contracts?.[releaseContracts[name]]?.address;
      if (!isAddress(released) || released.toLowerCase() !== address.toLowerCase()) {
        throw new Error(`${name} address in deployment record does not match the release`);
      }
    }
  }
  if (record.abisSha256 !== manifest.abis.sha256) throw new Error("Deployment record does not match released abis.json");
  if ((sanitized || record.verificationPot)
      && (!isAddress(record.verificationPot) || record.verificationPot.toLowerCase() !== pot.toLowerCase())) {
    throw new Error("Requested Pot does not match the deployment record");
  }
  targets.push(["Pot", pot]);

  if (sanitized && (targets.some(([, address]) => /^0x0{40}$/i.test(address))
      || new Set(targets.map(([, address]) => address.toLowerCase())).size !== targets.length)) {
    throw new Error("Deployment record requires distinct nonzero addresses");
  }

  return targets;
}

function verificationBinding(dir, recordName, targets, creation, proxyDir) {
  // The manifest already binds the artifacts. Include the exact record, addresses, and original constructor bytes,
  // and the pinned release manifest when the installed KitchenProxy comes from it.
  const hash = createHash("sha256");

  for (const file of ["manifest.json", "addresses.json", recordName]) {
    hash.update(readFileSync(join(dir, file))).update("\0");
  }
  if (proxyDir) hash.update(readFileSync(join(proxyDir, "manifest.json"))).update("\0");
  for (const [, address] of targets) {
    hash.update(creation.get(address.toLowerCase()).toLowerCase()).update("\0");
  }

  return hash.digest("hex");
}

function parseOptions(args) {
  const switches = ["--prepare-release", "--preflight", "--submit"];
  const fields = ["--version", "--chain", "--dir", "--root", "--pot", "--proxy-root"];
  const options = new Map();

  for (let i = 0; i < args.length; i++) {
    const name = args[i];
    const toggle = switches.includes(name);
    if (!toggle && !fields.includes(name)) throw new Error("Unexpected option or positional argument");
    if (options.has(name)) throw new Error(`Duplicate ${name}`);
    const value = toggle ? true : args[++i];
    if (!toggle && (!value?.trim() || value.trimStart().startsWith("-"))) throw new Error(`missing ${name}`);
    options.set(name, value);
  }

  return options;
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  const required = (name) => {
    const value = options.get(name);
    if (value === undefined) throw new Error(`missing ${name}`);
    return value;
  };
  const releaseVersion = version(required("--version"));
  const chain = required("--chain");
  const dir = required("--dir");
  const pot = required("--pot");
  if (!isAddress(pot)) throw new Error("Invalid --pot address");

  const prepareRelease = options.has("--prepare-release");
  const preflight = options.has("--preflight");
  const submit = options.has("--submit");

  if ((prepareRelease && preflight) || (submit && (prepareRelease || preflight))) {
    throw new Error("--prepare-release, --preflight, and --submit cannot be combined");
  }
  const expectedBinding = process.env.EXPECTED_VERIFICATION_BINDING;

  if (submit) {
    if (!/^[0-9a-f]{64}$/.test(expectedBinding ?? "")) {
      throw new Error("EXPECTED_VERIFICATION_BINDING is required for --submit");
    }
    await requireWriteApproval("release-deploy");
  }
  const root = prepareRelease ? undefined : required("--root");

  const networks = json(new URL("../chains.json", import.meta.url)).evm;
  const network = Object.hasOwn(networks, chain) ? networks[chain] : undefined;
  if (!network) throw new Error(`Unknown EVM chain: ${chain}`);

  const recordName = `deployment-kitchen-${chain}.json`;
  // A release whose KitchenProxy differs from the installed one verifies that proxy from the pinned release and source.
  const proxyDir = join(dir, "installed-proxy");
  if (prepareRelease) {
    if (!process.env.GH_TOKEN?.trim()) throw new Error("GH_TOKEN is required to read Kitchen release assets");
    const release = fetchRelease("kitchen-evm", releaseVersion, dir);
    execFileSync("gh", ["release", "download", `kitchen-evm-v${releaseVersion}`,
      "--repo", KITCHEN_REPO, "--dir", dir, "--pattern", recordName], { stdio: "inherit" });
    recordTargets(dir, recordName, release, releaseVersion, chain, network.id, pot, true);
    if (!releaseBuildsInstalledProxy(json(join(dir, "abis.json")).contracts)) {
      const pinned = fetchRelease("kitchen-evm", INSTALLED_PROXY.release, proxyDir);
      pinnedProxyArtifact(pinned.manifest, json(join(proxyDir, "abis.json")).contracts);
    }

    return;
  }

  const release = validateRelease(dir, "kitchen-evm", releaseVersion, ["abis.json"]);
  const targets = recordTargets(dir, recordName, release, releaseVersion, chain, network.id, pot, preflight || submit);
  const head = (checkout) => execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], {
    encoding: "utf8", env: { PATH: process.env.PATH },
  }).trim();
  if (head(root) !== release.manifest.commit) throw new Error("Source checkout does not match the release manifest commit");

  const { contracts } = json(join(dir, "abis.json"));
  const pinnedProxy = !releaseBuildsInstalledProxy(contracts);
  const proxyRoot = options.get("--proxy-root");
  if (proxyRoot !== undefined && head(proxyRoot) !== INSTALLED_PROXY.commit) {
    throw new Error("Installed KitchenProxy source checkout does not match its pinned commit");
  }
  if (pinnedProxy && proxyRoot === undefined) throw new Error("missing --proxy-root for the installed KitchenProxy source");
  const proxyArtifact = pinnedProxy ? pinnedProxyArtifact(
    validateRelease(proxyDir, "kitchen-evm", INSTALLED_PROXY.release, ["abis.json"]).manifest,
    json(join(proxyDir, "abis.json")).contracts) : undefined;
  const key = process.env.ETHERSCAN_API_KEY;
  const explorer = explorerFor(network.id, preflight || submit ? key?.trim() : key);
  const creation = explorer.host
    ? await blockscoutCreation(explorer, targets)
    : await loadCreation(targets, network.id, explorer.params.apikey);
  const prepared = targets.map(([name, address]) => name === "KitchenProxy" && pinnedProxy
    ? prepareContract(name, address, proxyArtifact, creation.get(address.toLowerCase()), proxyRoot)
    : prepareContract(name, address, contracts[name], creation.get(address.toLowerCase()), root));
  const bindingProxyDir = pinnedProxy ? proxyDir : undefined;

  if (!preflight) {
    if (submit && verificationBinding(dir, recordName, targets, creation, bindingProxyDir) !== expectedBinding) {
      throw new Error("Release or creation data does not match the preflight");
    }

    // An invocation without a mode flag retains the legacy local CLI behavior.
    await verifySources(explorer, prepared, {
      deadline: submit ? submitDeadline : undefined,
      verified: ({ contractname, contractaddress }) => {
        const message = `${contractname} \`${contractaddress}\` verified on chain ${network.id}`;
        console.log(message);
        if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${message}\n`);
      },
    });

    return;
  }

  for (const { contractaddress, contractname, compilerversion } of prepared) {
    const published = await isPublished(explorer, fetch, delay, contractaddress);
    console.log(`${contractname} ${contractaddress} on chain ${network.id}: ${published ? "already verified" : "not verified"}; preflight passed (${compilerversion})`);
  }

  if (process.env.GITHUB_OUTPUT) {
    const binding = verificationBinding(dir, recordName, targets, creation, bindingProxyDir);
    appendFileSync(process.env.GITHUB_OUTPUT, `binding=${binding}\n`);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    let message = error.message;
    for (const name of ["ETHERSCAN_API_KEY", "GH_TOKEN", "GITHUB_TOKEN"]) {
      const secret = process.env[name]?.trim();
      if (secret) message = message.replaceAll(secret, "[REDACTED]");
    }
    console.error(`Explorer check failed: ${message}`);
    process.exitCode = 1;
  });
}
