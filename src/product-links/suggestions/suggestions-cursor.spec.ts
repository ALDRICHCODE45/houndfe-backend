/**
 * linked-products / T9 (doc 75 §6.1) — `nextCursor` is opaque: it carries the
 * (name, id) of the last row so the next page starts strictly after it
 * (order: product name, then id). A tampered cursor is a 400.
 */
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { decodeCursor, encodeCursor } from './suggestions-cursor';

describe('suggestions cursor', () => {
  it('round-trips the last (name, id)', () => {
    const key = { name: 'Croquetas «2kg» ñ', id: 'p-9' };
    const cursor = encodeCursor(key);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(cursor)).toEqual(key);
  });

  it('no cursor → first page', () => {
    expect(decodeCursor(undefined)).toBeNull();
    expect(decodeCursor('')).toBeNull();
  });

  it.each(['%%%', Buffer.from('{"n":1}').toString('base64url'), 'e30'])(
    'rejects a malformed cursor %s',
    (raw) => {
      expect(() => decodeCursor(raw)).toThrow(InvalidArgumentError);
    },
  );
});
