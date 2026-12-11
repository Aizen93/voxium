import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { E2E_KEY_B64_RE, E2E_SIGNATURE_B64_RE } from '@voxium/shared';

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const encode = (bytes: Buffer) => bytes.toString('base64').replace(/=+$/, '');
/** The rule itself: decoding and encoding again without padding gives back exactly the string. */
const isCanonical = (value: string) => encode(Buffer.from(value, 'base64')) === value;

describe.each([
  ['a key', E2E_KEY_B64_RE, 32, 43],
  ['a signature', E2E_SIGNATURE_B64_RE, 64, 86],
] as const)('the pattern of %s', (_, pattern, bytes, length) => {
  it('takes what an encoder writes for any bytes', () => {
    for (let i = 0; i < 200; i++) {
      const value = encode(randomBytes(bytes));
      expect(value).toHaveLength(length);
      expect(pattern.test(value), value).toBe(true);
    }
  });

  it('takes a last character exactly when the string is canonical, for each of the 64', () => {
    const head = encode(randomBytes(bytes)).slice(0, -1);
    for (const last of B64_ALPHABET) {
      const value = head + last;
      expect(pattern.test(value), value).toBe(isCanonical(value));
    }
    // a quarter of the last characters for a key, a sixteenth for a signature
    const taken = [...B64_ALPHABET].filter((last) => pattern.test(head + last));
    expect(taken).toHaveLength(bytes === 32 ? 16 : 4);
  });

  it('refuses padding, another length, the URL-safe alphabet and white space', () => {
    const value = encode(Buffer.alloc(bytes));
    expect(pattern.test(value)).toBe(true);
    expect(pattern.test(`${value}=`)).toBe(false);
    expect(pattern.test(value.slice(1))).toBe(false);
    expect(pattern.test(`A${value}`)).toBe(false);
    expect(pattern.test(`-${value.slice(1)}`)).toBe(false);
    expect(pattern.test(`_${value.slice(1)}`)).toBe(false);
    expect(pattern.test(` ${value.slice(1)}`)).toBe(false);
    expect(pattern.test(`${value}\n`)).toBe(false);
  });
});
