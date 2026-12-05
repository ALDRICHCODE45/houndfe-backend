/**
 * audit-fixes D8 — `POST /sales/:id/cancel` keeps the mandatory `reason`
 * and accepts an optional free-text `cancelNote` beside it.
 */
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CancelSaleDto, CANCEL_NOTE_MAX_LENGTH } from './cancel-sale.dto';

const toDto = (payload: Record<string, unknown>) =>
  plainToInstance(CancelSaleDto, payload);

describe('CancelSaleDto (D8)', () => {
  it('accepts the reason alone (unchanged contract)', async () => {
    expect(await validate(toDto({ reason: 'OTHER' }))).toHaveLength(0);
  });

  it('accepts and trims an optional note', async () => {
    const dto = toDto({
      reason: 'OTHER',
      cancelNote: '  Cliente se arrepintió  ',
    });
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.cancelNote).toBe('Cliente se arrepintió');
  });

  it('a blank note is no note', async () => {
    const dto = toDto({ reason: 'OTHER', cancelNote: '   ' });
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.cancelNote).toBeUndefined();
  });

  it('rejects a note that is too long or not a string', async () => {
    const tooLong = toDto({
      reason: 'OTHER',
      cancelNote: 'x'.repeat(CANCEL_NOTE_MAX_LENGTH + 1),
    });
    expect((await validate(tooLong)).length).toBeGreaterThan(0);
    const notString = toDto({ reason: 'OTHER', cancelNote: 42 });
    expect((await validate(notString)).length).toBeGreaterThan(0);
  });

  it('still requires the reason', async () => {
    expect(
      (await validate(toDto({ cancelNote: 'nota' }))).length,
    ).toBeGreaterThan(0);
  });
});
