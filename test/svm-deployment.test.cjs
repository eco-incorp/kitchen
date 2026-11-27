const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { Keypair, SystemProgram } = require('@solana/web3.js');
const idl = require('./fixtures/kitchen-fee-idl.json');

const deploy = import('../.github/scripts/svm-kitchen-deploy.mjs');
const instructions = import('../.github/scripts/svm-kitchen-instructions.mjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const authority = Keypair.fromSeed(Buffer.alloc(32, 8)).publicKey;
const loaderAccount = (owner, executable, data) => ({ owner, executable, data });

async function deploymentFixture() {
  const { classifyDeployment } = await deploy;
  const { feeAccounts, LOADER, uint } = await instructions;
  const accounts = feeAccounts(idl, authority);
  const image = Buffer.from([127, 69, 76, 70, 3, 0, 0]);
  const program = loaderAccount(LOADER, true, Buffer.concat([uint(2, 4), accounts.program_data.toBuffer()]));
  const programData = ({ bytes = image, padding = Buffer.alloc(10), signer = authority, option = 1 } = {}) =>
    loaderAccount(LOADER, false, Buffer.concat([uint(3, 4), uint(100, 8), Buffer.of(option), signer.toBuffer(), bytes, padding]));
  const fee = n => loaderAccount(accounts.kitchen_program, false,
    Buffer.concat([Buffer.from(idl.accounts.find(account => account.name === 'ExecutionFeeConfig').discriminator), uint(n, 8)]));
  const classify = (program, data, config) => classifyDeployment({ values: [program, data, config], image, idl, accounts, authority });
  return { classify, program, programData, fee };
}

test('distinguishes no deploy, exact bytes, upgrade, and padding corruption; preserves fee zero', async () => {
  const { classify, program, programData, fee } = await deploymentFixture();
  assert.deepEqual(classify(null, null, null), { state: 'absent', capacity: 524288, existingFee: null });
  const current = classify(program, programData(), fee(0));
  assert.equal(current.state, 'current');
  assert.equal(current.capacity, 17);
  assert.equal(current.programSlot, 100);
  assert.equal(current.existingFee, '0');
  assert.equal(classify(program, programData({ bytes: Buffer.alloc(7) }), fee(17)).state, 'upgrade');
  assert.equal(classify(program, programData({ padding: Buffer.of(1) }), null).state, 'upgrade');
});

test('rejects occupied accounts, wrong loader or authority, invalid fee, and inadequate capacity', async () => {
  const { classify, program, programData, fee } = await deploymentFixture();
  assert.throws(() => classify(null, programData(), null), /dependent accounts are occupied/);
  assert.throws(() => classify(null, null, fee(0)), /dependent accounts are occupied/);
  assert.throws(() => classify({ ...program, owner: SystemProgram.programId }, programData()), /occupied/);
  assert.throws(() => classify(program, { ...programData(), executable: true }), /invalid Kitchen ProgramData/);
  assert.throws(() => classify(program, programData({ option: 0 })), /upgrade authority/);
  assert.throws(() => classify(program, programData({ signer: SystemProgram.programId })), /upgrade authority/);
  assert.throws(() => classify(program, programData({ bytes: Buffer.alloc(1), padding: Buffer.alloc(0) })), /capacity/);
  assert.throws(() => classify(program, programData(), { ...fee(0), data: Buffer.alloc(16) }), /fee configuration/);
});

test('named release verifies the full image digest, executable hash, IDL digest, and stable embedded program ID', async t => {
  const { executableHash, releasedArtifact } = await deploy;
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-svm-release-fixture-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const write = (name, bytes) => writeFileSync(join(dir, name), bytes);
  const { feeAccounts } = await instructions;
  const image = Buffer.concat([Buffer.of(127, 69, 76, 70), feeAccounts(idl, authority).kitchen_program.toBuffer(), Buffer.of(1, 0)]);
  const idlBytes = Buffer.from(JSON.stringify(idl));
  const identity = { package: 'kitchen-svm', version: '1.2.3', commit: 'a'.repeat(40) };
  const manifest = { ...identity, artifacts: [{ name: 'kitchen.so', sha256: hash(image) },
    { name: 'kitchen-idl.json', sha256: hash(idlBytes) }],
  toolchain: { verifiableBuild: { executableHash: hash(image.subarray(0, -1)) } } };
  write('addresses.json', JSON.stringify({ ...identity, clusterIndependent: true, programs: { kitchen: { programId: idl.address } } }));
  write('manifest.json', JSON.stringify(manifest));
  write('kitchen.so', image);
  write('kitchen-idl.json', idlBytes);
  assert.equal(executableHash(Buffer.concat([image, Buffer.alloc(3)])), manifest.toolchain.verifiableBuild.executableHash);
  assert.equal(releasedArtifact(dir, identity.version, idl.address).soSha256, hash(image));
  assert.throws(() => releasedArtifact(dir, '1.2.4', idl.address), /release identity mismatch/);
  assert.throws(() => releasedArtifact(dir, identity.version, authority.toBase58()), /stable Kitchen/);
  write('kitchen-idl.json', Buffer.concat([idlBytes, Buffer.of(32)]));
  assert.throws(() => releasedArtifact(dir, identity.version, idl.address), /digest mismatch: kitchen-idl.json/);
  write('kitchen-idl.json', idlBytes);
  const forged = Buffer.concat([Buffer.of(127, 69, 76, 70), authority.toBuffer(), Buffer.of(1)]);
  write('kitchen.so', forged);
  assert.throws(() => releasedArtifact(dir, identity.version, idl.address), /digest mismatch: kitchen.so/);
  manifest.artifacts[0].sha256 = hash(forged);
  manifest.toolchain.verifiableBuild.executableHash = hash(forged);
  write('manifest.json', JSON.stringify(manifest));
  assert.throws(() => releasedArtifact(dir, identity.version, idl.address), /stable Kitchen/);
});

test('binds loader confirmation to exact operation, accounts, signer and a fresh finalized slot', async () => {
  const { confirmedDeploy, installedLoaderSignature } = await deploy;
  const { feeAccounts, LOADER, uint } = await instructions;
  const accounts = feeAccounts(idl, authority);
  const instruction = {
    programIdIndex: 3, accountKeyIndexes: [1, 2, 4, 4, 4, 4, 0], data: uint(3, 4),
  };
  const message = {
    compiledInstructions: [instruction],
    staticAccountKeys: [authority, accounts.program_data, accounts.kitchen_program, LOADER, SystemProgram.programId],
    isAccountSigner: index => index === 0,
  };
  const connection = {
    getSignatureStatuses: async () => ({ value: [{ slot: 100, err: null, confirmationStatus: 'finalized' }] }),
    getTransaction: async (_, options) => {
      assert.deepEqual(options, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
      return { slot: 100, meta: { err: null }, transaction: { message } };
    },
  };
  assert.equal(await confirmedDeploy(connection, 'synthetic', 99, accounts, 3), 100);
  await assert.rejects(confirmedDeploy(connection, 'synthetic', 100, accounts, 3), /not freshly finalized/);
  await assert.rejects(confirmedDeploy(connection, 'synthetic', 99, accounts, 2), /expected Kitchen loader/);
  const signature = '1'.repeat(64);
  const current = { state: 'current', programSlot: 100, accounts };
  assert.equal(await installedLoaderSignature(connection, signature, current), signature);
  await assert.rejects(installedLoaderSignature(connection, undefined, current), /exact finalized loader signature/);
  await assert.rejects(installedLoaderSignature(connection, signature, { ...current, programSlot: 101 }), /ProgramData slot/);
  instruction.accountKeyIndexes[1] = 4;
  await assert.rejects(confirmedDeploy(connection, 'synthetic', 99, accounts, 3), /expected Kitchen loader/);
  await assert.rejects(installedLoaderSignature(connection, signature, current), /expected Kitchen loader/);
});

test('record recovery rejects an identical program reinstalled after its loader signature was proven', async () => {
  const { assertInstalledDeployment } = await deploy;
  const { classify, program, programData, fee } = await deploymentFixture();
  const exact = classify(program, programData(), fee(17));
  assertInstalledDeployment(exact, 100, '17');
  const reinstalled = programData();
  reinstalled.data.writeBigUInt64LE(101n, 4);
  const observed = classify(program, reinstalled, fee(17));
  assert.equal(observed.state, 'current');
  assert.throws(() => assertInstalledDeployment(observed, 100, '17'), /deployment slot/);
});
