const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync } = require('node:crypto');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');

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

test('fresh deployment refuses a separate owner without enough gas for the later Router write', async () => {
  const { verifyFunding } = await deploy;
  const from = addr(8), owner = addr(9);
  const router = { from, to: addr(1), data: '0x1234' };
  const setRouter = { from: owner, to: addr(3), data: '0x5678' };
  const rehearsal = { actions: ['router', 'setRouter'], txs: { router, setRouter }, expected: { router: '0x6000' } };
  const rpc = async (method, args) => {
    if (method === 'eth_gasPrice') return '0x1';
    if (method === 'eth_estimateGas') {
      assert.deepEqual(args, [router]);
      return '0x31000';
    }
    assert.equal(method, 'eth_getBalance');
    assert.equal(args[1], '0x30');
    return args[0] === owner ? '0x0' : '0x1000000';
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

test('artifact bytes and exact source tag are independently pinned across jobs', async (t) => {
  const { checkedDeployRelease } = await import('../.github/scripts/kitchen-deploy-release.mjs');
  const { signReleaseManifest } = await import('../.github/scripts/kitchen-release-signature.mjs');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const oldKey = process.env.KITCHEN_RELEASE_PUBLIC_KEY;
  process.env.KITCHEN_RELEASE_PUBLIC_KEY = publicKey.export({ format: 'pem', type: 'spki' });
  t.after(() => {
    if (oldKey === undefined) delete process.env.KITCHEN_RELEASE_PUBLIC_KEY;
    else process.env.KITCHEN_RELEASE_PUBLIC_KEY = oldKey;
  });
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-release-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data));
  const release = { package: 'kitchen-evm', version: '1.2.3', commit: 'ab'.repeat(20) };
  const abis = '{"contracts":{}}';
  writeFileSync(join(dir, 'abis.json'), abis);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const addresses = JSON.stringify(release);
  const manifest = Buffer.from(JSON.stringify({
    ...release, sourceTag: `${release.package}-v${release.version}`,
    addressesSha256: hash(addresses), abis: { sha256: hash(abis) },
  }));
  writeFileSync(join(dir, 'manifest.json'), manifest);
  writeFileSync(join(dir, 'manifest.sig'), signReleaseManifest(manifest, privateKey.export({ format: 'pem', type: 'pkcs8' })));
  const metadata = { id: 10, commit: release.commit, assets: {
    'manifest.json': 11, 'addresses.json': 12, 'abis.json': 13, 'manifest.sig': 14,
  } };
  writeFileSync(join(dir, 'addresses.json'), addresses);
  save('deploy-release.json', metadata);
  const { binding, pins } = checkedDeployRelease(release.package, release.version, dir);
  assert.deepEqual(pins, { version: release.version, manifestSha256: hash(manifest),
    addressesSha256: hash(addresses), artifactSha256: hash(abis) });
  assert.match(binding, /^[0-9a-f]{64}$/);
  save('deploy-release.json', { ...metadata, id: 15 });
  assert.throws(() => checkedDeployRelease(release.package, release.version, dir, binding), /changed since preflight/);
  save('deploy-release.json', metadata);
  save('addresses.json', { ...release, chainIndependent: true });
  assert.throws(() => checkedDeployRelease(release.package, release.version, dir, binding), /addresses.json digest mismatch/);
  save('deploy-release.json', { ...metadata, commit: 'cd'.repeat(20) });
  assert.throws(() => checkedDeployRelease(release.package, release.version, dir), /exact source tag/);
  writeFileSync(join(dir, 'manifest.json'), Buffer.concat([manifest, Buffer.from('\n')]));
  assert.throws(() => checkedDeployRelease(release.package, release.version, dir), /signature verification failed/);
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
