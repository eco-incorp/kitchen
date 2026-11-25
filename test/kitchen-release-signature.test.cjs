const assert = require('node:assert/strict');
const { generateKeyPairSync, sign, verify } = require('node:crypto');
const { test } = require('node:test');

test('Kitchen signatures use domain-separated exact bytes and accept only pinned Ed25519 SPKI keys', async () => {
  const { signReleaseManifest, verifyReleaseManifest } = await import('../.github/scripts/kitchen-release-signature.mjs');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ format: 'pem', type: 'spki' });
  const hex = publicKey.export({ format: 'der', type: 'spki' }).toString('hex');
  const signingPem = privateKey.export({ format: 'pem', type: 'pkcs8' });
  const manifest = Buffer.from('{"format":"fixture"}\n');
  const signature = Buffer.from(signReleaseManifest(manifest, signingPem), 'ascii');
  assert.match(signature.toString('latin1'), /^[0-9a-f]{128}$/);
  const message = Buffer.concat([Buffer.from('kitchen-release-manifest/v1\n'), manifest]);
  assert.ok(verify(null, message, publicKey, Buffer.from(signature.toString('ascii'), 'hex')));
  for (const key of [pem, hex]) verifyReleaseManifest(manifest, signature, key);

  const otherPublic = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' });
  const wrongType = generateKeyPairSync('x25519').publicKey.export({ format: 'pem', type: 'spki' });
  for (const key of [undefined, wrongType, signingPem, hex.slice(-64), hex.toUpperCase(), `${hex}00`]) {
    assert.throws(() => verifyReleaseManifest(manifest, signature, key), /KITCHEN_RELEASE_PUBLIC_KEY/);
  }
  const rawSignature = Buffer.from(sign(null, manifest, privateKey).toString('hex'), 'ascii');
  assert.throws(() => verifyReleaseManifest(manifest, signature, otherPublic), /signature verification failed/);
  assert.throws(() => verifyReleaseManifest(manifest.subarray(0, -1), signature, pem), /signature verification failed/);
  assert.throws(() => verifyReleaseManifest(manifest, rawSignature, pem), /signature verification failed/);
  for (const bytes of [Buffer.from(`${signature}\n`), Buffer.from(`A${signature.toString().slice(1)}`), Buffer.alloc(0)]) {
    assert.throws(() => verifyReleaseManifest(manifest, bytes, pem), /manifest.sig encoding/);
  }
  assert.throws(() => signReleaseManifest(manifest, pem), /KITCHEN_RELEASE_SIGNING_KEY/);
});
