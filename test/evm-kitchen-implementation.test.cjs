const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
// Tests name their dispatch ref explicitly; the runner's own GITHUB_REF (a pull request or line branch) must not leak in.
delete process.env.GITHUB_REF;

const deploy = import('../.github/scripts/evm-kitchen-deploy.mjs');
const addr = (i) => `0x${String(i).padStart(40, '0')}`;
const target = { router: addr(1), implementation: addr(2), kitchen: addr(3), verificationPot: addr(4) };

test('fresh, interrupted, upgraded, Router-only and already configured Kitchens have distinct write sets', async () => {
  const { stackPlan } = await deploy;
  const current = { implementation: target.implementation, router: target.router };
  const stack = { router: true, implementation: true, kitchen: true, pot: true };
  assert.deepEqual(stackPlan({ current: null, installed: {}, target }), ['router', 'implementation', 'kitchen', 'setRouter', 'pot']);
  assert.deepEqual(stackPlan({ current: { ...current, router: addr(0) }, installed: stack, target }), ['setRouter']);
  assert.deepEqual(stackPlan({ current: { ...current, implementation: addr(8) }, installed: stack, target }), ['upgrade']);
  assert.deepEqual(stackPlan({ current: { ...current, router: addr(9) }, installed: { ...stack, router: false }, target }), ['router', 'setRouter']);
  assert.deepEqual(stackPlan({ current, installed: stack, target }), []);
});

test('contract Kitchen owners are refused for owner writes, not for verified no-ops', async () => {
  const { requireOwnerEOA } = await deploy;
  const owner = addr(8);
  const code = async (at) => {
    assert.equal(at, owner);
    return '0x6000';
  };
  await assert.rejects(requireOwnerEOA({ code }, owner, 'setRouter'), /EOA Kitchen owner/);
  await assert.rejects(requireOwnerEOA({ code }, owner, 'upgrade'), /EOA Kitchen owner/);
  await requireOwnerEOA({ code: async () => '0x' }, owner, 'setRouter');
  await requireOwnerEOA({ code: async () => assert.fail('no owner write to rehearse') }, owner, null);
});

test('a distinct owner blocks a deployment before its first write, including HyperEVM opt-in', async () => {
  const { applyPlan } = await deploy;
  const owner = addr(8);
  const { deployer } = require('../.github/evm-deploy-identity.json');
  const rehearsal = { actions: ['router', 'setRouter'], txs: {
    router: { from: deployer.toLowerCase() },
    setRouter: { from: owner },
  } };
  const rpc = () => assert.fail('an unsupported deployment must not reach the write phase');
  await assert.rejects(applyPlan({ owner, rehearsal, rpc, hyperFee: '1', env: {} }), /Kitchen owner must be the issuance deployer/);
  assert.equal(await applyPlan({ owner, rehearsal: { actions: [] }, rpc, hyperFee: '1', env: {} }), undefined);
});

test('deployment funding includes gas for the later Router write', async () => {
  const { verifyFunding } = await deploy;
  const from = addr(8);
  const router = { from, to: addr(1), data: '0x1234' };
  const setRouter = { from, to: addr(3), data: '0x5678' };
  const rehearsal = { actions: ['router', 'setRouter'], txs: { router, setRouter }, expected: { router: '0x6000' } };
  const rpc = async (method, args) => {
    if (method === 'eth_gasPrice') return '0x1';
    if (method === 'eth_estimateGas') {
      assert.deepEqual(args, [router]);
      return '0x31000';
    }
    assert.equal(method, 'eth_getBalance');
    assert.deepEqual(args, [from, '0x30']);
    return '0x40000';
  };
  await assert.rejects(verifyFunding(rpc, '0x30', { native: 'ETH' }, rehearsal), /Insufficient EVM gas balance/);
  await verifyFunding(async () => assert.fail('Tempo does not use native EVM gas funding'), '0x30', { native: null }, rehearsal);
});

test('write receipt must prove successful inclusion and match the intended signer and target', async () => {
  const { confirmedReceipt } = await deploy;
  const hash = `0x${'ab'.repeat(32)}`;
  const receipt = { from: addr(1), to: addr(2), blockNumber: '0x4d', blockHash: hash, transactionHash: hash, status: '0x1' };
  assert.equal(confirmedReceipt(receipt, addr(1), addr(2)).number, '0x4d');
  for (const invalid of [{ status: '0x0' }, { to: addr(3) }, { from: addr(4) }, { blockHash: null }, { blockNumber: 'latest' }]) {
    assert.throws(() => confirmedReceipt({ ...receipt, ...invalid }, addr(1), addr(2)), /receipt/);
  }
});

const hash = digit => `0x${digit.repeat(64)}`;
const block = (number, digit, parent) => ({ number: `0x${number.toString(16)}`, hash: hash(digit), parentHash: hash(parent) });
// `list[i]` on the i-th read, then the last entry for every later read.
const sequence = (...list) => {
  let reads = 0;
  return () => list[Math.min(reads++, list.length - 1)];
};
const minutes = 60_000;

// Time passes only when the code sleeps, or when a test says that something takes time.
async function fakeClock(budget = 40 * minutes) {
  const { startClock } = await deploy;
  let time = 0;
  const waits = [];
  const clock = startClock(budget, { now: () => time, pause: async (ms) => {
    waits.push(ms);
    time += ms;
  } });
  return { clock, waits, spend: (ms) => { time += ms; }, elapsed: () => time };
}

// Puts an executable first on PATH for one test.
function stubCommand(t, name, script) {
  const bin = mkdtempSync(join(tmpdir(), 'stub-'));
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true });
  });
  writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, name), 0o755);
  process.env.PATH = `${bin}:${path}`;
  return bin;
}

const signer = require('../.github/evm-deploy-identity.json').deployer.toLowerCase();
const castFactory = addr(7);
const sentReceipt = fields => ({ transactionHash: hash('a'), blockNumber: '0x11', status: '0x1', from: signer, to: castFactory, ...fields });

// Writes through the real apply path. `cast` is a stub that records each send and returns the receipt the node gave then.
async function applyWrites(t, { actions = ['router'], sent, receipt, blocks, latest, clock, hyperFee, castFails = false }) {
  const { applyPlan } = await deploy;
  const log = console.log;
  const lines = [];
  const methods = [];
  const sends = join(mkdtempSync(join(tmpdir(), 'sends-')), 'log');
  t.after(() => rmSync(join(sends, '..'), { recursive: true, force: true }));
  writeFileSync(sends, '');
  stubCommand(t, 'cast', `case "$1" in
  wallet) echo ${signer} ;;
  estimate) echo 21000 ;;
  *) echo send >> '${sends}'; ${castFails ? 'exit 1' : `echo '${JSON.stringify(sentReceipt(sent))}'`} ;;
esac`);

  const rpc = async (method, [first]) => {
    methods.push(method);
    if (method === 'eth_getTransactionReceipt') return sentReceipt(await receipt());
    if (method === 'eth_getBlockByNumber') {
      const found = first === 'latest' ? latest : blocks[first];
      return typeof found === 'function' ? found() : found ?? null;
    }
    if (method === 'eth_getTransactionCount') return '0x1a';
    if (method === 'eth_usingBigBlocks') return true;
    if (method === 'eth_getCode') return readFileSync(sends, 'utf8') && first !== target.kitchen ? '0x6001' : '0x';
    if (method === 'eth_call') return `0x${target[first.data === '0x01' ? 'router' : 'implementation'].slice(2).padStart(64, '0')}`;
    return assert.fail(`unexpected ${method}`);
  };
  const outcome = (fields) => ({ ...fields, sends: readFileSync(sends, 'utf8').split('\n').length - 1, lines, methods });
  console.log = line => lines.push(line);
  try {
    const last = await applyPlan({ rpc, endpoint: 'http://localhost', chain: 'optimism-mainnet', target, owner: signer, hyperFee,
      rehearsal: { actions, current: null, fee: 0n, expected: { router: '0x6001', implementation: '0x6001' }, txs: {
        router: { from: signer, to: castFactory, data: '0x01' }, implementation: { from: signer, to: castFactory, data: '0x02' } } },
      env: { EVM_DEPLOYER_PRIVATE_KEY: hash('1') }, recheckCompatibility: async () => {}, minimumBlock: head, clock });
    return outcome({ last });
  } catch (error) {
    return outcome({ error });
  } finally {
    console.log = log;
  }
}

const head = block(16, 'b', '9');
const written = block(17, 'd', 'b');
const chain = { '0x10': head, '0x11': written, '0x12': block(18, 'e', 'd'), '0x13': block(19, '3', 'e'), '0x14': block(20, '4', '3') };
const sealed = { blockHash: written.hash };
const provisional = { blockHash: hash('c') };

test('a preconfirmed receipt is read again until its block is sealed', async (t) => {
  const { clock, waits } = await fakeClock();
  const { last, sends } = await applyWrites(t, { clock, sent: provisional, latest: head, blocks: chain, receipt: sequence(provisional, sealed) });
  assert.equal(last.hash, written.hash);
  assert.equal(sends, 1);
  assert.deepEqual(waits, [5000]);
});

test('a receipt that never matches a sealed block stops the deployment', async (t) => {
  const { clock, elapsed } = await fakeClock();
  const { error } = await applyWrites(t, { clock, sent: provisional, latest: head, blocks: chain, receipt: () => provisional });
  assert.match(error.message, /could not be confirmed in a sealed block/);
  assert.ok(elapsed() <= 2 * minutes);
});

test('a transaction that fails once its block is sealed stops the deployment', async (t) => {
  const { clock } = await fakeClock();
  const { error } = await applyWrites(t, { clock, sent: provisional, latest: head, blocks: chain,
    receipt: sequence(provisional, { ...sealed, status: '0x0' }) });
  assert.match(error.message, /unsuccessful deployment receipt/);
});

test('a lagging write provider gets time to catch up, and stops the deployment if it does not', async (t) => {
  const behind = block(15, '9', '8');
  const recovered = await fakeClock();
  const { sends } = await applyWrites(t, { clock: recovered.clock, sent: sealed, receipt: () => sealed, blocks: chain, latest: sequence(behind, head) });
  assert.equal(sends, 1);
  assert.deepEqual(recovered.waits, [5000]);

  const stopped = await applyWrites(t, { clock: (await fakeClock()).clock, sent: sealed, receipt: () => sealed, blocks: chain, latest: behind });
  assert.match(stopped.error.message, /provider is behind/);
  assert.equal(stopped.sends, 0);
});

// Invariant, one chain.
const twoWrites = async (t, view) => applyWrites(t, { actions: ['router', 'implementation'], sent: sealed, receipt: () => sealed,
  clock: (await fakeClock()).clock, blocks: chain, ...view });

test('the next transaction is sent once the newest block descends from the last write', async (t) => {
  for (const newest of ['0x12', '0x14']) assert.equal((await twoWrites(t, { latest: sequence(head, chain[newest]) })).sends, 2);
});

test('no further transaction is sent when the newest block names another parent than the last write', async (t) => {
  const other = block(18, 'a', 'f');
  const { error, sends } = await twoWrites(t, { latest: sequence(head, other), blocks: { ...chain, '0x12': sequence(chain['0x12'], other) } });
  assert.equal(sends, 1);
  assert.match(error.message, /not on one chain/);
});

test('no further transaction is sent when any parent link back to the last write is broken', async (t) => {
  const { error, sends } = await twoWrites(t, { latest: sequence(head, chain['0x14']), blocks: { ...chain, '0x13': block(19, '3', 'f') } });
  assert.equal(sends, 1);
  assert.match(error.message, /not on one chain/);
});

test('no further transaction is sent when the block of the last write was replaced', async (t) => {
  const { error, sends } = await twoWrites(t, { latest: sequence(head, block(17, 'f', 'b')) });
  assert.equal(sends, 1);
  assert.match(error.message, /not on one chain/);
});

// Invariant, evidence. Settles after the write in block 17 unless a case says otherwise.
async function settle({ safe, blocks = chain, lastWrite = written, verifyInstalled = async () => {}, tag = 'safe' }) {
  const { settledBlock } = await deploy;
  const { clock, waits, elapsed } = await fakeClock();
  const calls = [];
  const rpc = async (method, params) => {
    calls.push([method, params]);
    if (method !== 'eth_getBlockByNumber') return '0x01';
    const found = params[0] === tag ? safe : blocks[params[0]];
    return typeof found === 'function' ? found() : found ?? null;
  };
  return { settled: await settledBlock(rpc, { tag, lastWrite, verifyInstalled }, clock), waits, elapsed, calls };
}

test('evidence waits for a settled block that descends from the last write', async () => {
  const { settled, waits } = await settle({ safe: sequence(null, head, chain['0x14']) });
  assert.equal(settled.hash, chain['0x14'].hash);
  assert.deepEqual(waits, [10_000, 10_000]);
  await assert.rejects(settle({ safe: head }), /behind 17/);
});

test('failed reads of the settled block never pass', async () => {
  await assert.rejects(settle({ safe: () => { throw new Error('EVM provider rejected or failed eth_getBlockByNumber'); } }), /nothing was recorded/);
  await assert.rejects(settle({ safe: null }), /nothing was recorded/);
});

test('a settled block at the height of the last write must be that block, whatever other views answer', async () => {
  const other = block(17, 'f', 'b');
  await assert.rejects(settle({ safe: other }), /not on one chain/);
  await assert.rejects(settle({ safe: other, blocks: { ...chain, '0x11': sequence(other, written, other) } }), /not on one chain/);
});

test('one conflicting view ends the run, even if a later view agrees', async () => {
  await assert.rejects(settle({ safe: sequence(block(18, 'a', 'f'), chain['0x12']) }), /not on one chain/);
  await assert.rejects(settle({ safe: chain['0x14'], blocks: { ...chain, '0x13': sequence(block(19, '3', 'f'), chain['0x13']) } }), /not on one chain/);
});

test('the installed state is read at the hash of the settled block', async () => {
  const { calls } = await settle({ safe: chain['0x12'], verifyInstalled: async (view) => {
    await view.code(target.router);
    await view.call({ to: target.kitchen, data: '0x' });
  } });
  const at = { blockHash: chain['0x12'].hash, requireCanonical: true };
  assert.deepEqual(calls.filter(([method]) => method !== 'eth_getBlockByNumber').map(([, params]) => params[1]), [at, at]);
  await assert.rejects(settle({ safe: chain['0x12'], verifyInstalled: async () => { throw new Error('Final router runtime mismatch'); } }),
    /Final router runtime mismatch/);
});

test('record and receipt recovery pass at an already settled installation, however far that block trails', async () => {
  const { settled, waits, calls } = await settle({ tag: 'finalized', safe: written, lastWrite: undefined });
  assert.equal(settled.hash, written.hash);
  assert.deepEqual(waits, []);
  assert.ok(calls.every(([, [number]]) => number !== 'latest'), 'recovery must not chase the newest block');
});

// Invariant, time.
test('an answer that arrives after the limit of a wait does not count', async (t) => {
  const { clock, spend } = await fakeClock();
  let reads = 0;
  // The first 23 reads are quick and provisional. The 24th starts inside the two minutes and is answered after them.
  const receipt = () => {
    if (++reads < 24) return provisional;
    spend(25_000);
    return sealed;
  };
  const { error } = await applyWrites(t, { clock, sent: provisional, latest: head, blocks: chain, receipt });
  assert.match(error?.message ?? 'passed', /could not be confirmed in a sealed block/);
});

test('each read is cut to the nearer of its wait and the job deadline', async () => {
  const { readRpc } = await deploy;
  const { clock, spend } = await fakeClock();
  const timeouts = [];
  const { timeout } = AbortSignal;
  AbortSignal.timeout = (ms) => {
    timeouts.push(ms);
    return timeout.call(AbortSignal, ms);
  };
  try {
    const rpc = readRpc('https://rpc.example', async () => ({ ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result: '0x1' }) }), clock);
    await rpc('eth_chainId');
    await clock.within(7000, () => rpc('eth_chainId'));
    spend(40 * minutes - 3000);
    await rpc('eth_chainId');
    spend(3000);
    await assert.rejects(rpc('eth_chainId'), /time budget ran out/);
    assert.deepEqual(timeouts, [25_000, 7000, 3000]);
  } finally {
    AbortSignal.timeout = timeout;
  }
});

test('nothing is signed without time left to confirm a transaction', async (t) => {
  const quiet = { sent: sealed, receipt: () => sealed, blocks: chain, latest: head };
  const late = await applyWrites(t, { ...quiet, clock: (await fakeClock(5 * minutes)).clock });
  assert.match(late.error.message, /Not enough time left/);
  assert.equal(late.sends, 0);

  // On HyperEVM the persistent big-block opt-in is signed first.
  const optIn = await applyWrites(t, { ...quiet, hyperFee: '1', clock: (await fakeClock(5 * minutes)).clock });
  assert.match(optIn.error.message, /Not enough time left/);
  assert.ok(!optIn.methods.includes('eth_usingBigBlocks'), 'the opt-in started');
});

test('the time left is checked at the broadcast, after the HyperEVM estimate', async (t) => {
  const { castDeploy } = await import('../.github/scripts/cast-deploy.mjs');
  const bin = stubCommand(t, 'cast', `echo "$1" >> "$(dirname "$0")/calls"; case "$1" in wallet) echo ${signer} ;; estimate) echo 21000 ;; *) echo '{}' ;; esac`);
  const send = beforeSend => castDeploy('send', [castFactory, '0x01', '--rpc-url', 'http://localhost', '--json'], { key: hash('1'), hyperFee: '1', beforeSend });
  assert.throws(() => send(() => { throw new Error('out of time'); }), /out of time/);
  assert.deepEqual(readFileSync(join(bin, 'calls'), 'utf8').trim().split('\n'), ['wallet', 'estimate']);
});

test('both write jobs set one deadline in their first step, inside the job limit', (t) => {
  const { jobs } = require('js-yaml').load(readFileSync(join(__dirname, '../.github/workflows/deploy-kitchen-evm.yml'), 'utf8'));
  const dir = mkdtempSync(join(tmpdir(), 'deadline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['apply', 'receipt']) {
    const file = join(dir, name);
    const { status } = spawnSync('bash', ['-e', '-c', jobs[name].steps[0].run ?? 'exit 1'], { env: { PATH: process.env.PATH, GITHUB_ENV: file } });
    assert.equal(status, 0, name);
    const left = Number(/^JOB_DEADLINE_MS=([0-9]{13})\n$/.exec(readFileSync(file, 'utf8'))[1]) - Date.now();
    assert.ok(left > 40 * minutes && left <= (jobs[name]['timeout-minutes'] - 5) * minutes, `${name}: ${left} ms`);
  }
});

test('a stop after a send names the transaction, or what to check when its hash is unknown', async (t) => {
  const quiet = { blocks: chain, latest: head, receipt: () => { throw new Error('EVM provider rejected or failed'); } };
  for (const sent of [sealed, { ...sealed, status: '0x0' }]) {
    const { error, lines } = await applyWrites(t, { ...quiet, sent, clock: (await fakeClock()).clock });
    assert.ok(error);
    assert.ok(lines.some(line => line.includes(hash('a'))));
  }

  const { error } = await applyWrites(t, { ...quiet, sent: sealed, castFails: true, clock: (await fakeClock()).clock });
  assert.match(error.message, new RegExp(`may have been sent\\. Check nonce 26 of ${signer}`));
});

// Runs inside a deploy phase, before it: answers its RPC reads from a recorded run, offline. SAFE_READS limits how many
// reads of the `safe` block succeed. After the last one, the clock jumps past the deadline instead of waiting for it.
// MISSING_POT leaves one transaction to send, and SPENT is the time in ms that passes before the apply path starts.
async function replayRpc() {
  const { createHash } = await import('node:crypto');
  const { readFileSync } = await import('node:fs');
  const { block, cookProbe, release, responses, values } = JSON.parse(readFileSync(process.env.REPLAY, 'utf8'));
  const { MISSING_POT, SAFE_READS = Infinity, SPENT = 0 } = process.env;
  const { contracts } = JSON.parse(release['addresses.json']);
  const installed = [contracts.router, contracts.kitchen, contracts.kitchenImplementation].map(({ address }) => address.toLowerCase());
  const now = performance.now.bind(performance);
  let safeReads = Number(SAFE_READS);
  let skipped = 0;
  performance.now = () => now() + skipped;

  const recorded = (method, [first, second]) => {
    const key = method === 'eth_call' ? [method, first.from ?? null, first.to ?? null, first.data]
      : method === 'eth_getStorageAt' ? [method, first, second] : [method, first ?? null];
    const index = responses[createHash('sha256').update(JSON.stringify(key)).digest('hex')];
    return index === undefined ? undefined : values[index];
  };
  const answer = (method, params) => {
    const [first] = params;

    if (method === 'eth_getBlockByNumber') {
      if (first === 'safe' && safeReads-- <= 0) {
        skipped = 24 * 60 * 60_000;
        throw new Error('injected transport failure');
      }

      if (['latest', 'safe', block.number].includes(first)) return block;
    }

    if (method === 'eth_gasPrice') {
      skipped = Number(SPENT);
      return '0x1';
    }

    if (method === 'eth_getBalance') return `0x${'f'.repeat(20)}`;
    if (method === 'eth_estimateGas') return '0x5208';
    if (method === 'eth_call' && !first.to && first.value !== undefined) return values[cookProbe];
    const value = recorded(method, params);
    // Every code read that is not a shared component is the fixed Pot or its proxy.
    if (MISSING_POT && method === 'eth_getCode' && (value === undefined || value.length === 2 * 3524 + 2) && !installed.includes(first)) return '0x';
    if (MISSING_POT && method === 'eth_getTransactionCount') return '0x0';
    if (value === undefined) throw new Error(`no recorded answer for ${method}`);

    return value;
  };

  globalThis.fetch = async (_, { body }) => {
    const { method, params } = JSON.parse(body);
    const result = answer(method, params);

    return { ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result }) };
  };
}

// Runs real phases of the deploy script in a directory with the released files of the recorded run.
async function replayedPhases(t) {
  const { checkedDeployRelease } = await import('../.github/scripts/kitchen-deploy-release.mjs');
  const replay = join(__dirname, 'fixtures/kitchen-evm-1.5.2-base-receipt.json');
  const { release } = JSON.parse(readFileSync(replay, 'utf8'));
  const root = mkdtempSync(join(tmpdir(), 'deploy-phase-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'kitchen-release'));
  for (const [name, bytes] of Object.entries(release)) writeFileSync(join(root, 'kitchen-release', name), bytes);
  const { binding } = checkedDeployRelease('kitchen-evm', '1.5.2', join(root, 'kitchen-release'));

  return { root, release, run: (phase, env = {}) => {
    const output = join(root, 'output');
    writeFileSync(output, '');
    const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(`await (${replayRpc})()`)}`,
      join(__dirname, '../.github/scripts/evm-kitchen-deploy.mjs'), phase], { cwd: root, encoding: 'utf8', timeout: 60_000, env: {
      PATH: process.env.PATH, REPLAY: replay, VERSION: '1.5.2', COUNTERPART_VERSION: '1.5.2', CHAIN: 'base-mainnet', KITCHEN_OWNER: signer,
      INITIAL_EXECUTION_FEE_WEI: '1', EXPECTED_DEPLOY_BINDING: binding, ALCHEMY_API_KEY: 'replay', GITHUB_OUTPUT: output, POT_CHANGE_ACK: 'true',
      GITHUB_REF: 'refs/heads/releases/kitchen-evm/1.5.x', GH_TOKEN: 'replay', JOB_DEADLINE_MS: String(Date.now() + 40 * minutes), ...env } });
    return { ...result, outputs: Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean).map(line => line.split(/=(.*)/s))) };
  } };
}

test('a receipt-only run writes the receipt only from a settled block', async (t) => {
  const { root, run } = await replayedPhases(t);
  const receipts = () => readdirSync(root).filter(name => name.startsWith('installed-pair-'));

  for (const [reads, reason] of [['0', /failed eth_getBlockByNumber/], ['1', /could not be verified at a safe block/]]) {
    const { status, stderr } = run('--receipt', { SAFE_READS: reads });
    assert.deepEqual(receipts(), [], `${reads} safe reads`);
    assert.equal(status, 1);
    assert.match(stderr, reason);
  }

  // The same receipt that the Base mainnet deploy run uploaded.
  const { status, stderr } = run('--receipt');
  assert.equal(status, 0, stderr);
  assert.deepEqual(receipts(), ['installed-pair-v1-base-mainnet-kitchen-1.5.2-counterpart-1.5.2-8afe59e2c36f571a.json']);
});

test('the apply phase hands its own deadline to the write path', async (t) => {
  const { root, release, run } = await replayedPhases(t);
  const { id, commit, assets } = JSON.parse(release['deploy-release.json']);
  const branch = 'releases/kitchen-evm/1.5.x';
  const github = {
    'releases/tags/kitchen-evm-v1.5.2': { id, tag_name: 'kitchen-evm-v1.5.2', draft: false, prerelease: false, published_at: '2026-12-16T14:46:47Z',
      assets: Object.entries(assets).map(([name, pin]) => ({ name, state: 'uploaded', ...pin })) },
    'git/ref/tags/kitchen-evm-v1.5.2': { ref: 'refs/tags/kitchen-evm-v1.5.2', object: { type: 'commit', sha: commit } },
    [`git/ref/heads/${branch}`]: { ref: `refs/heads/${branch}`, object: { type: 'commit', sha: commit } },
    [`rules/branches/${encodeURIComponent(branch)}?per_page=100`]: [{ type: 'creation' }, { type: 'deletion' }, { type: 'non_fast_forward' },
      { type: 'pull_request', parameters: { required_approving_review_count: 1 } }],
  };
  writeFileSync(join(root, 'github.json'), JSON.stringify(github));
  stubCommand(t, 'gh', `exec '${process.execPath}' -e 'const [path] = process.argv.slice(-1);
    process.stdout.write(JSON.stringify(require(process.argv[1])[path.split("/").slice(3).join("/")]))' '${join(root, 'github.json')}' "$@"`);
  const real = spawnSync('sh', ['-c', 'command -v cast'], { encoding: 'utf8' }).stdout.trim();
  // Hashing stays real; signing is a stub, and a send is only counted.
  stubCommand(t, 'cast', `case "$1" in wallet) echo ${signer} ;; send) echo send >> '${join(root, 'sends')}'; exit 1 ;; *) exec '${real}' "$@" ;; esac`);

  const preflight = run('--preflight', { MISSING_POT: '1', APPLY_REQUESTED: 'true' });
  assert.equal(preflight.status, 0, preflight.stderr);
  assert.match(preflight.stdout, /"actions":\["pot"\]/);
  const { binding, compatibility, block } = preflight.outputs;
  const apply = spent => run('--apply', { MISSING_POT: '1', SPENT: String(spent), EVM_DEPLOYER_PRIVATE_KEY: hash('1'),
    EXPECTED_REHEARSAL_BINDING: binding, EXPECTED_COMPATIBILITY: compatibility, APPROVED_EVM_BLOCK: block });
  const sends = () => readdirSync(root).includes('sends') ? readFileSync(join(root, 'sends'), 'utf8').trim().split('\n').length : 0;

  const late = apply(35 * minutes);
  assert.equal(late.status, 1);
  assert.equal(sends(), 0, late.stdout);
  assert.match(late.stderr, /Not enough time left/);
  // The same run reaches the send when the time is there.
  assert.match(apply(0).stderr, /may have been sent/);
  assert.equal(sends(), 1);
});

test('the record exposes only explorer-target and verified identity fields', async () => {
  const { deploymentRecord } = await deploy;
  assert.deepEqual(deploymentRecord('base-testnet', 84532, { version: '1.2.3', abis: { sha256: 'aa'.repeat(32) } },
    { ...target, owner: addr(5), factory: addr(6), tx: 'private' }), {
    package: 'kitchen-evm', version: '1.2.3', chain: 'base-testnet', chainId: 84532, smokeTested: true,
    abisSha256: 'aa'.repeat(32), ...target,
  });
});

test('alternate signer flags, aliases, equals syntax and option injection never reach cast', async () => {
  const { deploymentArgs } = await import('../.github/scripts/cast-deploy.mjs');
  const body = [addr(1), '0x1234'];
  for (const flags of [['--from', addr(1)], ['--from=' + addr(1)], ['-f', addr(1)], ['--unlocked'],
    ['--ledger'], ['--mnemonic-derivation-path', '0'], ['--keystore', 'file'], ['--interactive'], ['--'],
    ['--private-key=0x1234'], ['--rpc-url', '--unlocked'], ['--rpc-url', 'https://example.com', '--rpc-url', 'https://example.org']]) {
    assert.throws(() => deploymentArgs('send', [...body, ...flags]), /protected environment|Invalid deployment argument/);
  }
  assert.deepEqual(deploymentArgs('estimate', [...body, '--from', addr(1)]), [...body, '--from', addr(1)]);
  assert.deepEqual(deploymentArgs('send', [...body, '--rpc-url', 'https://example.com', '--json']), [...body, '--rpc-url', 'https://example.com', '--json']);
});

test('read-only RPC refuses write methods and sends requests only to the selected endpoint', async () => {
  const { readRpc } = await deploy;
  const rpc = readRpc('https://rpc.example', async (endpoint, request) => {
    assert.equal(endpoint, 'https://rpc.example');
    assert.equal(request.redirect, 'error');
    assert.deepEqual(JSON.parse(request.body), { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] });
    return { ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result: '0x1' }) };
  });
  assert.equal(await rpc('eth_chainId'), '0x1');
  await assert.rejects(rpc('eth_sendRawTransaction', ['0x1234']), /read-only/);
});

// A published release served from memory: asset IDs 11-13 hold its manifest, addresses and ABIs.
function releaseFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-release-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data));
  const release = { package: 'kitchen-evm', version: '1.2.3', commit: 'ab'.repeat(20) };
  const abis = '{"contracts":{}}';
  const tag = `${release.package}-v${release.version}`;
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const addresses = JSON.stringify(release);
  const manifest = Buffer.from(JSON.stringify({
    ...release, sourceTag: `${release.package}-v${release.version}`,
    addressesSha256: hash(addresses), abis: { sha256: hash(abis) },
  }));
  const bytes = new Map([[11, manifest], [12, Buffer.from(addresses)], [13, Buffer.from(abis)]]);
  const assets = ['manifest.json', 'addresses.json', 'abis.json'].map((name, i) => ({
    name, id: i + 11, state: 'uploaded', digest: `sha256:${hash(bytes.get(i + 11))}`,
  }));
  const main = 'e'.repeat(40);
  const releaseEndpoint = `releases/tags/${tag}`;
  const branchEndpoint = `compare/${release.commit}...${main}?per_page=1`;
  const replies = {
    [releaseEndpoint]: { id: 10, tag_name: tag, draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z', assets },
    [`git/ref/tags/${tag}`]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: release.commit } },
    'git/ref/heads/main': { ref: 'refs/heads/main', object: { type: 'commit', sha: main } },
    [branchEndpoint]: { status: 'ahead', merge_base_commit: { sha: release.commit } },
  };
  const request = (endpoint, accept) => {
    if (accept === 'application/octet-stream') return bytes.get(Number(endpoint.split('/').at(-1)));
    assert.ok(Object.hasOwn(replies, endpoint), `Unexpected release read: ${endpoint}`);
    return JSON.stringify(replies[endpoint]);
  };
  return { dir, save, release, abis, hash, addresses, manifest, bytes, assets, main, releaseEndpoint, branchEndpoint, replies, request };
}

test('artifact bytes and exact source tag are independently pinned across jobs', async (t) => {
  const { checkedDeployRelease, prepareDeployRelease } = await import('../.github/scripts/kitchen-deploy-release.mjs');
  const { dir, save, release, abis, hash, addresses, manifest, bytes, assets, main, releaseEndpoint, branchEndpoint, replies, request } =
    releaseFixture(t);
  for (const [endpoint, override, problem] of [
    [releaseEndpoint, { draft: true }, /published Kitchen release/],
    [releaseEndpoint, { prerelease: true }, /published Kitchen release/],
    [releaseEndpoint, { tag_name: 'wrong-tag' }, /published Kitchen release/],
    [branchEndpoint, { status: 'diverged' }, /source tag is not on main/],
    [branchEndpoint, { merge_base_commit: { sha: main } }, /source tag is not on main/],
    [releaseEndpoint, { assets: assets.map((a, i) => i === 0 ? { ...a, digest: null } : a) }, /release asset digest: manifest.json/],
  ]) {
    const reply = replies[endpoint];
    replies[endpoint] = { ...reply, ...override };
    assert.throws(() => prepareDeployRelease(release.package, release.version, join(dir, 'rejected'), request), problem);
    replies[endpoint] = reply;
  }
  const original = bytes.get(11);
  bytes.set(11, Buffer.concat([original, Buffer.of(32)]));
  assert.throws(() => prepareDeployRelease(release.package, release.version, join(dir, 'mismatch'), request), /GitHub Release asset bytes differ: manifest.json/);
  bytes.set(11, original);
  let reads = 0;
  const moved = (endpoint, accept) => {
    if (endpoint === releaseEndpoint && ++reads === 2) {
      return JSON.stringify({ ...replies[endpoint], assets: assets.map((a, i) => i === 1 ? { ...a, digest: `sha256:${main.padEnd(64, '0')}` } : a) });
    }
    return request(endpoint, accept);
  };
  assert.throws(() => prepareDeployRelease(release.package, release.version, join(dir, 'moved'), moved), /exact Kitchen release, source tag, or input asset changed/);

  const { binding, pins } = prepareDeployRelease(release.package, release.version, dir, request);
  const metadata = JSON.parse(readFileSync(join(dir, 'deploy-release.json'), 'utf8'));
  assert.deepEqual(pins, { version: release.version, manifestSha256: hash(manifest),
    addressesSha256: hash(addresses), artifactSha256: hash(abis) });
  assert.match(binding, /^[0-9a-f]{64}$/);
  save('deploy-release.json', { ...metadata, id: 15 });
  assert.throws(() => checkedDeployRelease(release.package, release.version, dir, binding), /changed since preflight/);
  save('deploy-release.json', metadata);
  save('addresses.json', { ...release, chainIndependent: true });
  assert.throws(() => checkedDeployRelease(release.package, release.version, dir, binding), /GitHub Release asset bytes differ: addresses.json/);
  save('deploy-release.json', { ...metadata, commit: 'cd'.repeat(20) });
  assert.throws(() => checkedDeployRelease(release.package, release.version, dir), /exact source tag/);
  writeFileSync(join(dir, 'manifest.json'), Buffer.concat([manifest, Buffer.from('\n')]));
  assert.throws(() => checkedDeployRelease(release.package, release.version, dir), /GitHub Release asset bytes differ: manifest.json/);
});

test('a deploy dispatched on a maintenance line takes only that line\'s tags from its protected branch', async (t) => {
  const { prepareDeployRelease } = await import('../.github/scripts/kitchen-deploy-release.mjs');
  const { dir, release, branchEndpoint, replies, request } = releaseFixture(t);
  const branch = 'releases/kitchen-evm/1.2.x', ref = `refs/heads/${branch}`, tip = 'c'.repeat(40);
  const rules = `rules/branches/${encodeURIComponent(branch)}?per_page=100`, head = `git/ref/heads/${branch}`;
  const line = `compare/${release.commit}...${tip}?per_page=1`;
  const review = count => ({ type: 'pull_request', parameters: { required_approving_review_count: count } });
  const protectedRules = [{ type: 'creation' }, { type: 'deletion' }, { type: 'non_fast_forward' }, review(1)];
  const prepare = (out, dispatch = ref, pkg = release.package) => prepareDeployRelease(pkg, release.version, join(dir, out), request, dispatch);
  // A maintenance tag is never on main, and main no longer accepts it.
  replies[branchEndpoint] = { status: 'diverged', merge_base_commit: { sha: 'd'.repeat(40) } };
  replies[rules] = protectedRules;
  replies[head] = { ref, object: { type: 'commit', sha: tip } };
  replies[line] = { status: 'ahead', merge_base_commit: { sha: release.commit } };
  assert.equal(prepare('line').pins.version, release.version);
  replies[head] = { ref, object: { type: 'commit', sha: release.commit } };
  prepare('tip');
  replies[head] = { ref, object: { type: 'commit', sha: tip } };
  for (const [endpoint, value, problem] of [
    [rules, protectedRules.filter(rule => rule.type !== 'creation'), /not protected as a maintenance line/],
    [rules, protectedRules.filter(rule => rule.type !== 'non_fast_forward'), /not protected as a maintenance line/],
    [rules, [...protectedRules.slice(0, 3), review(0)], /not protected as a maintenance line/],
    [rules, protectedRules.slice(0, 3), /not protected as a maintenance line/],
    [rules, [...protectedRules, ...Array.from({ length: 96 }, () => ({ type: 'required_signatures' }))], /not protected as a maintenance line/],
    [rules, {}, /not protected as a maintenance line/],
    [head, { ref: 'refs/heads/releases/kitchen-evm/1.3.x', object: { type: 'commit', sha: tip } }, /Could not verify the canonical Kitchen releases\/kitchen-evm\/1\.2\.x ref/],
    [line, { status: 'diverged', merge_base_commit: { sha: release.commit } }, /source tag is not on releases\/kitchen-evm\/1\.2\.x/],
    [line, { status: 'ahead', merge_base_commit: { sha: tip } }, /source tag is not on releases\/kitchen-evm\/1\.2\.x/],
  ]) {
    const reply = replies[endpoint];
    replies[endpoint] = value;
    assert.throws(() => prepare('rejected'), problem);
    replies[endpoint] = reply;
  }
  assert.throws(() => prepare('other-line', 'refs/heads/releases/kitchen-evm/1.3.x'), /1\.2\.3 is not on the releases\/kitchen-evm\/1\.3\.x line/);
  assert.throws(() => prepare('svm', ref, 'kitchen-svm'), /Release kitchen-svm only from main$/);
  for (const dispatch of ['refs/heads/main', 'refs/pull/12/merge', '']) {
    assert.throws(() => prepare(`main-${dispatch}`, dispatch), /Kitchen source tag is not on main$/);
  }
  delete replies[rules];
  assert.throws(() => prepare('missing'), error => /Could not read the branch rules of releases\/kitchen-evm\/1\.2\.x: .*Unexpected release read/.test(error.message));
});

test('a downloaded deployment record is pinned with the release inputs and every later remote check covers it', async (t) => {
  const { assertRemoteRelease, checkedDeployRelease, downloadDeploymentRecord, pinnedRecord, prepareDeployRelease } =
    await import('../.github/scripts/kitchen-deploy-release.mjs');
  const { dir, release, hash, bytes, releaseEndpoint, replies, request } = releaseFixture(t);
  const name = 'deployment-kitchen-base-mainnet.json';
  const record = Buffer.from('{"package":"kitchen-evm"}\n');
  const reply = replies[releaseEndpoint];
  const withRecord = (digest = `sha256:${hash(record)}`, id = 14) =>
    ({ ...reply, assets: [...reply.assets, { name, id, state: 'uploaded', digest }] });
  bytes.set(14, record);
  replies[releaseEndpoint] = withRecord();
  const { binding } = prepareDeployRelease(release.package, release.version, dir, request);
  assert.deepEqual(downloadDeploymentRecord(release.package, release.version, dir, name, request), record);
  assert.deepEqual(pinnedRecord(dir, name), { bytes: record, pin: { id: 14, digest: `sha256:${hash(record)}` } });
  assertRemoteRelease(release.package, release.version, dir, request);
  // The deploy inputs and their binding are unchanged by the pin.
  assert.equal(checkedDeployRelease(release.package, release.version, dir).binding, binding);

  for (const changed of [withRecord(`sha256:${'0'.repeat(64)}`), withRecord(undefined, 15), reply]) {
    replies[releaseEndpoint] = changed;
    assert.throws(() => assertRemoteRelease(release.package, release.version, dir, request),
      /input asset changed|Missing Kitchen release asset/);
  }
  writeFileSync(join(dir, name), Buffer.concat([record, Buffer.from(' ')]));
  assert.throws(() => pinnedRecord(dir, name), /asset bytes differ/);
});

test('private repository source tags peel to commits and reject mismatched refs and annotations', async () => {
  const { sourceTagCommit } = await import('../.github/scripts/kitchen-deploy-release.mjs');
  const tag = 'kitchen-evm-v1.2.3';
  const ref = `refs/tags/${tag}`;
  const tagObject = { type: 'tag', sha: 'ab'.repeat(20) };
  const commit = { type: 'commit', sha: 'cd'.repeat(20) };
  const refEndpoint = `git/ref/tags/${tag}`;
  const annotationEndpoint = `git/tags/${tagObject.sha}`;
  const read = (values) => (endpoint) => {
    assert.ok(Object.hasOwn(values, endpoint), `Unexpected source read: ${endpoint}`);
    return values[endpoint];
  };
  const source = { [refEndpoint]: { ref, object: tagObject } };
  const annotation = { sha: tagObject.sha, tag, object: commit };
  assert.equal(sourceTagCommit(tag, read({ ...source, [annotationEndpoint]: annotation })), commit.sha);
  assert.equal(sourceTagCommit(tag, read({ [refEndpoint]: { ref, object: commit } })), commit.sha);
  assert.throws(() => sourceTagCommit(tag, read({ [refEndpoint]: { ref: `refs/heads/${tag}`, object: commit } })), /exact Kitchen source tag/);
  assert.throws(() => sourceTagCommit(tag, read({ ...source, [annotationEndpoint]: { ...annotation, sha: commit.sha } })), /exact Kitchen source tag annotation/);
  assert.throws(() => sourceTagCommit(tag, read({ ...source, [annotationEndpoint]: { ...annotation, object: { ...commit, type: 'blob' } } })), /resolve to a commit/);
});

test('the protected job cannot apply after reviewed Kitchen state or actions change', async () => {
  const { rehearsalBinding, needsPotChangeAcknowledgement } = await deploy;
  const deployed = { implementation: addr(9), router: addr(8), fee: 9n };
  const plan = {
    current: deployed, fee: 9n, probeBefore: addr(5), probe: addr(6), actions: ['upgrade'],
    expected: { router: '0x0123', implementation: '0x0124', kitchen: '0x0125', pot: '0x0126' },
  };
  const bind = (state) => rehearsalBinding('base-testnet', 'ab'.repeat(32), addr(7), target, state);
  assert.equal(needsPotChangeAcknowledgement(plan), true);
  assert.equal(needsPotChangeAcknowledgement({ ...plan, probeBefore: null, actions: ['router', 'implementation', 'kitchen', 'setRouter', 'pot'] }), true);
  assert.equal(needsPotChangeAcknowledgement({ ...plan, probeBefore: plan.probe, actions: ['setRouter'] }), true);
  assert.equal(needsPotChangeAcknowledgement({ ...plan, probeBefore: plan.probe, actions: [] }), false);
  for (const state of [
    { ...plan, fee: 11n, current: { ...deployed, fee: 11n } },
    { ...plan, current: { ...deployed, router: addr(1) } },
    { ...plan, current: { ...deployed, implementation: addr(2) } },
    { ...plan, actions: ['setRouter'] },
  ]) {
    assert.notEqual(bind(state), bind(plan));
  }
});

test('a failed GitHub read reports the gh exit status and HTTP status, never its raw output', async (t) => {
  const { prepareDeployRelease } = await import('../.github/scripts/kitchen-deploy-release.mjs');
  const bin = mkdtempSync(join(tmpdir(), 'kitchen-fake-gh-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho "HTTP 404: Not Found (https://objects.example/asset?X-Amz-Signature=fixture-secret)" >&2\nexit 4\n', { mode: 0o755 });
  const saved = { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN };
  t.after(() => {
    process.env.PATH = saved.PATH;
    if (saved.GH_TOKEN === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = saved.GH_TOKEN;
  });
  Object.assign(process.env, { PATH: `${bin}:${saved.PATH}`, GH_TOKEN: 'fixture-token' });
  assert.throws(() => prepareDeployRelease('kitchen-evm', '1.2.3', join(bin, 'out')),
    error => /Could not read the canonical Kitchen release via GitHub \(gh exit 4, HTTP 404\)$/.test(error.message)
      && !/Signature|objects\.example/.test(error.message));
});

test('a release line without a Dispatcher plans and records only Router, implementation, Kitchen and Pot', async () => {
  const { deploymentRecord, stackPlan } = await deploy;
  const target = { router: `0x${'1'.repeat(40)}`, implementation: `0x${'2'.repeat(40)}`, kitchen: `0x${'3'.repeat(40)}`,
    verificationPot: `0x${'4'.repeat(40)}` };
  const current = { owner: `0x${'5'.repeat(40)}`, implementation: target.implementation, router: target.router, fee: 0n };
  assert.deepEqual(stackPlan({ current: null, installed: {}, target }), ['router', 'implementation', 'kitchen', 'setRouter', 'pot']);
  assert.deepEqual(stackPlan({ current, installed: { router: true, implementation: true, kitchen: true, pot: true }, target }), []);
  const record = deploymentRecord('base-mainnet', 8453, { version: '1.5.1', abis: { sha256: 'a'.repeat(64) } }, target);
  assert.deepEqual(Object.keys(record).filter(key => /^0x/.test(record[key])).sort(),
    ['implementation', 'kitchen', 'router', 'verificationPot']);
});

test('verification binds the release to the dispatched branch exactly as deploy does', async (t) => {
  const { releaseSourceCommit } = await import('../.github/scripts/kitchen-deploy-release.mjs');
  const { release, branchEndpoint, replies, request } = releaseFixture(t);
  const line = 'refs/heads/releases/kitchen-evm/1.2.x';
  assert.equal(releaseSourceCommit(release.package, release.version, request, 'refs/heads/main'), release.commit);
  assert.throws(() => releaseSourceCommit(release.package, release.version, request, 'refs/heads/releases/kitchen-evm/1.3.x'),
    /1\.2\.3 is not on the releases\/kitchen-evm\/1\.3\.x line/);
  replies[branchEndpoint] = { status: 'diverged', merge_base_commit: { sha: 'd'.repeat(40) } };
  assert.throws(() => releaseSourceCommit(release.package, release.version, request, 'refs/heads/main'), /source tag is not on main$/);

  // The verify CLI reads the release through gh before any download: main refuses a line's tag, a line refuses another line's.
  const bin = mkdtempSync(join(tmpdir(), 'kitchen-verify-gh-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const repliesFile = join(bin, 'replies.json');
  writeFileSync(repliesFile, JSON.stringify(replies));
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}
const replies = require(${JSON.stringify(repliesFile)});
const endpoint = process.argv.at(-1).replace('repos/eco-incorp/kitchen/', '');
if (process.argv[2] !== 'api' || !(endpoint in replies)) { console.error('HTTP 404: fixture'); process.exit(1); }
process.stdout.write(JSON.stringify(replies[endpoint]));
`, { mode: 0o755 });
  const verify = ref => spawnSync(process.execPath, [require.resolve('../.github/scripts/evm-verify-kitchen.mjs'), '--prepare-release',
    '--version', release.version, '--chain', 'base-mainnet', '--dir', join(bin, 'out'), '--pot', `0x${'4'.repeat(40)}`], {
    encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, GH_TOKEN: 'fixture-token', GITHUB_REF: ref },
  });
  assert.match(verify('refs/heads/main').stderr, /Kitchen source tag is not on main/);
  assert.match(verify('refs/heads/releases/kitchen-evm/1.3.x').stderr, /1\.2\.3 is not on the releases\/kitchen-evm\/1\.3\.x line/);
  assert.match(verify(line).stderr, /Could not read the branch rules of releases\/kitchen-evm\/1\.2\.x/);
  // Offline modes refuse another line's release before reading anything.
  const offline = spawnSync(process.execPath, [require.resolve('../.github/scripts/evm-verify-kitchen.mjs'), '--preflight',
    '--version', release.version, '--chain', 'base-mainnet', '--dir', join(bin, 'out'), '--root', bin, '--pot', `0x${'4'.repeat(40)}`], {
    encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_REF: 'refs/heads/releases/kitchen-evm/1.3.x' },
  });
  assert.match(offline.stderr, /1\.2\.3 is not on the releases\/kitchen-evm\/1\.3\.x line/);
});
