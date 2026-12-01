import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PaymentPurpose, PaymentStatus, Prisma } from '@prisma/client';
import type { AuthUser } from '../common/decorators/current-user.decorator';
import {
  parseStateIds,
  resolveScopedStateIds,
} from '../common/utils/state-scope';
import { PrismaService } from '../prisma/prisma.service';
import {
  CreatePaymentDto,
  ListPaymentsQueryDto,
  UpdatePaymentDto,
} from './dto/payment.dto';
import { buildDonationReceiptPdf } from './donation-receipt';
import {
  DEFAULT_RECEIPT_TAX_NOTE,
  SYSTEM_SETTING_KEYS,
} from '../system-settings/system-setting.defaults';
import {
  addPlanDuration,
  type PaymentPlanDurationUnit,
} from './payment-plan.defaults';

const paymentListInclude = {
  user: {
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      stateId: true,
      state: { select: { id: true, name: true, code: true } },
    },
  },
  providerSponsorships: {
    select: {
      id: true,
      planId: true,
      validUntil: true,
      status: true,
      serviceProvider: { select: { id: true, name: true } },
    },
  },
} as const;

/** Full include for single-record views / mutations. */
const paymentInclude = paymentListInclude;

type PaymentRow = Prisma.PaymentGetPayload<{ include: typeof paymentInclude }>;

function addDays(d: Date, days: number) {
  const x = new Date(d);
  x.setDate(x.getDate() + days);
  return x;
}

function normalizePlanCode(planId: string | null | undefined) {
  const code = (planId || '').trim().toLowerCase();
  if (!code) return '';
  return code === 'diamond' ? 'platinum' : code;
}

@Injectable()
export class PaymentsService {
  constructor(private prisma: PrismaService) {}

  private async sponsorshipValidUntil(
    planId: string | null | undefined,
    paidAt: Date,
  ) {
    let value = 1;
    let unit: PaymentPlanDurationUnit = 'YEAR';
    if (planId?.trim()) {
      const code =
        planId.trim().toLowerCase() === 'diamond'
          ? 'platinum'
          : planId.trim().toLowerCase();
      const plan = await this.prisma.paymentPlan.findUnique({
        where: { code },
      });
      if (plan) {
        value = plan.durationValue > 0 ? plan.durationValue : 1;
        unit = plan.durationUnit === 'MONTH' ? 'MONTH' : 'YEAR';
      }
    }
    return addPlanDuration(paidAt, value, unit);
  }

  private sanitize(row: PaymentRow) {
    return {
      id: row.id,
      userId: row.userId,
      payerName: row.payerName,
      payerEmail: row.payerEmail,
      payerPhone: row.payerPhone,
      amount: Number(row.amount),
      currency: row.currency,
      status: row.status,
      purpose: row.purpose,
      planId: row.planId,
      gateway: row.gateway,
      orderId: row.orderId,
      paymentId: row.paymentId,
      referenceNo: row.referenceNo,
      notes: row.notes,
      payerNote: row.payerNote,
      donorDetails:
        row.donorDetails &&
        typeof row.donorDetails === 'object' &&
        !Array.isArray(row.donorDetails)
          ? (row.donorDetails as Record<string, unknown>)
          : null,
      serviceProviderIds: Array.isArray(row.serviceProviderIds)
        ? (row.serviceProviderIds as string[])
        : [],
      paidAt: row.paidAt,
      validUntil: row.validUntil,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      user: row.user,
      providerSponsorships:
        'providerSponsorships' in row && Array.isArray(row.providerSponsorships)
          ? row.providerSponsorships.map(
              (link: {
                id: string;
                planId: string;
                validUntil: Date;
                status: string;
                serviceProvider: { id: string; name: string } | null;
              }) => ({
                id: link.id,
                planId: link.planId,
                validUntil: link.validUntil,
                status: link.status,
                serviceProvider: link.serviceProvider,
              }),
            )
          : undefined,
    };
  }

  async findAll(query: ListPaymentsQueryDto, currentUser?: AuthUser) {
    const where: Prisma.PaymentWhereInput = {};
    const and: Prisma.PaymentWhereInput[] = [];
    const now = new Date();

    if (query.status) where.status = query.status;
    if (query.purpose) where.purpose = query.purpose;

    if (query.from || query.to) {
      const paidAt: Prisma.DateTimeFilter = {};
      if (query.from) paidAt.gte = new Date(query.from);
      if (query.to) {
        const end = new Date(query.to);
        end.setHours(23, 59, 59, 999);
        paidAt.lte = end;
      }
      where.paidAt = paidAt;
    }

    if (query.search?.trim()) {
      const q = query.search.trim();
      and.push({
        OR: [
          { payerName: { contains: q, mode: 'insensitive' } },
          { payerEmail: { contains: q, mode: 'insensitive' } },
          { payerPhone: { contains: q, mode: 'insensitive' } },
          { orderId: { contains: q, mode: 'insensitive' } },
          { paymentId: { contains: q, mode: 'insensitive' } },
          { referenceNo: { contains: q, mode: 'insensitive' } },
          { planId: { contains: q, mode: 'insensitive' } },
          { notes: { contains: q, mode: 'insensitive' } },
          { payerNote: { contains: q, mode: 'insensitive' } },
        ],
      });
    }

    const planCode = normalizePlanCode(query.planId);
    if (planCode) {
      if (planCode === 'platinum') {
        and.push({
          OR: [
            { planId: { equals: 'platinum', mode: 'insensitive' } },
            { planId: { equals: 'diamond', mode: 'insensitive' } },
          ],
        });
      } else {
        where.planId = { equals: planCode, mode: 'insensitive' };
      }
    }

    const stateIds = currentUser
      ? resolveScopedStateIds(currentUser, query.stateId)
      : parseStateIds(query.stateId);
    if (stateIds?.length) {
      where.user = { stateId: { in: stateIds } };
    }

    if (query.validity === 'active') {
      and.push({
        OR: [
          { validUntil: { gte: now } },
          { validUntil: null, paidAt: { gte: addDays(now, -365) } },
        ],
      });
    } else if (query.validity === 'inactive') {
      where.validUntil = { lt: now };
    }

    if (and.length) where.AND = and;

    const page = query.page || 1;
    const limit = Math.min(query.limit || 20, 100);
    const skip = (page - 1) * limit;

    const [total, rows] = await Promise.all([
      this.prisma.payment.count({ where }),
      this.prisma.payment.findMany({
        where,
        include: paymentListInclude,
        orderBy: [{ createdAt: 'desc' }],
        skip,
        take: limit,
      }),
    ]);

    return {
      items: rows.map((row) => this.sanitize(row)),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 0,
      },
    };
  }

  async getSummary() {
    const [successAgg, pending, failed, refunded] = await Promise.all([
      this.prisma.payment.aggregate({
        where: { status: PaymentStatus.SUCCESS },
        _sum: { amount: true },
        _count: true,
      }),
      this.prisma.payment.count({ where: { status: PaymentStatus.PENDING } }),
      this.prisma.payment.count({ where: { status: PaymentStatus.FAILED } }),
      this.prisma.payment.count({ where: { status: PaymentStatus.REFUNDED } }),
    ]);

    return {
      successCount: successAgg._count,
      successAmount: Number(successAgg._sum.amount ?? 0),
      pendingCount: pending,
      failedCount: failed,
      refundedCount: refunded,
    };
  }

  async findOne(id: string) {
    const row = await this.prisma.payment.findUnique({
      where: { id },
      include: paymentInclude,
    });
    if (!row) throw new NotFoundException('Payment not found');
    return this.sanitize(row);
  }

  async create(dto: CreatePaymentDto) {
    if (dto.paymentId) {
      const existing = await this.prisma.payment.findUnique({
        where: { paymentId: dto.paymentId },
      });
      if (existing) {
        throw new ConflictException('Payment ID already exists');
      }
    }

    const status = dto.status ?? PaymentStatus.PENDING;
    const paidAt =
      dto.paidAt !== undefined
        ? new Date(dto.paidAt)
        : status === PaymentStatus.SUCCESS
          ? new Date()
          : undefined;
    const purpose = dto.purpose ?? PaymentPurpose.OTHER;
    const validUntil =
      status === PaymentStatus.SUCCESS &&
      purpose === PaymentPurpose.SPONSORSHIP &&
      paidAt
        ? await this.sponsorshipValidUntil(dto.planId, paidAt)
        : undefined;

    try {
      const row = await this.prisma.payment.create({
        data: {
          userId: dto.userId,
          payerName: dto.payerName,
          payerEmail: dto.payerEmail,
          payerPhone: dto.payerPhone,
          amount: dto.amount,
          currency: dto.currency ?? 'INR',
          status,
          purpose,
          planId: dto.planId,
          gateway: dto.gateway,
          orderId: dto.orderId,
          paymentId: dto.paymentId,
          referenceNo: dto.referenceNo,
          notes: dto.notes,
          payerNote: dto.payerNote,
          paidAt,
          validUntil,
        },
        include: paymentInclude,
      });
      return this.sanitize(row);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('Payment ID already exists');
      }
      throw error;
    }
  }

  async update(id: string, dto: UpdatePaymentDto) {
    await this.findOne(id);

    if (dto.paymentId) {
      const clash = await this.prisma.payment.findFirst({
        where: { paymentId: dto.paymentId, NOT: { id } },
      });
      if (clash) throw new ConflictException('Payment ID already exists');
    }

    const nextStatus = dto.status;
    let paidAt: Date | null | undefined = undefined;
    let validUntil: Date | null | undefined = undefined;
    const current = await this.prisma.payment.findUnique({ where: { id } });
    if (dto.paidAt !== undefined) {
      paidAt = dto.paidAt ? new Date(dto.paidAt) : null;
    } else if (nextStatus === PaymentStatus.SUCCESS) {
      if (current && !current.paidAt) paidAt = new Date();
    } else if (
      nextStatus === PaymentStatus.PENDING ||
      nextStatus === PaymentStatus.FAILED ||
      nextStatus === PaymentStatus.CANCELLED
    ) {
      paidAt = null;
      validUntil = null;
    }

    const effectivePurpose = dto.purpose ?? current?.purpose;
    const effectivePaidAt = paidAt === undefined ? current?.paidAt : paidAt;
    const effectivePlanId =
      dto.planId !== undefined ? dto.planId : current?.planId;
    if (
      (nextStatus === PaymentStatus.SUCCESS ||
        current?.status === PaymentStatus.SUCCESS) &&
      effectivePurpose === PaymentPurpose.SPONSORSHIP &&
      effectivePaidAt &&
      !current?.validUntil
    ) {
      validUntil = await this.sponsorshipValidUntil(
        effectivePlanId,
        new Date(effectivePaidAt),
      );
    }

    try {
      const row = await this.prisma.payment.update({
        where: { id },
        data: {
          ...(dto.userId !== undefined && { userId: dto.userId }),
          ...(dto.payerName !== undefined && { payerName: dto.payerName }),
          ...(dto.payerEmail !== undefined && { payerEmail: dto.payerEmail }),
          ...(dto.payerPhone !== undefined && { payerPhone: dto.payerPhone }),
          ...(dto.amount !== undefined && { amount: dto.amount }),
          ...(dto.currency !== undefined && { currency: dto.currency }),
          ...(dto.status !== undefined && { status: dto.status }),
          ...(dto.purpose !== undefined && { purpose: dto.purpose }),
          ...(dto.planId !== undefined && { planId: dto.planId }),
          ...(dto.gateway !== undefined && { gateway: dto.gateway }),
          ...(dto.orderId !== undefined && { orderId: dto.orderId }),
          ...(dto.paymentId !== undefined && { paymentId: dto.paymentId }),
          ...(dto.referenceNo !== undefined && {
            referenceNo: dto.referenceNo,
          }),
          ...(dto.notes !== undefined && { notes: dto.notes }),
          ...(dto.payerNote !== undefined && { payerNote: dto.payerNote }),
          ...(paidAt !== undefined && { paidAt }),
          ...(validUntil !== undefined && { validUntil }),
        },
        include: paymentInclude,
      });
      return this.sanitize(row);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('Payment ID already exists');
      }
      throw error;
    }
  }

  async remove(id: string) {
    await this.findOne(id);
    await this.prisma.payment.delete({ where: { id } });
    return { id, deleted: true };
  }

  async listDonationsForUser(userId: string) {
    const rows = await this.prisma.payment.findMany({
      where: { userId, purpose: PaymentPurpose.DONATION },
      orderBy: [{ createdAt: 'desc' }],
      take: 100,
    });
    return rows.map((row) => {
      const details =
        row.donorDetails &&
        typeof row.donorDetails === 'object' &&
        !Array.isArray(row.donorDetails)
          ? (row.donorDetails as Record<string, unknown>)
          : null;
      return {
        id: row.id,
        amount: Number(row.amount),
        currency: row.currency,
        status: row.status,
        paidAt: row.paidAt,
        createdAt: row.createdAt,
        city: typeof details?.city === 'string' ? details.city : null,
        state: typeof details?.state === 'string' ? details.state : null,
        needReceipt: details?.needReceipt === true,
      };
    });
  }

  async donationForUser(userId: string, id: string) {
    const row = await this.prisma.payment.findFirst({
      where: { id, userId, purpose: PaymentPurpose.DONATION },
    });
    if (!row) throw new NotFoundException('Donation not found');
    const details = row.donorDetails;
    const field = (key: string) => {
      if (!details || typeof details !== 'object' || Array.isArray(details)) {
        return null;
      }
      const value = (details as Record<string, unknown>)[key];
      return typeof value === 'string' && value.trim() ? value : null;
    };
    return {
      id: row.id,
      amount: Number(row.amount),
      currency: row.currency,
      status: row.status,
      paidAt: row.paidAt,
      createdAt: row.createdAt,
      orderId: row.orderId,
      paymentId: row.paymentId,
      payerName: row.payerName,
      payerEmail: row.payerEmail,
      payerPhone: row.payerPhone,
      address: field('address'),
      city: field('city'),
      state: field('state'),
      pincode: field('pincode'),
      pan: field('pan'),
      needReceipt:
        !!details &&
        typeof details === 'object' &&
        !Array.isArray(details) &&
        (details as Record<string, unknown>).needReceipt === true,
    };
  }

  async donationReceiptForUser(userId: string, id: string) {
    const row = await this.prisma.payment.findFirst({
      where: {
        id,
        userId,
        purpose: PaymentPurpose.DONATION,
        status: PaymentStatus.SUCCESS,
      },
    });
    if (!row) {
      throw new NotFoundException(
        'Receipt is available after a successful donation',
      );
    }
    const taxSetting = await this.prisma.systemSetting.findUnique({
      where: { key: SYSTEM_SETTING_KEYS.RECEIPT_TAX_NOTE },
      select: { value: true },
    });
    const taxNote = taxSetting ? taxSetting.value : DEFAULT_RECEIPT_TAX_NOTE;
    const pdf = buildDonationReceiptPdf({ ...row, taxNote });
    const stamp = (row.paymentId || row.id).replace(/[^\w.-]/g, '').slice(0, 40);
    return {
      filename: `donation-receipt-${stamp}.pdf`,
      base64: pdf.toString('base64'),
    };
  }

  /**
   * Highest-tier active SUCCESS sponsorship for a user (by userId or matching payer email).
   */
  async getActiveSponsorshipForUser(userId: string) {
    const now = new Date();
    const yearAgo = addDays(now, -365);
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true },
    });
    if (!user) return null;

    const email = user.email?.trim();
    const rows = await this.prisma.payment.findMany({
      where: {
        status: PaymentStatus.SUCCESS,
        purpose: PaymentPurpose.SPONSORSHIP,
        AND: [
          {
            OR: [
              { userId: user.id },
              ...(email
                ? [
                    {
                      payerEmail: {
                        equals: email,
                        mode: 'insensitive' as const,
                      },
                    },
                  ]
                : []),
            ],
          },
          {
            OR: [
              { validUntil: { gte: now } },
              { validUntil: null, paidAt: { gte: yearAgo } },
            ],
          },
        ],
      },
      orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }],
      take: 50,
    });

    if (!rows.length) return null;

    const rank: Record<string, number> = { silver: 1, gold: 2, platinum: 3 };
    let best = rows[0];
    let bestRank = rank[normalizePlanCode(best.planId)] ?? 0;
    for (const row of rows) {
      const r = rank[normalizePlanCode(row.planId)] ?? 0;
      if (r > bestRank) {
        best = row;
        bestRank = r;
      }
    }

    const planId = normalizePlanCode(best.planId) || null;
    const paidAt = best.paidAt ?? best.createdAt;
    let validUntil = best.validUntil;
    if (!validUntil && paidAt) {
      validUntil = await this.sponsorshipValidUntil(planId, paidAt);
    }

    return {
      planId,
      amount: Number(best.amount),
      status: 'active' as const,
      paidAt,
      validUntil,
      paymentId: best.paymentId,
      orderId: best.orderId,
    };
  }
}
