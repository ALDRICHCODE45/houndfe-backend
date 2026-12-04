/**
 * pos-manager-approval / T1 (S3) — the manager approval PIN value object.
 * Mirrors HashedPassword: bcrypt hash at rest, bcrypt.compare for the
 * constant-time check, the plain PIN never kept on the instance.
 */
import { HashedPin } from './hashed-pin.value-object';

describe('HashedPin (S3)', () => {
  it.each(['1234', '12345', '000000'])(
    'hashes the 4–6 digit PIN %p with bcrypt and verifies it',
    async (pin) => {
      const hashed = await HashedPin.fromPlain(pin);
      expect(hashed.value).toMatch(/^\$2[aby]\$10\$/);
      expect(hashed.value).not.toContain(pin);
      await expect(hashed.compare(pin)).resolves.toBe(true);
      await expect(hashed.compare('9999999')).resolves.toBe(false);
    },
  );

  it.each(['123', '1234567', '12a4', ' 1234', '', '12.4'])(
    'refuses %p',
    async (pin) => {
      await expect(HashedPin.fromPlain(pin)).rejects.toMatchObject({
        code: 'APPROVAL_PIN_FORMAT_INVALID',
      });
    },
  );

  it('compares against a persisted hash', async () => {
    const stored = (await HashedPin.fromPlain('4321')).value;
    const restored = HashedPin.fromPersistence(stored);
    await expect(restored.compare('4321')).resolves.toBe(true);
    await expect(restored.compare('4322')).resolves.toBe(false);
  });

  it('never exposes the plain PIN through JSON or string conversion', async () => {
    const hashed = await HashedPin.fromPlain('2468');
    expect(JSON.stringify(hashed)).not.toContain('2468');
    expect(String(hashed)).not.toContain('2468');
  });
});
