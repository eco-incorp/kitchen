const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { load } = require('js-yaml');
const { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } = require('@solana/web3.js');
const idl = require('./fixtures/kitchen-fee-idl.json');

const root = join(__dirname, '..');
const verifier = import('../.github/scripts/svm-verify-kitchen.mjs');
const instructions = import('../.github/scripts/svm-kitchen-instructions.mjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const authority = Keypair.fromSeed(Buffer.alloc(32, 8)).publicKey;
const program = new PublicKey(idl.address);
const commit = 'c'.repeat(40);
const image = `solanafoundation/solana-verifiable-build@sha256:${'f'.repeat(64)}`;
const genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const elf = Buffer.from([127, 69, 76, 70, 3, 0, 9]);
const artifact = { idl, image: elf, idlSha256: 'a'.repeat(64), soSha256: hash(elf) };

const borshString = value => {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length);
  return Buffer.concat([length, bytes]);
};

async function pdaTransaction({ args, repo, slot = 77n, payer = authority, extra = [], price = 100_000, sign = authority } = {}) {
  const { pdaArgs, REPO_URL, OTTER_VERIFY } = await verifier;
  const [pda] = PublicKey.findProgramAddressSync([Buffer.from('otter_verify'), sign.toBuffer(), program.toBuffer()], OTTER_VERIFY);
  const count = Buffer.alloc(4);
  const list = args ?? pdaArgs(image);
  count.writeUInt32LE(list.length);
  const deployed = Buffer.alloc(8);
  deployed.writeBigUInt64LE(slot);
  const data = Buffer.concat([Buffer.alloc(8, 1), borshString('0.5.2'), borshString(repo ?? REPO_URL), borshString(commit),
    count, ...list.map(borshString), deployed]);
  const write = new TransactionInstruction({ programId: OTTER_VERIFY, data, keys: [
    { pubkey: pda, isSigner: false, isWritable: true },
    { pubkey: sign, isSigner: true, isWritable: false },
    { pubkey: program, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ] });
  const tx = new Transaction({ feePayer: payer, recentBlockhash: '11111111111111111111111111111111' })
    .add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }), write, ...extra);
  return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64');
}

test('accepts only a priority fee and one PDA write naming this release, recipe and deployed slot', async () => {
  const { checkPdaTransaction } = await verifier;
  const expected = { program, authority, commit, image, deployedSlot: 77 };
  const accepted = checkPdaTransaction(await pdaTransaction(), expected);
  assert.equal(accepted.instructions.length, 2);

  const other = Keypair.generate().publicKey;
  for (const [variant, error] of [
    [{ args: ['--mount-path', 'svm', '--library-name', 'kitchen', '--base-image', image] }, /exact release source/],
    [{ repo: 'https://github.com/example/kitchen' }, /exact release source/],
    [{ slot: 78n }, /exact release source/],
    [{ price: 1 }, /single otter-verify PDA write/],
    [{ payer: other, sign: other }, /single otter-verify PDA write/],
    [{ extra: [SystemProgram.transfer({ fromPubkey: authority, toPubkey: other, lamports: 1 })] }, /single otter-verify PDA write/],
  ]) {
    await assert.rejects(pdaTransaction(variant).then(encoded => checkPdaTransaction(encoded, expected)), error);
  }
});

test('reads only the upgrade authority entry for this repository, commit and executable hash as verified', async () => {
  const { explorerState, REPO_URL } = await verifier;
  const target = { authority: authority.toBase58(), commit, executableHash: 'e'.repeat(64) };
  const entry = { signer: target.authority, is_verified: true, on_chain_hash: target.executableHash,
    executable_hash: target.executableHash, repo_url: `${REPO_URL}/tree/${commit}`, commit };
  assert.equal(explorerState([entry], target), 'verified');
  assert.equal(explorerState([{ ...entry, repo_url: REPO_URL }], target), 'verified');
  for (const change of [{ commit: 'd'.repeat(40) }, { executable_hash: '0'.repeat(64) }, { on_chain_hash: '0'.repeat(64) },
    { repo_url: 'https://github.com/example/kitchen' }]) {
    assert.equal(explorerState([{ ...entry, ...change }], target), 'other-build');
  }
  assert.equal(explorerState([{ ...entry, is_verified: false }], target), 'unverified');
  assert.equal(explorerState([{ ...entry, signer: Keypair.generate().publicKey.toBase58() }], target), 'unverified');
  assert.equal(explorerState([entry, entry], target), 'unverified');
  assert.equal(explorerState({}, target), 'unverified');
});

test('requires a Kitchen-only record naming this release, cluster, program and authority', async () => {
  const { checkRecord } = await verifier;
  const { feeAccounts } = await instructions;
  const accounts = feeAccounts(idl, authority);
  const record = { package: 'kitchen-svm', program: 'kitchen', version: '1.1.0', cluster: 'solana-mainnet', genesisHash: genesis,
    programId: idl.address, idl: 'kitchen-idl.json', idlSha256: artifact.idlSha256, soSha256: artifact.soSha256, maxLen: 400000,
    upgradeAuthority: authority.toBase58(), smokeTested: true, kitchenProgramDataAddress: accounts.program_data.toBase58(),
    slot: 1, feeConfig: accounts.fee_config.toBase58(), executionFeeLamports: '85672', deploymentSignature: 'x' };
  const context = { version: '1.1.0', cluster: 'solana-mainnet', genesis, artifact };
  const bytes = value => Buffer.from(JSON.stringify(value));
  assert.ok(checkRecord(bytes(record), context).authority.equals(authority));
  assert.throws(() => checkRecord(bytes({ ...record, rpc: 'https://example.invalid' }), context), /Kitchen-only/);
  assert.throws(() => checkRecord(Buffer.from('{'), context), /Kitchen-only/);
  for (const change of [{ version: '1.0.0' }, { cluster: 'solana-devnet' }, { genesisHash: 'x' }, { soSha256: '0'.repeat(64) },
    { smokeTested: false }, { feeConfig: authority.toBase58() }, { slot: 0 }]) {
    assert.throws(() => checkRecord(bytes({ ...record, ...change }), context), /does not match/);
  }
  assert.throws(() => checkRecord(bytes({ ...record, upgradeAuthority: 'not-a-key' }), context), /invalid upgrade authority/);
});

test('requires exact deployed bytes under the recorded authority and a byte-identical rebuild', async () => {
  const { checkRebuilt, deployedKitchen, releaseRecipe } = await verifier;
  const { feeAccounts, LOADER, uint } = await instructions;
  const accounts = feeAccounts(idl, authority);
  const account = (owner, executable, data) => ({ owner, executable, data });
  const programAccount = account(LOADER, true, Buffer.concat([uint(2, 4), accounts.program_data.toBuffer()]));
  const programData = (bytes, signer = authority) =>
    account(LOADER, false, Buffer.concat([uint(3, 4), uint(55, 8), Buffer.of(1), signer.toBuffer(), bytes, Buffer.alloc(16)]));
  const connection = (data, cluster = genesis) => ({
    getGenesisHash: async () => cluster,
    getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 90 }, value: [programAccount, data, null] }),
  });
  const deployed = await deployedKitchen(connection(programData(elf)), genesis, artifact, { authority, accounts });
  assert.deepEqual(deployed, { slot: 90, programSlot: 55, executableHash: hash(Buffer.from([127, 69, 76, 70, 3, 0, 9])) });
  await assert.rejects(deployedKitchen(connection(programData(Buffer.from([127, 69, 76, 70, 3, 0, 8]))), genesis, artifact,
    { authority, accounts }), /not the released executable \(upgrade\)/);
  await assert.rejects(deployedKitchen(connection(programData(elf, Keypair.generate().publicKey)), genesis, artifact,
    { authority, accounts }), /upgrade authority/);
  await assert.rejects(deployedKitchen(connection(programData(elf), 'other'), genesis, artifact, { authority, accounts }), /genesis/);

  checkRebuilt(Buffer.from(elf), artifact);
  assert.throws(() => checkRebuilt(Buffer.concat([elf, Buffer.of(0)]), artifact), /differs from the released kitchen\.so/);

  const recipe = { image, solanaVerify: '0.5.2', mountPath: 'svm', executableHash: 'e'.repeat(64) };
  assert.equal(releaseRecipe({ toolchain: { verifiableBuild: recipe } }), recipe);
  for (const change of [{ solanaVerify: '0.5.1' }, { mountPath: '.' }, { image: 'solanafoundation/solana-verifiable-build:latest' }]) {
    assert.throws(() => releaseRecipe({ toolchain: { verifiableBuild: { ...recipe, ...change } } }), /workspace build of svm/);
  }
});

test('Verify SVM Kitchen rebuilds with the release recipe and, for submission, the explorer recipe too', () => {
  const { name, on, jobs } = load(readFileSync(join(root, '.github/workflows/verify-kitchen-svm.yml'), 'utf8'));
  assert.equal(name, 'Verify SVM Kitchen');
  assert.deepEqual(on.workflow_dispatch.inputs.cluster.options,
    Object.keys(JSON.parse(readFileSync(join(root, '.github/chains.json'), 'utf8')).svm));
  assert.equal(jobs.preflight.environment, undefined);
  assert.match(jobs.submit.if, /inputs\.cluster == 'solana-mainnet' && github\.event\.repository\.private == false$/);

  const guard = jobs.preflight.steps[0];
  const refuse = (cluster, priv) => spawnSync('bash', ['-c', guard.run], { env: { CLUSTER: cluster, PRIVATE: priv } }).status;
  assert.equal(refuse('solana-mainnet', 'false'), 0);
  assert.notEqual(refuse('solana-devnet', 'false'), 0);
  assert.notEqual(refuse('solana-mainnet', 'true'), 0);

  const rebuild = jobs.preflight.steps.find(step => step.name === 'Rebuild the tagged source with the release recipe');
  const dir = mkdtempSync(join(tmpdir(), 'kitchen-svm-verify-'));
  try {
    const source = join(dir, 'release-source');
    mkdirSync(join(source, 'svm'), { recursive: true });
    writeFileSync(join(source, 'svm/Cargo.toml'), '[workspace]\n');
    const git = (...args) => spawnSync('git', ['-C', source, ...args], { encoding: 'utf8' });
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'svm');
    const head = git('rev-parse', 'HEAD').stdout.trim();
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    // A stand-in build: logs its arguments and writes bytes that depend on whether it selected the library.
    writeFileSync(join(bin, 'solana-verify'), `#!/bin/bash
echo "$*" >> "${join(dir, 'calls')}"
test -s "$2/Cargo.toml"
mkdir -p "$2/target/deploy"
if [[ "$*" == *--library-name* && "$*" != *--workspace* ]]; then printf lib; else printf ws; fi > "$2/target/deploy/kitchen.so"
`);
    chmodSync(join(bin, 'solana-verify'), 0o755);
    const run = (submit, extraBuild = '') => spawnSync('bash', ['-e', '-c', extraBuild + rebuild.run], { cwd: dir, encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, RELEASE_COMMIT: head, VERIFY_IMAGE: image, SUBMIT: submit } });

    assert.equal(run('false').status, 0);
    assert.equal(readFileSync(join(dir, 'kitchen-rebuilt.so'), 'utf8'), 'ws');
    assert.deepEqual(readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map(line => line.split(' ').slice(2).join(' ')),
      [`--base-image ${image}`]);
    rmSync(join(dir, 'calls'));
    assert.equal(run('true').status, 0);
    assert.deepEqual(readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map(line => line.split(' ').slice(2).join(' ')),
      [`--base-image ${image}`, `--base-image ${image} --library-name kitchen -- --workspace`]);
    // Had the explorer recipe dropped --workspace, its bytes would differ and the preflight would stop.
    const dropped = 'solana-verify() { if [[ "$*" == *--workspace* ]]; then set -- "${@:1:$#-2}"; fi; command solana-verify "$@"; }\n';
    assert.notEqual(run('true', dropped).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('submission refuses another cluster and a missing preflight binding before any network read', () => {
  const script = join(root, '.github/scripts/svm-verify-kitchen.mjs');
  const run = env => spawnSync(process.execPath, [script, 'submit'], { encoding: 'utf8',
    env: { PATH: process.env.PATH, VERSION: '1.1.0', RELEASE_DIR: 'unused', ...env } });
  assert.match(run({ CLUSTER: 'solana-devnet' }).stderr, /mainnet-only/);
  assert.match(run({ CLUSTER: 'solana-mainnet' }).stderr, /EXPECTED_VERIFICATION_BINDING/);
  assert.match(run({ CLUSTER: 'solana-moonnet' }).stderr, /Unknown Solana cluster/);
});
