/**
 * linked-customers / T5 — the session-branch permission of every phase-2
 * route of this task (doc 76 §8): duplicate check = create OR update
 * Customer; decide / resolve / undo / link = update:Customer; inbox =
 * read:Customer. Per-branch rules live in the services.
 */
import { ANY_PERMISSIONS_KEY } from '../../auth/authorization/decorators/require-any-permission.decorator';
import { PERMISSIONS_KEY } from '../../auth/authorization/decorators/require-permissions.decorator';
import { DuplicateCheckController } from '../duplicates/duplicate-check.controller';
import { CustomerLinkController } from '../link/customer-link.controller';
import { CustomerDecisionsController } from './customer-decisions.controller';

const meta = (key: string, proto: object, name: string) =>
  Reflect.getMetadata(
    key,
    (proto as Record<string, (...a: unknown[]) => unknown>)[name],
  ) as unknown;

describe('phase-2 customer link routes — session permissions', () => {
  it('POST /customers/duplicate-check: create:Customer OR update:Customer', () => {
    const p = DuplicateCheckController.prototype;
    expect(meta(PERMISSIONS_KEY, p, 'check')).toBeUndefined();
    expect(meta(ANY_PERMISSIONS_KEY, p, 'check')).toEqual([
      ['create', 'Customer'],
      ['update', 'Customer'],
    ]);
  });

  it('POST /customer-links: update:Customer', () => {
    expect(
      meta(PERMISSIONS_KEY, CustomerLinkController.prototype, 'link'),
    ).toEqual([['update', 'Customer']]);
  });

  it('decisions: answer / resolve / delete update:Customer; inbox read:Customer', () => {
    const p = CustomerDecisionsController.prototype;
    for (const name of ['answer', 'resolve', 'remove']) {
      expect(meta(PERMISSIONS_KEY, p, name)).toEqual([['update', 'Customer']]);
    }
    expect(meta(PERMISSIONS_KEY, p, 'list')).toEqual([['read', 'Customer']]);
  });
});
