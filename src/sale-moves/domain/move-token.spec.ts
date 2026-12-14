import {
  MOVE_TOKEN_SECTIONS,
  MOVE_TOKEN_TTL_MS,
  MoveTokenSigner,
  canonicalJson,
  changedSections,
  sectionHashes,
  type MoveTokenState,
} from './move-token';

const T0 = new Date('2026-12-14T18:00:00.000Z');
const later = (ms: number) => new Date(T0.getTime() + ms);
const state: MoveTokenState = {
  SALE: { saleId: 's1', saleVersion: '2026-12-14T17:59:00.000Z' },
  STOCK: [{ lineId: 'l1', stockOnHand: 1 }],
  LINKS: [{ lineId: 'l1', status: 'LINKED', productId: 'p9' }],
  CUSTOMER: { status: 'NONE' },
  TILLS: { origin: 'c0', targets: ['c1'] },
  METHODS: [{ paymentId: 'p', options: ['m1'] }],
};

describe('move token (doc 79 §3, §4 changed sections)', () => {
  const signer = new MoveTokenSigner('test-secret');

  it('has the six contract sections', () => {
    expect(MOVE_TOKEN_SECTIONS).toEqual([
      'SALE',
      'STOCK',
      'LINKS',
      'CUSTOMER',
      'TILLS',
      'METHODS',
    ]);
  });

  it('canonical JSON ignores key order but keeps array order', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, 1], c: null } })).toBe(
      canonicalJson({ a: { c: null, d: [2, 1] }, b: 1 }),
    );
    expect(canonicalJson({ a: [1, 2] })).not.toBe(canonicalJson({ a: [2, 1] }));
  });

  it('section hashes are deterministic; a change moves only its section', () => {
    const base = sectionHashes(state);
    expect(sectionHashes({ ...state })).toEqual(base);
    for (const s of MOVE_TOKEN_SECTIONS) expect(base[s]).toMatch(/^[\w-]{43}$/);
    // The same content under two sections still hashes differently.
    expect(sectionHashes({ ...state, STOCK: state.LINKS }).STOCK).not.toBe(
      base.LINKS,
    );
    const changed = sectionHashes({
      ...state,
      STOCK: [{ lineId: 'l1', stockOnHand: 0 }],
      TILLS: { origin: 'c0', targets: [] },
    });
    expect(changedSections(base, changed)).toEqual(['STOCK', 'TILLS']);
    expect(changedSections(base, base)).toEqual([]);
  });

  it('same state and instant → the same token; verify OK within 15 minutes', () => {
    const hashes = sectionHashes(state);
    const token = signer.issue(hashes, T0);
    expect(signer.issue(hashes, T0)).toBe(token);
    expect(signer.verify(token, hashes, T0)).toEqual({
      result: 'OK',
      changed: [],
    });
    expect(signer.verify(token, hashes, later(MOVE_TOKEN_TTL_MS))).toEqual({
      result: 'OK',
      changed: [],
    });
  });

  it('expires after 15 minutes', () => {
    expect(MOVE_TOKEN_TTL_MS).toBe(15 * 60 * 1000);
    const hashes = sectionHashes(state);
    const token = signer.issue(hashes, T0);
    expect(
      signer.verify(token, hashes, later(MOVE_TOKEN_TTL_MS + 1)).result,
    ).toBe('EXPIRED');
  });

  it('a changed state is a MISMATCH naming the changed sections', () => {
    const token = signer.issue(sectionHashes(state), T0);
    const now = sectionHashes({
      ...state,
      SALE: { ...state.SALE, saleVersion: 'x' },
      METHODS: [],
    });
    expect(signer.verify(token, now, later(1000))).toEqual({
      result: 'MISMATCH',
      changed: ['SALE', 'METHODS'],
    });
  });

  it('decodes the issued section hashes of a genuine token only', () => {
    const hashes = sectionHashes(state);
    const token = signer.issue(hashes, T0);
    expect(signer.decode(token)).toEqual({ issuedAt: T0, hashes });
    expect(new MoveTokenSigner('other').decode(token)).toBeNull();
  });

  it('tampered, foreign-secret, future-dated or garbage tokens are MALFORMED', () => {
    const hashes = sectionHashes(state);
    const token = signer.issue(hashes, T0);
    const [payload, mac] = token.split('.');
    const malformed = { result: 'MALFORMED', changed: [] };
    expect(signer.verify(`${payload}x.${mac}`, hashes, T0)).toEqual(malformed);
    expect(
      new MoveTokenSigner('other-secret').verify(token, hashes, T0),
    ).toEqual(malformed);
    expect(signer.verify(token, hashes, later(-60_000))).toEqual(malformed);
    for (const bad of ['', 'abc', 'a.b.c', 'x'.repeat(2000)])
      expect(signer.verify(bad, hashes, T0)).toEqual(malformed);
  });

  it('refuses an empty secret', () => {
    expect(() => new MoveTokenSigner('')).toThrow();
  });
});
