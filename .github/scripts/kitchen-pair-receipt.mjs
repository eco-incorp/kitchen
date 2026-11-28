// The durable record that a protected deploy verified one exact installed Kitchen with one exact
// counterpart on one target. The deploy job writes the receipt after its installed-pair check and
// uploads it unarchived as a workflow artifact, for which GitHub records a SHA-256 digest. `record`
// reads that run and artifact back through the GitHub API, checks both, and writes the receipt and its
// provenance under docs/kitchen/deployments/receipts for review in an ordinary pull request. `check`
// validates every tracked receipt offline and refuses any change to one that is already on the base.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const REPO = 'eco-incorp/kitchen';
export const RECEIPT_DIR = 'docs/kitchen/deployments/receipts';
export const RECEIPT_SCHEMA = 'kitchen-installed-pair-receipt/v1';
export const PROVENANCE_SCHEMA = 'kitchen-installed-pair-provenance/v1';
const ENVIRONMENT = 'release-deploy';
// The cooks each family's installed-pair check runs; a receipt names exactly these and no others.
export const COOKS = Object.freeze({
  evm: ['fixed-private:installed-pot', 'dynamic-private:simulated-mint', 'shared:simulated-mint'],
  svm: ['inline:installed-program', 'staged:installed-program'],
});

const networks = JSON.parse(readFileSync(new URL('../chains.json', import.meta.url)));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = reason => { throw new Error(`Installed-pair receipt: ${reason}`); };
const encode = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);

const version = v => typeof v === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v);
const digest = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const evmAddress = v => typeof v === 'string' && /^0x(?!0{40}$)[a-f0-9]{40}$/.test(v);
const solanaKey = v => typeof v === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v);
const positive = v => Number.isSafeInteger(v) && v > 0;

// Key order here is the canonical byte order, and each predicate refuses anything else.
const KITCHEN = {
  evm: { version, manifestSha256: digest, artifactSha256: digest, addressesSha256: digest,
    router: evmAddress, implementation: evmAddress, kitchen: evmAddress, verificationPot: evmAddress },
  svm: { version, manifestSha256: digest, artifactSha256: digest, addressesSha256: digest,
    program: solanaKey, programData: solanaKey, authority: solanaKey },
};
const COUNTERPART = {
  evm: { version, address: evmAddress, runtimeSha256: digest, probe: v => v === 'arithmetic-v1' },
  svm: { version, address: solanaKey, runtimeSha256: digest, probe: v => v === 'arithmetic-v1',
    elfLength: positive, authority: v => v === null || solanaKey(v) },
};

function shaped(value, shape, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} is not an object`);
  const keys = Object.keys(shape);
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) fail(`${label} fields`);
  return Object.fromEntries(keys.map(key => {
    if (!shape[key](value[key])) fail(`${label}.${key}`);
    return [key, value[key]];
  }));
}

function trackedTarget(target) {
  const family = target?.family;
  if (family !== 'evm' && family !== 'svm') fail('target.family');
  const network = Object.hasOwn(networks[family], target.name ?? '') ? networks[family][target.name] : undefined;
  if (!network || target.identity !== (family === 'evm' ? String(network.id) : network.genesis)) fail('target is not a tracked network');
  return { family, name: target.name, identity: target.identity };
}

function canonicalReceipt(value) {
  if (!value || typeof value !== 'object' || Object.keys(value).join() !== 'schema,status,target,kitchen,counterpart,cooks') {
    fail('fields');
  }
  if (value.schema !== RECEIPT_SCHEMA) fail('unsupported schema');
  if (value.status !== 'installed-pair') fail('status');
  const target = trackedTarget(value.target);
  if (Object.keys(value.target).join() !== 'family,name,identity') fail('target fields');
  const cooks = COOKS[target.family];
  if (!Array.isArray(value.cooks) || value.cooks.join() !== cooks.join()) fail('cooks');
  return { schema: RECEIPT_SCHEMA, status: 'installed-pair', target,
    kitchen: shaped(value.kitchen, KITCHEN[target.family], 'kitchen'),
    counterpart: shaped(value.counterpart, COUNTERPART[target.family], 'counterpart'), cooks: [...cooks] };
}

// The name carries the versions and target for people and a digest of the canonical bytes for identity, so two
// different installs of the same versions on one target are two receipts.
export function receiptName(receipt, bytes = encode(receipt)) {
  const { target, kitchen, counterpart } = receipt;
  if (!version(kitchen?.version) || !version(counterpart?.version)) fail('versions');
  return `installed-pair-v1-${target.name}-kitchen-${kitchen.version}-counterpart-${counterpart.version}-${sha256(bytes).slice(0, 16)}.json`;
}
const provenanceName = name => name.replace(/\.json$/, '.provenance.json');
const RECEIPT_NAME = /^installed-pair-v1-[a-z0-9-]+-kitchen-[0-9.]+-counterpart-[0-9.]+-[a-f0-9]{16}\.json$/;

// Only a confirmed installed-pair check produces a receipt. A rehearsal, or an unpaired bootstrap,
// repair or record recovery, has none, and nothing here records a fee, plan, block or slot.
export function installedPairReceipt(target, kitchen, result) {
  if (result?.status !== 'installed-pair' || !result.counterpart) fail('only a confirmed installed pair has a receipt');
  const receipt = canonicalReceipt({ schema: RECEIPT_SCHEMA, status: 'installed-pair', target, kitchen,
    counterpart: result.counterpart, cooks: COOKS[target?.family] });
  const bytes = encode(receipt);
  return { name: receiptName(receipt, bytes), bytes, receipt };
}

export function parseReceipt(bytes, name) {
  let value;
  try { value = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { fail('not JSON'); }
  const receipt = canonicalReceipt(value);
  if (!encode(receipt).equals(Buffer.from(bytes))) fail('bytes are not canonical');
  if (name !== undefined && receiptName(receipt, Buffer.from(bytes)) !== name) fail('file name does not match its contents');
  return receipt;
}

// A consumer names the exact pair it relies on; any difference in target, installed Kitchen and
// release, or counterpart refuses.
export function requireReceiptFor(bytes, expected) {
  const receipt = parseReceipt(bytes);
  for (const part of ['target', 'kitchen', 'counterpart']) {
    if (JSON.stringify(receipt[part]) !== JSON.stringify(canonicalReceipt({ ...receipt, [part]: expected[part] })[part])) {
      fail(`${part} differs from the expected pair`);
    }
  }
  return receipt;
}

const PROVENANCE = {
  schema: v => v === PROVENANCE_SCHEMA, receipt: v => typeof v === 'string', receiptSha256: digest,
  repository: v => v === REPO, workflow: v => /^\.github\/workflows\/deploy-kitchen-(?:evm|svm)\.yml$/.test(v),
  ref: v => v === 'refs/heads/main', headSha: v => /^[a-f0-9]{40}$/.test(v), runId: positive,
  runAttempt: v => v === 1, environment: v => v === ENVIRONMENT, artifactId: positive, artifactDigest: v => /^sha256:[a-f0-9]{64}$/.test(v),
};

export function parseProvenance(bytes, receiptBytes, name) {
  let value;
  try { value = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { fail('provenance is not JSON'); }
  const provenance = shaped(value, PROVENANCE, 'provenance');
  if (!encode(provenance).equals(Buffer.from(bytes))) fail('provenance bytes are not canonical');
  const receipt = parseReceipt(receiptBytes, name);
  const receiptSha256 = sha256(receiptBytes);
  if (provenance.receipt !== name || provenance.receiptSha256 !== receiptSha256 || provenance.artifactDigest !== `sha256:${receiptSha256}` ||
      provenance.workflow !== `.github/workflows/deploy-kitchen-${receipt.target.family}.yml`) {
    fail('provenance does not bind this receipt');
  }
  return provenance;
}

function api(token, request) {
  if (!token?.trim()) fail('GH_TOKEN with read access to the Kitchen repository is required');
  const headers = { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` };
  const get = async (path, accept) => {
    const response = await request(`https://api.github.com/repos/${REPO}/${path}`, {
      redirect: 'manual', signal: AbortSignal.timeout(30_000), headers: accept ? { ...headers, accept } : headers,
    });
    return response;
  };
  return {
    json: async path => {
      const response = await get(path);
      if (!response.ok) fail(`GitHub refused ${path.split('?')[0]}`);
      return response.json();
    },
    // A file's exact bytes at a commit, read as data and never executed.
    file: async path => {
      const response = await get(path, 'application/vnd.github.raw+json');
      if (!response.ok) fail(`GitHub refused ${path.split('?')[0]}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length || bytes.length > 65_536) fail(`${path.split('?')[0]} is empty or too large to be a receipt file`);
      return bytes;
    },
    // The artifact download redirects to storage, which receives no GitHub credential.
    bytes: async path => {
      const response = await get(path);
      const location = response.status === 302 ? response.headers.get('location') : null;
      if (!location?.startsWith('https://')) fail('artifact download did not redirect to storage');
      const blob = await request(location, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
      if (!blob.ok) fail('artifact storage refused the download');
      return Buffer.from(await blob.arrayBuffer());
    },
  };
}

// Reads the run and the named artifact back from GitHub and returns the receipt and its provenance
// only when the run is an approved, successful, first-attempt main dispatch of a deploy workflow and
// the downloaded bytes match the digest GitHub recorded for the artifact.
export async function fetchVerifiedReceipt({ runId, name, token = process.env.GH_TOKEN, request = fetch }) {
  if (!positive(runId)) fail('run ID');
  if (!RECEIPT_NAME.test(name ?? '')) fail('artifact name');
  const github = api(token, request);
  const run = await github.json(`actions/runs/${runId}`);
  const family = /^\.github\/workflows\/deploy-kitchen-(evm|svm)\.yml$/.exec(run?.path ?? '')?.[1];
  if (run?.id !== runId || run.repository?.full_name !== REPO || !family || run.event !== 'workflow_dispatch' ||
      run.head_branch !== 'main' || run.run_attempt !== 1 || run.status !== 'completed' || run.conclusion !== 'success' ||
      !/^[a-f0-9]{40}$/.test(run.head_sha ?? '')) {
    fail('the run is not a successful first-attempt main dispatch of a Kitchen deploy workflow');
  }
  const [approvals, onMain, listing] = await Promise.all([
    github.json(`actions/runs/${runId}/approvals`),
    github.json(`compare/${run.head_sha}...main`),
    github.json(`actions/runs/${runId}/artifacts?name=${encodeURIComponent(name)}&per_page=100`),
  ]);
  const approved = Array.isArray(approvals) && approvals.filter(entry =>
    entry?.environments?.some(environment => environment?.name === ENVIRONMENT));
  if (!approved?.length || !approved.every(entry => entry.state === 'approved')) fail(`the run has no approval for ${ENVIRONMENT}`);
  if (!['ahead', 'identical'].includes(onMain?.status)) fail('the run commit is not on main');
  const matches = Array.isArray(listing?.artifacts) ? listing.artifacts.filter(item => item?.name === name) : [];
  const [artifact] = matches;
  if (matches.length !== 1 || artifact.expired !== false || !positive(artifact.id) || artifact.workflow_run?.id !== runId ||
      artifact.workflow_run.head_sha !== run.head_sha || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? '')) {
    fail('the run has no single unexpired artifact with a GitHub digest under that name');
  }
  const bytes = await github.bytes(`actions/artifacts/${artifact.id}/zip`);
  if (`sha256:${sha256(bytes)}` !== artifact.digest) fail('downloaded bytes differ from the GitHub digest; an archived artifact is not a receipt');
  const receipt = parseReceipt(bytes, name);
  if (receipt.target.family !== family) fail('the receipt family differs from the deploy workflow');
  const provenance = encode({ schema: PROVENANCE_SCHEMA, receipt: name, receiptSha256: sha256(bytes), repository: REPO,
    workflow: run.path, ref: 'refs/heads/main', headSha: run.head_sha, runId, runAttempt: 1, environment: ENVIRONMENT,
    artifactId: artifact.id, artifactDigest: artifact.digest });
  parseProvenance(provenance, bytes, name);
  return { name, bytes, provenance };
}

// Records a verified receipt and its provenance. The same receipt verified again, by a replay of its run or by a
// later run of the same installed pair, keeps its first recorded evidence and changes nothing. An interrupted
// recording, with the receipt written but not its provenance, completes on the next run.
export async function recordReceipt({ dir = RECEIPT_DIR, ...options }) {
  const { name, bytes, provenance } = await fetchVerifiedReceipt(options);
  mkdirSync(dir, { recursive: true });
  const receiptPath = join(dir, name);
  const provenancePath = join(dir, provenanceName(name));
  if (existsSync(receiptPath) && !readFileSync(receiptPath).equals(bytes)) fail(`${name} is already recorded with different bytes`);
  if (!existsSync(receiptPath)) writeFileSync(receiptPath, bytes, { flag: 'wx' });
  if (existsSync(provenancePath)) {
    return { name, recorded: false, runId: parseProvenance(readFileSync(provenancePath), bytes, name).runId };
  }
  writeFileSync(provenancePath, provenance, { flag: 'wx' });
  return { name, recorded: true, runId: options.runId };
}

async function verifyAgainstRun({ name, receiptBytes, provenanceBytes, ...options }) {
  const provenance = parseProvenance(provenanceBytes, receiptBytes, name);
  const fetched = await fetchVerifiedReceipt({ ...options, runId: provenance.runId, name });
  if (!fetched.bytes.equals(receiptBytes) || !fetched.provenance.equals(provenanceBytes)) {
    fail('the receipt differs from its workflow artifact');
  }
  return provenance;
}

// Re-reads a tracked receipt's run and artifact and requires the same bytes and provenance.
export async function verifyRecorded({ dir = RECEIPT_DIR, name, ...options }) {
  return verifyAgainstRun({ ...options, name, receiptBytes: readFileSync(join(dir, name)),
    provenanceBytes: readFileSync(join(dir, provenanceName(name))) });
}

// Run by the trusted base-branch workflow for a pull request: it reads the pull request's changed paths and the
// exact bytes of each added receipt pair at its head commit through the API, as data, and verifies every pair against
// its GitHub run and artifact. Receipts are append-only: any other change to a receipt pair refuses; the README may change.
export async function checkPullRequest({ number, headSha, token = process.env.GH_TOKEN, request = fetch }) {
  if (!positive(number) || !/^[a-f0-9]{40}$/.test(headSha ?? '')) fail('pull request number and head commit');
  const github = api(token, request);
  const files = [];
  for (let page = 1; ; page++) {
    const batch = await github.json(`pulls/${number}/files?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) fail('pull request files');
    files.push(...batch);
    if (batch.length < 100) break;
    if (page === 30) fail('the pull request lists more files than GitHub returns');
  }
  const prefix = `${RECEIPT_DIR}/`;
  const readme = `${prefix}README.md`;
  const added = [];
  for (const { filename, status, previous_filename: previous } of files) {
    if (!filename?.startsWith(prefix) && !previous?.startsWith(prefix)) continue;
    if (filename === readme && previous === undefined) continue;
    const name = filename.slice(prefix.length);
    if (status !== 'added' || previous !== undefined) fail('recorded receipts are append-only; a receipt pair was changed, moved or removed');
    if (!RECEIPT_NAME.test(name.replace(/\.provenance\.json$/, '.json'))) fail('only receipt pairs and the README belong in the receipts directory');
    added.push(name);
  }
  const receipts = added.filter(name => !name.endsWith('.provenance.json'));
  if (added.length !== receipts.length * 2 || receipts.some(name => !added.includes(provenanceName(name)))) {
    fail('each added receipt needs its provenance, added in the same pull request');
  }
  for (const name of receipts) {
    const read = file => github.file(`contents/${prefix}${file}?ref=${headSha}`);
    const provenance = await verifyAgainstRun({ token, request, name, receiptBytes: await read(name), provenanceBytes: await read(provenanceName(name)) });
    console.log(`${name} matches run ${provenance.runId} artifact ${provenance.artifactId}`);
  }
  return receipts;
}

const changedReceipts = (dir, base, git) => {
  if (!/^[a-f0-9]{40}$/.test(base ?? '')) fail('base commit');
  return git(['diff', '--no-renames', '--name-status', `${base}...HEAD`, '--', dir]).split('\n').filter(Boolean)
    .map(line => line.split('\t')).filter(([, path]) => !path.endsWith('/README.md'));
};

// Offline: every recorded receipt is canonical and bound by its provenance. Against a base commit, existing receipts
// are append-only (the README may change), and the receipts this change adds are returned for online verification.
export function checkTracked({ dir = RECEIPT_DIR, base, git = args => execFileSync('git', args, { encoding: 'utf8' }) } = {}) {
  const files = existsSync(dir) ? readdirSync(dir) : [];
  const receipts = files.filter(file => file !== 'README.md' && !file.endsWith('.provenance.json'));
  for (const file of files.filter(file => file.endsWith('.provenance.json'))) {
    if (!receipts.includes(file.replace(/\.provenance\.json$/, '.json'))) fail(`${file} has no receipt`);
  }
  for (const file of receipts) {
    if (!RECEIPT_NAME.test(file)) fail(`${file} is not an installed-pair receipt name`);
    const provenance = join(dir, provenanceName(file));
    if (!existsSync(provenance)) fail(`${file} has no provenance`);
    parseProvenance(readFileSync(provenance), readFileSync(join(dir, file)), file);
  }
  if (base === undefined) return { count: receipts.length, added: [] };
  const changed = changedReceipts(dir, base, git);
  if (changed.some(([status]) => status !== 'A')) fail('recorded receipts are append-only; an existing receipt was changed or removed');
  const added = changed.map(([, path]) => path.split('/').at(-1)).filter(file => !file.endsWith('.provenance.json'));
  return { count: receipts.length, added };
}

async function main(argv) {
  const option = name => { const index = argv.indexOf(`--${name}`); return index === -1 ? undefined : argv[index + 1]; };
  const [command] = argv;
  if (command === 'record') {
    const { name, recorded, runId } = await recordReceipt({ runId: Number(option('run')), name: option('name') });
    console.log(recorded ? `Recorded ${name} from run ${runId}` : `${name} is already recorded from run ${runId}; nothing changed`);
  } else if (command === 'verify') {
    const provenance = await verifyRecorded({ name: option('name') });
    console.log(`${option('name')} matches run ${provenance.runId} artifact ${provenance.artifactId}`);
  } else if (command === 'check') {
    const { count, added } = checkTracked({ base: option('base') });
    console.log(`Checked ${count} recorded installed-pair receipts offline; ${added.length} added by this change`);
    if (added.length && argv.includes('--refuse-additions')) {
      fail('the base branch cannot verify receipts yet, so no receipt can be added');
    }
  } else if (command === 'check-pr') {
    const verified = await checkPullRequest({ number: Number(process.env.PR_NUMBER), headSha: process.env.HEAD_SHA });
    console.log(verified.length ? `Verified ${verified.length} added installed-pair receipts against their runs` : 'No receipt pair added; nothing to verify');
  } else fail('expected record --run <id> --name <file>, verify --name <file>, check [--base <commit>], or check-pr');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
