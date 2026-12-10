/**
 * bot-sale-cancel / T2 (S12, owner L6; doc 74 §5.4) —
 *
 *   PATCH /sales/refunds/:refundId/deductions   update:RefundDeduction
 *
 * Replaces the applied deductions of a refund, with a reason. Its own
 * controller (three path segments never collide with `/sales/:id/...`).
 * Refund ids are cuid() values. Errors are code-only envelopes
 * (`{statusCode, error, message}`; see `RefundDeductionsService`).
 */
import {
  Body,
  Controller,
  Header,
  Param,
  Patch,
  Req,
  UseGuards,
} from '@nestjs/common';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { ParseCuidPipe } from '../../shared/pipes/parse-cuid.pipe';
import { PatchRefundDeductionsDto } from '../dto/refund-deduction.dto';
import { RefundDeductionsService } from './refund-deductions.service';
import { abilityOf, type RequestWithAbility } from './refund-request-ability';

@Controller('sales/refunds')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class RefundDeductionsController {
  constructor(private readonly refundDeductions: RefundDeductionsService) {}

  @Patch(':refundId/deductions')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['update', 'RefundDeduction'])
  patch(
    @Param('refundId', new ParseCuidPipe()) refundId: string,
    @Body() dto: PatchRefundDeductionsDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req?: RequestWithAbility,
  ) {
    return this.refundDeductions.patchDeductions({
      refundId,
      actorUserId: user.userId,
      expectedVersion: dto.expectedVersion,
      reason: dto.reason,
      deductions: dto.deductions,
      ...(dto.removedDeductions !== undefined
        ? { removedDeductions: dto.removedDeductions }
        : {}),
      ability: abilityOf(req),
    });
  }
}
