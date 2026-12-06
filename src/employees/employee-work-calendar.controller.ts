/**
 * audit-decisions-r2 / T6 (S8) — per-sucursal work calendar used to count
 * vacation / time-off days.
 *
 *   GET /admin/employees-work-calendar?year=2027   read:EmployeeTimeOff
 *   PUT /admin/employees-work-calendar?year=2027   update:EmployeeTimeOff
 *
 * The tenant is the caller's own (JWT / CLS); there is no tenant in the
 * path. The route lives beside `admin/employees-time-off/...` (not under
 * `admin/employees/`, where `:id` would capture it).
 *
 * Permission reuse: whoever sees time-off requests can see how their days
 * are counted; whoever approves them (`update:EmployeeTimeOff`) decides what
 * counts as a working day. No new permission (src/auth is out of scope).
 */
import {
  Body,
  Controller,
  Get,
  Header,
  ParseIntPipe,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { RequirePermissions } from '../auth/authorization/decorators/require-permissions.decorator';
import {
  WorkCalendarService,
  type WorkCalendarResponse,
} from './application/work-calendar.service';
import { UpdateWorkCalendarDto } from './dto/update-work-calendar.dto';

const yearPipe = () => new ParseIntPipe({ optional: true });

@Controller('admin/employees-work-calendar')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class EmployeeWorkCalendarController {
  constructor(private readonly workCalendar: WorkCalendarService) {}

  @Get()
  @RequirePermissions(['read', 'EmployeeTimeOff'])
  get(@Query('year', yearPipe()) year?: number): Promise<WorkCalendarResponse> {
    return this.workCalendar.get(year);
  }

  @Put()
  @RequirePermissions(['update', 'EmployeeTimeOff'])
  @Header('Cache-Control', 'no-store')
  put(
    @Body() dto: UpdateWorkCalendarDto,
    @CurrentUser() user: AuthenticatedUser,
    @Query('year', yearPipe()) year?: number,
  ): Promise<WorkCalendarResponse> {
    return this.workCalendar.put(
      {
        workingDays: dto.workingDays,
        companyRestDays: dto.companyRestDays.map((d) => ({
          date: d.date,
          name: d.name,
          recurring: d.recurring,
        })),
      },
      user.userId,
      year,
    );
  }
}
