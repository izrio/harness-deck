import { describe, expect, it } from 'vitest';
import {
  decryptE2eeEnvelope,
  deriveE2eeSessionKey,
  encryptE2eeEnvelope,
  generateE2eeKeyPair,
  importE2eeRawKey,
  isE2eeEnvelope,
} from '../src/e2ee.ts';

describe('e2ee (ECDH P-256 + HKDF-SHA256 + AES-256-GCM)', () => {
  it('derives identical session keys & fingerprints on both peers and round-trips messages', async () => {
    const hostPair = await generateE2eeKeyPair();
    const clientPair = await generateE2eeKeyPair();
    const pairingCode = 'pair-code-secret-123';

    const hostDerived = await deriveE2eeSessionKey({
      privateKey: hostPair.privateKey,
      peerPublicKeyB64: clientPair.publicKeyB64,
      salt: pairingCode,
    });
    const clientDerived = await deriveE2eeSessionKey({
      privateKey: clientPair.privateKey,
      peerPublicKeyB64: hostPair.publicKeyB64,
      salt: pairingCode,
    });

    expect(hostDerived.rawKeyB64).toBe(clientDerived.rawKeyB64);
    expect(hostDerived.fingerprint).toBe(clientDerived.fingerprint);
    expect(hostDerived.fingerprint).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/u);

    const payload = JSON.stringify({ type: 'sendMessage', payload: { text: 'Confidential code diff' } });
    const env = await encryptE2eeEnvelope(clientDerived.key, payload, { kid: 'dev-1', aad: 'w2h' });
    expect(isE2eeEnvelope(env)).toBe(true);
    expect(env.ct).not.toContain('Confidential');

    const restoredHostKey = await importE2eeRawKey(hostDerived.rawKeyB64);
    const decrypted = await decryptE2eeEnvelope(restoredHostKey, env, { aad: 'w2h' });
    expect(decrypted).toBe(payload);
  });

  it('rejects tampered ciphertext and mismatched AAD direction', async () => {
    const hostPair = await generateE2eeKeyPair();
    const clientPair = await generateE2eeKeyPair();
    const derived = await deriveE2eeSessionKey({
      privateKey: hostPair.privateKey,
      peerPublicKeyB64: clientPair.publicKeyB64,
      salt: 'salt-xyz',
    });

    const env = await encryptE2eeEnvelope(derived.key, '{"ok":true}', { kid: 'dev-1', aad: 'h2w' });
    // Wrong AAD direction must fail authentication
    await expect(decryptE2eeEnvelope(derived.key, env, { aad: 'w2h' })).rejects.toThrow();

    // Tampered ciphertext must fail authentication
    const tampered = { ...env, ct: `${env.ct.slice(0, -2)}AA` };
    await expect(decryptE2eeEnvelope(derived.key, tampered, { aad: 'h2w' })).rejects.toThrow();
  });
});
