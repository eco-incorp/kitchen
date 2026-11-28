const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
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

test('only a selected counterpart yields an installed-pair receipt bound to target, Kitchen and counterpart', async () => {
  const { installedPairReceipt, installedPairReceiptName } = await library;
  const runCook = async () => Buffer.from('90'.padStart(64, '0'), 'hex');
  const installedPhase = { phase: 'installed', verifyInstalled: async () => {} };
  const identity = { ...kitchen, kitchen: `0x${'3'.repeat(40)}` };
  const receipt = (result, kitchenIdentity = identity, at = target) => installedPairReceipt(at, kitchenIdentity, result, ['fixed-router-pot']);
  const installed = await checked({ ...installedPhase, runCook });
  assert.deepEqual(installed.counterpart, { version: '2.1.0', address, runtimeSha256, probe: 'arithmetic-v1' });
  const written = receipt(installed);
  assert.equal(written.name, 'installed-pair-kitchen-base-testnet-counterpart-2.1.0.json');
  assert.deepEqual(JSON.parse(written.bytes), { status: 'installed-pair', family: 'evm', target: 'base-testnet', identity: '84532',
    kitchen: identity, counterpart: installed.counterpart, cooks: ['fixed-router-pot'] });
  // The slot is checked before any write from the rehearsal; a later run of the same pair reproduces the bytes.
  assert.ok(receipt(await checked({ runCook })).bytes.equals(written.bytes));
  assert.ok(receipt(await checked({ ...installedPhase, runCook, plan: '1'.repeat(64) })).bytes.equals(written.bytes));
  assert.ok(!receipt(installed, { ...identity, kitchen: `0x${'4'.repeat(40)}` }).bytes.equals(written.bytes));
  assert.ok(!receipt(installed, identity, { ...target, identity: '8453' }).bytes.equals(written.bytes));
  for (const exception of ['bootstrap', 'repair', 'record-recovery']) {
    const unpaired = await checked({ ...installedPhase, version: '', exception, inspect: async () => null, runCook });
    assert.equal(unpaired.status, exception);
    assert.equal(unpaired.counterpart, undefined);
    assert.throws(() => receipt(unpaired), /unpaired check has no installed-pair receipt/);
  }
  assert.throws(() => receipt({ ...installed, status: 'bootstrap' }), /unpaired check/);
  assert.throws(() => installedPairReceiptName('base-testnet', 'latest'), /exact counterpart version/);
});

test('a release slot accepts only a deployment record or an exact installed-pair receipt name', async () => {
  const { assertDeploymentRecordSlot } = await import('../.github/scripts/kitchen-deploy-release.mjs');
  const slot = name => () => assertDeploymentRecordSlot('kitchen-evm', '1.6.0', '/nonexistent', undefined, name);
  for (const name of ['deployment-kitchen-base-mainnet.json', 'installed-pair-kitchen-base-mainnet-counterpart-1.5.0.json',
    'installed-pair-kitchen-solana-devnet-counterpart-1.4.1.json']) {
    assert.throws(slot(name), /Missing checked Kitchen release binding/, name);
  }
  for (const name of ['installed-pair-kitchen-base-mainnet.json', 'deployment-kitchen-base-mainnet-counterpart-1.5.0.json',
    'installed-pair-kitchen-base-mainnet-counterpart-1.5.json', 'installed-pair-kitchen-base-mainnet-counterpart-01.5.0.json',
    'installed-pair-kitchen-base-mainnet-counterpart-latest.json', '../installed-pair-kitchen-base-mainnet-counterpart-1.5.0.json']) {
    assert.throws(slot(name), /Invalid Kitchen deployment record name/, name);
  }
});

const solanaTestnet = { family: 'svm', name: 'solana-testnet', identity: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY' };
const solanaKitchen = { ...kitchen, router: undefined, program: new PublicKey(Buffer.alloc(32, 6)).toBase58() };

test('targets, release pins and the absence inventory come only from tracked registries', async () => {
  const { compatibilityRules } = await library;
  const registry = require('../.github/compatibility-releases.json');
  const result = compatibilityRules(target);
  assert.deepEqual(result.releases.map(item => item.version), Object.keys(registry.evm));
  assert.deepEqual(result.absence, Object.values(registry.evm).map(item => item.address));
  const evm = result.releases.find(item => item.version === '1.5.0');
  assert.equal(evm.address, '0x8c3df550295f0f9975c5f0f3b017ff9982456c4a');
  assert.equal(evm.runtimeSha256, '7a592ea60a2301cd5009b6cdc1a6b47113ef1805d04c17165fa7107c8335e6e1');
  // The retired per-target approval list can neither add identity pins nor shrink the inventory.
  const retired = JSON.stringify([{ ...target, releases: { '1.4.0': { runtimeSha256 } }, absence: [address] }]);
  assert.deepEqual(compatibilityRules(target, retired), result);
  for (const wrong of [{ identity: '8453' }, { name: 'unlisted' }, { name: 'constructor' }, { family: 'other' }, { family: 'svm' }]) {
    assert.throws(() => compatibilityRules({ ...target, ...wrong }), /canonical target/);
  }
  const testnet = compatibilityRules(solanaTestnet);
  assert.deepEqual(testnet.absence, Object.values(registry.svm).map(item => item.address));
  assert.ok(testnet.releases.every(item => !Object.hasOwn(item, 'authority')));
  const previous = testnet.releases.find(item => item.version === '1.4.0');
  assert.equal(previous.runtimeSha256, 'a8844f9b11662c8da8a4df5e4ce50f4469eee67d529e8b37febd0d7d595fc471');
  assert.equal(previous.elfLength, 197168);
  const current = testnet.releases.find(item => item.version === '1.4.1');
  assert.equal(current.elfLength, 201440);
  assert.equal(current.runtimeSha256, '3b59690b7305646ecf7553f4a54faacea5fd878554a4d231a02d8a21523e41ae');
  assert.equal(current.probe, 'arithmetic-v1');
  const mainnet = compatibilityRules({ family: 'svm', name: 'solana-mainnet', identity: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' });
  assert.equal(mainnet.releases.find(item => item.version === '1.4.1').runtimeSha256,
    'f1dd51a82d48c00f9dbd5101332331314a6eb1a91d15b1174817c95f50cd3d7b');
  assert.throws(() => compatibilityRules({ ...solanaTestnet, identity: 'wrong' }), /canonical target/);
});

test('a version without a tracked runtime digest and probe cannot pair on any tracked target', async () => {
  const { checkCompatibility, compatibilityRules } = await library;
  const runCook = async () => assert.fail('an unsupported version cannot cook');
  const evm = compatibilityRules(target);
  for (const version of ['1.4.0', '1.3.0', '1.5.1', '1.5', 'latest', 'constructor']) {
    await assert.rejects(checked({ rules: evm, version, runCook }), /no reviewed public identity/);
  }
  const solana = { target: solanaTestnet, rules: compatibilityRules(solanaTestnet), kitchen: solanaKitchen, plan: 'e'.repeat(64), inspect, runCook };
  for (const version of ['1.3.0', '1.2.0', '1.4.2']) {
    await assert.rejects(checkCompatibility({ ...solana, version }), /no reviewed public identity/);
  }
});

test('an omitted version must prove every tracked release address absent and never claims a pair', async () => {
  const { checkCompatibility, compatibilityRules } = await library;
  const derived = compatibilityRules(target);
  const runCook = async () => assert.fail('an absence check cannot cook');
  const seen = [];
  const options = { rules: derived, version: '', exception: 'bootstrap', runCook, inspect: async at => { seen.push(at); return null; } };
  assert.equal((await checked(options)).status, 'bootstrap');
  assert.deepEqual(seen.sort(), [...derived.absence].sort());
  assert.equal((await checked({ ...options, phase: 'installed', verifyInstalled: async () => {} })).status, 'bootstrap');
  for (const occupied of derived.absence) {
    await assert.rejects(checked({ ...options, inspect: async at => (at === occupied ? { occupied: true } : null) }), /occupied/);
  }
  await assert.rejects(checked({ ...options, exception: undefined }), /requires an exact counterpart version/);
  const pinned = derived.releases.find(item => item.version === '1.5.0');
  const paired = await checked({ rules: derived, version: '1.5.0', kitchen: { ...kitchen, router: pinned.router },
    inspect: async () => ({ runtimeSha256: pinned.runtimeSha256 }), runCook: async () => Buffer.from('90'.padStart(64, '0'), 'hex') });
  assert.equal(paired.status, 'rehearsal');

  const solana = { target: solanaTestnet, rules: compatibilityRules(solanaTestnet), kitchen: solanaKitchen, version: '',
    exception: 'repair', plan: 'e'.repeat(64), runCook, inspect: async () => null };
  await assert.rejects(checkCompatibility(solana), /single finalized snapshot/);
  let asked;
  const repaired = await checkCompatibility({ ...solana, inspectAbsence: async addresses => { asked = addresses; return true; } });
  assert.equal(repaired.status, 'repair');
  assert.deepEqual(asked, solana.rules.absence);
  await assert.rejects(checkCompatibility({ ...solana, inspectAbsence: async () => false }), /occupied/);
});

test('a newer Kitchen release can qualify only with the reviewed counterpart identity and fixed Router', async t => {
  const { compatibilityRules } = await library;
  const rules = compatibilityRules(target);
  const release = rules.releases.find(item => item.version === '1.5.0');
  const { checkedDeployRelease } = await import('../.github/scripts/kitchen-deploy-release.mjs');
  const { sha256 } = await import('../.github/scripts/release-artifacts.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-newer-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const identity = { package: 'kitchen-evm', version: '1.6.0', commit: 'a'.repeat(40) };
  const addresses = JSON.stringify({ ...identity, contracts: { router: { address: release.router } } });
  const abis = JSON.stringify({ contracts: {} });
  const manifest = Buffer.from(JSON.stringify({ ...identity, sourceTag: 'kitchen-evm-v1.6.0',
    addressesSha256: sha256(addresses), abis: { sha256: sha256(abis) } }));
  const input = {
    'addresses.json': addresses, 'abis.json': abis, 'manifest.json': manifest,
  };
  for (const [name, bytes] of Object.entries(input)) writeFileSync(join(dir, name), bytes);
  writeFileSync(join(dir, 'deploy-release.json'), JSON.stringify({ id: 4, commit: identity.commit,
    assets: Object.fromEntries(Object.entries(input).map(([name, bytes], index) => [name, { id: index + 1, digest: `sha256:${sha256(bytes)}` }])) }));
  const authenticated = checkedDeployRelease(identity.package, identity.version, dir);
  const candidate = { ...authenticated.pins, router: authenticated.addresses.contracts.router.address };
  const runCook = async () => Buffer.from('90'.padStart(64, '0'), 'hex');
  const options = { rules, version: '1.5.0', kitchen: candidate, inspect: async () => ({ runtimeSha256: release.runtimeSha256 }), runCook };
  const rehearsal = await checked(options);
  assert.equal(rehearsal.status, 'rehearsal');
  assert.notEqual(rehearsal.pairBinding, (await checked({ ...options, kitchen: { ...candidate, version: '1.6.1' } })).pairBinding);
  await assert.rejects(checked({ ...options, kitchen: { ...candidate, manifestSha256: 'invalid' } }), /exact candidate/);
  await assert.rejects(checked({ ...options, inspect: async () => null }), /installed counterpart/);
  for (const wrong of [address, undefined]) {
    await assert.rejects(checked({ ...options, kitchen: { ...candidate, router: wrong },
      runCook: async () => assert.fail('must not cook') }), /fixed Router/);
  }
  let cooked = false;
  writeFileSync(join(dir, 'manifest.json'), Buffer.concat([manifest, Buffer.of(32)]));
  await assert.rejects(async () => checked({ ...options, runCook: () => { cooked = true; },
    kitchen: checkedDeployRelease(identity.package, identity.version, dir).pins }), /GitHub Release asset bytes differ: manifest.json/);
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
  // Each cook simulates the inline transport, then the same bytecode staged through a finalized code buffer.
  const simulated = [];
  const staged = { answer: undefined, err: null };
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
      const { message } = transaction;
      const calls = message.compiledInstructions.filter(call => message.staticAccountKeys[call.programIdIndex].toBase58() === idl.address);
      const names = calls.map(call => idl.instructions.find(item => Buffer.from(call.data).subarray(0, 8).equals(Buffer.from(item.discriminator))).name);
      simulated.push(names);
      const bytecode = Buffer.from(programs.svm, 'hex');
      if (names.at(-1) === 'cook') {
        assert.ok(Buffer.from(calls.at(-1).data).includes(bytecode));
        return { context: { slot: 11 }, value: { err: null, returnData } };
      }
      const pin = createHash('sha256').update(bytecode).digest();
      assert.ok(Buffer.from(calls[1].data).includes(bytecode));
      assert.ok(Buffer.from(calls[2].data).includes(pin) && Buffer.from(calls[3].data).includes(pin));
      const answer = staged.answer ?? Buffer.from(returnData.data[0], 'base64');
      return { context: { slot: 11 }, value: { err: staged.err,
        returnData: { ...returnData, data: [answer.toString('base64'), 'base64'] } } };
    },
  };
  const spec = { elfLength: image.length };
  const installed = await svmCounterpart(connection, 9)(engine.toBase58(), spec);
  assert.equal(installed.runtimeSha256, sha256(image));
  assert.equal(installed.authority, owner.toBase58());
  data.data[12] = 0;
  assert.equal((await svmCounterpart(connection, 9)(engine.toBase58(), spec)).authority, null);
  data.data[12] = 2;
  await assert.rejects(svmCounterpart(connection, 9)(engine.toBase58(), spec), /loader identity/);
  data.data[12] = 1;
  data.data[data.data.length - 1] = 1;
  await assert.rejects(svmCounterpart(connection, 9)(engine.toBase58(), spec), /ELF length/);
  const idl = require('./fixtures/kitchen-fee-idl.json');
  const answer = Buffer.from('90'.padStart(64, '0'), 'hex');
  const returnData = { programId: engine.toBase58(), data: [answer.toString('base64'), 'base64'] };
  const cook = () => svmCompatibilityCook(connection, { idl }, owner, { existingFee: '0', slot: 10 }, '1', engine.toBase58(), programs.svm);
  assert.deepEqual(await cook(), { result: answer, slot: 11 });
  assert.deepEqual(simulated, [['cook'], ['create_code_buffer', 'write_code_buffer', 'finalize_code_buffer', 'cook_from_account']]);
  staged.answer = Buffer.alloc(32, 1);
  await assert.rejects(cook, /inline and staged cooks returned different answers/);
  staged.answer = undefined;
  staged.err = { InstructionError: [3, 'Custom'] };
  await assert.rejects(cook, /staged cook failed/);
  staged.err = null;
  const { checkCompatibility, compatibilityRules } = await library;
  const target = { family: 'svm', name: 'solana-testnet', identity: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY' };
  const rules = compatibilityRules(target);
  const release = rules.releases.find(item => item.version === '1.4.1');
  const candidate = { ...kitchen, router: undefined, program: idl.address, version: '1.2.0', authority: owner.toBase58() };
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
  assert.deepEqual(actual.counterpart, { version: release.version, address: release.address, runtimeSha256: release.runtimeSha256,
    probe: 'arithmetic-v1', elfLength: release.elfLength, authority: owner.toBase58() });
  assert.notEqual(actual.binding, rehearsal.binding);
  // The loader authority comes from the finalized snapshot; a change between preflight and apply changes both digests.
  const drifted = await checkCompatibility({ ...options,
    inspect: async () => ({ ...installed, authority: null, runtimeSha256: release.runtimeSha256 }) });
  assert.notEqual(drifted.pairBinding, rehearsal.pairBinding);
  assert.notEqual(drifted.binding, rehearsal.binding);
  assert.equal(drifted.counterpart.authority, null);
  await assert.rejects(checkCompatibility({ ...options, inspect: async () => ({ runtimeSha256: release.runtimeSha256 }) }),
    /loader authority/);
  returnData.programId = owner.toBase58();
  await assert.rejects(cook, /wrong program/);
});

const solanaKey = seed => new PublicKey(Buffer.alloc(32, seed)).toBase58();
const kitchenAuthority = solanaKey(3);
const installedPhase = { phase: 'installed', verifyInstalled: async () => {} };
async function solanaPair(name, authority, extra = {}) {
  const { checkCompatibility, compatibilityRules } = await library;
  const target = { family: 'svm', name, identity: require('../.github/chains.json').svm[name].genesis };
  const rules = compatibilityRules(target);
  const { runtimeSha256 } = rules.releases.find(item => item.version === '1.4.1');
  return checkCompatibility({ target, rules, version: '1.4.1', plan: 'e'.repeat(64),
    kitchen: { ...solanaKitchen, authority: kitchenAuthority }, inspect: async () => ({ runtimeSha256, authority }),
    runCook: async () => Buffer.from('90'.padStart(64, '0'), 'hex'), ...extra });
}

test('a Solana counterpart must be immutable on mainnet, and immutable or held by the Kitchen authority elsewhere', async () => {
  const refused = { runCook: async () => assert.fail('a refused authority cannot cook') };
  for (const name of ['solana-mainnet', 'solana-devnet', 'solana-testnet']) {
    assert.equal((await solanaPair(name, null)).status, 'rehearsal');
    assert.equal((await solanaPair(name, null, installedPhase)).status, 'installed-pair');
    for (const phase of [{}, installedPhase]) {
      await assert.rejects(solanaPair(name, solanaKey(4), { ...phase, ...refused }), /loader authority/);
      await assert.rejects(solanaPair(name, undefined, { ...phase, ...refused }), /loader authority/);
    }
  }
  for (const phase of [{}, installedPhase]) {
    await assert.rejects(solanaPair('solana-mainnet', kitchenAuthority, { ...phase, ...refused }), /loader authority/);
  }
  for (const name of ['solana-devnet', 'solana-testnet']) {
    assert.equal((await solanaPair(name, kitchenAuthority)).status, 'rehearsal');
    assert.equal((await solanaPair(name, kitchenAuthority, installedPhase)).status, 'installed-pair');
    await assert.rejects(solanaPair(name, kitchenAuthority, { ...refused, kitchen: solanaKitchen }), /loader authority/);
  }
});

test('a manual check reports one pair only when its rehearsal and installed digests agree', async () => {
  const { requireSamePair } = await library;
  const rehearsal = await solanaPair('solana-devnet', kitchenAuthority);
  const installed = await solanaPair('solana-devnet', kitchenAuthority, installedPhase);
  assert.equal(requireSamePair(rehearsal, installed), installed);
  // The counterpart became immutable between the two finalized snapshots: each passes alone, together they refuse.
  const changed = await solanaPair('solana-devnet', null, installedPhase);
  assert.equal(changed.status, 'installed-pair');
  assert.throws(() => requireSamePair(rehearsal, changed), /installed pair differs/);
  assert.throws(() => requireSamePair(rehearsal, rehearsal), /installed pair differs/);
  assert.throws(() => requireSamePair(installed, installed), /installed pair differs/);
  assert.throws(() => requireSamePair(undefined, installed), /installed pair differs/);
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
  const release = { address, elfLength: image.length };
  assert.throws(() => immutableCounterpartGenesis(scratch, release, { authority: address, image }), /immutable genesis/);
  assert.throws(() => immutableCounterpartGenesis(scratch, release, { authority: null, image: image.subarray(1) }), /immutable genesis/);
  const [programFlag, programId, programFile, dataFlag, dataId, dataFile] =
    immutableCounterpartGenesis(scratch, release, { authority: null, image });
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
  assert.equal(selected.authority, null);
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

test('all four preflight calls pass only the optional RPC key without an environment', () => {
  const workflow = file => load(readFileSync(join(__dirname, '..', '.github/workflows', `${file}.yml`), 'utf8'));
  const called = workflow('kitchen-deploy-preflight');
  assert.deepEqual(called.on.workflow_call.secrets, { ALCHEMY_API_KEY: { required: false } });
  assert.equal(called.jobs.rehearse.environment, undefined);
  assert.doesNotMatch(JSON.stringify(called.on.workflow_call.outputs), /secrets\./);

  const manual = workflow('kitchen-compatibility');
  const rpcSecret = { ALCHEMY_API_KEY: '${{ secrets.ALCHEMY_API_KEY }}' };
  assert.deepEqual(
    Object.values(called.jobs).flatMap(job => job.steps.filter(step => step.env?.ALCHEMY_API_KEY).map(step => step.id)),
    ['evm-plan', 'svm-plan'],
  );
  for (const family of ['evm', 'svm']) {
    for (const call of [manual.jobs[family], workflow(`deploy-kitchen-${family}`).jobs.preflight]) {
      assert.equal(call.environment, undefined);
      assert.deepEqual(call.secrets, rpcSecret);
    }
    const plan = called.jobs.rehearse.steps.find(step => step.id === `${family}-plan`);
    assert.equal(plan.env.ALCHEMY_API_KEY, rpcSecret.ALCHEMY_API_KEY);
  }
});

test('no workflow or composite action reads a repository variable', () => {
  const root = join(__dirname, '..', '.github');
  const files = readdirSync(root, { recursive: true }).filter(name => /\.ya?ml$/.test(name));
  assert.ok(files.includes(join('workflows', 'kitchen-deploy-preflight.yml')));
  for (const name of files) assert.doesNotMatch(readFileSync(join(root, name), 'utf8'), /\bvars\s*[.[]/, name);
});
