import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { childEnvironment } from './cast-deploy.mjs';
import { assertReleaseManifest, json, KITCHEN_REPO, protectedLine, sha256, validateRelease, version } from './release-artifacts.mjs';

const packages = new Map([
  ['kitchen-evm', ['abis.json']],
  ['kitchen-svm', ['kitchen.so', 'kitchen-idl.json']],
]);
const metaFile = 'deploy-release.json';
const goodId = (id) => Number.isSafeInteger(id) && id > 0;
const commitHash = /^[0-9a-f]{40}$/;
const releaseTag = (pkg, ver) => {
  if (!packages.has(pkg)) throw new Error('Unknown Kitchen deployment package');
  return `${pkg}-v${version(ver)}`;
};

function gh(endpoint, accept = 'application/vnd.github+json') {
  const token = process.env.GH_TOKEN;
  if (!token?.trim()) throw new Error('GH_TOKEN is required to read the exact Kitchen release');
  const result = spawnSync('gh', ['api', '--hostname', 'github.com', '-H', `Accept: ${accept}`, `repos/${KITCHEN_REPO}/${endpoint}`], {
    env: { ...childEnvironment(), GH_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024, timeout: 120_000,
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? `gh exit ${result.status}: ${String(result.stderr ?? '').trim().split('\n')[0]}`;
    throw new Error(`Could not read the canonical Kitchen release via GitHub (${detail})`);
  }
  return result.stdout;
}

export function sourceTagCommit(tag, read = (endpoint) => JSON.parse(gh(endpoint))) {
  const ref = read(`git/ref/tags/${tag}`);
  if (ref?.ref !== `refs/tags/${tag}`) throw new Error('GitHub did not return the exact Kitchen source tag');
  let object = ref.object;
  for (let depth = 0; depth <= 8; depth++) {
    if (!commitHash.test(object?.sha ?? '')) throw new Error('Invalid Kitchen source tag object');
    if (object.type === 'commit') return object.sha;
    if (object.type !== 'tag' || depth === 8) break;
    const annotation = read(`git/tags/${object.sha}`);
    if (annotation?.sha !== object.sha || (depth === 0 && annotation.tag !== tag)) {
      throw new Error('GitHub did not return the exact Kitchen source tag annotation');
    }
    object = annotation.object;
  }
  throw new Error('The Kitchen source tag must resolve to a commit through at most eight annotations');
}

// An EVM maintenance patch ships from `releases/kitchen-evm/<major>.<minor>.x` and is never merged into main; accept it only
// from the protected branch of its own line. A failed read refuses the release with its cause.
function onMaintenanceLine(pkg, ver, commit, read) {
  if (pkg !== 'kitchen-evm') return false;
  const branch = `releases/${pkg}/${ver.split('.').slice(0, 2).join('.')}.x`;
  let rules, head;
  try {
    rules = read(`rules/branches/${encodeURIComponent(branch)}?per_page=100`);
    head = read(`git/ref/heads/${branch}`);
  } catch (error) {
    throw new Error(`Kitchen source tag is not on main, and its maintenance branch ${branch} could not be read: ${error.message}`,
      { cause: error });
  }
  // A full page could hide further rules; refuse rather than paginate past what the check has seen.
  if (!Array.isArray(rules) || rules.length >= 100 || !protectedLine(rules) || head?.ref !== `refs/heads/${branch}` ||
      head.object?.type !== 'commit' || !commitHash.test(head.object.sha ?? '')) {
    return false;
  }
  if (head.object.sha === commit) return true;
  const relation = read(`compare/${commit}...${head.object.sha}?per_page=1`);
  return relation?.status === 'ahead' && relation.merge_base_commit?.sha === commit;
}

function exactRelease(pkg, ver, request) {
  const tag = releaseTag(pkg, ver);
  const read = endpoint => JSON.parse(request(endpoint));
  const release = read(`releases/tags/${tag}`);
  if (release?.tag_name !== tag || release.draft !== false || release.prerelease !== false ||
      typeof release.published_at !== 'string' || !Number.isFinite(Date.parse(release.published_at)) ||
      !goodId(release.id) || !Array.isArray(release.assets)) {
    throw new Error('Expected the exact published Kitchen release');
  }
  const commit = sourceTagCommit(tag, read);
  const main = read('git/ref/heads/main');
  if (main?.ref !== 'refs/heads/main' || main.object?.type !== 'commit' || !commitHash.test(main.object.sha ?? '')) {
    throw new Error('Could not verify the canonical Kitchen main ref');
  }
  if (main.object.sha !== commit) {
    const relation = read(`compare/${commit}...${main.object.sha}?per_page=1`);
    if ((relation?.status !== 'ahead' || relation.merge_base_commit?.sha !== commit) && !onMaintenanceLine(pkg, ver, commit, read)) {
      throw new Error('Kitchen source tag is not on main or its protected maintenance branch');
    }
  }
  return { id: release.id, commit, assets: release.assets, immutable: release.immutable === true };
}

function releaseAsset(release, name) {
  const assets = release.assets.filter(asset => asset.name === name);
  if (assets.length > 1 || (assets.length === 1 && (!goodId(assets[0].id) || assets[0].state !== 'uploaded'))) {
    throw new Error(`Invalid Kitchen release asset: ${name}`);
  }
  return assets[0];
}

const assetId = (release, name) => releaseAsset(release, name)?.id;

function requiredInput(release, name) {
  const asset = releaseAsset(release, name);
  if (!asset) throw new Error(`Missing Kitchen release asset: ${name}`);
  if (!/^sha256:[0-9a-f]{64}$/.test(asset.digest ?? '')) throw new Error(`Missing or invalid Kitchen release asset digest: ${name}`);
  return { id: asset.id, digest: asset.digest };
}

function download(id, request = gh) {
  return request(`releases/assets/${id}`, 'application/octet-stream');
}

function checkedDigest(name, bytes, pin) {
  const digest = sha256(bytes);
  if (pin !== `sha256:${digest}`) throw new Error(`GitHub Release asset bytes differ: ${name}`);
  return digest;
}

function releaseInputs(pkg, manifest) {
  return ['manifest.json', 'addresses.json', ...packages.get(pkg),
    ...(pkg === 'kitchen-evm' && manifest.potProfile !== undefined ? ['pot-profile.json'] : [])];
}

export function checkedDeployRelease(pkg, ver, dir, expectedBinding) {
  const tag = releaseTag(pkg, ver);
  const meta = json(join(dir, metaFile));
  const manifestBytes = readFileSync(join(dir, 'manifest.json'));
  const manifestSha256 = checkedDigest('manifest.json', manifestBytes, meta.assets?.['manifest.json']?.digest);
  const manifest = JSON.parse(manifestBytes);
  const names = releaseInputs(pkg, manifest);
  if (manifest.commit !== meta.commit || !goodId(meta.id) || names.some(name => !goodId(meta.assets?.[name]?.id))) {
    throw new Error('Kitchen artifact manifest does not match the exact source tag and release');
  }
  const digests = Object.fromEntries(names.map(name => [name, name === 'manifest.json' ? manifestSha256
    : checkedDigest(name, readFileSync(join(dir, name)), meta.assets[name].digest)]));
  assertReleaseManifest(manifest, tag, digests['addresses.json']);
  const binding = sha256(JSON.stringify([meta.id, meta.commit, names.map(name => [name, meta.assets[name].id, digests[name]])]));
  if (expectedBinding !== undefined && binding !== expectedBinding) throw new Error('Kitchen release changed since preflight');

  const { manifest: checked, addresses } = validateRelease(dir, pkg, ver, packages.get(pkg));
  const pins = {
    version: ver,
    manifestSha256: digests['manifest.json'],
    addressesSha256: digests['addresses.json'],
    artifactSha256: digests[packages.get(pkg)[0]],
  };
  return { manifest: checked, addresses, binding, pins };
}

export function assertRemoteRelease(pkg, ver, dir, request = gh) {
  const local = json(join(dir, metaFile));
  const remote = exactRelease(pkg, ver, request);
  if (local.id !== remote.id || local.commit !== remote.commit
      || Object.entries(local.assets).some(([name, pin]) => {
        const { id, digest } = requiredInput(remote, name);
        return id !== pin.id || digest !== pin.digest;
      })) {
    throw new Error('The exact Kitchen release, source tag, or input asset changed');
  }
  return remote;
}

export function prepareDeployRelease(pkg, ver, dir, request = gh) {
  const release = exactRelease(pkg, ver, request);
  mkdirSync(dir, { recursive: true });
  const manifestPin = requiredInput(release, 'manifest.json');
  const manifest = download(manifestPin.id, request);
  checkedDigest('manifest.json', manifest, manifestPin.digest);
  const parsed = JSON.parse(manifest);
  if (release.commit !== parsed.commit) throw new Error('Kitchen manifest commit is not the exact source tag');
  const assets = {};
  for (const name of releaseInputs(pkg, parsed)) {
    const pin = name === 'manifest.json' ? manifestPin : requiredInput(release, name);
    const bytes = name === 'manifest.json' ? manifest : download(pin.id, request);
    if (name !== 'manifest.json') checkedDigest(name, bytes, pin.digest);
    writeFileSync(join(dir, name), bytes, { flag: 'wx' });
    assets[name] = pin;
  }
  writeFileSync(join(dir, metaFile), JSON.stringify({ id: release.id, commit: release.commit, assets }), { flag: 'wx' });
  assertRemoteRelease(pkg, ver, dir, request);
  return checkedDeployRelease(pkg, ver, dir);
}

// Reads a deployment record attached to the exact release, checked against GitHub's asset digest. Its asset pin joins
// the release inputs, so every later remote check also refuses a replaced or removed record.
export function downloadDeploymentRecord(pkg, ver, dir, recordName, request = gh) {
  const meta = json(join(dir, metaFile));
  const pin = requiredInput(assertRemoteRelease(pkg, ver, dir, request), recordName);
  const bytes = download(pin.id, request);
  checkedDigest(recordName, bytes, pin.digest);
  writeFileSync(join(dir, recordName), bytes, { flag: 'wx' });
  writeFileSync(join(dir, metaFile), JSON.stringify({ ...meta, assets: { ...meta.assets, [recordName]: pin } }));
  return bytes;
}

export function pinnedRecord(dir, recordName) {
  const pin = json(join(dir, metaFile)).assets?.[recordName];
  const bytes = readFileSync(join(dir, recordName));
  checkedDigest(recordName, bytes, pin?.digest);
  if (!goodId(pin.id)) throw new Error(`Invalid Kitchen release asset: ${recordName}`);
  return { bytes, pin };
}

export function assertDeploymentRecordSlot(pkg, ver, dir, expectedBinding, recordName, expectedRecordBytes) {
  if (!/^deployment-kitchen-[a-z0-9]+-(?:mainnet|testnet|devnet)\.json$/.test(recordName)) {
    throw new Error('Invalid Kitchen deployment record name');
  }
  if (!/^[0-9a-f]{64}$/.test(expectedBinding ?? '')) throw new Error('Missing checked Kitchen release binding');
  checkedDeployRelease(pkg, ver, dir, expectedBinding);
  const release = assertRemoteRelease(pkg, ver, dir);
  const id = assetId(release, recordName);
  if (!id && release.immutable) throw new Error('The immutable Kitchen release cannot accept a deployment record; contact the release owner before deploying');
  if (id && (expectedRecordBytes === undefined
      || !(typeof expectedRecordBytes === 'function' ? expectedRecordBytes(download(id)) : download(id).equals(Buffer.from(expectedRecordBytes))))) {
    throw new Error('Kitchen deployment record already exists with different bytes; reconcile the exact record with the release owner before retrying');
  }
  return { alreadyPublished: Boolean(id), releaseId: release.id };
}

export async function publishDeploymentRecord(pkg, ver, dir, expectedBinding, recordName, recordBytes) {
  const { releaseId, alreadyPublished } = assertDeploymentRecordSlot(pkg, ver, dir, expectedBinding, recordName, recordBytes);
  if (alreadyPublished) return;

  const token = process.env.GH_TOKEN;
  if (!token?.trim()) throw new Error('Missing job-scoped GitHub token');
  const response = await fetch(`https://uploads.github.com/repos/${KITCHEN_REPO}/releases/${releaseId}/assets?name=${recordName}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000), body: recordBytes,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/vnd.github+json' },
  });
  if (response.status !== 201) throw new Error(`Kitchen deployment record upload failed (HTTP ${response.status}); do not overwrite an existing asset`);
  const uploaded = await response.json();
  const release = assertRemoteRelease(pkg, ver, dir);
  const id = assetId(release, recordName);
  if (id !== uploaded.id || !id || !download(id).equals(Buffer.from(recordBytes))) {
    throw new Error('Kitchen deployment record upload was not confirmed on the exact release');
  }
}
