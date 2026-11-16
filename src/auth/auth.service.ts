import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { RoleName } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { Msg91Service } from './msg91.service';
import { resolveJwtAccessSecret } from '../common/utils/jwt-access-secret';
import { AUTH_TTL_MS, authCache } from '../common/utils/ttl-cache';
import {
  assertSubcategoryIds,
  resolvePlaceProfileFields,
  assertCategoryIds,
  syncUserDisabilities,
} from '../common/utils/user-profile';
import {
  ForgotPasswordDto,
  LoginDto,
  RegisterDto,
  ResetPasswordByOtpDto,
  ResetPasswordDto,
  UpdateMeDto,
  VerifyOtpDto,
} from './dto/auth.dto';

type SessionMeta = {
  userAgent?: string;
  ipAddress?: string;
};

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private config: ConfigService,
    private mail: MailService,
    private msg91: Msg91Service,
  ) {}

  async onModuleInit() {
    try {
      const result = await this.purgeListingsLeftByDeletedAccounts();
      this.logger.log(
        `Deleted-account listing check: ${result.products} products, ${result.providers} providers`,
      );
    } catch (err) {
      this.logger.error(
        `Deleted-account listing check failed: ${
          err instanceof Error ? err.message : 'unknown error'
        }`,
      );
    }
  }

  /** Hide listings whose owner was already deleted before account deletion cleaned them up. */
  private async purgeListingsLeftByDeletedAccounts() {
    const deletedUsers = await this.prisma.user.findMany({
      where: {
        isActive: false,
        email: { startsWith: 'deleted+', endsWith: '@deleted.local' },
      },
      select: { id: true },
    });
    if (!deletedUsers.length) return { products: 0, providers: 0 };
    const ids = deletedUsers.map((user) => user.id);
    const [products, providers] = await Promise.all([
      this.prisma.marketplaceProduct.updateMany({
        where: { createdById: { in: ids }, deletedAt: null },
        data: {
          isActive: false,
          adminFlag: 'DELETE',
          deletedAt: new Date(),
        },
      }),
      this.prisma.serviceProvider.updateMany({
        where: {
          createdById: { in: ids },
          OR: [{ isActive: true }, { email: { not: null } }],
        },
        data: { isActive: false, email: null },
      }),
    ]);
    return { products: products.count, providers: providers.count };
  }

  private hashToken(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }

  private newOtp() {
    return String(randomInt(0, 10000)).padStart(4, '0');
  }

  /** Play review login only. Password reset still requires a real SMS code. */
  private reviewLoginIdentity(): { email: string; otp: string } | null {
    const email =
      this.config.get<string>('REVIEW_LOGIN_EMAIL')?.trim().toLowerCase() ?? '';
    const otp = (this.config.get<string>('REVIEW_LOGIN_OTP') ?? '').replace(
      /\D/g,
      '',
    );
    if (!email || !/^\d{4}$/.test(otp)) return null;
    return { email, otp };
  }

  private isReviewAccount(email: string): boolean {
    const review = this.reviewLoginIdentity();
    return !!review && email.trim().toLowerCase() === review.email;
  }

  private matchesReviewOtp(email: string, otp: string): boolean {
    const review = this.reviewLoginIdentity();
    if (!review || email.trim().toLowerCase() !== review.email) return false;
    const code = otp.replace(/\D/g, '');
    if (code.length !== review.otp.length) return false;
    return timingSafeEqual(Buffer.from(code), Buffer.from(review.otp));
  }

  private async storeOtp(userId: string, otp: string) {
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        otpCodeHash: this.hashToken(`${userId}:${otp}`),
        otpExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
      },
    });
  }

  private async issueSmsOtp(userId: string, phone: string) {
    const otp = this.newOtp();
    const sent = await this.msg91.send(phone, otp);
    await this.storeOtp(userId, otp);
    return { phoneMasked: sent.phoneMasked, channel: 'sms' as const };
  }

  private async issueEmailOtp(userId: string, email: string) {
    const otp = this.newOtp();
    const sent = await this.mail.sendOtp(email, otp);
    if (!sent.sent) {
      throw new BadRequestException(
        sent.reason === 'not_configured'
          ? 'Email is not configured yet. Use the SMS code instead.'
          : 'The email could not be sent. Please try again, or use the SMS code instead.',
      );
    }
    await this.storeOtp(userId, otp);
    return { channel: 'email' as const };
  }

  private async assertSmsOtp(
    user: {
      id: string;
      otpCodeHash: string | null;
      otpExpiresAt: Date | null;
    },
    otp: string,
  ) {
    const code = otp.replace(/\D/g, '');
    const actual = this.hashToken(`${user.id}:${code}`);
    const expected = user.otpCodeHash ?? '';
    const matches =
      expected.length === actual.length &&
      timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
    const expired =
      !user.otpExpiresAt || user.otpExpiresAt.getTime() < Date.now();
    if (!matches || expired) {
      throw new BadRequestException('Invalid OTP');
    }
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        otpCodeHash: null,
        otpExpiresAt: null,
        emailVerifiedAt: new Date(),
      },
    });
  }

  private async getRoleByName(name: RoleName) {
    const role = await this.prisma.role.findUnique({ where: { name } });
    if (!role) throw new BadRequestException(`Role ${name} is not configured`);
    return role;
  }

  private sanitizeUser(user: {
    id: string;
    email: string;
    name: string | null;
    phone: string | null;
    image?: string | null;
    location: string | null;
    city: string | null;
    latitude: number | null;
    longitude: number | null;
    digipin: string | null;
    pincode: string | null;
    km: number | null;
    ageRange: string | null;
    isActive: boolean;
    stateId: string | null;
    role: { name: RoleName; permissions?: { permission: { code: string } }[] };
    userStates?: {
      stateId: string;
      isPrimary: boolean;
      state: { id: string; name: string; code: string | null };
    }[];
    disabilities?: {
      subcategory: {
        id: string;
        name: string;
        categoryId: string;
        category: { id: string; name: string };
      };
    }[];
    disabilityCategories?: { categoryId: string }[];
  }) {
    const disabilities = (user.disabilities || []).map((d) => ({
      id: d.subcategory.id,
      name: d.subcategory.name,
      categoryId: d.subcategory.categoryId,
      categoryName: d.subcategory.category.name,
    }));
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      phone: user.phone,
      image: user.image ?? null,
      location: user.location,
      city: user.city,
      latitude: user.latitude,
      longitude: user.longitude,
      digipin: user.digipin,
      pincode: user.pincode,
      km: user.km,
      ageRange: user.ageRange,
      isActive: user.isActive,
      stateId: user.stateId,
      stateIds: [
        ...new Set(
          [
            user.stateId,
            ...(user.userStates || []).map((us) => us.state?.id || us.stateId),
          ].filter((id): id is string => Boolean(id)),
        ),
      ],
      role: user.role.name,
      permissions: (user.role.permissions || []).map(
        (rp) => rp.permission.code,
      ),
      states: (user.userStates || []).map((us) => ({
        id: us.state.id,
        name: us.state.name,
        code: us.state.code,
        isPrimary: us.isPrimary,
      })),
      disabilities,
      disabilitySubcategoryIds: disabilities.map((d) => d.id),
      disabilityCategoryIds: [
        ...new Set([
          ...(user.disabilityCategories || []).map((row) => row.categoryId),
          ...disabilities.map((row) => row.categoryId),
        ]),
      ],
    };
  }

  private userInclude() {
    return {
      role: {
        include: {
          permissions: { include: { permission: { select: { code: true } } } },
        },
      },
      userStates: {
        include: { state: { select: { id: true, name: true, code: true } } },
      },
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
    } as const;
  }

  private async issueTokens(
    userId: string,
    email: string,
    meta: SessionMeta = {},
  ) {
    const payload = { sub: userId, email };
    const refreshToken = randomBytes(48).toString('hex');
    const refreshDays = Number(
      this.config.get<string>('JWT_REFRESH_DAYS') || 7,
    );
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + refreshDays);

    const [accessToken] = await Promise.all([
      this.jwt.signAsync(payload, {
        secret: resolveJwtAccessSecret(this.config),
        expiresIn: 60 * 15,
      }),
      this.prisma.refreshToken.create({
        data: {
          tokenHash: this.hashToken(refreshToken),
          userId,
          expiresAt,
          session: {
            create: {
              userId,
              userAgent: meta.userAgent,
              ipAddress: meta.ipAddress,
              expiresAt,
            },
          },
        },
      }),
    ]);

    return { accessToken, refreshToken, expiresIn: 900 };
  }

  async register(dto: RegisterDto, meta: SessionMeta = {}) {
    const existing = await this.prisma.user.findUnique({
      where: { email: dto.email.toLowerCase() },
    });
    if (existing) throw new ConflictException('Email already registered');

    const role = await this.getRoleByName(RoleName.END_USER);
    const passwordHash = await bcrypt.hash(dto.password, 12);
    const place = await resolvePlaceProfileFields(this.prisma, {
      location: dto.location,
      city: dto.city,
      latitude: dto.latitude,
      longitude: dto.longitude,
      pincode: dto.pincode,
      stateId: dto.stateId,
      stateName: dto.stateName,
    });
    const disabilityIds = dto.disabilitySubcategoryIds
      ? await assertSubcategoryIds(this.prisma, dto.disabilitySubcategoryIds)
      : [];
    const categoryIds = dto.disabilityCategoryIds
      ? await assertCategoryIds(this.prisma, dto.disabilityCategoryIds)
      : [];

    const user = await this.prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          email: dto.email.toLowerCase(),
          passwordHash,
          name: dto.name,
          phone: dto.phone,
          km: dto.km ?? 1,
          ageRange: dto.ageRange,
          roleId: role.id,
          ...place,
          ...(place.stateId
            ? {
                userStates: {
                  create: { stateId: place.stateId, isPrimary: true },
                },
              }
            : {}),
        },
        include: this.userInclude(),
      });

      if (disabilityIds.length || categoryIds.length) {
        await syncUserDisabilities(
          tx,
          created.id,
          disabilityIds,
          dto.disabilityCategoryIds ? categoryIds : undefined,
        );
        return tx.user.findUniqueOrThrow({
          where: { id: created.id },
          include: this.userInclude(),
        });
      }

      return created;
    });

    if (!user.phone) {
      throw new BadRequestException(
        'A mobile number is required to receive the OTP',
      );
    }
    if (!this.isReviewAccount(user.email)) {
      await this.issueSmsOtp(user.id, user.phone);
    }

    const tokens = await this.issueTokens(user.id, user.email, meta);

    return {
      success: true,
      message: 'Registered successfully',
      data: {
        user: this.sanitizeUser(user),
        ...tokens,
      },
    };
  }

  async login(dto: LoginDto, meta: SessionMeta = {}) {
    const email = dto.email.toLowerCase();
    const started = Date.now();
    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        email: string;
        passwordHash: string;
        name: string | null;
        phone: string | null;
        location: string | null;
        city: string | null;
        latitude: number | null;
        longitude: number | null;
        digipin: string | null;
        pincode: string | null;
        km: number | null;
        ageRange: string | null;
        isActive: boolean;
        stateId: string | null;
        image: string | null;
        role: RoleName;
        permissions: unknown;
        states: unknown;
        disabilities: unknown;
        disabilityCategoryIds: unknown;
      }>
    >`
      SELECT
        u.id,
        u.email,
        u."passwordHash",
        u.name,
        u.phone,
        u.image,
        u.location,
        u.city,
        u.latitude,
        u.longitude,
        u.digipin,
        u.pincode,
        u.km,
        u."ageRange",
        u."isActive",
        u."stateId",
        r.name AS role,
        COALESCE((
          SELECT json_agg(p.code)
          FROM "RolePermission" rp
          JOIN "Permission" p ON p.id = rp."permissionId"
          WHERE rp."roleId" = u."roleId"
        ), json_build_array()) AS permissions,
        COALESCE((
          SELECT json_agg(json_build_object(
            'id', s.id,
            'name', s.name,
            'code', s.code,
            'isPrimary', us."isPrimary"
          ))
          FROM "UserState" us
          JOIN "State" s ON s.id = us."stateId"
          WHERE us."userId" = u.id
        ), json_build_array()) AS states,
        COALESCE((
          SELECT json_agg(json_build_object(
            'id', sc.id,
            'name', sc.name,
            'categoryId', sc."categoryId",
            'categoryName', c.name
          ))
          FROM "UserDisability" ud
          JOIN "Subcategory" sc ON sc.id = ud."subcategoryId"
          JOIN "Category" c ON c.id = sc."categoryId"
          WHERE ud."userId" = u.id
        ), json_build_array()) AS disabilities,
        COALESCE((
          SELECT json_agg(udc."categoryId")
          FROM "UserDisabilityCategory" udc
          WHERE udc."userId" = u.id
        ), json_build_array()) AS "disabilityCategoryIds"
      FROM "User" u
      INNER JOIN "Role" r ON r.id = u."roleId"
      WHERE u.email = ${email}
      LIMIT 1
    `;
    const userMs = Date.now() - started;
    const row = rows[0];

    if (!row || !row.isActive) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const bcryptStarted = Date.now();
    const valid = await bcrypt.compare(dto.password, row.passwordHash);
    const bcryptMs = Date.now() - bcryptStarted;
    if (!valid) throw new UnauthorizedException('Invalid email or password');
    const needsOtp =
      row.role !== RoleName.ADMIN && row.role !== RoleName.STATE_ADMIN;
    if (needsOtp) {
      if (!row.phone) {
        throw new BadRequestException(
          'A mobile number is required to receive the OTP',
        );
      }
      if (!this.isReviewAccount(email)) {
        await this.issueSmsOtp(row.id, row.phone);
      }
    }

    const tokenStarted = Date.now();
    const tokens = await this.issueTokens(row.id, row.email, meta);
    const tokenMs = Date.now() - tokenStarted;

    const permissions = Array.isArray(row.permissions)
      ? (row.permissions as string[])
      : [];
    const states = Array.isArray(row.states)
      ? (row.states as Array<{
          id: string;
          name: string;
          code: string | null;
          isPrimary: boolean;
        }>)
      : [];
    const disabilities = Array.isArray(row.disabilities)
      ? (row.disabilities as Array<{
          id: string;
          name: string;
          categoryId: string;
          categoryName: string;
        }>)
      : [];

    const stateIds = [
      ...new Set(
        [row.stateId, ...states.map((s) => s.id)].filter((id): id is string =>
          Boolean(id),
        ),
      ),
    ];

    authCache.set(
      `auth:${row.id}`,
      {
        id: row.id,
        email: row.email,
        name: row.name,
        role: row.role,
        stateId: row.stateId,
        stateIds,
        permissions,
      },
      AUTH_TTL_MS,
    );

    this.logger.log(
      `login user=${userMs}ms bcrypt=${bcryptMs}ms tokens=${tokenMs}ms total=${Date.now() - started}ms`,
    );

    return {
      success: true,
      message: 'Logged in successfully',
      data: {
        user: {
          id: row.id,
          email: row.email,
          name: row.name,
          phone: row.phone,
          image: row.image,
          location: row.location,
          city: row.city,
          latitude: row.latitude,
          longitude: row.longitude,
          digipin: row.digipin,
          pincode: row.pincode,
          km: row.km,
          ageRange: row.ageRange,
          isActive: row.isActive,
          stateId: row.stateId,
          stateIds,
          role: row.role,
          permissions,
          states,
          disabilities,
          disabilitySubcategoryIds: disabilities.map((d) => d.id),
          disabilityCategoryIds: [
            ...new Set([
              ...(Array.isArray(row.disabilityCategoryIds)
                ? (row.disabilityCategoryIds as string[])
                : []),
              ...disabilities.map((item) => item.categoryId),
            ]),
          ],
        },
        ...tokens,
      },
    };
  }

  async refresh(refreshToken: string, meta: SessionMeta = {}) {
    const tokenHash = this.hashToken(refreshToken);
    const stored = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true, session: true },
    });

    if (!stored || stored.revokedAt || stored.expiresAt < new Date()) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    if (!stored.user.isActive) {
      throw new UnauthorizedException('User is inactive');
    }

    await this.prisma.$transaction([
      this.prisma.refreshToken.update({
        where: { id: stored.id },
        data: { revokedAt: new Date() },
      }),
      ...(stored.session
        ? [
            this.prisma.session.update({
              where: { id: stored.session.id },
              data: { revokedAt: new Date() },
            }),
          ]
        : []),
    ]);

    const tokens = await this.issueTokens(
      stored.user.id,
      stored.user.email,
      meta,
    );

    return {
      success: true,
      message: 'Token refreshed',
      data: tokens,
    };
  }

  async logout(refreshToken?: string) {
    if (refreshToken) {
      const tokenHash = this.hashToken(refreshToken);
      const stored = await this.prisma.refreshToken.findUnique({
        where: { tokenHash },
        include: { session: true },
      });

      if (stored && !stored.revokedAt) {
        await this.prisma.$transaction([
          this.prisma.refreshToken.update({
            where: { id: stored.id },
            data: { revokedAt: new Date() },
          }),
          ...(stored.session
            ? [
                this.prisma.session.update({
                  where: { id: stored.session.id },
                  data: { revokedAt: new Date() },
                }),
              ]
            : []),
        ]);
      }
    }

    return {
      success: true,
      message: 'Logged out successfully',
      data: null,
    };
  }

  async me(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: this.userInclude(),
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException('User not found');
    }

    return {
      success: true,
      message: 'OK',
      data: this.sanitizeUser(user),
    };
  }

  async updateMe(userId: string, dto: UpdateMeDto) {
    const name = dto.name.trim();
    if (!name) throw new BadRequestException('Name is required');
    const phone = dto.phone?.trim() || null;
    if (phone && !/^\d{10}$/.test(phone)) {
      throw new BadRequestException('Enter a valid 10-digit mobile number');
    }

    const existing = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { role: true, userStates: { select: { stateId: true } } },
    });
    if (!existing?.isActive) throw new UnauthorizedException('User not found');

    let stateId = dto.stateId;
    if (existing.role.name === RoleName.STATE_ADMIN) {
      const allowed = new Set(
        [existing.stateId, ...existing.userStates.map((row) => row.stateId)].filter(
          (id): id is string => Boolean(id),
        ),
      );
      if (stateId && !allowed.has(stateId)) {
        throw new ForbiddenException(
          'You can only keep a state already assigned to you',
        );
      }
      if (!stateId) stateId = existing.stateId;
    }

    const place = await resolvePlaceProfileFields(this.prisma, {
      location: dto.location,
      city: dto.city,
      latitude: dto.latitude,
      longitude: dto.longitude,
      pincode: dto.pincode,
      stateId,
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

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: {
          name,
          phone,
          km: dto.km,
          ageRange: dto.ageRange === undefined ? undefined : dto.ageRange,
          ...(dto.image !== undefined ? { image: dto.image?.trim() || null } : {}),
          ...place,
        },
      });

      if (disabilityIds !== undefined || categoryIds !== undefined) {
        await syncUserDisabilities(tx, userId, disabilityIds ?? [], categoryIds);
      }
    });

    return this.me(userId);
  }

  async deleteMe(userId: string) {
    const existing = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, isActive: true, email: true },
    });
    if (!existing?.isActive) {
      throw new UnauthorizedException('User not found');
    }

    const email = existing.email.trim().toLowerCase();
    const tombstoneEmail = `deleted+${userId}@deleted.local`;
    const unusablePasswordHash = await bcrypt.hash(
      randomBytes(32).toString('hex'),
      12,
    );

    await this.prisma.$transaction(async (tx) => {
      await tx.becomeApplication.deleteMany({
        where: { OR: [{ userId }, { email }] },
      });
      await tx.serviceProvider.updateMany({
        where: { createdById: userId },
        data: { isActive: false, email: null },
      });
      await tx.serviceProvider.updateMany({
        where: { claimUserId: userId },
        data: { claimUserId: null },
      });
      await tx.serviceProviderAdmin.deleteMany({ where: { userId } });
      await tx.marketplaceProduct.updateMany({
        where: { createdById: userId, deletedAt: null },
        data: {
          isActive: false,
          adminFlag: 'DELETE',
          deletedAt: new Date(),
        },
      });
      await tx.helpTicket.deleteMany({
        where: { OR: [{ userId }, { email }] },
      });
      await tx.review.deleteMany({ where: { userId } });
      await tx.userDisability.deleteMany({ where: { userId } });
      await tx.userDisabilityCategory.deleteMany({ where: { userId } });
      await tx.deviceToken.deleteMany({ where: { userId } });
      await tx.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await tx.session.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await tx.user.update({
        where: { id: userId },
        data: {
          isActive: false,
          email: tombstoneEmail,
          passwordHash: unusablePasswordHash,
          name: null,
          phone: null,
          image: null,
          location: null,
          city: null,
          latitude: null,
          longitude: null,
          digipin: null,
          pincode: null,
          ageRange: null,
          otpCodeHash: null,
          otpExpiresAt: null,
          emailVerifiedAt: null,
        },
      });
    });

    return {
      success: true,
      message: 'Account deleted',
      data: null,
    };
  }

  async forgotPassword(dto: ForgotPasswordDto) {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email.toLowerCase() },
    });

    let phoneMasked: string | undefined;

    // Always return success to avoid email enumeration
    if (user) {
      const otp = this.newOtp();
      await this.storeOtp(user.id, otp);
      const emailed = await this.mail.sendOtp(user.email, otp);
      if (!emailed.sent) {
        this.logger.warn(
          `Forgot-password email OTP not delivered for ${user.email} (SMTP may be unset)`,
        );
      }

      if (user.phone) {
        try {
          const sent = await this.msg91.send(user.phone, otp);
          phoneMasked = sent.phoneMasked;
        } catch (err) {
          this.logger.warn(
            `Forgot-password SMS OTP failed for ${user.email}: ${
              err instanceof Error ? err.message : 'unknown error'
            }`,
          );
        }
      }
    }

    return {
      success: true,
      message: 'If the email exists, an OTP has been sent',
      data: {
        ...(phoneMasked ? { phoneMasked } : {}),
        channel: 'email' as const,
      },
    };
  }

  async resetPassword(dto: ResetPasswordDto) {
    const tokenHash = this.hashToken(dto.token);
    const stored = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash },
    });

    if (!stored || stored.usedAt || stored.expiresAt < new Date()) {
      throw new BadRequestException('Invalid or expired reset token');
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, 12);

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: stored.userId },
        data: { passwordHash },
      }),
      this.prisma.passwordResetToken.update({
        where: { id: stored.id },
        data: { usedAt: new Date() },
      }),
      this.prisma.refreshToken.updateMany({
        where: { userId: stored.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
      this.prisma.session.updateMany({
        where: { userId: stored.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);

    return {
      success: true,
      message: 'Password reset successfully',
      data: null,
    };
  }

  async sendOtp(email: string, channel: 'sms' | 'email' = 'sms') {
    const user = await this.prisma.user.findUnique({
      where: { email: email.toLowerCase() },
    });
    if (!user) {
      throw new BadRequestException('Invalid OTP request');
    }
    if (channel === 'sms' && !user.phone) {
      throw new BadRequestException(
        'A mobile number is required to receive the OTP',
      );
    }
    if (this.isReviewAccount(user.email)) {
      return {
        success: true,
        message: 'OTP sent',
        data:
          channel === 'email'
            ? { channel: 'email' as const }
            : {
                phoneMasked: this.msg91.mask(user.phone as string),
                channel: 'sms' as const,
              },
      };
    }
    const sent =
      channel === 'email'
        ? await this.issueEmailOtp(user.id, user.email)
        : await this.issueSmsOtp(user.id, user.phone as string);
    return {
      success: true,
      message: 'OTP sent',
      data: sent,
    };
  }

  async verifyOtp(dto: VerifyOtpDto) {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email.toLowerCase() },
    });
    if (!user) {
      throw new BadRequestException('Invalid OTP');
    }

    if (dto.purpose !== 'reset' && this.matchesReviewOtp(user.email, dto.otp)) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: {
          otpCodeHash: null,
          otpExpiresAt: null,
          emailVerifiedAt: user.emailVerifiedAt ?? new Date(),
        },
      });
      return {
        success: true,
        message: 'OTP verified',
        data: { verified: true },
      };
    }

    await this.assertSmsOtp(user, dto.otp);

    if (dto.purpose === 'reset') {
      const rawToken = randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
      await this.prisma.passwordResetToken.create({
        data: {
          tokenHash: this.hashToken(rawToken),
          userId: user.id,
          expiresAt,
        },
      });
      return {
        success: true,
        message: 'OTP verified',
        data: { verified: true, resetToken: rawToken },
      };
    }

    return {
      success: true,
      message: 'OTP verified',
      data: { verified: true },
    };
  }

  async resetPasswordByOtp(dto: ResetPasswordByOtpDto) {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email.toLowerCase() },
    });

    if (!user) {
      throw new BadRequestException('Invalid OTP');
    }

    await this.assertSmsOtp(user, dto.otp);

    const passwordHash = await bcrypt.hash(dto.newPassword, 12);

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: user.id },
        data: { passwordHash },
      }),
      this.prisma.refreshToken.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
      this.prisma.session.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);

    return {
      success: true,
      message: 'Password reset successfully',
      data: null,
    };
  }
}
