import {
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { RequirePermissions } from '../auth/authorization/decorators/require-permissions.decorator';
import { PdfGenerationService } from '../pdf-generation/pdf-generation.service';
import { CustomerStatementService } from './customer-statement.service';
import {
  CustomerStatementQueryDto,
  type CustomerStatementDto,
} from './dto/customer-statement.dto';
import { toSafeFileName } from '../shared/zip';
import {
  attachmentContentDisposition,
  statementPeriodLastDay,
} from './customer-bulk-statements.naming';

/**
 * sales-history-redesign S11 (contract §8) — `GET /customers/:customerId/
 * statement/pdf?from=YYYY-MM-DD&to=YYYY-MM-DD`, permission `read:Sale`.
 *
 * Lives next to the customer monthly controller (sales data read through
 * `CustomerStatementService`, exported by `SalesModule`), but it is
 * REGISTERED in `PdfGenerationModule`: that module already imports
 * `SalesModule`, so registering it in `SalesModule` would need a forwardRef
 * module cycle. Snapshot read and render happen before any response header
 * (the seller report PDF route behaviour); unknown customer → `404
 * CUSTOMER_NOT_FOUND`, render failure → `500 PDF_GENERATION_FAILED`.
 */
@Controller('customers/:customerId/statement/pdf')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class SalesCustomerStatementController {
  constructor(
    private readonly statementService: CustomerStatementService,
    private readonly pdfGenerationService: PdfGenerationService,
  ) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['read', 'Sale'])
  @Header('Cache-Control', 'no-store')
  async statementPdf(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Query() query: CustomerStatementQueryDto,
    @Res({ passthrough: false }) res: Response,
  ): Promise<void> {
    const { statement, pdf } = await renderCustomerStatementFor(
      {
        statementService: this.statementService,
        pdfGenerationService: this.pdfGenerationService,
      },
      customerId,
      query,
    );

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': attachmentContentDisposition(
        buildCustomerStatementPdfFilename(statement.customer, query),
      ),
      'Cache-Control': 'no-store',
    });
    res.send(pdf);
  }
}

/**
 * The one "statement PDF for a customer and period" path: snapshot read
 * (`404 CUSTOMER_NOT_FOUND` for an unknown / foreign customer) then render
 * (`500 PDF_GENERATION_FAILED`). Shared by this route and the bulk statements
 * ZIP (customers-bulk-actions / T3), so every ZIP entry is what this route
 * returns for the same customer and period.
 */
export async function renderCustomerStatementPdfFor(
  deps: StatementPdfDeps,
  customerId: string,
  range: Pick<CustomerStatementQueryDto, 'from' | 'to'>,
): Promise<Buffer> {
  return (await renderCustomerStatementFor(deps, customerId, range)).pdf;
}

interface StatementPdfDeps {
  statementService: CustomerStatementService;
  pdfGenerationService: PdfGenerationService;
}

/** Same path, also returning the snapshot (the route names the file). */
export async function renderCustomerStatementFor(
  deps: StatementPdfDeps,
  customerId: string,
  range: Pick<CustomerStatementQueryDto, 'from' | 'to'>,
): Promise<{ statement: CustomerStatementDto; pdf: Buffer }> {
  const statement = await deps.statementService.getStatement(customerId, {
    from: range.from,
    to: range.to,
  });
  const pdf =
    await deps.pdfGenerationService.renderCustomerStatementPdf(statement);
  return { statement, pdf };
}

/**
 * audit CLIENTES-15 — `Estado de cuenta - <customer name> - <from> al <last
 * included day>.pdf`: the customer's name (sanitized for file names; nothing
 * usable → `cliente-<first 8 chars of the id>`, like the ZIP entries) and the
 * period the screen shows («1 – 31 dic»), never the exclusive `to` bound.
 * Dates are re-sanitized; the header goes through
 * `attachmentContentDisposition` (ASCII fallback + RFC 5987).
 */
export function buildCustomerStatementPdfFilename(
  customer: { id: string; name: string },
  query: Pick<CustomerStatementQueryDto, 'from' | 'to'>,
): string {
  const name = toSafeFileName(customer.name, {
    fallback: `cliente-${customer.id.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 8)}`,
    extension: '',
    maxLength: 80,
  });
  const from = query.from.replace(/[^0-9-]/g, '').replace(/^-+|-+$/g, '');
  return `Estado de cuenta - ${name} - ${from} al ${statementPeriodLastDay(query.to)}.pdf`;
}
