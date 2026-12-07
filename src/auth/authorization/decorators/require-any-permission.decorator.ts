/**
 * @RequireAnyPermission — barcode-assignment / T1 (S1).
 *
 * The route passes when the caller holds AT LEAST ONE of the listed
 * permissions (OR). `@RequirePermissions` keeps its AND semantics; both may
 * sit on the same handler, and then both must hold:
 *
 *   @RequirePermissions(['read', 'Product'])
 *   @RequireAnyPermission(['update', 'ProductBarcode'], ['update', 'Product'])
 *
 * Coarse check only (string subjects): subject-instance resolvers are not
 * evaluated for OR groups.
 */
import { SetMetadata } from '@nestjs/common';
import type { AppActions, AppSubjects } from '../domain/permission';

/** Metadata key for the OR-group of permissions. */
export const ANY_PERMISSIONS_KEY = 'required_any_permissions';

export const RequireAnyPermission = (
  ...permissions: Array<[AppActions, AppSubjects]>
) => SetMetadata(ANY_PERMISSIONS_KEY, permissions);
