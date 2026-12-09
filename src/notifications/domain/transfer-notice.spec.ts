import {
  TRANSFER_NOTICE_GRANTS,
  asTransferNotice,
  transferNoticeDedupKey,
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
