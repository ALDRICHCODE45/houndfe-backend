import 'reflect-metadata';
import { RequestMethod, ValidationPipe } from '@nestjs/common';
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { AuthController } from './auth.controller';
import type { AuthService } from './auth.service';
import type { PasswordService } from './password.service';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import {
  LOGIN_RATE_ACTION,
  LoginRateLimitGuard,
} from './guards/login-rate-limit.guard';
import { ChangePasswordDto } from './dto/change-password.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import type { AuthenticatedUser } from './interfaces/jwt-payload.interface';

const user: AuthenticatedUser = {
  userId: 'user-1',
  email: 'ana@example.test',
  tenantId: 'tenant-1',
  tenantSlug: 'centro',
  isSuperAdmin: false,
};

function setup() {
  const auth = {
    reissueSession: jest
      .fn()
      .mockResolvedValue({ accessToken: 'a', refreshToken: 'r' }),
  };
  const password = {
    changePassword: jest.fn().mockResolvedValue(undefined),
    requestReset: jest.fn().mockResolvedValue(undefined),
    resetPassword: jest.fn().mockResolvedValue(undefined),
  };
  const controller = new AuthController(
    auth as unknown as AuthService,
    password as unknown as PasswordService,
  );
  return { auth, password, controller };
}

const handler = (name: string) =>
  Reflect.get(AuthController.prototype, name) as object;

describe('AuthController — D23 password routes', () => {
  it.each([
    ['changePassword', 'password/change', 200, JwtAuthGuard, undefined],
    [
      'forgotPassword',
      'password/forgot',
      202,
      LoginRateLimitGuard,
      'password-forgot',
    ],
    [
      'resetPassword',
      'password/reset',
      204,
      LoginRateLimitGuard,
      'password-reset',
    ],
  ])('%s is POST /auth/%s → %d', (name, path, code, guard, rate) => {
    const h = handler(name);
    expect(Reflect.getMetadata(PATH_METADATA, h)).toBe(path);
    expect(Reflect.getMetadata(METHOD_METADATA, h)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, h)).toBe(code);
    expect(Reflect.getMetadata(GUARDS_METADATA, h)).toContain(guard);
    expect(Reflect.getMetadata(LOGIN_RATE_ACTION, h)).toBe(rate);
  });

  it('change: verifies through the service, then reissues the current session tokens', async () => {
    const { controller, password, auth } = setup();
    await expect(
      controller.changePassword(user, {
        currentPassword: 'Current123!',
        newPassword: 'Nueva1234!',
      }),
    ).resolves.toEqual({ accessToken: 'a', refreshToken: 'r' });
    expect(password.changePassword).toHaveBeenCalledWith(
      'user-1',
      'Current123!',
      'Nueva1234!',
    );
    expect(auth.reissueSession).toHaveBeenCalledWith(user);
  });

  it('change: a rejected current password reissues nothing', async () => {
    const { controller, password, auth } = setup();
    password.changePassword.mockRejectedValueOnce(new Error('bad'));
    await expect(
      controller.changePassword(user, {
        currentPassword: 'x',
        newPassword: 'Nueva1234!',
      }),
    ).rejects.toThrow('bad');
    expect(auth.reissueSession).not.toHaveBeenCalled();
  });

  it('forgot: one generic body whatever the address', async () => {
    const { controller, password } = setup();
    const a = await controller.forgotPassword({ email: 'ana@example.test' });
    const b = await controller.forgotPassword({ email: 'no@example.test' });
    expect(a).toEqual(b);
    expect(a).toEqual({
      message:
        'Si el correo está registrado, te enviaremos un enlace para restablecer la contraseña.',
    });
    expect(password.requestReset).toHaveBeenCalledTimes(2);
  });

  it('reset: delegates token + new password', async () => {
    const { controller, password } = setup();
    await controller.resetPassword({ token: 't.k', newPassword: 'Nueva1234!' });
    expect(password.resetPassword).toHaveBeenCalledWith('t.k', 'Nueva1234!');
  });
});

describe('D23 DTO validation (creation policy: min 8)', () => {
  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  const run = (metatype: new () => object, value: object) =>
    pipe.transform(value, { type: 'body', metatype });

  it('rejects a short new password on change and reset', async () => {
    await expect(
      run(ChangePasswordDto, { currentPassword: 'x', newPassword: 'short' }),
    ).rejects.toBeDefined();
    await expect(
      run(ResetPasswordDto, { token: 'a.b', newPassword: 'short' }),
    ).rejects.toBeDefined();
  });

  it('requires a current password and a bounded token', async () => {
    await expect(
      run(ChangePasswordDto, { newPassword: 'Nueva1234!' }),
    ).rejects.toBeDefined();
    await expect(
      run(ResetPasswordDto, {
        token: 'a'.repeat(600),
        newPassword: 'Nueva1234!',
      }),
    ).rejects.toBeDefined();
  });

  it('requires an email on forgot', async () => {
    await expect(
      run(ForgotPasswordDto, { email: 'nope' }),
    ).rejects.toBeDefined();
    await expect(
      run(ForgotPasswordDto, { email: 'ana@example.test' }),
    ).resolves.toBeDefined();
  });
});
