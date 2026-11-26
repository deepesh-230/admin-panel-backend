import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { AdminLifecycleFlag, CoverageFlag, RoleName } from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import { sanitizeCoverage } from '../common/coverage';
import {
  CurrentUser,
  type AuthUser,
} from '../common/decorators/current-user.decorator';
import { Permissions } from '../common/decorators/permissions.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { BroadcastsService } from '../cms/broadcasts.service';
import { DashboardService } from './dashboard.service';

class SetFlagDto {
  @IsIn(['enquiry', 'suggestion', 'jobAlert', 'event', 'marketplaceProduct'])
  entity!:
    'enquiry' | 'suggestion' | 'jobAlert' | 'event' | 'marketplaceProduct';

  @IsUUID()
  id!: string;

  @IsEnum(AdminLifecycleFlag)
  flag!: AdminLifecycleFlag;
}

class CreateEventDto {
  @IsString()
  title!: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  location?: string;

  @IsString()
  startsAt!: string;

  @IsOptional()
  @IsString()
  endsAt?: string;

  @IsOptional()
  @IsString()
  registrationLink?: string;

  @IsOptional()
  @IsString()
  contactInfo?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsString()
  coverageFlag?: string;

  @IsOptional()
  @IsString()
  coverageStateId?: string | null;

  @IsOptional()
  @IsString()
  coverageCity?: string | null;

  @IsOptional()
  @IsBoolean()
  notifyUsers?: boolean;
}

class UpdateEventDto {
  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  location?: string;

  @IsOptional()
  @IsString()
  startsAt?: string;

  @IsOptional()
  @IsString()
  endsAt?: string | null;

  @IsOptional()
  @IsString()
  registrationLink?: string | null;

  @IsOptional()
  @IsString()
  contactInfo?: string | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsEnum(AdminLifecycleFlag)
  adminFlag?: AdminLifecycleFlag;

  @IsOptional()
  @IsString()
  coverageFlag?: string;

  @IsOptional()
  @IsString()
  coverageStateId?: string | null;

  @IsOptional()
  @IsString()
  coverageCity?: string | null;

  @IsOptional()
  @IsBoolean()
  notifyUsers?: boolean;
}

@Controller('dashboard')
@Roles(RoleName.ADMIN, RoleName.STATE_ADMIN)
@Permissions('dashboard.read')
export class DashboardController {
  constructor(
    private readonly dashboardService: DashboardService,
    private readonly prisma: PrismaService,
    private readonly broadcasts: BroadcastsService,
  ) {}

  private eventInclude = {
    coverageState: { select: { id: true, name: true, code: true } },
  } as const;

  private async buildEventCoverage(input: {
    coverageFlag?: string | null;
    coverageStateId?: string | null;
    coverageCity?: string | null;
  }) {
    let coverage;
    try {
      coverage = sanitizeCoverage(input);
    } catch (e) {
      throw new BadRequestException(
        e instanceof Error ? e.message : 'Invalid coverage',
      );
    }
    if (coverage.coverageStateId) {
      const state = await this.prisma.state.findUnique({
        where: { id: coverage.coverageStateId },
      });
      if (!state) throw new BadRequestException('Coverage state not found');
    }
    return coverage;
  }

  @Get('stats')
  getStats(
    @CurrentUser() user: AuthUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.dashboardService.getStats(user, { from, to });
  }

  @Post('purge-deleted')
  @Roles(RoleName.ADMIN)
  purgeDeleted() {
    return this.dashboardService.purgeDeleted(60);
  }

  @Patch('flag')
  @Roles(RoleName.ADMIN, RoleName.STATE_ADMIN)
  async setFlag(@Body() dto: SetFlagDto) {
    const deletedAt =
      dto.flag === AdminLifecycleFlag.DELETE ? new Date() : null;
    const data = { adminFlag: dto.flag, deletedAt };

    switch (dto.entity) {
      case 'enquiry':
        return this.prisma.enquiry.update({ where: { id: dto.id }, data });
      case 'suggestion':
        return this.prisma.suggestion.update({ where: { id: dto.id }, data });
      case 'jobAlert':
        return this.prisma.jobAlert.update({ where: { id: dto.id }, data });
      case 'event':
        return this.prisma.event.update({
          where: { id: dto.id },
          data: this.eventFlagData(dto.flag),
        });
      case 'marketplaceProduct':
        return this.prisma.marketplaceProduct.update({
          where: { id: dto.id },
          data,
        });
      default:
        return { ok: false };
    }
  }

  @Get('events')
  @Roles(RoleName.ADMIN, RoleName.STATE_ADMIN, RoleName.SERVICE_PROVIDER_ADMIN)
  @Permissions('events.read')
  listEvents(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('coverageFlag') coverageFlag?: string,
  ) {
    const parseDayStart = (value?: string) => {
      if (!value?.trim()) return undefined;
      const d = new Date(value.trim());
      if (Number.isNaN(d.getTime())) return undefined;
      if (/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) d.setHours(0, 0, 0, 0);
      return d;
    };
    const parseDayEnd = (value?: string) => {
      if (!value?.trim()) return undefined;
      const d = new Date(value.trim());
      if (Number.isNaN(d.getTime())) return undefined;
      if (/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) d.setHours(23, 59, 59, 999);
      return d;
    };
    const startBound = parseDayStart(from);
    const endBound = parseDayEnd(to);
    const flag = String(coverageFlag || '')
      .trim()
      .toUpperCase();
    const coverageWhere =
      flag === CoverageFlag.NATIONAL ||
      flag === CoverageFlag.STATE ||
      flag === CoverageFlag.LOCAL
        ? { coverageFlag: flag as CoverageFlag }
        : {};
    return this.prisma.event.findMany({
      where: {
        ...(endBound ? { startsAt: { lte: endBound } } : {}),
        ...(startBound
          ? { OR: [{ endsAt: null }, { endsAt: { gte: startBound } }] }
          : {}),
        ...coverageWhere,
      },
      include: this.eventInclude,
      orderBy: { startsAt: 'asc' },
    });
  }

  @Post('events')
  @Roles(RoleName.ADMIN, RoleName.STATE_ADMIN, RoleName.SERVICE_PROVIDER_ADMIN)
  @Permissions('events.write')
  async createEvent(@Body() dto: CreateEventDto) {
    const coverage = await this.buildEventCoverage({
      coverageFlag: dto.coverageFlag,
      coverageStateId: dto.coverageStateId,
      coverageCity: dto.coverageCity,
    });
    const event = await this.prisma.event.create({
      data: {
        title: dto.title.trim(),
        description: dto.description?.trim() || null,
        location: dto.location?.trim() || null,
        startsAt: new Date(dto.startsAt),
        endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
        registrationLink: dto.registrationLink?.trim() || null,
        contactInfo: dto.contactInfo?.trim() || null,
        isActive: dto.isActive ?? true,
        ...coverage,
      },
      include: this.eventInclude,
    });

    if (dto.notifyUsers !== false && event.isActive) {
      try {
        await this.broadcasts.broadcastEvent(event.id);
      } catch (e) {
        // Broadcast errors are logged but don't prevent event creation
      }
    }

    return event;
  }

  @Post('events/:id/broadcast')
  @Roles(RoleName.ADMIN, RoleName.STATE_ADMIN, RoleName.SERVICE_PROVIDER_ADMIN)
  @Permissions('events.write')
  async broadcastEvent(@Param('id') id: string) {
    return this.broadcasts.broadcastEvent(id);
  }

  @Patch('events/:id')
  @Roles(RoleName.ADMIN, RoleName.STATE_ADMIN, RoleName.SERVICE_PROVIDER_ADMIN)
  @Permissions('events.write')
  async updateEvent(@Param('id') id: string, @Body() dto: UpdateEventDto) {
    const existing = await this.prisma.event.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Event not found');
    const coverage = await this.buildEventCoverage({
      coverageFlag:
        dto.coverageFlag !== undefined
          ? dto.coverageFlag
          : existing.coverageFlag,
      coverageStateId:
        dto.coverageStateId !== undefined
          ? dto.coverageStateId
          : existing.coverageStateId,
      coverageCity:
        dto.coverageCity !== undefined
          ? dto.coverageCity
          : existing.coverageCity,
    });
    return this.prisma.event.update({
      where: { id },
      data: {
        ...(dto.title !== undefined && { title: dto.title.trim() }),
        ...(dto.description !== undefined && {
          description: dto.description?.trim() || null,
        }),
        ...(dto.location !== undefined && {
          location: dto.location?.trim() || null,
        }),
        ...(dto.startsAt !== undefined && { startsAt: new Date(dto.startsAt) }),
        ...(dto.endsAt !== undefined && {
          endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
        }),
        ...(dto.registrationLink !== undefined && {
          registrationLink: dto.registrationLink?.trim() || null,
        }),
        ...(dto.contactInfo !== undefined && {
          contactInfo: dto.contactInfo?.trim() || null,
        }),
        ...(dto.isActive !== undefined &&
          dto.adminFlag === undefined && { isActive: dto.isActive }),
        ...(dto.adminFlag !== undefined && this.eventFlagData(dto.adminFlag)),
        ...coverage,
      },
      include: this.eventInclude,
    });
  }

  @Delete('events/:id')
  @Roles(RoleName.ADMIN, RoleName.STATE_ADMIN, RoleName.SERVICE_PROVIDER_ADMIN)
  @Permissions('events.write')
  async removeEvent(@Param('id') id: string) {
    await this.prisma.event.delete({ where: { id } });
    return { id, deleted: true };
  }

  /** Delete flag starts the 60-day purge clock. Inactive hides the event now. */
  private eventFlagData(flag: AdminLifecycleFlag) {
    if (flag === AdminLifecycleFlag.DELETE) {
      return {
        adminFlag: flag,
        deletedAt: new Date(),
        isActive: false,
      };
    }
    if (flag === AdminLifecycleFlag.READ) {
      return {
        adminFlag: flag,
        deletedAt: null,
        isActive: false,
      };
    }
    return {
      adminFlag: AdminLifecycleFlag.ACTIVE,
      deletedAt: null,
      isActive: true,
    };
  }
}
