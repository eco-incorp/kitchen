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
const block = (number, digit, parent) => ({ number: `0x${number.toString(16)}`, hash: hash(digit), ...(parent && { parentHash: hash(parent) }) });
// `list[i]` on the i-th read, then the last entry for every later read.
const sequence = (...list) => {
  let reads = 0;
  return () => list[Math.min(reads++, list.length - 1)];
};

// Time passes only when the code sleeps, or when a test says that a read takes time.
async function fakeClock(budget) {
  const { phaseBudget, startClock } = await deploy;
  let time = 0;
  const waits = [];
  const clock = startClock(budget ?? phaseBudget, { now: () => time, pause: async (ms) => {
    waits.push(ms);
    time += ms;
  } });
  return { clock, waits, spend: (ms) => { time += ms; }, elapsed: () => time };
}

// Writes through the real apply path. `cast` is a stub that records each send and returns the receipt the node gave then.
async function applyWrites(t, { actions = ['router'], sent, receipt, blocks, latest, clock }) {
  const { applyPlan } = await deploy;
  const { deployer } = require('../.github/evm-deploy-identity.json');
  const from = deployer.toLowerCase();
  const factory = addr(7);
  const bin = mkdtempSync(join(tmpdir(), 'apply-writes-'));
  const path = process.env.PATH;
  const log = console.log;
  const lines = [];
  t.after(() => {
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true });
  });
  const full = fields => ({ transactionHash: hash('a'), blockNumber: '0x11', status: '0x1', from, to: factory, ...fields });
  const cast = join(bin, 'cast');
  const sends = join(bin, 'sends');
  writeFileSync(sends, '');
  writeFileSync(cast, `#!/bin/sh\nif [ "$1" = wallet ]; then echo ${from}; else echo send >> '${sends}'; echo '${JSON.stringify(full(sent))}'; fi\n`);
  chmodSync(cast, 0o755);
  process.env.PATH = `${bin}:${path}`;

  const rpc = async (method, [first]) => {
    if (method === 'eth_getTransactionReceipt') return full(await receipt());
    if (method === 'eth_getBlockByNumber') {
      const found = first === 'latest' ? latest : blocks[first];
      return typeof found === 'function' ? found() : found ?? null;
    }
    if (method === 'eth_getCode') return readFileSync(sends, 'utf8') && first !== target.kitchen ? '0x6001' : '0x';
    if (method === 'eth_call') return `0x${target[first.data === '0x01' ? 'router' : 'implementation'].slice(2).padStart(64, '0')}`;
    return assert.fail(`unexpected ${method}`);
  };
  const count = () => readFileSync(sends, 'utf8').split('\n').length - 1;
  console.log = line => lines.push(line);
  try {
    const last = await applyPlan({ rpc, endpoint: 'http://localhost', chain: 'optimism-mainnet', target, owner: from,
      rehearsal: { actions, current: null, fee: 0n, expected: { router: '0x6001', implementation: '0x6001' }, txs: {
        router: { from, to: factory, data: '0x01' }, implementation: { from, to: factory, data: '0x02' } } },
      env: { EVM_DEPLOYER_PRIVATE_KEY: hash('1') }, recheckCompatibility: async () => {}, minimumBlock: head, clock });
    return { last, sends: count(), lines };
  } catch (error) {
    return { error, sends: count(), lines };
  } finally {
    console.log = log;
  }
}

const head = block(16, 'b');
const chain = { '0x10': head, '0x11': block(17, 'd'), '0x12': block(18, 'e', 'd') };

test('a preconfirmed receipt is read again until its block is sealed', async (t) => {
  const { clock, waits } = await fakeClock();
  const { last, sends } = await applyWrites(t, { clock, sent: { blockHash: hash('c') }, latest: head, blocks: chain,
    receipt: sequence({ blockHash: hash('c') }, { blockHash: hash('d') }) });
  assert.deepEqual(last, block(17, 'd'));
  assert.equal(sends, 1);
  assert.deepEqual(waits, [5000]);
});

test('a receipt that never matches a sealed block stops the deployment', async (t) => {
  const { clock, elapsed } = await fakeClock();
  const { error } = await applyWrites(t, { clock, sent: { blockHash: hash('c') }, latest: head, blocks: chain,
    receipt: () => ({ blockHash: hash('c') }) });
  assert.match(error.message, /could not be confirmed in a sealed block/);
  assert.ok(elapsed() <= 120_000);
});

test('a transaction that fails once its block is sealed stops the deployment', async (t) => {
  const { clock } = await fakeClock();
  const { error } = await applyWrites(t, { clock, sent: { blockHash: hash('c') }, latest: head, blocks: chain,
    receipt: sequence({ blockHash: hash('c') }, { blockHash: hash('d'), status: '0x0' }) });
  assert.match(error.message, /unsuccessful deployment receipt/);
});

test('a lagging write provider gets time to catch up, and stops the deployment if it does not', async (t) => {
  const behind = block(15, '9');
  const sealed = { blockHash: hash('d') };
  const recovered = await fakeClock();
  const { sends } = await applyWrites(t, { clock: recovered.clock, sent: sealed, receipt: () => sealed, blocks: chain,
    latest: sequence(behind, head) });
  assert.equal(sends, 1);
  assert.deepEqual(recovered.waits, [5000]);

  const stuck = await fakeClock();
  const stopped = await applyWrites(t, { clock: stuck.clock, sent: sealed, receipt: () => sealed, blocks: chain, latest: behind });
  assert.match(stopped.error.message, /write provider is behind/);
  assert.equal(stopped.sends, 0);
});

test('no further transaction is sent while the last receipt block is not canonical', async (t) => {
  const actions = ['router', 'implementation'];
  const sealed = { blockHash: hash('d') };
  const agreed = await applyWrites(t, { actions, sent: sealed, receipt: () => sealed, clock: (await fakeClock()).clock,
    blocks: chain, latest: sequence(head, block(18, 'e')) });
  assert.equal(agreed.error, undefined);
  assert.equal(agreed.sends, 2);

  const replaced = block(17, 'f');
  const views = {
    'the numbered and newest blocks both disagree with the receipt': { blocks: { ...chain, '0x11': replaced }, latest: sequence(head, replaced) },
    'the block is replaced after it was sealed and the newest block is higher': {
      blocks: { ...chain, '0x11': sequence(block(17, 'd'), replaced) }, latest: sequence(head, block(18, 'e')) },
    'only the newest block at the same height disagrees': { blocks: chain, latest: sequence(head, replaced) },
  };
  for (const [name, view] of Object.entries(views)) {
    const { error, sends } = await applyWrites(t, { actions, sent: sealed, receipt: () => sealed, clock: (await fakeClock()).clock, ...view });
    assert.ok(error, name);
    assert.equal(sends, 1, name);
  }
});

test('every stop after a send names the transaction', async (t) => {
  const sealed = { blockHash: hash('d') };
  const failures = {
    'receipt reads fail': { sent: sealed, receipt: () => { throw new Error('EVM provider rejected or failed'); } },
    'the send returned a failed receipt': { sent: { ...sealed, status: '0x0' }, receipt: () => sealed },
  };
  for (const [name, failure] of Object.entries(failures)) {
    const { error, lines } = await applyWrites(t, { ...failure, clock: (await fakeClock()).clock, blocks: chain, latest: head });
    assert.ok(error, name);
    assert.ok(lines.some(line => line.includes(hash('a'))), name);
  }
});

test('nothing is sent without time left to confirm it', async (t) => {
  const { clock } = await fakeClock(5 * 60_000);
  const { error, sends } = await applyWrites(t, { clock, sent: {}, receipt: () => ({}), blocks: chain, latest: head });
  assert.match(error.message, /Not enough time left/);
  assert.equal(sends, 0);
});

// Settles after a write in block 17 unless a case says otherwise. `safe` is what the provider returns for that tag.
async function settle({ safe, blocks = chain, verifyInstalled = async () => {} }) {
  const { settledBlock } = await deploy;
  const { clock, waits } = await fakeClock();
  const rpc = async (_, [number]) => {
    const found = number === 'safe' ? safe : blocks[number];
    return typeof found === 'function' ? found() : found ?? null;
  };
  return { waits, settled: await settledBlock(rpc, { tag: 'safe', lastWrite: block(17, 'd'), verifyInstalled }, clock) };
}

test('evidence waits for a settled block at or after the last write', async () => {
  const { settled, waits } = await settle({ safe: sequence(null, head, block(18, 'e')) });
  assert.deepEqual(settled, block(18, 'e'));
  assert.deepEqual(waits, [10_000, 10_000]);
  await assert.rejects(settle({ safe: head }), /last write is not safe yet/);
});

test('failed reads of the settled block never pass', async () => {
  await assert.rejects(settle({ safe: () => { throw new Error('EVM provider rejected or failed eth_getBlockByNumber'); } }));
  await assert.rejects(settle({ safe: null }));
});

test('a settled block that conflicts with the chain at the same height never passes', async () => {
  await assert.rejects(settle({ safe: block(17, 'f') }));
});

test('a settled block never passes once the last write was replaced or the installed state differs', async () => {
  await assert.rejects(settle({ safe: block(18, 'e'), blocks: { ...chain, '0x11': block(17, 'f') } }), /no longer in the canonical chain/);
  await assert.rejects(settle({ safe: block(18, 'e'), verifyInstalled: async () => { throw new Error('Final router runtime mismatch'); } }),
    /Final router runtime mismatch/);
});

test('record and receipt recovery pass at an already settled installation, however far that block trails', async () => {
  const { settledBlock } = await deploy;
  const { clock, waits } = await fakeClock();
  const settled = block(17, 'd');
  const rpc = async (_, [number]) => {
    assert.notEqual(number, 'latest', 'recovery must not chase the newest block');
    return settled;
  };
  const verified = [];
  assert.deepEqual(await settledBlock(rpc, { tag: 'finalized', verifyInstalled: async at => verified.push(at) }, clock), settled);
  assert.deepEqual(verified, [settled]);
  assert.deepEqual(waits, []);
});

test('waiting and slow reads stay inside the budget, which stays inside both job limits', async () => {
  const { phaseBudget, readRpc, settledBlock } = await deploy;
  const { clock, spend, elapsed } = await fakeClock();
  const timeouts = [];
  const { timeout } = AbortSignal;
  AbortSignal.timeout = (ms) => {
    timeouts.push(ms);
    return timeout.call(AbortSignal, ms);
  };
  try {
    // Every read uses all the time it is given, then answers with a settled block that is still too old.
    const rpc = readRpc('https://rpc.example', async () => {
      spend(timeouts.at(-1));
      return { ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result: head }) };
    }, clock);
    await assert.rejects(settledBlock(rpc, { tag: 'safe', lastWrite: block(17, 'd'), verifyInstalled: async () => {} }, clock));
    assert.ok(elapsed() <= phaseBudget, `took ${elapsed()} ms`);
    spend(phaseBudget);
    const calls = timeouts.length;
    await assert.rejects(rpc('eth_chainId'), /time budget ran out/);
    assert.equal(timeouts.length, calls);
  } finally {
    AbortSignal.timeout = timeout;
  }

  const { jobs } = require('js-yaml').load(readFileSync(join(__dirname, '../.github/workflows/deploy-kitchen-evm.yml'), 'utf8'));
  for (const job of ['apply', 'receipt']) assert.ok(jobs[job]['timeout-minutes'] * 60_000 >= phaseBudget + 10 * 60_000, job);
});

// Runs inside the deploy phase, before it: answers its RPC reads from a recorded run, offline. SAFE_READS limits how many
// reads of the `safe` block succeed. After the last one, the clock jumps past the phase budget instead of waiting for it.
async function replayRpc() {
  const { createHash } = await import('node:crypto');
  const { readFileSync } = await import('node:fs');
  const { block, cookProbe, responses, values } = JSON.parse(readFileSync(process.env.REPLAY, 'utf8'));
  const now = performance.now.bind(performance);
  let safeReads = Number(process.env.SAFE_READS ?? Infinity);
  let skipped = 0;
  performance.now = () => now() + skipped;

  const answer = (method, params) => {
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === 'safe' && safeReads-- <= 0) {
        skipped = 24 * 60 * 60_000;
        throw new Error('injected transport failure');
      }

      if (['latest', 'safe', block.number].includes(params[0])) return block;
    }

    const [call] = params;
    if (method === 'eth_call' && !call.to && call.value !== undefined) return values[cookProbe];
    const index = responses[createHash('sha256').update(JSON.stringify([method, params])).digest('hex')];
    if (index === undefined) throw new Error(`no recorded answer for ${method}`);

    return values[index];
  };

  globalThis.fetch = async (_, { body }) => {
    const { method, params } = JSON.parse(body);
    const result = answer(method, params);

    return { ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result }) };
  };
}

test('a receipt-only run writes the receipt only from a settled block', async (t) => {
  const { checkedDeployRelease } = await import('../.github/scripts/kitchen-deploy-release.mjs');
  const replay = join(__dirname, 'fixtures/kitchen-evm-1.5.2-base-receipt.json');
  const { release } = JSON.parse(readFileSync(replay, 'utf8'));
  const root = mkdtempSync(join(tmpdir(), 'receipt-only-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'kitchen-release'));
  for (const [name, bytes] of Object.entries(release)) writeFileSync(join(root, 'kitchen-release', name), bytes);
  const { binding } = checkedDeployRelease('kitchen-evm', '1.5.2', join(root, 'kitchen-release'));

  const receiptOnly = (env = {}) => {
    const { status, stderr } = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(`await (${replayRpc})()`)}`,
      join(__dirname, '../.github/scripts/evm-kitchen-deploy.mjs'), '--receipt'], { cwd: root, encoding: 'utf8', timeout: 60_000, env: {
      PATH: process.env.PATH, REPLAY: replay, VERSION: '1.5.2', COUNTERPART_VERSION: '1.5.2', CHAIN: 'base-mainnet',
      KITCHEN_OWNER: require('../.github/evm-deploy-identity.json').deployer, INITIAL_EXECUTION_FEE_WEI: '1',
      EXPECTED_DEPLOY_BINDING: binding, ALCHEMY_API_KEY: 'replay', GITHUB_OUTPUT: join(root, 'output'), ...env } });
    return { status, stderr, receipts: readdirSync(root).filter(name => name.startsWith('installed-pair-')) };
  };

  for (const [reads, reason] of [['0', /failed eth_getBlockByNumber/], ['1', /could not be verified at a safe block/]]) {
    const { status, stderr, receipts } = receiptOnly({ SAFE_READS: reads });
    assert.deepEqual(receipts, [], `${reads} safe reads`);
    assert.equal(status, 1);
    assert.match(stderr, reason);
  }

  // The same receipt that the Base mainnet deploy run uploaded.
  const { status, stderr, receipts } = receiptOnly();
  assert.equal(status, 0, stderr);
  assert.deepEqual(receipts, ['installed-pair-v1-base-mainnet-kitchen-1.5.2-counterpart-1.5.2-8afe59e2c36f571a.json']);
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
