/**
 * global-search T3 (S9) — Ctrl K recents (`/me/search-recents`). Persists
 * through the tenant Prisma client (global `DatabaseModule`); `AuthModule`
 * supplies the guards and `CaslAbilityFactory`.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { SearchRecentsService } from './application/search-recents.service';
import { SearchRecentsRepository } from './infrastructure/search-recents.repository';
import { SearchRecentsController } from './presentation/search-recents.controller';

@Module({
  imports: [AuthModule],
  controllers: [SearchRecentsController],
  providers: [SearchRecentsService, SearchRecentsRepository],
})
export class SearchRecentsModule {}
