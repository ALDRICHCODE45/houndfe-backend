/**
 * shipping-support-policy / T5 (S6; contract §10.1) — staff review of bot
 * `SHIPPING_CHARGE` decisions (docs/frontend-handoff/42-shipping-charge-decisions.md).
 *
 *   GET  /shipping-charge-decisions?status=PENDING|RESOLVED&page&limit
 *        PENDING oldest customer message first; RESOLVED newest first.
 *   GET  /shipping-charge-decisions/:id
 *   POST /shipping-charge-decisions/:id/resolve
 *        APPROVE_SHIPPING_CHARGE {customerChargeCents | supportCents}
 *        (re-priced now; CARRIER_ONLY takes the cheapest carrier at this
 *        instant; 0 ≤ charge ≤ cost; signs a real bot quote) |
 *        REJECT_SHIPPING_CHARGE. 200 on first resolve and on an exact replay.
 *
 * Same permission as the DELIVERY_ZONE resolution (`validate:DeliveryZone`;
 * `manage:DeliveryZone` / `manage:all` pass through the CASL wildcard), same
 * guard chain. Errors in the shipping envelope `{statusCode, error, message,
 * ...details}` (as the POS shipping routes).
 *
 * Not yet in the unified chatbot-requests inbox (follow-up T5b).
 */
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { parseShippingChargeResolveRequest } from '../domain/shipping-charge-resolve.request';
import {
  SHIPPING_CHARGE_REPOSITORY,
  ShippingChargeError,
  type IShippingChargeRepository,
  type ShippingChargeRequestRecord,
} from '../domain/shipping-charge.repository';
import {
  toShippingChargeDecisionResponse,
  type ShippingChargeDecisionResponse,
} from './dto/shipping-charge-decision.response';
import { toShippingChargeHttpError } from './shipping-charge-http-error';

type RequestWithUser = Request & { user?: AuthenticatedUser };

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

export interface ShippingChargeDecisionListResponse {
  data: ShippingChargeDecisionResponse[];
  pagination: {
    pageIndex: number;
    pageSize: number;
    totalCount: number;
    pageCount: number;
  };
}

function positiveInt(raw: unknown, fallback: number, max: number): number {
  if (raw === undefined || raw === '') return fallback;
  const value = typeof raw === 'string' ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new InvalidArgumentError('Invalid pagination', 'VALIDATION_ERROR');
  }
  return value;
}

function userOf(request: RequestWithUser): AuthenticatedUser {
  const user = request.user;
  if (!user || typeof user.userId !== 'string' || user.userId.length === 0) {
    throw new UnauthorizedException('Authenticated user required');
  }
  return user;
}

@Controller('shipping-charge-decisions')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ShippingChargeDecisionsController {
  constructor(
    @Inject(SHIPPING_CHARGE_REPOSITORY)
    private readonly charges: IShippingChargeRepository,
    private readonly tenantPrisma: TenantPrismaService,
  ) {}

  @Get()
  @RequirePermissions(['validate', 'DeliveryZone'])
  async list(
    @Query('status') rawStatus: unknown,
    @Query('page') rawPage: unknown,
    @Query('limit') rawLimit: unknown,
  ): Promise<ShippingChargeDecisionListResponse> {
    try {
      const status =
        rawStatus === undefined || rawStatus === 'PENDING'
          ? 'PENDING'
          : rawStatus === 'RESOLVED'
            ? 'RESOLVED'
            : null;
      if (status === null) {
        throw new InvalidArgumentError('Invalid status', 'VALIDATION_ERROR');
      }
      const page = positiveInt(rawPage, 1, 1_000_000);
      const limit = positiveInt(rawLimit, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
      const result = await this.charges.list({ status, page, limit });
      const names = await this.productNames(result.items);
      const now = new Date();
      return {
        data: result.items.map((item) =>
          toShippingChargeDecisionResponse(item, names, now),
        ),
        pagination: {
          pageIndex: page - 1,
          pageSize: limit,
          totalCount: result.totalCount,
          pageCount: Math.ceil(result.totalCount / limit),
        },
      };
    } catch (error) {
      throw toShippingChargeHttpError(error);
    }
  }

  @Get(':id')
  @RequirePermissions(['validate', 'DeliveryZone'])
  async findOne(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ShippingChargeDecisionResponse> {
    try {
      const record = await this.charges.findById(id);
      if (record === null) {
        throw new ShippingChargeError(
          'NOT_FOUND',
          'Shipping charge review not found',
        );
      }
      return toShippingChargeDecisionResponse(
        record,
        await this.productNames([record]),
        new Date(),
      );
    } catch (error) {
      throw toShippingChargeHttpError(error);
    }
  }

  @Post(':id/resolve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['validate', 'DeliveryZone'])
  async resolve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() raw: unknown,
    @Req() request: RequestWithUser,
  ): Promise<ShippingChargeDecisionResponse> {
    try {
      const user = userOf(request);
      const record = await this.charges.resolve({
        id,
        request: parseShippingChargeResolveRequest(raw),
        actorUserId: user.userId,
      });
      return toShippingChargeDecisionResponse(
        record,
        await this.productNames([record]),
        new Date(),
      );
    } catch (error) {
      throw toShippingChargeHttpError(error);
    }
  }

  private async productNames(
    records: ShippingChargeRequestRecord[],
  ): Promise<Map<string, string>> {
    const ids = [
      ...new Set(records.flatMap((r) => r.items.map((i) => i.productId))),
    ];
    if (ids.length === 0) return new Map();
    const products = await this.tenantPrisma.getClient().product.findMany({
      where: { tenantId: this.tenantPrisma.getTenantId(), id: { in: ids } },
      select: { id: true, name: true },
    });
    return new Map(products.map((p) => [p.id, p.name]));
  }
}
