const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { Keypair, SystemProgram } = require('@solana/web3.js');
const idl = require('./fixtures/kitchen-fee-idl.json');

const scripts = join(__dirname, '../.github/scripts');

test('deployment wrapper estimates without a signer and refuses an uncredentialed send', t => {
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-cast-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'cast'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync('calls', JSON.stringify({args:process.argv.slice(2),fee:process.env.ETH_GAS_PRICE,signer:!!process.env.EVM_DEPLOYER_PRIVATE_KEY})+'\\n');
if (process.argv[2] === 'wallet') process.stdout.write('0x' + '12'.repeat(20));
if (process.argv[2] === 'estimate') process.stdout.write('150');
if (process.argv[2] === 'send') process.stdout.write(JSON.stringify({echoed:process.argv.at(-1)}));
`, { mode: 0o700 });
  const run = (args, vars = {}) => spawnSync(process.execPath, [join(scripts, 'cast-deploy.mjs'), ...args], {
    cwd: dir, env: { PATH: `${dir}:${process.env.PATH}`, ...vars }, encoding: 'utf8', timeout: 5000,
  });
  const input = ['--create', '0x6001'];
  assert.match(run(['send', ...input]).stderr, /protected EVM signer/);
  const estimated = run(['estimate', ...input], { HYPEREVM_MAX_FEE_PER_GAS: '17' });
  assert.equal(estimated.status, 0, estimated.stderr);
  assert.equal(estimated.stdout, '150');
  const key = `0x${'11'.repeat(32)}`;
  const sent = run(['send', ...input], { EVM_DEPLOYER_PRIVATE_KEY: key, HYPEREVM_MAX_FEE_PER_GAS: '17' });
  assert.equal(sent.status, 0, sent.stderr);
  assert.ok(!sent.stdout.includes(key) && !sent.stderr.includes(key));
  assert.deepEqual(JSON.parse(sent.stdout), { echoed: '[REDACTED]' });
  const calls = readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.map(call => call.args[0]), ['estimate', 'wallet', 'estimate', 'send']);
  assert.ok(calls.every(call => !call.signer && call.fee === '17'));
  assert.deepEqual(calls[2].args, ['estimate', ...input, '--from', `0x${'12'.repeat(20)}`]);
  assert.equal(calls.at(-1).args[calls.at(-1).args.indexOf('--gas-limit') + 1], '180');
});

test('Solana fee bootstrap reads without signing, validates authority, and preserves an existing fee', async () => {
  const { ensureFee } = await import('../.github/scripts/svm-execution-fee.mjs');
  const { feeAccounts, LOADER } = await import('../.github/scripts/svm-kitchen-instructions.mjs');
  const payer = Keypair.fromSeed(Buffer.alloc(32, 5));
  const publicKey = payer.publicKey;
  const accounts = feeAccounts(idl, publicKey);
  const system = { owner: SystemProgram.programId, data: Buffer.alloc(0), executable: false };
  const program = { owner: LOADER, executable: true, data: Buffer.concat([Buffer.of(2, 0, 0, 0), accounts.program_data.toBuffer()]) };
  const data = { owner: LOADER, executable: false, data: Buffer.concat([Buffer.of(3, 0, 0, 0), Buffer.alloc(8), Buffer.of(1), publicKey.toBuffer()]) };
  const values = new Map([[accounts.fee_config.toBase58(), system], [accounts.kitchen_program.toBase58(), program], [accounts.program_data.toBase58(), data]]);
  let readbackSlot = 40;
  let status = { slot: 40, err: null, confirmationStatus: 'finalized' };
  const connection = {
    getAccountInfo: async address => values.get(address.toBase58()) ?? null,
    getSignatureStatuses: async (signatures, options) => {
      assert.deepEqual(signatures, ['synthetic-confirmed']);
      assert.deepEqual(options, { searchTransactionHistory: true });
      return { value: [status] };
    },
    getAccountInfoAndContext: async (address, options) => {
      assert.deepEqual(options, { commitment: 'finalized', minContextSlot: 40 });
      return { context: { slot: readbackSlot }, value: values.get(address.toBase58()) };
    },
  };
  const options = { connection, idl, authority: { publicKey }, initialFee: '17', send: () => assert.fail('no write allowed') };
  assert.equal((await ensureFee(options)).pending, true);
  await assert.rejects(ensureFee({ ...options, apply: true }), /protected Solana signer/);
  const counterfeit = { ...data, data: Buffer.from(data.data) };
  counterfeit.data[13] ^= 1;
  values.set(accounts.program_data.toBase58(), counterfeit);
  await assert.rejects(ensureFee(options), /current upgrade authority/);
  values.set(accounts.program_data.toBase58(), data);
  const fee = (n) => ({ owner: accounts.kitchen_program, executable: false,
    data: Buffer.concat([Buffer.from(idl.accounts[0].discriminator), Buffer.of(n), Buffer.alloc(7)]) });
  const apply = { ...options, authority: payer, apply: true, minContextSlot: 39, send: async (_, tx, signers, sendOptions) => {
    assert.deepEqual(sendOptions, { commitment: 'finalized', preflightCommitment: 'confirmed', minContextSlot: 39 });
    assert.deepEqual(signers, [payer]);
    assert.equal(tx.instructions.length, 1);
    assert.equal(tx.instructions[0].data.readBigUInt64LE(8), 17n);
    values.set(accounts.fee_config.toBase58(), fee(17));
    return 'synthetic-confirmed';
  } };
  readbackSlot = 39;
  await assert.rejects(ensureFee(apply), /readback predates confirmation/);
  values.set(accounts.fee_config.toBase58(), system);
  status = { ...status, confirmationStatus: 'confirmed' };
  await assert.rejects(ensureFee(apply), /signature is not finalized/);
  values.set(accounts.fee_config.toBase58(), system);
  status = { ...status, confirmationStatus: 'finalized' };
  readbackSlot = 40;
  const result = await ensureFee(apply);
  assert.equal(result.initialized, true);
  assert.equal((await ensureFee({ ...options, initialFee: '25' })).fee, '17');
  values.set(accounts.fee_config.toBase58(), fee(0));
  assert.equal((await ensureFee({ ...options, initialFee: '25' })).fee, '0');
});
