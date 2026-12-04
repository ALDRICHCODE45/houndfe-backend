/**
 * pos-manager-approval / T1 (S3) — PUT /pos-settings/approval-pin body.
 */
import { BadRequestException } from '@nestjs/common';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { SetApprovalPinDto } from './set-approval-pin.dto';

// The real global pipe (src/main.ts).
const pipe = createAppValidationPipe();
const run = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: SetApprovalPinDto });

describe('SetApprovalPinDto (S3)', () => {
  it.each(['1234', '12345', '123456'])('accepts the PIN %p', async (pin) => {
    await expect(run({ currentPassword: 'secret-pass', pin })).resolves.toEqual(
      { currentPassword: 'secret-pass', pin },
    );
  });

  it.each(['123', '1234567', 'abcd', 1234, null])(
    'rejects the PIN %p',
    async (pin) => {
      await expect(
        run({ currentPassword: 'secret-pass', pin }),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  it('requires the current password', async () => {
    await expect(run({ pin: '1234' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      run({ pin: '1234', currentPassword: '' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('never echoes the PIN in validation messages', async () => {
    const error = (await run({
      currentPassword: 'secret-pass',
      pin: '98765432',
    }).catch((e: unknown) => e)) as BadRequestException;
    expect(JSON.stringify(error.getResponse())).not.toContain('98765432');
  });
});
