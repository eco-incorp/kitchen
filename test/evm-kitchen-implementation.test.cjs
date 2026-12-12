const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
// Tests name their dispatch ref explicitly; the runner's own GITHUB_REF (a pull request or line branch) must not leak in.
delete process.env.GITHUB_REF;

const deploy = import('../.github/scripts/evm-kitchen-deploy.mjs');
const addr = (i) => `0x${String(i).padStart(40, '0')}`;
const target = { router: addr(1), implementation: addr(2), kitchen: addr(3), verificationPot: addr(4) };

test('Dispatcher handler proof: provenance gate requires it, a profile pin compares, neither fails closed', async () => {
  const { handlerProbeApplicability } = await deploy;
  const profile = `0x${'ab'.repeat(32)}`;
  const different = `0x${'cd'.repeat(32)}`;
  const gate = potProfileHash => handlerProbeApplicability(addr(1), '1.5.0',
    [{ version: '1.5.0', potProfileHash }], profile);
  assert.deepEqual(gate(`0x${'AB'.repeat(32)}`),
    { status: 'required', kitchenProfileHash: profile, engineProfileHash: profile });
  assert.deepEqual(gate(different),
    { status: 'skipped', kitchenProfileHash: profile, engineProfileHash: different });
  assert.throws(() => gate(undefined), /provenance gate or a valid reviewed potProfileHash/);
  assert.throws(() => gate('0x1234'), /provenance gate or a valid reviewed potProfileHash/);
  // A provenance-gated engine pins no profile and always runs the round trip.
  const provenance = extra => handlerProbeApplicability(addr(1), '1.6.0', [{ version: '1.6.0', gate: 'provenance', ...extra }], profile);
  assert.deepEqual(provenance(), { status: 'required', gate: 'provenance', kitchenProfileHash: profile });
  assert.throws(() => provenance({ potProfileHash: profile }), /exactly one of a provenance gate or a reviewed potProfileHash/);
  assert.throws(() => provenance({ engineProfileHash: profile }), /exactly one of a provenance gate/);
  assert.deepEqual(provenance({ address: addr(2), router: addr(3), runtimeSha256: 'a'.repeat(64), probe: 'arithmetic-v1' }),
    { status: 'required', gate: 'provenance', kitchenProfileHash: profile });
  assert.throws(() => handlerProbeApplicability(addr(1), '1.6.0', [{ version: '1.6.0', gate: 'profile' }], profile),
    /exactly one of a provenance gate/);
  // An engine that declares neither fails closed.
  assert.throws(() => handlerProbeApplicability(addr(1), '1.6.0', [{ version: '1.6.0' }], profile),
    /provenance gate or a valid reviewed potProfileHash/);
  assert.throws(() => handlerProbeApplicability(addr(1), '1.5.0',
    [{ version: '1.5.0', potProfileHash: profile }], 'invalid'), /Kitchen release needs a valid potProfileHash/);
  assert.equal(handlerProbeApplicability(addr(1), undefined, [], profile), undefined);
  assert.equal(handlerProbeApplicability(undefined, '1.5.0', [], profile), undefined);
});

test('every field a tracked evm release carries is allowed on a provenance-gated entry', async () => {
  const { handlerProbeApplicability } = await deploy;
  const profile = `0x${'ab'.repeat(32)}`;
  const { evm } = JSON.parse(readFileSync(join(__dirname, '../.github/compatibility-releases.json'), 'utf8'));
  // Same shape compatibilityRules builds; a profile pin is the one field a provenance entry replaces with its gate.
  for (const [version, { potProfileHash, ...pinned }] of Object.entries(evm)) {
    assert.deepEqual(handlerProbeApplicability(addr(1), version, [{ version, ...pinned, gate: 'provenance' }], profile),
      { status: 'required', gate: 'provenance', kitchenProfileHash: profile }, version);
  }
});

test('preflight stops when the Kitchen implementation constructor rejects the Dispatcher', async () => {
  const { checkConstructor } = await deploy;
  const destination = addr(19);
  const salt = `0x${'01'.repeat(32)}`;
  const spec = { address: destination, rawSalt: salt, guardedSalt: salt };
  const dispatcher = addr(18);
  const overrides = { [dispatcher]: { code: '0x' } };
  const view = {
    code: async () => '0x',
    call: async (tx, state) => {
      if (!state) return `0x${destination.slice(2).padStart(64, '0')}`;
      assert.equal(tx.to, undefined, 'constructor simulation precedes CREATE3 deployment');
      assert.deepEqual(state[dispatcher], overrides[dispatcher]);
      throw new Error('DispatcherHasNoCode');
    },
  };
  await assert.rejects(checkConstructor(view, spec, '0x6000', overrides), /DispatcherHasNoCode/);
});

test('fresh, interrupted, upgraded, Router-only and already configured Kitchens have distinct write sets', async () => {
  const { stackPlan } = await deploy;
  const current = { implementation: target.implementation, router: target.router };
  const stack = { router: true, implementation: true, kitchen: true, pot: true };
  assert.deepEqual(stackPlan({ current: null, installed: {}, target }), ['router', 'implementation', 'kitchen', 'setRouter', 'pot']);
  assert.deepEqual(stackPlan({ current: { ...current, router: addr(0) }, installed: stack, target }), ['setRouter']);
  assert.deepEqual(stackPlan({ current: { ...current, implementation: addr(8) }, installed: stack, target }), ['upgrade']);
  assert.deepEqual(stackPlan({ current: { ...current, router: addr(9) }, installed: { ...stack, router: false }, target }), ['router', 'setRouter']);
  assert.deepEqual(stackPlan({ current, installed: stack, target }), []);
  const withDispatcher = { ...target, dispatcher: addr(10) };
  assert.deepEqual(stackPlan({ current: null, installed: {}, target: withDispatcher }),
    ['router', 'dispatcher', 'implementation', 'kitchen', 'setRouter', 'pot']);
  // A new Dispatcher moves the implementation that binds it; a new Router moves neither.
  assert.deepEqual(stackPlan({ current: { ...current, implementation: addr(8) }, installed: { ...stack, implementation: false }, target: withDispatcher }),
    ['dispatcher', 'implementation', 'upgrade']);
  assert.deepEqual(stackPlan({ current: { ...current, router: addr(9) }, installed: { ...stack, router: false, dispatcher: true }, target: withDispatcher }),
    ['router', 'setRouter']);
  assert.deepEqual(stackPlan({ current, installed: { ...stack, dispatcher: true }, target: withDispatcher }), []);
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

test('preflight rehearses a fresh dynamic Pot mint at a block-bound salt', async () => {
  const { rehearseDynamicMint } = await deploy;
  const { predictPot } = await import('../.github/scripts/evm-kitchen-profile.mjs');
  const { decodeFunctionData, parseAbi } = await import('viem');
  const kitchen = addr(20);
  const abi = parseAbi(['function deployPot(address,bytes32)', 'function deployPot(address,bytes32,bool)']);
  const make = (hash, codeAt = () => '0x', fail = false) => {
    const calls = [];
    return { calls, view: { hash, code: async (at) => codeAt(at), call: async (tx) => {
      calls.push(tx);
      if (fail) throw new Error('PotDeploymentFailed');
      const { args } = decodeFunctionData({ abi, data: tx.data });
      return `0x${predictPot(kitchen, args[0], args[1], false).slice(2).padStart(64, '0')}`;
    } } };
  };
  const dyn = { ...target, dispatcher: addr(10) };
  const none = make(`0x${'aa'.repeat(32)}`);
  await rehearseDynamicMint(none.view, { ...target, dispatcher: undefined }, kitchen, {});
  assert.equal(none.calls.length, 0, 'no Dispatcher, no dynamic Pot');
  const a = make(`0x${'aa'.repeat(32)}`);
  await rehearseDynamicMint(a.view, dyn, kitchen, {});
  assert.equal(a.calls.length, 1);
  const { functionName, args } = decodeFunctionData({ abi, data: a.calls[0].data });
  assert.equal(functionName, 'deployPot');
  assert.equal(args.length, 2, 'the dynamic overload, fixed = false');
  const b = make(`0x${'bb'.repeat(32)}`);
  await rehearseDynamicMint(b.view, dyn, kitchen, {});
  assert.notEqual(decodeFunctionData({ abi, data: b.calls[0].data }).args[1], args[1], 'salt moves with the pinned block');
  const occupied = make(`0x${'aa'.repeat(32)}`, (at) => (at.toLowerCase() === predictPot(kitchen, args[0], args[1], false).toLowerCase() ? '0x00' : '0x'));
  await assert.rejects(rehearseDynamicMint(occupied.view, dyn, kitchen, {}), /has code/);
  assert.equal(occupied.calls.length, 0, 'an occupied Pot is never simulated');
  await assert.rejects(rehearseDynamicMint(make(`0x${'aa'.repeat(32)}`, () => '0x', true).view, dyn, kitchen, {}), /PotDeploymentFailed/);
  await assert.rejects(rehearseDynamicMint(make(undefined).view, dyn, kitchen, {}), /pinned block hash/);
});

test('apply re-rehearses the dynamic Pot mint at each write block, as preflight did', async () => {
  const { applyPlan, rehearseDynamicMint } = await deploy;
  const { predictPot } = await import('../.github/scripts/evm-kitchen-profile.mjs');
  const { decodeFunctionData, parseAbi } = await import('viem');
  const { deployer } = require('../.github/evm-deploy-identity.json');
  const abi = parseAbi(['function deployPot(address,bytes32)']);
  const dyn = { ...target, kitchen: addr(20), dispatcher: addr(10) };
  const blocks = { '0x10': `0x${'10'.repeat(32)}`, '0x11': `0x${'11'.repeat(32)}` };
  let head = '0x10';
  const salts = [];
  const rpc = async (method, params) => {
    if (method === 'eth_getBlockByNumber') {
      const number = params[0] === 'latest' ? head : params[0];
      return { number, hash: blocks[number] };
    }
    if (method === 'eth_getCode') return '0x';
    if (method === 'eth_usingBigBlocks') return true; // already opted in: no signing
    if (method === 'eth_call') {
      const { args } = decodeFunctionData({ abi, data: params[0].data });
      salts.push(args[1]);
      return `0x${predictPot(dyn.kitchen, args[0], args[1], false).slice(2).padStart(64, '0')}`;
    }
    throw new Error(`unexpected ${method}`);
  };
  // Preflight: the read view carries the pinned block hash.
  await rehearseDynamicMint({ hash: blocks['0x10'], code: async () => '0x', call: (tx) => rpc('eth_call', [tx]) }, dyn, dyn.kitchen, {});
  head = '0x11';
  const stop = new Error('reached the write after a passing recheck');
  const rechecked = [];
  const recheckCompatibility = async (view) => {
    rechecked.push(view.hash);
    await rehearseDynamicMint(view, dyn, dyn.kitchen, {});
    if (rechecked.length === 2) throw stop;
  };
  const rehearsal = { actions: ['dispatcher'], current: null, expected: {}, txs: { dispatcher: { from: deployer.toLowerCase(), to: addr(1), data: '0x' } } };
  // The signer check shells out to `cast wallet address`: answer it with the deployer, refuse `send`, and pass
  // every other call (hashing) to the real cast.
  const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
  const real = require('node:child_process').execFileSync('sh', ['-c', 'command -v cast'], { encoding: 'utf8' }).trim();
  const bin = mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'fake-cast-'));
  writeFileSync(`${bin}/cast`, `#!/bin/sh\n[ "$1 $2" = "wallet address" ] && echo ${deployer} && exit 0\n[ "$1" = send ] && exit 1\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    await assert.rejects(applyPlan({ rpc, chain: 'test', target: dyn, rehearsal, owner: deployer, hyperFee: '1',
      env: { EVM_DEPLOYER_PRIVATE_KEY: `0x${'00'.repeat(31)}01` }, recheckCompatibility,
      minimumBlock: { number: '0x10', hash: blocks['0x10'] } }), (e) => e === stop);
  } finally {
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true });
  }
  assert.deepEqual(rechecked, [blocks['0x11'], blocks['0x11']], 'both apply-time rechecks carry the write block hash');
  assert.equal(new Set(salts).size, 2, 'the apply-time salt differs from the preflight salt');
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
