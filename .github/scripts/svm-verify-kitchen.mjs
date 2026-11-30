// Verify SVM Kitchen: checks a published Kitchen SVM release and its deployment record against the tagged source, a
// clean verifiable rebuild, and the program deployed on one Solana cluster. On mainnet it can also hand that exact build
// to the Solana verified-builds flow: an otter-verify PDA written by the upgrade authority, then an OtterSec remote job.
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ComputeBudgetProgram, Connection, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import { rpcUrl } from './chain-rpc.mjs';
import { checkedDeployRelease, downloadDeploymentRecord, prepareDeployRelease } from './kitchen-deploy-release.mjs';
import { json, KITCHEN_REPO, sha256, version as releaseVersion } from './release-artifacts.mjs';
import { classifyDeployment, protectedKey, releasedArtifact } from './svm-kitchen-deploy.mjs';
import { feeAccounts, uint } from './svm-kitchen-instructions.mjs';

export const SOLANA_VERIFY = '0.5.2';
export const REPO_URL = `https://github.com/${KITCHEN_REPO}`;
export const OTTER_VERIFY = new PublicKey('verifycLy8mB96wd9wqq3WDXQwM4oU6r42Th37Db9fC');
const OTTER_API = 'https://verify.osec.io';
// The CLI only ever receives this public endpoint, never a provider key. OtterSec verifies mainnet only.
const MAINNET = 'solana-mainnet';
const MAINNET_PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';
const PRIORITY_MICROLAMPORTS = 100_000n;
const IMAGE = /^solanafoundation\/solana-verifiable-build@sha256:[0-9a-f]{64}$/;
const RECORD_FIELDS = ['package', 'program', 'version', 'cluster', 'genesisHash', 'programId', 'idl', 'idlSha256',
  'soSha256', 'maxLen', 'upgradeAuthority', 'smokeTested', 'kitchenProgramDataAddress', 'slot', 'feeConfig',
  'executionFeeLamports', 'deploymentSignature'];

// verify-from-repo and export-pda-tx always build `--library-name`, which selects only the Kitchen package. The release
// recipe is a workspace build; `--workspace` restores its unified dependency features, so OtterSec rebuilds the same bytes.
// This is the exact argument list export-pda-tx records; the rebuild uses the CLI's default `--arch v0`.
export const pdaArgs = image => ['--mount-path', 'svm', '--library-name', 'kitchen', '--base-image', image, '--', '--workspace'];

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
      || record.feeConfig !== accounts.fee_config.toBase58() || !Number.isSafeInteger(record.slot) || record.slot <= 0) {
    throw new Error('Deployment record does not match the release and cluster');
  }
  return { authority, accounts };
}

export function checkRebuilt(built, artifact) {
  if (!built.equals(artifact.image)) throw new Error('A clean rebuild of the tagged source differs from the released kitchen.so');
}

// Exact released bytes, zero padding, and the recorded upgrade authority, all from one finalized snapshot.
export async function deployedKitchen(connection, genesis, artifact, { authority, accounts }) {
  if (await connection.getGenesisHash() !== genesis) throw new Error('unexpected Solana cluster genesis');
  const { context, value } = await connection.getMultipleAccountsInfoAndContext(
    [accounts.kitchen_program, accounts.program_data, accounts.fee_config], { commitment: 'finalized' });
  const state = classifyDeployment({ values: value, image: artifact.image, idl: artifact.idl, accounts, authority });
  if (state.state !== 'current') throw new Error(`Deployed Kitchen is not the released executable (${state.state})`);
  return { slot: context.slot, programSlot: state.programSlot, executableHash: state.previousExecutableHash };
}

export const verificationBinding = ({ releaseBinding, recordBytes, cluster, genesis, program, record, deployed }) =>
  sha256(JSON.stringify([releaseBinding, sha256(recordBytes), cluster, genesis, program,
    record.accounts.program_data.toBase58(), record.authority.toBase58(), deployed.executableHash, deployed.programSlot]));

// OtterSec lists one verification per PDA signer. Only the upgrade authority's entry for this exact build counts.
export function explorerState(entries, { authority, commit, executableHash }) {
  const mine = Array.isArray(entries) ? entries.filter(entry => entry?.signer === authority) : [];
  if (mine.length !== 1) return 'unverified';
  const [entry] = mine;
  if (entry.is_verified !== true) return 'unverified';
  return entry.on_chain_hash === executableHash && entry.executable_hash === executableHash && entry.commit === commit
    && [REPO_URL, `${REPO_URL}/tree/${commit}`].includes(entry.repo_url) ? 'verified' : 'other-build';
}

export async function readExplorer(program, request = fetch) {
  const response = await request(`${OTTER_API}/status-all/${program}`, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) return [];
  if (!response.ok) throw new Error(`OtterSec status read failed (HTTP ${response.status})`);
  return response.json();
}

function readString(data, at) {
  const end = at + 4 + data.readUInt32LE(at);
  if (end > data.length) throw new Error('truncated verification PDA data');
  return [data.toString('utf8', at + 4, end), end];
}

// otter-verify instruction data: an 8-byte discriminator, then Borsh version, git URL, commit, args and deployed slot.
export function decodeBuildParams(data) {
  let at = 8;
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
  if (at + 8 !== data.length) throw new Error('unexpected verification PDA data');
  return params;
}

// The exported transaction may only set the priority fee and write this program's PDA, signed by its authority alone.
export function checkPdaTransaction(encoded, { program, authority, commit, image, deployedSlot }) {
  const tx = Transaction.from(Buffer.from(encoded, 'base64'));
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from('otter_verify'), authority.toBuffer(), program.toBuffer()], OTTER_VERIFY);
  const [budget, write, ...extra] = tx.instructions;
  const price = Buffer.concat([Buffer.of(3), uint(PRIORITY_MICROLAMPORTS, 8)]);
  const expected = [[pda, false, true], [authority, true], [program, false, false], [SystemProgram.programId, false, false]];
  if (extra.length || !tx.feePayer?.equals(authority) || !budget?.programId.equals(ComputeBudgetProgram.programId)
      || budget.keys.length || !budget.data.equals(price) || !write?.programId.equals(OTTER_VERIFY)
      || write.keys.length !== expected.length || expected.some(([key, signer, writable], i) => !write.keys[i].pubkey.equals(key)
        || write.keys[i].isSigner !== signer || (writable !== undefined && write.keys[i].isWritable !== writable))) {
    throw new Error('Exported verification transaction is not a single otter-verify PDA write by the upgrade authority');
  }
  const params = decodeBuildParams(write.data);
  if (params.version !== SOLANA_VERIFY || params.gitUrl !== REPO_URL || params.commit !== commit
      || params.deployedSlot !== BigInt(deployedSlot) || JSON.stringify(params.args) !== JSON.stringify(pdaArgs(image))) {
    throw new Error('Exported verification PDA does not name the exact release source and build');
  }
  return { instructions: [budget, write], pda };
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
async function checked({ version, cluster, chain, dir, recordName }, program) {
  const { binding: releaseBinding, manifest } = checkedDeployRelease('kitchen-svm', version, dir);
  const recipe = releaseRecipe(manifest);
  const artifact = releasedArtifact(dir, version, program);
  const recordBytes = readFileSync(join(dir, recordName));
  const record = checkRecord(recordBytes, { version, cluster, genesis: chain.genesis, artifact });
  const connection = new Connection(rpcUrl(chain, process.env.ALCHEMY_API_KEY), 'finalized');
  const deployed = await deployedKitchen(connection, chain.genesis, artifact, record);
  const binding = verificationBinding({ releaseBinding, recordBytes, cluster, genesis: chain.genesis, program, record, deployed });
  return { manifest, recipe, artifact, record, connection, deployed, binding };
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
    const result = await checked(options, program);
    if (result.manifest.commit !== commit) throw new Error('Release manifest commit changed');
    checkRebuilt(readFileSync(built), result.artifact);
    const { executableHash, programSlot } = result.deployed;
    report(`Kitchen ${version} release, tag ${commit}, clean rebuild and ${cluster} program ${program} match: executable hash ${executableHash}, deployed at slot ${programSlot}`);
    if (cluster !== MAINNET) {
      report('Explorer verification is mainnet-only; the byte comparison above is the check for this cluster');
    } else {
      // The byte checks above already passed; an explorer outage leaves its state unknown, not this run failed.
      const state = await readExplorer(program)
        .then(entries => explorerState(entries, { authority: result.record.authority.toBase58(), commit, executableHash }))
        .catch(error => error.message);
      report({ verified: 'OtterSec reports this exact build verified',
        'other-build': 'OtterSec reports a different build or source as verified; this release is not explorer-verified',
        unverified: 'Not explorer-verified for this exact build' }[state] ?? `Explorer state unknown: ${state}`);
    }
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `binding=${result.binding}\n`);
    return;
  }
  if (mode !== 'submit') throw new Error('expected prepare, preflight or submit');

  if (cluster !== MAINNET) throw new Error('Explorer verification is mainnet-only');
  if (!/^[0-9a-f]{64}$/.test(process.env.EXPECTED_VERIFICATION_BINDING ?? '')) throw new Error('EXPECTED_VERIFICATION_BINDING is required');
  await requirePublicRepository();
  const { addresses } = checkedDeployRelease('kitchen-svm', version, dir);
  const program = addresses.programs?.kitchen?.programId;
  const { manifest, recipe, record, connection, deployed, binding } = await checked(options, program);
  if (binding !== process.env.EXPECTED_VERIFICATION_BINDING) throw new Error('Release, record or deployed program changed since the preflight');
  const target = { authority: record.authority.toBase58(), commit: manifest.commit, executableHash: deployed.executableHash };
  if (explorerState(await readExplorer(program), target) === 'verified') {
    report(`OtterSec already reports Kitchen ${version} (${program}) verified from ${manifest.commit}; nothing submitted`);
    return;
  }

  const signer = protectedKey('SOLANA_DEPLOYER_PRIVATE_KEY', record.authority);
  const exported = cli(['export-pda-tx', REPO_URL, '--program-id', program, '--uploader', target.authority,
    '--commit-hash', manifest.commit, ...pdaArgs(recipe.image).slice(0, -2), '--encoding', 'base64',
    '--compute-unit-price', PRIORITY_MICROLAMPORTS.toString(), '-u', MAINNET_PUBLIC_RPC, '--', '--workspace']);
  if (!exported.done) throw new Error('solana-verify export-pda-tx did not complete');
  const { instructions, pda } = checkPdaTransaction(exported.stdout.trim().split('\n').at(-1), { program: new PublicKey(program),
    authority: record.authority, commit: manifest.commit, image: recipe.image, deployedSlot: deployed.programSlot });
  const signature = await sendAndConfirmTransaction(connection, new Transaction().add(...instructions), [signer],
    { commitment: 'finalized' });
  const account = await connection.getAccountInfo(pda, { commitment: 'finalized' });
  if (!account?.owner.equals(OTTER_VERIFY)) throw new Error('Verification PDA was not written');
  report(`Verification PDA ${pda.toBase58()} written by the upgrade authority: ${signature}`);

  // The job usually takes 10 to 30 minutes and the CLI polls it, but its exit status does not report the result.
  // Only an independent status read for this signer, commit and hash confirms verification.
  const job = cli(['remote', 'submit-job', '--program-id', program, '--uploader', target.authority, '-u', MAINNET_PUBLIC_RPC],
    45 * 60_000).stdout.match(/request id: ([0-9a-f-]{36})/)?.[1];
  report(job ? `OtterSec job queued: ${OTTER_API}/job/${job}` : 'OtterSec did not report a queued job');
  if (explorerState(await readExplorer(program), target) !== 'verified') {
    throw new Error('Explorer job submitted but not confirmed for this exact build; check the job, then rerun the preflight');
  }
  report(`OtterSec confirms Kitchen ${version} (${program}) verified from ${manifest.commit}`);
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
