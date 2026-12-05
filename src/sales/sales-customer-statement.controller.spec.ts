/**
 * sales-history-redesign S11 — `GET /customers/:customerId/statement/pdf`
 * controller, after customers-bulk-actions / T3 extracted the shared
 * "render statement PDF for customer" path (`renderCustomerStatementPdfFor`)
 * that the bulk statements ZIP reuses. Behavior unchanged.
 */
import 'reflect-metadata';
import { PERMISSIONS_KEY } from '../auth/authorization/decorators/require-permissions.decorator';
import type { PdfGenerationService } from '../pdf-generation/pdf-generation.service';
import type { CustomerStatementService } from './customer-statement.service';
import type { CustomerStatementDto } from './dto/customer-statement.dto';
import {
  buildCustomerStatementPdfFilename,
  renderCustomerStatementPdfFor,
  SalesCustomerStatementController,
} from './sales-customer-statement.controller';

const CUSTOMER = '3f2a9c1e-0000-4000-8000-000000000001';
const range = { from: '2026-03-01', to: '2026-04-01' };

function world() {
  const statement = {
    customer: { id: CUSTOMER, name: 'Ana López' },
  } as CustomerStatementDto;
  const pdf = Buffer.from('%PDF-1.3');
  const statementService = {
    getStatement: jest.fn().mockResolvedValue(statement),
  };
  const pdfService = {
    renderCustomerStatementPdf: jest.fn().mockResolvedValue(pdf),
  };
  return {
    statement,
    pdf,
    statementService,
    pdfService,
    deps: {
      statementService: statementService as unknown as CustomerStatementService,
      pdfGenerationService: pdfService as unknown as PdfGenerationService,
    },
  };
}

describe('renderCustomerStatementPdfFor', () => {
  it('reads the statement for the customer + period, then renders it', async () => {
    const { deps, statement, pdf, statementService, pdfService } = world();
    await expect(
      renderCustomerStatementPdfFor(deps, CUSTOMER, range),
    ).resolves.toBe(pdf);
    expect(statementService.getStatement).toHaveBeenCalledWith(CUSTOMER, {
      from: range.from,
      to: range.to,
    });
    expect(pdfService.renderCustomerStatementPdf).toHaveBeenCalledWith(
      statement,
    );
  });

  it('a read failure (404) is propagated and nothing is rendered', async () => {
    const { deps, statementService, pdfService } = world();
    statementService.getStatement.mockRejectedValueOnce(new Error('404'));
    await expect(
      renderCustomerStatementPdfFor(deps, CUSTOMER, range),
    ).rejects.toThrow('404');
    expect(pdfService.renderCustomerStatementPdf).not.toHaveBeenCalled();
  });
});

describe('SalesCustomerStatementController', () => {
  it('still requires only read:Sale', () => {
    const handler = Object.getOwnPropertyDescriptor(
      SalesCustomerStatementController.prototype,
      'statementPdf',
    )?.value as object;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual([
      ['read', 'Sale'],
    ]);
  });

  it('sends the rendered PDF named after the customer and the included period (CLIENTES-15)', async () => {
    const { statementService, pdfService, pdf, statement } = world();
    const controller = new SalesCustomerStatementController(
      statementService as unknown as CustomerStatementService,
      pdfService as unknown as PdfGenerationService,
    );
    const res = { set: jest.fn(), send: jest.fn() };
    await controller.statementPdf(CUSTOMER, range, res as never);

    expect(statementService.getStatement).toHaveBeenCalledTimes(1);
    expect(pdfService.renderCustomerStatementPdf).toHaveBeenCalledWith(
      statement,
    );
    expect(res.set).toHaveBeenCalledWith({
      'Content-Type': 'application/pdf',
      'Content-Disposition':
        'attachment; filename="Estado de cuenta - Ana Lopez - 2026-03-01 al 2026-03-31.pdf"; ' +
        "filename*=UTF-8''Estado%20de%20cuenta%20-%20Ana%20L%C3%B3pez%20-%202026-03-01%20al%202026-03-31.pdf",
      'Cache-Control': 'no-store',
    });
    expect(res.send).toHaveBeenCalledWith(pdf);
  });

  it('filename: customer name (sanitized) and the last INCLUDED day, never the exclusive bound', () => {
    expect(
      buildCustomerStatementPdfFilename(
        { id: CUSTOMER, name: 'Audit Cliente 1 Auditoría' },
        { from: '2026-12-01', to: '2027-01-01' },
      ),
    ).toBe(
      'Estado de cuenta - Audit Cliente 1 Auditoría - 2026-12-01 al 2026-12-31.pdf',
    );
  });

  it('filename re-sanitizes every component; an unusable name falls back to the short id', () => {
    expect(
      buildCustomerStatementPdfFilename(
        { id: CUSTOMER, name: 'a"b/c' },
        { from: '2026-03-01\r\n', to: '2026-04-01' },
      ),
    ).toBe('Estado de cuenta - a-b-c - 2026-03-01 al 2026-03-31.pdf');
    expect(
      buildCustomerStatementPdfFilename(
        { id: CUSTOMER, name: '  \u200b ' },
        range,
      ),
    ).toBe(
      'Estado de cuenta - cliente-3f2a9c1e - 2026-03-01 al 2026-03-31.pdf',
    );
  });
});
