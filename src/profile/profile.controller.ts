import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { RoleName } from '@prisma/client';
import {
  CurrentUser,
  type AuthUser,
} from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { BroadcastsService } from '../cms/broadcasts.service';
import {
  CreateMarketplaceProductDto,
  UpdateMarketplaceProductDto,
} from './dto/create-marketplace-product.dto';
import { RegisterDeviceTokenDto } from './dto/device-token.dto';
import { NotifyChatDto } from './dto/notify-chat.dto';
import {
  CreateMyServiceProviderDto,
  UpdateMyServiceProviderDto,
} from './dto/my-service-provider.dto';
import { SubmitBusinessVerificationDto } from './dto/submit-business-verification.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { SetEnquiryStatusDto } from '../enquiries/dto/enquiry.dto';
import { EnquiriesService } from '../enquiries/enquiries.service';
import { MarketplaceService } from '../marketplace/marketplace.service';
import { PaymentsService } from '../payments/payments.service';
import { PushService } from '../push/push.service';
import { ServiceProvidersService } from '../service-providers/service-providers.service';
import { PrismaService } from '../prisma/prisma.service';
import { CmsService } from '../cms/cms.service';
import { CreateHelpTicketMessageDto } from '../cms/dto/create-help-ticket-message.dto';
import { CreatePublicHelpTicketDto } from '../public/dto/create-public-help-ticket.dto';
import {
  assertCategoryIds,
  assertSubcategoryIds,
  resolvePlaceProfileFields,
  syncUserDisabilities,
} from '../common/utils/user-profile';

@Controller('profile')
@Roles(
  RoleName.END_USER,
  RoleName.ADMIN,
  RoleName.STATE_ADMIN,
  RoleName.VOLUNTEER,
  RoleName.SERVICE_PROVIDER_ADMIN,
)
export class ProfileController {
  constructor(
    private readonly marketplace: MarketplaceService,
    private readonly enquiries: EnquiriesService,
    private readonly serviceProviders: ServiceProvidersService,
    private readonly payments: PaymentsService,
    private readonly prisma: PrismaService,
    private readonly broadcasts: BroadcastsService,
    private readonly push: PushService,
    private readonly cms: CmsService,
  ) {}

  @Get('donations')
  @Roles(
    RoleName.END_USER,
    RoleName.VOLUNTEER,
    RoleName.SERVICE_PROVIDER_ADMIN,
    RoleName.ADMIN,
  )
  listMyDonations(@CurrentUser() user: AuthUser) {
    return this.payments.listDonationsForUser(user.id);
  }

  @Get('donations/:id')
  @Roles(
    RoleName.END_USER,
    RoleName.VOLUNTEER,
    RoleName.SERVICE_PROVIDER_ADMIN,
    RoleName.ADMIN,
  )
  getMyDonation(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.payments.donationForUser(user.id, id);
  }

  @Get('donations/:id/receipt')
  @Roles(
    RoleName.END_USER,
    RoleName.VOLUNTEER,
    RoleName.SERVICE_PROVIDER_ADMIN,
    RoleName.ADMIN,
  )
  donationReceipt(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.payments.donationReceiptForUser(user.id, id);
  }

  @Get('sponsorship')
  @Roles(
    RoleName.END_USER,
    RoleName.VOLUNTEER,
    RoleName.SERVICE_PROVIDER_ADMIN,
    RoleName.ADMIN,
  )
  getSponsorship(@CurrentUser() user: AuthUser) {
    return this.payments.getActiveSponsorshipForUser(user.id);
  }

  @Patch()
  @Roles(RoleName.END_USER, RoleName.VOLUNTEER, RoleName.SERVICE_PROVIDER_ADMIN)
  async updateProfile(
    @CurrentUser() user: AuthUser,
    @Body() dto: UpdateProfileDto,
  ) {
    const place = await resolvePlaceProfileFields(this.prisma, {
      location: dto.location,
      city: dto.city,
      latitude: dto.latitude,
      longitude: dto.longitude,
      pincode: dto.pincode,
      stateId: dto.stateId,
      stateName: dto.stateName,
    });
    const disabilityIds =
      dto.disabilitySubcategoryIds !== undefined
        ? await assertSubcategoryIds(this.prisma, dto.disabilitySubcategoryIds)
        : undefined;
    const categoryIds =
      dto.disabilityCategoryIds !== undefined
        ? await assertCategoryIds(this.prisma, dto.disabilityCategoryIds)
        : undefined;

    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.user.update({
        where: { id: user.id },
        data: {
          name: dto.name,
          phone: dto.phone,
          km: dto.km,
          ageRange: dto.ageRange === undefined ? undefined : dto.ageRange,
          ...(dto.image !== undefined ? { image: dto.image } : {}),
          ...place,
        },
        include: {
          state: { select: { id: true, name: true, code: true } },
          disabilities: {
            include: {
              subcategory: {
                select: {
                  id: true,
                  name: true,
                  categoryId: true,
                  category: { select: { id: true, name: true } },
                },
              },
            },
          },
          disabilityCategories: { select: { categoryId: true } },
        },
      });

      if (place.stateId) {
        await tx.userState.upsert({
          where: {
            userId_stateId: { userId: user.id, stateId: place.stateId },
          },
          update: { isPrimary: true },
          create: { userId: user.id, stateId: place.stateId, isPrimary: true },
        });
      }

      if (disabilityIds !== undefined || categoryIds !== undefined) {
        await syncUserDisabilities(
          tx,
          user.id,
          disabilityIds ?? [],
          categoryIds,
        );
        return tx.user.findUniqueOrThrow({
          where: { id: user.id },
          include: {
            state: { select: { id: true, name: true, code: true } },
            disabilities: {
              include: {
                subcategory: {
                  select: {
                    id: true,
                    name: true,
                    categoryId: true,
                    category: { select: { id: true, name: true } },
                  },
                },
              },
            },
            disabilityCategories: { select: { categoryId: true } },
          },
        });
      }

      return row;
    });

    const disabilities = updated.disabilities.map((d) => ({
      id: d.subcategory.id,
      name: d.subcategory.name,
      categoryId: d.subcategory.categoryId,
      categoryName: d.subcategory.category.name,
    }));
    const disabilityCategoryIds = [
      ...new Set([
        ...updated.disabilityCategories.map((row) => row.categoryId),
        ...disabilities.map((row) => row.categoryId),
      ]),
    ];

    return {
      success: true,
      message: 'Profile updated',
      data: {
        id: updated.id,
        email: updated.email,
        name: updated.name,
        phone: updated.phone,
        image: updated.image,
        location: updated.location,
        city: updated.city,
        latitude: updated.latitude,
        longitude: updated.longitude,
        digipin: updated.digipin,
        pincode: updated.pincode,
        km: updated.km,
        ageRange: updated.ageRange,
        isActive: updated.isActive,
        stateId: updated.stateId,
        state: updated.state,
        disabilities,
        disabilitySubcategoryIds: disabilities.map((d) => d.id),
        disabilityCategoryIds,
      },
    };
  }

  @Get('marketplace/products')
  myMarketplaceProducts(@CurrentUser() user: AuthUser) {
    return this.marketplace.listForUser(user.id);
  }

  @Post('marketplace/products')
  async createMarketplaceProduct(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateMarketplaceProductDto,
  ) {
    const dbUser = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: { name: true },
    });
    return this.marketplace.createForUser(user.id, dbUser?.name, dto, user.role);
  }

  @Patch('marketplace/products/:id')
  updateMarketplaceProduct(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: UpdateMarketplaceProductDto,
  ) {
    return this.marketplace.updateForUser(user.id, id, dto, user.role);
  }

  @Post('marketplace/products/:id/mark-sold')
  markMarketplaceProductSold(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
  ) {
    return this.marketplace.markSoldForUser(user.id, id);
  }

  @Delete('marketplace/products/:id')
  removeMarketplaceProduct(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
  ) {
    return this.marketplace.removeForUser(user.id, id, user.role);
  }

  @Get('enquiries')
  myEnquiries(@CurrentUser() user: AuthUser) {
    return this.enquiries.listSentByUser(user.id);
  }

  @Post('enquiries/:id/chat-init')
  initEnquiryChat(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.enquiries.ensureEnquiryChat(user.id, id);
  }

  @Get('marketplace/products/:id/enquiries')
  myProductEnquiries(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.enquiries.listForProductOwner(user.id, id);
  }

  @Patch('marketplace/products/:id/enquiries/:enquiryId')
  updateMyProductEnquiry(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('enquiryId') enquiryId: string,
    @Body() body: SetEnquiryStatusDto,
  ) {
    return this.enquiries.setStatusForProductOwner(
      user.id,
      id,
      enquiryId,
      body.status,
    );
  }

  @Get('service-providers')
  myServiceProviders(@CurrentUser() user: AuthUser) {
    return this.serviceProviders.listForUser(user.id);
  }

  @Get('service-providers/:id')
  myServiceProvider(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.serviceProviders.findOneForUser(user.id, id);
  }

  @Get('service-providers/:id/enquiries')
  myServiceProviderEnquiries(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
  ) {
    return this.serviceProviders.listEnquiriesForUser(user.id, id);
  }

  @Patch('service-providers/:id/enquiries/:enquiryId')
  updateMyServiceProviderEnquiry(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('enquiryId') enquiryId: string,
    @Body() body: SetEnquiryStatusDto,
  ) {
    return this.enquiries.setStatusForProviderOwner(
      user.id,
      id,
      enquiryId,
      body.status,
    );
  }

  @Post('service-providers')
  createMyServiceProvider(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateMyServiceProviderDto,
  ) {
    return this.serviceProviders.createForUser(user.id, dto, user.role);
  }

  @Patch('service-providers/:id')
  updateMyServiceProvider(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: UpdateMyServiceProviderDto,
  ) {
    return this.serviceProviders.updateForUser(user.id, id, dto, user.role);
  }

  @Delete('service-providers/:id')
  removeMyServiceProvider(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
  ) {
    return this.serviceProviders.removeForUser(user.id, id);
  }

  @Post('service-providers/:id/claim')
  claimServiceProvider(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: SubmitBusinessVerificationDto,
  ) {
    return this.serviceProviders.claimForUser(user.id, id, dto);
  }

  @Post('service-providers/:id/business-verification')
  submitBusinessVerification(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: SubmitBusinessVerificationDto,
  ) {
    return this.serviceProviders.submitBusinessVerificationForUser(
      user.id,
      id,
      dto,
    );
  }

  @Get('help-tickets')
  listMyHelpTickets(@CurrentUser() user: AuthUser) {
    return this.cms.listHelpTicketsForUser(user.id);
  }

  @Post('help-tickets')
  createMyHelpTicket(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreatePublicHelpTicketDto,
  ) {
    return this.cms.createHelpTicket(dto, user.id);
  }

  @Get('help-tickets/:id')
  getMyHelpTicket(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.cms.getHelpTicketForUser(id, user.id);
  }

  @Post('help-tickets/:id/messages')
  addMyHelpTicketMessage(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: CreateHelpTicketMessageDto,
  ) {
    return this.cms.addHelpTicketUserMessage(id, user.id, dto.body);
  }

  @Get('broadcasts')
  @Roles(RoleName.END_USER, RoleName.VOLUNTEER, RoleName.SERVICE_PROVIDER_ADMIN)
  listBroadcasts(@CurrentUser() user: AuthUser) {
    return this.broadcasts.listForUser(user.id);
  }

  /** Static path must be registered before `broadcasts/:id/read`. */
  @Patch('broadcasts/read-all')
  @Roles(RoleName.END_USER, RoleName.VOLUNTEER, RoleName.SERVICE_PROVIDER_ADMIN)
  markAllBroadcastsRead(@CurrentUser() user: AuthUser) {
    return this.broadcasts.markAllRead(user.id);
  }

  @Patch('broadcasts/:id/read')
  @Roles(RoleName.END_USER, RoleName.VOLUNTEER, RoleName.SERVICE_PROVIDER_ADMIN)
  markBroadcastRead(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.broadcasts.markRead(user.id, id);
  }

  @Delete('broadcasts')
  @Roles(RoleName.END_USER, RoleName.VOLUNTEER, RoleName.SERVICE_PROVIDER_ADMIN)
  clearAllBroadcasts(@CurrentUser() user: AuthUser) {
    return this.broadcasts.clearAllForUser(user.id);
  }

  @Delete('broadcasts/:id')
  @Roles(RoleName.END_USER, RoleName.VOLUNTEER, RoleName.SERVICE_PROVIDER_ADMIN)
  deleteBroadcast(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.broadcasts.removeForUser(user.id, id);
  }

  @Post('device-tokens')
  @Roles(RoleName.END_USER, RoleName.VOLUNTEER, RoleName.SERVICE_PROVIDER_ADMIN)
  registerDeviceToken(
    @CurrentUser() user: AuthUser,
    @Body() dto: RegisterDeviceTokenDto,
  ) {
    return this.push.registerToken(user.id, dto.token, dto.platform);
  }

  @Delete('device-tokens')
  @Roles(RoleName.END_USER, RoleName.VOLUNTEER, RoleName.SERVICE_PROVIDER_ADMIN)
  removeDeviceToken(
    @CurrentUser() user: AuthUser,
    @Query('token') token?: string,
  ) {
    return this.push.removeToken(user.id, token);
  }

  @Post('firebase-token')
  @Roles(RoleName.END_USER, RoleName.VOLUNTEER, RoleName.SERVICE_PROVIDER_ADMIN)
  createFirebaseToken(@CurrentUser() user: AuthUser) {
    return this.push.createCustomToken(user.id);
  }

  /** Notify the other participant that a chat message was sent (FCM). */
  @Post('chat/notify')
  @Roles(RoleName.END_USER, RoleName.VOLUNTEER, RoleName.SERVICE_PROVIDER_ADMIN)
  notifyChat(@CurrentUser() user: AuthUser, @Body() dto: NotifyChatDto) {
    if (dto.recipientId === user.id) {
      throw new BadRequestException('Cannot notify yourself');
    }
    const title = dto.title?.trim() || 'New message';
    const preview = dto.preview.trim().slice(0, 180);
    return this.push.sendToUserIds([dto.recipientId], {
      title,
      body: preview,
      data: {
        type: 'CHAT',
        conversationId: dto.conversationId,
        senderId: user.id,
      },
    });
  }
}
