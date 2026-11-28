const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { PublicKey } = require('@solana/web3.js');
const { decodeAbiParameters, encodeAbiParameters, getContractAddress, toFunctionSelector, zeroAddress } = require('viem');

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

test('only a confirmed installed pair yields a receipt, and the same pair always yields the same bytes', async () => {
  const { COOKS, installedPairReceipt, parseReceipt } = await library;
  for (const pair of [evm, svm]) {
    const { name, bytes } = installedPairReceipt(pair.target, pair.kitchen, installed(pair));
    assert.equal(name, `installed-pair-v1-${pair.target.name}-kitchen-${pair.kitchen.version}-counterpart-${pair.counterpart.version}.json`);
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
    if (path === `compare/${headSha}...main`) return reply(state.compare);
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
  assert.equal(await recordReceipt({ dir, runId, name: receipt.name, token: 'read-token', request }), receipt.name);
  assert.ok(seen.every(([url]) => !url.includes('/releases')));
  assert.ok(seen.filter(([url]) => url.startsWith('https://storage.example')).every(([, auth]) => auth === undefined),
    'artifact storage receives no GitHub credential');
  assert.ok(readFileSync(join(dir, receipt.name)).equals(receipt.bytes));
  const provenance = JSON.parse(readFileSync(join(dir, receipt.name.replace(/\.json$/, '.provenance.json'))));
  assert.deepEqual(provenance, { schema: 'kitchen-installed-pair-provenance/v1', receipt: receipt.name,
    receiptSha256: sha256(receipt.bytes), repository: 'eco-incorp/kitchen', workflow: '.github/workflows/deploy-kitchen-evm.yml',
    ref: 'refs/heads/main', headSha: 'f'.repeat(40), runId, runAttempt: 1, environment: 'release-deploy', artifactId: 77,
    artifactDigest: `sha256:${sha256(receipt.bytes)}` });
  assert.equal(checkTracked({ dir }), 1);
  assert.equal(await recordReceipt({ dir, runId, name: receipt.name, token: 'read-token', request }), receipt.name, 'idempotent');
  assert.equal((await verifyRecorded({ dir, name: receipt.name, token: 'read-token', request })).runId, runId);
  const other = installedPairReceipt(evm.target, { ...evm.kitchen, kitchen: at('8') }, installed(evm));
  await assert.rejects(verifyRecorded({ dir, name: receipt.name, token: 'read-token', request: github(receipt, { download: other.bytes }).request }),
    /differ from the GitHub digest/);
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
  assert.equal(checkTracked({ dir, base, git: () => `A\t${dir}/${receipt.name}\n` }), 1);
  for (const status of ['M', 'D', 'T']) {
    assert.throws(() => checkTracked({ dir, base, git: () => `${status}\t${dir}/${receipt.name}\n` }), /append-only/);
  }
});

test('the installed EVM pair is cooked through fixed Private, dynamic Private and Shared Pots without overrides', async () => {
  const { evmCompatibilityCook } = await import('../.github/scripts/evm-kitchen-deploy.mjs');
  const { predictPot } = await import('../.github/scripts/evm-kitchen-profile.mjs');
  const deployer = require('../.github/evm-deploy-identity.json').deployer.toLowerCase();
  const target = { verificationPot: at('1'), kitchen: at('2'), router: at('4') };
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
  const viewWith = change => ({
    nonce: async who => { assert.equal(who, deployer); return nonce; },
    call: async (tx, overrides) => {
      calls.push([tx, overrides]);
      if (tx.data === toFunctionSelector('router()')) return encodeAbiParameters([{ type: 'address' }], [target.router]);
      if (tx.to === target.verificationPot) return answer;
      assert.equal(tx.to, undefined);
      assert.equal(tx.from, deployer);
      assert.equal(tx.value, '0xe', 'two execution fees');
      assert.ok(tx.data.startsWith(probe));
      const [kitchen, engine, program, salt] = decodeAbiParameters(
        [{ type: 'address' }, { type: 'address' }, { type: 'bytes' }, { type: 'bytes32' }], `0x${tx.data.slice(probe.length)}`);
      assert.deepEqual([kitchen.toLowerCase(), engine.toLowerCase(), program], [target.kitchen, evm.counterpart.address, '0xabcd']);
      return results(salt, change).toLowerCase();
    },
  });
  const rehearsal = { fee: 7n };
  const cooked = await evmCompatibilityCook(viewWith({}), target, rehearsal, evm.counterpart.address, 'abcd', true, probe);
  assert.equal(cooked.toString('hex'), answer.slice(2));
  assert.ok(calls.every(([, overrides]) => overrides === undefined), 'installed cooks use no state overrides');
  assert.equal(calls.filter(([tx]) => tx.to === undefined).length, 1, 'one unsigned probe call');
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

test('deploy jobs upload exactly one unarchived receipt, only for a paired run', () => {
  const { load } = require('js-yaml');
  for (const family of ['evm', 'svm']) {
    const workflow = load(readFileSync(join(__dirname, `../.github/workflows/deploy-kitchen-${family}.yml`), 'utf8'));
    const steps = workflow.jobs.apply.steps;
    const upload = steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
    assert.match(upload.uses, /^actions\/upload-artifact@[a-f0-9]{40}$/);
    assert.equal(upload.if, "inputs.engine_version != ''");
    assert.deepEqual(upload.with, { path: 'installed-pair-v1-*.json', archive: false, 'if-no-files-found': 'error', 'retention-days': 90 });
    const confirm = steps[steps.indexOf(upload) + 1];
    assert.equal(confirm.env.ARTIFACT_DIGEST, '${{ steps.receipt.outputs.artifact-digest }}');
    assert.ok(steps.indexOf(upload) > steps.findIndex(step => /--apply|svm-kitchen-deploy\.mjs apply/.test(step.run ?? '')));
    assert.deepEqual(workflow.jobs.apply.permissions, { actions: 'read', contents: 'write' }, 'no new permission');
  }
});
