/**
 * D6 (ADMIN-SISTEMA-16) — branch members accept several roles: `roleIds`
 * (1..n, unique UUIDs) on create and update, with the single `roleId` kept
 * for backward compatibility.
 */
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateMembershipDto } from './create-membership.dto';
import { UpdateMembershipDto } from './update-membership.dto';

const U1 = 'a1b2c3d4-e5f6-4890-abcd-ef1234567890';
const R1 = 'b1b2c3d4-e5f6-4890-abcd-ef1234567890';
const R2 = 'c1b2c3d4-e5f6-4890-abcd-ef1234567890';

async function errorsOf<T extends object>(
  cls: new () => T,
  body: Record<string, unknown>,
) {
  const errors = await validate(plainToInstance(cls, body), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return errors.map((e) => e.property);
}

describe('membership DTOs — D6 roleIds', () => {
  it.each([
    ['create', CreateMembershipDto, { userId: U1 }],
    ['update', UpdateMembershipDto, {}],
  ] as const)(
    '%s accepts roleIds (several unique roles)',
    async (_n, cls, base) => {
      expect(await errorsOf(cls, { ...base, roleIds: [R1, R2] })).toEqual([]);
    },
  );

  it.each([
    ['create', CreateMembershipDto, { userId: U1 }],
    ['update', UpdateMembershipDto, {}],
  ] as const)(
    '%s still accepts the legacy single roleId',
    async (_n, cls, base) => {
      expect(await errorsOf(cls, { ...base, roleId: R1 })).toEqual([]);
    },
  );

  it.each([
    ['empty', []],
    ['duplicated', [R1, R1]],
    ['not uuids', ['nope']],
    ['not an array', R1],
  ])('rejects roleIds that are %s', async (_n, roleIds) => {
    expect(
      await errorsOf(CreateMembershipDto, { userId: U1, roleIds }),
    ).toContain('roleIds');
    expect(await errorsOf(UpdateMembershipDto, { roleIds })).toContain(
      'roleIds',
    );
  });

  it('rejects a body with neither roleId nor roleIds', async () => {
    expect(await errorsOf(CreateMembershipDto, { userId: U1 })).not.toEqual([]);
    expect(await errorsOf(UpdateMembershipDto, {})).not.toEqual([]);
  });
});
