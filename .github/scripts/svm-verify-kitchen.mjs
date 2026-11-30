// Verify SVM Kitchen: checks a published Kitchen SVM release and its deployment record against the tagged source, a
// clean verifiable rebuild, and the program deployed on one Solana cluster. On mainnet it can also hand that exact build
// to the Solana verified-builds flow: an otter-verify PDA written by the upgrade authority, then an OtterSec remote job.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ComputeBudgetProgram, Connection, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import { rpcUrl } from './chain-rpc.mjs';
import { assertRemoteRelease, checkedDeployRelease, downloadDeploymentRecord, pinnedRecord, prepareDeployRelease } from './kitchen-deploy-release.mjs';
import { json, KITCHEN_REPO, sha256, version as releaseVersion } from './release-artifacts.mjs';
import { classifyDeployment, installedLoaderSignature, protectedKey, releasedArtifact } from './svm-kitchen-deploy.mjs';
import { idlAddress, idlState, requireProgramMetadata, uploadIdl } from './svm-kitchen-idl.mjs';
import { feeAccounts, LOADER, uint } from './svm-kitchen-instructions.mjs';

export const SOLANA_VERIFY = '0.5.2';
export const REPO_URL = `https://github.com/${KITCHEN_REPO}`;
export const OTTER_VERIFY = new PublicKey('verifycLy8mB96wd9wqq3WDXQwM4oU6r42Th37Db9fC');
// otter-verify Initialize and Update, as solana-verify 0.5.2 encodes them. Close and anything else are refused.
export const PDA_WRITE = {
  initialize: Buffer.from([175, 175, 109, 31, 13, 152, 155, 237]),
  update: Buffer.from([219, 200, 88, 176, 158, 63, 253, 127]),
};
// Anchor's discriminator for the otter-verify `BuildParams` account.
export const BUILD_PARAMS_ACCOUNT = createHash('sha256').update('account:BuildParams').digest().subarray(0, 8);
// The /status-all entry fields this check reads; others are ignored. Rows without a commit report the string "None".
// `signer` is a base58 key, or null on historical rows, which never count for the upgrade authority.
const STATUS_FIELDS = { is_verified: 'boolean', is_closed: 'boolean', on_chain_hash: 'string', executable_hash: 'string',
  repo_url: 'string', commit: 'string' };
function validSigner(signer) {
  if (signer === null) return true;
  try { return typeof signer === 'string' && new PublicKey(signer).toBase58() === signer; } catch { return false; }
}
const OTTER_API = 'https://verify.osec.io';
// The CLI only ever receives this public endpoint, never a provider key. The pinned solana-verify submits to mainnet only.
const MAINNET = 'solana-mainnet';
const TESTNET = 'solana-testnet';
const MAINNET_PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';
// OtterSec's verified-build registry per cluster, as Solana Explorer reads it. Testnet has none.
export const REGISTRIES = { [MAINNET]: OTTER_API, 'solana-devnet': 'https://verify-devnet.osec.io' };
// shortcut: testnet's pinned public RPC often answers HTTP 503, so this same-cluster endpoint is tried next. It keeps no
// transaction history. Drop it once the pinned endpoint is reliable again.
export const TESTNET_FALLBACK_RPC = 'https://solana-testnet-rpc.publicnode.com';
const PRIORITY_MICROLAMPORTS = 100_000n;
const IMAGE = /^solanafoundation\/solana-verifiable-build@sha256:[0-9a-f]{64}$/;
const RECORD_FIELDS = ['package', 'program', 'version', 'cluster', 'genesisHash', 'programId', 'idl', 'idlSha256',
  'soSha256', 'maxLen', 'upgradeAuthority', 'smokeTested', 'kitchenProgramDataAddress', 'slot', 'feeConfig',
  'executionFeeLamports', 'deploymentSignature'];

// The recorded rebuild, as OtterSec's worker runs it: the repository root mounted, the `svm` workspace selected, and
// `--library-name kitchen` built with `--workspace` so the dependency features unify as in the release's workspace build.
// This is the exact argument list export-pda-tx records; the rebuild uses the CLI's default `--arch v0`.
export const pdaArgs = image => ['--workspace-path', 'svm', '--library-name', 'kitchen', '--base-image', image, '--', '--workspace'];

export function releaseRecipe(manifest) {
  const build = manifest.toolchain?.verifiableBuild;
  if (!IMAGE.test(build?.image ?? '') || build.solanaVerify !== SOLANA_VERIFY || build.mountPath !== 'svm'
      || !/^[0-9a-f]{64}$/.test(build.executableHash ?? '')) {
    throw new Error(`Kitchen release does not name a solana-verify ${SOLANA_VERIFY} workspace build of svm`);
  }
  return build;
}

export function checkRecord(bytes, { version, cluster, genesis, artifact }) {
  let record;
  try { record = JSON.parse(bytes); } catch {}
  const fields = Object.keys(record ?? {});
  if (fields.length !== RECORD_FIELDS.length || RECORD_FIELDS.some(field => !fields.includes(field))) {
    throw new Error('Deployment record is not Kitchen-only');
  }
  let authority;
  try { authority = new PublicKey(record.upgradeAuthority); } catch { throw new Error('Deployment record has an invalid upgrade authority'); }
  const accounts = feeAccounts(artifact.idl, authority);
  if (record.package !== 'kitchen-svm' || record.program !== 'kitchen' || record.version !== version
      || record.cluster !== cluster || record.genesisHash !== genesis || record.programId !== artifact.idl.address
      || record.idl !== 'kitchen-idl.json' || record.idlSha256 !== artifact.idlSha256 || record.soSha256 !== artifact.soSha256
      || record.smokeTested !== true || record.kitchenProgramDataAddress !== accounts.program_data.toBase58()
      || record.feeConfig !== accounts.fee_config.toBase58() || !Number.isSafeInteger(record.slot) || record.slot <= 0
      || !Number.isSafeInteger(record.maxLen) || record.maxLen <= 0) {
    throw new Error('Deployment record does not match the release and cluster');
  }
  return { authority, accounts, slot: record.slot, maxLen: record.maxLen, deploymentSignature: record.deploymentSignature };
}

export function checkRebuilt(built, artifact) {
  if (!built.equals(artifact.image)) throw new Error('A clean rebuild of the tagged source differs from the released kitchen.so');
}

// The cluster's RPC for this workflow: the configured provider. Only a read-only preflight on testnet tries the pinned
// public endpoint, then the known same-cluster fallback, each once; an endpoint that answers with another genesis fails
// the run instead of being skipped. Anything that signs keeps the configured provider. `history` is false for an
// endpoint that keeps no transaction history.
export async function clusterConnection({ cluster, chain }, { readOnly = false, connect = url => new Connection(url, 'finalized'),
  apiKey = process.env.ALCHEMY_API_KEY } = {}) {
  if (cluster !== TESTNET || !readOnly) {
    return { connection: connect(rpcUrl(chain, apiKey)), endpoint: chain.publicRpc ?? 'Alchemy', history: true };
  }
  const failures = [];
  for (const [url, history] of [[rpcUrl(chain), true], [TESTNET_FALLBACK_RPC, false]]) {
    const connection = connect(url);
    const genesis = await connection.getGenesisHash().catch(error => {
      failures.push(`${url}: ${error.message.slice(0, 160)}`);
      return null;
    });
    if (genesis === null) continue;
    if (genesis !== chain.genesis) throw new Error(`${url} does not serve ${cluster}: unexpected genesis`);
    return { connection, endpoint: url, history };
  }
  throw new Error(`No ${cluster} RPC answered: ${failures.join('; ')}`);
}

// Agave's JSON-RPC error for a node that keeps no transaction history.
export const HISTORY_UNAVAILABLE = -32011;

// Exact released bytes, zero padding, and the recorded upgrade authority, all from one finalized snapshot. The record's
// slot and capacity must be the ones its writer read from that ProgramData. An endpoint without transaction history
// cannot show the record's loader transaction: no status, or its documented history-unavailable error, leaves the
// signature unconfirmed, never confirmed. Any other error fails, and a transaction it does return must be the exact
// loader deployment.
export async function deployedKitchen(connection, genesis, artifact, record, history = true) {
  const { authority, accounts } = record;
  if (await connection.getGenesisHash() !== genesis) throw new Error('unexpected Solana cluster genesis');
  const { context, value } = await connection.getMultipleAccountsInfoAndContext(
    [accounts.kitchen_program, accounts.program_data, accounts.fee_config], { commitment: 'finalized' });
  const state = classifyDeployment({ values: value, image: artifact.image, idl: artifact.idl, accounts, authority });
  if (state.state !== 'current') throw new Error(`Deployed Kitchen is not the released executable (${state.state})`);
  if (state.programSlot !== record.slot || state.capacity !== record.maxLen) {
    throw new Error('Deployment record slot or capacity differs from the deployed ProgramData');
  }
  const deployed = { slot: context.slot, programSlot: state.programSlot, executableHash: state.previousExecutableHash };
  // One signature was asked for, so exactly one entry must come back: an explicit null (or the history-unavailable
  // error) is "not seen"; a missing, extra or undefined entry is a broken reply and fails.
  const status = history ? undefined : await connection.getSignatureStatuses([record.deploymentSignature],
    { searchTransactionHistory: true }).then(({ value }) => {
    if (!Array.isArray(value) || value.length !== 1 || value[0] === undefined) throw new Error('Malformed signature status reply');
    return value[0];
  }, error => {
    if (error?.code !== HISTORY_UNAVAILABLE) throw error;
    return null;
  });
  if (status === null) return { ...deployed, loaderSignature: 'unconfirmed' };
  await installedLoaderSignature(connection, record.deploymentSignature, { ...state, accounts });
  return { ...deployed, loaderSignature: 'confirmed' };
}

export const verificationBinding = ({ releaseBinding, recordPin, recordBytes, cluster, genesis, program, record, deployed }) =>
  sha256(JSON.stringify([releaseBinding, recordPin.id, recordPin.digest, sha256(recordBytes), cluster, genesis, program,
    record.accounts.program_data.toBase58(), record.authority.toBase58(), deployed.executableHash, deployed.programSlot]));

// OtterSec lists one verification per PDA signer. Only the upgrade authority's single, well-formed entry for this
// exact build, explicitly not closed, counts. A malformed entry or a duplicate authority row leaves the state unknown.
export function explorerState(entries, { authority, commit, executableHash }) {
  if (entries.some(entry => entry === null || typeof entry !== 'object' || !validSigner(entry.signer)
      || Object.entries(STATUS_FIELDS).some(([field, type]) => typeof entry[field] !== type))) {
    throw new Error('OtterSec status unavailable (malformed entry)');
  }
  const mine = entries.filter(entry => entry.signer === authority);
  if (mine.length > 1) throw new Error('OtterSec status unavailable (several entries for the upgrade authority)');
  if (!mine.length || mine[0].is_verified !== true || mine[0].is_closed !== false) return 'unverified';
  const [entry] = mine;
  return entry.on_chain_hash === executableHash && entry.executable_hash === executableHash && entry.commit === commit
    && [REPO_URL, `${REPO_URL}/tree/${commit}`].includes(entry.repo_url) ? 'verified' : 'other-build';
}

// Anything but a JSON array from HTTP 200 leaves the explorer state unknown; it never counts as unverified.
export async function readExplorer(program, request = fetch, registry = OTTER_API) {
  const response = await request(`${registry}/status-all/${program}`, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200) throw new Error(`OtterSec status unavailable (HTTP ${response.status})`);
  let entries;
  try { entries = await response.json(); } catch { throw new Error('OtterSec status unavailable (not JSON)'); }
  if (!Array.isArray(entries)) throw new Error('OtterSec status unavailable (unexpected shape)');
  return entries;
}

// The cluster's explorer status line. Only read after the byte comparison passed, and it never changes that outcome: a
// registry that cannot be reached leaves the explorer state unknown.
export async function explorerReport(cluster, program, target, request = fetch) {
  const registry = REGISTRIES[cluster];
  if (!registry) return `Explorer: no hosted verified-build registry for ${cluster}; the byte comparison above is the check`;
  const name = cluster === MAINNET ? 'OtterSec' : `OtterSec's ${cluster} registry`;
  const state = await readExplorer(program, request, registry).then(entries => explorerState(entries, target))
    .catch(error => error.message ?? String(error));
  return { verified: `${name} reports this exact build verified`,
    'other-build': `${name} reports a different build or source as verified; this release is not explorer-verified there`,
    unverified: `Not explorer-verified on ${cluster} for this exact build` }[state] ?? `Explorer state unknown (${name}): ${state}`;
}

function readString(data, at) {
  const end = at + 4 + data.readUInt32LE(at);
  if (end > data.length) throw new Error('truncated verification PDA data');
  return [data.toString('utf8', at + 4, end), end];
}

// The Borsh build parameters: version, git URL, commit, args and deployed slot.
function readParams(data, start) {
  let at = start;
  const params = {};
  [params.version, at] = readString(data, at);
  [params.gitUrl, at] = readString(data, at);
  [params.commit, at] = readString(data, at);
  const count = data.readUInt32LE(at);
  at += 4;
  params.args = [];
  for (let i = 0; i < count; i++) {
    let arg;
    [arg, at] = readString(data, at);
    params.args.push(arg);
  }
  params.deployedSlot = data.readBigUInt64LE(at);
  return [params, at + 8];
}

export function decodeBuildParams(data) {
  const [params, end] = readParams(data, 8);
  if (end !== data.length) throw new Error('unexpected verification PDA data');
  return params;
}

// A finalized otter-verify account, sized exactly by the program: discriminator, program, signer, the build
// parameters, then the PDA bump.
export function decodeBuildAccount(data) {
  if (data.length < 72 || !data.subarray(0, 8).equals(BUILD_PARAMS_ACCOUNT)) throw new Error('Verification PDA is not an otter-verify build account');
  const [params, end] = readParams(data, 72);
  if (end + 1 !== data.length) throw new Error('unexpected verification PDA account');
  return { program: new PublicKey(data.subarray(8, 40)), signer: new PublicKey(data.subarray(40, 72)), bump: data[end], ...params };
}

export const expectedParams = ({ commit, image, deployedSlot }) =>
  ({ version: SOLANA_VERIFY, gitUrl: REPO_URL, commit, args: pdaArgs(image), deployedSlot: BigInt(deployedSlot) });

const sameParams = (params, expected) => params.version === expected.version && params.gitUrl === expected.gitUrl
  && params.commit === expected.commit && params.deployedSlot === expected.deployedSlot
  && JSON.stringify(params.args) === JSON.stringify(expected.args);

const pdaSeeds = (program, authority) => [Buffer.from('otter_verify'), authority.toBuffer(), program.toBuffer()];

export function verificationPda(program, authority) {
  return PublicKey.findProgramAddressSync(pdaSeeds(program, authority), OTTER_VERIFY)[0];
}

// The finalized PDA for this program and authority: absent (Initialize), current (reuse), or stale build parameters
// on the same identity (Update). Another owner, account type, bump, program or signer refuses before any signing.
export function pdaState(account, { program, authority, ...build }) {
  if (!account) return 'absent';
  if (!account.owner.equals(OTTER_VERIFY)) throw new Error('Verification PDA is not owned by otter-verify');
  const recorded = decodeBuildAccount(account.data);
  const [, bump] = PublicKey.findProgramAddressSync(pdaSeeds(program, authority), OTTER_VERIFY);
  if (recorded.bump !== bump || !recorded.program.equals(program) || !recorded.signer.equals(authority)) {
    throw new Error('Verification PDA does not belong to this program and upgrade authority');
  }
  return sameParams(recorded, expectedParams(build)) ? 'current' : 'stale';
}

// The exported transaction may only set the priority fee and initialize (or, for an existing PDA, update) this
// program's PDA with this build, signed by its authority alone.
export function checkPdaTransaction(encoded, { program, authority, exists, ...build }) {
  const tx = Transaction.from(Buffer.from(encoded, 'base64'));
  const pda = verificationPda(program, authority);
  const [budget, write, ...extra] = tx.instructions;
  const price = Buffer.concat([Buffer.of(3), uint(PRIORITY_MICROLAMPORTS, 8)]);
  const variant = exists ? PDA_WRITE.update : PDA_WRITE.initialize;
  const expected = [[pda, false, true], [authority, true], [program, false, false], [SystemProgram.programId, false, false]];
  if (extra.length || !tx.feePayer?.equals(authority) || !budget?.programId.equals(ComputeBudgetProgram.programId)
      || budget.keys.length || !budget.data.equals(price) || !write?.programId.equals(OTTER_VERIFY)
      || !write.data.subarray(0, 8).equals(variant)
      || write.keys.length !== expected.length || expected.some(([key, signer, writable], i) => !write.keys[i].pubkey.equals(key)
        || write.keys[i].isSigner !== signer || (writable !== undefined && write.keys[i].isWritable !== writable))) {
    throw new Error('Exported verification transaction is not a single otter-verify PDA write by the upgrade authority');
  }
  if (!sameParams(decodeBuildParams(write.data), expectedParams(build))) {
    throw new Error('Exported verification PDA does not name the exact release source and build');
  }
  return { instructions: [budget, write], pda };
}

// The explorer submission after every release and chain check passed. A run that finds the build verified writes
// nothing; a finalized PDA that already records this build is reused, so a retry only queues the job again. `recheck`
// rereads the release on GitHub and the finalized ProgramData, and runs right before signing and before queueing.
export async function submitVerification({ build, target, readStatus, readPda, exportTransaction, recheck, sign, queueJob,
  report: log = report }) {
  if (explorerState(await readStatus(), target) === 'verified') {
    log(`OtterSec already reports this build verified from ${target.commit}; nothing submitted`);
    return 'already-verified';
  }
  const pda = verificationPda(build.program, build.authority);
  const state = pdaState(await readPda(pda), build);
  if (state === 'current') {
    log(`Verification PDA ${pda.toBase58()} already records this build; reusing it`);
  } else {
    const { instructions } = checkPdaTransaction(await exportTransaction(), { ...build, exists: state === 'stale' });
    await recheck();
    const signature = await sign(instructions);
    if (pdaState(await readPda(pda), build) !== 'current') throw new Error('Finalized verification PDA does not record this build');
    log(`Verification PDA ${pda.toBase58()} written by the upgrade authority: ${signature}`);
  }
  await recheck();
  // The CLI polls the job, but its exit status does not report the result. Only an independent status read for this
  // signer, commit and hash confirms verification.
  const job = await queueJob();
  log(job ? `OtterSec job queued: ${OTTER_API}/job/${job}` : 'OtterSec did not report a queued job');
  if (explorerState(await readStatus(), target) !== 'verified') {
    throw new Error('Explorer job submitted but not confirmed for this exact build; check the job, then rerun');
  }
  log(`OtterSec confirms this build verified from ${target.commit}`);
  return 'verified';
}

function cli(args, timeout = 600_000) {
  const result = spawnSync('solana-verify', args, { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  return { done: !result.error && result.status === 0, stdout: result.stdout ?? '' };
}

async function requirePublicRepository(request = fetch) {
  const response = await request(`https://api.github.com/repos/${KITCHEN_REPO}`,
    { redirect: 'error', headers: { accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(30_000) });
  const repository = response.ok ? await response.json() : undefined;
  if (repository?.full_name !== KITCHEN_REPO || repository.private !== false) {
    throw new Error('Explorer verification needs the public Kitchen repository: OtterSec clones the tagged source anonymously');
  }
}

function sourceProgram(source, commit) {
  const git = spawnSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  if (git.status !== 0 || git.stdout.trim() !== commit) throw new Error('Source checkout does not match the release manifest commit');
  const program = readFileSync(join(source, 'svm/Anchor.toml'), 'utf8').match(/^kitchen = "([1-9A-HJ-NP-Za-km-z]{32,44})"$/m)?.[1];
  const declared = readFileSync(join(source, 'svm/programs/kitchen/src/lib.rs'), 'utf8').match(/^declare_id!\("([^"]+)"\);$/m)?.[1];
  if (!program || declared !== program) throw new Error('Tagged source does not declare one Kitchen program ID');
  return program;
}

function report(line) {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`);
}

// The current upgrade authority of a Kitchen whose finalized ProgramData holds exactly the released bytes. Needs no
// deployment record: what an IDL upload must know is that this program runs the release and who may sign for it.
export async function releasedInstall(connection, genesis, artifact) {
  if (await connection.getGenesisHash() !== genesis) throw new Error('unexpected Solana cluster genesis');
  const program = new PublicKey(artifact.idl.address);
  const programData = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER)[0];
  const values = await connection.getMultipleAccountsInfo([program, programData], { commitment: 'finalized' });
  const data = values[1]?.data;
  if (!data || data.length < 45 || data[12] !== 1) throw new Error('Kitchen is not deployed with an upgrade authority');
  const authority = new PublicKey(data.subarray(13, 45));
  const state = classifyDeployment({ values: [...values, null], image: artifact.image, idl: artifact.idl,
    accounts: { kitchen_program: program, program_data: programData }, authority });
  if (state.state !== 'current') throw new Error(`Deployed Kitchen is not the released executable (${state.state})`);
  return { program, programData, authority };
}

// Before the IDL is published and before a result is reported: the downloaded release is still the one on GitHub, and
// the program still runs exactly its executable under the upgrade authority verified before the upload.
export const installRecheck = (connection, genesis, artifact, { programData, authority }, assertRelease) => async () => {
  assertRelease();
  const now = await releasedInstall(connection, genesis, artifact);
  if (!now.programData.equals(programData) || !now.authority.equals(authority)) {
    throw new Error('Kitchen upgrade authority changed during the IDL upload; nothing further was published');
  }
};

// Before anything is funded or signed, in this order: the cluster has the Program Metadata program, the protected key
// is the program's upgrade authority, and the release on GitHub is still the one downloaded.
export async function idlSigner(connection, cluster, authority, assertRelease,
  key = () => protectedKey('SOLANA_DEPLOYER_PRIVATE_KEY', authority)) {
  await requireProgramMetadata(connection, cluster);
  const signer = key();
  assertRelease();
  return signer;
}

function inputs(env = process.env) {
  const version = releaseVersion(env.VERSION);
  const clusters = json(new URL('../chains.json', import.meta.url)).svm;
  const cluster = env.CLUSTER;
  const chain = Object.hasOwn(clusters, cluster ?? '') ? clusters[cluster] : undefined;
  if (!chain?.genesis) throw new Error(`Unknown Solana cluster: ${cluster}`);
  if (!env.RELEASE_DIR) throw new Error('RELEASE_DIR is required');
  return { version, cluster, chain, dir: env.RELEASE_DIR, recordName: `deployment-kitchen-${cluster}.json` };
}

// Everything a read-only preflight and a submission must agree on, re-derived from the downloaded release.
async function checked({ version, cluster, chain, dir, recordName }, program, readOnly = false) {
  const { binding: releaseBinding, manifest } = checkedDeployRelease('kitchen-svm', version, dir);
  const recipe = releaseRecipe(manifest);
  const artifact = releasedArtifact(dir, version, program);
  const { bytes: recordBytes, pin: recordPin } = pinnedRecord(dir, recordName);
  const record = checkRecord(recordBytes, { version, cluster, genesis: chain.genesis, artifact });
  const { connection, endpoint, history } = await clusterConnection({ cluster, chain }, { readOnly });
  const bind = deployed => verificationBinding({ releaseBinding, recordPin, recordBytes, cluster, genesis: chain.genesis, program,
    record, deployed });
  const deployed = await deployedKitchen(connection, chain.genesis, artifact, record, history);
  // A fresh finalized read of the ProgramData, slot, hash and authority, bound like the preflight.
  const rebind = async () => bind(await deployedKitchen(connection, chain.genesis, artifact, record, history));
  return { manifest, recipe, artifact, record, connection, endpoint, deployed, binding: bind(deployed), rebind };
}

// The on-chain IDL line: read-only and informative; it never changes the byte comparison's outcome.
export async function idlReport(connection, cluster, program, idl) {
  const state = await idlState(connection, program, idl).catch(error => error.message ?? String(error));
  return { current: 'IDL: the canonical IDL holds this release\'s kitchen-idl.json',
    absent: `IDL: not published on ${cluster}; dispatch with upload_idl to publish it`,
    differs: 'IDL: the canonical IDL is another program IDL, not this release\'s kitchen-idl.json; dispatch with upload_idl to replace it',
    delegated: 'IDL: the canonical IDL holds this release\'s kitchen-idl.json bytes, but a delegated authority can still ' +
      'change it; dispatch with upload_idl to remove that authority',
    unrecognized: 'IDL: the canonical IDL account holds something this workflow cannot read as this program\'s IDL; ' +
      'inspect it before publishing',
    unavailable: `IDL: upload unavailable; the Program Metadata program is not deployed on ${cluster}` }[state]
    ?? `IDL state unknown: ${state}`;
}

// The snapshot's block time. An old or unknown time means the endpoint or the cluster may be stalled; the byte
// comparison still describes that snapshot, so this is a report line, not a failure: a halted cluster has nothing newer.
const STALE_AFTER_MS = 10 * 60_000;
export async function snapshotTime(connection, slot, now = Date.now()) {
  const time = await connection.getBlockTime(slot).catch(() => null);
  if (!time) return { readAt: 'time unknown', stale: `Snapshot time unknown: the match above is unconfirmed as current` };
  const age = now - time * 1000;
  return { readAt: new Date(time * 1000).toISOString(), stale: age <= STALE_AFTER_MS ? null
    : `Snapshot is ${Math.round(age / 60_000)} min old: the RPC endpoint or the cluster may be stalled, so the match above describes that snapshot only` };
}

async function main(mode) {
  const options = inputs();
  const { version, cluster, dir, recordName } = options;
  if (mode === 'prepare') {
    const { manifest, addresses } = prepareDeployRelease('kitchen-svm', version, dir);
    const recipe = releaseRecipe(manifest);
    const artifact = releasedArtifact(dir, version, addresses.programs?.kitchen?.programId);
    checkRecord(downloadDeploymentRecord('kitchen-svm', version, dir, recordName),
      { version, cluster, genesis: options.chain.genesis, artifact });
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,
      `commit=${manifest.commit}\ntag=refs/tags/kitchen-svm-v${version}\nimage=${recipe.image}\n`);
    return;
  }
  if (mode === 'preflight') {
    const { RELEASE_COMMIT: commit, SOURCE_DIR: source, BUILT_SO: built } = process.env;
    const program = sourceProgram(source, commit);
    const result = await checked(options, program, true);
    if (result.manifest.commit !== commit) throw new Error('Release manifest commit changed');
    checkRebuilt(readFileSync(built), result.artifact);
    const { slot, executableHash, programSlot, loaderSignature } = result.deployed;
    const { readAt, stale } = await snapshotTime(result.connection, slot);
    report(`Kitchen ${version} on ${cluster} (RPC: ${result.endpoint}, finalized slot ${slot} at ${readAt}): release, tag ${commit}, clean rebuild and program ${program} match: executable hash ${executableHash}, deployed at slot ${programSlot}`);
    if (stale) report(stale);
    report(loaderSignature === 'confirmed'
      ? 'The deployment record\'s loader signature is the finalized deployment of that ProgramData slot'
      : `The deployment record's loader signature is unconfirmed: ${result.endpoint} keeps no transaction history; the byte comparison above stands`);
    // The byte checks above already passed; neither line below can change that outcome.
    report(await explorerReport(cluster, program, { authority: result.record.authority.toBase58(), commit, executableHash }));
    if (cluster !== MAINNET) report('Explorer submission: mainnet only; the pinned solana-verify 0.5.2 submits to no other cluster');
    report(await idlReport(result.connection, cluster, new PublicKey(program), readFileSync(join(dir, 'kitchen-idl.json'))));
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `binding=${result.binding}\n`);
    return;
  }
  if (mode === 'idl') {
    const { addresses } = prepareDeployRelease('kitchen-svm', version, dir);
    const artifact = releasedArtifact(dir, version, addresses.programs?.kitchen?.programId);
    const { connection } = await clusterConnection(options);
    const installed = await releasedInstall(connection, options.chain.genesis, artifact);
    const { program, programData, authority } = installed;
    const recheck = installRecheck(connection, options.chain.genesis, artifact, installed,
      () => assertRemoteRelease('kitchen-svm', version, dir));
    const signer = await idlSigner(connection, cluster, authority, () => assertRemoteRelease('kitchen-svm', version, dir));
    const outcome = await uploadIdl({ program, programData, authority, idl: readFileSync(join(dir, 'kitchen-idl.json')),
      read: accounts => connection.getMultipleAccountsInfo(accounts, { commitment: 'finalized' }),
      rent: size => connection.getMinimumBalanceForRentExemption(size, 'finalized'),
      send: instructions => sendAndConfirmTransaction(connection, new Transaction().add(...instructions), [signer],
        { commitment: 'finalized' }),
      recheck, log: report });
    report(`${outcome === 'unchanged' ? 'Already holds' : 'Now holds'} the release kitchen-idl.json (${artifact.idlSha256}): ` +
      `${cluster} canonical IDL ${idlAddress(program, 'canonical').toBase58()} for program ${program.toBase58()}`);
    return;
  }
  if (mode !== 'submit') throw new Error('expected prepare, preflight, idl or submit');

  if (cluster !== MAINNET) throw new Error('Explorer verification is mainnet-only');
  if (!/^[0-9a-f]{64}$/.test(process.env.EXPECTED_VERIFICATION_BINDING ?? '')) throw new Error('EXPECTED_VERIFICATION_BINDING is required');
  await requirePublicRepository();
  const { addresses } = checkedDeployRelease('kitchen-svm', version, dir);
  const program = addresses.programs?.kitchen?.programId;
  const { manifest, recipe, record, connection, deployed, binding, rebind } = await checked(options, program);
  if (binding !== process.env.EXPECTED_VERIFICATION_BINDING) throw new Error('Release, record or deployed program changed since the preflight');
  const target = { authority: record.authority.toBase58(), commit: manifest.commit, executableHash: deployed.executableHash };
  const build = { program: new PublicKey(program), authority: record.authority, commit: manifest.commit, image: recipe.image,
    deployedSlot: deployed.programSlot };
  await submitVerification({ build, target,
    readStatus: () => readExplorer(program),
    readPda: pda => connection.getAccountInfo(pda, { commitment: 'finalized' }),
    exportTransaction: () => {
      const exported = cli(['export-pda-tx', REPO_URL, '--program-id', program, '--uploader', target.authority,
        '--commit-hash', manifest.commit, ...pdaArgs(recipe.image).slice(0, -2), '--encoding', 'base64',
        '--compute-unit-price', PRIORITY_MICROLAMPORTS.toString(), '-u', MAINNET_PUBLIC_RPC, '--', '--workspace']);
      if (!exported.done) throw new Error('solana-verify export-pda-tx did not complete');
      return exported.stdout.trim().split('\n').at(-1);
    },
    recheck: async () => {
      assertRemoteRelease('kitchen-svm', version, dir);
      if (await rebind() !== binding) throw new Error('Kitchen ProgramData, upgrade authority or record changed since the preflight');
    },
    sign: instructions => sendAndConfirmTransaction(connection, new Transaction().add(...instructions),
      [protectedKey('SOLANA_DEPLOYER_PRIVATE_KEY', record.authority)], { commitment: 'finalized' }),
    queueJob: () => cli(['remote', 'submit-job', '--program-id', program, '--uploader', target.authority, '-u', MAINNET_PUBLIC_RPC],
      45 * 60_000).stdout.match(/request id: ([0-9a-f-]{36})/)?.[1],
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv[2]).catch(error => {
    let message = error?.message ?? String(error);
    for (const name of ['ALCHEMY_API_KEY', 'GH_TOKEN', 'SOLANA_DEPLOYER_PRIVATE_KEY']) {
      const secret = process.env[name]?.trim();
      if (secret) message = message.replaceAll(secret, '[REDACTED]');
    }
    console.error(`SVM Kitchen verification failed: ${message}`);
    process.exitCode = 1;
  });
}
