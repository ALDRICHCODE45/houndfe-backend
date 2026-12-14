/**
 * linked-customers / T6 — `DELETE /customers/:id/link` (doc 76 §5.5), in
 * its own module so CustomerLinksModule stays untouched. `AuthModule`
 * provides the JWT / permission guards; `PrismaService` comes from the
 * global `DatabaseModule`.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { CustomerUnlinkController } from './customer-unlink.controller';
import { CustomerUnlinkStore } from './customer-unlink.store';
import { CustomerUnlinker } from './customer-unlinker';

@Module({
  imports: [AuthModule],
  controllers: [CustomerUnlinkController],
  providers: [CustomerUnlinkStore, CustomerUnlinker],
})
export class CustomerLinkUnlinkModule {}
