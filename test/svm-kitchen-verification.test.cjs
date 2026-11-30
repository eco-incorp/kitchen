const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { load } = require('js-yaml');
const { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } = require('@solana/web3.js');
const idl = require('./fixtures/kitchen-fee-idl.json');

const root = join(__dirname, '..');
const verifier = import('../.github/scripts/svm-verify-kitchen.mjs');
const instructions = import('../.github/scripts/svm-kitchen-instructions.mjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const authority = Keypair.fromSeed(Buffer.alloc(32, 8)).publicKey;
const program = new PublicKey(idl.address);
const commit = 'c'.repeat(40);
const image = `solanafoundation/solana-verifiable-build@sha256:${'f'.repeat(64)}`;
const genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const elf = Buffer.from([127, 69, 76, 70, 3, 0, 9]);
const artifact = { idl, image: elf, idlSha256: 'a'.repeat(64), soSha256: hash(elf) };
const build = { program, authority, commit, image, deployedSlot: 77 };

const u32 = value => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};
const borshString = value => Buffer.concat([u32(Buffer.byteLength(value)), Buffer.from(value)]);

async function buildParams({ args, repo, slot = 77n, revision = commit } = {}) {
  const { pdaArgs, REPO_URL } = await verifier;
  const list = args ?? pdaArgs(image);
  const deployed = Buffer.alloc(8);
  deployed.writeBigUInt64LE(slot);
  return Buffer.concat([borshString('0.5.2'), borshString(repo ?? REPO_URL), borshString(revision), u32(list.length),
    ...list.map(borshString), deployed]);
}

async function pdaTransaction({ variant = 'initialize', payer = authority, extra = [], price = 100_000, sign = authority, ...params } = {}) {
  const { OTTER_VERIFY, PDA_WRITE, verificationPda } = await verifier;
  const discriminator = PDA_WRITE[variant] ?? Buffer.from([98, 165, 201, 177, 108, 65, 206, 96]);
  const write = new TransactionInstruction({ programId: OTTER_VERIFY, data: Buffer.concat([discriminator, await buildParams(params)]), keys: [
    { pubkey: verificationPda(program, sign), isSigner: false, isWritable: true },
    { pubkey: sign, isSigner: true, isWritable: false },
    { pubkey: program, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ] });
  const tx = new Transaction({ feePayer: payer, recentBlockhash: '11111111111111111111111111111111' })
    .add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }), write, ...extra);
  return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64');
}

test('accepts only a priority fee and one pinned Initialize or Update naming this release, recipe and slot', async () => {
  const { checkPdaTransaction } = await verifier;
  assert.equal(checkPdaTransaction(await pdaTransaction(), { ...build, exists: false }).instructions.length, 2);
  assert.equal(checkPdaTransaction(await pdaTransaction({ variant: 'update' }), { ...build, exists: true }).instructions.length, 2);

  const other = Keypair.generate().publicKey;
  for (const [variant, error, exists = false] of [
    [{ variant: 'update' }, /single otter-verify PDA write/],
    [{}, /single otter-verify PDA write/, true],
    [{ variant: 'close' }, /single otter-verify PDA write/],
    [{ args: ['--mount-path', 'svm', '--library-name', 'kitchen', '--base-image', image, '--', '--workspace'] }, /exact release source/],
    [{ args: ['--workspace-path', 'svm', '--library-name', 'kitchen', '--base-image', image] }, /exact release source/],
    [{ repo: 'https://github.com/example/kitchen' }, /exact release source/],
    [{ slot: 78n }, /exact release source/],
    [{ price: 1 }, /single otter-verify PDA write/],
    [{ payer: other, sign: other }, /single otter-verify PDA write/],
    [{ extra: [SystemProgram.transfer({ fromPubkey: authority, toPubkey: other, lamports: 1 })] }, /single otter-verify PDA write/],
  ]) {
    await assert.rejects(pdaTransaction(variant).then(encoded => checkPdaTransaction(encoded, { ...build, exists })), error);
  }
});

// A finalized otter-verify BuildParams account, sized exactly as the program allocates it.
async function buildAccount({ signer = authority, recorded = program, discriminator, bump, trailing = Buffer.alloc(0), owner, ...params } = {}) {
  const { BUILD_PARAMS_ACCOUNT, OTTER_VERIFY } = await verifier;
  const [, derived] = PublicKey.findProgramAddressSync([Buffer.from('otter_verify'), signer.toBuffer(), program.toBuffer()], OTTER_VERIFY);
  return { owner: owner ?? OTTER_VERIFY, data: Buffer.concat([discriminator ?? BUILD_PARAMS_ACCOUNT, recorded.toBuffer(),
    signer.toBuffer(), await buildParams(params), Buffer.of(bump ?? derived), trailing]) };
}

test('classifies the finalized PDA as absent, current or stale, and refuses any other identity', async () => {
  const { BUILD_PARAMS_ACCOUNT, OTTER_VERIFY, pdaState } = await verifier;
  // Anchor's `account:BuildParams` discriminator, as found on public mainnet verification PDAs.
  assert.equal(BUILD_PARAMS_ACCOUNT.toString('hex'), 'ce65c2888771730c');
  assert.equal(pdaState(null, build), 'absent');
  assert.equal(pdaState(await buildAccount(), build), 'current');
  for (const change of [{ revision: 'd'.repeat(40) }, { slot: 78n }, { repo: 'https://github.com/example/kitchen' },
    { args: ['--mount-path', 'svm', '--library-name', 'kitchen', '--base-image', image, '--', '--workspace'] }]) {
    assert.equal(pdaState(await buildAccount(change), build), 'stale');
  }
  const [, derived] = PublicKey.findProgramAddressSync([Buffer.from('otter_verify'), authority.toBuffer(), program.toBuffer()], OTTER_VERIFY);
  for (const [change, error] of [
    [{ owner: SystemProgram.programId }, /not owned by otter-verify/],
    [{ discriminator: Buffer.alloc(8, 9) }, /not an otter-verify build account/],
    [{ bump: (derived + 1) % 256 }, /does not belong/],
    [{ signer: Keypair.generate().publicKey }, /does not belong/],
    [{ recorded: Keypair.generate().publicKey }, /does not belong/],
    [{ trailing: Buffer.alloc(1) }, /unexpected/],
  ]) {
    await assert.rejects(buildAccount(change).then(account => pdaState(account, build)), error);
  }
});

test('submits once, reuses an exact PDA on retry, rechecks before signing and queueing, and confirms only from a fresh status read', async () => {
  const { REPO_URL, submitVerification } = await verifier;
  const target = { authority: authority.toBase58(), commit, executableHash: 'e'.repeat(64) };
  const verified = [{ signer: target.authority, is_verified: true, on_chain_hash: target.executableHash,
    executable_hash: target.executableHash, repo_url: REPO_URL, commit, is_closed: false }];
  const exact = await buildAccount();
  const stale = await buildAccount({ revision: 'd'.repeat(40) });
  const moved = () => { throw new Error('Kitchen ProgramData, upgrade authority or record changed since the preflight'); };
  const scenario = ({ statuses, pda = null, written = exact, exported = pdaTransaction(), recheck = [] }) => {
    const calls = [];
    let account = pda;
    const step = (name, value) => async (...args) => { calls.push(name); return typeof value === 'function' ? value(...args) : value; };
    return { calls, run: () => submitVerification({ build, target, report: () => {},
      readStatus: step('status', () => {
        const next = statuses.shift();
        if (next instanceof Error) throw next;
        return next;
      }),
      readPda: step('pda', () => account),
      exportTransaction: step('export', () => exported),
      // Each recheck takes the next scripted outcome: nothing for a current snapshot, or a throw for a stale one.
      recheck: step('recheck', () => recheck.shift()?.()),
      sign: step('sign', () => { account = written; return 'signature'; }),
      queueJob: step('job', '00000000-0000-0000-0000-000000000000'),
    }) };
  };
  const written = ['status', 'pda', 'export', 'recheck', 'sign', 'pda', 'recheck', 'job', 'status'];

  const fresh = scenario({ statuses: [[], verified] });
  assert.equal(await fresh.run(), 'verified');
  assert.deepEqual(fresh.calls, written);

  const retry = scenario({ statuses: [[], verified], pda: exact });
  assert.equal(await retry.run(), 'verified');
  assert.deepEqual(retry.calls, ['status', 'pda', 'recheck', 'job', 'status']);

  const done = scenario({ statuses: [verified] });
  assert.equal(await done.run(), 'already-verified');
  assert.deepEqual(done.calls, ['status']);

  const update = scenario({ statuses: [[], verified], pda: stale, exported: pdaTransaction({ variant: 'update' }) });
  assert.equal(await update.run(), 'verified');
  assert.deepEqual(update.calls, written);

  for (const [failure, error, calls] of [
    [{ statuses: [new Error('OtterSec status unavailable (HTTP 503)')] }, /unavailable/, ['status']],
    [{ statuses: [[verified[0], verified[0]]] }, /several entries/, ['status']],
    [{ statuses: [[{ ...verified[0], is_closed: undefined }]] }, /malformed entry/, ['status']],
    [{ statuses: [[]], pda: stale }, /single otter-verify PDA write/, ['status', 'pda', 'export']],
    [{ statuses: [[]], pda: await buildAccount({ signer: Keypair.generate().publicKey }) }, /does not belong/, ['status', 'pda']],
    [{ statuses: [[]], pda: await buildAccount({ owner: SystemProgram.programId }) }, /not owned/, ['status', 'pda']],
    [{ statuses: [[]], recheck: [moved] }, /changed since the preflight/, ['status', 'pda', 'export', 'recheck']],
    [{ statuses: [[]], pda: exact, recheck: [moved] }, /changed since the preflight/, ['status', 'pda', 'recheck']],
    [{ statuses: [[]], recheck: [() => {}, moved] }, /changed since the preflight/, written.slice(0, 7)],
    [{ statuses: [[]], written: stale }, /does not record this build/, written.slice(0, 6)],
    [{ statuses: [[]], written: await buildAccount({ recorded: Keypair.generate().publicKey }) }, /does not belong/, written.slice(0, 6)],
    [{ statuses: [[], []] }, /not confirmed/, written],
  ]) {
    const failed = scenario(failure);
    await assert.rejects(failed.run(), error);
    assert.deepEqual(failed.calls, calls);
  }
});

test('reports confirmed only for one well-formed authority entry binding repository, commit and both hashes', async () => {
  const { explorerState, readExplorer, REPO_URL } = await verifier;
  const target = { authority: authority.toBase58(), commit, executableHash: 'e'.repeat(64) };
  // The shape /status-all returns, including fields this check ignores; rows without a commit report "None".
  const entry = { signer: target.authority, is_verified: true, on_chain_hash: target.executableHash,
    executable_hash: target.executableHash, repo_url: `${REPO_URL}/tree/${commit}`, commit,
    last_verified_at: '2026-11-30T00:00:00', is_frozen: false, is_closed: false };
  const other = { ...entry, signer: Keypair.generate().publicKey.toBase58(), commit: 'None' };
  // Historical rows can have no signer; they are well formed but never stand for the authority.
  const historical = { ...entry, signer: null, commit: 'None' };
  assert.equal(explorerState([historical, other, entry], target), 'verified');
  assert.equal(explorerState([{ ...entry, repo_url: REPO_URL }], target), 'verified');
  for (const change of [{ commit: 'd'.repeat(40) }, { commit: 'None' }, { executable_hash: '0'.repeat(64) },
    { on_chain_hash: '0'.repeat(64) }, { repo_url: 'https://github.com/example/kitchen' }]) {
    assert.equal(explorerState([{ ...entry, ...change }], target), 'other-build');
  }
  const { is_closed: _closed, ...unknownClosure } = entry;
  for (const entries of [[{ ...entry, is_verified: false }], [{ ...entry, is_closed: true }], [other],
    [historical], [{ ...historical, commit }], []]) {
    assert.equal(explorerState(entries, target), 'unverified');
  }
  for (const entries of [[null], ['row'], [{ ...entry, is_verified: 'true' }], [{ ...entry, commit: null }],
    [{ ...entry, executable_hash: undefined }], [{ ...other, signer: 7 }, entry], [{ ...other, signer: '' }, entry],
    [{ ...other, signer: 'not-a-key' }, entry], [{ ...other, signer: undefined }, entry], [{ ...entry, is_closed: 'false' }],
    [unknownClosure], [{ ...historical, is_closed: undefined }, entry]]) {
    assert.throws(() => explorerState(entries, target), /malformed entry/);
  }
  assert.throws(() => explorerState([entry, { ...entry, commit: 'None' }], target), /several entries/);

  const reply = (status, body) => async url => {
    assert.equal(url, `https://verify.osec.io/status-all/${program.toBase58()}`);
    return { status, json: async () => (typeof body === 'string' ? JSON.parse(body) : body) };
  };
  assert.deepEqual(await readExplorer(program.toBase58(), reply(200, [])), []);
  await assert.rejects(readExplorer(program.toBase58(), reply(404, [])), /unavailable \(HTTP 404\)/);
  await assert.rejects(readExplorer(program.toBase58(), reply(502, [])), /unavailable \(HTTP 502\)/);
  await assert.rejects(readExplorer(program.toBase58(), reply(200, '<html>')), /not JSON/);
  await assert.rejects(readExplorer(program.toBase58(), reply(200, { status: 'ok' })), /unexpected shape/);
});

test('requires a Kitchen-only record naming this release, cluster, program and authority', async () => {
  const { checkRecord } = await verifier;
  const { feeAccounts } = await instructions;
  const accounts = feeAccounts(idl, authority);
  const record = { package: 'kitchen-svm', program: 'kitchen', version: '1.1.0', cluster: 'solana-mainnet', genesisHash: genesis,
    programId: idl.address, idl: 'kitchen-idl.json', idlSha256: artifact.idlSha256, soSha256: artifact.soSha256, maxLen: 400000,
    upgradeAuthority: authority.toBase58(), smokeTested: true, kitchenProgramDataAddress: accounts.program_data.toBase58(),
    slot: 1, feeConfig: accounts.fee_config.toBase58(), executionFeeLamports: '85672', deploymentSignature: 'x' };
  const context = { version: '1.1.0', cluster: 'solana-mainnet', genesis, artifact };
  const bytes = value => Buffer.from(JSON.stringify(value));
  const checked = checkRecord(bytes(record), context);
  assert.ok(checked.authority.equals(authority));
  assert.deepEqual([checked.slot, checked.maxLen, checked.deploymentSignature], [1, 400000, 'x']);
  assert.throws(() => checkRecord(bytes({ ...record, rpc: 'https://example.invalid' }), context), /Kitchen-only/);
  assert.throws(() => checkRecord(Buffer.from('{'), context), /Kitchen-only/);
  for (const change of [{ version: '1.0.0' }, { cluster: 'solana-devnet' }, { genesisHash: 'x' }, { soSha256: '0'.repeat(64) },
    { smokeTested: false }, { feeConfig: authority.toBase58() }, { slot: 0 }, { maxLen: '400000' }]) {
    assert.throws(() => checkRecord(bytes({ ...record, ...change }), context), /does not match/);
  }
  assert.throws(() => checkRecord(bytes({ ...record, upgradeAuthority: 'not-a-key' }), context), /invalid upgrade authority/);
});

test('requires exact deployed bytes, the record slot, capacity and loader signature, and a byte-identical rebuild', async () => {
  const { checkRebuilt, deployedKitchen, releaseRecipe } = await verifier;
  const { feeAccounts, LOADER, uint } = await instructions;
  const accounts = { ...feeAccounts(idl, authority), authority };
  const account = (owner, executable, data) => ({ owner, executable, data });
  const programAccount = account(LOADER, true, Buffer.concat([uint(2, 4), accounts.program_data.toBuffer()]));
  const programData = (bytes, signer = authority) =>
    account(LOADER, false, Buffer.concat([uint(3, 4), uint(55, 8), Buffer.of(1), signer.toBuffer(), bytes, Buffer.alloc(16)]));
  const loader = { programIdIndex: 3, accountKeyIndexes: [1, 2, 4, 4, 4, 4, 0], data: uint(3, 4) };
  const message = { compiledInstructions: [loader], isAccountSigner: index => index === 0,
    staticAccountKeys: [authority, accounts.program_data, accounts.kitchen_program, LOADER, SystemProgram.programId] };
  const connection = (data, { cluster = genesis, signatureSlot = 55, seen = true, statusError } = {}) => ({
    getGenesisHash: async () => cluster,
    getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 90 }, value: [programAccount, data, null] }),
    getSignatureStatuses: async () => {
      if (statusError) throw statusError;
      return { value: [seen ? { slot: signatureSlot, err: null, confirmationStatus: 'finalized' } : null] };
    },
    getTransaction: async () => ({ slot: signatureSlot, meta: { err: null }, transaction: { message } }),
  });
  const record = { authority, accounts, slot: 55, maxLen: elf.length + 16, deploymentSignature: '1'.repeat(64) };
  const deployed = await deployedKitchen(connection(programData(elf)), genesis, artifact, record);
  assert.deepEqual(deployed, { slot: 90, programSlot: 55, executableHash: hash(elf), loaderSignature: 'confirmed' });
  await assert.rejects(deployedKitchen(connection(programData(Buffer.from([127, 69, 76, 70, 3, 0, 8]))), genesis, artifact, record),
    /not the released executable \(upgrade\)/);
  await assert.rejects(deployedKitchen(connection(programData(elf, Keypair.generate().publicKey)), genesis, artifact, record),
    /upgrade authority/);
  await assert.rejects(deployedKitchen(connection(programData(elf), { cluster: 'other' }), genesis, artifact, record), /genesis/);
  await assert.rejects(deployedKitchen(connection(programData(elf)), genesis, artifact, { ...record, slot: 54 }), /slot or capacity/);
  await assert.rejects(deployedKitchen(connection(programData(elf)), genesis, artifact, { ...record, maxLen: 1 }), /slot or capacity/);
  await assert.rejects(deployedKitchen(connection(programData(elf), { signatureSlot: 56 }), genesis, artifact, record),
    /exact finalized loader signature/);
  // An endpoint without transaction history leaves the signature unconfirmed, never confirmed; the byte checks still
  // apply, a transaction it does return must match, and an endpoint with history that lacks it fails.
  assert.deepEqual(await deployedKitchen(connection(programData(elf), { seen: false }), genesis, artifact, record, false),
    { slot: 90, programSlot: 55, executableHash: hash(elf), loaderSignature: 'unconfirmed' });
  await assert.rejects(deployedKitchen(connection(programData(Buffer.from([127, 69, 76, 70, 3, 0, 8])), { seen: false }), genesis,
    artifact, record, false), /not the released executable/);
  await assert.rejects(deployedKitchen(connection(programData(elf), { signatureSlot: 56 }), genesis, artifact, record, false),
    /exact finalized loader signature/);
  await assert.rejects(deployedKitchen(connection(programData(elf), { seen: false }), genesis, artifact, record),
    /not freshly finalized/);
  // Agave's documented history-unavailable error counts as no status, only where history is not expected. Any other
  // error, and that error from an endpoint expected to keep history, fails.
  const rpcError = code => Object.assign(new Error(`failed to get signature status: ${code}`), { code });
  assert.equal((await deployedKitchen(connection(programData(elf), { statusError: rpcError(-32011) }), genesis, artifact, record,
    false)).loaderSignature, 'unconfirmed');
  for (const statusError of [rpcError(-32005), new Error('socket hang up')]) {
    await assert.rejects(deployedKitchen(connection(programData(elf), { statusError }), genesis, artifact, record, false),
      new RegExp(statusError.message));
  }
  await assert.rejects(deployedKitchen(connection(programData(elf), { statusError: rpcError(-32011) }), genesis, artifact, record),
    /-32011/);
  // One signature asked, so exactly one entry: an empty, longer or undefined reply is broken, not "unconfirmed".
  const reply = value => ({ ...connection(programData(elf)), getSignatureStatuses: async () => ({ value }) });
  for (const value of [[], [null, null], [undefined], undefined]) {
    await assert.rejects(deployedKitchen(reply(value), genesis, artifact, record, false), /Malformed signature status reply/);
  }
  assert.equal((await deployedKitchen(reply([null]), genesis, artifact, record, false)).loaderSignature, 'unconfirmed');

  checkRebuilt(Buffer.from(elf), artifact);
  assert.throws(() => checkRebuilt(Buffer.concat([elf, Buffer.of(0)]), artifact), /differs from the released kitchen\.so/);

  const recipe = { image, solanaVerify: '0.5.2', mountPath: 'svm', executableHash: 'e'.repeat(64) };
  assert.equal(releaseRecipe({ toolchain: { verifiableBuild: recipe } }), recipe);
  for (const change of [{ solanaVerify: '0.5.1' }, { mountPath: '.' }, { image: 'solanafoundation/solana-verifiable-build:latest' }]) {
    assert.throws(() => releaseRecipe({ toolchain: { verifiableBuild: { ...recipe, ...change } } }), /workspace build of svm/);
  }
});

test('the IDL upload signs only for a Kitchen holding exactly the released bytes, and needs no record', async () => {
  const { installRecheck, releasedInstall } = await verifier;
  const { feeAccounts, LOADER, uint } = await instructions;
  const programDataKey = feeAccounts(idl, authority).program_data;
  const programAccount = { owner: LOADER, executable: true, data: Buffer.concat([uint(2, 4), programDataKey.toBuffer()]) };
  const programData = (bytes, signer = authority) => ({ owner: LOADER, executable: false, data: Buffer.concat([uint(3, 4),
    uint(55, 8), signer ? Buffer.concat([Buffer.of(1), signer.toBuffer()]) : Buffer.alloc(33), bytes, Buffer.alloc(16)]) });
  const connection = (values, cluster = genesis) => ({ getGenesisHash: async () => cluster,
    getMultipleAccountsInfo: async (keys, options) => {
      assert.deepEqual([keys, options], [[program, programDataKey], { commitment: 'finalized' }]);
      return values;
    } });
  assert.deepEqual(await releasedInstall(connection([programAccount, programData(elf)]), genesis, artifact),
    { program, programData: programDataKey, authority });
  await assert.rejects(releasedInstall(connection([programAccount, programData(Buffer.from([127, 69, 76, 70, 3, 0, 8]))]),
    genesis, artifact), /not the released executable \(upgrade\)/);
  await assert.rejects(releasedInstall(connection([programAccount, programData(elf, null)]), genesis, artifact),
    /not deployed with an upgrade authority/);
  await assert.rejects(releasedInstall(connection([null, null]), genesis, artifact), /not deployed with an upgrade authority/);
  await assert.rejects(releasedInstall(connection([programAccount, programData(elf)], 'other'), genesis, artifact), /genesis/);

  // The recheck binds to the identity verified before the upload: the release, the exact executable and the authority.
  const installed = await releasedInstall(connection([programAccount, programData(elf)]), genesis, artifact);
  const recheck = (values, release = () => {}) => installRecheck(connection(values), genesis, artifact, installed, release)();
  await recheck([programAccount, programData(elf)]);
  await assert.rejects(recheck([programAccount, programData(elf, Keypair.generate().publicKey)]), /upgrade authority changed/);
  await assert.rejects(recheck([programAccount, programData(Buffer.from([127, 69, 76, 70, 3, 0, 8]))]),
    /not the released executable \(upgrade\)/);
  await assert.rejects(recheck([programAccount, programData(elf)], () => { throw new Error('release asset changed'); }),
    /release asset changed/);
});

test('only a read-only testnet preflight falls back once to a same-genesis endpoint without history', async () => {
  const { clusterConnection, TESTNET_FALLBACK_RPC } = await verifier;
  const chains = JSON.parse(readFileSync(join(root, '.github/chains.json'), 'utf8')).svm;
  const calls = [];
  const connect = answers => url => {
    calls.push(url);
    return { getGenesisHash: async () => { if (answers[url] instanceof Error) throw answers[url]; return answers[url]; } };
  };
  const route = async (cluster, answers, readOnly = true) => {
    calls.length = 0;
    const { endpoint, history } = await clusterConnection({ cluster, chain: chains[cluster] },
      { readOnly, connect: connect(answers), apiKey: 'key' });
    return { endpoint, history, calls: [...calls] };
  };
  for (const cluster of ['solana-mainnet', 'solana-devnet']) {
    assert.deepEqual(await route(cluster, {}),
      { endpoint: 'Alchemy', history: true, calls: [`https://${chains[cluster].alchemy}.g.alchemy.com/v2/key`] });
  }
  const { publicRpc: official, genesis: testnet } = chains['solana-testnet'];
  const down = new Error('503 Service Unavailable');
  assert.deepEqual(await route('solana-testnet', { [official]: testnet }), { endpoint: official, history: true, calls: [official] });
  assert.deepEqual(await route('solana-testnet', { [official]: down, [TESTNET_FALLBACK_RPC]: testnet }),
    { endpoint: TESTNET_FALLBACK_RPC, history: false, calls: [official, TESTNET_FALLBACK_RPC] });
  // Anything that may sign keeps the configured provider: no probe and no fallback, even with it down.
  assert.deepEqual(await route('solana-testnet', { [official]: down, [TESTNET_FALLBACK_RPC]: testnet }, false),
    { endpoint: official, history: true, calls: [official] });
  // Another cluster's genesis is an identity failure, never skipped; with both endpoints down the run fails.
  await assert.rejects(route('solana-testnet', { [official]: genesis }), /does not serve solana-testnet: unexpected genesis/);
  await assert.rejects(route('solana-testnet', { [official]: down, [TESTNET_FALLBACK_RPC]: genesis }), /does not serve/);
  await assert.rejects(route('solana-testnet', { [official]: down, [TESTNET_FALLBACK_RPC]: down }),
    /No solana-testnet RPC answered: .*503.*503/);
});

test('each cluster reports its own explorer registry, and an unreachable one is unknown, not unverified', async () => {
  const { explorerReport, REPO_URL } = await verifier;
  const id = program.toBase58();
  const target = { authority: authority.toBase58(), commit, executableHash: 'e'.repeat(64) };
  const entry = { signer: target.authority, is_verified: true, is_closed: false, on_chain_hash: target.executableHash,
    executable_hash: target.executableHash, repo_url: REPO_URL, commit };
  const requested = [];
  const answer = body => async url => {
    requested.push(url);
    return { status: 200, json: async () => body };
  };
  assert.equal(await explorerReport('solana-mainnet', id, target, answer([entry])), 'OtterSec reports this exact build verified');
  assert.equal(await explorerReport('solana-devnet', id, target, answer([])), 'Not explorer-verified on solana-devnet for this exact build');
  assert.deepEqual(requested, [`https://verify.osec.io/status-all/${id}`, `https://verify-devnet.osec.io/status-all/${id}`]);
  assert.equal(await explorerReport('solana-devnet', id, target, async () => { throw new TypeError('fetch failed'); }),
    'Explorer state unknown (OtterSec\'s solana-devnet registry): fetch failed');
  assert.match(await explorerReport('solana-testnet', id, target, async () => assert.fail('requested')),
    /^Explorer: no hosted verified-build registry for solana-testnet/);
});

test('an old or unknown snapshot time is flagged as possibly stalled, on any cluster', async () => {
  const { snapshotTime } = await verifier;
  const now = Date.parse('2026-11-30T17:30:00Z');
  const at = time => ({ getBlockTime: async slot => {
    assert.equal(slot, 470864758);
    if (time instanceof Error) throw time;
    return time;
  } });
  assert.deepEqual(await snapshotTime(at(now / 1000 - 60), 470864758, now), { readAt: '2026-11-30T17:29:00.000Z', stale: null });
  const frozen = await snapshotTime(at(Date.parse('2026-11-30T13:00:01Z') / 1000), 470864758, now);
  assert.equal(frozen.readAt, '2026-11-30T13:00:01.000Z');
  assert.match(frozen.stale, /^Snapshot is 270 min old: the RPC endpoint or the cluster may be stalled/);
  for (const time of [null, new Error('503')]) {
    assert.deepEqual(await snapshotTime(at(time), 470864758, now),
      { readAt: 'time unknown', stale: 'Snapshot time unknown: the match above is unconfirmed as current' });
  }
});

test('Verify SVM Kitchen rebuilds both recipes, keeps only kitchen.so and removes the root-owned tree', () => {
  const { name, on, jobs } = load(readFileSync(join(root, '.github/workflows/verify-kitchen-svm.yml'), 'utf8'));
  assert.equal(name, 'Verify SVM Kitchen');
  assert.deepEqual(on.workflow_dispatch.inputs.cluster.options,
    Object.keys(JSON.parse(readFileSync(join(root, '.github/chains.json'), 'utf8')).svm));
  assert.equal(jobs.preflight.environment, undefined);
  // The submit step rechecks the release on GitHub right before signing, with the job's read-only token.
  const submit = jobs.submit.steps.find(step => step.run === 'node .github/scripts/svm-verify-kitchen.mjs submit');
  assert.equal(submit.env.GH_TOKEN, '${{ github.token }}');
  assert.deepEqual(jobs.submit.permissions, { actions: 'read', contents: 'read' });

  const guard = jobs.preflight.steps[0];
  const refuse = (cluster, priv) => spawnSync('bash', ['-c', guard.run], { env: { CLUSTER: cluster, PRIVATE: priv } }).status;
  assert.equal(refuse('solana-mainnet', 'false'), 0);
  assert.notEqual(refuse('solana-devnet', 'false'), 0);
  assert.notEqual(refuse('solana-mainnet', 'true'), 0);

  const rebuild = jobs.preflight.steps.find(step => step.name === 'Rebuild the tagged source with the release recipe');
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-svm-verify-'));
  try {
    const source = join(dir, 'release-source');
    mkdirSync(join(source, 'svm'), { recursive: true });
    writeFileSync(join(source, 'svm/Cargo.toml'), '[workspace]\n');
    writeFileSync(join(source, 'README.md'), 'Kitchen\n');
    const git = (...args) => spawnSync('git', ['-C', source, ...args], { encoding: 'utf8' });
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'svm');
    const head = git('rev-parse', 'HEAD').stdout.trim();
    const bin = join(dir, 'bin');
    const temp = join(dir, 'runner-temp');
    mkdirSync(bin);
    // Stand-ins: the build logs its arguments, writes a keypair beside the program, and writes bytes that differ when
    // the library is selected without --workspace. sudo logs its arguments and runs them.
    writeFileSync(join(bin, 'solana-verify'), `#!/bin/bash
echo "$*" >> "${join(dir, 'calls')}"
workspace=$2
while [[ $# -gt 0 ]]; do [[ $1 == --workspace-path ]] && workspace=$2; shift; done
args="$(cat "${join(dir, 'calls')}" | tail -1)"
test -s "$workspace/Cargo.toml"
mkdir -p "$workspace/target/deploy"
echo '[1]' > "$workspace/target/deploy/kitchen-keypair.json"
if [[ "$args" == *--library-name* && " $args " != *" --workspace "* ]]; then printf lib; else printf ws; fi > "$workspace/target/deploy/kitchen.so"
[[ -z "$FAIL_BUILD" ]]
`);
    writeFileSync(join(bin, 'sudo'), `#!/bin/bash\necho "$*" >> "${join(dir, 'sudo')}"\nexec "$@"\n`);
    for (const tool of ['solana-verify', 'sudo']) chmodSync(join(bin, tool), 0o755);
    const run = (submit, env = {}, prefix = '') => {
      rmSync(temp, { recursive: true, force: true });
      mkdirSync(temp);
      for (const log of ['calls', 'sudo']) rmSync(join(dir, log), { force: true });
      return spawnSync('bash', ['-e', '-c', prefix + rebuild.run], { cwd: dir, encoding: 'utf8',
        env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: temp, RELEASE_COMMIT: head, VERIFY_IMAGE: image, SUBMIT: submit, ...env } });
    };
    const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map(line => line.split(' ').slice(2).join(' '));
    const tree = join(temp, 'kitchen-verifiable');
    const onlyBoundedCleanup = () => readFileSync(join(dir, 'sudo'), 'utf8').trim().split('\n')
      .forEach(line => assert.equal(line, `rm -rf -- ${tree}`));

    assert.equal(run('false').status, 0);
    assert.deepEqual(calls(), [`--base-image ${image}`]);
    assert.deepEqual(readdirSync(temp), ['kitchen-rebuilt.so']);
    assert.equal(readFileSync(join(temp, 'kitchen-rebuilt.so'), 'utf8'), 'ws');
    onlyBoundedCleanup();

    assert.equal(run('true').status, 0);
    assert.deepEqual(calls(), [`--base-image ${image}`,
      `--base-image ${image} --workspace-path ${tree}/svm --library-name kitchen -- --workspace`]);
    assert.deepEqual(readdirSync(temp).sort(), ['kitchen-explorer.so', 'kitchen-rebuilt.so']);
    onlyBoundedCleanup();

    // Had the explorer recipe dropped --workspace, its bytes would differ and the preflight would stop.
    const dropped = 'solana-verify() { if [[ "$*" == *--workspace ]]; then set -- "${@:1:$#-2}"; fi; command solana-verify "$@"; }\n';
    assert.notEqual(run('true', {}, dropped).status, 0);
    assert.equal(existsSync(tree), false);
    // A failed build still removes the generated tree and leaves no output.
    assert.notEqual(run('false', { FAIL_BUILD: '1' }).status, 0);
    assert.deepEqual(readdirSync(temp), []);
    onlyBoundedCleanup();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('submission refuses another cluster and a missing preflight binding before any network read', () => {
  const script = join(root, '.github/scripts/svm-verify-kitchen.mjs');
  const run = env => spawnSync(process.execPath, [script, 'submit'], { encoding: 'utf8',
    env: { PATH: process.env.PATH, VERSION: '1.1.0', RELEASE_DIR: 'unused', ...env } });
  assert.match(run({ CLUSTER: 'solana-devnet' }).stderr, /mainnet-only/);
  assert.match(run({ CLUSTER: 'solana-mainnet' }).stderr, /EXPECTED_VERIFICATION_BINDING/);
  assert.match(run({ CLUSTER: 'solana-moonnet' }).stderr, /Unknown Solana cluster/);
});

// The subset of GitHub Actions expressions the Verify SVM Kitchen job conditions use: literals, dotted context paths,
// !, ==, !=, &&, || and parentheses, and the status functions. A condition with no status function gets the implicit
// success() of its needs, as on GitHub.
function evaluate(expression, context) {
  const tokens = expression.match(/\s*(&&|\|\||==|!=|!|\(|\)|,|'[^']*'|[A-Za-z_][\w.-]*)/g).map(token => token.trim());
  assert.equal(tokens.join(''), expression.replace(/\s+/g, ''), 'unparsed expression text');
  let at = 0;
  const peek = () => tokens[at];
  const take = expected => {
    const token = tokens[at++];
    if (expected !== undefined) assert.equal(token, expected);
    return token;
  };
  const primary = () => {
    const token = take();
    if (token === '!') return !primary();
    if (token === '(') {
      const value = or();
      take(')');
      return value;
    }
    if (token.startsWith('\'')) return token.slice(1, -1);
    if (token === 'true' || token === 'false') return token === 'true';
    if (peek() === '(') {
      take('(');
      take(')');
      assert.ok(Object.hasOwn(context.status, token), `unexpected function ${token}`);
      return context.status[token]();
    }
    return token.split('.').reduce((value, key) => value?.[key], context) ?? null;
  };
  const comparison = () => {
    const left = primary();
    if (peek() !== '==' && peek() !== '!=') return left;
    return take() === '==' ? left === primary() : left !== primary();
  };
  const and = () => {
    let value = comparison();
    while (peek() === '&&') {
      take();
      value = comparison() && value;
    }
    return value;
  };
  const or = () => {
    let value = and();
    while (peek() === '||') {
      take();
      value = and() || value;
    }
    return value;
  };
  const value = or();
  assert.equal(at, tokens.length, 'trailing expression text');
  return value;
}

// Runs the three jobs in dependency order. `outcome` is what a job that starts ends as (default success); the preflight's
// first step fails a submit on another cluster, as the refusal step does. A cancelled job cancels the run, and
// `cancelBefore` cancels it after the jobs before that one finished, before that job's condition is evaluated.
function runVerifyWorkflow(jobs, { inputs, outcome = {}, ref = 'refs/heads/main', cancelBefore }) {
  const github = { repository: 'eco-incorp/kitchen', event_name: 'workflow_dispatch', ref,
    event: { repository: { default_branch: 'main', private: false } } };
  const needs = {};
  let cancelled = false;
  for (const name of ['preflight', 'upload-idl', 'submit']) {
    if (name === cancelBefore) cancelled = true;
    const required = [jobs[name].needs ?? []].flat();
    const status = {
      success: () => !cancelled && required.every(need => needs[need].result === 'success'),
      cancelled: () => cancelled,
      always: () => true,
      failure: () => required.some(need => needs[need].result === 'failure'),
    };
    const condition = jobs[name].if;
    const explicit = /\b(?:success|failure|cancelled|always)\(\)/.test(condition);
    const starts = (explicit || status.success()) && evaluate(condition, { inputs, needs, github, status });
    const refused = name === 'preflight' && inputs.submit && inputs.cluster !== 'solana-mainnet';
    const result = !starts ? 'skipped' : refused ? 'failure' : outcome[name] ?? 'success';
    if (result === 'cancelled') cancelled = true;
    needs[name] = { result };
  }
  return Object.fromEntries(Object.entries(needs).map(([name, { result }]) => [name, result]));
}

test('Verify SVM Kitchen starts each write only after the jobs it depends on succeeded, and none after a cancel', () => {
  const { jobs } = load(readFileSync(join(root, '.github/workflows/verify-kitchen-svm.yml'), 'utf8'));
  assert.deepEqual(jobs['upload-idl'].needs, 'preflight');
  assert.deepEqual(jobs.submit.needs, ['preflight', 'upload-idl']);
  const run = (inputs, outcome, ref, cancelBefore) => runVerifyWorkflow(jobs, { inputs: { submit: false, upload_idl: false,
    cluster: 'solana-mainnet', ...inputs }, outcome, ref, cancelBefore });
  const ran = (preflight, upload, submit) => ({ preflight, 'upload-idl': upload, submit });

  // Default: read-only on every cluster.
  for (const cluster of ['solana-mainnet', 'solana-devnet', 'solana-testnet']) {
    assert.deepEqual(run({ cluster }), ran('success', 'skipped', 'skipped'), cluster);
  }
  // IDL alone: no preflight, no deployment record or rebuild; the upload job's own guard stops it where Program Metadata
  // is missing.
  for (const cluster of ['solana-mainnet', 'solana-devnet', 'solana-testnet']) {
    assert.deepEqual(run({ cluster, upload_idl: true }), ran('skipped', 'success', 'skipped'), cluster);
  }
  assert.deepEqual(run({ upload_idl: true }, { 'upload-idl': 'failure' }), ran('skipped', 'failure', 'skipped'));

  // Explorer submission alone.
  assert.deepEqual(run({ submit: true }), ran('success', 'skipped', 'success'));
  assert.deepEqual(run({ submit: true }, { preflight: 'failure' }), ran('failure', 'skipped', 'skipped'));
  assert.deepEqual(run({ submit: true }, { preflight: 'cancelled' }), ran('cancelled', 'skipped', 'skipped'));

  // Both: the upload waits for a successful preflight, and the submission for a successful upload.
  const both = { submit: true, upload_idl: true };
  assert.deepEqual(run(both), ran('success', 'success', 'success'));
  assert.deepEqual(run(both, { preflight: 'failure' }), ran('failure', 'skipped', 'skipped'));
  assert.deepEqual(run(both, { preflight: 'cancelled' }), ran('cancelled', 'skipped', 'skipped'));
  assert.deepEqual(run(both, { 'upload-idl': 'failure' }), ran('success', 'failure', 'skipped'));
  assert.deepEqual(run(both, { 'upload-idl': 'cancelled' }), ran('success', 'cancelled', 'skipped'));
  // The preflight's cluster refusal stops both writes on devnet and testnet.
  for (const cluster of ['solana-devnet', 'solana-testnet']) {
    assert.deepEqual(run({ ...both, cluster }), ran('failure', 'skipped', 'skipped'), cluster);
    assert.deepEqual(run({ submit: true, cluster }), ran('failure', 'skipped', 'skipped'), cluster);
  }
  // A run cancelled after its prerequisite jobs succeeded, before a write has started, starts no write.
  assert.deepEqual(run(both, {}, undefined, 'upload-idl'), ran('success', 'skipped', 'skipped'));
  assert.deepEqual(run(both, {}, undefined, 'submit'), ran('success', 'success', 'skipped'));
  assert.deepEqual(run({ submit: true }, {}, undefined, 'submit'), ran('success', 'skipped', 'skipped'));
  assert.deepEqual(run({ upload_idl: true }, {}, undefined, 'upload-idl'), ran('skipped', 'skipped', 'skipped'));

  // Off the default branch nothing starts.
  for (const inputs of [{}, { upload_idl: true }, both]) {
    assert.deepEqual(run(inputs, {}, 'refs/heads/feature'), ran('skipped', 'skipped', 'skipped'));
  }
});
