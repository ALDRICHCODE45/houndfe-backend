import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateEmployeeDto } from './update-employee.dto';

// AUTH-RRHH-01 — the hire date can be corrected after creation (PATCH).
describe('UpdateEmployeeDto — hireDate (AUTH-RRHH-01)', () => {
  const errorsFor = async (body: Record<string, unknown>) =>
    validate(plainToInstance(UpdateEmployeeDto, body), {
      whitelist: true,
      forbidNonWhitelisted: true,
    });

  it('accepts a past hire date', async () => {
    expect(await errorsFor({ hireDate: '2020-03-15' })).toHaveLength(0);
  });

  it('keeps hireDate optional', async () => {
    expect(await errorsFor({ firstName: 'Ana' })).toHaveLength(0);
  });

  it('rejects a non-date hireDate', async () => {
    const errors = await errorsFor({ hireDate: 'ayer' });
    expect(errors.map((e) => e.property)).toEqual(['hireDate']);
  });
});
