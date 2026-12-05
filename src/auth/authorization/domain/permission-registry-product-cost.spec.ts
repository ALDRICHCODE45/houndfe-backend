/**
 * audit-fixes D3 (PRODUCTOS-12, ROLES-21) — «Que no los vean; solo
 * inventario o gerencia.» Purchase cost and margins of a product are
 * readable only with `read:ProductCost`.
 *
 * Guards that:
 *   - `ProductCost` is in the `AppSubjects` union;
 *   - EXACTLY one row exists (`read`): writing the cost stays under
 *     `create`/`update:Product`;
 *   - `manage:Product` cannot imply it (separate subject), so `manage:all`
 *     is the only implicit path.
 */
import type { AppSubjects } from './permission';
import { PERMISSION_REGISTRY } from './permission';

describe('PERMISSION_REGISTRY — ProductCost (D3)', () => {
  const entries = () =>
    PERMISSION_REGISTRY.filter((p) => p.subject === 'ProductCost');

  it("registers 'ProductCost' as an application subject", () => {
    const subject: AppSubjects = 'ProductCost';
    expect(subject).toBe('ProductCost');
  });

  it('registers exactly read:ProductCost with its description', () => {
    expect(entries()).toEqual([
      {
        subject: 'ProductCost',
        action: 'read',
        description: 'View product purchase cost and margins',
      },
    ]);
  });
});
