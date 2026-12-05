/**
 * D23 (AUTH-RRHH-15, ADMIN-SISTEMA-03) — change and recover the own password.
 *
 *  - changePassword: current + new, under a row lock. Revokes the refresh
 *    token (the only one stored per user) and fails pending login OTPs.
 *  - requestReset: always resolves the same way (the controller answers 202)
 *    and dispatches the email in the background, so neither the body nor the
 *    latency reveals whether the address exists.
 *  - resetPassword: stateless signed token (see password-reset-token.ts),
 *    single-use through the password fingerprint, checked under the same row
 *    lock as the write so two concurrent resets cannot both succeed.
 *
 * Password policy is the user-creation one (HashedPassword.fromPlain: min 8).
 */
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { MAILER, type IMailer } from '../notifications/email/mailer.port';
import { PrismaService } from '../shared/prisma/prisma.service';
import { InvalidArgumentError } from '../shared/domain/domain-error';
import { Email } from './domain/value-objects/email.value-object';
import { HashedPassword } from './domain/value-objects/hashed-password.value-object';
import {
  PrismaLoginOtpRepository,
  otpBucketKey,
} from './infrastructure/prisma-login-otp.repository';
import { otpRateLimited } from './login-otp.service';
import { passwordResetTemplate } from './email/password-reset.template';
import {
  passwordFingerprint,
  passwordResetKey,
  readPasswordResetToken,
  sameFingerprint,
  signPasswordResetToken,
} from './password-reset-token';

/** Current-password attempts per user per 15-minute window. */
export const PASSWORD_CHANGE_LIMIT = 10;

function invalidResetToken(): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    code: 'PASSWORD_RESET_TOKEN_INVALID',
    message: 'El enlace no es válido o ya venció. Solicita uno nuevo.',
  });
}

function invalidCurrentPassword(): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    code: 'CURRENT_PASSWORD_INVALID',
    message: 'La contraseña actual no es correcta.',
  });
}

@Injectable()
export class PasswordService {
  private readonly logger = new Logger(PasswordService.name);
  private readonly key: Buffer;

  constructor(
    private readonly prisma: PrismaService,
    private readonly rateRepository: PrismaLoginOtpRepository,
    @Inject(MAILER) private readonly mailer: IMailer,
    private readonly config: ConfigService,
  ) {
    this.key = passwordResetKey(config.getOrThrow<string>('JWT_SECRET'));
    // D-6: production requires APP_WEB_URL (env validation). Elsewhere the
    // reset link falls back to a relative path — say so once, at boot.
    if (!config.get<string>('APP_WEB_URL')) {
      this.logger.warn(
        'APP_WEB_URL is not set: password reset emails carry a relative link (/reset-password?token=…) that mail clients cannot open. Set it outside development.',
      );
    }
  }

  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    const hashed = await this.hashPolicy(newPassword);
    const retryAfter = await this.rateRepository.consumeRequestBudget(
      otpBucketKey('password-change', userId),
      PASSWORD_CHANGE_LIMIT,
    );
    if (retryAfter) throw otpRateLimited(retryAfter);

    await this.prisma.$transaction(async (tx) => {
      const user = await this.lockUser(tx, userId);
      if (!user?.isActive) throw new UnauthorizedException();
      const matches =
        typeof currentPassword === 'string' &&
        (await bcrypt.compare(currentPassword, user.hashedPassword));
      if (!matches) throw invalidCurrentPassword();
      await this.replacePassword(tx, userId, hashed);
    });
  }

  requestReset(rawEmail: string): Promise<void> {
    let email: string;
    try {
      email = Email.create(String(rawEmail ?? '')).value;
    } catch {
      return Promise.resolve();
    }
    // Background dispatch: the caller's latency never depends on existence.
    void this.dispatchReset(email).catch((error: unknown) => {
      this.logger.warn(
        `Password reset email not sent (${error instanceof Error ? error.name : 'Error'})`,
      );
    });
    return Promise.resolve();
  }

  async resetPassword(token: string, newPassword: string): Promise<void> {
    const hashed = await this.hashPolicy(newPassword);
    const claims = readPasswordResetToken(this.key, token, Date.now());
    if (!claims) throw invalidResetToken();

    await this.prisma.$transaction(async (tx) => {
      const user = await this.lockUser(tx, claims.userId);
      if (
        !user?.isActive ||
        !sameFingerprint(
          passwordFingerprint(this.key, user),
          claims.fingerprint,
        )
      ) {
        throw invalidResetToken();
      }
      await this.replacePassword(tx, user.id, hashed);
    });
  }

  private async dispatchReset(email: string): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, hashedPassword: true, isActive: true },
    });
    if (!user?.isActive) return;
    const token = signPasswordResetToken(this.key, user, Date.now());
    const base = (this.config.get<string>('APP_WEB_URL') ?? '').replace(
      /\/+$/,
      '',
    );
    await this.mailer.send({
      to: [user.email],
      ...passwordResetTemplate(`${base}/reset-password?token=${token}`),
      sensitive: true,
    });
  }

  private async hashPolicy(password: string): Promise<string> {
    try {
      return (await HashedPassword.fromPlain(password)).value;
    } catch (error) {
      if (error instanceof InvalidArgumentError) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'PASSWORD_POLICY',
          message: 'La contraseña debe tener al menos 8 caracteres.',
        });
      }
      throw error;
    }
  }

  private async lockUser(tx: Prisma.TransactionClient, userId: string) {
    // User.id is PostgreSQL TEXT; never cast it to UUID (matches OTP's lock).
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE`,
    );
    return tx.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, hashedPassword: true, isActive: true },
    });
  }

  private async replacePassword(
    tx: Prisma.TransactionClient,
    userId: string,
    hashedPassword: string,
  ): Promise<void> {
    await tx.user.update({
      where: { id: userId },
      data: { hashedPassword, hashedRefreshToken: null },
    });
    // A login started with the old password must not finish after the change.
    await tx.loginOtpChallenge.updateMany({
      where: { userId, state: { in: ['PENDING', 'ACTIVE'] } },
      data: { state: 'FAILED' },
    });
  }
}
