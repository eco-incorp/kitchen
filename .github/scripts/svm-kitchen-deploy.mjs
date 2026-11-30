import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { rpcUrl } from './chain-rpc.mjs';
import { json, validateRelease } from './release-artifacts.mjs';
import { assertDeploymentRecordSlot, checkedDeployRelease, prepareDeployRelease, publishDeploymentRecord } from './kitchen-deploy-release.mjs';
import { checkCompatibility, compatibilityRules, requireCounterpart, requireSamePair } from './kitchen-local-compatibility.mjs';
import { installedPairReceipt } from './kitchen-pair-receipt.mjs';
import { ensureFee, feeAccountAbsent, requireUpgradeAuthority } from './svm-execution-fee.mjs';
import { feeAccounts, ix, LOADER, pda, pdaWithBump, readFee, uint } from './svm-kitchen-instructions.mjs';

const MAX_LEN = 524288;
const HEADER = 45;
const ARTIFACTS = ['kitchen.so', 'kitchen-idl.json'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const bind = value => hash(JSON.stringify(value));
const finalized = minContextSlot => ({ commitment: 'finalized', minContextSlot });

function requireSlot(context, min = 0) {
  if (!Number.isSafeInteger(context.slot) || context.slot <= 0 || context.slot < min) {
    throw new Error('Solana readback predates required slot');
  }
  return context.slot;
}

export function executableHash(bytes) {
  let end = bytes.length;
  while (end && bytes[end - 1] === 0) end--;
  return hash(bytes.subarray(0, end));
}

export function releasedArtifact(dir, version, expectedProgram) {
  const { manifest, addresses } = validateRelease(dir, 'kitchen-svm', version, ARTIFACTS);
  const idl = json(join(dir, ARTIFACTS[1]));
  const image = readFileSync(join(dir, ARTIFACTS[0]));
  if (addresses.clusterIndependent !== true || addresses.programs?.kitchen?.programId !== expectedProgram ||
      !expectedProgram || idl.address !== expectedProgram || !image.includes(new PublicKey(expectedProgram).toBuffer()) ||
      !image.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])) || image.length > MAX_LEN ||
      executableHash(image) !== manifest.toolchain?.verifiableBuild?.executableHash) {
    throw new Error('release does not contain the exact stable Kitchen executable and IDL');
  }
  return { manifest, idl, image, soSha256: hash(image), idlSha256: hash(readFileSync(join(dir, ARTIFACTS[1]))),
    manifestSha256: hash(readFileSync(join(dir, 'manifest.json'))), addressesSha256: hash(readFileSync(join(dir, 'addresses.json'))) };
}

export function classifyDeployment({ values: [program, data, config], image, idl, accounts, authority }) {
  if (!program) {
    if (data || !feeAccountAbsent(config)) throw new Error('Kitchen address is absent but dependent accounts are occupied');
    return { state: 'absent', capacity: MAX_LEN, existingFee: null };
  }
  requireUpgradeAuthority(program, data, accounts, authority);
  const payload = data.data.subarray(HEADER);
  if (payload.length < image.length) throw new Error('released executable exceeds current ProgramData capacity');
  const exact = payload.subarray(0, image.length).equals(image) && !payload.subarray(image.length).some(byte => byte !== 0);
  const programSlot = data.data.readBigUInt64LE(4);
  if (programSlot > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('invalid ProgramData deployment slot');
  return { state: exact ? 'current' : 'upgrade', capacity: payload.length, programSlot: Number(programSlot),
    previousExecutableHash: executableHash(payload),
    existingFee: feeAccountAbsent(config) ? null : readFee(idl, config).toString() };
}

async function inspect(connection, artifact, authority, minContextSlot) {
  const accounts = feeAccounts(artifact.idl, authority);
  const { context, value } = await connection.getMultipleAccountsInfoAndContext([
    accounts.kitchen_program, accounts.program_data, accounts.fee_config, authority,
  ], finalized(minContextSlot));
  const slot = requireSlot(context, minContextSlot);
  return { accounts, payer: value[3], slot, ...classifyDeployment({ values: value, ...artifact, accounts, authority }) };
}

export async function svmCounterpartAbsent(connection, minContextSlot, reserved, addresses) {
  if (!addresses.length || addresses.length > 50 || addresses.some(at => reserved.includes(at))) {
    throw new Error('Compatibility: absence inventory cannot be checked in one canonical snapshot');
  }
  const keys = addresses.flatMap(at => {
    const program = new PublicKey(at);
    return [program, PublicKey.findProgramAddressSync([program.toBuffer()], LOADER)[0]];
  });
  const { context, value } = await connection.getMultipleAccountsInfoAndContext(keys, finalized(minContextSlot));
  const slot = requireSlot(context, minContextSlot);
  if (value.length !== keys.length) throw new Error('Compatibility: incomplete finalized absence snapshot');
  return { absent: value.every(account => account === null), slot };
}

export function svmCounterpart(connection, minContextSlot, reserved = []) {
  return async (at, release) => {
    if (reserved.includes(at)) throw new Error('Compatibility: counterpart overlaps a Kitchen deployment account');
    const programId = new PublicKey(at);
    const dataId = PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER)[0];
    const { context, value: [program, data] } = await connection.getMultipleAccountsInfoAndContext(
      [programId, dataId], finalized(minContextSlot)).catch(() => {
      throw new Error('Compatibility: unable to read finalized counterpart and ProgramData');
    });
    const slot = requireSlot(context, minContextSlot);
    if (!program && !data) return null;
    if (!release) return { occupied: true };
    if (!program?.executable || !program.owner.equals(LOADER) || program.data.length !== 36 ||
        program.data.readUInt32LE(0) !== 2 || !program.data.subarray(4).equals(dataId.toBuffer()) ||
        !data?.owner.equals(LOADER) || data.executable || data.data.length < HEADER + release.elfLength ||
        data.data.readUInt32LE(0) !== 3 || ![0, 1].includes(data.data[12])) {
      throw new Error('Compatibility: invalid installed counterpart loader identity');
    }
    const authority = data.data[12] === 0 ? null : new PublicKey(data.data.subarray(13, HEADER)).toBase58();
    const programSlot = data.data.readBigUInt64LE(4);
    if (programSlot > BigInt(slot) || data.data.subarray(HEADER + release.elfLength).some(byte => byte !== 0)) {
      throw new Error('Compatibility: deployed counterpart slot or ELF length mismatch');
    }
    const image = data.data.subarray(HEADER, HEADER + release.elfLength);
    if (!image.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70]))) throw new Error('Compatibility: expected deployed ELF');
    return { image, runtimeSha256: hash(image), slot, programSlot, authority };
  };
}

async function unsignedMessage(connection, payerKey, instructions, minContextSlot) {
  const { blockhash } = await connection.getLatestBlockhash({ commitment: 'confirmed', minContextSlot });
  return new TransactionMessage({ payerKey, recentBlockhash: blockhash, instructions }).compileToV0Message();
}

async function requireFunding(connection, state, { image, idl }, authority, initialFee) {
  if (!state.payer?.owner.equals(SystemProgram.programId) || state.payer.executable || state.payer.data.length ||
      !Number.isSafeInteger(state.payer.lamports)) throw new Error('upgrade authority must be a funded System account');
  const rent = size => connection.getMinimumBalanceForRentExemption(size, 'finalized');
  const init = state.existingFee === null;
  const deploy = state.state !== 'current';
  const message = await unsignedMessage(connection, authority,
    [ix(idl, 'initialize_execution_fee', state.accounts, { initial_fee: BigInt(initialFee) })], state.slot);
  const [potRent, feeRent, bufferRent, programRent, dataRent, fee] = await Promise.all([
    rent(1024), init ? rent(16) : 0, deploy ? rent(image.length + HEADER) : 0,
    state.state === 'absent' ? rent(36) : 0, state.state === 'absent' ? rent(state.capacity + HEADER) : 0,
    connection.getFeeForMessage(message, 'confirmed').then(result => result.value),
  ]);
  if (![potRent, feeRent, bufferRent, programRent, dataRent, fee].every(n => Number.isSafeInteger(n) && n >= 0) || fee === 0) {
    throw new Error('Solana rent or transaction fees are unavailable');
  }
  // Budget conservatively for multi-signature loader transactions; each write carries more than 256 bytes.
  const loaderFees = deploy ? fee * 3 * (Math.ceil(image.length / 256) + 4) : 0;
  if (state.payer.lamports < potRent + feeRent + bufferRent + programRent + dataRent + fee * (init ? 2 : 1) + loaderFees) {
    throw new Error('insufficient SOL for Kitchen loader, fee initialization, or smoke simulation');
  }
}

async function simulate(connection, payer, instructions, addresses, minContextSlot) {
  const message = await unsignedMessage(connection, payer, instructions, minContextSlot);
  const { context, value } = await connection.simulateTransaction(new VersionedTransaction(message), {
    sigVerify: false, commitment: 'confirmed', minContextSlot,
    accounts: { encoding: 'base64', addresses: addresses.map(address => address.toBase58()) },
  });
  requireSlot(context, minContextSlot);
  if (value.err || value.accounts?.length !== addresses.length || value.accounts.some(account => !account)) {
    throw new Error('unsigned Kitchen simulation failed');
  }
  return value.accounts.map(account => ({ ...account, owner: new PublicKey(account.owner), data: Buffer.from(account.data[0], 'base64') }));
}

async function smoke(connection, artifact, authority, initialFee, init, minContextSlot) {
  const { idl } = artifact;
  const accounts = feeAccounts(idl, authority);
  const args = { salt: randomBytes(32), space: 1024 };
  // create_pot accepts any public key; it does not need a deployed counterpart or token fixture.
  const potAccounts = { owner: authority, engine_program: new PublicKey(randomBytes(32)), system_program: SystemProgram.programId };
  potAccounts.pot = pda(idl, 'create_pot', 'pot', potAccounts, args);
  const instructions = [ix(idl, 'create_pot', potAccounts, args)];
  const read = [potAccounts.pot];
  if (init) {
    instructions.push(ix(idl, 'initialize_execution_fee', accounts, { initial_fee: BigInt(initialFee) }));
    read.push(accounts.fee_config);
  }
  const [pot, fee] = await simulate(connection, authority, instructions, read, minContextSlot);
  if (!pot.owner.equals(potAccounts.engine_program) || pot.executable || pot.data.length !== args.space ||
      (init && readFee(idl, fee) !== BigInt(initialFee))) throw new Error('unsigned Kitchen simulation readback mismatch');
}

// Each compatibility cook runs both Kitchen transports in unsigned simulations: inline bytecode, then the same bytecode
// from a finalized code buffer. The buffer exists only inside its simulated transaction.
export async function svmCompatibilityCook(connection, { idl }, authority, { existingFee, slot }, initialFee, at, payload, isolatedFee) {
  const accounts = { ...feeAccounts(idl, authority), owner: authority, engine_program: new PublicKey(at) };
  const bytecode = Buffer.from(payload, 'hex');
  const args = { pot_salt: Buffer.alloc(32), bytecode, max_execution_fee: BigInt(existingFee ?? isolatedFee ?? initialFee) };
  [accounts.pot, args.pot_bump] = pdaWithBump(idl, 'cook', 'pot', accounts, args);
  const prefix = [
    ComputeBudgetProgram.requestHeapFrame({ bytes: 256 * 1024 }),
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    ...(existingFee === null ? [ix(idl, 'initialize_execution_fee', accounts, { initial_fee: BigInt(initialFee) })] : []),
    ...(existingFee === null && isolatedFee === '0' ? [ix(idl, 'set_execution_fee', accounts, { fee: 0n })] : []),
  ];
  const nonce = randomBytes(8).readBigUInt64LE();
  const staged = { ...accounts };
  staged.code_buffer = pda(idl, 'create_code_buffer', 'code_buffer', staged, { nonce });
  staged.code = pda(idl, 'create_code_buffer', 'code', staged);
  const pin = createHash('sha256').update(bytecode).digest();
  const transports = [['inline', [ix(idl, 'cook', accounts, args)]], ['staged', [
    ix(idl, 'create_code_buffer', staged, { nonce, capacity: bytecode.length }),
    ix(idl, 'write_code_buffer', staged, { offset: 0, chunk: bytecode }),
    ix(idl, 'finalize_code_buffer', staged, { len: bytecode.length, expected_sha256: pin }),
    ix(idl, 'cook_from_account', staged, { ...args, pin }),
  ]]];
  let result, checkedSlot = slot;
  for (const [transport, cook] of transports) {
    const { blockhash } = await connection.getLatestBlockhash(finalized(slot));
    const message = new TransactionMessage({ payerKey: authority, recentBlockhash: blockhash, instructions: [...prefix, ...cook] }).compileToV0Message();
    const { context, value } = await connection.simulateTransaction(new VersionedTransaction(message), {
      ...finalized(slot), sigVerify: false,
    });
    checkedSlot = Math.max(checkedSlot, requireSlot(context, slot));
    const { returnData } = value;
    if (value.err !== null || returnData?.programId !== at || returnData.data?.length !== 2 ||
        returnData.data[1] !== 'base64' || typeof returnData.data[0] !== 'string' || returnData.data[0].length !== 44) {
      throw new Error(`Compatibility: unsigned Solana ${transport} cook failed or returned from the wrong program`);
    }
    const answer = Buffer.from(returnData.data[0], 'base64');
    if (answer.length !== 32 || answer.toString('base64') !== returnData.data[0]) throw new Error('Compatibility: invalid cook answer bytes');
    if (result && !answer.equals(result)) throw new Error('Compatibility: inline and staged cooks returned different answers');
    result = answer;
  }
  return { result, slot: checkedSlot };
}

export function immutableCounterpartGenesis(scratch, release, { authority, image }) {
  if (authority !== null || image.length !== release.elfLength) throw new Error('Compatibility: unexpected immutable genesis identity');
  const program = new PublicKey(release.address);
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER);
  const write = (pubkey, data, executable) => {
    const key = pubkey.toBase58();
    const path = join(scratch, `${key}.json`);
    writeFileSync(path, JSON.stringify({ pubkey: key, account: {
      lamports: 10_000_000_000, owner: LOADER.toBase58(), executable, rentEpoch: 0,
      data: [data.toString('base64'), 'base64'], space: data.length,
    } }), { flag: 'wx', mode: 0o600 });
    return ['--account', key, path];
  };
  const programHeader = Buffer.from([2, 0, 0, 0]);
  const dataHeader = Buffer.alloc(HEADER); // ProgramData variant, genesis slot, no upgrade authority.
  dataHeader.writeUInt32LE(3);
  return [...write(program, Buffer.concat([programHeader, programData.toBuffer()]), true),
    ...write(programData, Buffer.concat([dataHeader, image]), false)];
}

async function rehearse(dir, artifact, authority, initialFee, counterpart, candidateFee) {
  const scratch = mkdtempSync(join(tmpdir(), 'kitchen-rehearsal-'));
  let validator, failed;
  const running = () => validator && !failed && validator.exitCode === null && validator.signalCode === null;
  try {
    const programs = ['--upgradeable-program', artifact.idl.address, realpathSync(join(dir, ARTIFACTS[0])), authority.toBase58()];
    if (counterpart?.installed.authority === null) {
      // Agave's upgradeable-program shorthand can assign the default authority for `none`.
      programs.push(...immutableCounterpartGenesis(scratch, counterpart.release, counterpart.installed));
    } else if (counterpart) {
      // Only authenticated deployed bytes enter this ephemeral loopback ledger.
      const image = join(scratch, 'counterpart.so');
      writeFileSync(image, counterpart.installed.image, { flag: 'wx', mode: 0o600 });
      programs.push('--upgradeable-program', counterpart.release.address, image, counterpart.installed.authority);
    }
    validator = spawn('solana-test-validator', ['--ledger', join(scratch, 'ledger'), '--bind-address', '127.0.0.1',
      '--mint', authority.toBase58(), ...programs],
    { cwd: scratch, env: { PATH: process.env.PATH, HOME: scratch }, stdio: 'ignore' });
    validator.once('error', () => { failed = true; });
    const connection = new Connection('http://127.0.0.1:8899', { commitment: 'finalized', disableRetryOnRateLimit: true,
      fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(3000) }) });
    let slot;
    for (let attempt = 0; attempt < 90; attempt++) {
      if (!running()) throw new Error('local Kitchen validator failed to start');
      try { slot = await connection.getSlot('finalized'); } catch {}
      if (slot > 0) break;
      await delay(1000);
    }
    if (!(slot > 0)) throw new Error('local Kitchen validator never reached finality');
    if (!running()) throw new Error('local Kitchen validator exited during readiness checks');
    const state = await inspect(connection, artifact, authority, slot);
    if (state.state !== 'current' || state.existingFee !== null || state.programSlot !== 0) {
      throw new Error('local Kitchen rehearsal is not isolated');
    }
    await smoke(connection, artifact, authority, initialFee, true, state.slot);
    if (counterpart) {
      const { release, payload } = counterpart;
      const local = await svmCounterpart(connection, state.slot)(release.address, release);
      if (local?.runtimeSha256 !== release.runtimeSha256 || local.programSlot !== 0n ||
          local.authority !== counterpart.installed.authority) {
        throw new Error('Compatibility: isolated validator did not load the reviewed deployed counterpart');
      }
      return (await svmCompatibilityCook(connection, artifact, authority, { ...state, slot: local.slot },
        candidateFee && candidateFee !== '0' ? candidateFee : initialFee, release.address, payload, candidateFee)).result;
    }
  } finally {
    if (running()) {
      const exit = new Promise(resolve => validator.once('exit', resolve));
      validator.kill('SIGKILL');
      await exit;
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function protectedKey(name, expected) {
  let bytes;
  try { bytes = JSON.parse(process.env[name] ?? 'null'); } catch {}
  if (!Array.isArray(bytes) || bytes.length !== 64 || bytes.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
    throw new Error(`missing or malformed ${name}`);
  }
  let key;
  try { key = Keypair.fromSecretKey(Uint8Array.from(bytes)); }
  catch { throw new Error(`invalid ${name}`); }
  if (!key.publicKey.equals(expected)) throw new Error(`${name} does not match the approved public key`);
  return key;
}

export async function verifyDeploymentBuffer(connection, buffer, image, authority, minContextSlot) {
  const { context, value } = await connection.getAccountInfoAndContext(buffer, finalized(minContextSlot));
  const slot = requireSlot(context, minContextSlot);
  if (!value?.owner.equals(LOADER) || value.executable || value.data.length < 37 + image.length ||
      value.data.readUInt32LE(0) !== 1 || value.data[4] !== 1 ||
      !value.data.subarray(5, 37).equals(authority.toBuffer()) ||
      !value.data.subarray(37, 37 + image.length).equals(image) || value.data.subarray(37 + image.length).some(byte => byte !== 0)) {
    throw new Error('Kitchen deployment buffer is not the exact finalized released executable');
  }
  return slot;
}

export async function activateCheckedBuffer({ revalidate, upload, verifyBuffer, activate }) {
  await revalidate();
  await upload();
  const bufferSlot = await verifyBuffer();
  await revalidate(bufferSlot);
  return activate();
}

async function deployProgram({ dir, endpoint, state, payer, program, artifact, connection, revalidate }) {
  const scratch = mkdtempSync(join(tmpdir(), 'kitchen-svm-'));
  const file = (name, value) => {
    const path = join(scratch, name);
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
    return path;
  };
  try {
    const payerPath = file('authority.json', Array.from(payer.secretKey));
    const config = file('cli.yml', { json_rpc_url: endpoint, websocket_url: '', keypair_path: payerPath,
      address_labels: {}, commitment: 'finalized' });
    const programId = state.accounts.kitchen_program.toBase58();
    const programArg = program ? file('program.json', Array.from(program.secretKey)) : programId;
    const buffer = Keypair.generate();
    const bufferPath = file('buffer.json', Array.from(buffer.secretKey));
    const common = ['--config', config, '--keypair', payerPath, '--use-rpc',
      '--max-sign-attempts', '1', '--commitment', 'finalized', '--output', 'json-compact'];
    const run = (args) => JSON.parse(execFileSync('solana', args, { env: { PATH: process.env.PATH, HOME: scratch }, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 480_000 }));
    const result = await activateCheckedBuffer({
      revalidate,
      upload: () => {
        console.log(`Kitchen loader buffer: ${buffer.publicKey}; retain address for recovery if upload or activation fails`);
        try {
          const uploaded = run(['program', 'write-buffer', join(dir, ARTIFACTS[0]), '--buffer', bufferPath,
            '--buffer-authority', payerPath, ...common]);
          if (uploaded.buffer !== buffer.publicKey.toBase58()) throw new Error('wrong buffer');
        } catch {
          throw new Error(`loader deploy failed; check deployed state and recover any stranded buffer at ${buffer.publicKey}`);
        }
      },
      verifyBuffer: () => verifyDeploymentBuffer(connection, buffer.publicKey, artifact.image, payer.publicKey, state.slot),
      activate: () => {
        try {
          return run(['program', 'deploy', '--buffer', buffer.publicKey.toBase58(), '--program-id', programArg,
            '--upgrade-authority', payerPath, '--no-auto-extend', ...(program ? ['--max-len', String(state.capacity)] : []), ...common]);
        } catch {
          throw new Error(`loader deploy failed; check deployed state and recover any stranded buffer at ${buffer.publicKey}`);
        }
      },
    });
    if (result.programId !== programId || !validLoaderSignature(result.signature)) {
      throw new Error('loader did not return the expected program and deployment signature');
    }
    return result.signature;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function confirmedDeploy(connection, signature, priorSlot, accounts, expectedOpcode) {
  const { value: [status] } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
  if (!status || status.err || status.confirmationStatus !== 'finalized' || !Number.isSafeInteger(status.slot) || status.slot <= priorSlot) {
    throw new Error('loader deployment signature is not freshly finalized');
  }
  const transaction = await connection.getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
  const message = transaction?.transaction.message;
  const matches = message?.compiledInstructions.some(instruction => {
    const { programIdIndex, accountKeyIndexes: keys, data } = instruction;
    const publicKey = index => message.staticAccountKeys[index];
    if (!publicKey(programIdIndex)?.equals(LOADER) || data.length < 4) return false;
    const opcode = Buffer.from(data).readUInt32LE(0);
    if ((opcode !== 2 && opcode !== 3) || (expectedOpcode !== undefined && opcode !== expectedOpcode)) return false;
    const offset = opcode === 2 ? 1 : 0;
    const signer = keys[opcode === 2 ? 7 : 6];
    return publicKey(keys[offset])?.equals(accounts.program_data) && publicKey(keys[offset + 1])?.equals(accounts.kitchen_program) &&
      publicKey(signer)?.equals(accounts.authority) && message.isAccountSigner(signer);
  });
  if (transaction?.slot !== status.slot || transaction.meta?.err !== null || !matches) {
    throw new Error('finalized signature does not identify the expected Kitchen loader transaction');
  }
  return status.slot;
}

function validLoaderSignature(signature) {
  return typeof signature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature) &&
    bs58.decode(signature).length === 64;
}

export async function installedLoaderSignature(connection, signature, state) {
  if (state.state !== 'current' || !validLoaderSignature(signature) ||
      await confirmedDeploy(connection, signature, 0, state.accounts) !== state.programSlot) {
    throw new Error('Kitchen record requires the exact finalized loader signature for the installed ProgramData slot');
  }
  return signature;
}

export function assertInstalledDeployment(installed, programSlot, existingFee) {
  if (installed.state !== 'current' || installed.existingFee !== existingFee) {
    throw new Error('Kitchen loader or fee state does not match the approved deployment after finality');
  }
  if (installed.programSlot !== programSlot) {
    throw new Error('Kitchen finalized deployment slot no longer matches the verified loader signature');
  }
}

function releaseInputs() {
  const { VERSION: version, CLUSTER: cluster, INITIAL_FEE: initialFee, UPGRADE_AUTHORITY: authorityText } = process.env;
  const dir = process.env.ARTIFACT_DIR ?? join(process.env.RUNNER_TEMP, 'kitchen-svm-artifact');
  const chain = json(new URL('../chains.json', import.meta.url)).svm[cluster];
  if (!chain?.genesis || !dir || !/^[1-9][0-9]*$/.test(initialFee ?? '')) throw new Error('invalid Kitchen deployment inputs');
  uint(initialFee, 8);
  const authority = new PublicKey(authorityText);
  const program = readFileSync(new URL('../../svm/Anchor.toml', import.meta.url), 'utf8').match(/^kitchen = "([1-9A-HJ-NP-Za-km-z]+)"$/m)?.[1];
  const artifact = releasedArtifact(dir, version, program);
  return { version, cluster, dir, initialFee, authority, chain, artifact };
}

// The receipt-only path writes nothing, so it accepts only exact installed bytes with an initialized fee.
export function requireReceiptInstall(state) {
  if (state.state !== 'current' || state.existingFee === null) {
    throw new Error('Kitchen receipt-only verification requires exact installed bytes and an initialized fee; nothing is written');
  }
}

async function main() {
  const [mode] = process.argv.slice(2);
  const { VERSION, ARTIFACT_DIR, RUNNER_TEMP, RELEASE_BINDING, APPROVED_RELEASE_BINDING } = process.env;
  const targetDir = ARTIFACT_DIR ?? join(RUNNER_TEMP, 'kitchen-svm-artifact');
  if (mode === 'prepare') {
    const { binding } = prepareDeployRelease('kitchen-svm', VERSION, targetDir);
    appendFileSync(process.env.GITHUB_OUTPUT, `binding=${binding}\n`);
    return;
  }
  if (!['preflight', 'receipt', 'authorize', 'apply', 'publish'].includes(mode)) throw new Error('expected deploy mode');
  // `receipt` verifies the exact installed pair and writes only its receipt: like the preflight it signs, sends and
  // publishes nothing, needs no approved plan, and reads no deployment record or loader history.
  const receiptOnly = mode === 'receipt';
  const readOnly = mode === 'preflight' || receiptOnly;
  const { version, cluster, dir, initialFee, authority, chain, artifact } = releaseInputs();
  if (!readOnly && RELEASE_BINDING !== APPROVED_RELEASE_BINDING) throw new Error('approved Kitchen release changed');
  const { binding: releaseBinding, pins } = checkedDeployRelease('kitchen-svm', version, dir, RELEASE_BINDING);
  const recordName = `deployment-kitchen-${cluster}.json`;
  if (mode === 'publish') {
    await publishDeploymentRecord('kitchen-svm', version, dir, releaseBinding, recordName, readFileSync(recordName));
    return;
  }
  const endpoint = rpcUrl(chain, process.env.ALCHEMY_API_KEY);
  const connection = new Connection(endpoint, 'finalized');
  if (await connection.getGenesisHash() !== chain.genesis) throw new Error('unexpected Solana cluster genesis');
  const approved = readOnly ? 0 : Number(process.env.APPROVED_SVM_SLOT);
  if (!readOnly && !/^[1-9][0-9]*$/.test(process.env.APPROVED_SVM_SLOT ?? '')) {
    throw new Error('Kitchen deployment needs the approved finalized preflight slot');
  }
  if (!Number.isSafeInteger(approved)) throw new Error('Kitchen approved finalized slot is invalid');
  const before = await inspect(connection, artifact, authority, approved);
  if (receiptOnly) requireReceiptInstall(before);
  const recordOnly = !receiptOnly && process.env.RECORD_ONLY === 'true';
  if (process.env.REQUIRE_PAIRED !== 'true' && !recordOnly && !receiptOnly) await requireFunding(connection, before, artifact, authority, initialFee);
  const { accounts, slot } = before;
  let observationSlot = slot;
  const recoverySignature = receiptOnly ? undefined : process.env.RECOVERY_SIGNATURE;
  if (recordOnly && (before.state !== 'current' || before.existingFee === null)) {
    throw new Error('Kitchen record recovery requires exact installed bytes and an initialized fee; no writes will be sent');
  }
  if (recoverySignature && before.state !== 'current') throw new Error('Kitchen loader signature is only valid for an already installed release');
  if (before.state !== 'absent' && before.programSlot > slot) throw new Error('ProgramData deployment slot exceeds finalized context');
  if (recordOnly || recoverySignature) await installedLoaderSignature(connection, recoverySignature, before);
  const planBinding = ({ accounts, payer, slot, ...state }) => bind({ cluster, version, genesis: chain.genesis,
    authority: authority.toBase58(), initialFee, releaseBinding, manifest: artifact.manifestSha256,
    addresses: artifact.addressesSha256, so: artifact.soSha256, idl: artifact.idlSha256, state });
  const digest = planBinding(before);
  if (before.state === 'current') await smoke(connection, artifact, authority, initialFee, before.existingFee === null, slot);
  if (!readOnly && digest !== process.env.APPROVED_PREFLIGHT_DIGEST) {
    throw new Error('release or on-chain state changed since unsigned preflight');
  }
  const target = { family: 'svm', name: cluster, identity: chain.genesis };
  const rules = compatibilityRules(target);
  const selectedVersion = process.env.COUNTERPART_VERSION;
  if ((process.env.REQUIRE_PAIRED === 'true' || receiptOnly) && !selectedVersion) throw new Error('Compatibility: manual check requires an exact counterpart version');
  const exception = recordOnly ? 'record-recovery' : before.state === 'absent' ? 'bootstrap' :
    before.state === 'current' && before.existingFee === null ? 'repair' : undefined;
  const reserved = [artifact.idl.address, authority.toBase58(), accounts.program_data.toBase58(), accounts.fee_config.toBase58()];
  const observe = observed => { observationSlot = Math.max(observationSlot, observed); };
  const observedCounterpart = at => async (address, release) => {
    const counterpart = await svmCounterpart(connection, Math.max(at, observationSlot), reserved)(address, release);
    if (counterpart?.slot) observe(counterpart.slot);
    return counterpart;
  };
  const absence = at => async addresses => {
    const snapshot = await svmCounterpartAbsent(connection, Math.max(at, observationSlot), reserved, addresses);
    observe(snapshot.slot);
    return snapshot.absent;
  };
  const recheck = at => requireCounterpart(rules, selectedVersion, observedCounterpart(at), exception, absence(at));
  const verifyPair = (state, installed = false) => checkCompatibility({ target, rules,
    kitchen: { ...pins, program: artifact.idl.address, authority: authority.toBase58() },
    version: selectedVersion, plan: digest, exception, inspect: observedCounterpart(state.slot), inspectAbsence: absence(state.slot),
    phase: installed ? 'installed' : 'rehearsal',
    verifyInstalled: async () => {
      const kitchen = await inspect(connection, artifact, authority, Math.max(state.slot, observationSlot));
      observe(kitchen.slot);
      if (kitchen.state !== 'current' || kitchen.existingFee === null || planBinding(kitchen) !== planBinding(state)) {
        throw new Error('Kitchen installed release or fee identity changed before the cook');
      }
    },
    runCook: async (release, counterpart, payload) => {
      const changed = state.state !== 'current';
      const warmed = Math.max(state.slot, counterpart.slot, observationSlot);
      const cooked = changed
        ? { result: await rehearse(dir, artifact, authority, initialFee, { release, installed: counterpart, payload }, state.existingFee),
          slot: warmed }
        : await svmCompatibilityCook(connection, artifact, authority, { ...state, slot: warmed }, initialFee, release.address, payload);
      observe(cooked.slot);
      const later = await recheck(cooked.slot);
      const kitchen = await inspect(connection, artifact, authority, observationSlot);
      observe(kitchen.slot);
      if (later.installed.programSlot !== counterpart.programSlot || later.installed.authority !== counterpart.authority ||
          planBinding(kitchen) !== planBinding(state)) {
        throw new Error('Kitchen or counterpart changed during simulation');
      }
      return cooked.result;
    },
  });
  const candidate = await verifyPair(before);
  const kitchenIdentity = { version, manifestSha256: pins.manifestSha256, artifactSha256: pins.artifactSha256,
    addressesSha256: pins.addressesSha256, program: artifact.idl.address, programData: accounts.program_data.toBase58(),
    authority: authority.toBase58() };
  const receiptFor = result => installedPairReceipt(target, kitchenIdentity, result);
  if (receiptOnly) {
    const installed = requireSamePair(candidate, await verifyPair(before, true));
    const receipt = receiptFor(installed);
    writeFileSync(receipt.name, receipt.bytes, { flag: 'wx' });
    console.log(`Kitchen compatibility: ${installed.status} (unsigned finalized inline and staged cooks passed)`);
    console.log(`Installed-pair receipt ${receipt.name} sha256:${hash(receipt.bytes)}`);
    return;
  }
  if (mode === 'preflight') {
    if (candidate.status !== 'rehearsal' || before.state === 'current') await rehearse(dir, artifact, authority, initialFee);
    console.log(`Kitchen compatibility: ${candidate.status}${candidate.status === 'rehearsal' ? ' (unsigned cook passed)' : ' (counterpart absent; no paired claim)'}`);
    let installedOutput = 'installed_status=not-verified\n';
    if (process.env.REQUIRE_PAIRED === 'true') {
      if (before.state === 'current' && before.existingFee !== null) {
        const installed = requireSamePair(candidate, await verifyPair(before, true));
        installedOutput = `installed_status=${installed.status}\ninstalled_compatibility=${installed.binding}\n`;
        console.log(`Kitchen compatibility: ${installed.status} (unsigned finalized inline and staged cooks passed)`);
        console.log(receiptFor(installed).bytes.toString());
      } else {
        console.log('Installed pair: not verified; the exact Kitchen bytes and fee are not installed');
      }
    }
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,
      `digest=${digest}\ncompatibility=${candidate.binding}\ncompatibility_status=${candidate.status}\nslot=${observationSlot}\n${installedOutput}`);
    console.log(`Kitchen ${before.state}; ProgramData capacity ${before.capacity}; ${before.existingFee === null ? 'fee initialization required' : 'canonical fee preserved'}`);
    return;
  }
  if (candidate.binding !== process.env.EXPECTED_COMPATIBILITY) throw new Error('Compatibility: check changed since preflight');
  const deploy = before.state !== 'current';
  const record = (value, executionFeeLamports, deploymentSignature) => ({ package: 'kitchen-svm', program: 'kitchen',
    version, cluster, genesisHash: chain.genesis, programId: artifact.idl.address, idl: ARTIFACTS[1], idlSha256: artifact.idlSha256,
    soSha256: artifact.soSha256, maxLen: value.capacity, upgradeAuthority: authority.toBase58(), smokeTested: true,
    kitchenProgramDataAddress: accounts.program_data.toBase58(), slot: value.programSlot,
    feeConfig: accounts.fee_config.toBase58(), executionFeeLamports, deploymentSignature });
  const encodeRecord = value => `${JSON.stringify(value, null, 2)}\n`;
  const receiptPath = join(dir, '../approved-svm-deployment-record.json');
  if (mode === 'authorize') {
    let existing;
    const canReuse = !deploy && before.existingFee !== null;
    assertDeploymentRecordSlot('kitchen-svm', version, dir, releaseBinding, recordName, canReuse ? bytes => {
      const previous = JSON.parse(bytes);
      const { deploymentSignature } = previous;
      if (!validLoaderSignature(deploymentSignature)) return false;
      if (!Buffer.from(encodeRecord(record(before, before.existingFee, deploymentSignature))).equals(Buffer.from(bytes))) return false;
      existing = { deploymentSignature };
      return true;
    } : undefined);
    if (existing?.deploymentSignature && recoverySignature && recoverySignature !== existing.deploymentSignature) {
      throw new Error('Kitchen record must retain the published loader signature');
    }
    const deploymentSignature = deploy ? undefined :
      await installedLoaderSignature(connection, recoverySignature || existing?.deploymentSignature, before);
    writeFileSync(receiptPath, `${JSON.stringify({ digest, deploymentSignature })}\n`, { flag: 'wx' });
    return;
  }
  const approval = json(receiptPath);
  if (approval.digest !== digest) throw new Error('missing approved release record slot');
  if (!deploy) {
    if (recoverySignature && recoverySignature !== approval.deploymentSignature)
      throw new Error('Kitchen loader signature changed since authorization');
    await installedLoaderSignature(connection, approval.deploymentSignature, before);
  }
  const payer = deploy || before.existingFee === null ? protectedKey('SOLANA_DEPLOYER_PRIVATE_KEY', authority) : { publicKey: authority };
  const program = before.state === 'absent' ? protectedKey('SOLANA_KITCHEN_PROGRAM_KEYPAIR', accounts.kitchen_program) : undefined;
  const revalidate = async (minSlot = slot) => {
    const live = await inspect(connection, artifact, authority, Math.max(minSlot, observationSlot));
    if (planBinding(live) !== digest) throw new Error('Kitchen state changed before buffer upload or activation');
    const verified = await verifyPair(live);
    if (verified.binding !== candidate.binding) throw new Error('Compatibility: check changed before buffer upload or activation');
  };
  const signature = deploy ? await deployProgram({ dir, endpoint, state: before, payer, program, artifact, connection, revalidate }) : undefined;
  if (signature) console.log(`Kitchen loader submitted: ${signature}; retain it for deployment record recovery`);
  const deployedSlot = signature ? await confirmedDeploy(connection, signature, slot, accounts, program ? 2 : 3) : slot;
  if (signature) console.log(`Kitchen loader finalized: ${signature} at slot ${deployedSlot}`);
  const installed = await inspect(connection, artifact, authority, Math.max(deployedSlot, observationSlot));
  assertInstalledDeployment(installed, deploy ? deployedSlot : before.programSlot, before.existingFee);
  await smoke(connection, artifact, authority, initialFee, installed.existingFee === null, installed.slot);
  if (installed.existingFee === null) {
    const fresh = await inspect(connection, artifact, authority, Math.max(installed.slot, observationSlot));
    if (planBinding(fresh) !== planBinding(installed) || (await verifyPair(fresh)).binding !== candidate.binding) {
      throw new Error('Kitchen or counterpart changed before fee initialization');
    }
  }
  const fee = await ensureFee({ connection, idl: artifact.idl, authority: payer, initialFee,
    apply: installed.existingFee === null, minContextSlot: Math.max(installed.slot, observationSlot) });
  const final = await inspect(connection, artifact, authority, Math.max(fee.slot ?? installed.slot, observationSlot));
  if (final.state !== 'current' || final.programSlot !== installed.programSlot || final.existingFee !== fee.fee ||
      fee.fee !== (before.existingFee ?? initialFee)) throw new Error('final Kitchen byte, authority, or fee readback mismatch');
  const after = await verifyPair(final, true);
  if (after.pairBinding !== candidate.pairBinding) throw new Error('Compatibility: installed Kitchen check changed after apply');
  console.log(`Installed Kitchen compatibility: ${after.status}${after.status === 'installed-pair' ? ' (unsigned finalized inline and staged cooks passed)' : ' (counterpart absent; no paired claim)'}`);
  writeFileSync(recordName, encodeRecord(record(final, fee.fee, signature ?? approval.deploymentSignature)), { flag: 'wx' });
  if (after.status === 'installed-pair') {
    const receipt = receiptFor(after);
    writeFileSync(receipt.name, receipt.bytes, { flag: 'wx' });
    console.log(`Installed-pair receipt ${receipt.name} sha256:${hash(receipt.bytes)}`);
  } else if (selectedVersion) {
    throw new Error('Compatibility: a paired deploy finished without an installed-pair result');
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,
    `installed_status=${after.status}\ninstalled_compatibility=${after.binding}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  await main().catch(error => {
    // RPC/CLI failures can include credentials or transaction bodies.
    const message = error?.message ?? '';
    console.error(/^(?:loader deploy failed;|release or on-chain state changed|Kitchen |invalid Kitchen|released executable|insufficient SOL|unexpected Solana|unsigned Kitchen|local Kitchen|missing or malformed SOLANA|invalid SOLANA|SOLANA|Compatibility:|Installed-pair receipt:)/.test(message)
      ? message : 'Kitchen deployment check failed; verify release, cluster, loader, funding, and protected inputs');
    process.exitCode = 1;
  });
}
