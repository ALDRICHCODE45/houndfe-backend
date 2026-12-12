/**
 * linked-customers / T13b (S6, doc 76 §9.8) — the inter-branch store credit
 * account routes (balances, movements, settlements). `BranchAuthority`
 * comes from `ProductLinksModule` (per-sucursal keys), `AuthModule` provides
 * the JWT / permission guards; `PrismaService` is global.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ProductLinksModule } from '../product-links/product-links.module';
import { InterBranchController } from './inter-branch.controller';
import { InterBranchStoreCreditService } from './inter-branch.service';
import { InterBranchStore } from './inter-branch.store';

@Module({
  imports: [AuthModule, ProductLinksModule],
  controllers: [InterBranchController],
  providers: [InterBranchStore, InterBranchStoreCreditService],
})
export class InterBranchModule {}
