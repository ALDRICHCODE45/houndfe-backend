/**
 * AuthController - HTTP Adapter (Driver Port).
 *
 * Translates HTTP requests to service calls.
 * Thin layer: validates input (via DTOs + ValidationPipe),
 * delegates to service, returns response.
 */
import {
  Controller,
  Post,
  Get,
  Body,
  HttpCode,
  HttpStatus,
  UseGuards,
  Res,
  HttpException,
} from '@nestjs/common';
import {
  AuthService,
  type AuthResponse,
  type RegistrationResponse,
  type LoginResponse,
  type AuthTokens,
  type RefreshResponse,
  type UserPermissionsResponse,
} from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { CurrentUser } from './decorators/current-user.decorator';
import type { AuthenticatedUser } from './interfaces/jwt-payload.interface';
import { SelectTenantDto } from './dto/select-tenant.dto';
import { SwitchTenantDto } from './dto/switch-tenant.dto';

import type { Response } from 'express';
import type { LoginOtpEnvelope } from './login-otp.service';
import {
  LoginRateLimit,
  LoginRateLimitGuard,
} from './guards/login-rate-limit.guard';
import { VerifyLoginOtpDto } from './dto/verify-login-otp.dto';
import { ResendLoginOtpDto } from './dto/resend-login-otp.dto';
import { PasswordService } from './password.service';
import { ChangePasswordDto } from './dto/change-password.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';

/** D23 — the one body POST /auth/password/forgot ever returns. */
export const PASSWORD_FORGOT_ACCEPTED = {
  message:
    'Si el correo está registrado, te enviaremos un enlace para restablecer la contraseña.',
} as const;

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly passwordService: PasswordService,
  ) {}

  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  register(@Body() dto: RegisterDto): Promise<RegistrationResponse> {
    return this.authService.register(dto);
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @LoginRateLimit('login')
  @UseGuards(LoginRateLimitGuard)
  login(
    @Body() dto: LoginDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LoginOtpEnvelope | LoginResponse> {
    return this.withRetryAfter(() => this.authService.login(dto), response);
  }

  @Post('login/otp/verify')
  @HttpCode(HttpStatus.OK)
  @LoginRateLimit('verify')
  @UseGuards(LoginRateLimitGuard)
  verifyLoginOtp(
    @Body() dto: VerifyLoginOtpDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LoginResponse> {
    return this.withRetryAfter(
      () => this.authService.verifyLoginOtp(dto),
      response,
    );
  }

  @Post('login/otp/resend')
  @HttpCode(HttpStatus.OK)
  @LoginRateLimit('resend')
  @UseGuards(LoginRateLimitGuard)
  resendLoginOtp(
    @Body() dto: ResendLoginOtpDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LoginOtpEnvelope> {
    return this.withRetryAfter(
      () => this.authService.resendLoginOtp(dto),
      response,
    );
  }

  private async withRetryAfter<T>(
    operation: () => Promise<T>,
    response: Response,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 429) {
        const body = error.getResponse();
        if (
          typeof body === 'object' &&
          'retryAfter' in body &&
          typeof body.retryAfter === 'number' &&
          Number.isFinite(body.retryAfter) &&
          body.retryAfter > 0
        ) {
          response.setHeader('Retry-After', String(body.retryAfter));
        }
      }
      throw error;
    }
  }

  @Post('select-tenant')
  @HttpCode(HttpStatus.OK)
  selectTenant(@Body() dto: SelectTenantDto): Promise<AuthResponse> {
    return this.authService.selectTenant(dto);
  }

  @Post('switch-tenant')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  switchTenant(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SwitchTenantDto,
  ): Promise<AuthTokens> {
    return this.authService.switchTenant(user, dto);
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  refresh(@Body() dto: RefreshTokenDto): Promise<RefreshResponse | AuthTokens> {
    return this.authService.refreshTokens(
      dto.refreshToken,
      dto.targetTenantId ?? undefined,
    );
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  getProfile(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.getProfile(user.userId, user.tenantId);
  }

  @Get('me/permissions')
  @UseGuards(JwtAuthGuard)
  getUserPermissions(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<UserPermissionsResponse> {
    return this.authService.getUserPermissions(user);
  }

  /**
   * D23a — change the own password (current + new). Revokes every refresh
   * token issued before and returns fresh tokens for THIS session only.
   */
  @Post('password/change')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async changePassword(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ChangePasswordDto,
  ): Promise<AuthTokens> {
    await this.passwordService.changePassword(
      user.userId,
      dto.currentPassword,
      dto.newPassword,
    );
    return this.authService.reissueSession(user);
  }

  /** D23b — always 202 with the same body (no user enumeration). */
  @Post('password/forgot')
  @HttpCode(HttpStatus.ACCEPTED)
  @LoginRateLimit('password-forgot')
  @UseGuards(LoginRateLimitGuard)
  async forgotPassword(
    @Body() dto: ForgotPasswordDto,
  ): Promise<typeof PASSWORD_FORGOT_ACCEPTED> {
    await this.passwordService.requestReset(dto.email);
    return PASSWORD_FORGOT_ACCEPTED;
  }

  /** D23b — consume a reset link token (30 min, single use). */
  @Post('password/reset')
  @HttpCode(HttpStatus.NO_CONTENT)
  @LoginRateLimit('password-reset')
  @UseGuards(LoginRateLimitGuard)
  async resetPassword(@Body() dto: ResetPasswordDto): Promise<void> {
    await this.passwordService.resetPassword(dto.token, dto.newPassword);
  }

  @Post('logout')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async logout(@CurrentUser() user: AuthenticatedUser) {
    await this.authService.logout(user.userId);
    return { message: 'Logged out successfully' };
  }
}
