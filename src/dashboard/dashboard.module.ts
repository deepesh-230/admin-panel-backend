import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { CmsModule } from '../cms/cms.module';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';

@Module({
  imports: [PrismaModule, CmsModule],
  controllers: [DashboardController],
  providers: [DashboardService],
})
export class DashboardModule {}
