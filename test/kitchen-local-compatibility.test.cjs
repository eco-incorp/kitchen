const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { load } = require('js-yaml');
const { encodeAbiParameters, toFunctionSelector } = require('viem');
const { PublicKey } = require('@solana/web3.js');

const library = import('../.github/scripts/kitchen-local-compatibility.mjs');
const target = { family: 'evm', name: 'base-testnet', identity: '84532' };
const address = `0x${'1'.repeat(40)}`;
const runtimeSha256 = 'a'.repeat(64);
const router = `0x${'5'.repeat(40)}`;
const release = { version: '2.1.0', address, router, runtimeSha256, probe: 'arithmetic-v1' };
const rules = { ...target, releases: [release], absence: [address] };
const kitchen = { version: '1.5.0', router, manifestSha256: 'b'.repeat(64), artifactSha256: 'c'.repeat(64), addressesSha256: 'd'.repeat(64) };
const inspect = async () => ({ runtimeSha256 });

const checked = async options => {
  const { checkCompatibility } = await library;
  return checkCompatibility({ target, rules, kitchen, version: '2.1.0', plan: 'e'.repeat(64), inspect, ...options });
};

test('named counterpart identity does not qualify Kitchen until its exact candidate cook passes', async () => {
  let observed;
  const runCook = async (selected, installed) => {
    observed = [selected.address, installed.runtimeSha256];
    return Buffer.from('90'.padStart(64, '0'), 'hex');
  };
  const approved = await checked({ runCook });
  assert.deepEqual(observed, [address, runtimeSha256]);
  assert.equal(approved.status, 'rehearsal');
  assert.match(approved.binding, /^[a-f0-9]{64}$/);
  await assert.rejects(checked({ runCook: async () => Buffer.alloc(32) }), /known answer/);
  await assert.rejects(checked({ runCook: async () => { throw Error('fixture detail'); } }), {
    message: 'Compatibility: required unsigned cook against candidate Kitchen could not be proven',
  });
  await assert.rejects(checked({ runCook, inspect: async () => ({ runtimeSha256: '0'.repeat(64) }) }), /installed counterpart/);
  await assert.rejects(checked({ runCook, version: '2.1.1' }), /no reviewed public identity/);
  await assert.rejects(checked({ runCook, rules: { ...rules, identity: '8453' } }), /canonical target/);
  assert.notEqual(approved.binding, (await checked({ runCook, plan: '1'.repeat(64) })).binding);
  await assert.rejects(checked({ phase: 'installed', runCook }), /independent installed Kitchen identity/);
  const installed = await checked({ phase: 'installed', verifyInstalled: async () => {}, runCook });
  assert.equal(installed.status, 'installed-pair');
  assert.notEqual(installed.binding, approved.binding);
  assert.equal(installed.pairBinding, approved.pairBinding);
  let cooked = false;
  await assert.rejects(checked({ phase: 'installed', verifyInstalled: async () => { throw Error('wrong installed bytes'); },
    runCook: async () => { cooked = true; } }), /wrong installed bytes/);
  assert.ok(!cooked);
});

test('only eligible bootstrap or repair with complete public absence inventory can remain unpaired', async () => {
  const options = { version: '', inspect: async () => null, runCook: async () => assert.fail('an absence check cannot cook') };
  assert.equal((await checked({ ...options, exception: 'bootstrap' })).status, 'bootstrap');
  assert.equal((await checked({ ...options, exception: 'repair' })).status, 'repair');
  await assert.rejects(checked(options), /requires an exact counterpart version/);
  await assert.rejects(checked({ ...options, exception: 'repair', rules: { ...rules, absence: [] } }), /absence inventory/);
  await assert.rejects(checked({ ...options, exception: 'bootstrap', inspect }), /occupied/);
  await assert.rejects(checked({ ...options, exception: 'repair', rules: { ...rules, absence: [`0x${'2'.repeat(40)}`] } }), /absence inventory/);
});

test('runtime identity and Solana ELF length cannot be supplied by target configuration', async () => {
  const { compatibilityRules } = await library;
  const config = record => JSON.stringify([record]);
  assert.throws(() => compatibilityRules(target, config({ ...target, releases: { '1.5.0': { runtimeSha256 } } })), /only release versions/);
  const result = compatibilityRules(target, config({ ...target, releases: { '1.5.0': {} } }));
  assert.equal(result.releases[0].address, '0x8c3df550295f0f9975c5f0f3b017ff9982456c4a');
  assert.equal(result.releases[0].runtimeSha256, '7a592ea60a2301cd5009b6cdc1a6b47113ef1805d04c17165fa7107c8335e6e1');
  assert.throws(() => compatibilityRules(target, config({ ...target, releases: {}, absence: [result.releases[0].address] })), /incomplete public absence/);
  const svm = { family: 'svm', name: 'solana-testnet', identity: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY' };
  assert.throws(() => compatibilityRules(svm, config({ ...svm, releases: { '1.4.1': { authority: null, elfLength: 64 } } })), /only loader authority/);
  const rules = compatibilityRules(svm, config({ ...svm, releases: { '1.4.0': { authority: null } } }));
  assert.equal(rules.releases[0].runtimeSha256, 'a8844f9b11662c8da8a4df5e4ce50f4469eee67d529e8b37febd0d7d595fc471');
  assert.equal(rules.releases[0].elfLength, 197168);
  const current = compatibilityRules(svm, config({ ...svm, releases: { '1.4.1': { authority: null } } })).releases[0];
  assert.equal(current.elfLength, 201440);
  assert.equal(current.runtimeSha256, '3b59690b7305646ecf7553f4a54faacea5fd878554a4d231a02d8a21523e41ae');
  assert.equal(current.probe, 'arithmetic-v1');
  assert.throws(() => compatibilityRules(svm, config({ ...svm, identity: 'wrong', releases: {} })), /canonical target/);
});

test('a newer signed Kitchen release can qualify only with the reviewed counterpart identity and fixed Router', async t => {
  const { compatibilityRules } = await library;
  const rules = compatibilityRules(target, JSON.stringify([{ ...target, releases: { '1.5.0': {} } }]));
  const release = rules.releases[0];
  const { checkedDeployRelease } = await import('../.github/scripts/kitchen-deploy-release.mjs');
  const { signReleaseManifest, sha256 } = await import('../.github/scripts/kitchen-release-signature.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-newer-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priorKey = process.env.KITCHEN_RELEASE_PUBLIC_KEY;
  process.env.KITCHEN_RELEASE_PUBLIC_KEY = publicKey.export({ format: 'pem', type: 'spki' });
  t.after(() => {
    if (priorKey === undefined) delete process.env.KITCHEN_RELEASE_PUBLIC_KEY;
    else process.env.KITCHEN_RELEASE_PUBLIC_KEY = priorKey;
  });
  const identity = { package: 'kitchen-evm', version: '1.6.0', commit: 'a'.repeat(40) };
  const addresses = JSON.stringify({ ...identity, contracts: { router: { address: release.router } } });
  const abis = JSON.stringify({ contracts: {} });
  const manifest = Buffer.from(JSON.stringify({ ...identity, sourceTag: 'kitchen-evm-v1.6.0',
    addressesSha256: sha256(addresses), abis: { sha256: sha256(abis) } }));
  const input = {
    'addresses.json': addresses, 'abis.json': abis, 'manifest.json': manifest,
    'manifest.sig': signReleaseManifest(manifest, privateKey.export({ format: 'pem', type: 'pkcs8' })),
  };
  for (const [name, bytes] of Object.entries(input)) writeFileSync(join(dir, name), bytes);
  writeFileSync(join(dir, 'deploy-release.json'), JSON.stringify({ id: 4, commit: identity.commit,
    assets: Object.fromEntries(Object.keys(input).map((name, index) => [name, index + 1])) }));
  const authenticated = checkedDeployRelease(identity.package, identity.version, dir);
  const candidate = { ...authenticated.pins, router: authenticated.addresses.contracts.router.address };
  const runCook = async () => Buffer.from('90'.padStart(64, '0'), 'hex');
  const options = { rules, version: '1.5.0', kitchen: candidate, inspect: async () => ({ runtimeSha256: release.runtimeSha256 }), runCook };
  const rehearsal = await checked(options);
  assert.equal(rehearsal.status, 'rehearsal');
  assert.notEqual(rehearsal.pairBinding, (await checked({ ...options, kitchen: { ...candidate, version: '1.6.1' } })).pairBinding);
  await assert.rejects(checked({ ...options, kitchen: { ...candidate, manifestSha256: 'unsigned' } }), /exact candidate/);
  await assert.rejects(checked({ ...options, inspect: async () => null }), /installed counterpart/);
  for (const wrong of [address, undefined]) {
    await assert.rejects(checked({ ...options, kitchen: { ...candidate, router: wrong },
      runCook: async () => assert.fail('must not cook') }), /fixed Router/);
  }
  let cooked = false;
  writeFileSync(join(dir, 'manifest.json'), Buffer.concat([manifest, Buffer.of(32)]));
  await assert.rejects(async () => checked({ ...options, runCook: () => { cooked = true; },
    kitchen: checkedDeployRelease(identity.package, identity.version, dir).pins }), /signature verification failed/);
  assert.equal(cooked, false);
});

test('EVM unsigned candidate cook overlays only Kitchen state and never the counterpart', async () => {
  const { evmCompatibilityCook, evmCounterpart, isIncompleteBootstrap } = await import('../.github/scripts/evm-kitchen-deploy.mjs');
  const at = digit => `0x${digit.repeat(40)}`;
  const target = { verificationPot: at('2'), kitchen: at('3'), router: at('4') };
  const rehearsal = { after: { [target.kitchen]: { code: '0x01' } }, fee: 7n, expected: { pot: '0x02' } };
  const results = [];
  let observedRouter = target.router;
  const view = { call: async (tx, overrides) => {
    assert.equal(tx.to, target.verificationPot);
    results.push(overrides);
    if (tx.data === toFunctionSelector('router()')) return encodeAbiParameters([{ type: 'address' }], [observedRouter]);
    assert.equal(tx.data.slice(0, 10), toFunctionSelector('cook(address,bytes)'));
    assert.equal(tx.value, '0x7');
    return `0x${'90'.padStart(64, '0')}`;
  } };
  assert.equal((await evmCompatibilityCook(view, target, rehearsal, address, 'abcd')).at(-1), 144);
  const overlays = results.at(-1);
  assert.equal(overlays[target.verificationPot].code, rehearsal.expected.pot);
  assert.ok(!Object.hasOwn(overlays, address));
  await evmCompatibilityCook(view, target, rehearsal, address, 'abcd', true);
  assert.equal(results.at(-1), undefined);
  await assert.rejects(evmCompatibilityCook(view, target, rehearsal, target.kitchen, 'abcd'), /overlapping/);
  await assert.rejects(evmCounterpart({ code: async () => '0x', nonce: async () => 1n }, [address])(address), /overlaps/);
  assert.equal(isIncompleteBootstrap({ current: null, actions: ['implementation', 'kitchen', 'setRouter', 'pot'] }), true);
  assert.equal(isIncompleteBootstrap({ current: null, actions: ['kitchen', 'setRouter'] }), false);
  assert.equal(isIncompleteBootstrap({ current: {}, actions: ['kitchen', 'pot'] }), false);
  observedRouter = at('5');
  const before = results.length;
  await assert.rejects(evmCompatibilityCook(view, target, rehearsal, address, 'abcd'), /Cook Pot Router mismatch/);
  assert.equal(results.length, before + 1, 'wrong Router must stop before the arithmetic cook');
});

test('a Router-only release derives a distinct fixed Pot and the interrupted mint is the only unpaired repair', async () => {
  const { fixedVerificationPot, isUnpairedRepair } = await import('../.github/scripts/evm-kitchen-deploy.mjs');
  const at = digit => `0x${digit.repeat(40)}`;
  const target = { kitchen: at('2'), implementation: at('3'), router: at('4') };
  const before = fixedVerificationPot(target.kitchen, at('5'), '0x6000');
  const after = fixedVerificationPot(target.kitchen, target.router, '0x6000');
  assert.notEqual(before.verificationPot, after.verificationPot);
  const current = { implementation: target.implementation, router: target.router };
  assert.equal(isUnpairedRepair({ current, actions: ['pot'] }, target), true);
  assert.equal(isUnpairedRepair({ current: { ...current, router: at('5') }, actions: ['setRouter', 'pot'] }, target), false);
  assert.equal(isUnpairedRepair({ current, actions: ['implementation', 'pot'] }, target), false);
});

test('Solana validates canonical finalized ProgramData and accepts only unsigned counterpart return data', async () => {
  const { sha256, programs } = await library;
  const { LOADER } = await import('../.github/scripts/svm-kitchen-instructions.mjs');
  const { svmCounterpart, svmCompatibilityCook } = await import('../.github/scripts/svm-kitchen-deploy.mjs');
  const engine = new PublicKey(Buffer.alloc(32, 7));
  const owner = new PublicKey(Buffer.alloc(32, 8));
  const [dataKey] = PublicKey.findProgramAddressSync([engine.toBuffer()], LOADER);
  const image = Buffer.alloc(64, 0);
  image.write('7f454c46', 'hex');
  const program = { owner: LOADER, executable: true, data: Buffer.concat([Buffer.from([2, 0, 0, 0]), dataKey.toBuffer()]) };
  const data = { owner: LOADER, executable: false, data: Buffer.alloc(45 + image.length + 8) };
  data.data.writeUInt32LE(3);
  data.data[12] = 1;
  owner.toBuffer().copy(data.data, 13);
  image.copy(data.data, 45);
  const connection = {
    getMultipleAccountsInfoAndContext: async ([programId, dataId], options) => {
      assert.ok(programId.equals(engine) && dataId.equals(dataKey));
      assert.deepEqual(options, { commitment: 'finalized', minContextSlot: 9 });
      return { context: { slot: 10 }, value: [program, data] };
    },
    getLatestBlockhash: async () => ({ blockhash: PublicKey.default.toBase58() }),
    simulateTransaction: async (transaction, options) => {
      assert.ok(transaction.signatures.every(signature => Buffer.from(signature).equals(Buffer.alloc(64))));
      assert.deepEqual(options, { commitment: 'finalized', minContextSlot: 10, sigVerify: false });
      const call = transaction.message.compiledInstructions.at(-1);
      assert.ok(Buffer.from(call.data).includes(Buffer.from(programs.svm, 'hex')));
      return { context: { slot: 11 }, value: { err: null, returnData } };
    },
  };
  const spec = { authority: owner.toBase58(), elfLength: image.length };
  const installed = await svmCounterpart(connection, 9)(engine.toBase58(), spec);
  assert.equal(installed.runtimeSha256, sha256(image));
  await assert.rejects(svmCounterpart(connection, 9)(engine.toBase58(), { ...spec, authority: null }), /authority/);
  data.data[data.data.length - 1] = 1;
  await assert.rejects(svmCounterpart(connection, 9)(engine.toBase58(), spec), /ELF length/);
  const idl = require('./fixtures/kitchen-fee-idl.json');
  const answer = Buffer.from('90'.padStart(64, '0'), 'hex');
  const returnData = { programId: engine.toBase58(), data: [answer.toString('base64'), 'base64'] };
  const cook = () => svmCompatibilityCook(connection, { idl }, owner, { existingFee: '0', slot: 10 }, '1', engine.toBase58(), programs.svm);
  assert.deepEqual(await cook(), { result: answer, slot: 11 });
  const { checkCompatibility, compatibilityRules } = await library;
  const target = { family: 'svm', name: 'solana-testnet', identity: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY' };
  const rules = compatibilityRules(target, JSON.stringify([{ ...target, releases: { '1.4.1': { authority: owner.toBase58() } } }]));
  const release = rules.releases[0];
  const candidate = { ...kitchen, router: undefined, program: idl.address, version: '1.2.0' };
  const options = { target, rules, kitchen: candidate, version: release.version, plan: 'e'.repeat(64),
    inspect: async () => ({ ...installed, runtimeSha256: release.runtimeSha256 }),
    runCook: async selected => {
      assert.equal(selected.address, release.address);
      returnData.programId = release.address;
      return (await svmCompatibilityCook(connection, { idl }, owner, { existingFee: '0', slot: 10 }, '1', selected.address, programs.svm)).result;
    } };
  const rehearsal = await checkCompatibility(options);
  assert.equal(rehearsal.status, 'rehearsal');
  await assert.rejects(checkCompatibility({ ...options, kitchen: { ...candidate, program: undefined } }), /canonical Kitchen program/);
  await assert.rejects(checkCompatibility({ ...options, runCook: async () => Buffer.alloc(32) }), /known answer/);
  const actual = await checkCompatibility({ ...options, phase: 'installed', verifyInstalled: async () => {} });
  assert.equal(actual.status, 'installed-pair');
  assert.equal(actual.pairBinding, rehearsal.pairBinding);
  assert.notEqual(actual.binding, rehearsal.binding);
  returnData.programId = owner.toBase58();
  await assert.rejects(cook, /wrong program/);
});

test('immutable Solana counterpart genesis keeps authority absent and exact ELF bytes', async t => {
  const { sha256 } = await library;
  const { LOADER } = await import('../.github/scripts/svm-kitchen-instructions.mjs');
  const { immutableCounterpartGenesis, svmCounterpart } = await import('../.github/scripts/svm-kitchen-deploy.mjs');
  const scratch = mkdtempSync(join(tmpdir(), 'immutable-kitchen-fixture-'));
  t.after(() => rmSync(scratch, { force: true, recursive: true }));
  const address = new PublicKey(Buffer.alloc(32, 9)).toBase58();
  const image = Buffer.alloc(64);
  image.writeUInt32BE(0x7f454c46);
  const release = { address, authority: null, elfLength: image.length };
  const [programFlag, programId, programFile, dataFlag, dataId, dataFile] =
    immutableCounterpartGenesis(scratch, release, image);
  const files = [programFile, dataFile];
  const accounts = files.map(path => {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const { account } = JSON.parse(readFileSync(path));
    return { ...account, owner: new PublicKey(account.owner), data: Buffer.from(account.data[0], 'base64') };
  });
  assert.equal(programFlag, '--account');
  assert.equal(dataFlag, '--account');
  assert.equal(programId, address);
  assert.ok(accounts.every(account => account.owner.equals(LOADER)));
  assert.equal(accounts[1].data[12], 0);
  const connection = { getMultipleAccountsInfoAndContext: async ([program, data]) => {
    assert.equal(program.toBase58(), programId);
    assert.equal(data.toBase58(), dataId);
    return { context: { slot: 2 }, value: accounts };
  } };
  const selected = await svmCounterpart(connection, 1)(address, release);
  assert.equal(selected.runtimeSha256, sha256(image));
  assert.equal(selected.programSlot, 0n);
});

test('Solana absence reads the entire counterpart and ProgramData inventory at one finalized slot', async () => {
  const { svmCounterpartAbsent } = await import('../.github/scripts/svm-kitchen-deploy.mjs');
  const addresses = [7, 8].map(seed => new PublicKey(Buffer.alloc(32, seed)).toBase58());
  let slots = 11;
  let accounts = [null, null, null, null];
  const connection = { getMultipleAccountsInfoAndContext: async (keys, options) => {
    assert.equal(keys.length, 4);
    assert.equal(keys[0].toBase58(), addresses[0]);
    assert.equal(keys[2].toBase58(), addresses[1]);
    assert.deepEqual(options, { commitment: 'finalized', minContextSlot: 10 });
    return { context: { slot: slots }, value: accounts };
  } };
  const check = () => svmCounterpartAbsent(connection, 10, [], addresses);
  assert.deepEqual(await check(), { absent: true, slot: 11 });
  accounts[1] = {};
  assert.deepEqual(await check(), { absent: false, slot: 11 });
  slots = 9;
  await assert.rejects(check, /predates required slot/);
  slots = 11;
  accounts.pop();
  await assert.rejects(check, /incomplete finalized absence/);
});

test('a changed compatibility plan after buffer upload never reaches activation', async () => {
  const { activateCheckedBuffer } = await import('../.github/scripts/svm-kitchen-deploy.mjs');
  const calls = [];
  const run = stop => activateCheckedBuffer({
    revalidate: async slot => {
      calls.push(slot ?? 'before upload');
      if (stop && slot === 73) throw new Error('state changed');
    },
    upload: async () => { calls.push('upload'); },
    verifyBuffer: async () => { calls.push('verify buffer'); return 73; },
    activate: async () => { calls.push('activate'); return 'confirmed'; },
  });
  await assert.rejects(run(true), /state changed/);
  assert.deepEqual(calls, ['before upload', 'upload', 'verify buffer', 73]);
  calls.length = 0;
  assert.equal(await run(false), 'confirmed');
  assert.deepEqual(calls, ['before upload', 'upload', 'verify buffer', 73, 'activate']);
});

test('manual compatibility and deployment share an unsigned workflow that cannot request write access', () => {
  const workflow = file => load(readFileSync(join(__dirname, '..', '.github/workflows', `${file}.yml`), 'utf8'));
  const manual = workflow('kitchen-compatibility');
  const preflight = workflow('kitchen-deploy-preflight');
  const path = './.github/workflows/kitchen-deploy-preflight.yml';
  assert.deepEqual(Object.keys(manual.on), ['workflow_dispatch']);
  assert.deepEqual(manual.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(preflight.on), ['workflow_call']);
  assert.deepEqual(preflight.permissions, { contents: 'read' });
  assert.doesNotMatch(JSON.stringify(preflight.jobs), /PRIVATE_KEY|KEYPAIR|contents":"write|packages":"write|--publish-record|--apply/);
  for (const family of ['evm', 'svm']) {
    const local = workflow(`deploy-kitchen-${family}`);
    assert.deepEqual(Object.keys(local.on), ['workflow_dispatch']);
    assert.equal(local.jobs.preflight.uses, path);
    assert.equal(local.jobs.preflight.with.family, family);
    const job = manual.jobs[family];
    assert.equal(job.uses, path);
    assert.equal(job.with.family, family);
    assert.ok(!['apply_requested', 'record_only', 'deployment_signature'].some(name => Object.hasOwn(job.with, name)));
    const writes = local.jobs.apply;
    assert.equal(writes.needs, 'preflight');
    assert.match(writes.if, /inputs\.apply == true/);
    assert.equal(writes.concurrency.group, 'kitchen-production-writes');
    const signer = writes.steps.find(step => Object.keys(step.env ?? {}).some(key => key.endsWith('PRIVATE_KEY')));
    assert.ok(Object.entries(signer.env).filter(([key]) => key.endsWith('PRIVATE_KEY'))
      .every(([, value]) => value.includes('!inputs.record_only')));
  }
});

test('all four preflight calls pass only the optional RPC key to the family environment', () => {
  const workflow = file => load(readFileSync(join(__dirname, '..', '.github/workflows', `${file}.yml`), 'utf8'));
  const called = workflow('kitchen-deploy-preflight');
  assert.deepEqual(called.on.workflow_call.secrets, { ALCHEMY_API_KEY: { required: false } });
  assert.equal(called.jobs.rehearse.environment, "${{ format('kitchen-{0}-deploy-preflight', inputs.family) }}");

  const manual = workflow('kitchen-compatibility');
  const rpcSecret = { ALCHEMY_API_KEY: '${{ secrets.ALCHEMY_API_KEY }}' };
  assert.deepEqual(
    Object.values(called.jobs).flatMap(job => job.steps.filter(step => step.env?.ALCHEMY_API_KEY).map(step => step.id)),
    ['evm-plan', 'svm-plan'],
  );
  for (const family of ['evm', 'svm']) {
    assert.deepEqual(manual.jobs[family].secrets, rpcSecret);
    assert.deepEqual(workflow(`deploy-kitchen-${family}`).jobs.preflight.secrets, rpcSecret);
    const plan = called.jobs.rehearse.steps.find(step => step.id === `${family}-plan`);
    assert.equal(plan.env.ALCHEMY_API_KEY, rpcSecret.ALCHEMY_API_KEY);
  }
});
