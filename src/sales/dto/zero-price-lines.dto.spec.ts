/**
 * zero-price-lines / T2 — request bodies through the real global pipe:
 *   - S3 `ChargeSaleDto.unpricedLineApprovals[]`: `{ itemId (uuid), approval
 *     { approverUserId, pin }, reason? }`, unique `itemId`, reason trimmed
 *     3–200 when sent;
 *   - S4 `GiftItemDto`: mandatory `approval`, optional reason (same rule).
 * The PIN is never echoed in a validation message.
 */
import { BadRequestException } from '@nestjs/common';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { ChargeSaleDto } from './charge-sale.dto';
import { GiftItemDto } from './gift-item.dto';

const pipe = createAppValidationPipe();
const charge = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: ChargeSaleDto });
const gift = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: GiftItemDto });

const ITEM = '0b6c4c3e-4a4f-4f0e-9a43-2c1f1b7d9e10';
const OTHER = '6f1d2c1a-8e2b-4b8a-9f0c-1a2b3c4d5e6f';
const approval = { approverUserId: 'manager-1', pin: '2468' };

async function messagesOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    return JSON.stringify((error as BadRequestException).getResponse());
  }
  throw new Error('expected a 400');
}

describe('S3 — ChargeSaleDto.unpricedLineApprovals', () => {
  it('stays optional (existing charge bodies unchanged)', async () => {
    await expect(
      charge({ payments: [{ method: 'cash', amountCents: 100 }] }),
    ).resolves.toMatchObject({ payments: [{ amountCents: 100 }] });
  });

  it('accepts entries with and without a trimmed reason', async () => {
    const dto = (await charge({
      payments: [{ method: 'cash', amountCents: 0 }],
      unpricedLineApprovals: [
        { itemId: ITEM, approval, reason: '  Muestra  ' },
        { itemId: OTHER, approval },
      ],
    })) as ChargeSaleDto;
    expect(dto.unpricedLineApprovals).toEqual([
      { itemId: ITEM, approval, reason: 'Muestra' },
      { itemId: OTHER, approval },
    ]);
  });

  it('rejects a duplicated itemId, a non-uuid itemId, a missing approval and a bad reason', async () => {
    for (const unpricedLineApprovals of [
      [
        { itemId: ITEM, approval },
        { itemId: ITEM, approval },
      ],
      [{ itemId: 'not-a-uuid', approval }],
      [{ itemId: ITEM }],
      [{ itemId: ITEM, approval, reason: 'x'.repeat(201) }],
      [{ itemId: ITEM, approval, reason: 'no' }],
    ]) {
      await expect(
        charge({
          payments: [{ method: 'cash', amountCents: 0 }],
          unpricedLineApprovals,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('never echoes the PIN', async () => {
    const text = await messagesOf(
      charge({
        unpricedLineApprovals: [
          { itemId: ITEM, approval: { approverUserId: 'm', pin: '98x7' } },
        ],
      }),
    );
    expect(text).not.toContain('98x7');
  });
});

describe('S4 — GiftItemDto', () => {
  it('requires approval; reason optional and trimmed', async () => {
    await expect(gift({ approval })).resolves.toMatchObject({ approval });
    await expect(
      gift({ approval, reason: '  Cliente frecuente ' }),
    ).resolves.toMatchObject({ reason: 'Cliente frecuente' });
    await expect(gift({ reason: 'Sin PIN' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      gift({ approval, reason: 'x'.repeat(201) }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
