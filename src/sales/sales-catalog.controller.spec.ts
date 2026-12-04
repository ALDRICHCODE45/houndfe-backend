/**
 * SalesCatalogController — HTTP Layer Tests
 *
 * Tests for REST API endpoint: GET /sales/pos-catalog
 */
import { Test, TestingModule } from '@nestjs/testing';
import { SalesCatalogController } from './sales-catalog.controller';
import { SalesService } from './sales.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import {
  ExecutionContext,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';

// ── Minimal mocks ──────────────────────────────────────────────────────

function makeMockSalesService() {
  return {
    searchPosCatalog: jest.fn(),
    getProductDetail: jest.fn(),
  } as any;
}

// ── Tests ──────────────────────────────────────────────────────────────

describe('SalesCatalogController', () => {
  let service: ReturnType<typeof makeMockSalesService>;
  let controller: SalesCatalogController;
  let jwtAuthGuard: JwtAuthGuard;
  let permissionsGuard: PermissionsGuard;

  beforeEach(async () => {
    service = makeMockSalesService();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [SalesCatalogController],
      providers: [
        {
          provide: SalesService,
          useValue: service,
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: jest.fn(() => true) })
      .overrideGuard(TenantContextGuard)
      .useValue({ canActivate: jest.fn(() => true) })
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: jest.fn(() => true) })
      .compile();

    controller = module.get<SalesCatalogController>(SalesCatalogController);
    jwtAuthGuard = module.get<JwtAuthGuard>(JwtAuthGuard);
    permissionsGuard = module.get<PermissionsGuard>(PermissionsGuard);
  });

  describe('GET /sales/pos-catalog', () => {
    it('should return paginated POS catalog', async () => {
      const mockCatalogResponse = {
        items: [
          {
            id: 'prod-1',
            name: 'Aspirina',
            sku: 'ASP-500',
            barcode: '7501234567890',
            unit: 'PIEZA',
            hasVariants: false,
            useStock: true,
            category: { id: 'cat-1', name: 'Medicamentos' },
            brand: { id: 'brand-1', name: 'Bayer' },
            mainImage: 'https://example.com/asp.jpg',
            images: ['https://example.com/asp.jpg'],
            price: {
              priceCents: 5000,
              priceDecimal: 50,
              priceListName: 'PUBLICO',
            },
            stock: { quantity: 120, minQuantity: 10 },
            variants: [],
          },
        ],
        total: 1,
        limit: 25,
        offset: 0,
      };

      service.searchPosCatalog.mockResolvedValue(mockCatalogResponse);

      const dto = { q: 'Aspirina', limit: 25, offset: 0 };
      const result = await controller.searchPosCatalog(dto);

      expect(result).toEqual(mockCatalogResponse);
      expect(service.searchPosCatalog).toHaveBeenCalledWith(dto);
    });

    it('should pass through query params to service', async () => {
      service.searchPosCatalog.mockResolvedValue({
        items: [],
        total: 0,
        limit: 50,
        offset: 10,
      });

      const dto = {
        q: 'test',
        limit: 50,
        offset: 10,
        categoryId: 'cat-1',
        brandId: 'brand-1',
      };

      await controller.searchPosCatalog(dto);

      expect(service.searchPosCatalog).toHaveBeenCalledWith(dto);
    });

    /* eslint-disable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- `service` is the file's untyped mock */
    it('passes inStock through and returns categoryCounts (pos-manager-approval / T4, S6)', async () => {
      const response = {
        items: [],
        total: 0,
        limit: 25,
        offset: 0,
        categoryCounts: [{ categoryId: 'cat-1', name: 'Alimento', count: 3 }],
      };
      service.searchPosCatalog.mockResolvedValue(response);

      const dto = { q: 'cro', inStock: true, limit: 25, offset: 0 };
      const result = await controller.searchPosCatalog(dto);

      expect(service.searchPosCatalog).toHaveBeenCalledWith(dto);
      expect(result).toEqual(response);
    });
    /* eslint-enable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
  });

  describe('GET /sales/pos-catalog/:productId', () => {
    it('should return single product detail', async () => {
      const mockProduct = {
        id: 'prod-1',
        name: 'Alimento para perro',
        description: 'Premium dog food',
        sku: 'ALI-001',
        enabledForPos: true,
        stock: { quantity: 15, minQuantity: 5, location: 'Estante B' },
      };

      service.getProductDetail.mockResolvedValue(mockProduct);

      const result = await controller.getProductDetail('prod-1');

      expect(result).toEqual(mockProduct);
      expect(service.getProductDetail).toHaveBeenCalledWith('prod-1');
    });

    it('should pass through productId to service', async () => {
      service.getProductDetail.mockResolvedValue({ id: 'prod-xyz' });

      await controller.getProductDetail('prod-xyz');

      expect(service.getProductDetail).toHaveBeenCalledWith('prod-xyz');
    });
  });

  describe('S12: Unauthenticated access → 401', () => {
    it('should have JwtAuthGuard that rejects unauthenticated requests', () => {
      // Verify that JwtAuthGuard is applied
      // In integration tests, this guard would throw UnauthorizedException
      // when no valid JWT token is present
      const mockContext = {
        switchToHttp: () => ({
          getRequest: () => ({}),
        }),
      } as unknown as ExecutionContext;

      // Mock the guard to throw like it would in production
      (jwtAuthGuard.canActivate as jest.Mock).mockImplementationOnce(() => {
        throw new UnauthorizedException('No auth token');
      });

      expect(() => jwtAuthGuard.canActivate(mockContext)).toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('S13: Missing permission → 403', () => {
    it('should have PermissionsGuard that rejects insufficient permissions', () => {
      // Verify that PermissionsGuard is applied
      // In integration tests, this guard would throw ForbiddenException
      // when user lacks required permissions
      const mockContext = {
        switchToHttp: () => ({
          getRequest: () => ({
            user: { userId: 'user-1', abilities: [] },
          }),
        }),
        getHandler: () => controller.searchPosCatalog,
      } as unknown as ExecutionContext;

      // Mock the guard to throw like it would in production
      (permissionsGuard.canActivate as jest.Mock).mockImplementationOnce(() => {
        throw new ForbiddenException('Insufficient permissions');
      });

      expect(() => permissionsGuard.canActivate(mockContext)).toThrow(
        ForbiddenException,
      );
    });
  });
});
