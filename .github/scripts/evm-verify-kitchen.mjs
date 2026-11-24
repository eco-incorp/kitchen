import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { arg, json, validateRelease, version } from "./release-artifacts.mjs";

const api = "https://api.etherscan.io/v2/api";
const blockscout = new Map([
  [57073, "https://explorer.inkonchain.com"],
  [5042002, "https://explorer.testnet.arc.io"],
]);
const pollInterval = 15_000;
const pollAttempts = 32;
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

function prepareContract(name, address, artifact, creation, root) {
  const args = constructorArgs(name, artifact, creation);
  const contract = `${kitchenContracts.get(name)}:${name}`;
  const built = execFileSync("forge", ["inspect", contract, "bytecode", "--root", root], { encoding: "utf8" }).trim();
  if (built.toLowerCase() !== artifact.bytecode.toLowerCase()) {
    throw new Error(`${name}: tagged source does not reproduce the released creation bytecode`);
  }

  const sourceCode = execFileSync("forge", ["inspect", contract, "standardJson", "--root", root], { encoding: "utf8" });
  const input = JSON.parse(sourceCode);
  assertKitchenSources(input.sources);
  const metadata = JSON.parse(execFileSync("forge", ["inspect", contract, "metadata", "--root", root], { encoding: "utf8" }));
  const compiler = /^(\d+\.\d+\.\d+\+commit\.[0-9a-f]{8})(?:\.|$)/.exec(metadata.compiler?.version)?.[1];
  if (!compiler) throw new Error(`${name}: could not determine the exact Solidity compiler build`);

  return {
    contractaddress: address, contractname: contract, sourceCode,
    compilerversion: `v${compiler}`, codeformat: "solidity-standard-json-input",
    constructorArguments: args.slice(2), optimizationUsed: input.settings?.optimizer?.enabled ? "1" : "0",
    runs: String(input.settings?.optimizer?.runs ?? 200), evmVersion: input.settings?.evmVersion ?? "default",
    licenseType: "3",
  };
}

function explorerFor(chainId, key) {
  const host = blockscout.get(chainId);
  if (host) return { host, endpoint: `${host}/api`, params: {} };
  if (!key) throw new Error("Set the ETHERSCAN_API_KEY repository secret");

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

async function verifiedAbi(explorer, request, pause, address) {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await pause(pollInterval);
    const reply = await callExplorer(explorer, request, "getabi", { address });
    if (reply.transient || isThrottled(reply)) continue;
    if (reply.status === "1" && typeof reply.result === "string" && Array.isArray(JSON.parse(reply.result))) return true;
    if (reply.status === "0" && /^contract source code not verified\.?$/i.test(explorerMessage(reply))) return false;
    throw new Error(`Could not check source verification for ${address}: ${explorerMessage(reply)}`);
  }
  throw new Error(`Explorer ABI lookup exhausted attempts for ${address}`);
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
  verified = () => {} } = {}) {
  const pending = [];
  for (const contract of contracts) {
    const address = contract.contractaddress;
    // Blockscout's getabi can resolve an implementation or a bytecode twin.
    const published = explorer.host
      ? (await readBlockscoutContract(explorer, address, request, pause)).is_verified === true
      : await verifiedAbi(explorer, request, pause, address);
    if (published) {
      verified(contract);
      continue;
    }
    const guid = await submitVerification(explorer, request, pause, contract);
    if (guid) pending.push({ contract, guid });
    else verified(contract);
  }

  for (let attempt = 0; pending.length && attempt < attempts; attempt++) {
    if (attempt) await pause(pollInterval);
    for (const job of [...pending]) {
      const reply = await callExplorer(explorer, request, "checkverifystatus", { guid: job.guid });
      const message = explorerMessage(reply);
      if ((message === "Pass - Verified" && reply.status === "1") || alreadyVerified(message)) {
        verified(job.contract);
        pending.splice(pending.indexOf(job), 1);
      } else if (!reply.transient && !isThrottled(reply) && message !== "Pending in queue") {
        throw new Error(`${job.contract.contractname}: verification failed: ${message}`);
      }
    }
  }
  if (pending.length) {
    throw new Error(`Explorer is still processing: ${pending.map(({ contract }) => contract.contractname).join(", ")}`);
  }
}

function summarize(message) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${message}\n`);
}

async function main() {
  const releaseVersion = version(arg("version"));
  const chain = arg("chain");
  const dir = arg("dir");
  const root = arg("root");
  const pot = arg("pot");
  if (!isAddress(pot)) throw new Error("Invalid --pot address");

  const networks = json(new URL("../chains.json", import.meta.url)).evm;
  const network = Object.hasOwn(networks, chain) ? networks[chain] : undefined;
  if (!network) throw new Error(`Unknown EVM chain: ${chain}`);

  const { manifest } = validateRelease(dir, "kitchen-evm", releaseVersion, ["abis.json"]);
  const source = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (source !== manifest.commit) throw new Error("Source checkout does not match the release manifest commit");

  const record = json(join(dir, `deployment-kitchen-${chain}.json`));
  const targets = stackTargets(record, releaseVersion, chain, network.id);
  if (record.abisSha256 !== manifest.abis.sha256) throw new Error("Deployment record does not match released abis.json");
  if (record.verificationPot && record.verificationPot.toLowerCase() !== pot.toLowerCase()) {
    throw new Error("Requested Pot does not match the deployment record");
  }
  targets.push(["Pot", pot]);

  const { contracts } = json(join(dir, "abis.json"));
  const explorer = explorerFor(network.id, process.env.ETHERSCAN_API_KEY);
  const creation = explorer.host
    ? await blockscoutCreation(explorer, targets)
    : await loadCreation(targets, network.id, explorer.params.apikey);
  const prepared = targets.map(([name, address]) =>
    prepareContract(name, address, contracts[name], creation.get(address.toLowerCase()), root));
  await verifySources(explorer, prepared, { verified: ({ contractname, contractaddress }) => {
    const message = `${contractname} \`${contractaddress}\` verified on chain ${network.id}`;
    console.log(message);
    summarize(message);
  } });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
