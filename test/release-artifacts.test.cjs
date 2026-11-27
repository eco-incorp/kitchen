const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {createHash}=require('node:crypto');
const {spawnSync}=require('node:child_process');

test('artifact downloads use the fixed Kitchen repository and reject overrides', t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'kitchen-release-routing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const identity = { package: 'kitchen-svm', version: '2.0.0', commit: 'a'.repeat(40) };
  const assets = ['kitchen.so', 'kitchen-idl.json'].map(name => {
    fs.writeFileSync(join(dir, name), name);
    return { name, sha256: createHash('sha256').update(name).digest('hex') };
  });
  fs.writeFileSync(join(dir, 'addresses.json'), JSON.stringify(identity));
  fs.writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...identity, artifacts: assets }));
  const trace = join(dir, 'args');
  fs.writeFileSync(join(dir, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$TRACE"\n', { mode: 0o700 });
  const script = join(__dirname, '../.github/scripts/release-artifacts.mjs');
  const run = (...extra) => spawnSync(process.execPath,
    [script, '--package', 'kitchen-svm', '--version', '2.0.0', '--dir', dir, ...extra],
    { encoding: 'utf8', env: { ...process.env, PATH: dir, TRACE: trace, GITHUB_REPOSITORY: 'example/source' } });

  for (const override of [['--repo', 'eco-incorp/kitchen'], ['--repo=example/source']]) {
    const result = run(...override);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /release repository is fixed/);
    assert.equal(fs.existsSync(trace), false);
  }
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const args = fs.readFileSync(trace, 'utf8').trimEnd().split('\n');
  assert.deepEqual(args.slice(0, 5), ['release', 'download', 'kitchen-svm-v2.0.0', '--repo', 'eco-incorp/kitchen']);
});

test('Kitchen release artifacts reject identity drift, missing digests and tampered bytes',async()=>{
  const {validateRelease,version}=await import('../.github/scripts/release-artifacts.mjs');
  const dir=fs.mkdtempSync(join(tmpdir(),'kitchen-release-'));
  const save=(file,value)=>fs.writeFileSync(join(dir,file),JSON.stringify(value));
  const bytes=Buffer.from('binary'), sha256=createHash('sha256').update(bytes).digest('hex');
  const identity={package:'kitchen-svm',version:'1.0.0',commit:'a'.repeat(40)};
  const manifest={...identity,artifacts:[{name:'kitchen.so',sha256}]};
  const check=()=>validateRelease(dir,'kitchen-svm','1.0.0',['kitchen.so']);
  try {
    save('manifest.json',manifest);save('addresses.json',identity);fs.writeFileSync(join(dir,'kitchen.so'),bytes);
    check();
    save('addresses.json',{...identity,commit:'b'.repeat(40)});assert.throws(check,/commits disagree/);
    save('addresses.json',{...identity,version:'0.9.0'});assert.throws(check,/identity mismatch/);
    save('addresses.json',identity);save('manifest.json',{...manifest,artifacts:[]});assert.throws(check,/digest mismatch/);
    save('manifest.json',manifest);fs.writeFileSync(join(dir,'kitchen.so'),'corrupt');assert.throws(check,/digest mismatch/);
    for(const bad of ['v1.0.0','../1.0.0','01.0.0','--help','1.0']) assert.throws(()=>version(bad),/invalid release/);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

// Historical releases remain readable; current creation requires all five explicit arguments.
test('an initcode appends exactly the constructor arguments its released ABI declares', async () => {
  const {initCode} = await import('../.github/scripts/release-artifacts.mjs');
  const bytecode = '0x6080604052';
  const router = '0x9201aF06536Cb4819cf1F08aE7063c5997D87459';
  const legacy = {bytecode, abi: [{type: 'constructor', inputs: [{name: 'router_', type: 'address'}]}]};
  assert.equal(initCode(legacy, router), `${bytecode}${'0'.repeat(24)}${router.slice(2).toLowerCase()}`);
  assert.throws(() => initCode(legacy), /needs its Router/);

  for (const abi of [[{type: 'constructor', inputs: []}], [{type: 'function', name: 'cook', inputs: []}], []]) {
    assert.equal(initCode({bytecode, abi}, router), bytecode, 'no constructor arguments: no Router in the bytes');
    assert.equal(initCode({bytecode, abi}), bytecode, 'and none is needed');
  }
  const current = {bytecode, abi: [{type: 'constructor', inputs: ['address', 'address', 'bytes32', 'bool', 'address'].map(type => ({type}))}]};
  const context = {kitchen: '0x' + '12'.repeat(20), owner: '0x' + '34'.repeat(20), salt: '0x' + '56'.repeat(32), fixed: true};
  const encoded = [context.kitchen, context.owner, context.salt, '0x1', router]
    .map(value => value.slice(2).toLowerCase().padStart(64, '0')).join('');
  assert.equal(initCode(current, router, context), bytecode + encoded);
  assert.throws(() => initCode(current, router), /needs kitchen, owner, salt, fixed and Router/);
  assert.throws(() => initCode(current, router, {...context, fixed: undefined}), /needs kitchen/);
  assert.notEqual(initCode(current, router, {...context, fixed: false}), bytecode + encoded);

  const twoArgs = {bytecode, abi: [{type: 'constructor', inputs: [{type: 'address'}, {type: 'address'}]}]};
  assert.throws(() => initCode(twoArgs, router), /unrecognised constructor \(address,address\)/);
  assert.throws(() => initCode({bytecode: '0x', abi: []}), /no creation bytecode/);
});
