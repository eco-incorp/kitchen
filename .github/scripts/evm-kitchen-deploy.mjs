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
// `cast send` may take 330 seconds, then the receipt has to seal and the new state be verified.
const sendReserve = 9 * 60_000;
const createXProxyHash = keccak256('0x67363d3d37363d34f03d5260086018f3');
const addressType = [{ type: 'address' }];
const uintType = [{ type: 'uint256' }];
const probeSaltType = [{ type: 'string' }, { type: 'bytes32' }, { type: 'address' }];
const probeBlockSaltType = [...probeSaltType, { type: 'bytes32' }];
// Compiled from evm/script/KitchenCookCheck.sol; EVM CI requires this to equal a fresh build.
const kitchenCookCheck = json(new URL('../../evm/script/KitchenCookCheck.json', import.meta.url)).bytecode;
const probeArgs = [{ type: 'address' }, { type: 'address' }, { type: 'bytes' }, { type: 'bytes32' }];
const probeResult = [...Array(5).fill({ type: 'address' }), { type: 'bytes' }, { type: 'bytes' }];
const allowedReadMethods = new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getStorageAt',
  'eth_getTransactionCount', 'eth_getTransactionReceipt', 'eth_getBalance', 'eth_gasPrice', 'eth_call', 'eth_estimateGas',
  'eth_usingBigBlocks']);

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
  const plan = ['router', 'implementation', 'kitchen'].filter(name => !installed[name]);
  const action = ownerWrite(current, target);
  if (action) plan.push(action);
  if (!installed.pot) plan.push('pot');
  return plan;
}

export function needsPotChangeAcknowledgement({ actions }) {
  // An empty generation-two proxy does not rule out funded, precomputed CREATE2 Pots.
  return actions.length !== 0;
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
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// A failure that no later read can turn into a pass. Every other failure inside a wait is retried until its time is up.
class Stop extends Error {}

export function confirmedReceipt(receipt, from, to) {
  if (!digest(receipt?.transactionHash) || !digest(receipt?.blockHash)
      || !/^0x[1-9a-f][0-9a-f]*$/i.test(receipt?.blockNumber ?? '') || receipt.status !== '0x1'
      || receipt.from?.toLowerCase() !== from || receipt.to?.toLowerCase() !== to) {
    throw new Stop('Invalid or unsuccessful deployment receipt');
  }
  return { number: receipt.blockNumber, hash: receipt.blockHash.toLowerCase() };
}

export function deploymentRecord(chain, chainId, manifest, target) {
  const { router, implementation, kitchen, verificationPot } = target;
  if (new Set([router, implementation, kitchen, verificationPot].map(value => address(value))).size !== 4) {
    throw new Error('Deployment record requires distinct nonzero addresses');
  }
  return { package: pkg, version: manifest.version, chain, chainId, smokeTested: true,
    abisSha256: manifest.abis.sha256, router, implementation, kitchen, verificationPot };
}

// INVARIANT, time: a job has one deadline, set by its first step and shared by all its phases. It covers every read, wait
// and signed action, and is never restarted. Reads and sleeps are cut to what is left, so a phase reports a failure
// itself before the job is killed.
export function startClock(budget, { now = () => performance.now(), pause = delay } = {}) {
  let end = now() + budget;
  const remaining = () => Math.max(0, end - now());

  return {
    now, remaining, pause: ms => pause(Math.min(ms, remaining())),
    // Runs `work` under a nearer deadline, which bounds each read inside it too.
    within: async (ms, work) => {
      const outer = end;
      end = Math.min(end, now() + ms);
      try {
        return await work();
      } finally {
        end = outer;
      }
    },
  };
}

function jobTime(phase, env) {
  if (phase === '--preflight' && env.JOB_DEADLINE_MS === undefined) return 15 * 60_000;
  if (!/^[1-9][0-9]{12}$/.test(env.JOB_DEADLINE_MS ?? '')) throw new Error('Missing the deadline this job must set in its first step');
  return Number(env.JOB_DEADLINE_MS) - Date.now();
}

// Nothing signed leaves the runner unless there is still time to confirm a transaction afterwards.
function requireSendTime(clock) {
  if (clock.remaining() < sendReserve) throw new Stop('Not enough time left to send and confirm a transaction; dispatch a new run');
}

// Retries `attempt` until it returns, for at most `limit` ms. An answer that arrives after the limit does not count.
async function poll(clock, limit, interval, failure, attempt) {
  let reason = 'no time left';
  const result = await clock.within(limit, async () => {
    while (clock.remaining() > 0) {
      try {
        const answer = await attempt();
        if (clock.remaining() > 0) return answer;
        reason = 'the last answer came too late';
      } catch (error) {
        if (error instanceof Stop) throw error;
        reason = error.message;
      }

      await clock.pause(interval);
    }

    return null;
  });
  if (!result) throw new Error(`${failure} (${reason})`);

  return result;
}

export function readRpc(endpoint, request = fetch, clock) {
  return async (method, params = []) => {
    if (!allowedReadMethods.has(method)) throw new Error('Only read-only EVM RPC methods are permitted');
    const timeout = Math.floor(Math.min(25_000, clock?.remaining() ?? Infinity));
    if (timeout <= 0) throw new Error(`The time budget ran out before ${method}`);
    try {
      const response = await request(endpoint, {
        method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeout),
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

// `at` is what every read names: a block number, or a block hash. `hash` is that block's hash, for checks that must be
// fresh at it.
function blockView(rpc, at, hash) {
  return {
    hash,
    code: async (account) => {
      const result = await rpc('eth_getCode', [account, at]);
      if (!hex(result)) throw new Error('Invalid EVM runtime response');
      return result.toLowerCase();
    },
    nonce: async (account) => quantity(await rpc('eth_getTransactionCount', [account, at])),
    storage: async (account, key) => {
      const result = await rpc('eth_getStorageAt', [account, key, at]);
      if (!digest(result)) throw new Error('Invalid EVM storage response');
      return result;
    },
    call: async (tx, overrides) => {
      const result = await rpc('eth_call', [tx, at, ...(overrides ? [overrides] : [])]);
      if (!hex(result)) throw new Error('Invalid EVM simulation response');
      return result.toLowerCase();
    },
  };
}

async function readBlock(rpc, number = 'latest') {
  const block = await rpc('eth_getBlockByNumber', [number, false]);
  if (!block || !digest(block.hash) || (number.startsWith('0x') && block.number !== number)) throw new Error('Missing exact EVM block');
  quantity(block.number);
  return { number: block.number, hash: block.hash.toLowerCase(), parentHash: block.parentHash?.toLowerCase() };
}

// INVARIANT, one chain: every block the script accepts descends from the one it accepted before, through unbroken parent
// hashes. Equal or rising heights prove nothing, because a load-balanced provider can answer each read from a different
// view. Two answers that cannot be on one chain stop the run; they are never retried into agreement.
async function requireDescendant(rpc, from, to) {
  const start = quantity(from.number);
  const end = quantity(to.number);
  const conflict = () => new Stop(`The provider's blocks ${start} and ${end} are not on one chain; nothing more was sent or recorded`);
  if (end < start) throw new Error(`the provider is at block ${end}, behind ${start}`);

  if (end === start) {
    if (to.hash !== from.hash) throw conflict();
    return;
  }

  let parent = from.hash;
  for (let next = start + 1n; next < end; next += 20n) {
    const size = Number(end - next < 20n ? end - next : 20n);
    const blocks = await Promise.all(Array.from({ length: size }, (_, i) => readBlock(rpc, toHex(next + BigInt(i)))));

    for (const block of blocks) {
      if (block.parentHash !== parent) throw conflict();
      parent = block.hash;
    }
  }

  if (to.parentHash !== parent) throw conflict();
}

// The one disagreement that may resolve: an OP-stack node can return a preconfirmed receipt, whose block hash is
// provisional. Nothing is accepted until the block at that height has the receipt's hash, the next block names it as its
// parent, and it descends from `tip`, the block accepted before the send.
function sealedReceipt(rpc, tip, hash, from, to, clock) {
  return poll(clock, 120_000, 5000, 'A sent transaction could not be confirmed in a sealed block; inspect it before retrying', async () => {
    const receipt = await rpc('eth_getTransactionReceipt', [hash]);
    if (!receipt) throw new Error('no receipt yet');
    const { number, hash: receiptBlock } = confirmedReceipt(receipt, from, to);
    eq(receipt.transactionHash.toLowerCase(), hash.toLowerCase(), 'Confirmed transaction hash');

    const child = await readBlock(rpc, toHex(quantity(number) + 1n));
    const block = await readBlock(rpc, number);
    if (child.parentHash !== receiptBlock || block.hash !== receiptBlock) throw new Error('its block is not sealed yet');
    await requireDescendant(rpc, tip, block);

    return block;
  });
}

// INVARIANT, evidence: a receipt or record states what is installed in one settled block, and every read behind it names
// that block's hash, so no other view can answer. Settled is the provider's `safe` block, or `finalized` where
// chains.json says the network has no `safe`. After a write, the settled block must descend from the write's block.
const settledView = (rpc, block) => blockView(rpc, { blockHash: block.hash, requireCanonical: true }, block.hash);

// Without a write, an installation that already settled passes at once, however far the settled block trails the newest.
export function settledBlock(rpc, { tag, lastWrite, verifyInstalled }, clock) {
  const failure = `The installed state could not be verified at a ${tag} block in time; nothing was recorded, use record_only later`;

  return poll(clock, Infinity, 10_000, failure, async () => {
    const settled = await readBlock(rpc, tag);
    if (lastWrite) await requireDescendant(rpc, lastWrite, settled);
    await requireDescendant(rpc, await readBlock(rpc, settled.number), settled);
    await verifyInstalled(settledView(rpc, settled));

    return settled;
  });
}

export function releaseTarget({ manifest, addresses }, contracts, dir, scratch) {
  // Older CREATE2 releases remain inspectable through explorer verification, not installable here.
  requireCreate3Activation({ scheme: addresses.pot?.scheme, acknowledged: 'true' });
  eq(manifest.routerAddressing, 'content', 'Released Router addressing');
  eq((contracts.Kitchen.abi.find(item => item.type === 'constructor')?.inputs ?? []).length, 0, 'Kitchen constructor arguments');
  const routerCode = initCode(contracts.Router);
  const implementationCode = initCode(contracts.Kitchen);
  const routerFile = join(scratch, 'router.hex');
  const implementationFile = join(scratch, 'implementation.hex');
  writeFileSync(routerFile, routerCode);
  writeFileSync(implementationFile, implementationCode);
  const calculated = JSON.parse(command(process.execPath, [fileURLToPath(new URL('./evm-addresses.mjs', import.meta.url)),
    '--package', pkg, '--version', manifest.version, '--commit', manifest.commit, '--router-creation', routerFile,
    '--kitchen-creation', implementationFile, '--pot-profile', join(dir, 'pot-profile.json')], 'Kitchen release address derivation failed'));
  eq(address(addresses.factory), factory, 'Release factory');
  eq(address(addresses.deployer), deployer, 'Release deployer');
  eq(addresses.chainIndependent, true, 'Release address scope');
  for (const key of ['router', 'kitchenImplementation', 'kitchen']) {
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
  return { router, implementation, kitchen, salt, verificationPot, calculated: calculated.contracts, routerCode, implementationCode };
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

async function checkConstructor(view, spec, bytecode, overrides = {}) {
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

async function rehearse({ view, target, owner, initialFee, contracts, profile, chainId }) {
  const { router, implementation, kitchen, calculated, routerCode, implementationCode, verificationPot, salt } = target;
  const proxyBytecode = contracts.KitchenProxy.bytecode;
  if (!hex(proxyBytecode) || proxyBytecode === '0x') throw new Error('Missing Kitchen proxy creation bytecode');
  const proxy = concatHex([proxyBytecode, encodeAbiParameters([
    ...addressType, ...addressType, ...uintType,
  ], [implementation, owner, initialFee])]);
  const [routerDeploy, implDeploy] = await Promise.all([
    checkConstructor(view, calculated.router, routerCode), checkConstructor(view, calculated.kitchenImplementation, implementationCode),
  ]);
  const implementationOverride = { [implementation]: codeOverride(implDeploy.expected) };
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
  const context = { owner: deployer, kitchen, router, salt, fixed: true, chainId, target: verificationPot };
  const potRuntime = await constructorRuntime(view, potChild, verificationPot, initCode(contracts.Pot, router, context), after);
  validatePotRuntime(profile, potRuntime, context);
  if (installedPot !== '0x') eq(installedPot, potRuntime, 'Occupied verification Pot runtime');
  const pot = { from: deployer, ...potCall(kitchen, 'deployPot', salt, true) };
  eq(deployedAddress(await view.call(pot, after)), verificationPot, 'Kitchen verification Pot mint simulation');
  const actions = stackPlan({ current, target, installed: {
    router: routerDeploy.installed, implementation: implDeploy.installed, kitchen: kitchenDeploy.installed, pot: installedPot !== '0x',
  } });
  return { actions, fee, probe, probeBefore, current, after, potInstalled: installedPot !== '0x',
    txs: { router: routerDeploy.tx, implementation: implDeploy.tx, kitchen: kitchenDeploy.tx, setRouter, upgrade, pot },
    expected: { router: routerDeploy.expected, implementation: implDeploy.expected, kitchen: kitchenDeploy.expected, pot: potRuntime } };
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
export async function evmCompatibilityCook(view, target, rehearsal, counterpart, payload, installed = false, probe = kitchenCookCheck) {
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
    for (const answer of await evmInstalledPotKinds(view, target, rehearsal.fee, counterpart, payload, probe)) {
      eq(answer, raw, 'Installed Pot kind cook answer');
    }
  }
  return Buffer.from(raw.slice(2), 'hex');
}

export async function evmInstalledPotKinds(view, target, fee, counterpart, payload, probe = kitchenCookCheck) {
  const program = `0x${payload}`;
  // The Pots are simulated at a salt bound to the pinned block, so state left at an older salt never blocks the check.
  if (!digest(view.hash)) throw new Error('Installed Pot kinds need the pinned block hash');
  const salt = keccak256(encodeAbiParameters(probeBlockSaltType,
    ['sauce:installed-pair-probe', keccak256(program), target.router, view.hash]));
  const creator = getContractAddress({ from: deployer, nonce: await view.nonce(deployer) }).toLowerCase();
  const data = concatHex([probe, encodeAbiParameters(probeArgs, [target.kitchen, counterpart, program, salt])]);
  const [kitchenRouter, privatePot, privateRouter, sharedPot, sharedRouter, privateAnswer, sharedAnswer] =
    decodeAbiParameters(probeResult, await view.call({ from: deployer, value: toHex(fee * 2n), data }));
  eq(address(kitchenRouter), target.router, 'Installed Kitchen Router');
  eq(address(privatePot), predictPot(target.kitchen, creator, salt, false), 'Dynamic Private Pot address');
  eq(address(privateRouter), target.router, 'Dynamic Private Pot Router');
  eq(address(sharedPot), predictPot(target.kitchen, zeroAddress, salt, true), 'Shared Pot address');
  eq(address(sharedRouter), target.router, 'Shared Pot Router');
  return [privateAnswer.toLowerCase(), sharedAnswer.toLowerCase()];
}

async function verifyStage(view, kind, target, expected, owner, fee) {
  if (kind === 'router' || kind === 'implementation' || kind === 'kitchen') {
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
  for (const kind of ['router', 'implementation', 'kitchen']) {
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

export async function applyPlan({ rpc, endpoint, chain, target, rehearsal, scratch, owner, hyperFee, env, recheckCompatibility, minimumBlock, clock }) {
  if (!rehearsal.actions.length) return;
  requireIssuanceOwner(owner);
  const key = env.EVM_DEPLOYER_PRIVATE_KEY;
  eq(address(signerAddress(key)), deployer, 'Protected signer address');
  // The newest accepted block. Each approved block and each write's block extends it.
  let tip = minimumBlock;
  let lastWrite;
  // A load-balanced provider can answer from a node that has not caught up yet, so give it time before stopping.
  const writeBlock = async () => {
    tip = await poll(clock, 60_000, 5000, 'EVM write provider is behind the last accepted block', async () => {
      const live = await readBlock(rpc);
      await requireDescendant(rpc, tip, live);
      return live;
    });

    return tip;
  };
  if (hyperFee) {
    const block = await writeBlock();
    await recheckCompatibility(blockView(rpc, block.number));
    eq((await readBlock(rpc, block.number)).hash, block.hash, 'Counterpart check block hash');
    requireSendTime(clock);
    await enableBigBlocks(rpc, chain, deployer, key, scratch);
  }

  let expectedState = rehearsal.current;
  for (const kind of rehearsal.actions) {
    const { from, to, data } = rehearsal.txs[kind];
    // Re-simulate each exact transaction after prior steps have been confirmed, never with write keys.
    const live = await writeBlock();
    const view = blockView(rpc, live.number);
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
      kitchen: ['implementation'], upgrade: ['implementation', 'router'],
      setRouter: ['implementation', 'router'], pot: ['implementation', 'router'],
    };
    for (const name of dependencies[kind] ?? []) {
      eq(await view.code(target[name]), rehearsal.expected[name], `Released ${name} runtime before write`);
    }
    await recheckCompatibility(view);
    const preview = await view.call({ from, to, data });
    if (['router', 'implementation', 'kitchen', 'pot'].includes(kind)) {
      eq(deployedAddress(preview), kind === 'pot' ? target.verificationPot : target[kind], `Live ${kind} transaction simulation`);
    }
    eq((await readBlock(rpc, live.number)).hash, live.hash, 'Write simulation block hash');
    const nonce = await view.nonce(from);
    console.log(`Sending ${kind} from ${from} with nonce ${nonce}`);
    let receipt;
    try {
      receipt = JSON.parse(castDeploy('send', [to, data, '--rpc-url', endpoint, '--json'], { key, hyperFee,
        beforeSend: () => requireSendTime(clock) }));
    } catch (error) {
      if (error instanceof Stop) throw error;
      // `cast` can fail after it broadcast, and then its hash is unknown. Only the nonce and the chain can tell.
      throw new Error(`The ${kind} transaction may have been sent. Check nonce ${nonce} of ${from} and the chain before another run (${error.message})`);
    }
    if (digest(receipt?.transactionHash)) console.log(`Sent ${kind} transaction ${receipt.transactionHash}`);
    confirmedReceipt(receipt, from, to);
    lastWrite = await sealedReceipt(rpc, tip, receipt.transactionHash, from, to, clock);
    tip = lastWrite;
    await verifyStage(blockView(rpc, lastWrite.number), kind, target, rehearsal.expected, owner, rehearsal.fee);
    if (kind === 'kitchen' || kind === 'setRouter' || kind === 'upgrade') {
      expectedState = { owner, fee: rehearsal.fee, implementation: target.implementation,
        router: kind === 'kitchen' ? zeroAddress : target.router };
    }
  }
  return lastWrite;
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
  const clock = startClock(jobTime(phase, env));
  const rpc = readRpc(endpoint, fetch, clock);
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
    if (rehearsal.actions.length && (phase === '--authorize' || env.APPLY_REQUESTED === 'true')) requireIssuanceOwner(owner);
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
      kitchen: target.kitchen, verificationPot: target.verificationPot, feeWei: rehearsal.fee.toString(),
      oldProbe: rehearsal.probeBefore, newProbe: rehearsal.probe, actions: rehearsal.actions }));
    const kitchenEmpty = isIncompleteBootstrap(rehearsal);
    const kitchenRepair = isUnpairedRepair(rehearsal, target);
    const selectedVersion = env.COUNTERPART_VERSION;
    if (manual && !selectedVersion) throw new Error('Compatibility: manual check requires an exact counterpart version');
    const compatibilityTarget = { family: 'evm', name: chain, identity: String(net.id) };
    const rules = compatibilityRules(compatibilityTarget);
    const exception = recordOnly ? 'record-recovery' : kitchenEmpty ? 'bootstrap' : kitchenRepair ? 'repair' : undefined;
    const reserved = [target.router, target.implementation, target.kitchen, target.verificationPot, factory, deployer];
    const verifyPair = (at, approved = rehearsal, installed = false) => checkCompatibility({
      target: compatibilityTarget, rules, kitchen: { ...release.pins, router: target.router },
      version: selectedVersion, plan: approvedPlan, exception, inspect: evmCounterpart(at, reserved),
      phase: installed ? 'installed' : 'rehearsal',
      verifyInstalled: () => verifyDeployment(at, target, rehearsal, owner),
      runCook: (counterpart, _, payload) => evmCompatibilityCook(at, target, approved, counterpart.address, payload, installed),
    });
    const tag = net.settledBlock ?? 'safe';
    // Without the tag, or reads by block hash, nothing could be recorded afterwards. Refuse before the first write.
    if (!manual || receiptOnly) await settledView(rpc, await readBlock(rpc, tag)).code(factory);
    const verifySettledPair = async lastWrite => {
      const settled = await settledBlock(rpc, { tag, lastWrite,
        verifyInstalled: at => verifyDeployment(at, target, rehearsal, owner) }, clock);
      const installed = await verifyPair(settledView(rpc, settled), rehearsal, true);
      eq((await readBlock(rpc, settled.number)).hash, settled.hash, 'Settled block hash');
      console.log(`Installed state verified at ${tag} block ${quantity(settled.number)}`);

      return installed;
    };
    const candidate = await verifyPair(view);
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
          eq((await readBlock(rpc, block.number)).hash, block.hash, 'Installed compatibility block hash');
          installedOutput = `installed_status=${installed.status}\ninstalled_compatibility=${installed.binding}\n`;
          console.log(`Kitchen compatibility: ${installed.status} (unsigned cooks passed without overrides: fixed verification Pot, simulated dynamic Private and Shared Pots)`);
          const receipt = installedPairReceipt(compatibilityTarget, kitchenIdentity, installed);
          console.log(receipt.bytes.toString());
          if (receiptOnly) {
            const settled = requireSamePair(candidate, await verifySettledPair());
            eq(settled.pairBinding, installed.pairBinding, 'Settled Kitchen compatibility');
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
      recheckCompatibility, minimumBlock: fundingBlock, clock });
    const installed = await verifySettledPair(lastWrite);
    eq(installed.pairBinding, candidate.pairBinding, 'Installed Kitchen compatibility');
    console.log(`Installed Kitchen compatibility: ${installed.status}${installed.status === 'installed-pair' ? ' (unsigned cooks passed: fixed verification Pot, simulated dynamic Private and Shared Pots)' : ' (counterpart absent; no paired claim)'}`);
    writeFileSync(recordName, bytes, { flag: 'wx' });
    if (installed.status === 'installed-pair') {
      const receipt = installedPairReceipt(compatibilityTarget, kitchenIdentity, installed);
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
