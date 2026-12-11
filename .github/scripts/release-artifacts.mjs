// Fetch only a named release, then validate its metadata and every requested artifact digest.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { validateProfileRelease } from "./evm-kitchen-profile.mjs";

export const KITCHEN_REPO = "eco-incorp/kitchen";
const FILES = new Map([
  ["kitchen-evm", ["abis.json"]],
  ["kitchen-svm", ["kitchen.so", "kitchen-idl.json"]],
]);
export const json = (path) => JSON.parse(readFileSync(path, "utf8"));
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function assertReleaseManifest(manifest, sourceTag, addressesSha256) {
  if (manifest?.sourceTag !== sourceTag) throw new Error("Kitchen manifest source tag mismatch");
  if (manifest.addressesSha256 !== addressesSha256) throw new Error("Kitchen manifest addresses.json digest mismatch");
}

export function arg(name, required = true) {
  const i = process.argv.indexOf(`--${name}`);
  if (i !== -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  if (required) throw new Error(`missing --${name}`);
}
export function version(value) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/.test(value ?? "")) {
    throw new Error(`invalid release version: ${value}`);
  }
  return value;
}
// A release is cut from main, or a Kitchen EVM patch from its maintenance line `releases/kitchen-evm/<major>.<minor>.x`.
export function releaseSource(ref, pkg) {
  if (ref === "refs/heads/main") return { branch: "main" };
  const line = /^refs\/heads\/releases\/kitchen-evm\/((?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\.x$/.exec(ref ?? "");
  if (line && pkg === "kitchen-evm") return { branch: ref.slice("refs/heads/".length), line: line[1] };
  throw new Error(`Release ${pkg} only from main${pkg === "kitchen-evm" ? " or releases/kitchen-evm/<major>.<minor>.x" : ""}`);
}
// The source of a dispatched job: its exact branch ref under Actions; otherwise (local runs, pull request refs) main.
export function dispatchSource(ref, pkg) {
  return releaseSource(ref?.startsWith("refs/heads/") ? ref : "refs/heads/main", pkg);
}
// A job dispatched on a maintenance line handles only releases of that line.
export function requireSourceLine(source, ver) {
  if (source.line && version(ver).split(".").slice(0, 2).join(".") !== source.line) {
    throw new Error(`${ver} is not on the ${source.branch} line; dispatch from that release's own line`);
  }
}
// A maintenance branch is trusted only while its rules forbid creating, deleting and force-pushing it and require a
// pull request with at least one approval: otherwise a writer could point it at unreviewed code. Bypass lists are not
// readable through the rules API, so an actor with an always-bypass can still create or push a line unreviewed.
export function protectedLine(rules) {
  if (!Array.isArray(rules)) throw new Error("Invalid branch rules");
  const types = new Set(rules.map((rule) => rule?.type));
  return ["creation", "deletion", "non_fast_forward"].every((type) => types.has(type))
    && rules.some((rule) => rule?.type === "pull_request" && rule.parameters?.required_approving_review_count >= 1);
}
// Child output can hold signed URLs or other secrets; logs get only the exit status and an HTTP status code.
export function childStatus(failure) {
  const http = /\bHTTP (\d{3})\b/.exec(String(failure?.stderr ?? ""))?.[1];
  return `exit ${failure?.status ?? "unknown"}${http ? `, HTTP ${http}` : ""}`;
}
// Downloads release assets without passing gh's output through: a failed signed-asset redirect prints its signed URL.
export function ghDownload(args) {
  try {
    execFileSync("gh", ["release", "download", ...args], { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" });
  } catch (error) {
    throw new Error(`gh release download failed (${childStatus(error)})`);
  }
}
export function validateRelease(dir, pkg, ver, files) {
  const allowed = FILES.get(pkg);
  if (!allowed) throw new Error(`unknown package: ${pkg}`);
  if (files.some((name) => !allowed.includes(name) && !(pkg === "kitchen-evm" && name === "pot-profile.json"))) {
    throw new Error(`unrecognized artifact for ${pkg}`);
  }
  const manifest = json(join(dir, "manifest.json"));
  const addresses = json(join(dir, "addresses.json"));
  for (const value of [manifest, addresses]) {
    if (value.package !== pkg || value.version !== version(ver) || !/^[0-9a-f]{40}$/.test(value.commit)) {
      throw new Error(`release identity mismatch for ${pkg}@${ver}`);
    }
  }
  if (manifest.commit !== addresses.commit) throw new Error("release commits disagree");
  for (const name of files) {
    const bytes = readFileSync(join(dir, name));
    const expected = pkg === "kitchen-evm" && name === "abis.json" ? manifest.abis?.sha256
      : name === "pot-profile.json" ? manifest.potProfile?.sha256
      : manifest.artifacts?.find((a) => a.name === name)?.sha256;
    if (!/^[0-9a-f]{64}$/.test(expected ?? "") || sha256(bytes) !== expected) {
      throw new Error(`digest mismatch: ${name}`);
    }
  }

  if (pkg === "kitchen-evm" && (addresses.pot?.scheme === "create3" || manifest.potProfile !== undefined)) {
    validateProfileRelease(dir, manifest, addresses);
  }
  return { manifest, addresses };
}
// Read historical constructors from their ABI. Current Pots require explicit creation identity;
// their creation-code hash is introspection, never the CREATE3 authentication anchor.
export function initCode(artifact, router, context) {
  if (!/^0x([0-9a-f]{2})+$/i.test(artifact?.bytecode ?? "")) throw new Error("no creation bytecode");
  const inputs = artifact.abi?.find((entry) => entry.type === "constructor")?.inputs ?? [];
  if (inputs.length === 0) return artifact.bytecode;
  if (inputs.length === 1 && inputs[0].type === "address") {
    if (!/^0x[0-9a-f]{40}$/i.test(router ?? "")) throw new Error("this initcode needs its Router");
    return artifact.bytecode + router.slice(2).toLowerCase().padStart(64, "0");
  }
  const types = inputs.map(({ type }) => type).join(",");
  // Dispatcher releases add the Kitchen's Dispatcher as a sixth Pot constructor argument.
  const withDispatcher = types === "address,address,bytes32,bool,address,address";
  if (types === "address,address,bytes32,bool,address" || withDispatcher) {
    if (!/^0x[0-9a-f]{40}$/i.test(context?.kitchen ?? "")
        || !/^0x[0-9a-f]{40}$/i.test(context?.owner ?? "")
        || !/^0x[0-9a-f]{64}$/i.test(context?.salt ?? "")
        || typeof context?.fixed !== "boolean" || !/^0x[0-9a-f]{40}$/i.test(router ?? "")
        || (withDispatcher && !/^0x[0-9a-f]{40}$/i.test(context?.dispatcher ?? ""))) {
      throw new Error(`CREATE3 Pot initcode needs kitchen, owner, salt, fixed${withDispatcher ? ", Router and Dispatcher" : " and Router"}`);
    }
    return artifact.bytecode + [context.kitchen.slice(2), context.owner.slice(2), context.salt.slice(2),
      context.fixed ? "1" : "0", router.slice(2), ...(withDispatcher ? [context.dispatcher.slice(2)] : [])].map((value) => value.toLowerCase().padStart(64, "0")).join("");
  }
  throw new Error(`unrecognised constructor (${inputs.map((input) => input.type).join(",")})`);
}
export function fetchRelease(pkg, ver, dir) {
  version(ver);
  const files = FILES.get(pkg);
  if (!files) throw new Error(`unknown package: ${pkg}`);
  mkdirSync(dir, { recursive: true });
  const download = [`${pkg}-v${ver}`, "--repo", KITCHEN_REPO, "--dir", dir];
  ghDownload([...download, ...["manifest.json", "addresses.json", ...files].flatMap((name) => ["--pattern", name])]);
  const manifest = json(join(dir, "manifest.json"));
  if (pkg === "kitchen-evm" && manifest.potProfile) ghDownload([...download, "--pattern", "pot-profile.json"]);
  return validateRelease(dir, pkg, ver, files);
}
if (process.argv[1] && realpathSync(new URL(import.meta.url)) === realpathSync(process.argv[1])) {
  if (process.argv.some(value => value === "--repo" || value.startsWith("--repo="))) {
    throw new Error("the release repository is fixed");
  }
  fetchRelease(arg("package"), arg("version"), arg("dir"));
}
