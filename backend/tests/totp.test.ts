import { base32Decode, base32Encode, hotp, totp, verifyTotp, otpauthUri, newRecoveryCode, normalizeRecoveryCode, newTotpSecret } from '../src/core/totp';

// RFC 6238 appendix B uses the ASCII secret "12345678901234567890" (SHA-1).
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890'));

describe('TOTP', () => {
  test('base32 round trip and RFC 4648 vector', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode('MZXW6YTBOI').toString()).toBe('foobar');
    expect(base32Decode('mzxw 6ytb-oi======').toString()).toBe('foobar');
    const s = newTotpSecret();
    expect(s).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(s).length).toBe(20);
  });

  test('RFC 4226 HOTP vectors', () => {
    const key = Buffer.from('12345678901234567890');
    expect([0, 1, 2, 9].map((c) => hotp(key, c))).toEqual(['755224', '287082', '359152', '520489']);
  });

  test('RFC 6238 SHA-1 vectors, last six digits', () => {
    expect(totp(RFC_SECRET, 59 * 1000)).toBe('287082');
    expect(totp(RFC_SECRET, 1111111109 * 1000)).toBe('081804');
    expect(totp(RFC_SECRET, 1234567890 * 1000)).toBe('005924');
    expect(totp(RFC_SECRET, 2000000000 * 1000)).toBe('279037');
  });

  test('accepts one step of drift and refuses replays', () => {
    const t = 1234567890 * 1000;
    const step = Math.floor(1234567890 / 30);
    expect(verifyTotp(RFC_SECRET, '005924', null, t)).toBe(step);
    expect(verifyTotp(RFC_SECRET, totp(RFC_SECRET, t - 30000), null, t)).toBe(step - 1);
    expect(verifyTotp(RFC_SECRET, totp(RFC_SECRET, t + 30000), null, t)).toBe(step + 1);
    expect(verifyTotp(RFC_SECRET, totp(RFC_SECRET, t - 90000), null, t)).toBeNull();
    expect(verifyTotp(RFC_SECRET, '005924', step, t)).toBeNull();
    expect(verifyTotp(RFC_SECRET, '12345', null, t)).toBeNull();
    expect(verifyTotp(RFC_SECRET, 'abcdef', null, t)).toBeNull();
  });

  test('otpauth URI and recovery codes', () => {
    expect(otpauthUri('ILWMS', 'queen', 'ABC')).toBe('otpauth://totp/ILWMS%3Aqueen?secret=ABC&issuer=ILWMS&algorithm=SHA1&digits=6&period=30');
    const c = newRecoveryCode();
    expect(c).toMatch(/^[a-z2-9]{5}-[a-z2-9]{5}$/);
    expect(normalizeRecoveryCode(` ${c.toUpperCase()} `)).toBe(c.replace('-', ''));
  });
});
