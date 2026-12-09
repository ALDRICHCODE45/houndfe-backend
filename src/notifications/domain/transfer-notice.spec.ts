import {
  TRANSFER_DIFFERENCES_NOTICE,
  TRANSFER_NOTICE_GRANTS,
  TRANSFER_SENT_NOTICE,
  asTransferNotice,
  transferNoticeDedupKey,
  transferNoticeText,
} from './transfer-notice';

describe('transfer notices (branch-transfers T2, S10)', () => {
  const notice = {
    type: 'TRANSFER_SENT',
    transferId: 't-1',
    folio: 'T3',
    branchName: 'CEDIS',
    quantity: 4,
    dedupKey: 'transfer-sent:t-1',
  };

  it('recognises its own payloads and ignores other notices', () => {
    expect(asTransferNotice(notice)).toEqual(notice);
    expect(asTransferNotice({ type: 'BACKORDER_RESERVED' })).toBeNull();
    expect(asTransferNotice(null)).toBeNull();
  });

  it('rejects a malformed transfer payload (poison row)', () => {
    expect(() => asTransferNotice({ ...notice, quantity: '4' })).toThrow(
      'malformed transfer notice payload',
    );
  });

  it('targets receive holders on send and send holders on differences', () => {
    expect(TRANSFER_NOTICE_GRANTS.TRANSFER_SENT).toEqual([
      ['receive', 'BranchTransfer'],
    ]);
    expect(TRANSFER_NOTICE_GRANTS.TRANSFER_RECEIVED_WITH_DIFFERENCES).toEqual([
      ['send', 'BranchTransfer'],
    ]);
  });

  it('one notice per transfer and type', () => {
    expect(transferNoticeDedupKey('TRANSFER_SENT', 't-1')).toBe(
      'transfer-sent:t-1',
    );
    expect(
      transferNoticeDedupKey('TRANSFER_RECEIVED_WITH_DIFFERENCES', 't-1'),
    ).toBe('transfer-differences:t-1');
  });
});

describe('transferNoticeText quantity agreement', () => {
  it.each([
    [TRANSFER_SENT_NOTICE, 1, '1 unidad'],
    [TRANSFER_SENT_NOTICE, 3, '3 unidades'],
    [TRANSFER_DIFFERENCES_NOTICE, 1, 'Falta 1 unidad'],
    [TRANSFER_DIFFERENCES_NOTICE, 4, 'Faltan 4 unidades'],
  ] as const)('%s with %d reads %s', (type, quantity, expected) => {
    const { body } = transferNoticeText(type, { quantity });
    expect(body).toBe(expected);
  });
});
