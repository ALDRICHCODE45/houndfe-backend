import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import {
  PrismaLoginOtpRepository,
  otpBucketKey,
} from '../infrastructure/prisma-login-otp.repository';
import { otpRateLimited } from '../login-otp.service';

export type LoginRateAction =
  | 'login'
  | 'resend'
  | 'verify'
  // D23 — password recovery (same buckets table, separate keys).
  | 'password-forgot'
  | 'password-reset';

/** Source bucket purpose + limit per 15-minute window, per action. */
const SOURCE_BUDGET: Record<LoginRateAction, [string, number]> = {
  login: ['source-login', 30],
  resend: ['source-login', 30],
  verify: ['source-verify', 60],
  'password-forgot': ['source-password', 10],
  'password-reset': ['source-password-reset', 30],
};
/** Per-normalized-email bucket (hashed; unknown addresses count the same). */
const EMAIL_BUDGET: Partial<Record<LoginRateAction, [string, number]>> = {
  login: ['password-email', 30],
  'password-forgot': ['password-forgot-email', 5],
};
export const LOGIN_RATE_ACTION = 'auth:login-rate-action';
/** Apply with UseGuards(LoginRateLimitGuard) to each OTP02 route. */
export const LoginRateLimit = (action: LoginRateAction) =>
  SetMetadata(LOGIN_RATE_ACTION, action);

@Injectable()
export class LoginRateLimitGuard implements CanActivate {
  constructor(
    private readonly repository: PrismaLoginOtpRepository,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const action = this.reflector.getAllAndOverride<LoginRateAction>(
      LOGIN_RATE_ACTION,
      [context.getHandler(), context.getClass()],
    );
    if (!action || !Object.hasOwn(SOURCE_BUDGET, action)) {
      throw new ServiceUnavailableException(
        'Authentication rate policy unavailable',
      );
    }
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    // There is no trusted-proxy configuration. Never read forwarded headers or req.ip.
    const source = request.socket.remoteAddress ?? 'unknown';
    const [sourcePurpose, sourceLimit] = SOURCE_BUDGET[action];
    await this.enforce(
      otpBucketKey(sourcePurpose, source),
      sourceLimit,
      http.getResponse<Response>(),
    );
    const emailBudget = EMAIL_BUDGET[action];
    if (emailBudget) {
      const body = request.body as { email?: unknown } | undefined;
      const email =
        typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
      await this.enforce(
        otpBucketKey(emailBudget[0], email),
        emailBudget[1],
        http.getResponse<Response>(),
      );
    }
    return true;
  }

  private async enforce(
    key: string,
    limit: number,
    response: Response,
  ): Promise<void> {
    let retryAfter: number;
    try {
      retryAfter = await this.repository.consumeRequestBudget(key, limit);
    } catch {
      throw new ServiceUnavailableException(
        'Autenticación temporalmente no disponible.',
      );
    }
    if (retryAfter) {
      response.setHeader('Retry-After', String(retryAfter));
      throw otpRateLimited(retryAfter);
    }
  }
}
