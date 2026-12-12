import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { concatHex, decodeAbiParameters, encodeAbiParameters, encodeFunctionData, getContractAddress, getCreate2Address,
  keccak256, parseAbiItem, stringToHex, toHex, zeroAddress } from 'viem';
import { castDeploy, childEnvironment, runFoundry, signerAddress } from './cast-deploy.mjs';
import { rpcUrl } from './chain-rpc.mjs';
import { validateInitialExecutionFee } from './evm-kitchen-initial-fee.mjs';
import { predictPot, predictPotProxy, requireCreate3Activation, validatePotRuntime } from './evm-kitchen-profile.mjs';
import { assertDeploymentRecordSlot, checkedDeployRelease, prepareDeployRelease, publishDeploymentRecord } from './kitchen-deploy-release.mjs';
import { checkCompatibility, compatibilityRules, requireSamePair, sha256 } from './kitchen-local-compatibility.mjs';
import { installedPairReceipt } from './kitchen-pair-receipt.mjs';
import { initCode, json, version } from './release-artifacts.mjs';

const pkg = 'kitchen-evm';
const identity = json(new URL('../evm-deploy-identity.json', import.meta.url));
const networks = json(new URL('../chains.json', import.meta.url)).evm;
const factory = address(identity.create3Factory);
const deployer = address(identity.deployer);
const slot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const zeroWord = `0x${'00'.repeat(32)}`;
const createXProxyHash = keccak256('0x67363d3d37363d34f03d5260086018f3');
const addressType = [{ type: 'address' }];
const uintType = [{ type: 'uint256' }];
const probeSaltType = [{ type: 'string' }, { type: 'bytes32' }, { type: 'address' }];
const probeBlockSaltType = [...probeSaltType, { type: 'bytes32' }];
// Compiled from evm/script/KitchenCookCheck.sol; EVM CI requires this to equal a fresh build.
const kitchenCookCheck = json(new URL('../../evm/script/KitchenCookCheck.json', import.meta.url)).bytecode;
const probeArgs = [{ type: 'address' }, { type: 'address' }, { type: 'bytes' }, { type: 'bytes32' }, { type: 'address' }, { type: 'bool' }];
const probeResult = [...Array(5).fill({ type: 'address' }), { type: 'bytes' }, { type: 'bytes' }];
const allowedReadMethods = new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getStorageAt',
  'eth_getTransactionCount', 'eth_getBalance', 'eth_gasPrice', 'eth_call', 'eth_estimateGas', 'eth_usingBigBlocks']);

const hex = (value) => typeof value === 'string' && /^0x(?:[a-f0-9]{2})*$/i.test(value);
const digest = (value) => typeof value === 'string' && /^0x[a-f0-9]{64}$/i.test(value);
const eq = (actual, expected, label) => {
  if (actual !== expected) throw new Error(`${label} mismatch`);
};
const requireBinding = (value) => {
  if (!/^[0-9a-f]{64}$/.test(value ?? '')) throw new Error('Missing checked Kitchen release binding');
  return value;
};

function address(value, allowZero = false) {
  if (typeof value !== 'string' || !/^0x[a-f0-9]{40}$/i.test(value) || (!allowZero && value.toLowerCase() === zeroAddress)) {
    throw new Error('Invalid or zero EVM address');
  }
  return value.toLowerCase();
}

function quantity(value) {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value)) throw new Error('Invalid EVM RPC quantity');
  return BigInt(value);
}

function command(program, args, label, extra = {}) {
  const result = spawnSync(program, args, {
    env: { ...childEnvironment(), ...extra }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000,
  });
  if (result.error || result.status !== 0) throw new Error(label);
  return result.stdout;
}

function kitchenNamespace(name) {
  const inner = BigInt(keccak256(stringToHex(name))) - 1n;
  return BigInt(keccak256(encodeAbiParameters(uintType, [inner]))) & ~255n;
}
const kitchenNamespaceSlot = kitchenNamespace('sauce.storage.Kitchen');
const feeSlot = toHex(kitchenNamespaceSlot, { size: 32 });
const routerSlot = toHex(kitchenNamespaceSlot + 1n, { size: 32 });
const ownerSlot = toHex(kitchenNamespace('openzeppelin.storage.Ownable'), { size: 32 });

const fn = (signature, args = []) => encodeFunctionData({ abi: [parseAbiItem(`function ${signature}`)], args });
const deployedAddress = (data, allowZero = false) => address(decodeAbiParameters(addressType, data)[0], allowZero);

function ownerWrite(current, target) {
  if (current && current.implementation !== target.implementation) return 'upgrade';
  return !current || current.router !== target.router ? 'setRouter' : null;
}

export async function requireOwnerEOA(view, owner, action) {
  if (action && await view.code(owner) !== '0x') {
    throw new Error('Upgrade or Router setup requires an EOA Kitchen owner with no deployed code');
  }
}

export function stackPlan({ current, installed, target }) {
  const plan = ['router', ...(target.dispatcher ? ['dispatcher'] : []), 'implementation', 'kitchen'].filter(name => !installed[name]);
  const action = ownerWrite(current, target);
  if (action) plan.push(action);
  if (!installed.pot) plan.push('pot');
  return plan;
}

export function needsPotChangeAcknowledgement({ actions }) {
  // An empty generation-two proxy does not rule out funded, precomputed CREATE2 Pots.
  return actions.some(action => action !== 'dispatcher');
}

export function isIncompleteBootstrap(rehearsal) {
  // Rehearsal has already proven any occupied Router and implementation byte-for-byte.
  return rehearsal.current === null && rehearsal.actions.includes('kitchen') && rehearsal.actions.includes('pot');
}

export function isUnpairedRepair({ current, actions }, target) {
  if (!current || current.implementation !== target.implementation) return false;
  if (current.router === zeroAddress) return actions.length > 0 && actions.every(action => action === 'setRouter' || action === 'pot');
  return current.router === target.router && actions.length === 1 && actions[0] === 'pot';
}

// The receipt-only path writes nothing, so it accepts only the exact, fully installed stack and fixed Pot.
export function requireReceiptInstall({ actions }) {
  if (actions.length) throw new Error('Receipt-only verification requires the exact fully installed Kitchen and fixed Pot; nothing is written');
}

export function fixedVerificationPot(kitchen, router, creation) {
  const salt = keccak256(encodeAbiParameters(probeSaltType, ['sauce:fixed-router-verification', keccak256(creation), router]));
  return { salt, verificationPot: predictPot(kitchen, deployer, salt, true) };
}

export function rehearsalBinding(chain, releaseBinding, owner, target, rehearsal) {
  const { router, implementation, kitchen, verificationPot } = target;
  const { current, fee, probeBefore, probe, actions, expected } = rehearsal;
  const value = [chain, releaseBinding, owner, router, implementation, kitchen, verificationPot,
    current && [current.owner, current.implementation, current.router, current.fee.toString()],
    fee.toString(), probeBefore, probe, actions,
    [expected.router, expected.implementation, expected.kitchen, expected.pot].map(code => keccak256(code))];
  if (target.dispatcher) value.push(target.dispatcher, keccak256(expected.dispatcher));
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function confirmedReceipt(receipt, from, to) {
  if (!digest(receipt?.transactionHash) || !digest(receipt?.blockHash)
      || !/^0x[1-9a-f][0-9a-f]*$/i.test(receipt?.blockNumber ?? '') || receipt.status !== '0x1'
      || receipt.from?.toLowerCase() !== from || receipt.to?.toLowerCase() !== to) {
    throw new Error('Invalid or unsuccessful deployment receipt');
  }
  return { number: receipt.blockNumber, hash: receipt.blockHash.toLowerCase() };
}

export function deploymentRecord(chain, chainId, manifest, target) {
  const { router, implementation, kitchen, verificationPot } = target;
  const components = [router, implementation, kitchen, verificationPot, ...(target.dispatcher ? [target.dispatcher] : [])];
  if (new Set(components.map(value => address(value))).size !== components.length) {
    throw new Error('Deployment record requires distinct nonzero addresses');
  }
  return { package: pkg, version: manifest.version, chain, chainId, smokeTested: true,
    abisSha256: manifest.abis.sha256, router, implementation, kitchen, verificationPot,
    ...(target.dispatcher ? { dispatcher: target.dispatcher } : {}) };
}

export function readRpc(endpoint, request = fetch) {
  return async (method, params = []) => {
    if (!allowedReadMethods.has(method)) throw new Error('Only read-only EVM RPC methods are permitted');
    try {
      const response = await request(endpoint, {
        method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(25_000),
      });
      const payload = response.ok ? await response.json() : null;
      if (payload?.id !== 1 || payload.jsonrpc !== '2.0' || payload.error || !Object.hasOwn(payload, 'result')) {
        throw new Error('Invalid or failed RPC result');
      }
      return payload.result;
    } catch {
      throw new Error(`EVM provider rejected or failed ${method}`);
    }
  };
}

// `hash` names the block every read is pinned to, for checks that must be fresh at that block.
function blockView(rpc, number, hash) {
  return {
    hash,
    code: async (at) => {
      const result = await rpc('eth_getCode', [at, number]);
      if (!hex(result)) throw new Error('Invalid EVM runtime response');
      return result.toLowerCase();
    },
    nonce: async (at) => quantity(await rpc('eth_getTransactionCount', [at, number])),
    storage: async (at, key) => {
      const result = await rpc('eth_getStorageAt', [at, key, number]);
      if (!digest(result)) throw new Error('Invalid EVM storage response');
      return result;
    },
    call: async (tx, overrides) => {
      const result = await rpc('eth_call', [tx, number, ...(overrides ? [overrides] : [])]);
      if (!hex(result)) throw new Error('Invalid EVM simulation response');
      return result.toLowerCase();
    },
  };
}

async function readBlock(rpc, number = 'latest') {
  const block = await rpc('eth_getBlockByNumber', [number, false]);
  if (!block || !digest(block.hash) || (number !== 'latest' && block.number !== number)) throw new Error('Missing exact EVM block');
  quantity(block.number);
  return { number: block.number, hash: block.hash.toLowerCase() };
}

async function waitForReceiptBlock(rpc, block) {
  for (let i = 0; i < 12; i++) {
    const observed = await rpc('eth_getBlockByNumber', [block.number, false]);
    if (observed) {
      eq(observed.number, block.number, 'Confirmed block number');
      eq(observed.hash?.toLowerCase(), block.hash, 'Confirmed block hash');
      return;
    }
    await delay(5000);
  }
  throw new Error('Unable to read the confirmed deployment block');
}

export function releaseTarget({ manifest, addresses }, contracts, dir, scratch) {
  // Older CREATE2 releases remain inspectable through explorer verification, not installable here.
  requireCreate3Activation({ scheme: addresses.pot?.scheme, acknowledged: 'true' });
  eq(manifest.routerAddressing, 'content', 'Released Router addressing');
  // A Dispatcher release binds the Kitchen implementation to the Dispatcher through its one constructor argument.
  eq((contracts.Kitchen.abi.find(item => item.type === 'constructor')?.inputs ?? []).length, contracts.Dispatcher ? 1 : 0, 'Kitchen constructor arguments');
  const routerCode = initCode(contracts.Router);
  const dispatcherFile = join(scratch, 'dispatcher.hex');
  if (contracts.Dispatcher) writeFileSync(dispatcherFile, contracts.Dispatcher.bytecode);
  const routerFile = join(scratch, 'router.hex');
  const implementationFile = join(scratch, 'implementation.hex');
  writeFileSync(routerFile, routerCode);
  writeFileSync(implementationFile, contracts.Kitchen.bytecode);
  const calculated = JSON.parse(command(process.execPath, [fileURLToPath(new URL('./evm-addresses.mjs', import.meta.url)),
    '--package', pkg, '--version', manifest.version, '--commit', manifest.commit, '--router-creation', routerFile,
    ...(contracts.Dispatcher ? ['--dispatcher-creation', dispatcherFile] : []),
    '--kitchen-creation', implementationFile, '--pot-profile', join(dir, 'pot-profile.json')], 'Kitchen release address derivation failed'));
  eq(address(addresses.factory), factory, 'Release factory');
  eq(address(addresses.deployer), deployer, 'Release deployer');
  eq(addresses.chainIndependent, true, 'Release address scope');
  eq(Boolean(addresses.contracts?.dispatcher), Boolean(contracts.Dispatcher), 'Released Dispatcher artifact and address');
  for (const key of ['router', ...(contracts.Dispatcher ? ['dispatcher'] : []), 'kitchenImplementation', 'kitchen']) {
    const actual = addresses.contracts?.[key];
    const expected = calculated.contracts[key];
    for (const field of ['address', 'rawSalt', 'guardedSalt', 'initCodeHash', 'addressing', 'generation', 'proxyKind']) {
      eq(typeof actual?.[field] === 'string' ? actual[field].toLowerCase() : actual?.[field],
        typeof expected[field] === 'string' ? expected[field].toLowerCase() : expected[field], `${key} release ${field}`);
    }
  }

  const router = address(calculated.contracts.router.address);
  const implementation = address(calculated.contracts.kitchenImplementation.address);
  const kitchen = address(calculated.contracts.kitchen.address);
  const { salt, verificationPot } = fixedVerificationPot(kitchen, router, contracts.Pot.bytecode);
  const dispatcher = calculated.contracts.dispatcher?.address?.toLowerCase();
  const dispatcherCode = dispatcher ? initCode(contracts.Dispatcher) : undefined;
  const implementationCode = initCode(contracts.Kitchen, dispatcher);
  return { router, dispatcher, dispatcherCode, implementation, kitchen, salt, verificationPot, calculated: calculated.contracts, routerCode, implementationCode };
}

const codeOverride = (code) => ({ code });
const targetChild = (spec) => getCreate2Address({ from: factory, salt: spec.guardedSalt, bytecodeHash: createXProxyHash }).toLowerCase();

async function constructorRuntime(view, from, target, data, overrides = {}) {
  const runtime = await view.call({ from, data }, {
    ...overrides,
    [from]: { code: '0x', nonce: '0x1' },
    [target]: { code: '0x', nonce: '0x0', state: { [zeroWord]: zeroWord } },
  });
  if (runtime === '0x') throw new Error('Constructor simulation returned empty EVM runtime');
  return runtime;
}

async function assertAvailable(view, target, child, label) {
  const [targetNonce, code, nonce] = await Promise.all([view.nonce(target), view.code(child), view.nonce(child)]);
  if (targetNonce !== 0n || code !== '0x' || nonce !== 0n) throw new Error(`${label} CREATE3 address or child is occupied`);
}

export async function checkConstructor(view, spec, bytecode, overrides = {}) {
  const { address: released, guardedSalt, rawSalt } = spec;
  const target = address(released);
  const child = targetChild(spec);
  const [predicted, deployed] = await Promise.all([
    view.call({ to: factory, data: fn('computeCreate3Address(bytes32)', [guardedSalt]) }), view.code(target),
  ]);
  eq(deployedAddress(predicted), target, 'Onchain factory address prediction');
  const expected = await constructorRuntime(view, child, target, bytecode, overrides);
  const tx = { from: deployer, to: factory, data: fn('deployCreate3(bytes32,bytes)', [rawSalt, bytecode]) };
  if (deployed !== '0x') eq(deployed, expected, `Occupied contract runtime at ${target}`);
  else {
    await assertAvailable(view, target, child, target);
    eq(deployedAddress(await view.call(tx, Object.keys(overrides).length ? overrides : undefined)), target, 'CreateX deployment simulation');
  }
  return { expected, installed: deployed !== '0x', tx };
}

async function kitchenState(view, kitchen, overrides) {
  const [owner, router, fee] = await Promise.all(['owner()', 'router()', 'executionFee()'].map((sig) =>
    view.call({ to: kitchen, data: fn(sig) }, overrides)));
  return { owner: deployedAddress(owner), router: deployedAddress(router, true), fee: decodeAbiParameters(uintType, fee)[0] };
}

async function liveKitchen(view, kitchen) {
  const [state, word] = await Promise.all([kitchenState(view, kitchen), view.storage(kitchen, slot)]);
  const implementation = deployedAddress(word);
  eq(word.toLowerCase(), encodeAbiParameters(addressType, [implementation]).toLowerCase(), 'Live implementation slot');
  return { ...state, implementation };
}

const potCall = (kitchen, sig, salt, fixed) => ({ to: kitchen, data: fixed
  ? fn(`${sig}(address,bytes32,bool)`, [deployer, salt, true])
  : fn(`${sig}(address,bytes32)`, [deployer, salt]) });
const readProbe = async (view, kitchen, salt, overrides, fixed = false) =>
  deployedAddress(await view.call(potCall(kitchen, 'predictPot', salt, fixed), overrides));

// A dynamic Private Pot probes the Router's exact decline at mint, which a fixed Pot never does: rehearse that mint
// too, so a Router dynamic Pots cannot be minted on stops before apply. The salt is bound to the pinned block, and the
// Pot and its proxy must be empty, so the simulation runs the constructor rather than returning an existing Pot.
export async function rehearseDynamicMint(view, target, kitchen, overrides) {
  if (!target.dispatcher) return;
  if (!digest(view.hash)) throw new Error('Dynamic Pot mint rehearsal needs the pinned block hash');
  const salt = keccak256(encodeAbiParameters([{ type: 'string' }, ...addressType, ...addressType, { type: 'bytes32' }],
    ['sauce:dynamic-mint-rehearsal', target.implementation, target.router, view.hash]));
  const pot = predictPot(kitchen, deployer, salt, false);
  for (const at of [predictPotProxy(kitchen, deployer, salt, false), pot]) {
    if (await view.code(at) !== '0x') throw new Error(`Dynamic Pot mint rehearsal address ${at} has code`);
  }
  const minted = deployedAddress(await view.call({ from: deployer, ...potCall(kitchen, 'deployPot', salt, false) }, overrides));
  eq(minted, pot, 'Kitchen dynamic Pot mint simulation');
}

async function rehearse({ view, target, owner, initialFee, contracts, profile, chainId }) {
  const { router, implementation, kitchen, calculated, routerCode, implementationCode, verificationPot, salt } = target;
  const proxyBytecode = contracts.KitchenProxy.bytecode;
  if (!hex(proxyBytecode) || proxyBytecode === '0x') throw new Error('Missing Kitchen proxy creation bytecode');
  const proxy = concatHex([proxyBytecode, encodeAbiParameters([
    ...addressType, ...addressType, ...uintType,
  ], [implementation, owner, initialFee])]);
  const [routerDeploy, dispatcherDeploy] = await Promise.all([
    checkConstructor(view, calculated.router, routerCode),
    target.dispatcher ? checkConstructor(view, calculated.dispatcher, target.dispatcherCode) : undefined,
  ]);
  // The implementation constructor requires Dispatcher code, and later Kitchen calls may reach it.
  const dispatcherOverride = target.dispatcher ? { [target.dispatcher]: codeOverride(dispatcherDeploy.expected) } : {};
  const implDeploy = await checkConstructor(view, calculated.kitchenImplementation, implementationCode,
    dispatcherDeploy?.installed ? {} : dispatcherOverride);
  const implementationOverride = { ...dispatcherOverride, [implementation]: codeOverride(implDeploy.expected) };
  const kitchenDeploy = await checkConstructor(view, calculated.kitchen, proxy, implementationOverride);
  const proxiable = async (at, overrides) => {
    eq(await view.call({ to: at, data: fn('proxiableUUID()') }, overrides), slot, 'UUPS implementation UUID');
  };
  await proxiable(implementation, implementationOverride);

  const setRouter = { from: owner, to: kitchen, data: fn('setRouter(address)', [router]) };
  const upgrade = { from: owner, to: kitchen, data: fn('upgradeToAndCall(address,bytes)', [implementation, setRouter.data]) };
  const overrides = { ...implementationOverride, [router]: codeOverride(routerDeploy.expected) };
  const current = kitchenDeploy.installed ? await liveKitchen(view, kitchen) : null;
  const fee = current?.fee ?? initialFee;
  const init = { code: kitchenDeploy.expected, stateDiff: {
    [slot]: encodeAbiParameters(addressType, [implementation]),
    ...(!kitchenDeploy.installed ? { [ownerSlot]: encodeAbiParameters(addressType, [owner]), [feeSlot]: toHex(fee, { size: 32 }) } : {}),
  } };
  let probeBefore = null;

  if (current) {
    eq(current.owner, owner, 'Live Kitchen owner');
    if (await view.code(current.implementation) === '0x') throw new Error('Live Kitchen implementation has no code');
    await proxiable(current.implementation);
    probeBefore = await readProbe(view, kitchen, zeroWord);
  }
  const action = ownerWrite(current, target);
  await requireOwnerEOA(view, owner, action);
  if (action === 'upgrade') await view.call(upgrade, overrides);
  if (action === 'setRouter') await view.call(setRouter, current ? overrides : { ...overrides, [kitchen]: init });

  const after = { ...overrides, [kitchen]: { ...init, stateDiff: {
    ...init.stateDiff, [routerSlot]: encodeAbiParameters(addressType, [router]),
  } } };
  const state = await kitchenState(view, kitchen, after);
  eq(state.owner, owner, 'Simulated Kitchen owner');
  eq(state.router, router, 'Simulated Kitchen Router');
  eq(state.fee, fee, 'Simulated Kitchen fee');
  const probe = predictPot(kitchen, deployer, zeroWord);
  eq(await readProbe(view, kitchen, zeroWord, after), probe, 'Simulated stable Pot prediction');
  eq(await readProbe(view, kitchen, salt, after, true), verificationPot, 'Simulated fixed verification Pot prediction');

  const potChild = predictPotProxy(kitchen, deployer, salt, true);
  const installedPot = await view.code(verificationPot);
  if (installedPot === '0x') await assertAvailable(view, verificationPot, potChild, 'Verification Pot');
  const context = { owner: deployer, kitchen, router, salt, fixed: true, chainId, target: verificationPot,
    ...(target.dispatcher ? { dispatcher: target.dispatcher } : {}) };
  const potRuntime = await constructorRuntime(view, potChild, verificationPot, initCode(contracts.Pot, router, context), after);
  validatePotRuntime(profile, potRuntime, context);
  if (installedPot !== '0x') eq(installedPot, potRuntime, 'Occupied verification Pot runtime');
  const pot = { from: deployer, ...potCall(kitchen, 'deployPot', salt, true) };
  eq(deployedAddress(await view.call(pot, after)), verificationPot, 'Kitchen verification Pot mint simulation');
  await rehearseDynamicMint(view, target, kitchen, after);
  const actions = stackPlan({ current, target, installed: {
    router: routerDeploy.installed, implementation: implDeploy.installed, kitchen: kitchenDeploy.installed, pot: installedPot !== '0x',
    dispatcher: dispatcherDeploy?.installed,
  } });
  return { actions, fee, probe, probeBefore, current, after, potInstalled: installedPot !== '0x',
    txs: { router: routerDeploy.tx, ...(dispatcherDeploy ? { dispatcher: dispatcherDeploy.tx } : {}),
      implementation: implDeploy.tx, kitchen: kitchenDeploy.tx, setRouter, upgrade, pot },
    expected: { router: routerDeploy.expected, ...(dispatcherDeploy ? { dispatcher: dispatcherDeploy.expected } : {}),
      implementation: implDeploy.expected, kitchen: kitchenDeploy.expected, pot: potRuntime } };
}

export function evmCounterpart(view, reserved) {
  return async (at) => {
    if (reserved.includes(at)) throw new Error('Compatibility: counterpart overlaps a Kitchen deployment account');
    const code = await view.code(at);
    if (code === '0x') return await view.nonce(at) === 0n ? null : { occupied: true };
    return { runtimeSha256: sha256(Buffer.from(code.slice(2), 'hex')) };
  };
}

// The fixed verification Pot is cooked where it is installed. On the installed pair, a dynamic Private Pot and the
// Shared Pot are also minted and cooked, but only inside one unsigned call: no Pot is created on chain.
export async function evmCompatibilityCook(view, target, rehearsal, counterpart, payload, installed = false, probe = kitchenCookCheck, checkHandler = false) {
  const to = target.verificationPot;
  // The fixed Router lives in the released Pot constructor result, not a storage override.
  const overrides = installed ? undefined : rehearsal.potInstalled ? rehearsal.after : {
    ...rehearsal.after,
    [to]: { code: rehearsal.expected.pot, nonce: '0x1', state: { [zeroWord]: zeroWord } },
  };
  if (counterpart === to || Object.hasOwn(overrides ?? {}, counterpart)) throw new Error('overlapping counterpart');
  eq(deployedAddress(await view.call({ to, data: fn('router()') }, overrides)), target.router, 'Cook Pot Router');
  const data = fn('cook(address,bytes)', [counterpart, `0x${payload}`]);
  const raw = await view.call({ from: deployer, to, value: toHex(rehearsal.fee), data }, overrides);
  if (installed) {
    for (const answer of await evmInstalledPotKinds(view, target, rehearsal.fee, counterpart, payload, probe, checkHandler)) {
      eq(answer, raw, 'Installed Pot kind cook answer');
    }
  }
  return Buffer.from(raw.slice(2), 'hex');
}

// How the selected engine authenticates a Pot decides whether the handler round trip runs. A provenance-gated engine
// (registry `gate: "provenance"`) accepts any Pot this Kitchen mints through CREATE3, so the round trip is required.
// A profile-gated engine (`potProfileHash`) runs it only when its pin is this release's profile and records an explicit
// mismatch as skipped. An engine that declares neither, or both, fails closed.
// The fields a provenance-gated engine release may carry; anything else, such as a profile pin, is refused.
const PROVENANCE_ENGINE_KEYS = new Set(['version', 'address', 'router', 'runtimeSha256', 'artifactSource', 'compiler', 'probe', 'gate']);
export function handlerProbeApplicability(dispatcher, selectedVersion, releases, potProfileHash) {
  if (!dispatcher || !selectedVersion) return undefined;
  const selected = releases.find(release => release.version === selectedVersion);
  if (!digest(potProfileHash)) throw new Error('Kitchen release needs a valid potProfileHash');
  if (selected?.gate !== undefined) {
    if (selected.gate !== 'provenance' || Object.keys(selected).some(key => !PROVENANCE_ENGINE_KEYS.has(key))) {
      throw new Error('Selected engine needs exactly one of a provenance gate or a reviewed potProfileHash');
    }
    return { status: 'required', gate: 'provenance', kitchenProfileHash: potProfileHash.toLowerCase() };
  }
  const pinned = selected?.potProfileHash;
  if (!digest(pinned)) throw new Error('Selected engine needs a provenance gate or a valid reviewed potProfileHash');
  const kitchenProfileHash = potProfileHash.toLowerCase();
  const engineProfileHash = pinned.toLowerCase();
  return { status: kitchenProfileHash === engineProfileHash ? 'required' : 'skipped', kitchenProfileHash, engineProfileHash };
}

export async function evmInstalledPotKinds(view, target, fee, counterpart, payload, probe = kitchenCookCheck, checkHandler = false) {
  const program = `0x${payload}`;
  // The Pots are simulated at a salt bound to the pinned block, so state left at an older salt never blocks the check.
  if (!digest(view.hash)) throw new Error('Installed Pot kinds need the pinned block hash');
  const salt = keccak256(encodeAbiParameters(probeBlockSaltType,
    ['sauce:installed-pair-probe', keccak256(program), target.router, view.hash]));
  const creator = getContractAddress({ from: deployer, nonce: await view.nonce(deployer) }).toLowerCase();
  // A release without a Dispatcher has no `dispatcher()` to read; zero skips that binding check.
  const dispatcher = target.dispatcher ? address(target.dispatcher) : zeroAddress;
  if (checkHandler && dispatcher === zeroAddress) throw new Error('Handler check needs a Dispatcher');
  const data = concatHex([probe, encodeAbiParameters(probeArgs, [target.kitchen, counterpart, program, salt, dispatcher, checkHandler])]);
  const [kitchenRouter, privatePot, privateRouter, sharedPot, sharedRouter, privateAnswer, sharedAnswer] =
    decodeAbiParameters(probeResult, await view.call({ from: deployer, value: toHex(fee * (checkHandler ? 3n : 2n)), data }));
  eq(address(kitchenRouter), target.router, 'Installed Kitchen Router');
  eq(address(privatePot), predictPot(target.kitchen, creator, salt, false), 'Dynamic Private Pot address');
  eq(address(privateRouter), target.router, 'Dynamic Private Pot Router');
  eq(address(sharedPot), predictPot(target.kitchen, zeroAddress, salt, true), 'Shared Pot address');
  eq(address(sharedRouter), target.router, 'Shared Pot Router');
  return [privateAnswer.toLowerCase(), sharedAnswer.toLowerCase()];
}

async function verifyStage(view, kind, target, expected, owner, fee) {
  if (kind === 'router' || kind === 'dispatcher' || kind === 'implementation' || kind === 'kitchen') {
    eq(await view.code(target[kind]), expected[kind], `Confirmed ${kind} runtime`);
  }
  if (['kitchen', 'setRouter', 'upgrade'].includes(kind)) {
    const addressWord = encodeAbiParameters(addressType, [target.implementation]);
    eq((await view.storage(target.kitchen, slot)).toLowerCase(), addressWord.toLowerCase(), 'Confirmed implementation slot');
    const state = await kitchenState(view, target.kitchen);
    eq(state.owner, owner, 'Confirmed Kitchen owner');
    eq(state.fee, fee, 'Confirmed Kitchen fee');
    eq(state.router, kind === 'kitchen' ? zeroAddress : target.router, 'Confirmed Kitchen Router');
  }
  if (kind === 'pot') {
    eq(await view.code(target.verificationPot), expected.pot, 'Confirmed verification Pot runtime');
    const router = await view.call({ to: target.verificationPot, data: fn('router()') });
    eq(deployedAddress(router), target.router, 'New verification Pot Router');
  }
}

async function verifyDeployment(view, target, rehearsal, owner) {
  for (const kind of ['router', ...(target.dispatcher ? ['dispatcher'] : []), 'implementation', 'kitchen']) {
    eq(await view.code(target[kind]), rehearsal.expected[kind], `Final ${kind} runtime`);
  }
  await verifyStage(view, 'upgrade', target, rehearsal.expected, owner, rehearsal.fee);
  eq(await readProbe(view, target.kitchen, zeroWord), rehearsal.probe, 'Final stable Pot prediction');
  eq(await readProbe(view, target.kitchen, target.salt, undefined, true), target.verificationPot, 'Final fixed verification Pot prediction');
  eq(await view.code(target.verificationPot), rehearsal.expected.pot, 'Final verification Pot runtime');
}

async function usingBigBlocks(rpc, from) {
  const result = await rpc('eth_usingBigBlocks', [from]);
  if (typeof result !== 'boolean') throw new Error('Invalid HyperEVM big-block status');
  return result;
}

export async function verifyFunding(rpc, block, network, { actions, txs, expected }, hyperFee) {
  if (!actions.length) return;
  if (network.native === null) {
    console.log('Tempo funding is not proven by native balance; verify the signer fee-token route before applying');
    return;
  }
  const maxFee = hyperFee ? BigInt(hyperFee) : 2n * quantity(await rpc('eth_gasPrice'));
  if (maxFee <= 0n) throw new Error('Missing positive EVM gas quote');
  const prerequisites = {
    implementation: ['dispatcher'],
    kitchen: ['implementation'], upgrade: ['implementation', 'router'],
    setRouter: ['kitchen', 'router'], pot: ['kitchen', 'setRouter', 'upgrade'],
  };
  const pending = new Set(actions);
  const gasBySigner = new Map();
  const bigBlocksBySigner = new Map();

  for (const kind of actions) {
    const tx = txs[kind];
    let reserve = 21_000n;
    for (let i = 2; i < tx.data.length; i += 2) reserve += tx.data.slice(i, i + 2) === '00' ? 4n : 16n;
    // Later calls may depend on writes not yet made. Reserve owner gas before creating the proxy.
    if (kind === 'setRouter') reserve += 100_000n;
    else if (kind === 'upgrade') reserve += 150_000n;
    else reserve += 64_000n + 200n * BigInt((expected[kind].length - 2) / 2);

    if (hyperFee && !bigBlocksBySigner.has(tx.from)) {
      const enabled = await usingBigBlocks(rpc, tx.from);
      bigBlocksBySigner.set(tx.from, enabled);
      if (!enabled) console.log('Apply requires a funded HyperCore user for each signer that must enable big blocks');
    }
    const ready = !prerequisites[kind]?.some(action => pending.has(action));
    if (ready && (!hyperFee || bigBlocksBySigner.get(tx.from))) {
      const gas = quantity(await rpc('eth_estimateGas', [tx]));
      const padded = (gas * 12n + 9n) / 10n;
      if (!gas || (hyperFee && padded > 30_000_000n)) throw new Error('Invalid gas estimate or HyperEVM big block exceeded with headroom');
      if (padded > reserve) reserve = padded;
    }
    gasBySigner.set(tx.from, (gasBySigner.get(tx.from) ?? 0n) + reserve);
  }

  for (const [signer, gas] of gasBySigner) {
    if (quantity(await rpc('eth_getBalance', [signer, block])) < gas * maxFee) {
      throw new Error(`Insufficient EVM gas balance for ${signer}; required rehearsal reserve ${gas * maxFee} wei`);
    }
  }
}

function quoteBigBlocks(chain, endpoint, scratch) {
  const file = join(scratch, 'hyper-fees');
  command(process.execPath, [fileURLToPath(new URL('./hyperevm-fees.mjs', import.meta.url))],
    'Cannot quote both HyperEVM block fees', { CHAIN: chain, RPC: endpoint, GITHUB_ENV: file });
  const value = /^HYPEREVM_MAX_FEE_PER_GAS=([1-9][0-9]*)\n$/.exec(readFileSync(file, 'utf8'))?.[1];
  if (!value) throw new Error('Invalid HyperEVM fee quote');
  return value;
}

async function enableBigBlocks(rpc, chain, sender, key, scratch) {
  if (await usingBigBlocks(rpc, sender)) return;
  const file = join(scratch, 'typed-big-blocks.json');
  const script = fileURLToPath(new URL('./hyperliquid-big-blocks.mjs', import.meta.url));
  const result = command(process.execPath, [script, 'typed-data', '--chain', chain, '--out', file], 'Cannot prepare HyperEVM big-block opt-in');
  const nonce = /^nonce=([1-9][0-9]*)$/m.exec(result)?.[1];
  if (!nonce || !Number.isSafeInteger(Number(nonce))) throw new Error('Invalid HyperEVM opt-in nonce');
  const signature = runFoundry(['wallet', 'sign', '--private-key', key, '--data', '--from-file', file]).trim();
  if (!/^0x[0-9a-f]{130}$/i.test(signature)) throw new Error('Invalid HyperEVM big-block signature');
  command(process.execPath, [script, 'send', '--chain', chain, '--nonce', nonce, '--signature', signature],
    'HyperEVM big-block opt-in refused; the required signer must already be a funded HyperCore user');
  for (let i = 0; i < 12; i++) {
    if (await usingBigBlocks(rpc, sender)) return;
    await delay(5000);
  }
  throw new Error('HyperEVM big-block opt-in was not confirmed');
}

function requireIssuanceOwner(owner) {
  if (owner !== deployer) throw new Error('Kitchen owner must be the issuance deployer for chain writes');
}

export async function applyPlan({ rpc, endpoint, chain, target, rehearsal, scratch, owner, hyperFee, env, recheckCompatibility, minimumBlock }) {
  if (!rehearsal.actions.length) return;
  if (needsPotChangeAcknowledgement(rehearsal)) requireIssuanceOwner(owner);
  const key = env.EVM_DEPLOYER_PRIVATE_KEY;
  eq(address(signerAddress(key)), deployer, 'Protected signer address');
  let observed, latest = minimumBlock;
  const writeBlock = async () => {
    const live = await readBlock(rpc);
    if (quantity(live.number) < quantity(observed?.number ?? latest.number) ||
        quantity(live.number) < quantity(latest.number) || live.number === latest.number && live.hash !== latest.hash) {
      throw new Error('EVM write provider is behind or disagrees with the last approved observation');
    }
    latest = live;
    return live;
  };
  if (hyperFee) {
    const block = await writeBlock();
    await recheckCompatibility(blockView(rpc, block.number, block.hash));
    eq((await readBlock(rpc, block.number)).hash, block.hash, 'Counterpart check block hash');
    await enableBigBlocks(rpc, chain, deployer, key, scratch);
  }

  let expectedState = rehearsal.current;
  for (const kind of rehearsal.actions) {
    const { from, to, data } = rehearsal.txs[kind];
    // Re-simulate each exact transaction after prior steps have been confirmed, never with write keys.
    const live = await writeBlock();
    const view = blockView(rpc, live.number, live.hash);
    if (expectedState) {
      eq(await view.code(target.kitchen), rehearsal.expected.kitchen, 'Kitchen runtime before write');
      const current = await liveKitchen(view, target.kitchen);
      for (const name of ['owner', 'fee', 'router', 'implementation']) {
        eq(current[name], expectedState[name], `Kitchen ${name} before write`);
      }
    } else if (await view.code(target.kitchen) !== '0x') {
      throw new Error('Kitchen proxy appeared after rehearsal; rerun deployment preflight');
    }
    const dependencies = {
      implementation: target.dispatcher ? ['dispatcher'] : [],
      kitchen: ['implementation'], upgrade: ['implementation', 'router'],
      setRouter: ['implementation', 'router'], pot: ['implementation', 'router'],
    };
    for (const name of dependencies[kind] ?? []) {
      eq(await view.code(target[name]), rehearsal.expected[name], `Released ${name} runtime before write`);
    }
    await recheckCompatibility(view);
    const preview = await view.call({ from, to, data });
    if (['router', 'dispatcher', 'implementation', 'kitchen', 'pot'].includes(kind)) {
      eq(deployedAddress(preview), kind === 'pot' ? target.verificationPot : target[kind], `Live ${kind} transaction simulation`);
    }
    eq((await readBlock(rpc, live.number)).hash, live.hash, 'Write simulation block hash');
    const receipt = JSON.parse(castDeploy('send', [to, data, '--rpc-url', endpoint, '--json'], { key, hyperFee }));
    observed = confirmedReceipt(receipt, from, to);
    await waitForReceiptBlock(rpc, observed);
    await verifyStage(blockView(rpc, observed.number, observed.hash), kind, target, rehearsal.expected, owner, rehearsal.fee);
    if (kind === 'kitchen' || kind === 'setRouter' || kind === 'upgrade') {
      expectedState = { owner, fee: rehearsal.fee, implementation: target.implementation,
        router: kind === 'kitchen' ? zeroAddress : target.router };
    }
  }
  return observed;
}

async function main() {
  const [phase, extra] = process.argv.slice(2);
  if (extra || !['--prepare', '--preflight', '--receipt', '--authorize', '--apply', '--publish-record'].includes(phase)) throw new Error('Expected a Kitchen deployment phase');
  const env = process.env;
  const ver = version(env.VERSION);
  const dir = 'kitchen-release';
  if (phase === '--prepare') {
    const release = prepareDeployRelease(pkg, ver, dir);
    appendFileSync(env.GITHUB_OUTPUT, `binding=${release.binding}\n`);
    return;
  }
  // `--receipt` verifies the exact installed pair and writes only its receipt: like the preflight it signs,
  // sends and publishes nothing, needs no approved plan, and reads no deployment record.
  const receiptOnly = phase === '--receipt';
  const readOnly = phase === '--preflight' || receiptOnly;
  const chain = env.CHAIN;
  const net = Object.hasOwn(networks, chain) ? networks[chain] : undefined;
  if (!net) throw new Error('Unknown EVM network');
  const recordName = `deployment-kitchen-${chain}.json`;
  const binding = requireBinding(env.EXPECTED_DEPLOY_BINDING);
  if (phase === '--publish-record') {
    const bytes = readFileSync(recordName);
    await publishDeploymentRecord(pkg, ver, dir, binding, recordName, bytes);
    console.log(`Confirmed ${recordName} on ${pkg}-v${ver}`);
    return;
  }

  const release = checkedDeployRelease(pkg, ver, dir, binding);
  // Historical CREATE2 artifacts remain inspectable, but this workflow does not activate them.
  requireCreate3Activation({ scheme: release.addresses.pot?.scheme, acknowledged: 'true' });
  const { contracts } = json(join(dir, 'abis.json'));
  const profile = json(join(dir, 'pot-profile.json'));
  const owner = address(env.KITCHEN_OWNER);
  const initialFee = BigInt(validateInitialExecutionFee(env.INITIAL_EXECUTION_FEE_WEI, contracts));
  const endpoint = rpcUrl(net, env.ALCHEMY_API_KEY);
  const rpc = readRpc(endpoint);
  eq(quantity(await rpc('eth_chainId')), BigInt(net.id), 'EVM provider chain ID');
  const block = await readBlock(rpc);
  if (!readOnly) {
    const approved = /^(0x[0-9a-f]+):(0x[0-9a-f]{64})$/.exec(env.APPROVED_EVM_BLOCK ?? '');
    if (!approved || quantity(block.number) < quantity(approved[1]) || (await readBlock(rpc, approved[1])).hash !== approved[2]) {
      throw new Error('Approved EVM preflight block is missing, no longer canonical, or ahead of the provider');
    }
  }
  const view = blockView(rpc, block.number, block.hash);
  eq(keccak256(await view.code(factory)), identity.create3FactoryCodehash.toLowerCase(), 'CreateX factory runtime hash');
  const scratch = mkdtempSync(join(tmpdir(), 'kitchen-evm-'));

  try {
    const target = releaseTarget(release, contracts, dir, scratch);
    const rehearseAt = at => rehearse({ view: at, target, owner, initialFee, contracts, profile, chainId: net.id });
    const rehearsal = await rehearseAt(view);
    const recordOnly = !receiptOnly && env.RECORD_ONLY === 'true';
    if (receiptOnly) requireReceiptInstall(rehearsal);
    if (recordOnly && rehearsal.actions.length) throw new Error('Record recovery requires the exact fully installed Kitchen and fixed Pot; no writes will be sent');
    if (needsPotChangeAcknowledgement(rehearsal) && (phase === '--authorize' || env.APPLY_REQUESTED === 'true')) requireIssuanceOwner(owner);
    eq((await readBlock(rpc, block.number)).hash, block.hash, 'Preflight block hash');
    if (needsPotChangeAcknowledgement(rehearsal) && env.POT_CHANGE_ACK !== 'true') {
      if (!readOnly || env.APPLY_REQUESTED === 'true') {
        requireCreate3Activation({ scheme: 'create3', acknowledged: env.POT_CHANGE_ACK });
      }
      console.log('Apply requires acknowledging the scoped CREATE3 factory change before chain writes');
    }
    const approvedPlan = rehearsalBinding(chain, binding, owner, target, rehearsal);
    if (!readOnly && env.EXPECTED_REHEARSAL_BINDING !== approvedPlan) {
      throw new Error('Kitchen state or write plan changed since preflight; dispatch a fresh rehearsal');
    }
    const record = deploymentRecord(chain, net.id, release.manifest, target);
    const bytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`);
    const manual = env.REQUIRE_PAIRED === 'true' || receiptOnly;
    let hyperFee;
    if (!manual) {
      assertDeploymentRecordSlot(pkg, ver, dir, binding, recordName, bytes);
      if (net.bigBlocksApi && rehearsal.actions.length) hyperFee = quoteBigBlocks(chain, endpoint, scratch);
    }
    const fundingBlock = manual ? block : await readBlock(rpc);
    if (!manual) {
      if (quantity(fundingBlock.number) < quantity(block.number)) throw new Error('EVM provider is behind the approved rehearsal');
      await verifyFunding(rpc, fundingBlock.number, net, rehearsal, hyperFee);
    }
    if (!readOnly) {
      const latestView = blockView(rpc, fundingBlock.number);
      if (rehearsal.current) eq((await liveKitchen(latestView, target.kitchen)).owner, owner, 'Kitchen owner before apply');
      await requireOwnerEOA(latestView, owner, ownerWrite(rehearsal.current, target));
    }
    eq((await readBlock(rpc, fundingBlock.number)).hash, fundingBlock.hash, 'Funding check block hash');
    console.log(JSON.stringify({ chain, version: ver, owner, router: target.router, implementation: target.implementation,
      ...(target.dispatcher ? { dispatcher: target.dispatcher } : {}),
      kitchen: target.kitchen, verificationPot: target.verificationPot, feeWei: rehearsal.fee.toString(),
      oldProbe: rehearsal.probeBefore, newProbe: rehearsal.probe, actions: rehearsal.actions }));
    const kitchenEmpty = isIncompleteBootstrap(rehearsal);
    const kitchenRepair = isUnpairedRepair(rehearsal, target);
    const selectedVersion = env.COUNTERPART_VERSION;
    if (manual && !selectedVersion) throw new Error('Compatibility: manual check requires an exact counterpart version');
    const compatibilityTarget = { family: 'evm', name: chain, identity: String(net.id) };
    const rules = compatibilityRules(compatibilityTarget);
    const handlerRoundTrip = handlerProbeApplicability(
      target.dispatcher, selectedVersion, rules.releases, release.addresses.pot?.potProfileHash,
    );
    const handlerApplicable = handlerRoundTrip?.status === 'required';
    const exception = recordOnly ? 'record-recovery' : kitchenEmpty ? 'bootstrap' : kitchenRepair ? 'repair' : undefined;
    const reserved = [target.router, target.dispatcher, target.implementation, target.kitchen, target.verificationPot, factory, deployer].filter(Boolean);
    const verifyPair = (at, approved = rehearsal, installed = false) => checkCompatibility({
      target: compatibilityTarget, rules, kitchen: { ...release.pins, router: target.router },
      version: selectedVersion, plan: approvedPlan, exception, inspect: evmCounterpart(at, reserved),
      phase: installed ? 'installed' : 'rehearsal',
      verifyInstalled: () => verifyDeployment(at, target, rehearsal, owner),
      runCook: (counterpart, _, payload) => evmCompatibilityCook(at, target, approved, counterpart.address,
        payload, installed, kitchenCookCheck, handlerApplicable),
    });
    const candidate = await verifyPair(view);
    console.log(`Dispatcher handler round trip: ${handlerApplicable ? 'pending installed-pair check' :
      handlerRoundTrip ? 'skipped (engine Pot profile differs)' : 'not applicable (no Dispatcher or selected engine)'}`);
    eq((await readBlock(rpc, block.number)).hash, block.hash, 'Compatibility block hash');
    const kitchenIdentity = { ...release.pins, router: target.router, implementation: target.implementation,
      kitchen: target.kitchen, verificationPot: target.verificationPot };
    if (readOnly) {
      let installedOutput = 'installed_status=not-verified\n';
      console.log(`Kitchen compatibility: ${candidate.status}${candidate.status === 'rehearsal' ? ' (unsigned fixed-Router Pot cook passed)' : ' (counterpart absent; no paired claim)'}`);
      if (manual) {
        if (rehearsal.actions.length) {
          console.log('Installed pair: not verified; the exact released stack or fixed verification Pot is not installed');
        } else {
          const installed = requireSamePair(candidate, await verifyPair(view, rehearsal, true));
          if (handlerApplicable) console.log('Dispatcher handler round trip: passed');
          eq((await readBlock(rpc, block.number)).hash, block.hash, 'Installed compatibility block hash');
          installedOutput = `installed_status=${installed.status}\ninstalled_compatibility=${installed.binding}\n`;
          console.log(`Kitchen compatibility: ${installed.status} (unsigned cooks passed without overrides: fixed verification Pot, simulated dynamic Private and Shared Pots)`);
          const receipt = installedPairReceipt(compatibilityTarget, kitchenIdentity, installed, handlerRoundTrip);
          console.log(receipt.bytes.toString());
          if (receiptOnly) {
            writeFileSync(receipt.name, receipt.bytes, { flag: 'wx' });
            console.log(`Installed-pair receipt ${receipt.name} sha256:${sha256(receipt.bytes)}`);
          }
        }
      }
      appendFileSync(env.GITHUB_OUTPUT, `binding=${approvedPlan}\ncompatibility=${candidate.binding}\ncompatibility_status=${candidate.status}\nblock=${fundingBlock.number}:${fundingBlock.hash}\n${installedOutput}`);
      return;
    }

    eq(candidate.binding, env.EXPECTED_COMPATIBILITY, 'Approved local compatibility');
    if (phase === '--authorize') return;

    const recheckCompatibility = async at => {
      const fresh = await rehearseAt(at);
      eq(fresh.fee, rehearsal.fee, 'Kitchen fee before write');
      for (const [component, code] of Object.entries(rehearsal.expected)) {
        eq(fresh.expected[component], code, `Candidate ${component} runtime before write`);
      }
      eq((await verifyPair(at, fresh)).binding, candidate.binding, 'Fresh compatibility before write');
    };
    const lastWrite = await applyPlan({ rpc, endpoint, chain, target, rehearsal, scratch, owner, hyperFee, env,
      recheckCompatibility, minimumBlock: fundingBlock });
    const final = await readBlock(rpc);
    const floor = lastWrite ?? fundingBlock;
    if (quantity(final.number) < quantity(floor.number)) throw new Error('EVM provider is behind the last verified deployment observation');
    eq((await readBlock(rpc, floor.number)).hash, floor.hash, 'Last deployment observation block hash');
    const finalView = blockView(rpc, final.number, final.hash);
    const installed = await verifyPair(finalView, rehearsal, true);
    if (handlerApplicable) console.log('Dispatcher handler round trip: passed');
    eq(installed.pairBinding, candidate.pairBinding, 'Installed Kitchen compatibility');
    eq((await readBlock(rpc, final.number)).hash, final.hash, 'Final confirmed block hash');
    console.log(`Installed Kitchen compatibility: ${installed.status}${installed.status === 'installed-pair' ? ' (unsigned cooks passed: fixed verification Pot, simulated dynamic Private and Shared Pots)' : ' (counterpart absent; no paired claim)'}`);
    writeFileSync(recordName, bytes, { flag: 'wx' });
    if (installed.status === 'installed-pair') {
      const receipt = installedPairReceipt(compatibilityTarget, kitchenIdentity, installed, handlerRoundTrip);
      writeFileSync(receipt.name, receipt.bytes, { flag: 'wx' });
      console.log(`Installed-pair receipt ${receipt.name} sha256:${sha256(receipt.bytes)}`);
    } else if (selectedVersion) {
      throw new Error('Compatibility: a paired deploy finished without an installed-pair result');
    }
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT,
      `installed_status=${installed.status}\ninstalled_compatibility=${installed.binding}\n`);
    console.log(`Verified ${recordName}; representative Pot ${target.verificationPot}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
