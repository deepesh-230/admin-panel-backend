import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  ReviewStatus,
  ReviewTargetType,
} from '@prisma/client';
import type { AuthUser } from '../common/decorators/current-user.decorator';
import { PrismaService } from '../prisma/prisma.service';
import {
  CreateReviewDto,
  ListAdminReviewsQueryDto,
  ListPublicReviewsQueryDto,
  UpdateReviewDto,
} from './dto/review.dto';

@Injectable()
export class ReviewsService {
  constructor(private readonly prisma: PrismaService) {}

  private sanitize(row: {
    id: string;
    targetType: ReviewTargetType;
    marketplaceProductId: string | null;
    serviceProviderId: string | null;
    userId: string;
    displayName: string;
    rating: number;
    comment: string;
    status: ReviewStatus;
    createdAt: Date;
    updatedAt: Date;
    user?: { id: string; name: string | null; email: string } | null;
    marketplaceProduct?: { id: string; name: string } | null;
    serviceProvider?: { id: string; name: string } | null;
  }) {
    return {
      id: row.id,
      targetType: row.targetType,
      targetId:
        row.targetType === ReviewTargetType.PRODUCT
          ? row.marketplaceProductId
          : row.serviceProviderId,
      marketplaceProductId: row.marketplaceProductId,
      serviceProviderId: row.serviceProviderId,
      userId: row.userId,
      displayName: row.displayName,
      rating: row.rating,
      comment: row.comment,
      status: row.status,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      user: row.user
        ? {
            id: row.user.id,
            name: row.user.name,
            email: row.user.email,
          }
        : null,
      targetName:
        row.marketplaceProduct?.name || row.serviceProvider?.name || null,
    };
  }

  private async assertTargetExists(
    targetType: ReviewTargetType,
    targetId: string,
  ) {
    if (targetType === ReviewTargetType.PRODUCT) {
      const product = await this.prisma.marketplaceProduct.findFirst({
        where: {
          id: targetId,
          deletedAt: null,
          adminFlag: { not: 'DELETE' },
          isActive: true,
          approvalStatus: 'APPROVED',
        },
        select: { id: true },
      });
      if (!product) throw new NotFoundException('Product not found');
      return;
    }
    const provider = await this.prisma.serviceProvider.findFirst({
      where: {
        id: targetId,
        isActive: true,
        approvalStatus: 'APPROVED',
      },
      select: { id: true },
    });
    if (!provider) throw new NotFoundException('Service provider not found');
  }

  private async refreshTargetStats(
    targetType: ReviewTargetType,
    targetId: string,
  ) {
    const where: Prisma.ReviewWhereInput =
      targetType === ReviewTargetType.PRODUCT
        ? {
            targetType: ReviewTargetType.PRODUCT,
            marketplaceProductId: targetId,
            status: ReviewStatus.VISIBLE,
          }
        : {
            targetType: ReviewTargetType.PROVIDER,
            serviceProviderId: targetId,
            status: ReviewStatus.VISIBLE,
          };

    const agg = await this.prisma.review.aggregate({
      where,
      _avg: { rating: true },
      _count: { _all: true },
    });
    const averageRating =
      agg._count._all > 0 && agg._avg.rating != null
        ? Math.round(agg._avg.rating * 10) / 10
        : null;
    const reviewCount = agg._count._all;

    if (targetType === ReviewTargetType.PRODUCT) {
      await this.prisma.marketplaceProduct.update({
        where: { id: targetId },
        data: { averageRating, reviewCount },
      });
      return;
    }
    await this.prisma.serviceProvider.update({
      where: { id: targetId },
      data: { averageRating, reviewCount },
    });
  }

  async listPublic(query: ListPublicReviewsQueryDto) {
    await this.assertTargetExists(query.targetType, query.targetId);

    const where: Prisma.ReviewWhereInput =
      query.targetType === ReviewTargetType.PRODUCT
        ? {
            targetType: ReviewTargetType.PRODUCT,
            marketplaceProductId: query.targetId,
            status: ReviewStatus.VISIBLE,
          }
        : {
            targetType: ReviewTargetType.PROVIDER,
            serviceProviderId: query.targetId,
            status: ReviewStatus.VISIBLE,
          };

    const [rows, agg] = await Promise.all([
      this.prisma.review.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      this.prisma.review.aggregate({
        where,
        _avg: { rating: true },
        _count: { _all: true },
      }),
    ]);

    const averageRating =
      agg._count._all > 0 && agg._avg.rating != null
        ? Math.round(agg._avg.rating * 10) / 10
        : 0;

    return {
      averageRating,
      reviewCount: agg._count._all,
      items: rows.map((row) => this.sanitize(row)),
    };
  }

  async create(user: AuthUser, dto: CreateReviewDto) {
    await this.assertTargetExists(dto.targetType, dto.targetId);

    const displayName = dto.displayName.trim();
    const comment = dto.comment.trim();
    if (!displayName) throw new BadRequestException('Name is required');
    if (!comment) throw new BadRequestException('Comment is required');

    const data: Prisma.ReviewCreateInput = {
      targetType: dto.targetType,
      displayName,
      rating: dto.rating,
      comment,
      status: ReviewStatus.VISIBLE,
      user: { connect: { id: user.id } },
      ...(dto.targetType === ReviewTargetType.PRODUCT
        ? { marketplaceProduct: { connect: { id: dto.targetId } } }
        : { serviceProvider: { connect: { id: dto.targetId } } }),
    };

    try {
      const created = await this.prisma.review.create({ data });
      await this.refreshTargetStats(dto.targetType, dto.targetId);
      return this.sanitize(created);
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException('You have already reviewed this listing');
      }
      throw err;
    }
  }

  async listAdmin(query: ListAdminReviewsQueryDto = {}) {
    const page = query.page && query.page >= 1 ? query.page : 1;
    const limit = Math.min(query.limit || 50, 100);
    const skip = (page - 1) * limit;
    const where: Prisma.ReviewWhereInput = {};

    if (query.targetType) where.targetType = query.targetType;
    if (query.status) where.status = query.status;
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { displayName: { contains: q, mode: 'insensitive' } },
        { comment: { contains: q, mode: 'insensitive' } },
        { marketplaceProduct: { name: { contains: q, mode: 'insensitive' } } },
        { serviceProvider: { name: { contains: q, mode: 'insensitive' } } },
        { user: { email: { contains: q, mode: 'insensitive' } } },
        { user: { name: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const [total, rows] = await Promise.all([
      this.prisma.review.count({ where }),
      this.prisma.review.findMany({
        where,
        include: {
          user: { select: { id: true, name: true, email: true } },
          marketplaceProduct: { select: { id: true, name: true } },
          serviceProvider: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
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

  async updateAdmin(id: string, dto: UpdateReviewDto) {
    const existing = await this.prisma.review.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Review not found');

    const updated = await this.prisma.review.update({
      where: { id },
      data: {
        ...(dto.status ? { status: dto.status } : {}),
      },
      include: {
        user: { select: { id: true, name: true, email: true } },
        marketplaceProduct: { select: { id: true, name: true } },
        serviceProvider: { select: { id: true, name: true } },
      },
    });

    const targetId =
      existing.targetType === ReviewTargetType.PRODUCT
        ? existing.marketplaceProductId
        : existing.serviceProviderId;
    if (targetId) {
      await this.refreshTargetStats(existing.targetType, targetId);
    }

    return this.sanitize(updated);
  }

  async removeAdmin(id: string) {
    const existing = await this.prisma.review.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Review not found');

    await this.prisma.review.delete({ where: { id } });

    const targetId =
      existing.targetType === ReviewTargetType.PRODUCT
        ? existing.marketplaceProductId
        : existing.serviceProviderId;
    if (targetId) {
      await this.refreshTargetStats(existing.targetType, targetId);
    }

    return { id, deleted: true };
  }
}
