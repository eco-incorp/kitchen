// The released Kitchen IDL as the program's canonical Program Metadata account, where Anchor 1.x clients and explorers
// read it. Only the program's upgrade authority can create or change that account.
//
// The upload is a state machine over two accounts, both re-read (finalized) before every transaction: the canonical PDA
// and a scratch buffer at the program's "idl-scratch" seed. A first upload builds the canonical account in place: absent
// -> allocate -> write each chunk that differs -> initialize. A canonical IDL that differs is never closed: the new one is
// written to the scratch buffer and copied over with set_data, so the account always holds a whole IDL, then the
// scratch buffer is closed. A delegated authority in the canonical header is removed, before any replacement starts
// because set_data keeps it, so only the upgrade authority can change the IDL. Every step is checked on chain against
// the state it expects, and a stopped run resumes from what the
// chain holds.
import { deflateSync, gunzipSync, inflateSync } from 'node:zlib';
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { LOADER } from './svm-kitchen-instructions.mjs';

export const PROGRAM_METADATA = new PublicKey('ProgM6JCCvbYkfKqJYHePx4xxSUSqJp7rh8Lyv7nk7S');
// IDL bytes per write: with a priority fee and a rent top-up the transaction stays under the 1232-byte legacy limit.
export const WRITE_CHUNK = 900;
// Both account kinds start with a 96-byte header; the data follows it.
export const HEADER_LEN = 96;
// The runtime's MAX_PERMITTED_DATA_INCREASE: how far set_data may grow the canonical account in one instruction.
const MAX_GROWTH = 10_240;
const MAX_FAILURES = 5;
const PRIORITY_MICROLAMPORTS = 100_000;
const seed = text => Buffer.concat([Buffer.from(text), Buffer.alloc(16 - text.length)]);
export const SEEDS = { canonical: seed('idl'), scratch: seed('idl-scratch') };
// Account discriminators.
const BUFFER = 1;
const METADATA = 2;
// Instruction discriminators.
const WRITE = 0;
const INITIALIZE = 1;
const SET_AUTHORITY = 2;
const SET_DATA = 3;
const CLOSE = 6;
const ALLOCATE = 7;
// The header initialize and set_data record: UTF-8 JSON, zlib-compressed, stored in the account.
const ENCODING_UTF8 = 1;
const COMPRESSION_NONE = 0;
const COMPRESSION_GZIP = 1;
const COMPRESSION_ZLIB = 2;
const FORMAT_JSON = 1;
const DATA_SOURCE_DIRECT = 0;
const HEADER_VALUES = Buffer.from([ENCODING_UTF8, COMPRESSION_ZLIB, FORMAT_JSON, DATA_SOURCE_DIRECT]);

export const idlAddress = (program, target) =>
  PublicKey.findProgramAddressSync([program.toBuffer(), SEEDS[target]], PROGRAM_METADATA)[0];

// zlib at the default level: deterministic for a given input, so a rerun writes only the chunks a failed run left.
export const compress = idl => deflateSync(idl);

const optionalKey = bytes => (bytes.every(byte => byte === 0) ? null : new PublicKey(bytes));

function content(data) {
  const [encoding, compression, format, source] = data.subarray(83, 87);
  if (encoding !== ENCODING_UTF8 || format !== FORMAT_JSON || source !== DATA_SOURCE_DIRECT) return null;
  const stored = data.subarray(HEADER_LEN, HEADER_LEN + data.readUInt32LE(87));
  try {
    return { [COMPRESSION_NONE]: () => Buffer.from(stored), [COMPRESSION_GZIP]: () => gunzipSync(stored),
      [COMPRESSION_ZLIB]: () => inflateSync(stored) }[compression]?.() ?? null;
  } catch {
    return null;
  }
}

// What a PDA holds, from one finalized read.
export function observe(account) {
  if (!account || account.lamports === 0) return { kind: 'absent', lamports: 0 };
  if (account.owner.equals(SystemProgram.programId) && account.data.length === 0) return { kind: 'absent', lamports: account.lamports };
  if (!account.owner.equals(PROGRAM_METADATA)) return { kind: 'unknown', reason: `owned by ${account.owner.toBase58()}` };
  const { data, lamports } = account;
  if (data.length < HEADER_LEN) return { kind: 'unknown', reason: `${data.length} bytes, shorter than the header` };
  if (data[0] === BUFFER) {
    return { kind: 'buffer', program: optionalKey(data.subarray(1, 33)), authority: optionalKey(data.subarray(33, 65)),
      canonical: data[65] === 1, seed: data.subarray(66, 82), written: data.subarray(HEADER_LEN), lamports };
  }
  if (data[0] === METADATA) {
    return { kind: 'metadata', program: new PublicKey(data.subarray(1, 33)), authority: optionalKey(data.subarray(33, 65)),
      mutable: data[65] === 1, canonical: data[66] === 1, seed: data.subarray(67, 83), content: content(data),
      size: data.length, lamports };
  }
  return { kind: 'unknown', reason: `account discriminator ${data[0]}` };
}

const sameKey = (key, expected) => key !== null && key.equals(expected);

// The next write into the authority's `target` buffer, a close when it holds more than `compressed`, or `complete` once
// it holds exactly `compressed`.
function bufferProgress(target, state, program, authority, compressed, complete) {
  if (!state.program?.equals(program) || !state.canonical || !state.seed.equals(SEEDS[target])) {
    throw new Error(`IDL ${target} account is not this program's`);
  }
  if (!sameKey(state.authority, authority)) {
    throw new Error(`IDL ${target} account is a buffer held by ${state.authority?.toBase58() ?? 'nobody'}; only it can close or finish it`);
  }
  // initialize and set_data take the whole buffer as the data: a longer one holds another IDL.
  if (state.written.length > compressed.length) return { step: 'close', target };
  for (let start = 0; start < compressed.length; start += WRITE_CHUNK) {
    const end = Math.min(start + WRITE_CHUNK, compressed.length);
    if (end > state.written.length || !state.written.subarray(start, end).equals(compressed.subarray(start, end))) {
      return { step: 'write', target, start, end };
    }
  }
  return complete;
}

const closable = (state, target, program) => state.canonical && state.seed.equals(SEEDS[target])
  && ((state.kind === 'buffer' && state.program?.equals(program)) || (state.kind === 'metadata' && state.mutable
    && state.program.equals(program)));

// The next transaction towards the canonical IDL holding `idl`, or a refusal for a state only a human should resolve.
export function nextStep(canonical, scratch, { program, authority, compressed, idl }) {
  if (canonical.kind === 'absent') return { step: 'allocate', target: 'canonical' };
  if (canonical.kind === 'unknown') throw new Error(`IDL canonical account: ${canonical.reason}`);
  if (canonical.kind === 'buffer') {
    return bufferProgress('canonical', canonical, program, authority, compressed, { step: 'initialize' });
  }
  if (!canonical.program.equals(program) || !canonical.canonical || !canonical.seed.equals(SEEDS.canonical)) {
    throw new Error('IDL canonical account is not this program\'s');
  }
  if (canonical.content?.equals(idl)) {
    if (canonical.authority !== null && canonical.mutable) return { step: 'remove-authority' };
    if (scratch.kind !== 'absent' && closable(scratch, 'scratch', program)) return { step: 'close', target: 'scratch' };
    return { step: 'done' };
  }
  if (!canonical.mutable) throw new Error('IDL canonical account is immutable and differs from the release IDL');
  // Only content the read-only report calls another program IDL is replaced; what it calls unrecognized is not.
  if (canonical.content === null || !programIdl(canonical.content)) {
    throw new Error('IDL canonical account holds content this workflow cannot read as a program IDL; inspect it before publishing');
  }
  // Checked before the scratch buffer is created or funded. shortcut: one set_data grows the account by at most 10 KiB;
  // add extend steps if a compressed IDL ever grows that much.
  if (HEADER_LEN + compressed.length - canonical.size > MAX_GROWTH) throw new Error('Release IDL grows the canonical account by more than 10 KiB');
  // set_data keeps a delegated authority, so it is removed first; the next finalized read reclassifies the account.
  if (canonical.authority !== null) return { step: 'remove-authority' };
  if (scratch.kind === 'absent') return { step: 'allocate', target: 'scratch' };
  if (scratch.kind !== 'buffer') throw new Error(`IDL scratch account: ${scratch.reason ?? 'not a buffer'}`);
  return bufferProgress('scratch', scratch, program, authority, compressed, { step: 'set-data' });
}

// The instructions of `step`, after a priority fee and a rent top-up of the account it grows. `programData` is the
// program's, where the Program Metadata program checks the upgrade authority.
export function stepInstructions(step, { program, programData, authority, compressed, topUp = 0 }) {
  const account = idlAddress(program, step.target ?? 'canonical');
  const meta = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isSigner, isWritable });
  const authorized = (data, middle = [], last = []) => new TransactionInstruction({ programId: PROGRAM_METADATA, data,
    keys: [meta(account, true), meta(authority, false, true), ...middle, meta(program), meta(programData), ...last] });
  const system = [meta(SystemProgram.programId)];
  const offset = Buffer.alloc(4);
  const instruction = {
    allocate: () => authorized(Buffer.concat([Buffer.of(ALLOCATE), SEEDS[step.target]]), [], system),
    write: () => {
      offset.writeUInt32LE(step.start);
      // The program's own ID as the source: the data comes from the instruction, not another buffer.
      return new TransactionInstruction({ programId: PROGRAM_METADATA, keys: [meta(account, true), meta(authority, false, true),
        meta(PROGRAM_METADATA)], data: Buffer.concat([Buffer.of(WRITE), offset, compressed.subarray(step.start, step.end)]) });
    },
    initialize: () => authorized(Buffer.concat([Buffer.of(INITIALIZE), SEEDS.canonical, HEADER_VALUES]), [], system),
    'set-data': () => authorized(Buffer.concat([Buffer.of(SET_DATA), HEADER_VALUES]), [meta(idlAddress(program, 'scratch'))]),
    'remove-authority': () => authorized(Buffer.from([SET_AUTHORITY, 0])),
    // The rent goes back to the upgrade authority.
    close: () => authorized(Buffer.of(CLOSE), [], [meta(authority, true)]),
  }[step.step]();
  const grows = ['allocate', 'write', 'initialize', 'set-data'].includes(step.step);
  return [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY_MICROLAMPORTS }),
    ...(grows && topUp > 0 ? [SystemProgram.transfer({ fromPubkey: authority, toPubkey: account, lamports: topUp })] : []),
    instruction];
}

const describe = ({ step, target, start, end }) => [step, target, start === undefined ? '' : `${start}..${end}`].filter(Boolean).join(' ');

const metadataProgram = account => account?.executable === true && account.owner.equals(LOADER);

// A JSON object with an `instructions` array, which every Anchor IDL format has: enough to call it another IDL.
const programIdl = bytes => {
  try { return Array.isArray(JSON.parse(bytes).instructions); } catch { return false; }
};

// Read-only: whether the canonical IDL holds exactly `idl` ('current'), those bytes but with a delegated authority that
// can still change them ('delegated'), another program IDL ('differs'), nothing ('absent'), something this cannot read
// as an IDL for the program ('unrecognized': another owner or program, an unfinished buffer, undecodable content, or
// data that is not a JSON IDL), or the cluster has no Program Metadata program ('unavailable').
export async function idlState(connection, program, idl) {
  const [metadata, account] = await connection.getMultipleAccountsInfo([PROGRAM_METADATA, idlAddress(program, 'canonical')],
    { commitment: 'finalized' });
  if (!metadataProgram(metadata)) return 'unavailable';
  const state = observe(account);
  if (state.kind === 'absent') return 'absent';
  const readable = state.kind === 'metadata' && state.program.equals(program) && state.canonical
    && state.seed.equals(SEEDS.canonical) && state.content !== null;
  if (!readable) return 'unrecognized';
  if (state.content.equals(idl)) return state.authority !== null && state.mutable ? 'delegated' : 'current';
  return programIdl(state.content) ? 'differs' : 'unrecognized';
}

// The Program Metadata program must be deployed on the cluster before anything is signed or funded.
export async function requireProgramMetadata(connection, cluster) {
  const account = await connection.getAccountInfo(PROGRAM_METADATA, { commitment: 'finalized' });
  if (!metadataProgram(account)) {
    throw new Error(`The Program Metadata program ${PROGRAM_METADATA.toBase58()} is not deployed on ${cluster}, so the IDL ` +
      'cannot be published there; nothing was signed. Run without upload_idl to verify the release read-only.');
  }
}

// Steps that change what readers of the canonical IDL see.
const PUBLISHES = new Set(['initialize', 'set-data', 'remove-authority']);

// Drives the canonical IDL to `idl`, one finalized transaction at a time, and returns once a finalized read shows it
// inflating to exactly `idl` with no delegated authority and no scratch buffer left. `read(addresses)` returns finalized
// accounts, `rent(size)` the rent-exempt minimum and `send(instructions)` a finalized signature. `recheck()` must throw
// unless the release and the deployed program are still the ones verified before the upload; it runs before every step
// that publishes and before any result is reported, so a chunk upload that outlives an upgrade publishes nothing. A
// failed transaction is retried from a fresh read; the upload gives up after five in a row.
export async function uploadIdl({ program, programData, authority, idl, read, rent, send, recheck, log,
  pause = ms => new Promise(done => setTimeout(done, ms)) }) {
  const compressed = compress(idl);
  const size = HEADER_LEN + compressed.length;
  const addresses = [idlAddress(program, 'canonical'), idlAddress(program, 'scratch')];
  // Every chunk of both accounts, allocate, initialize or set_data, remove authority and close, each allowed one
  // duplicate from a stale read, plus the retries.
  const maxSteps = 2 * (2 * Math.ceil(compressed.length / WRITE_CHUNK) + 6) + MAX_FAILURES;
  let failures = 0;
  let minimum;
  for (let steps = 0; steps <= maxSteps; steps++) {
    const [canonical, scratch] = (await read(addresses)).map(observe);
    const step = nextStep(canonical, scratch, { program, authority, compressed, idl });
    if (step.step === 'done' || PUBLISHES.has(step.step)) await recheck();
    if (step.step === 'done') return steps === 0 ? 'unchanged' : 'uploaded';
    if (steps === maxSteps) break;
    const grown = step.target === 'scratch' ? scratch : canonical;
    minimum ??= await rent(size);
    const topUp = ['allocate', 'write', 'initialize', 'set-data'].includes(step.step) ? Math.max(0, minimum - grown.lamports) : 0;
    try {
      log(`${describe(step)}: ${await send(stepInstructions(step, { program, programData, authority, compressed, topUp }))}`);
      failures = 0;
    } catch (error) {
      if (++failures >= MAX_FAILURES) throw new Error(`${failures} IDL transactions in a row failed; rerun, it resumes from the chain: ${error.message}`);
      await pause(2_000 * failures);
    }
  }
  throw new Error(`The canonical IDL still differs from the release after ${maxSteps} transactions; rerun`);
}
