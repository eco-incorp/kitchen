// The installed KitchenProxy identity. Every installed Kitchen is a UUPS proxy at one fixed address, and its bytecode
// never changes: upgrades replace only the implementation. When a selected release builds a different KitchenProxy
// (a source edit changes its metadata hash), the installed proxy is still checked against the exact bytes of the
// pinned release in `.github/evm-installed-proxy.json`, read through the same checked release download.
import { keccak256 } from 'viem';

import { json } from './release-artifacts.mjs';

export const INSTALLED_PROXY = json(new URL('../evm-installed-proxy.json', import.meta.url));
export const INSTALLED_PROXY_TAG = `kitchen-evm-v${INSTALLED_PROXY.release}`;

const creationHash = (artifact) =>
  /^0x(?:[0-9a-f]{2})+$/i.test(artifact?.bytecode ?? '') ? keccak256(artifact.bytecode).toLowerCase() : undefined;

// True when the selected release's own KitchenProxy is the installed proxy, so its normal checks apply unchanged.
export function releaseBuildsInstalledProxy(contracts, pin = INSTALLED_PROXY) {
  return creationHash(contracts?.KitchenProxy) === pin.creationKeccak;
}

// Returns the KitchenProxy artifact from a validated copy of the pinned release. Any other release, source tag,
// abis.json or creation bytecode is refused.
export function pinnedProxyArtifact(manifest, contracts, pin = INSTALLED_PROXY) {
  if (manifest?.package !== 'kitchen-evm' || manifest.version !== pin.release || manifest.commit !== pin.commit
      || manifest.sourceTag !== `kitchen-evm-v${pin.release}` || manifest.abis?.sha256 !== pin.abisSha256) {
    throw new Error('Installed KitchenProxy release does not match its pin');
  }
  if (creationHash(contracts?.KitchenProxy) !== pin.creationKeccak) {
    throw new Error('Installed KitchenProxy creation bytecode does not match its pin');
  }
  return contracts.KitchenProxy;
}

// `fresh` is false when the proxy comes from the pin: that release may check an installed proxy but never deploy one.
export function kitchenProxy(contracts, loadPinned, pin = INSTALLED_PROXY) {
  if (releaseBuildsInstalledProxy(contracts, pin)) return { artifact: contracts.KitchenProxy, fresh: true };
  return { artifact: loadPinned(), fresh: false };
}

// Called after the proxy address was read: a pinned proxy must already be installed, with the pinned runtime.
export function requireInstalledProxy(proxy, installed, runtime, pin = INSTALLED_PROXY) {
  if (proxy.fresh) return;
  if (!installed) {
    throw new Error('Kitchen proxy is not installed. This release builds a different KitchenProxy than the installed '
      + 'proxies, and deployment never creates a new proxy.');
  }
  if (keccak256(runtime).toLowerCase() !== pin.runtimeKeccak) throw new Error('Installed KitchenProxy runtime does not match its pin');
}
