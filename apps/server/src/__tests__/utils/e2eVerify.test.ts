import { describe, it, expect, vi, afterEach } from 'vitest';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { verifyEd25519Signature } from '../../utils/e2eVerify';

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const unpadded = (b64: string) => b64.replace(/=+$/, '');

/** The same bytes with the last character's spare bits set: what Buffer reads as the canonical string. */
function nonCanonical(b64: string): string {
  return b64.slice(0, -1) + B64_ALPHABET[B64_ALPHABET.indexOf(b64.slice(-1)) | 1];
}

function signer() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return {
    key: unpadded(spki.subarray(spki.length - 32).toString('base64')),
    sign: (message: string) => unpadded(cryptoSign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64')),
  };
}

describe('verifyEd25519Signature', () => {
  afterEach(() => vi.restoreAllMocks());

  it('verifies a signature in the canonical form, and refuses one over another message or by another key', () => {
    const s = signer();
    const signature = s.sign('the message');
    expect(verifyEd25519Signature(s.key, 'the message', signature)).toBe(true);
    expect(verifyEd25519Signature(s.key, 'another message', signature)).toBe(false);
    expect(verifyEd25519Signature(signer().key, 'the message', signature)).toBe(false);
  });

  it('refuses a key or a signature whose last character carries spare bits, though Buffer decodes both to the same bytes', () => {
    const s = signer();
    const signature = s.sign('the message');
    const otherKey = nonCanonical(s.key);
    const otherSignature = nonCanonical(signature);
    expect(Buffer.from(otherKey, 'base64').equals(Buffer.from(s.key, 'base64'))).toBe(true);
    expect(Buffer.from(otherSignature, 'base64').equals(Buffer.from(signature, 'base64'))).toBe(true);

    expect(verifyEd25519Signature(s.key, 'the message', otherSignature)).toBe(false);
    expect(verifyEd25519Signature(otherKey, 'the message', signature)).toBe(false);
  });

  it('refuses padding, a URL-safe alphabet and a value that is not a string, before decoding anything', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = signer();
    const signature = s.sign('m');
    expect(verifyEd25519Signature(`${s.key}=`, 'm', signature)).toBe(false);
    expect(verifyEd25519Signature(s.key, 'm', `${signature}==`)).toBe(false);
    const urlSafe = signature.replace(/\+/g, '-').replace(/\//g, '_');
    if (urlSafe !== signature) expect(verifyEd25519Signature(s.key, 'm', urlSafe)).toBe(false);
    expect(verifyEd25519Signature(undefined as unknown as string, 'm', signature)).toBe(false);
    expect(verifyEd25519Signature(s.key, 'm', null as unknown as string)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});
