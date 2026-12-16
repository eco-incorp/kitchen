const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { PublicKey } = require('@solana/web3.js');
const { decodeAbiParameters, encodeAbiParameters, getContractAddress, keccak256, toFunctionSelector, zeroAddress } = require('viem');

const library = import('../.github/scripts/kitchen-pair-receipt.mjs');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const at = digit => `0x${digit.repeat(40)}`;
const key = seed => new PublicKey(Buffer.alloc(32, seed)).toBase58();
const answer = `0x${'90'.padStart(64, '0')}`;

const evm = {
  target: { family: 'evm', name: 'base-testnet', identity: '84532' },
  kitchen: { version: '1.6.0', manifestSha256: 'a'.repeat(64), addressesSha256: 'b'.repeat(64), artifactSha256: 'c'.repeat(64),
    router: at('4'), implementation: at('3'), kitchen: at('2'), verificationPot: at('1') },
  counterpart: { version: '1.5.0', address: at('9'), runtimeSha256: 'd'.repeat(64), probe: 'arithmetic-v1' },
};
const svm = {
  target: { family: 'svm', name: 'solana-testnet', identity: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY' },
  kitchen: { version: '1.2.0', manifestSha256: 'a'.repeat(64), artifactSha256: 'c'.repeat(64), addressesSha256: 'b'.repeat(64),
    program: key(1), programData: key(2), authority: key(3) },
  counterpart: { version: '1.4.1', address: key(4), runtimeSha256: 'd'.repeat(64), probe: 'arithmetic-v1', elfLength: 201440, authority: null },
};
const installed = pair => ({ status: 'installed-pair', counterpart: pair.counterpart, pairBinding: 'e'.repeat(64) });

test('EVM receipts preserve handler results and the two profile pins', async () => {
  const { installedPairReceipt, parseReceipt } = await library;
  const kitchenProfileHash = `0x${'a'.repeat(64)}`;
  const engineProfileHash = `0x${'b'.repeat(64)}`;
  const skip = { status: 'skipped', kitchenProfileHash, engineProfileHash };
  const receipt = installedPairReceipt(evm.target, evm.kitchen, installed(evm), skip);
  assert.deepEqual(parseReceipt(receipt.bytes, receipt.name).handlerRoundTrip, skip);
  const pass = installedPairReceipt(evm.target, evm.kitchen, installed(evm),
    { ...skip, status: 'required', engineProfileHash: kitchenProfileHash });
  assert.equal(parseReceipt(pass.bytes, pass.name).handlerRoundTrip.status, 'passed');
  assert.throws(() => installedPairReceipt(evm.target, evm.kitchen, installed(evm),
    { ...skip, status: 'required' }), /profile mismatch/);
  assert.throws(() => installedPairReceipt(svm.target, svm.kitchen, installed(svm), skip), /EVM-only/);
});

test('EVM receipts record a provenance-gated handler round trip without an engine profile', async () => {
  const { installedPairReceipt, parseReceipt } = await library;
  const kitchenProfileHash = `0x${'a'.repeat(64)}`;
  const probe = { status: 'required', gate: 'provenance', kitchenProfileHash };
  const receipt = installedPairReceipt(evm.target, evm.kitchen, installed(evm), probe);
  assert.deepEqual(parseReceipt(receipt.bytes, receipt.name).handlerRoundTrip, { status: 'passed', gate: 'provenance', kitchenProfileHash });
  assert.throws(() => installedPairReceipt(evm.target, evm.kitchen, installed(evm), { ...probe, status: 'skipped' }), /handlerRoundTrip/);
  assert.throws(() => installedPairReceipt(evm.target, evm.kitchen, installed(evm),
    { ...probe, engineProfileHash: kitchenProfileHash }), /handlerRoundTrip fields/);
});

test('only a confirmed installed pair yields a receipt, and the same pair always yields the same bytes', async () => {
  const { COOKS, installedPairReceipt, parseReceipt } = await library;
  for (const pair of [evm, svm]) {
    const { name, bytes } = installedPairReceipt(pair.target, pair.kitchen, installed(pair));
    assert.equal(name, `installed-pair-v1-${pair.target.name}-kitchen-${pair.kitchen.version}-counterpart-${pair.counterpart.version}-${sha256(bytes).slice(0, 16)}.json`);
    const receipt = parseReceipt(bytes, name);
    assert.equal(receipt.schema, 'kitchen-installed-pair-receipt/v1');
    assert.deepEqual(receipt.cooks, COOKS[pair.target.family]);
    assert.ok(!/fee|plan|block|slot|binding|run/i.test(Object.keys(receipt).join()), 'no run-specific evidence');
    // A later run of the same pair, with a different plan, fee or pair binding, reproduces the bytes.
    const again = installedPairReceipt(pair.target, { ...pair.kitchen }, { ...installed(pair), pairBinding: 'f'.repeat(64) });
    assert.ok(again.bytes.equals(bytes));
    assert.ok(!installedPairReceipt(pair.target, { ...pair.kitchen, version: '9.9.9' }, installed(pair)).bytes.equals(bytes));
  }
  // A rehearsal, and every unpaired bootstrap, repair or record recovery, has no receipt.
  for (const result of [{ ...installed(evm), status: 'rehearsal' }, { status: 'bootstrap' }, { status: 'repair' },
    { status: 'record-recovery' }, { status: 'installed-pair' }]) {
    assert.throws(() => installedPairReceipt(evm.target, evm.kitchen, result), /only a confirmed installed pair/);
  }
  assert.throws(() => installedPairReceipt({ ...evm.target, identity: '8453' }, evm.kitchen, installed(evm)), /tracked network/);
  assert.throws(() => installedPairReceipt(evm.target, { ...evm.kitchen, kitchen: zeroAddress }, installed(evm)), /kitchen\.kitchen/);
  assert.throws(() => installedPairReceipt(evm.target, evm.kitchen, installed(svm)), /counterpart/);
});

test('a recorded receipt is refused unless it names exactly the expected target, install, release and counterpart', async () => {
  const { installedPairReceipt, parseReceipt, requireReceiptFor } = await library;
  const { name, bytes } = installedPairReceipt(evm.target, evm.kitchen, installed(evm));
  assert.equal(requireReceiptFor(bytes, evm).status, 'installed-pair');
  const wrong = [
    [{ target: { ...evm.target, name: 'base-mainnet', identity: '8453' } }, /target differs/],
    [{ kitchen: { ...evm.kitchen, kitchen: at('7') } }, /kitchen differs/],
    [{ kitchen: { ...evm.kitchen, artifactSha256: '0'.repeat(64) } }, /kitchen differs/],
    [{ counterpart: { ...evm.counterpart, runtimeSha256: '0'.repeat(64) } }, /counterpart differs/],
  ];
  for (const [change, error] of wrong) assert.throws(() => requireReceiptFor(bytes, { ...evm, ...change }), error);
  assert.throws(() => parseReceipt(Buffer.concat([bytes, Buffer.from('\n')]), name), /not canonical/);
  assert.throws(() => parseReceipt(bytes, name.replace('1.5.0', '1.4.0')), /file name/);
  const extra = JSON.parse(bytes);
  extra.cooks = ['fixed-private:installed-pot'];
  assert.throws(() => parseReceipt(Buffer.from(`${JSON.stringify(extra, null, 2)}\n`)), /cooks/);
});

// A GitHub API stand-in for one approved, successful deploy run with one unarchived receipt artifact.
function github(receipt, change = {}) {
  const runId = 4242;
  const headSha = 'f'.repeat(40);
  const state = {
    run: { id: runId, path: '.github/workflows/deploy-kitchen-evm.yml', repository: { full_name: 'eco-incorp/kitchen' },
      event: 'workflow_dispatch', head_branch: 'main', run_attempt: 1, status: 'completed', conclusion: 'success', head_sha: headSha },
    approvals: [{ state: 'approved', environments: [{ name: 'release-deploy' }] }],
    compare: { status: 'ahead' },
    artifacts: { artifacts: [{ id: 77, name: receipt.name, expired: false, workflow_run: { id: runId, head_sha: headSha },
      digest: `sha256:${sha256(receipt.bytes)}` }] },
    download: receipt.bytes,
  };
  for (const [field, value] of Object.entries(change)) state[field] = typeof value === 'function' ? value(state[field]) : value;
  const seen = [];
  const reply = (body, status = 200, headers = {}) => ({ ok: status < 300, status, headers: { get: name => headers[name] ?? null },
    json: async () => body, arrayBuffer: async () => body });
  const request = async (url, options) => {
    seen.push([url, options.headers?.authorization]);
    const path = url.replace('https://api.github.com/repos/eco-incorp/kitchen/', '');
    if (url === 'https://storage.example/receipt') return reply(state.download);
    if (path === `actions/runs/${runId}`) return reply(state.run);
    if (path === `actions/runs/${runId}/approvals`) return reply(state.approvals);
    if (path === `compare/${headSha}...${state.run.head_branch}`) return reply(state.compare);
    if (path.startsWith(`actions/runs/${runId}/artifacts?`)) return reply(state.artifacts);
    if (path === 'actions/artifacts/77/zip') return reply(null, 302, { location: 'https://storage.example/receipt' });
    throw new Error(`unexpected GitHub request ${path}`);
  };
  return { runId, request, seen };
}

test('recording reads back an approved deploy run and its artifact digest, independent of release mutability', async t => {
  const { checkTracked, installedPairReceipt, recordReceipt, verifyRecorded } = await library;
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-receipts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const receipt = installedPairReceipt(evm.target, evm.kitchen, installed(evm));
  // The same bytes come from a paired apply and from a record-only recovery against an immutable release that
  // already holds its deployment record: recording never reads or writes a release.
  const { runId, request, seen } = github(receipt);
  assert.deepEqual(await recordReceipt({ dir, runId, name: receipt.name, token: 'read-token', request }), { name: receipt.name, recorded: true, runId });
  assert.ok(seen.every(([url]) => !url.includes('/releases')));
  assert.ok(seen.filter(([url]) => url.startsWith('https://storage.example')).every(([, auth]) => auth === undefined),
    'artifact storage receives no GitHub credential');
  assert.ok(readFileSync(join(dir, receipt.name)).equals(receipt.bytes));
  const provenance = JSON.parse(readFileSync(join(dir, receipt.name.replace(/\.json$/, '.provenance.json'))));
  assert.deepEqual(provenance, { schema: 'kitchen-installed-pair-provenance/v1', receipt: receipt.name,
    receiptSha256: sha256(receipt.bytes), repository: 'eco-incorp/kitchen', workflow: '.github/workflows/deploy-kitchen-evm.yml',
    ref: 'refs/heads/main', headSha: 'f'.repeat(40), runId, runAttempt: 1, environment: 'release-deploy', artifactId: 77,
    artifactDigest: `sha256:${sha256(receipt.bytes)}` });
  assert.equal(checkTracked({ dir }).count, 1);
  // Replaying the same run, or a later run of the same install, keeps the first evidence and changes nothing.
  const before = readFileSync(join(dir, receipt.name.replace(/\.json$/, '.provenance.json')));
  assert.deepEqual(await recordReceipt({ dir, runId, name: receipt.name, token: 'read-token', request }), { name: receipt.name, recorded: false, runId });
  const later = github(receipt, { run: run => ({ ...run, id: 5151 }), artifacts: list => ({ artifacts: [{ ...list.artifacts[0], workflow_run: { ...list.artifacts[0].workflow_run, id: 5151 } }] }) });
  const laterRequest = (url, options) => later.request(url.replace('/runs/5151', `/runs/${later.runId}`), options);
  assert.deepEqual(await recordReceipt({ dir, runId: 5151, name: receipt.name, token: 'read-token', request: laterRequest }),
    { name: receipt.name, recorded: false, runId });
  assert.ok(readFileSync(join(dir, receipt.name.replace(/\.json$/, '.provenance.json'))).equals(before));
  assert.equal((await verifyRecorded({ dir, name: receipt.name, token: 'read-token', request })).runId, runId);
  const other = installedPairReceipt(evm.target, { ...evm.kitchen, kitchen: at('8') }, installed(evm));
  await assert.rejects(verifyRecorded({ dir, name: receipt.name, token: 'read-token', request: github(receipt, { download: other.bytes }).request }),
    /differ from the GitHub digest/);
});

test('a changed installed identity is a separate receipt, and an interrupted recording completes on rerun', async t => {
  const { checkTracked, installedPairReceipt, recordReceipt } = await library;
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-receipts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = installedPairReceipt(evm.target, evm.kitchen, installed(evm));
  const second = installedPairReceipt(evm.target, { ...evm.kitchen, kitchen: at('8'), verificationPot: at('6') }, installed(evm));
  assert.notEqual(first.name, second.name, 'same versions and target, different install');
  for (const receipt of [first, second]) {
    const { runId, request } = github(receipt);
    assert.equal((await recordReceipt({ dir, runId, name: receipt.name, token: 'read-token', request })).recorded, true);
  }
  assert.equal(checkTracked({ dir }).count, 2);
  // A recording stopped after the receipt and before its provenance finishes when run again.
  rmSync(join(dir, second.name.replace(/\.json$/, '.provenance.json')));
  assert.throws(() => checkTracked({ dir }), /has no provenance/);
  const { runId, request } = github(second);
  assert.equal((await recordReceipt({ dir, runId, name: second.name, token: 'read-token', request })).recorded, true);
  assert.equal(checkTracked({ dir }).count, 2);
  // A file whose name lacks its digest is not a receipt.
  writeFileSync(join(dir, 'installed-pair-v1-base-testnet-kitchen-1.6.0-counterpart-1.5.0.json'), first.bytes);
  assert.throws(() => checkTracked({ dir }), /not an installed-pair receipt name|has no provenance/);
});

test('recording refuses an ineligible run, a mismatched artifact and the wrong bytes', async () => {
  const { fetchVerifiedReceipt, installedPairReceipt } = await library;
  const receipt = installedPairReceipt(evm.target, evm.kitchen, installed(evm));
  const other = installedPairReceipt(evm.target, { ...evm.kitchen, kitchen: at('8') }, installed(evm));
  const cases = [
    [{ run: run => ({ ...run, run_attempt: 2 }) }, /first-attempt main dispatch/],
    [{ run: run => ({ ...run, conclusion: 'failure' }) }, /first-attempt main dispatch/],
    [{ run: run => ({ ...run, head_branch: 'feature' }) }, /first-attempt main dispatch/],
    [{ run: run => ({ ...run, path: '.github/workflows/kitchen-compatibility.yml' }) }, /first-attempt main dispatch/],
    [{ run: run => ({ ...run, event: 'push' }) }, /first-attempt main dispatch/],
    [{ approvals: [] }, /no approval/],
    [{ approvals: [{ state: 'rejected', environments: [{ name: 'release-deploy' }] }] }, /no approval/],
    [{ compare: { status: 'diverged' } }, /not on main/],
    [{ artifacts: list => ({ artifacts: [{ ...list.artifacts[0], expired: true }] }) }, /single unexpired artifact/],
    [{ artifacts: list => ({ artifacts: [{ ...list.artifacts[0], workflow_run: { id: 4242, head_sha: '0'.repeat(40) } }] }) },
      /single unexpired artifact/],
    [{ artifacts: list => ({ artifacts: [...list.artifacts, list.artifacts[0]] }) }, /single unexpired artifact/],
    [{ download: other.bytes }, /differ from the GitHub digest/],
    [{ run: run => ({ ...run, path: '.github/workflows/deploy-kitchen-svm.yml' }) }, /family differs/],
  ];
  for (const [change, error] of cases) {
    const { runId, request } = github(receipt, change);
    await assert.rejects(fetchVerifiedReceipt({ runId, name: receipt.name, token: 'read-token', request }), error);
  }
  // Another pair's receipt, carrying its own correct digest, under this pair's name is still the wrong receipt.
  const older = installedPairReceipt(evm.target, evm.kitchen, installed({ counterpart: { ...evm.counterpart, version: '1.4.9' } }));
  const swapped = github(older, { artifacts: list => ({ artifacts: [{ ...list.artifacts[0], name: receipt.name }] }) });
  await assert.rejects(fetchVerifiedReceipt({ runId: swapped.runId, name: receipt.name, token: 'read-token', request: swapped.request }),
    /file name/);
  await assert.rejects(fetchVerifiedReceipt({ runId: 4242, name: receipt.name, token: '', request: github(receipt).request }), /GH_TOKEN/);
});

test('a maintenance-line deploy receipt is recorded and verified only on its own line', async t => {
  const { fetchVerifiedReceipt, installedPairReceipt, recordReceipt, verifyRecorded } = await library;
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-receipts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const receipt = installedPairReceipt(evm.target, evm.kitchen, installed(evm));
  const branch = `releases/kitchen-evm/${evm.kitchen.version.split('.').slice(0, 2).join('.')}.x`;
  const onLine = (on = branch, change = {}) => github(receipt, { run: run => ({ ...run, head_branch: on }), ...change });
  const options = { name: receipt.name, token: 'read-token' };
  const line = onLine();
  assert.equal((await recordReceipt({ ...options, dir, branch, runId: line.runId, request: line.request })).recorded, true);
  assert.ok(line.seen.some(([url]) => url.endsWith(`compare/${'f'.repeat(40)}...${branch}`)));
  const provenance = JSON.parse(readFileSync(join(dir, receipt.name.replace(/\.json$/, '.provenance.json'))));
  assert.equal(provenance.ref, `refs/heads/${branch}`);
  assert.equal((await verifyRecorded({ ...options, dir, branch, request: line.request })).runId, line.runId);
  // The line's receipt is refused on main and on any other line.
  await assert.rejects(verifyRecorded({ ...options, dir, request: line.request }), /recorded from refs\/heads\/releases\/kitchen-evm\/.*, not main/);
  await assert.rejects(verifyRecorded({ ...options, dir, branch: 'releases/kitchen-evm/9.9.x', request: line.request }), /not releases\/kitchen-evm\/9\.9\.x/);
  for (const [on, recordAs, error] of [
    [branch, 'main', /first-attempt main dispatch/],
    ['releases/kitchen-evm/9.9.x', 'releases/kitchen-evm/9.9.x', /Kitchen release is not on releases\/kitchen-evm\/9\.9\.x/],
    ['releases/kitchen-svm/1.1.x', 'releases/kitchen-svm/1.1.x', /only on main or a releases\/kitchen-evm/],
    [branch, 'releases/kitchen-evm/9.9.x', /first-attempt releases\/kitchen-evm\/9\.9\.x dispatch/],
  ]) {
    await assert.rejects(fetchVerifiedReceipt({ ...options, branch: recordAs, runId: 4242, request: onLine(on).request }), error);
  }
  const svmRun = onLine(branch, { run: run => ({ ...run, head_branch: branch, path: '.github/workflows/deploy-kitchen-svm.yml' }) });
  await assert.rejects(fetchVerifiedReceipt({ ...options, branch, runId: 4242, request: svmRun.request }), /family differs|not on releases/);
  await assert.rejects(fetchVerifiedReceipt({ ...options, branch, runId: 4242, request: onLine(branch, { compare: { status: 'diverged' } }).request }),
    /run commit is not on releases\/kitchen-evm/);
  // A main receipt is refused on a line.
  const mainDir = mkdtempSync(join(tmpdir(), 'kitchen-receipts-'));
  t.after(() => rmSync(mainDir, { recursive: true, force: true }));
  const main = github(receipt);
  await recordReceipt({ ...options, dir: mainDir, runId: main.runId, request: main.request });
  await assert.rejects(verifyRecorded({ ...options, dir: mainDir, branch, request: main.request }), /recorded from refs\/heads\/main, not releases/);
});

test('tracked receipts need their provenance and stay append-only', async t => {
  const { checkTracked, installedPairReceipt } = await library;
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-receipts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const receipt = installedPairReceipt(svm.target, svm.kitchen, installed(svm));
  writeFileSync(join(dir, receipt.name), receipt.bytes);
  assert.throws(() => checkTracked({ dir }), /has no provenance/);
  const provenance = { schema: 'kitchen-installed-pair-provenance/v1', receipt: receipt.name, receiptSha256: sha256(receipt.bytes),
    repository: 'eco-incorp/kitchen', workflow: '.github/workflows/deploy-kitchen-svm.yml', ref: 'refs/heads/main',
    headSha: 'f'.repeat(40), runId: 9, runAttempt: 1, environment: 'release-deploy', artifactId: 3, artifactDigest: `sha256:${sha256(receipt.bytes)}` };
  const write = value => writeFileSync(join(dir, receipt.name.replace(/\.json$/, '.provenance.json')), `${JSON.stringify(value, null, 2)}\n`);
  write({ ...provenance, workflow: '.github/workflows/deploy-kitchen-evm.yml' });
  assert.throws(() => checkTracked({ dir }), /does not bind this receipt/);
  write({ ...provenance, receiptSha256: '0'.repeat(64) });
  assert.throws(() => checkTracked({ dir }), /does not bind this receipt/);
  write(provenance);
  const base = '1'.repeat(40);
  assert.deepEqual(checkTracked({ dir, base, git: () => `A\t${dir}/${receipt.name}\nA\t${dir}/${receipt.name.replace(/\.json$/, '.provenance.json')}\n` }),
    { count: 1, added: [receipt.name] });
  assert.deepEqual(checkTracked({ dir, base, git: () => `M\t${dir}/README.md\n` }), { count: 1, added: [] }, 'the README may change');
  for (const status of ['M', 'D', 'T']) {
    assert.throws(() => checkTracked({ dir, base, git: () => `${status}\t${dir}/${receipt.name}\n` }), /append-only/);
  }
});

test('receipt-only verification accepts only an exact installed stack and never writes', async () => {
  const evmDeploy = await import('../.github/scripts/evm-kitchen-deploy.mjs');
  const svmDeploy = await import('../.github/scripts/svm-kitchen-deploy.mjs');
  assert.doesNotThrow(() => evmDeploy.requireReceiptInstall({ actions: [] }));
  for (const actions of [['pot'], ['setRouter', 'pot'], ['router', 'implementation', 'kitchen', 'setRouter', 'pot']]) {
    assert.throws(() => evmDeploy.requireReceiptInstall({ actions }), /exact fully installed Kitchen and fixed Pot; nothing is written/);
  }
  assert.doesNotThrow(() => svmDeploy.requireReceiptInstall({ state: 'current', existingFee: '0' }));
  for (const state of [{ state: 'current', existingFee: null }, { state: 'upgrade', existingFee: '5' }, { state: 'absent', existingFee: null }]) {
    assert.throws(() => svmDeploy.requireReceiptInstall(state), /exact installed bytes and an initialized fee; nothing is written/);
  }
});

test('the installed EVM pair is cooked through fixed Private, dynamic Private and Shared Pots without overrides', async () => {
  const { evmCompatibilityCook } = await import('../.github/scripts/evm-kitchen-deploy.mjs');
  const { predictPot } = await import('../.github/scripts/evm-kitchen-profile.mjs');
  const deployer = require('../.github/evm-deploy-identity.json').deployer.toLowerCase();
  const target = { verificationPot: at('1'), kitchen: at('2'), router: at('4'), dispatcher: at('5') };
  const probe = '0x6080';
  const nonce = 5n;
  const creator = getContractAddress({ from: deployer, nonce }).toLowerCase();
  const results = (salt, change = {}) => {
    const value = { kitchenRouter: target.router, privatePot: predictPot(target.kitchen, creator, salt, false), privateRouter: target.router,
      sharedPot: predictPot(target.kitchen, zeroAddress, salt, true), sharedRouter: target.router,
      privateAnswer: answer, sharedAnswer: answer, ...change };
    return encodeAbiParameters([...Array(5).fill({ type: 'address' }), { type: 'bytes' }, { type: 'bytes' }], Object.values(value));
  };
  const calls = [];
  const blockHash = `0x${'ab'.repeat(32)}`;
  const salts = [];
  const viewWith = (change, hash = blockHash, checkHandler = false) => ({
    hash,
    nonce: async who => { assert.equal(who, deployer); return nonce; },
    call: async (tx, overrides) => {
      calls.push([tx, overrides]);
      if (tx.data === toFunctionSelector('router()')) return encodeAbiParameters([{ type: 'address' }], [target.router]);
      if (tx.to === target.verificationPot) return answer;
      assert.equal(tx.to, undefined);
      assert.equal(tx.from, deployer);
      assert.equal(BigInt(tx.value), checkHandler ? 21n : 14n);
      assert.ok(tx.data.startsWith(probe));
      const [kitchen, engine, program, salt, dispatcher, handler] = decodeAbiParameters(
        [{ type: 'address' }, { type: 'address' }, { type: 'bytes' }, { type: 'bytes32' }, { type: 'address' }, { type: 'bool' }],
        `0x${tx.data.slice(probe.length)}`);
      assert.equal(dispatcher.toLowerCase(), currentTarget.dispatcher ?? zeroAddress);
      assert.equal(handler, checkHandler);
      assert.deepEqual([kitchen.toLowerCase(), engine.toLowerCase(), program], [target.kitchen, evm.counterpart.address, '0xabcd']);
      salts.push([hash, salt]);
      return results(salt, change).toLowerCase();
    },
  });
  let currentTarget = target;
  const rehearsal = { fee: 7n };
  const cooked = await evmCompatibilityCook(viewWith({}), target, rehearsal, evm.counterpart.address, 'abcd', true, probe);
  assert.equal(cooked.toString('hex'), answer.slice(2));
  assert.ok(calls.every(([, overrides]) => overrides === undefined), 'installed cooks use no state overrides');
  assert.equal(calls.filter(([tx]) => tx.to === undefined).length, 1, 'one unsigned probe call');
  // The simulated Pots use a salt bound to the pinned block, so each block checks fresh Pot addresses.
  assert.equal(salts.at(-1)[1], keccak256(encodeAbiParameters([{ type: 'string' }, { type: 'bytes32' }, { type: 'address' }, { type: 'bytes32' }],
    ['sauce:installed-pair-probe', keccak256('0xabcd'), target.router, blockHash])));
  await evmCompatibilityCook(viewWith({}, `0x${'cd'.repeat(32)}`), target, rehearsal, evm.counterpart.address, 'abcd', true, probe);
  assert.notEqual(salts.at(-1)[1], salts.at(-2)[1]);
  const probesBeforeHandlerCheck = salts.length;
  await evmCompatibilityCook(viewWith({}, blockHash, true), target, rehearsal, evm.counterpart.address,
    'abcd', true, probe, true);
  assert.equal(salts.length, probesBeforeHandlerCheck + 1, 'handler check runs one creation probe');
  await assert.rejects(evmCompatibilityCook(viewWith({}, null), target, rehearsal, evm.counterpart.address, 'abcd', true, probe),
    /pinned block hash/);
  // A release without a Dispatcher names none and checks no handler.
  currentTarget = { ...target, dispatcher: undefined };
  await evmCompatibilityCook(viewWith({}), currentTarget, rehearsal, evm.counterpart.address, 'abcd', true, probe);
  await assert.rejects(evmCompatibilityCook(viewWith({}, blockHash, true), currentTarget, rehearsal, evm.counterpart.address,
    'abcd', true, probe, true), /needs a Dispatcher/);
  currentTarget = target;
  // Rehearsal keeps the single fixed-Pot cook.
  calls.length = 0;
  await evmCompatibilityCook(viewWith({}), target, { ...rehearsal, potInstalled: true, after: {} }, evm.counterpart.address, 'abcd', false, probe);
  assert.equal(calls.filter(([tx]) => tx.to === undefined).length, 0);
  const wrong = [
    [{ privateAnswer: `0x${'00'.repeat(32)}` }, /Installed Pot kind cook answer mismatch/],
    [{ sharedAnswer: '0x' }, /Installed Pot kind cook answer mismatch/],
    [{ privateRouter: at('5') }, /Dynamic Private Pot Router mismatch/],
    [{ sharedRouter: at('5') }, /Shared Pot Router mismatch/],
    [{ kitchenRouter: at('5') }, /Installed Kitchen Router mismatch/],
    [{ privatePot: at('6') }, /Dynamic Private Pot address mismatch/],
    [{ sharedPot: at('6') }, /Shared Pot address mismatch/],
  ];
  for (const [change, error] of wrong) {
    await assert.rejects(evmCompatibilityCook(viewWith(change), target, rehearsal, evm.counterpart.address, 'abcd', true, probe), error);
  }
});

test('deploy jobs upload one unarchived receipt before publishing a record, and receipt-only runs never write', () => {
  const { load } = require('js-yaml');
  for (const family of ['evm', 'svm']) {
    const workflow = load(readFileSync(join(__dirname, `../.github/workflows/deploy-kitchen-${family}.yml`), 'utf8'));
    assert.equal(workflow.on.workflow_dispatch.inputs.receipt_only.default, false);
    for (const job of ['preflight', 'apply']) assert.match(workflow.jobs[job].if, / && !inputs\.receipt_only$/, job);
    for (const job of ['apply', 'receipt']) {
      const steps = workflow.jobs[job].steps;
      const upload = steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
      assert.match(upload.uses, /^actions\/upload-artifact@[a-f0-9]{40}$/);
      assert.equal(upload.if, "inputs.engine_version != ''");
      assert.deepEqual(upload.with, { path: 'installed-pair-v1-*.json', archive: false, 'if-no-files-found': 'error', 'retention-days': 90 });
      const confirm = steps[steps.indexOf(upload) + 1];
      assert.equal(confirm.env.ARTIFACT_DIGEST, '${{ steps.receipt.outputs.artifact-digest }}');
      const verify = steps.findIndex(step => /--apply$|--receipt$|deploy\.mjs (?:apply|receipt)$/.test(step.run ?? ''));
      assert.ok(verify >= 0 && steps.indexOf(upload) > verify, job);
      const publish = steps.findIndex(step => /publish/.test(step.run ?? ''));
      if (job === 'apply') assert.ok(publish > steps.indexOf(confirm), 'the receipt is uploaded before the record is published');
    }
    assert.deepEqual(workflow.jobs.apply.permissions, { actions: 'read', contents: 'write' }, 'no new permission');
    const receipt = workflow.jobs.receipt;
    assert.match(receipt.if, /inputs\.receipt_only == true$/);
    assert.equal(receipt.environment, 'release-deploy');
    assert.deepEqual(receipt.permissions, { actions: 'read', contents: 'read' });
    const text = JSON.stringify(receipt);
    assert.doesNotMatch(text, /PRIVATE_KEY|KEYPAIR|publish|--apply|deploy\.mjs apply|--authorize|record_only|contents: write/i);
    assert.match(text, /kitchen-write-approval\.mjs (?:--evm-line )?release-deploy/);
  }
});

const workflow = name => require('js-yaml').load(readFileSync(join(__dirname, `../.github/workflows/${name}.yml`), 'utf8'));
const receiptDir = 'docs/kitchen/deployments/receipts';
async function recordedPair(pair = svm) {
  const { installedPairReceipt } = await library;
  const receipt = installedPairReceipt(pair.target, pair.kitchen, installed(pair));
  const provenance = Buffer.from(`${JSON.stringify({ schema: 'kitchen-installed-pair-provenance/v1', receipt: receipt.name,
    receiptSha256: sha256(receipt.bytes), repository: 'eco-incorp/kitchen', workflow: `.github/workflows/deploy-kitchen-${pair.target.family}.yml`,
    ref: 'refs/heads/main', headSha: 'f'.repeat(40), runId: 4242, runAttempt: 1, environment: 'release-deploy', artifactId: 77,
    artifactDigest: `sha256:${sha256(receipt.bytes)}` }, null, 2)}\n`);
  return { receipt, provenance };
}

test('the trusted receipt workflow runs only base-branch code with a read-only token', () => {
  const { on, permissions, jobs } = workflow('receipt-provenance');
  // pull_request_target runs the default branch's workflow. A merge queue entry (merge_group) runs the entry's
  // workflow, which a pull_request_target run of the base branch's copy has already gated; on both events the
  // verifier itself is checked out at the event's base commit, never the head.
  assert.deepEqual(Object.keys(on), ['pull_request_target', 'merge_group']);
  assert.equal(on.merge_group, null);
  assert.deepEqual(permissions, { actions: 'read', contents: 'read' });
  const [[, job], ...others] = Object.entries(jobs);
  assert.equal(others.length, 0);
  assert.equal(job.permissions, undefined);
  const [checkout, node, verify] = job.steps;
  assert.match(checkout.uses, /^actions\/checkout@[a-f0-9]{40}$/);
  assert.deepEqual(checkout.with, { ref: '${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}',
    'persist-credentials': false });
  assert.match(node.uses, /^actions\/setup-node@[a-f0-9]{40}$/);
  assert.equal(verify.run, 'BASE_REF="${BASE_REF#refs/heads/}" node .github/scripts/kitchen-pair-receipt.mjs check-pr');
  assert.deepEqual(verify.env, { GH_TOKEN: '${{ github.token }}',
    BASE_SHA: '${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}',
    HEAD_SHA: '${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha }}',
    BASE_REF: '${{ github.event.pull_request.base.ref || github.event.merge_group.base_ref }}' });
  assert.equal(job.steps.length, 3);
  assert.ok(!JSON.stringify(jobs).includes('secrets.'));
  // With the base commit missing its verifier, the trusted step fails visibly rather than passing.
  const empty = mkdtempSync(join(tmpdir(), 'kitchen-no-verifier-'));
  try {
    const result = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', verify.run], { cwd: empty, encoding: 'utf8',
      env: { PATH: process.env.PATH, GH_TOKEN: 'read-token', BASE_SHA: 'b'.repeat(40), HEAD_SHA: 'a'.repeat(40) } });
    assert.notEqual(result.status, 0);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

// A synthetic Git object store answering the Git object and compare APIs by immutable IDs.
function gitStore() {
  let counter = 0;
  const id = () => (++counter).toString(16).padStart(40, '0');
  const objects = new Map();
  const blob = bytes => {
    const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    objects.set(sha, { blob: bytes });
    return { mode: '100644', type: 'blob', sha };
  };
  const tree = entries => {
    const sha = id();
    objects.set(sha, { tree: { sha, truncated: false, tree: Object.entries(entries).map(([path, entry]) => ({ path, ...entry })) } });
    return { mode: '040000', type: 'tree', sha };
  };
  // A commit whose receipts directory holds `entries`; `null` leaves the directory out.
  const commit = entries => {
    const receipts = entries && tree(entries);
    const docs = tree({ kitchen: tree({ deployments: tree({ 'README.md': blob(Buffer.from('snapshots\n')), ...(receipts ? { receipts } : {}) }) }) });
    const root = tree({ docs, 'README.md': blob(Buffer.from('Kitchen\n')) });
    const sha = id();
    objects.set(sha, { commit: { sha, tree: { sha: root.sha } } });
    return sha;
  };
  const merges = new Map();
  return { objects, blob, tree, commit, merges };
}

test('the trusted check reads the exact event commits by object ID and accepts only added regular receipt pairs', async () => {
  const { checkCommitRange } = await library;
  const { receipt, provenance } = await recordedPair(evm);
  const provenanceFile = receipt.name.replace(/\.json$/, '.provenance.json');
  const store = gitStore();
  const readme = store.blob(Buffer.from('Receipts\n'));
  const pairEntries = { [receipt.name]: store.blob(receipt.bytes), [provenanceFile]: store.blob(provenance) };
  const seen = [];
  const { request: runs } = github(receipt);
  const request = async (url, options) => {
    const path = url.replace('https://api.github.com/repos/eco-incorp/kitchen/', '');
    seen.push(path);
    const reply = (body, status = 200) => ({ ok: status === 200, status, headers: { get: () => null }, json: async () => body, arrayBuffer: async () => body });
    let match;
    if ((match = /^compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/.exec(path))) {
      const mergeBase = store.merges.get(`${match[1]}...${match[2]}`);
      return mergeBase ? reply({ base_commit: { sha: match[1] }, merge_base_commit: { sha: mergeBase } }) : reply(null, 404);
    }
    if ((match = /^git\/(commits|trees|blobs)\/([a-f0-9]{40})$/.exec(path))) {
      const object = store.objects.get(match[2]);
      const kind = { commits: 'commit', trees: 'tree', blobs: 'blob' }[match[1]];
      if (kind === 'blob') assert.equal(options.headers.accept, 'application/vnd.github.raw+json');
      return object?.[kind] ? reply(object[kind]) : reply(null, 404);
    }
    return runs(url, options);
  };
  const range = (base, head, mergeBase = base) => {
    store.merges.set(`${base}...${head}`, mergeBase);
    seen.length = 0;
    return checkCommitRange({ baseSha: base, headSha: head, token: 'read-token', request });
  };
  const empty = store.commit({ 'README.md': readme });

  // An ordinary pull request: only the README changed, and no blob is read.
  assert.deepEqual(await range(empty, store.commit({ 'README.md': store.blob(Buffer.from('Receipts, edited\n')) })), []);
  assert.ok(!seen.some(path => path.startsWith('git/blobs/')));
  assert.deepEqual(await range(store.commit(null), store.commit(null)), []);

  // An added pair is read by blob ID and verified against its run.
  const head = store.commit({ 'README.md': readme, ...pairEntries });
  assert.deepEqual(await range(empty, head), [receipt.name]);
  assert.deepEqual(seen.filter(path => path.startsWith('git/blobs/')).sort(),
    [pairEntries[receipt.name].sha, pairEntries[provenanceFile].sha].map(sha => `git/blobs/${sha}`).sort());

  // Only the event's exact commits count: a later push to the pull request, and base-branch progress after the merge
  // base, are outside the range.
  store.commit({ 'README.md': readme, ...pairEntries, 'notes.txt': store.blob(Buffer.from('later\n')) });
  const progressedBase = store.commit({ 'README.md': readme, [`${receipt.name.slice(0, -22)}0000000000000000.json`]: store.blob(Buffer.from('{}\n')) });
  assert.deepEqual(await range(progressedBase, head, empty), [receipt.name]);

  const withPair = head;
  const refused = [
    [withPair, { 'README.md': readme, [receipt.name]: store.blob(Buffer.concat([receipt.bytes, Buffer.from(' ')])), [provenanceFile]: pairEntries[provenanceFile] }, /append-only/],
    [withPair, { 'README.md': readme, [provenanceFile]: pairEntries[provenanceFile] }, /append-only/],
    [withPair, { 'README.md': readme }, /append-only/],
    [withPair, null, /append-only/],
    [withPair, { 'README.md': readme, ...pairEntries, [receipt.name]: { ...pairEntries[receipt.name], mode: '100755' } }, /append-only/],
    [empty, { 'README.md': readme, [receipt.name]: { ...pairEntries[receipt.name], mode: '120000' }, [provenanceFile]: pairEntries[provenanceFile] }, /not a regular file/],
    [empty, { 'README.md': readme, [receipt.name]: store.tree({}), [provenanceFile]: pairEntries[provenanceFile] }, /not a regular file/],
    [empty, { 'README.md': readme, [receipt.name]: { ...pairEntries[receipt.name], mode: '100755' }, [provenanceFile]: pairEntries[provenanceFile] }, /not a regular file/],
    [empty, { 'README.md': { ...readme, mode: '120000' } }, /README must be a regular file/],
    [empty, { 'README.md': readme, [receipt.name]: pairEntries[receipt.name] }, /needs its provenance/],
    [empty, { 'README.md': readme, 'notes.txt': store.blob(Buffer.from('x\n')) }, /only receipt pairs/],
  ];
  for (const [base, entries, error] of refused) await assert.rejects(range(base, store.commit(entries)), error);

  // Bytes that do not hash to their blob ID, a truncated tree, and missing or unrelated commits all fail closed.
  store.objects.get(pairEntries[receipt.name].sha).blob = Buffer.concat([receipt.bytes, Buffer.from(' ')]);
  await assert.rejects(range(empty, head), /differ from their Git object/);
  store.objects.get(pairEntries[receipt.name].sha).blob = receipt.bytes;
  const truncated = store.commit({ 'README.md': readme });
  const root = store.objects.get(store.objects.get(truncated).commit.tree.sha).tree;
  root.truncated = true;
  await assert.rejects(range(empty, truncated), /incomplete/);
  await assert.rejects(range(empty, 'f'.repeat(40)), /GitHub refused git\/commits/);
  await assert.rejects(checkCommitRange({ baseSha: empty, headSha: head, token: 'read-token', request: async (url, options) =>
    (url.includes('/compare/') ? { ok: true, status: 200, json: async () => ({ base_commit: { sha: head }, merge_base_commit: { sha: empty } }) } : request(url, options)) }),
  /no merge base/);
  await assert.rejects(checkCommitRange({ baseSha: 'main', headSha: head, token: 'read-token', request: async () => assert.fail() }), /exact base and head/);
});

test('Config CI checks receipts offline and refuses additions until the trusted workflow is on the base branch', async t => {
  const job = workflow('config-ci').jobs.receipts;
  assert.equal(job.permissions, undefined, 'the workflow default: contents read');
  const step = job.steps.at(-1);
  const repo = mkdtempSync(join(tmpdir(), 'kitchen-receipt-ci-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'f@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'f@example.invalid' } }).trim();
  const put = (path, bytes) => { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), bytes); };
  git('init', '-q');
  mkdirSync(join(repo, '.github/scripts'), { recursive: true });
  copyFileSync(join(__dirname, '../.github/scripts/kitchen-pair-receipt.mjs'), join(repo, '.github/scripts/kitchen-pair-receipt.mjs'));
  copyFileSync(join(__dirname, '../.github/chains.json'), join(repo, '.github/chains.json'));
  put(`${receiptDir}/README.md`, 'Receipts\n');
  git('add', '-A'); git('commit', '-qm', 'base without the trusted workflow');
  const bootstrap = git('rev-parse', 'HEAD');
  put('.github/workflows/receipt-provenance.yml', 'name: trusted\n');
  git('add', '-A'); git('commit', '-qm', 'base with the trusted workflow');
  const trusted = git('rev-parse', 'HEAD');
  const ci = base => spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', step.run], { cwd: repo, encoding: 'utf8',
    env: { PATH: process.env.PATH, BASE_SHA: base } });
  put(`${receiptDir}/README.md`, 'Receipts, edited\n');
  git('commit', '-qam', 'an ordinary change');
  for (const base of [bootstrap, trusted, '']) assert.equal(ci(base).status, 0, ci(base).stderr);
  const { receipt, provenance } = await recordedPair();
  put(`${receiptDir}/${receipt.name}`, receipt.bytes);
  put(`${receiptDir}/${receipt.name.replace(/\.json$/, '.provenance.json')}`, provenance);
  git('add', '-A'); git('commit', '-qm', 'add a receipt pair');
  assert.equal(ci(trusted).status, 0, ci(trusted).stderr);
  const early = ci(bootstrap);
  assert.equal(early.status, 1);
  assert.match(early.stderr, /cannot verify receipts yet/);
  const added = git('rev-parse', 'HEAD');
  put(`${receiptDir}/${receipt.name}`, Buffer.concat([receipt.bytes, Buffer.from(' ')]));
  git('commit', '-qam', 'rewrite a recorded receipt');
  assert.equal(ci(added).status, 1);
});

test('both deploy workflows stop contradictory modes in their first job, before approval or signing', () => {
  for (const family of ['evm', 'svm']) {
    const { jobs } = workflow(`deploy-kitchen-${family}`);
    const step = jobs.modes.steps.at(-1);
    assert.equal(jobs.modes.environment, undefined);
    assert.equal(step.run, 'node .github/scripts/kitchen-deploy-mode.mjs');
    assert.deepEqual(step.env, { APPLY: '${{ inputs.apply }}', RECORD_ONLY: '${{ inputs.record_only }}',
      RECEIPT_ONLY: '${{ inputs.receipt_only }}', COUNTERPART_VERSION: '${{ inputs.engine_version }}' });
    assert.equal(jobs.preflight.needs, 'modes');
    assert.deepEqual(jobs.apply.needs, ['modes', 'preflight']);
    assert.equal(jobs.receipt.needs, 'modes');
    const mode = env => spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', step.run], { cwd: join(__dirname, '..'), encoding: 'utf8',
      env: { PATH: process.env.PATH, APPLY: 'false', RECORD_ONLY: 'false', RECEIPT_ONLY: 'false', COUNTERPART_VERSION: '1.5.0', ...env } });
    const accepted = [
      [{}, 'preflight'], [{ APPLY: 'true' }, 'apply'], [{ RECORD_ONLY: 'true' }, 'record-recovery'],
      [{ RECORD_ONLY: 'true', APPLY: 'true' }, 'record-recovery'], [{ COUNTERPART_VERSION: '' }, 'preflight'],
      [{ APPLY: 'true', COUNTERPART_VERSION: '' }, 'apply'], [{ RECEIPT_ONLY: 'true' }, 'receipt-only'],
    ];
    for (const [env, label] of accepted) {
      const result = mode(env);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `Kitchen deploy mode: ${label}`);
    }
    for (const [env, error] of [
      [{ RECEIPT_ONLY: 'true', APPLY: 'true' }, /receipt_only cannot be combined with apply/],
      [{ RECEIPT_ONLY: 'true', RECORD_ONLY: 'true' }, /receipt_only cannot be combined with record_only/],
      [{ RECEIPT_ONLY: 'true', COUNTERPART_VERSION: ' ' }, /receipt_only needs the exact engine_version/],
      [{ APPLY: '' }, /apply must be true or false/],
    ]) {
      const result = mode(env);
      assert.equal(result.status, 1);
      assert.match(result.stderr, error);
    }
  }
});

test('the EVM receipt-only job installs the same pinned Foundry as apply before reading the release', () => {
  const { jobs } = workflow('deploy-kitchen-evm');
  const foundry = steps => steps.find(step => step.uses?.startsWith('foundry-rs/foundry-toolchain@'));
  const prepare = steps => steps.findIndex(step => step.run === 'node .github/scripts/evm-kitchen-deploy.mjs --prepare');
  assert.deepEqual(foundry(jobs.receipt.steps), foundry(jobs.apply.steps));
  assert.ok(jobs.receipt.steps.indexOf(foundry(jobs.receipt.steps)) < prepare(jobs.receipt.steps));
});

test('a pair already recorded from another branch is refused, and check-pr binds receipts to the event base branch', async t => {
  const { checkPrOptions, installedPairReceipt, recordReceipt } = await library;
  assert.deepEqual(checkPrOptions({ BASE_SHA: 'a', HEAD_SHA: 'b', BASE_REF: 'releases/kitchen-evm/1.5.x' }),
    { baseSha: 'a', headSha: 'b', branch: 'releases/kitchen-evm/1.5.x' });
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-receipts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const receipt = installedPairReceipt(evm.target, evm.kitchen, installed(evm));
  const options = { dir, name: receipt.name, token: 'read-token' };
  const main = github(receipt);
  await recordReceipt({ ...options, runId: main.runId, request: main.request });
  // A line cut from main inherits this recording; the same pair from the line's own run is refused, not reported as recorded.
  const branch = `releases/kitchen-evm/${evm.kitchen.version.split('.').slice(0, 2).join('.')}.x`;
  const line = github(receipt, { run: run => ({ ...run, head_branch: branch }) });
  await assert.rejects(recordReceipt({ ...options, branch, runId: line.runId, request: line.request }),
    new RegExp(`already recorded from refs/heads/main; it cannot be recorded again from refs/heads/${branch}`));
});
