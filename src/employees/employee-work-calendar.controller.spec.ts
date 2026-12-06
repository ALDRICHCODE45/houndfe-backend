/**
 * audit-decisions-r2 / T6 (S8) — work calendar endpoints: permission fence,
 * body shape validation (ValidationPipe → 400), year query parsing.
 * Same guard-override approach as `employee-time-off.controller.spec.ts`.
 */
import {
  ForbiddenException,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
  type CanActivate,
  type ExecutionContext,
  type Type,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { EmployeeWorkCalendarController } from './employee-work-calendar.controller';
import { WorkCalendarService } from './application/work-calendar.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';

const PERMS: Record<string, string[]> = {
  reader: ['read:EmployeeTimeOff'],
  manager: ['read:EmployeeTimeOff', 'update:EmployeeTimeOff'],
  none: [],
};

class TestJwtAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const token = (req.headers.authorization as string | undefined)?.replace(
      'Bearer ',
      '',
    );
    if (!token || !(token in PERMS)) throw new UnauthorizedException();
    req.user = {
      userId: `user-${token}`,
      tenantId: 'tenant-1',
      isSuperAdmin: false,
      permissions: PERMS[token],
    };
    return true;
  }
}

class TestPermissionsGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const permissions = (req.user?.permissions ?? []) as string[];
    const required =
      Reflect.getMetadata('required_permissions', context.getHandler()) ??
      Reflect.getMetadata('required_permissions', context.getClass()) ??
      [];
    for (const [action, subject] of required) {
      if (!permissions.includes(`${action}:${subject}`)) {
        throw new ForbiddenException('Insufficient permissions');
      }
    }
    return true;
  }
}

class PassGuard implements CanActivate {
  canActivate(): boolean {
    return true;
  }
}

describe('EmployeeWorkCalendarController', () => {
  let app: INestApplication;
  let service: { get: jest.Mock; put: jest.Mock };
  const URL = '/admin/employees-work-calendar';

  beforeEach(async () => {
    service = {
      get: jest.fn().mockResolvedValue({ workingDays: [1, 2, 3, 4, 5] }),
      put: jest.fn().mockResolvedValue({ workingDays: [1, 2, 3, 4, 5, 6] }),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [EmployeeWorkCalendarController],
      providers: [{ provide: WorkCalendarService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(TestJwtAuthGuard as Type<CanActivate>)
      .overrideGuard(TenantContextGuard)
      .useClass(PassGuard as Type<CanActivate>)
      .overrideGuard(PermissionsGuard)
      .useClass(TestPermissionsGuard as Type<CanActivate>)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  it('GET requires read:EmployeeTimeOff', async () => {
    await request(app.getHttpServer()).get(URL).expect(401);
    await request(app.getHttpServer()).get(URL).set(auth('none')).expect(403);
    await request(app.getHttpServer())
      .get(`${URL}?year=2030`)
      .set(auth('reader'))
      .expect(200);
    expect(service.get).toHaveBeenCalledWith(2030);
  });

  it('GET without year passes undefined; a non-numeric year is 400', async () => {
    await request(app.getHttpServer()).get(URL).set(auth('reader')).expect(200);
    expect(service.get).toHaveBeenCalledWith(undefined);
    await request(app.getHttpServer())
      .get(`${URL}?year=abc`)
      .set(auth('reader'))
      .expect(400);
  });

  it('PUT requires update:EmployeeTimeOff', async () => {
    const body = { workingDays: [1, 2, 3, 4, 5, 6], companyRestDays: [] };
    await request(app.getHttpServer())
      .put(URL)
      .set(auth('reader'))
      .send(body)
      .expect(403);
    await request(app.getHttpServer())
      .put(URL)
      .set(auth('manager'))
      .send(body)
      .expect(200);
    expect(service.put).toHaveBeenCalledWith(
      { workingDays: [1, 2, 3, 4, 5, 6], companyRestDays: [] },
      'user-manager',
      undefined,
    );
  });

  it('PUT forwards rest days with recurring and the optional year', async () => {
    await request(app.getHttpServer())
      .put(`${URL}?year=2027`)
      .set(auth('manager'))
      .send({
        workingDays: [1],
        companyRestDays: [
          { date: '2026-12-12', name: 'Guadalupe', recurring: true },
        ],
      })
      .expect(200);
    expect(service.put).toHaveBeenCalledWith(
      {
        workingDays: [1],
        companyRestDays: [
          { date: '2026-12-12', name: 'Guadalupe', recurring: true },
        ],
      },
      'user-manager',
      2027,
    );
  });

  it.each([
    ['missing workingDays', { companyRestDays: [] }],
    ['workingDays not an array', { workingDays: 1, companyRestDays: [] }],
    ['non-integer weekday', { workingDays: ['lunes'], companyRestDays: [] }],
    ['missing companyRestDays', { workingDays: [1] }],
    [
      'rest day without name',
      { workingDays: [1], companyRestDays: [{ date: '2027-01-02' }] },
    ],
    [
      'recurring not boolean',
      {
        workingDays: [1],
        companyRestDays: [{ date: '2027-01-02', name: 'X', recurring: 'yes' }],
      },
    ],
    [
      'unknown field',
      { workingDays: [1], companyRestDays: [], timezone: 'UTC' },
    ],
  ])('PUT rejects a malformed body (%s) with 400', async (_label, body) => {
    await request(app.getHttpServer())
      .put(URL)
      .set(auth('manager'))
      .send(body)
      .expect(400);
    expect(service.put).not.toHaveBeenCalled();
  });
});
