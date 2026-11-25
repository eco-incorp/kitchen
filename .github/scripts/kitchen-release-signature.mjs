import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

const domain = Buffer.from('kitchen-release-manifest/v1\n');

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function assertReleaseManifest(manifest, sourceTag, addressesSha256) {
  if (manifest?.sourceTag !== sourceTag) throw new Error('Kitchen manifest source tag mismatch');
  if (manifest.addressesSha256 !== addressesSha256) throw new Error('Kitchen manifest addresses.json digest mismatch');
}

function publicKey(value) {
  try {
    const pem = /^-----BEGIN PUBLIC KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END PUBLIC KEY-----(?:\r?\n)?$/.exec(value ?? '');
    const encoded = pem?.[1].replace(/[\r\n]/g, '');
    const der = encoded !== undefined ? Buffer.from(encoded, 'base64')
      : typeof value === 'string' && value.length % 2 === 0 && !/[^0-9a-f]/.test(value) ? Buffer.from(value, 'hex') : null;
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType === 'ed25519' && key.export({ format: 'der', type: 'spki' }).equals(der)
        && (encoded === undefined || der.toString('base64') === encoded)) return key;
  } catch {
    // Do not echo key material or decoder internals.
  }
  throw new Error('Set KITCHEN_RELEASE_PUBLIC_KEY to an Ed25519 SPKI public key (PEM or lowercase DER hex)');
}

export function signReleaseManifest(manifestBytes, value) {
  let key;
  try {
    if (value?.startsWith('-----BEGIN PRIVATE KEY-----')) key = createPrivateKey(value);
  } catch {
    // Do not echo key material or decoder internals.
  }
  if (key?.asymmetricKeyType !== 'ed25519') throw new Error('Set KITCHEN_RELEASE_SIGNING_KEY to an Ed25519 PKCS#8 PEM private key');

  return sign(null, Buffer.concat([domain, manifestBytes]), key).toString('hex');
}

export function verifyReleaseManifest(manifestBytes, signatureBytes, value) {
  const signature = signatureBytes.toString('latin1');
  if (signature.length !== 128 || /[^0-9a-f]/.test(signature)) throw new Error('Invalid Kitchen manifest.sig encoding');
  const key = publicKey(value);
  if (!verify(null, Buffer.concat([domain, manifestBytes]), key, Buffer.from(signature, 'hex'))) {
    throw new Error('Kitchen manifest signature verification failed');
  }
}
