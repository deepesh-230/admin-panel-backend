import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BecomeTarget,
  BusinessVerificationStatus,
  CategoryType,
  EnquiryStatus,
  AdminLifecycleFlag,
  CoverageFlag,
  RoleName,
} from '@prisma/client';
import { BecomeService } from '../become/become.service';
import { CreateBecomeApplicationDto } from '../become/dto/become.dto';
import { CategoriesService } from '../categories/categories.service';
import { CmsService } from '../cms/cms.service';
import { MarketplaceService } from '../marketplace/marketplace.service';
import { PaymentPlansService } from '../payments/payment-plans.service';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { PushService } from '../push/push.service';
import { StatesService } from '../states/states.service';
import { SystemSettingsService } from '../system-settings/system-settings.service';
import {
  DEFAULT_SPONSORSHIP_PLANS_HEADER,
  SYSTEM_SETTING_KEYS,
} from '../system-settings/system-setting.defaults';
import { CreatePublicEnquiryDto } from './dto/create-public-enquiry.dto';
import { CreatePublicHelpTicketDto } from './dto/create-public-help-ticket.dto';
import {
  coverageVisibilityWhere,
  eventCoverageVisibilityWhere,
} from '../common/coverage';
import { providerChatCapability } from '../common/utils/chat-capability';
import {
  CATALOG_TTL_MS,
  STATES_TTL_MS,
  catalogCache,
} from '../common/utils/ttl-cache';

@Injectable()
export class PublicService {
  constructor(
    private categories: CategoriesService,
    private states: StatesService,
    private cms: CmsService,
    private marketplace: MarketplaceService,
    private prisma: PrismaService,
    private config: ConfigService,
    private systemSettings: SystemSettingsService,
    private paymentPlans: PaymentPlansService,
    private become: BecomeService,
    private push: PushService,
    private mail: MailService,
  ) {}

  listCategories(type?: CategoryType) {
    const key = `categories:public:${type ?? 'any'}`;
    const hit =
      catalogCache.get<Awaited<ReturnType<CategoriesService['findAll']>>>(key);
    if (hit) return Promise.resolve(hit);
    return this.categories.findAll(undefined, true, type).then((rows) => {
      catalogCache.set(key, rows, CATALOG_TTL_MS);
      return rows;
    });
  }

  async listSubcategories(categoryId: string) {
    const category = await this.prisma.category.findFirst({
      where: { id: categoryId, isActive: true },
    });
    if (!category) throw new NotFoundException('Category not found');

    return this.prisma.subcategory.findMany({
      where: { categoryId, isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: {
        keywords: {
          where: { isActive: true },
          select: { term: true },
          orderBy: { term: 'asc' },
        },
      },
    });
  }

  listSubcategoriesByCategoryIds(categoryIds: string[]) {
    return this.categories.listSubcategoriesByCategoryIds(categoryIds, true);
  }

  listStates() {
    const key = 'states:public';
    const hit =
      catalogCache.get<Awaited<ReturnType<StatesService['findAll']>>>(key);
    if (hit) return Promise.resolve(hit);
    return this.states.findAll(undefined, true).then((rows) => {
      catalogCache.set(key, rows, STATES_TTL_MS);
      return rows;
    });
  }

  listFaqs() {
    return this.cms.findAll('faq', undefined, ['title', 'description'], {
      isActive: true,
    });
  }

  listBlogs() {
    return this.cms.findAll(
      'blog',
      undefined,
      ['title', 'shortDescription', 'description'],
      {
        isActive: true,
      },
    );
  }

  async getBlog(id: string) {
    const row = await this.prisma.blog.findFirst({
      where: { id, isActive: true },
    });
    if (!row) throw new NotFoundException('Blog not found');
    return row;
  }

  listHomeBanners(viewer?: { stateId?: string; city?: string }) {
    return this.prisma.homeBanner.findMany({
      where: {
        isActive: true,
        ...coverageVisibilityWhere(viewer),
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
      select: {
        id: true,
        title: true,
        image: true,
        url: true,
        sortOrder: true,
        coverageFlag: true,
        coverageStateId: true,
        coverageCity: true,
      },
    });
  }

  listJobAlerts() {
    return this.systemSettings.listPublicJobAlerts();
  }

  /** Active events visible for the viewer's coverage, optionally inside a date range. */
  listEvents(viewer?: {
    stateId?: string;
    city?: string;
    from?: string;
    to?: string;
    coverageFlag?: string;
  }) {
    const now = new Date();
    const rangeStart = parseEventDay(viewer?.from, 'start') ?? now;
    const rangeEnd = parseEventDay(viewer?.to, 'end');
    const flag = parseEventCoverageFlag(viewer?.coverageFlag);
    return this.prisma.event.findMany({
      where: {
        isActive: true,
        deletedAt: null,
        adminFlag: AdminLifecycleFlag.ACTIVE,
        ...(flag ? { coverageFlag: flag } : {}),
        AND: [
          { OR: [{ endsAt: null }, { endsAt: { gte: rangeStart } }] },
          ...(rangeEnd ? [{ startsAt: { lte: rangeEnd } }] : []),
          eventCoverageVisibilityWhere(viewer),
        ],
      },
      include: {
        coverageState: { select: { id: true, name: true, code: true } },
      },
      orderBy: { startsAt: 'asc' },
      take: 100,
    });
  }

  async getEvent(id: string) {
    const row = await this.prisma.event.findFirst({
      where: {
        id,
        isActive: true,
        deletedAt: null,
        adminFlag: AdminLifecycleFlag.ACTIVE,
      },
      include: {
        coverageState: { select: { id: true, name: true, code: true } },
      },
    });
    if (!row) throw new NotFoundException('Event not found');
    return row;
  }

  async listPaymentPlans() {
    const [plans, headerText] = await Promise.all([
      this.paymentPlans.listPublic(),
      this.systemSettings.getValue(
        SYSTEM_SETTING_KEYS.SPONSORSHIP_PLANS_HEADER,
        DEFAULT_SPONSORSHIP_PLANS_HEADER,
      ),
    ]);
    return { headerText, plans };
  }

  listUsefulLinks(viewer?: {
    search?: string;
    coverageFlag?: string;
    stateId?: string;
    city?: string;
  }) {
    const flag = parseEventCoverageFlag(viewer?.coverageFlag);
    return this.cms.findAll('usefulLink', viewer?.search, ['title', 'url'], {
      isActive: true,
      ...(flag ? { coverageFlag: flag } : {}),
    });
  }

  listSocialSettings() {
    return this.cms.findAll('socialSetting', undefined, ['name', 'code'], {
      isActive: true,
    });
  }

  async getPageBySlug(slug: string) {
    const aliases: Record<string, string[]> = {
      privacy: ['privacy', 'privacy-policy'],
      'privacy-policy': ['privacy-policy', 'privacy'],
      terms: ['terms', 'terms-and-conditions'],
      'terms-and-conditions': ['terms-and-conditions', 'terms'],
      about: ['about', 'about-us'],
      'about-us': ['about-us', 'about'],
    };
    const candidates = aliases[slug] || [slug];

    for (const candidate of candidates) {
      const page = await this.prisma.cmsPage.findFirst({
        where: { slug: candidate, isActive: true },
      });
      if (page) return page;
    }

    throw new NotFoundException('Page not found');
  }

  getContact() {
    return {
      address: this.config.get<string>('CONTACT_ADDRESS') || '',
      phone: this.config.get<string>('CONTACT_PHONE') || '',
      email: this.config.get<string>('CONTACT_EMAIL') || '',
      logo: this.config.get<string>('CONTACT_LOGO_URL') || '',
    };
  }

  listMarketplaceProducts(query?: {
    search?: string;
    condition?: string;
    minPrice?: number;
    maxPrice?: number;
    latitude?: number;
    longitude?: number;
    radius?: number;
    listingIntent?: string;
    stateId?: string;
    city?: string;
    coverageFlag?: string;
  }) {
    return this.marketplace.listPublic(query || {});
  }

  getMarketplaceProduct(id: string) {
    return this.marketplace.findPublic(id);
  }

  async createEnquiry(dto: CreatePublicEnquiryDto) {
    const last = await this.prisma.enquiry.findFirst({
      orderBy: { sNo: 'desc' },
    });
    const nextSNo = (last?.sNo ?? 0) + 1;
    const now = new Date();
    const date = now.toLocaleDateString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });

    let kind: string = dto.marketplaceProductId ? 'PRODUCT' : 'USER';
    let providerId: string | null = null;
    let stateId: string | null = null;
    let product = dto.product;
    let category = dto.category || 'Marketplace';
    let subCategory = dto.subCategory || 'Sale';
    let message = dto.message;
    const notifyUserIds: string[] = [];
    let adminRecipientIds: string[] = [];
    let notifyUrl: string | undefined;

    if (dto.marketplaceProductId) {
      const listing = await this.prisma.marketplaceProduct.findUnique({
        where: { id: dto.marketplaceProductId },
        select: {
          id: true,
          name: true,
          stateId: true,
          createdById: true,
          createdBy: {
            select: {
              id: true,
              isActive: true,
              stateId: true,
              role: { select: { name: true } },
            },
          },
        },
      });
      if (!listing)
        throw new NotFoundException('Marketplace product not found');

      kind = 'PRODUCT';
      product = product?.trim() || listing.name;
      // Prefer listing state, else owner's primary state — needed for STATE_ADMIN inbox.
      stateId = listing.stateId || listing.createdBy?.stateId || null;
      category = dto.category || 'Marketplace';
      subCategory = dto.subCategory || 'Sale';
      if (listing.createdById && listing.createdById !== dto.createdBy) {
        notifyUserIds.push(listing.createdById);
      }
      notifyUrl = `/menu/post-enquiries?productId=${listing.id}&kind=sale&name=${encodeURIComponent(listing.name)}`;
    }

    if (dto.providerId) {
      const provider = await this.prisma.serviceProvider.findUnique({
        where: { id: dto.providerId },
        select: {
          id: true,
          name: true,
          stateId: true,
          businessVerificationStatus: true,
          creatorAssociated: true,
          createdBy: {
            select: {
              id: true,
              isActive: true,
              role: { select: { name: true } },
            },
          },
          category: { select: { name: true } },
          admins: {
            include: {
              user: {
                select: {
                  id: true,
                  isActive: true,
                  role: { select: { name: true } },
                },
              },
            },
          },
        },
      });
      if (!provider) throw new NotFoundException('Service provider not found');

      const verified =
        provider.businessVerificationStatus ===
        BusinessVerificationStatus.VERIFIED;
      const chat = providerChatCapability(
        provider.admins.map((a) => ({
          isPrimary: a.isPrimary,
          user: {
            id: a.user.id,
            isActive: a.user.isActive,
            role: a.user.role.name,
          },
        })),
        provider.createdBy
          ? {
              id: provider.createdBy.id,
              isActive: provider.createdBy.isActive,
              role: provider.createdBy.role.name,
            }
          : null,
      );

      // The person who added a listing they are not associated with must not
      // receive its enquiries. Those go to the state/central admin inbox.
      const unassociated = provider.creatorAssociated === false;
      // Associated provider (creator/admin attached) → provider inbox. Otherwise → admin.
      const routeToProvider = !unassociated && (chat.chatEnabled || Boolean(provider.createdBy));
      providerId = provider.id;
      stateId = provider.stateId;
      kind = 'PROVIDER';
      product = product?.trim() || provider.name;
      category = dto.category || provider.category?.name || 'Provider';
      subCategory = dto.subCategory || 'Service';
      if (!routeToProvider) {
        const reason = unassociated
          ? `creator is not associated with this business: ${provider.name}`
          : `no chat-capable provider admin: ${provider.name}`;
        const note = `[Routed to central/state admin — ${reason}]`;
        message = message?.trim() ? `${message.trim()}\n\n${note}` : note;
        if (stateId) {
          const stateAdmins = await this.prisma.user.findMany({
            where: {
              isActive: true,
              stateId,
              role: { name: RoleName.STATE_ADMIN },
            },
            select: { id: true },
          });
          for (const admin of stateAdmins) {
            if (admin.id !== dto.createdBy) adminRecipientIds.push(admin.id);
          }
        }
        if (adminRecipientIds.length === 0) {
          const centralAdmins = await this.prisma.user.findMany({
            where: { isActive: true, role: { name: RoleName.ADMIN } },
            select: { id: true },
          });
          for (const admin of centralAdmins) {
            if (admin.id !== dto.createdBy) adminRecipientIds.push(admin.id);
          }
        }
        notifyUserIds.push(...adminRecipientIds);
      } else {
        if (provider.createdBy && provider.createdBy.id !== dto.createdBy) {
          notifyUserIds.push(provider.createdBy.id);
        }
        for (const admin of provider.admins) {
          if (admin.user.isActive && admin.user.id !== dto.createdBy) {
            notifyUserIds.push(admin.user.id);
          }
        }
        notifyUrl = `/menu/post-enquiries?productId=${provider.id}&kind=service&name=${encodeURIComponent(provider.name)}`;
      }
    }

    const created = await this.prisma.enquiry.create({
      data: {
        sNo: nextSNo,
        category,
        subCategory,
        product,
        name: dto.name,
        email: dto.email,
        phone: dto.phone,
        message,
        date,
        createdBy: dto.createdBy,
        kind,
        status: EnquiryStatus.NEW,
        marketplaceProductId: dto.marketplaceProductId,
        providerId,
        stateId,
      },
    });

    const asker = dto.name?.trim() || 'Someone';
    if (adminRecipientIds.length) {
      void this.emailEnquiryInbox(adminRecipientIds, asker, product);
    }
    if (notifyUserIds.length) {
      void this.push.notifyApproval(
        notifyUserIds,
        'New enquiry',
        `${asker} sent an enquiry about ${product}.`,
        { enquiryId: created.id },
        notifyUrl,
      );
    }
    return created;
  }

  /** State and central admins use the dashboard, so the enquiry is also emailed. */
  private async emailEnquiryInbox(
    userIds: string[],
    asker: string,
    product: string,
  ) {
    const users = await this.prisma.user.findMany({
      where: { id: { in: userIds }, isActive: true },
      select: { email: true },
    });
    const text = `${asker} sent an enquiry about ${product}. Open the admin dashboard to read it and update the status.`;
    for (const user of users) {
      const to = user.email?.trim();
      if (!to || to.endsWith('@deleted.local')) continue;
      void this.mail.sendNotice(to, 'New enquiry', text);
    }
  }

  createHelpTicket(dto: CreatePublicHelpTicketDto, userId?: string | null) {
    return this.cms.createHelpTicket(dto, userId);
  }

  listBecomeQuestions(target: BecomeTarget) {
    return this.become.listQuestionsPublic(target);
  }

  submitBecomeApplication(dto: CreateBecomeApplicationDto) {
    return this.become.submitApplication(dto);
  }

  listMyBecomeApplications(params: { userId?: string; email?: string }) {
    return this.become.listMine(params);
  }
}

function parseEventCoverageFlag(value?: string) {
  const flag = String(value || '')
    .trim()
    .toUpperCase();
  if (
    flag === CoverageFlag.NATIONAL ||
    flag === CoverageFlag.STATE ||
    flag === CoverageFlag.LOCAL
  ) {
    return flag;
  }
  return undefined;
}

/** Date-only values cover the whole UTC day. Invalid values are ignored. */
function parseEventDay(value: string | undefined, edge: 'start' | 'end') {
  const text = value?.trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const iso =
      edge === 'start' ? `${text}T00:00:00.000Z` : `${text}T23:59:59.999Z`;
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}
