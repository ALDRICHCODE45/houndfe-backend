import {
  candidateFits,
  isAssignableDriver,
  normalizeTargetRoleIds,
  planResolutions,
  staffMoveRequestHash,
  type OpenWorkGroup,
} from './staff-move-rules';
import {
  STAFF_MOVE_TOKEN_TTL_MS,
  StaffMoveTokenSigner,
  staffSectionHashes,
} from './staff-move-token';

const group = (
  kind: OpenWorkGroup['kind'],
  items: Array<{ id: string; required?: boolean }>,
  candidates: string[] = ['luis'],
): OpenWorkGroup => ({
  kind,
  label: kind,
  items: items.map((i) => ({
    id: i.id,
    title: i.id,
    subtitle: '',
    updatedAt: '',
    required: i.required ?? false,
  })),
  candidates: candidates.map((userId) => ({ userId, name: userId })),
});

describe('staff move rules (doc 80 §3.3)', () => {
  const groups = [
    group('DRAFT_SALE', [{ id: 'd1' }, { id: 'd2' }]),
    group('QUOTATION', []),
    group('DELIVERY_ROUTE', [{ id: 'r1', required: true }], ['driver']),
    group('CHATBOT_REQUEST', []),
  ];

  it('omitted items are KEEP; REASSIGN goes to a candidate', () => {
    const plan = planResolutions(groups, [
      { kind: 'DRAFT_SALE', id: 'd1', action: 'REASSIGN', toUserId: 'luis' },
      {
        kind: 'DELIVERY_ROUTE',
        id: 'r1',
        action: 'REASSIGN',
        toUserId: 'driver',
      },
    ]);
    expect(plan.reassign).toEqual([
      { kind: 'DRAFT_SALE', id: 'd1', toUserId: 'luis' },
      { kind: 'DELIVERY_ROUTE', id: 'r1', toUserId: 'driver' },
    ]);
    expect(plan.kept).toEqual([{ kind: 'DRAFT_SALE', id: 'd2' }]);
  });

  it('a required ACTIVE route omitted or KEEP is 422 ACTIVE_ROUTE_REQUIRES_REASSIGN', () => {
    for (const resolutions of [
      [],
      [{ kind: 'DELIVERY_ROUTE' as const, id: 'r1', action: 'KEEP' as const }],
    ])
      expect(() => planResolutions(groups, resolutions)).toThrow(
        expect.objectContaining({
          status: 422,
          code: 'ACTIVE_ROUTE_REQUIRES_REASSIGN',
          details: { kind: 'DELIVERY_ROUTE', id: 'r1' },
        }),
      );
  });

  it('a toUserId outside the candidates is 400 INVALID_REASSIGNEE', () => {
    expect(() =>
      planResolutions(groups, [
        {
          kind: 'DELIVERY_ROUTE',
          id: 'r1',
          action: 'REASSIGN',
          toUserId: 'luis',
        },
      ]),
    ).toThrow(
      expect.objectContaining({
        status: 400,
        code: 'INVALID_REASSIGNEE',
        details: { kind: 'DELIVERY_ROUTE', id: 'r1' },
      }),
    );
  });

  it('an id that is not in the open work is 409 CONFLICT changed openWork', () => {
    expect(() =>
      planResolutions(groups, [
        { kind: 'QUOTATION', id: 'd1', action: 'KEEP' },
      ]),
    ).toThrow(
      expect.objectContaining({
        status: 409,
        code: 'CONFLICT',
        details: { changed: ['openWork'] },
      }),
    );
  });

  it('TARGET_ROLES_REQUIRED without roles; duplicates folded', () => {
    expect(() => normalizeTargetRoleIds([])).toThrow(
      expect.objectContaining({ code: 'TARGET_ROLES_REQUIRED', status: 400 }),
    );
    expect(() => normalizeTargetRoleIds(undefined)).toThrow(
      expect.objectContaining({ code: 'TARGET_ROLES_REQUIRED' }),
    );
    expect(normalizeTargetRoleIds(['b', 'a', 'b'])).toEqual(['a', 'b']);
  });

  it('the request hash ignores the token and the resolution order', () => {
    const body = {
      token: 'x',
      targetTenantId: 't',
      keepOrigin: false,
      targetRoleIds: ['r'],
      reason: 'motivo',
      resolutions: [
        { kind: 'DRAFT_SALE' as const, id: 'a', action: 'KEEP' as const },
        { kind: 'DRAFT_SALE' as const, id: 'b', action: 'KEEP' as const },
      ],
    };
    const h = staffMoveRequestHash('u', body, 'motivo', ['r']);
    expect(
      staffMoveRequestHash(
        'u',
        { ...body, token: 'y', resolutions: [...body.resolutions].reverse() },
        'motivo',
        ['r'],
      ),
    ).toBe(h);
    expect(
      staffMoveRequestHash('u', { ...body, keepOrigin: true }, 'motivo', ['r']),
    ).not.toBe(h);
  });

  it('candidates: drivers are pure drivers; manage counts for the others', () => {
    const driver = [
      { action: 'read', subject: 'DeliveryRoute' },
      { action: 'update', subject: 'DeliveryRoute' },
    ];
    expect(isAssignableDriver([driver])).toBe(true);
    expect(
      isAssignableDriver([
        driver,
        [{ action: 'create', subject: 'DeliveryRoute' }],
      ]),
    ).toBe(false);
    expect(
      candidateFits('DRAFT_SALE', [[{ action: 'manage', subject: 'Sale' }]]),
    ).toBe(true);
    expect(
      candidateFits('QUOTATION', [[{ action: 'read', subject: 'Quotation' }]]),
    ).toBe(false);
    expect(
      candidateFits('CHATBOT_REQUEST', [
        [{ action: 'read', subject: 'ChatbotRequest' }],
        [{ action: 'update', subject: 'ChatbotRequest' }],
      ]),
    ).toBe(true);
  });
});

describe('staff move token', () => {
  const signer = new StaffMoveTokenSigner('secret');
  const state = { blockers: [], openWork: [1], targetRoles: ['r'] };
  const now = new Date('2026-12-15T20:00:00Z');

  it('OK, MISMATCH with the changed sections, EXPIRED after 10 minutes, MALFORMED', () => {
    const token = signer.issue(staffSectionHashes(state), now);
    expect(signer.verify(token, staffSectionHashes(state), now).result).toBe(
      'OK',
    );
    expect(
      signer.verify(
        token,
        staffSectionHashes({ ...state, openWork: [2] }),
        now,
      ),
    ).toEqual({ result: 'MISMATCH', changed: ['openWork'] });
    expect(
      signer.verify(
        token,
        staffSectionHashes(state),
        new Date(now.getTime() + STAFF_MOVE_TOKEN_TTL_MS + 1),
      ).result,
    ).toBe('EXPIRED');
    expect(signer.verify('nope', staffSectionHashes(state), now).result).toBe(
      'MALFORMED',
    );
    expect(
      new StaffMoveTokenSigner('other').verify(
        token,
        staffSectionHashes(state),
        now,
      ).result,
    ).toBe('MALFORMED');
  });
});
