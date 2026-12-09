const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { inflateSync } = require('node:zlib');
const { test } = require('node:test');
const { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram } = require('@solana/web3.js');

const idlModule = import('../.github/scripts/svm-kitchen-idl.mjs');
const program = Keypair.fromSeed(Buffer.alloc(32, 1)).publicKey;
const programData = Keypair.fromSeed(Buffer.alloc(32, 2)).publicKey;
const authority = Keypair.fromSeed(Buffer.alloc(32, 3)).publicKey;
const other = Keypair.fromSeed(Buffer.alloc(32, 4)).publicKey;
// An IDL that compresses to several write chunks.
const idlOf = label => Buffer.from(JSON.stringify({ address: program.toBase58(), label, instructions: [],
  docs: Array.from({ length: 120 }, (_, i) => createHash('sha256').update(`${label}${i}`).digest('hex')) }));

// A stand-in for the Program Metadata program's account effects, checking each instruction's account layout.
async function chain() {
  const { HEADER_LEN, PROGRAM_METADATA, idlAddress } = await idlModule;
  const accounts = new Map();
  const get = key => accounts.get(key.toBase58());
  const put = (key, account) => accounts.set(key.toBase58(), account);
  const apply = ix => {
    if (ix.programId.equals(ComputeBudgetProgram.programId)) return;
    if (ix.programId.equals(SystemProgram.programId)) {
      const to = ix.keys[1].pubkey;
      put(to, { owner: SystemProgram.programId, data: Buffer.alloc(0), lamports: 0, ...get(to) });
      get(to).lamports += Number(ix.data.readBigUInt64LE(4));
      return;
    }
    assert.ok(ix.programId.equals(PROGRAM_METADATA));
    const [target, signer] = ix.keys;
    assert.ok(signer.pubkey.equals(authority) && signer.isSigner && target.isWritable);
    const code = ix.data[0];
    if (code !== 0) {
      const at = code === 3 ? 3 : 2;
      assert.ok(ix.keys[at].pubkey.equals(program) && ix.keys[at + 1].pubkey.equals(programData));
    }
    const account = get(target.pubkey);
    if (code === 7) {
      assert.equal(account?.data.length ?? 0, 0);
      const data = Buffer.alloc(HEADER_LEN);
      data[0] = 1;
      program.toBuffer().copy(data, 1);
      authority.toBuffer().copy(data, 33);
      data[65] = 1;
      ix.data.copy(data, 66, 1, 17);
      put(target.pubkey, { owner: PROGRAM_METADATA, data, lamports: account?.lamports ?? 0 });
    } else if (code === 0) {
      assert.ok(ix.keys[2].pubkey.equals(PROGRAM_METADATA));
      const offset = HEADER_LEN + ix.data.readUInt32LE(1);
      const chunk = ix.data.subarray(5);
      const data = Buffer.alloc(Math.max(account.data.length, offset + chunk.length));
      account.data.copy(data);
      chunk.copy(data, offset);
      account.data = data;
    } else if (code === 1 || code === 3) {
      const source = code === 1 ? account : get(ix.keys[2].pubkey);
      const written = source.data.subarray(HEADER_LEN);
      const header = Buffer.alloc(HEADER_LEN);
      header[0] = 2;
      program.toBuffer().copy(header, 1);
      header[65] = 1;
      header[66] = 1;
      // set_data replaces the data and header values but keeps the account's authority, as the upstream processor does.
      if (code === 3) account.data.copy(header, 33, 33, 65);
      (code === 1 ? ix.data.subarray(1, 17) : account.data.subarray(67, 83)).copy(header, 67);
      ix.data.subarray(code === 1 ? 17 : 1).copy(header, 83);
      header.writeUInt32LE(written.length, 87);
      account.data = Buffer.concat([header, written]);
    } else if (code === 2) {
      account.data.fill(0, 33, 65);
    } else if (code === 6) {
      assert.ok(ix.keys.at(-1).pubkey.equals(authority) && ix.keys.at(-1).isWritable);
      accounts.delete(target.pubkey.toBase58());
    } else {
      assert.fail(`unexpected instruction ${code}`);
    }
  };
  const sent = [];
  return {
    accounts, put, sent, canonical: () => get(idlAddress(program, 'canonical')),
    scratch: () => get(idlAddress(program, 'scratch')),
    options: (idl, overrides = {}) => ({ program, programData, authority, idl, log: line => sent.push(line.split(':')[0]),
      read: async keys => keys.map(get).map(account => account && { ...account, data: Buffer.from(account.data) }),
      rent: async size => 1_000 + size, send: async ixs => { ixs.forEach(apply); return 'sig'; }, pause: async () => {},
      recheck: async () => sent.push('recheck'), ...overrides }),
  };
}

const stored = account => inflateSync(account.data.subarray(96, 96 + account.data.readUInt32LE(87)));

test('a first upload builds the canonical IDL in place, funded once, and a rerun sends nothing', async () => {
  const { uploadIdl, WRITE_CHUNK, compress } = await idlModule;
  const fake = await chain();
  const idl = idlOf('first');
  const chunks = Math.ceil(compress(idl).length / WRITE_CHUNK);
  assert.ok(chunks > 2);
  assert.equal(await uploadIdl(fake.options(idl)), 'uploaded');
  assert.deepEqual(fake.sent, ['allocate canonical', ...Array.from({ length: chunks }, (_, i) =>
    `write canonical ${i * WRITE_CHUNK}..${Math.min((i + 1) * WRITE_CHUNK, compress(idl).length)}`), 'recheck', 'initialize', 'recheck']);
  assert.deepEqual(stored(fake.canonical()), idl);
  assert.equal(fake.canonical().data.subarray(33, 65).every(byte => byte === 0), true);
  assert.equal(fake.canonical().lamports, 1_000 + 96 + compress(idl).length);

  fake.sent.length = 0;
  assert.equal(await uploadIdl(fake.options(idl)), 'unchanged');
  assert.deepEqual(fake.sent, ['recheck']);
});

test('an interrupted upload resumes with the chunks the chain still lacks', async () => {
  const { uploadIdl } = await idlModule;
  const fake = await chain();
  const idl = idlOf('resume');
  let budget = 3;
  const flaky = fake.options(idl);
  const send = flaky.send;
  await assert.rejects(uploadIdl({ ...flaky, send: async ixs => {
    if (budget-- <= 0) throw new Error('blockhash expired');
    return send(ixs);
  } }), /5 IDL transactions in a row failed; rerun/);
  assert.deepEqual(fake.sent, ['allocate canonical', 'write canonical 0..900', 'write canonical 900..1800']);

  fake.sent.length = 0;
  assert.equal(await uploadIdl(fake.options(idl)), 'uploaded');
  assert.equal(fake.sent[0], 'write canonical 1800..2700');
  assert.ok(!fake.sent.includes('allocate canonical'));
  assert.deepEqual(stored(fake.canonical()), idl);
});

test('a changed IDL is written to scratch, copied over and the scratch buffer closed', async () => {
  const { uploadIdl } = await idlModule;
  const fake = await chain();
  await uploadIdl(fake.options(idlOf('old')));
  fake.sent.length = 0;
  const next = idlOf('new');
  assert.equal(await uploadIdl(fake.options(next)), 'uploaded');
  assert.equal(fake.sent[0], 'allocate scratch');
  assert.ok(fake.sent.every(step => !step.includes('canonical')));
  assert.deepEqual(fake.sent.slice(-4), ['recheck', 'set-data', 'close scratch', 'recheck']);
  assert.deepEqual(stored(fake.canonical()), next);
  assert.equal(fake.scratch(), undefined);
});

test('a delegated authority is removed, and states only a human should resolve refuse before signing', async () => {
  const { uploadIdl, PROGRAM_METADATA, idlAddress } = await idlModule;
  const idl = idlOf('state');
  const fake = await chain();
  await uploadIdl(fake.options(idl));
  other.toBuffer().copy(fake.canonical().data, 33);
  fake.sent.length = 0;
  assert.equal(await uploadIdl(fake.options(idl)), 'uploaded');
  assert.deepEqual(fake.sent, ['recheck', 'remove-authority', 'recheck']);

  const refused = async (setup, message) => {
    const state = await chain();
    setup(state);
    await assert.rejects(uploadIdl(state.options(idl, { send: async () => assert.fail('signed') })), message);
  };
  const canonical = idlAddress(program, 'canonical');
  await refused(state => state.put(canonical, { owner: other, data: Buffer.alloc(0), lamports: 1 }), /owned by/);
  await refused(state => {
    const data = Buffer.alloc(96);
    data[0] = 1;
    program.toBuffer().copy(data, 1);
    other.toBuffer().copy(data, 33);
    data[65] = 1;
    data.write('idl', 66);
    state.put(canonical, { owner: PROGRAM_METADATA, data, lamports: 1 });
  }, /held by/);
  await refused(state => {
    const data = Buffer.concat([Buffer.alloc(96), Buffer.from('x')]);
    data[0] = 2;
    program.toBuffer().copy(data, 1);
    data[66] = 1;
    data.write('idl', 67);
    Buffer.from([1, 0, 1, 0]).copy(data, 83);
    data.writeUInt32LE(1, 87);
    state.put(canonical, { owner: PROGRAM_METADATA, data, lamports: 1 });
  }, /immutable/);
});

test('the release and install are rechecked before publishing and before reporting, so a stale run publishes nothing', async () => {
  const { uploadIdl } = await idlModule;
  const idl = idlOf('recheck');
  const fake = await chain();
  assert.equal(await uploadIdl(fake.options(idl)), 'uploaded');
  assert.deepEqual(fake.sent.filter(step => !step.startsWith('write')), ['allocate canonical', 'recheck', 'initialize', 'recheck']);
  fake.sent.length = 0;
  assert.equal(await uploadIdl(fake.options(idl)), 'unchanged');
  assert.deepEqual(fake.sent, ['recheck']);
  const upgraded = async () => { throw new Error('Deployed Kitchen is not the released executable (upgrade)'); };
  await assert.rejects(uploadIdl(fake.options(idl, { recheck: upgraded })), /not the released executable/);

  // An upgrade while chunks upload: the chunks land in the unpublished buffer, but nothing is initialized.
  const stale = await chain();
  await assert.rejects(uploadIdl(stale.options(idl, { recheck: upgraded })), /not the released executable/);
  assert.equal(stale.sent[0], 'allocate canonical');
  assert.ok(stale.sent.slice(1).every(step => step.startsWith('write canonical')));
  assert.equal(stale.canonical().data[0], 1);
});

test('an IDL that would grow the canonical account past one set_data refuses before scratch is created or funded', async () => {
  const { uploadIdl, PROGRAM_METADATA, idlAddress, compress } = await idlModule;
  const fake = await chain();
  // A small program IDL, so the only refusal left is the growth limit.
  const small = Buffer.from('{"instructions":[]}');
  const data = Buffer.concat([Buffer.alloc(96), small]);
  data[0] = 2;
  program.toBuffer().copy(data, 1);
  data[65] = 1;
  data[66] = 1;
  data.write('idl', 67);
  Buffer.from([1, 0, 1, 0]).copy(data, 83);
  data.writeUInt32LE(small.length, 87);
  fake.put(idlAddress(program, 'canonical'), { owner: PROGRAM_METADATA, data, lamports: 1 });
  const large = Buffer.from(JSON.stringify(Array.from({ length: 600 }, (_, i) => createHash('sha256').update(`${i}`).digest('hex'))));
  assert.ok(compress(large).length > 10_240);
  await assert.rejects(uploadIdl(fake.options(large, { send: async () => assert.fail('signed or funded') })),
    /grows the canonical account by more than 10 KiB/);
  assert.deepEqual(fake.sent, []);
  assert.equal(fake.scratch(), undefined);
});

test('the Program Metadata program must be an executable upgradeable-loader program on the cluster', async () => {
  const { requireProgramMetadata, PROGRAM_METADATA } = await idlModule;
  const { LOADER } = await import('../.github/scripts/svm-kitchen-instructions.mjs');
  const connection = account => ({ getAccountInfo: async (key, options) => {
    assert.ok(key.equals(PROGRAM_METADATA));
    assert.deepEqual(options, { commitment: 'finalized' });
    return account;
  } });
  await requireProgramMetadata(connection({ executable: true, owner: LOADER }), 'solana-mainnet');
  for (const account of [null, { executable: false, owner: LOADER }, { executable: true, owner: SystemProgram.programId }]) {
    await assert.rejects(requireProgramMetadata(connection(account), 'solana-testnet'),
      /not deployed on solana-testnet, so the IDL cannot be published there; nothing was signed/);
  }
});

test('the read-only IDL state distinguishes a missing Program Metadata program, absent, current and different', async () => {
  const { idlState, uploadIdl } = await idlModule;
  const { LOADER } = await import('../.github/scripts/svm-kitchen-instructions.mjs');
  const fake = await chain();
  const idl = idlOf('read-only');
  const read = fake.options(idl).read;
  const connection = metadata => ({ getMultipleAccountsInfo: async (keys, options) => {
    assert.deepEqual(options, { commitment: 'finalized' });
    return [metadata, (await read(keys))[1]];
  } });
  const deployed = connection({ executable: true, owner: LOADER });
  assert.equal(await idlState(connection(null), program, idl), 'unavailable');
  assert.equal(await idlState(deployed, program, idl), 'absent');
  await uploadIdl(fake.options(idl));
  assert.equal(await idlState(deployed, program, idl), 'current');
  assert.equal(await idlState(deployed, program, idlOf('other')), 'differs');
  // The same bytes with a delegated authority are never "different bytes".
  other.toBuffer().copy(fake.canonical().data, 33);
  assert.equal(await idlState(deployed, program, idl), 'delegated');
});

test('a canonical account the workflow cannot read as this program\'s IDL is unrecognized, with no upload advice', async () => {
  const { idlState, PROGRAM_METADATA } = await idlModule;
  const { idlReport } = await import('../.github/scripts/svm-verify-kitchen.mjs');
  const { LOADER } = await import('../.github/scripts/svm-kitchen-instructions.mjs');
  const idl = idlOf('unrecognized');
  const connection = account => ({ getMultipleAccountsInfo: async () => [{ executable: true, owner: LOADER }, account] });
  const metadataWith = (content, values = [1, 0, 1, 0]) => {
    const data = Buffer.concat([Buffer.alloc(96), content]);
    data[0] = 2;
    program.toBuffer().copy(data, 1);
    data[65] = 1;
    data[66] = 1;
    data.write('idl', 67);
    Buffer.from(values).copy(data, 83);
    data.writeUInt32LE(content.length, 87);
    return data;
  };
  const buffer = Buffer.alloc(97);
  buffer[0] = 1;
  program.toBuffer().copy(buffer, 1);
  buffer[65] = 1;
  buffer.write('idl', 66);
  // Encoding 9 cannot be decoded; '{"a":1}' and 'x' decode but are not a JSON program IDL.
  for (const data of [metadataWith(Buffer.from('x'), [9, 0, 1, 0]), metadataWith(Buffer.from('{"a":1}')),
    metadataWith(Buffer.from('x')), buffer, Buffer.alloc(10)]) {
    assert.equal(await idlState(connection({ owner: PROGRAM_METADATA, data, lamports: 1 }), program, idl), 'unrecognized');
  }
  assert.equal(await idlState(connection({ owner: other, data: Buffer.alloc(8), lamports: 1 }), program, idl), 'unrecognized');
  const line = await idlReport(connection({ owner: other, data: Buffer.alloc(8), lamports: 1 }), 'solana-devnet', program, idl);
  assert.match(line, /cannot read as this program's IDL; inspect it before publishing$/);
  assert.doesNotMatch(line, /upload_idl/);
});

test('canonical content the read-only report calls unrecognized is never overwritten; a program IDL still is', async () => {
  const { uploadIdl, compress, idlAddress, PROGRAM_METADATA } = await idlModule;
  const idl = idlOf('release');
  const canonical = idlAddress(program, 'canonical');
  // A mutable canonical metadata account of this program holding `content` under the header `values`.
  const holding = (content, values = [1, 2, 1, 0], delegate = null) => {
    const data = Buffer.concat([Buffer.alloc(96), content]);
    data[0] = 2;
    program.toBuffer().copy(data, 1);
    if (delegate) delegate.toBuffer().copy(data, 33);
    data[65] = 1;
    data[66] = 1;
    data.write('idl', 67);
    Buffer.from(values).copy(data, 83);
    data.writeUInt32LE(content.length, 87);
    return { owner: PROGRAM_METADATA, data, lamports: 1_000 + data.length };
  };
  for (const account of [holding(compress(Buffer.from('{"a":1}'))), holding(compress(Buffer.from('not json'))),
    holding(Buffer.from('x'), [9, 0, 1, 0]), holding(Buffer.from('truncated zlib')),
    holding(compress(Buffer.from('{"a":1}')), [1, 2, 1, 0], other)]) {
    const state = await chain();
    state.put(canonical, account);
    const before = Buffer.from(account.data);
    await assert.rejects(uploadIdl(state.options(idl, {
      rent: async () => assert.fail('funded'), send: async () => assert.fail('signed'),
    })), /cannot read as a program IDL; inspect it before publishing/);
    assert.deepEqual(state.canonical().data, before);
    assert.equal(state.scratch(), undefined);
  }

  // Another program IDL under a delegated authority: the delegate is removed first, then the account is read again and
  // replaced through the scratch buffer. set_data keeps an authority, so it must already be gone.
  const state = await chain();
  state.put(canonical, holding(compress(idlOf('older')), [1, 2, 1, 0], other));
  const send = state.options(idl).send;
  const options = state.options(idl, { send: async ixs => {
    if (ixs.some(ix => ix.programId.equals(PROGRAM_METADATA) && ix.data[0] === 3)) {
      assert.ok(state.canonical().data.subarray(33, 65).every(byte => byte === 0), 'delegate removed before set_data');
    }
    return send(ixs);
  } });
  assert.equal(await uploadIdl(options), 'uploaded');
  assert.deepEqual(state.sent.slice(0, 3), ['recheck', 'remove-authority', 'allocate scratch']);
  assert.ok(state.sent.indexOf('set-data') > state.sent.indexOf('remove-authority'));
  assert.deepEqual(stored(state.canonical()), idl);
  assert.ok(state.canonical().data.subarray(33, 65).every(byte => byte === 0));
  assert.equal(state.scratch(), undefined);
});

test('the IDL signer is checked in order: Program Metadata, then the upgrade-authority key, then the release', async () => {
  const { idlSigner } = await import('../.github/scripts/svm-verify-kitchen.mjs');
  const { LOADER } = await import('../.github/scripts/svm-kitchen-instructions.mjs');
  const steps = [];
  const connection = executable => ({ getAccountInfo: async () => {
    steps.push('metadata');
    return executable ? { executable: true, owner: LOADER } : null;
  } });
  const key = fails => () => {
    steps.push('key');
    if (fails) throw new Error('not the upgrade authority');
    return 'signer';
  };
  const release = fails => () => {
    steps.push('release');
    if (fails) throw new Error('release changed');
  };
  assert.equal(await idlSigner(connection(true), 'solana-devnet', authority, release(false), key(false)), 'signer');
  assert.deepEqual(steps.splice(0), ['metadata', 'key', 'release']);
  await assert.rejects(idlSigner(connection(false), 'solana-testnet', authority, release(false), key(false)), /not deployed on solana-testnet/);
  assert.deepEqual(steps.splice(0), ['metadata']);
  await assert.rejects(idlSigner(connection(true), 'solana-mainnet', authority, release(false), key(true)), /upgrade authority/);
  assert.deepEqual(steps.splice(0), ['metadata', 'key']);
  await assert.rejects(idlSigner(connection(true), 'solana-mainnet', authority, release(true), key(false)), /release changed/);
  assert.deepEqual(steps.splice(0), ['metadata', 'key', 'release']);
});
