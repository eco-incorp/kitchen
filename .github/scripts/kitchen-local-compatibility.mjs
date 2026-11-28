import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const tracked = name => JSON.parse(readFileSync(new URL(`../${name}.json`, import.meta.url)));
const registry = tracked('compatibility-releases');
const networks = tracked('chains');
const exactVersion = value => typeof value === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const addressShape = (family, value) => typeof value === 'string' && (family === 'evm'
  ? /^0x(?!0{40}$)[a-f0-9]{40}$/.test(value) : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value));
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = message => { throw new Error(`Compatibility: ${message}`); };

// Public compiler 2.6.2 and 2.6.4 emitted these same programs for 19 * 7 + 11.
export const programs = Object.freeze({
  evm: 'a502004ad1514702000eb19000b602002a01209554010b0107f1232101208ae1d18905200000000031000000000000000000000000000000000000000000000000000000000000000013',
  svm: 'a5020043d1514702000eb19000b602002301209554010b0107f1232101208ae1d189000000000000000000000000000000000000000000000000000000000000000013',
});
const answer = Buffer.from('90'.padStart(64, '0'), 'hex');

// A target is a tracked network; its releases and absence inventory are every tracked public release.
export function compatibilityRules(target) {
  const { family, name } = target;
  const network = Object.hasOwn(programs, family) && Object.hasOwn(networks[family], name) ? networks[family][name] : undefined;
  if (!network || target.identity !== (family === 'evm' ? String(network.id) : network.genesis)) fail('no tracked canonical target');
  const variant = name === 'solana-mainnet' ? 'mainnet' : 'devnet';
  const releases = Object.entries(registry[family]).map(([version, pinned]) => (family === 'evm' ? { version, ...pinned }
    : { version, ...pinned, runtimeSha256: pinned[variant], elfLength: pinned.elfLengths?.[variant] }));
  return { ...target, releases, absence: releases.map(release => release.address) };
}

export async function requireCounterpart(rules, version, inspect, exception, inspectAbsence) {
  if (!version) {
    if (!['bootstrap', 'repair', 'record-recovery'].includes(exception)) fail('normal deployment requires an exact counterpart version');
    if (!rules.absence?.length || new Set(rules.absence).size !== rules.absence.length ||
        rules.releases.some(release => !rules.absence.includes(release.address))) fail('incomplete public absence inventory');
    if (rules.family === 'svm' && !inspectAbsence) fail('Solana absence requires a single finalized snapshot');
    const absent = inspectAbsence ? await inspectAbsence(rules.absence)
      : (await Promise.all(rules.absence.map(at => inspect(at)))).every(account => account === null);
    if (!absent) fail('a reviewed counterpart address is occupied; select and prove an exact version');
    return null;
  }
  const release = rules.releases.find(item => item.version === version);
  if (!exactVersion(version) || !release || !addressShape(rules.family, release.address) || !digest(release.runtimeSha256) ||
      (rules.family === 'svm' && !(Number.isSafeInteger(release.elfLength) && release.elfLength >= 64 && release.elfLength <= 524288)) ||
      release.probe !== 'arithmetic-v1') fail('no reviewed public identity and known-answer program for the requested version');
  const installed = await inspect(release.address, release);
  if (installed?.runtimeSha256 !== release.runtimeSha256) fail('installed counterpart does not match the exact reviewed release');
  return { release, installed };
}

export async function checkCompatibility({ target, rules, kitchen, version, plan, inspect, runCook, exception,
  inspectAbsence, phase = 'rehearsal', verifyInstalled }) {
  const { family, name, identity } = target;
  if (!Object.hasOwn(programs, family) || rules?.family !== family || rules.name !== name || rules.identity !== identity) {
    fail('missing reviewed canonical target');
  }
  const { version: kitchenVersion, manifestSha256, artifactSha256, addressesSha256 } = kitchen;
  if (!exactVersion(kitchenVersion) || ![manifestSha256, artifactSha256, addressesSha256, plan].every(digest)) {
    fail('missing exact candidate Kitchen release and plan pins');
  }
  if (family === 'svm' && !addressShape(family, kitchen.program)) fail('missing canonical Kitchen program');
  if (phase !== 'rehearsal' && phase !== 'installed') fail('invalid compatibility phase');
  if (phase === 'installed') {
    if (!verifyInstalled) fail('independent installed Kitchen identity is required');
    await verifyInstalled();
  }
  const selected = await requireCounterpart(rules, version, inspect, exception, inspectAbsence);
  if (selected) {
    if (family === 'evm' && (!addressShape(family, kitchen.router) || kitchen.router !== selected.release.router)) {
      fail('Kitchen fixed Router does not match the counterpart release');
    }
    // Solana loader authority is read from the finalized ProgramData snapshot, never supplied. A mainnet counterpart
    // must be immutable; elsewhere the only other accepted holder is the public Kitchen authority.
    const { authority } = selected.installed;
    if (family === 'svm' && authority !== null && !(name !== 'solana-mainnet' && addressShape(family, authority) &&
        authority === kitchen.authority)) fail('counterpart loader authority is not permitted on this cluster');
    let result;
    try { result = await runCook(selected.release, selected.installed, programs[family]); }
    catch { fail('required unsigned cook against candidate Kitchen could not be proven'); }
    if (!Buffer.isBuffer(result) || !result.equals(answer)) fail('candidate cook returned the wrong known answer');
  }
  const status = selected ? (phase === 'installed' ? 'installed-pair' : 'rehearsal') : exception;
  const proof = selected?.release;
  const pairBinding = sha256(JSON.stringify([family, name, identity, kitchenVersion, manifestSha256, artifactSha256,
    addressesSha256, plan, kitchen.router, kitchen.program,
    proof ? [proof.version, proof.address, proof.runtimeSha256, proof.probe, selected.installed.authority, proof.elfLength]
      : [exception, rules.absence]]));
  const counterpart = proof && { version: proof.version, address: proof.address, runtimeSha256: proof.runtimeSha256,
    probe: proof.probe, ...(family === 'svm' ? { elfLength: proof.elfLength, authority: selected.installed.authority } : {}) };
  return { status, pairBinding, binding: sha256(JSON.stringify([pairBinding, phase, status])), ...(counterpart && { counterpart }) };
}

// A manual run reports a rehearsal and an installed pair; both must bind the same counterpart observation.
export function requireSamePair(rehearsal, installed) {
  if (rehearsal?.status !== 'rehearsal' || installed?.status !== 'installed-pair' ||
      installed.pairBinding !== rehearsal.pairBinding) fail('installed pair differs from the rehearsed counterpart');
  return installed;
}

// The release receipt for one verified pair. It holds only stable public identities, never a plan, slot or block,
// so rerunning the same pair reproduces its bytes. Deploy writes it only after the installed phase passes; an
// unpaired bootstrap, repair or record recovery has no counterpart and therefore no receipt.
export function installedPairReceiptName(name, version) {
  if (!exactVersion(version)) fail('an installed-pair receipt needs an exact counterpart version');
  return `installed-pair-kitchen-${name}-counterpart-${version}.json`;
}

export function installedPairReceipt(target, kitchen, result, cooks) {
  if (!result?.counterpart || !['rehearsal', 'installed-pair'].includes(result.status)) fail('an unpaired check has no installed-pair receipt');
  const { family, name, identity } = target;
  const receipt = { status: 'installed-pair', family, target: name, identity, kitchen, counterpart: result.counterpart, cooks };
  return { name: installedPairReceiptName(name, result.counterpart.version), bytes: Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`) };
}
