/**
 * pos-manager-approval / T2 (S4) — bodies of the promotion exclusion routes.
 *
 *   DELETE /sales/drafts/:id/promotions/:promotionId          { reason? }
 *   POST   /sales/drafts/:id/promotions/:promotionId/restore  { reason? }
 *
 * `reason` is optional at the DTO level (an opted-in MANUAL promotion is
 * still removed with an empty body); the service makes it mandatory for an
 * AUTOMATIC promotion. Trimmed, 3–200 chars, no unknown keys.
 */
import { BadRequestException } from '@nestjs/common';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { RemoveAppliedPromotionDto } from './remove-applied-promotion.dto';
import { RestoreExcludedPromotionDto } from './restore-excluded-promotion.dto';

const pipe = createAppValidationPipe();

describe.each([
  ['RemoveAppliedPromotionDto', RemoveAppliedPromotionDto],
  ['RestoreExcludedPromotionDto', RestoreExcludedPromotionDto],
])('%s', (_name, metatype) => {
  const run = (body: unknown) =>
    pipe.transform(body, { type: 'body', metatype });

  it('accepts an empty body (backwards compatible)', async () => {
    await expect(run({})).resolves.toBeDefined();
  });

  it('trims the reason', async () => {
    await expect(run({ reason: '  Cliente no aplica  ' })).resolves.toEqual(
      expect.objectContaining({ reason: 'Cliente no aplica' }),
    );
  });

  it.each([
    ['too short after trim', { reason: '  ab ' }],
    ['too long', { reason: 'x'.repeat(201) }],
    ['not a string', { reason: 42 }],
    ['unknown key', { reason: 'Cliente no aplica', extra: true }],
  ])('rejects %s', async (_case, body) => {
    await expect(run(body)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts exactly 3 and 200 chars', async () => {
    await expect(run({ reason: 'abc' })).resolves.toBeDefined();
    await expect(run({ reason: 'y'.repeat(200) })).resolves.toBeDefined();
  });
});
