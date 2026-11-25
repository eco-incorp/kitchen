import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const registry = JSON.parse(readFileSync(new URL('../compatibility-releases.json', import.meta.url)));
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

export function compatibilityRules(target, config) {
  let entries;
  try { entries = JSON.parse(config ?? 'null'); } catch { fail('invalid reviewed target configuration'); }
  if (!Array.isArray(entries)) fail('missing reviewed target configuration');
  const matches = entries.filter(entry => entry?.family === target.family && entry.name === target.name);
  if (!Object.hasOwn(programs, target.family)) fail('unknown target family');
  if (matches.length !== 1 || matches[0].identity !== target.identity) fail('no reviewed canonical target');
  const supplemental = matches[0];
  if (!supplemental.releases || Array.isArray(supplemental.releases) || typeof supplemental.releases !== 'object') {
    fail('invalid reviewed target release configuration');
  }
  const known = registry[target.family];
  const knownAddresses = new Set(Object.values(known).map(release => release.address));
  const releases = Object.entries(supplemental.releases).map(([version, proof]) => {
    if (!Object.hasOwn(known, version) || !proof || Array.isArray(proof) || typeof proof !== 'object') {
      fail('target configuration must name a known public release version');
    }
    const pinned = known[version];
    if (target.family === 'evm') {
      if (Object.keys(proof).length !== 0) fail('EVM target configuration can approve only release versions, not identity pins');

      return { version, ...pinned };
    }
    if (Object.keys(proof).length !== 1 || !(proof.authority === null || addressShape('svm', proof.authority))) {
      fail('Solana target configuration can approve only loader authority for each release version');
    }
    const variant = target.name === 'solana-mainnet' ? 'mainnet' : 'devnet';

    return { version, ...pinned, runtimeSha256: pinned[variant], elfLength: pinned.elfLengths?.[variant], authority: proof.authority };
  });
  const absence = supplemental.absence ?? [];
  if (!Array.isArray(absence) || absence.some(at => !addressShape(target.family, at))) fail('invalid public absence inventory');
  if (absence.length && [...knownAddresses].some(at => !absence.includes(at))) fail('incomplete public absence inventory');
  return { ...target, releases, absence };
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
    let result;
    try { result = await runCook(selected.release, selected.installed, programs[family]); }
    catch { fail('required unsigned cook against candidate Kitchen could not be proven'); }
    if (!Buffer.isBuffer(result) || !result.equals(answer)) fail('candidate cook returned the wrong known answer');
  }
  const status = selected ? (phase === 'installed' ? 'installed-pair' : 'rehearsal') : exception;
  const proof = selected?.release;
  const pairBinding = sha256(JSON.stringify([family, name, identity, kitchenVersion, manifestSha256, artifactSha256,
    addressesSha256, plan, kitchen.router, kitchen.program,
    proof ? [proof.version, proof.address, proof.runtimeSha256, proof.probe, proof.authority, proof.elfLength]
      : [exception, rules.absence]]));
  return { status, pairBinding, binding: sha256(JSON.stringify([pairBinding, phase, status])) };
}
