import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { MarketplaceSaleStatus, RoleName } from '@prisma/client';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { AuthUser } from '../common/decorators/current-user.decorator';
import { Permissions } from '../common/decorators/permissions.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { CreatePublicHelpTicketDto } from '../public/dto/create-public-help-ticket.dto';
import { CmsModel, CmsService } from './cms.service';
import { BroadcastsService } from './broadcasts.service';
import { UpdateHelpTicketDto } from './dto/update-help-ticket.dto';
import { MarketplaceService } from '../marketplace/marketplace.service';

const MARKETPLACE_SALE_STATUSES = new Set<string>(
  Object.values(MarketplaceSaleStatus),
);

function resourceController(
  path: string,
  model: CmsModel,
  permission: 'cms' | 'volunteers' | 'marketplace' | 'settings',
  searchFields: string[],
  extraWhere?: (
    query: Record<string, string | undefined>,
  ) => Record<string, unknown>,
  roles: RoleName[] = [RoleName.ADMIN, RoleName.STATE_ADMIN],
  writePermission?: string,
) {
  const writePerm = writePermission ?? `${permission}.write`;

  @Controller(path)
  @Roles(...roles)
  class ResourceController {
    constructor(public readonly cms: CmsService) {}

    @Get()
    @Permissions(`${permission}.read`)
    findAll(@Query('search') search?: string, @Query('kind') kind?: string) {
      const where = extraWhere?.({ kind }) ?? {};
      return this.cms.findAll(model, search, searchFields, where);
    }

    @Get(':id')
    @Permissions(`${permission}.read`)
    findOne(@Param('id') id: string) {
      return this.cms.findOne(model, id);
    }

    @Post()
    @Permissions(writePerm)
    create(@Body() body: Record<string, unknown>) {
      const where = extraWhere?.({}) ?? {};
      return this.cms.create(model, { ...where, ...body });
    }

    @Patch(':id')
    @Permissions(writePerm)
    update(@Param('id') id: string, @Body() body: Record<string, unknown>) {
      return this.cms.update(model, id, body);
    }

    @Delete(':id')
    @Permissions(writePerm)
    remove(@Param('id') id: string) {
      return this.cms.remove(model, id);
    }
  }

  return ResourceController;
}

@Controller('faqs')
@Roles(RoleName.ADMIN, RoleName.STATE_ADMIN)
export class FaqsController {
  constructor(private readonly cms: CmsService) {}

  @Get()
  @Permissions('cms.read')
  findAll(@Query('search') search?: string) {
    return this.cms.findAll('faq', search, ['title', 'description', 'slug']);
  }

  @Get(':id')
  @Permissions('cms.read')
  findOne(@Param('id') id: string) {
    return this.cms.findOne('faq', id);
  }

  @Post()
  @Permissions('cms.write')
  create(@Body() body: Record<string, unknown>) {
    return this.cms.create('faq', body);
  }

  @Patch(':id')
  @Permissions('cms.write')
  update(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.cms.update('faq', id, body);
  }

  @Delete(':id')
  @Permissions('cms.write')
  remove(@Param('id') id: string) {
    return this.cms.remove('faq', id);
  }
}

@Controller('useful-links')
@Roles(RoleName.ADMIN, RoleName.STATE_ADMIN)
export class UsefulLinksController {
  constructor(
    private readonly cms: CmsService,
    private readonly broadcasts: BroadcastsService,
  ) {}

  @Get()
  @Permissions('cms.read')
  findAll(@Query('search') search?: string) {
    return this.cms.findAll('usefulLink', search, ['title', 'url']);
  }

  @Get(':id')
  @Permissions('cms.read')
  findOne(@Param('id') id: string) {
    return this.cms.findOne('usefulLink', id);
  }

  @Post()
  @Permissions('cms.write')
  create(@Body() body: Record<string, unknown>) {
    return this.cms.create('usefulLink', body);
  }

  @Patch(':id/broadcast')
  @Permissions('cms.write')
  broadcast(@Param('id') id: string) {
    return this.broadcasts.broadcastUsefulLink(id);
  }

  @Patch(':id')
  @Permissions('cms.write')
  update(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.cms.update('usefulLink', id, body);
  }

  @Delete(':id')
  @Permissions('cms.write')
  remove(@Param('id') id: string) {
    return this.cms.remove('usefulLink', id);
  }
}

export class SocialSettingsController extends resourceController(
  'social-settings',
  'socialSetting',
  'cms',
  ['name', 'code'],
  undefined,
  undefined,
  'settings.write',
) {}

@Controller('help-tickets')
@Roles(RoleName.ADMIN, RoleName.STATE_ADMIN)
export class HelpTicketsController {
  constructor(private readonly cms: CmsService) {}

  @Get()
  @Permissions('cms.read')
  findAll(@CurrentUser() user: AuthUser, @Query('search') search?: string) {
    return this.cms.findHelpTickets(search, user);
  }

  @Get(':id')
  @Permissions('cms.read')
  findOne(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.cms.getHelpTicket(id, user);
  }

  @Post()
  @Permissions('cms.write')
  create(@Body() dto: CreatePublicHelpTicketDto) {
    return this.cms.createHelpTicket(dto);
  }

  @Patch(':id')
  @Permissions('cms.write')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: UpdateHelpTicketDto,
  ) {
    return this.cms.updateHelpTicket(id, dto, user);
  }

  @Delete(':id')
  @Permissions('cms.write')
  remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.cms.removeHelpTicket(id, user);
  }
}

export class CmsPagesController extends resourceController(
  'pages',
  'cmsPage',
  'cms',
  ['title', 'slug', 'content'],
  undefined,
  undefined,
  'settings.write',
) {}

export class BlogsController extends resourceController(
  'blogs',
  'blog',
  'cms',
  ['title', 'shortDescription', 'description'],
) {}

@Controller('home-banners')
@Roles(RoleName.ADMIN, RoleName.STATE_ADMIN)
export class HomeBannersController {
  constructor(private readonly cms: CmsService) {}

  @Get()
  @Permissions('cms.read')
  findAll(
    @Query('search') search?: string,
    @Query('coverageFlag') coverageFlag?: string,
  ) {
    const where: Record<string, unknown> = {};
    const flag = String(coverageFlag || '')
      .trim()
      .toUpperCase();
    if (flag === 'NATIONAL' || flag === 'STATE' || flag === 'LOCAL') {
      where.coverageFlag = flag;
    }
    return this.cms.findAll(
      'homeBanner',
      search,
      ['title', 'url', 'coverageCity'],
      where,
    );
  }

  @Get(':id')
  @Permissions('cms.read')
  findOne(@Param('id') id: string) {
    return this.cms.findOne('homeBanner', id);
  }

  @Post()
  @Permissions('cms.write')
  create(@Body() body: Record<string, unknown>) {
    return this.cms.createHomeBanner(body);
  }

  @Patch(':id')
  @Permissions('cms.write')
  update(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.cms.updateHomeBanner(id, body);
  }

  @Delete(':id')
  @Permissions('cms.write')
  remove(@Param('id') id: string) {
    return this.cms.remove('homeBanner', id);
  }
}

@Controller('job-alerts')
@Roles(RoleName.ADMIN, RoleName.STATE_ADMIN)
export class JobAlertsController {
  constructor(
    private readonly cms: CmsService,
    private readonly broadcasts: BroadcastsService,
  ) {}

  @Get()
  @Permissions('cms.read')
  findAll(
    @Query('search') search?: string,
    @Query('isActive') isActive?: string,
    @Query('postFrom') postFrom?: string,
    @Query('postTo') postTo?: string,
    @Query('closeFrom') closeFrom?: string,
    @Query('closeTo') closeTo?: string,
  ) {
    const active =
      isActive === 'true' ? true : isActive === 'false' ? false : undefined;
    return this.cms.findJobAlerts({
      search,
      isActive: active,
      postFrom,
      postTo,
      closeFrom,
      closeTo,
    });
  }

  @Get(':id')
  @Permissions('cms.read')
  findOne(@Param('id') id: string) {
    return this.cms.findOne('jobAlert', id);
  }

  @Post()
  @Permissions('cms.write')
  create(@Body() body: Record<string, unknown>) {
    return this.cms.create('jobAlert', body);
  }

  @Patch(':id/broadcast')
  @Permissions('cms.write')
  broadcast(@Param('id') id: string) {
    return this.broadcasts.broadcastJobAlert(id);
  }

  @Patch(':id')
  @Permissions('cms.write')
  update(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.cms.update('jobAlert', id, body);
  }

  @Delete(':id')
  @Permissions('cms.write')
  remove(@Param('id') id: string) {
    return this.cms.remove('jobAlert', id);
  }
}

export class SuggestionsController extends resourceController(
  'suggestions',
  'suggestion',
  'cms',
  ['title', 'description', 'receivedFrom'],
) {}

export class VolunteersController extends resourceController(
  'volunteers',
  'volunteer',
  'volunteers',
  ['name', 'email', 'phone', 'location'],
  undefined,
  [RoleName.ADMIN, RoleName.STATE_ADMIN, RoleName.VOLUNTEER],
) {}

@Controller('marketplace/products')
@Roles(RoleName.ADMIN, RoleName.STATE_ADMIN)
export class MarketplaceProductsController {
  constructor(private readonly marketplace: MarketplaceService) {}

  @Get()
  @Permissions('marketplace.read')
  findAll(
    @Query('search') search?: string,
    @Query('listingIntent') listingIntent?: string,
    @Query('condition') condition?: string,
    @Query('minPrice') minPrice?: string,
    @Query('maxPrice') maxPrice?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('isActive') isActive?: string,
    @Query('approvalStatus') approvalStatus?: string,
    @Query('saleStatus') saleStatus?: string,
    @Query('coverageFlag') coverageFlag?: string,
  ) {
    const pageNum = page && Number(page) >= 1 ? Number(page) : 1;
    const limitNum = limit && Number(limit) >= 1 ? Number(limit) : 20;
    const approval =
      approvalStatus === 'PENDING' ||
      approvalStatus === 'APPROVED' ||
      approvalStatus === 'REJECTED'
        ? approvalStatus
        : undefined;
    const sale =
      saleStatus?.trim() && MARKETPLACE_SALE_STATUSES.has(saleStatus.trim())
        ? (saleStatus.trim() as MarketplaceSaleStatus)
        : undefined;
    return this.marketplace.listAdmin({
      search,
      listingIntent,
      condition,
      minPrice:
        minPrice != null && minPrice !== '' ? Number(minPrice) : undefined,
      maxPrice:
        maxPrice != null && maxPrice !== '' ? Number(maxPrice) : undefined,
      page: pageNum,
      limit: limitNum,
      isActive:
        isActive === 'true' ? true : isActive === 'false' ? false : undefined,
      approvalStatus: approval,
      saleStatus: sale,
      coverageFlag,
    });
  }

  @Get(':id')
  @Permissions('marketplace.read')
  findOne(@Param('id') id: string) {
    return this.marketplace.findAdmin(id);
  }

  @Post()
  @Permissions('marketplace.write')
  create(@Body() body: Record<string, unknown>, @CurrentUser() user: AuthUser) {
    return this.marketplace.createAdmin(
      body as Parameters<MarketplaceService['createAdmin']>[0],
      user,
    );
  }

  @Patch(':id')
  @Permissions('marketplace.write')
  update(
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
    @CurrentUser() user: AuthUser,
  ) {
    return this.marketplace.updateAdmin(id, body, user);
  }

  @Delete(':id')
  @Permissions('marketplace.write')
  remove(@Param('id') id: string) {
    return this.marketplace.removeAdmin(id);
  }
}

export class MarketplacePartiesController extends resourceController(
  'marketplace/parties',
  'marketplaceParty',
  'marketplace',
  ['name', 'email', 'phone'],
  (query) => (query.kind ? { kind: query.kind } : {}),
) {}
