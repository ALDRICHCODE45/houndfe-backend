import { UnprocessableEntityException } from '@nestjs/common';
import { MoveTokenSigner, changedSections } from '../domain/move-token';
import type { LineLink } from '../infrastructure/sale-move.reader';
import { SaleMoveEligibility } from './sale-move-eligibility.service';
import { SaleMovePreview } from './sale-move-preview.service';
import {
  NORTE,
  ORIGIN,
  SUR,
  TILL_NORTE,
  USER,
  fakeAuthority,
  fakeCustomerCandidates,
  fakeReader,
  moveSale,
  world,
  type FakeWorld,
} from './test-support/move-fakes';

const NOW = new Date('2026-12-14T18:00:00.000Z');
const signer = new MoveTokenSigner('unit-secret');

const linked = new Map<string, LineLink>([
  [
    'line-1',
    {
      status: 'LINKED',
      groupId: 'g-croq',
      productId: 'p-croq-norte',
      variantId: null,
      stockOnHand: 1,
    },
  ],
  [
    'line-2',
    {
      status: 'LINKED',
      groupId: 'g-collar',
      productId: 'p-collar-norte',
      variantId: 'v-collar-m-norte',
      stockOnHand: 5,
    },
  ],
]);

const catalog = [
  { id: 'm-clip', name: 'Clip', category: 'CARD_DEBIT' as const },
  { id: 'm-evo', name: 'Terminal EVO', category: 'CARD_DEBIT' as const },
  { id: 'm-spei', name: 'SPEI', category: 'TRANSFER' as const },
];

function setup(over: Partial<FakeWorld> = {}) {
  const w = world({
    lineLinks: linked,
    catalog,
    folioLastNumber: 44,
    originTill: {
      cashSessionId: 'cs-centro',
      status: 'OPEN',
      frozenAt: null,
      registerName: 'Caja 1',
      anyClosed: false,
    },
    ...over,
  });
  const reader = fakeReader(w);
  const authority = fakeAuthority(w);
  const candidates = fakeCustomerCandidates(w);
  const preview = new SaleMovePreview(
    new SaleMoveEligibility(reader, authority),
    reader,
    signer,
    candidates,
  );
  return { preview, reader, candidates, w };
}

describe('SaleMovePreview (doc 79 §3)', () => {
  it('the full shape of a linked sale', async () => {
    const { preview } = setup();
    const view = await preview.preview(USER, ORIGIN, 'sale-1', NORTE, NOW);
    expect(view).toEqual({
      token: expect.stringMatching(/^[\w-]+\.[\w-]{43}$/) as string,
      expiresAt: '2026-12-14T18:15:00.000Z',
      saleId: 'sale-1',
      folio: 'A-202612-000010',
      targetTenantId: NORTE,
      targetName: 'Norte',
      nextFolio: 'A-202612-000045',
      blockers: [],
      warnings: ['NEGATIVE_STOCK'],
      lines: [
        {
          lineId: 'line-1',
          name: 'Croquetas 2kg',
          variantName: null,
          quantity: 2,
          totalCents: 50000,
          target: {
            status: 'LINKED',
            productId: 'p-croq-norte',
            variantId: null,
            stockOnHand: 1,
            stockAfter: -1,
            negativeWarning: true,
          },
        },
        {
          lineId: 'line-2',
          name: 'Collar',
          variantName: 'M',
          quantity: 1,
          totalCents: 20000,
          target: {
            status: 'LINKED',
            productId: 'p-collar-norte',
            variantId: 'v-collar-m-norte',
            stockOnHand: 5,
            stockAfter: 4,
            negativeWarning: false,
          },
        },
      ],
      customer: {
        status: 'NONE',
        targetCustomerId: null,
        name: null,
        options: [],
        candidates: [],
      },
      payments: [
        {
          paymentId: 'pay-card',
          method: 'CARD_DEBIT',
          amountCents: 50000,
          originMethodName: 'Terminal EVO',
          targetMethodOptions: [
            {
              paymentMethodId: 'm-clip',
              name: 'Clip',
              type: 'CARD_DEBIT',
              suggested: false,
            },
            {
              paymentMethodId: 'm-evo',
              name: 'Terminal EVO',
              type: 'CARD_DEBIT',
              suggested: true,
            },
          ],
        },
        {
          paymentId: 'pay-cash',
          method: 'CASH',
          amountCents: 20000,
          originMethodName: null,
        },
      ],
      originTill: {
        cashSessionId: 'cs-centro',
        status: 'OPEN',
        registerName: 'Caja 1',
      },
      targetTills: [
        { cashSessionId: 'cs-norte', registerName: 'Caja 1', openedBy: 'Ana' },
      ],
      totals: {
        subtotalCents: 70000,
        discountCents: 0,
        totalCents: 70000,
        paidCents: 70000,
        changeDueCents: 0,
      },
    });
  });

  it('NOT_LINKED lines offer COPY / LINK_EXISTING with SKU / barcode candidates (variant lines too)', async () => {
    const { preview, reader } = setup({
      lineLinks: new Map<string, LineLink>([
        ['line-1', { status: 'NOT_LINKED', groupId: null }],
        // product linked, variant not linked → same treatment
        ['line-2', { status: 'NOT_LINKED', groupId: 'g-collar' }],
      ]),
      candidates: {
        'line-1': [
          {
            productId: 'p-x',
            variantId: null,
            name: 'Croquetas 2 kg',
            sku: 'cro-2',
            barcode: null,
            matchedBy: ['SKU'],
            linked: false,
          },
        ],
        'line-2': [
          {
            productId: 'p-col',
            variantId: 'v-col-m',
            name: 'Collar · M',
            sku: 'COL-M',
            barcode: null,
            matchedBy: ['SKU'],
            linked: false,
          },
        ],
      },
    });
    const view = await preview.preview(USER, ORIGIN, 'sale-1', NORTE, NOW);
    expect(view.lines.map((l) => l.target)).toEqual([
      {
        status: 'NOT_LINKED',
        options: ['COPY', 'LINK_EXISTING'],
        candidates: [
          {
            productId: 'p-x',
            variantId: null,
            name: 'Croquetas 2 kg',
            sku: 'cro-2',
            barcode: null,
            matchedBy: ['SKU'],
            linked: false,
          },
        ],
      },
      {
        status: 'NOT_LINKED',
        options: ['COPY', 'LINK_EXISTING'],
        candidates: [expect.objectContaining({ variantId: 'v-col-m' })],
      },
    ]);
    expect(view.warnings).toEqual([]);
    expect(reader.calls).toEqual(
      expect.arrayContaining([
        `lineCandidates:line-1:${NORTE}`,
        `lineCandidates:line-2:${NORTE}`,
      ]),
    );
  });

  it('a product that does not track stock in the target: no stock numbers, no warning', async () => {
    const { preview } = setup({
      lineLinks: new Map<string, LineLink>([
        [
          'line-1',
          {
            status: 'LINKED',
            groupId: 'g',
            productId: 'svc',
            variantId: null,
            stockOnHand: null,
          },
        ],
        ['line-2', linked.get('line-2')!],
      ]),
    });
    const view = await preview.preview(USER, ORIGIN, 'sale-1', NORTE, NOW);
    expect(view.lines[0].target).toEqual({
      status: 'LINKED',
      productId: 'svc',
      variantId: null,
      stockOnHand: null,
      stockAfter: null,
      negativeWarning: false,
    });
    expect(view.warnings).toEqual([]);
  });

  const roberto = () =>
    moveSale({
      customerId: 'c-centro',
      customer: {
        id: 'c-centro',
        firstName: 'Roberto',
        lastName: 'Pérez',
        phoneCountryCode: '52',
        phone: '5512345678',
        email: null,
      },
    });
  const match = (over: Record<string, unknown> = {}) => ({
    customerId: 'c-norte-2',
    customerName: 'Roberto P.',
    branchName: 'Norte',
    matchedBy: ['PHONE' as const],
    access: 'EDIT' as const,
    linkable: true,
    decision: null,
    matchToken: 'tok-1',
    ...over,
  });

  it('customer LINKED (doc 76): no candidates are looked up', async () => {
    const { preview, reader, candidates } = setup({
      sale: roberto(),
      linkedCustomer: { customerId: 'c-norte', groupId: 'cg' },
      customerCandidates: { [NORTE]: [match()] },
    });
    const view = await preview.preview(USER, ORIGIN, 'sale-1', NORTE, NOW);
    expect(view.customer).toEqual({
      status: 'LINKED',
      targetCustomerId: 'c-norte',
      name: 'Roberto Pérez',
      options: ['LINKED', 'NO_CUSTOMER'],
      candidates: [],
    });
    expect(reader.calls).toContain(
      `linkedCustomer:${ORIGIN}:c-centro:${NORTE}`,
    );
    expect(candidates.calls).toEqual([]);
  });

  it('customer NOT_LINKED: duplicate-check candidates of the target and LINK_EXISTING', async () => {
    const { preview, candidates } = setup({
      sale: roberto(),
      linkedCustomer: null,
      customerCandidates: { [NORTE]: [match()] },
    });
    const view = await preview.preview(USER, ORIGIN, 'sale-1', NORTE, NOW);
    expect(view.customer).toEqual({
      status: 'NOT_LINKED',
      targetCustomerId: null,
      name: 'Roberto Pérez',
      options: ['LINK_EXISTING', 'COPY', 'NO_CUSTOMER'],
      candidates: [match()],
    });
    expect(candidates.calls).toEqual([
      `candidates:${USER}:${ORIGIN}:c-centro:${NORTE}`,
    ]);
  });

  it('customer NOT_LINKED without candidates: COPY or NO_CUSTOMER', async () => {
    const view = await setup({
      sale: roberto(),
      linkedCustomer: null,
    }).preview.preview(USER, ORIGIN, 'sale-1', NORTE, NOW);
    expect(view.customer.options).toEqual(['COPY', 'NO_CUSTOMER']);
    expect(view.customer.candidates).toEqual([]);
  });

  it('an origin till already closed (counting) reads CLOSED; no till → null', async () => {
    const closed = await setup({
      originTill: {
        cashSessionId: 'cs-old',
        status: 'COUNTING',
        frozenAt: new Date('2026-12-14T17:30:00Z'),
        registerName: 'Caja 2',
        anyClosed: true,
      },
    }).preview.preview(USER, ORIGIN, 'sale-1', NORTE, NOW);
    expect(closed.originTill).toEqual({
      cashSessionId: 'cs-old',
      status: 'CLOSED',
      registerName: 'Caja 2',
    });
    const none = await setup({ originTill: null }).preview.preview(
      USER,
      ORIGIN,
      'sale-1',
      NORTE,
      NOW,
    );
    expect(none.originTill).toBeNull();
  });

  describe('T3 — a closed origin till is a warning, never a blocker (doc 79 §6)', () => {
    it('CLOSED (or frozen) origin till → POST_CLOSE_CORRECTION, the preview still answers', async () => {
      const view = await setup({
        originTill: {
          cashSessionId: 'cs-old',
          status: 'CLOSED',
          frozenAt: new Date('2026-12-14T17:30:00Z'),
          registerName: 'Caja 2',
          anyClosed: true,
        },
      }).preview.preview(USER, ORIGIN, 'sale-1', NORTE, NOW);
      expect(view.blockers).toEqual([]);
      expect(view.warnings).toEqual([
        'NEGATIVE_STOCK',
        'POST_CLOSE_CORRECTION',
      ]);
      expect(view.originTill?.status).toBe('CLOSED');
    });

    it('mixed: the first till is open but another one holding part of the money closed → the warning too', async () => {
      const view = await setup({
        lineLinks: new Map([
          ['line-1', { ...linked.get('line-1')!, stockOnHand: 9 } as LineLink],
          ['line-2', linked.get('line-2')!],
        ]),
        originTill: {
          cashSessionId: 'cs-centro',
          status: 'OPEN',
          frozenAt: null,
          registerName: 'Caja 1',
          anyClosed: true,
        },
      }).preview.preview(USER, ORIGIN, 'sale-1', NORTE, NOW);
      expect(view.originTill?.status).toBe('OPEN');
      expect(view.warnings).toEqual(['POST_CLOSE_CORRECTION']);
    });

    it('open till (or no till money) → no warning', async () => {
      const open = await setup().preview.preview(
        USER,
        ORIGIN,
        'sale-1',
        NORTE,
        NOW,
      );
      expect(open.warnings).not.toContain('POST_CLOSE_CORRECTION');
      const none = await setup({ originTill: null }).preview.preview(
        USER,
        ORIGIN,
        'sale-1',
        NORTE,
        NOW,
      );
      expect(none.warnings).not.toContain('POST_CLOSE_CORRECTION');
    });
  });

  it('peeks the folio of the current UTC period without allocating it', async () => {
    const { preview, reader } = setup({ folioLastNumber: null });
    const view = await preview.preview(USER, ORIGIN, 'sale-1', NORTE, NOW);
    expect(view.nextFolio).toBe('A-202612-000001');
    expect(reader.calls).toContain(`folio:${NORTE}:202612`);
  });

  it('all reads of target data name the target tenant', async () => {
    const { preview, reader } = setup();
    await preview.preview(USER, ORIGIN, 'sale-1', NORTE, NOW);
    expect(reader.calls).toEqual(
      expect.arrayContaining([
        `loadSale:${ORIGIN}:sale-1`,
        `lineLinks:${NORTE}`,
        `activeCatalog:${NORTE}`,
        `writableTills:${NORTE}:${USER}`,
      ]),
    );
  });

  describe('token', () => {
    it('is deterministic for the same state and instant', async () => {
      const a = await setup().preview.preview(
        USER,
        ORIGIN,
        'sale-1',
        NORTE,
        NOW,
      );
      const b = await setup().preview.preview(
        USER,
        ORIGIN,
        'sale-1',
        NORTE,
        NOW,
      );
      expect(a.token).toBe(b.token);
    });

    it('each change moves its own section (SALE, STOCK, LINKS, CUSTOMER, TILLS, METHODS) — never the folio or a match token', async () => {
      const hashesOf = (over: Partial<FakeWorld>) =>
        setup(over).preview.sectionHashes(USER, ORIGIN, 'sale-1', NORTE, NOW);
      const base = await hashesOf({});
      const cases: Array<[Partial<FakeWorld>, string[]]> = [
        [
          { sale: moveSale({ updatedAt: new Date('2026-12-14T17:00:01Z') }) },
          ['SALE'],
        ],
        [
          {
            lineLinks: new Map([
              [
                'line-1',
                { ...linked.get('line-1')!, stockOnHand: 0 } as LineLink,
              ],
              ['line-2', linked.get('line-2')!],
            ]),
          },
          ['STOCK'],
        ],
        [
          {
            lineLinks: new Map<string, LineLink>([
              ['line-1', { status: 'NOT_LINKED', groupId: null }],
              ['line-2', linked.get('line-2')!],
            ]),
          },
          ['STOCK', 'LINKS'],
        ],
        [{ catalog: catalog.slice(1) }, ['METHODS']],
        [
          {
            tills: {
              [NORTE]: [TILL_NORTE, { ...TILL_NORTE, cashSessionId: 'cs-2' }],
            },
          },
          ['TILLS'],
        ],
        [
          {
            originTill: {
              cashSessionId: 'cs-centro',
              status: 'CLOSED',
              frozenAt: new Date(),
              registerName: 'Caja 1',
              anyClosed: true,
            },
          },
          ['TILLS'],
        ],
        // T3 — another till holding part of the money closed (mixed).
        [
          {
            originTill: {
              cashSessionId: 'cs-centro',
              status: 'OPEN',
              frozenAt: null,
              registerName: 'Caja 1',
              anyClosed: true,
            },
          },
          ['TILLS'],
        ],
        [{ sale: roberto(), linkedCustomer: null }, ['SALE', 'CUSTOMER']],
        [{ folioLastNumber: 99 }, []],
      ];
      for (const [over, expected] of cases)
        expect(changedSections(base, await hashesOf(over))).toEqual(expected);

      const withMatch = await hashesOf({
        sale: roberto(),
        customerCandidates: { [NORTE]: [match()] },
      });
      const otherToken = await hashesOf({
        sale: roberto(),
        customerCandidates: { [NORTE]: [match({ matchToken: 'tok-2' })] },
      });
      expect(changedSections(withMatch, otherToken)).toEqual([]);
      const otherMatch = await hashesOf({
        sale: roberto(),
        customerCandidates: { [NORTE]: [match({ customerId: 'c-x' })] },
      });
      expect(changedSections(withMatch, otherMatch)).toEqual(['CUSTOMER']);
    });

    it('verifies against the recomputed sections for 15 minutes', async () => {
      const { preview } = setup();
      const view = await preview.preview(USER, ORIGIN, 'sale-1', NORTE, NOW);
      const hashes = await preview.sectionHashes(
        USER,
        ORIGIN,
        'sale-1',
        NORTE,
        NOW,
      );
      expect(signer.verify(view.token, hashes, NOW)).toEqual({
        result: 'OK',
        changed: [],
      });
      expect(
        signer.verify(
          view.token,
          hashes,
          new Date(NOW.getTime() + 15 * 60_000 + 1),
        ).result,
      ).toBe('EXPIRED');
      const stale = await setup({ catalog: [] }).preview.sectionHashes(
        USER,
        ORIGIN,
        'sale-1',
        NORTE,
        NOW,
      );
      expect(signer.verify(view.token, stale, NOW)).toEqual({
        result: 'MISMATCH',
        changed: ['METHODS'],
      });
    });
  });

  describe('blocked previews → 422 with the codes', () => {
    const blocked = async (over: Partial<FakeWorld>, target = NORTE) => {
      try {
        await setup(over).preview.preview(USER, ORIGIN, 'sale-1', target, NOW);
      } catch (error) {
        expect(error).toBeInstanceOf(UnprocessableEntityException);
        return (error as UnprocessableEntityException).getResponse() as {
          code: string;
          codes: string[];
          blockers: { code: string; message: string }[];
        };
      }
      throw new Error('expected a 422');
    };

    it('sale blockers', async () => {
      const body = await blocked({ facts: { refundCount: 1 } });
      expect(body.code).toBe('MOVE_BLOCKED');
      expect(body.codes).toEqual(['HAS_REFUNDS']);
      expect(body.blockers[0].message).toBe(
        'La venta tiene un reembolso registrado.',
      );
    });

    it('target blockers', async () => {
      expect((await blocked({}, SUR)).codes).toEqual([
        'NO_OPEN_TILL_AT_TARGET',
      ]);
      expect((await blocked({}, ORIGIN)).codes).toEqual(['SAME_BRANCH']);
    });

    it('both, sale first', async () => {
      expect((await blocked({ facts: { hasLots: true } }, SUR)).codes).toEqual([
        'HAS_LOTS',
        'NO_OPEN_TILL_AT_TARGET',
      ]);
    });

    it('a blocked preview reads no target data', async () => {
      const { preview, reader } = setup({ facts: { hasBulk: true } });
      await expect(
        preview.preview(USER, ORIGIN, 'sale-1', NORTE, NOW),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(reader.calls.some((c) => c.startsWith('lineLinks'))).toBe(false);
      expect(reader.calls.some((c) => c.startsWith('folio'))).toBe(false);
    });
  });

  describe('T2 — target product suitability (verify M3)', () => {
    it.each([
      ['ARCHIVED', 'TARGET_PRODUCT_INACTIVE'],
      ['LOTS', 'TARGET_PRODUCT_HAS_LOTS'],
      ['BULK', 'TARGET_PRODUCT_BULK'],
    ] as const)(
      'a linked target product %s blocks with %s',
      async (problem, code) => {
        const links = new Map(linked);
        links.set('line-1', {
          ...(linked.get('line-1') as Extract<LineLink, { status: 'LINKED' }>),
          problem,
          targetName: 'Croquetas 2kg',
        });
        const { preview } = setup({ lineLinks: links });
        const error = (await preview
          .preview(USER, ORIGIN, 'sale-1', NORTE, NOW)
          .catch((e: unknown) => e)) as UnprocessableEntityException;
        expect(error).toBeInstanceOf(UnprocessableEntityException);
        const body = error.getResponse() as {
          codes: string[];
          blockers: Array<{ message: string }>;
        };
        expect(body.codes).toEqual([code]);
        expect(body.blockers[0].message).toContain('Croquetas 2kg');
      },
    );
  });

  describe('T2 — what the person may see of the target (verify L1)', () => {
    it('without read:Product there: no stock numbers, no product candidates', async () => {
      const w: Partial<FakeWorld> = {
        grants: {
          [ORIGIN]: [
            ['read', 'Sale'],
            ['move', 'Sale'],
          ],
          [NORTE]: [
            ['move', 'Sale'],
            ['read', 'Sale'],
          ],
        },
        lineLinks: new Map<string, LineLink>([
          ['line-1', linked.get('line-1')!],
          ['line-2', { status: 'NOT_LINKED', groupId: null }],
        ]),
      };
      const { preview, reader } = setup(w);
      const view = await preview.preview(USER, ORIGIN, 'sale-1', NORTE, NOW);
      expect(view.lines[0].target).toMatchObject({
        status: 'LINKED',
        stockOnHand: null,
        stockAfter: null,
        negativeWarning: false,
      });
      expect(view.lines[1].target).toMatchObject({
        status: 'NOT_LINKED',
        candidates: [],
      });
      expect(view.warnings).toEqual([]);
      expect(reader.calls.some((c) => c.startsWith('lineCandidates'))).toBe(
        false,
      );
    });

    it('without read:Sale there (the POS catalog rule): no payment method options', async () => {
      const { preview, reader } = setup({
        grants: {
          [ORIGIN]: [
            ['read', 'Sale'],
            ['move', 'Sale'],
          ],
          [NORTE]: [
            ['move', 'Sale'],
            ['read', 'Product'],
          ],
        },
      });
      const view = await preview.preview(USER, ORIGIN, 'sale-1', NORTE, NOW);
      expect(view.payments[0].targetMethodOptions).toEqual([]);
      expect(reader.calls.some((c) => c.startsWith('activeCatalog'))).toBe(
        false,
      );
    });
  });
});
