import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  BecomeApplicationStatus,
  BecomeQuestionType,
  BecomeTarget,
  Prisma,
  ProviderApprovalStatus,
  RoleName,
} from '@prisma/client';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { PushService } from '../push/push.service';
import { invalidateAuthCache } from '../common/utils/ttl-cache';
import type { AuthUser } from '../common/decorators/current-user.decorator';
import {
  assertAssignedStateOverlap,
  assertStateAccess,
  resolveScopedStateIds,
} from '../common/utils/state-scope';
import {
  CreateBecomeApplicationDto,
  CreateBecomeQuestionDto,
  PromoteVolunteerToStateAdminDto,
  UpdateBecomeApplicationDto,
  UpdateBecomeQuestionDto,
} from './dto/become.dto';

function normalizeOptions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((o) => String(o ?? '').trim()).filter((o) => o.length > 0);
}

function optionsFromJson(value: Prisma.JsonValue | null | undefined): string[] {
  return normalizeOptions(value);
}

function isChoiceType(type: BecomeQuestionType) {
  return (
    type === BecomeQuestionType.SINGLE_CHOICE ||
    type === BecomeQuestionType.MULTI_CHOICE
  );
}

/** Multi answers are sent as a JSON array of option labels. */
function parseMultiAnswer(raw: string): string[] {
  const text = raw.trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (Array.isArray(parsed)) {
        return [
          ...new Set(
            parsed.map((item) => String(item ?? '').trim()).filter(Boolean),
          ),
        ];
      }
    } catch {
      return [];
    }
  }
  return [text];
}

/**
 * An application belongs to this account id.
 * Deleting a user clears userId and leaves the email behind, so a new
 * account that reuses that email must not inherit the old application.
 */
function applicationIdentityWhere(
  userId?: string,
  email?: string,
): Prisma.BecomeApplicationWhereInput {
  if (userId) return { userId };
  if (email) return { email, userId: { not: null } };
  return { id: { in: [] } };
}

@Injectable()
export class BecomeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly push: PushService,
    private readonly mail: MailService,
  ) {}

  private serializeQuestion(row: {
    id: string;
    target: BecomeTarget;
    prompt: string;
    type: BecomeQuestionType;
    options: Prisma.JsonValue | null;
    sortOrder: number;
    isRequired: boolean;
    isActive: boolean;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      ...row,
      options: isChoiceType(row.type) ? optionsFromJson(row.options) : [],
    };
  }

  private validateQuestionShape(
    type: BecomeQuestionType,
    options: string[] | null | undefined,
  ) {
    if (isChoiceType(type)) {
      const opts = normalizeOptions(options);
      if (opts.length < 2) {
        throw new BadRequestException(
          'Choice questions need at least 2 options',
        );
      }
      return opts;
    }
    return [];
  }

  listQuestionsAdmin(target?: BecomeTarget) {
    return this.prisma.becomeQuestion
      .findMany({
        where: target ? { target } : undefined,
        orderBy: [
          { target: 'asc' },
          { sortOrder: 'asc' },
          { createdAt: 'asc' },
        ],
      })
      .then((rows) => rows.map((r) => this.serializeQuestion(r)));
  }

  listQuestionsPublic(target: BecomeTarget) {
    return this.prisma.becomeQuestion
      .findMany({
        where: { target, isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      })
      .then((rows) => rows.map((r) => this.serializeQuestion(r)));
  }

  async createQuestion(dto: CreateBecomeQuestionDto) {
    const options = this.validateQuestionShape(dto.type, dto.options);
    const row = await this.prisma.becomeQuestion.create({
      data: {
        target: dto.target,
        prompt: dto.prompt.trim(),
        type: dto.type,
        options: isChoiceType(dto.type)
          ? (options as Prisma.InputJsonValue)
          : Prisma.JsonNull,
        sortOrder: dto.sortOrder ?? 0,
        isRequired: dto.isRequired ?? true,
        isActive: dto.isActive ?? true,
      },
    });
    return this.serializeQuestion(row);
  }

  async updateQuestion(id: string, dto: UpdateBecomeQuestionDto) {
    const existing = await this.prisma.becomeQuestion.findUnique({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Question not found');

    const nextType = dto.type ?? existing.type;
    const nextOptions =
      dto.options !== undefined
        ? dto.options
        : optionsFromJson(existing.options);

    const options = this.validateQuestionShape(nextType, nextOptions);

    const row = await this.prisma.becomeQuestion.update({
      where: { id },
      data: {
        ...(dto.target !== undefined && { target: dto.target }),
        ...(dto.prompt !== undefined && { prompt: dto.prompt.trim() }),
        ...(dto.type !== undefined && { type: dto.type }),
        ...(dto.options !== undefined || dto.type !== undefined
          ? {
              options: isChoiceType(nextType)
                ? (options as Prisma.InputJsonValue)
                : Prisma.JsonNull,
            }
          : {}),
        ...(dto.sortOrder !== undefined && { sortOrder: dto.sortOrder }),
        ...(dto.isRequired !== undefined && { isRequired: dto.isRequired }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
      },
    });
    return this.serializeQuestion(row);
  }

  async removeQuestion(id: string) {
    const existing = await this.prisma.becomeQuestion.findUnique({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Question not found');
    await this.prisma.becomeQuestion.delete({ where: { id } });
    return { id, deleted: true };
  }

  async listApplications(
    filters?: {
      target?: BecomeTarget;
      status?: BecomeApplicationStatus;
      search?: string;
    },
    currentUser?: AuthUser,
  ) {
    const q = filters?.search?.trim();
    const stateIds = currentUser
      ? resolveScopedStateIds(currentUser)
      : undefined;

    const where: Prisma.BecomeApplicationWhereInput = {
      ...(filters?.target && { target: filters.target }),
      ...(filters?.status && { status: filters.status }),
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: 'insensitive' } },
              { email: { contains: q, mode: 'insensitive' } },
              { phone: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    if (stateIds !== undefined) {
      where.user = {
        is: {
          OR: [
            { stateId: { in: stateIds } },
            { userStates: { some: { stateId: { in: stateIds } } } },
          ],
        },
      };
    }

    return this.prisma.becomeApplication.findMany({
      where,
      include: {
        _count: { select: { answers: true } },
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            stateId: true,
            state: { select: { id: true, name: true, code: true } },
            userStates: {
              select: {
                stateId: true,
                state: { select: { id: true, name: true, code: true } },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getApplication(id: string, currentUser?: AuthUser) {
    const row = await this.prisma.becomeApplication.findUnique({
      where: { id },
      include: {
        answers: { orderBy: { createdAt: 'asc' } },
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            stateId: true,
            state: { select: { id: true, name: true, code: true } },
            userStates: {
              select: {
                stateId: true,
                state: { select: { id: true, name: true, code: true } },
              },
            },
            role: { select: { name: true } },
          },
        },
      },
    });
    if (!row) throw new NotFoundException('Application not found');

    if (currentUser && currentUser.role === RoleName.STATE_ADMIN) {
      const userStateIds = [
        row.user?.stateId,
        ...(row.user?.userStates?.map((us) => us.stateId) || []),
      ].filter(Boolean) as string[];
      assertAssignedStateOverlap(currentUser, userStateIds);
    }

    return row;
  }

  private roleForTarget(target: BecomeTarget): RoleName | null {
    if (target === BecomeTarget.STATE_ADMIN) return RoleName.STATE_ADMIN;
    if (target === BecomeTarget.VOLUNTEER) return RoleName.VOLUNTEER;
    if (target === BecomeTarget.PROVIDER_ADMIN) {
      return RoleName.SERVICE_PROVIDER_ADMIN;
    }
    return null;
  }

  private async promoteApplicantOnApproval(
    application: {
      id: string;
      target: BecomeTarget;
      userId: string | null;
      email: string;
      name: string;
      phone: string | null;
    },
    stateId?: string | null,
  ) {
    const roleName = this.roleForTarget(application.target);
    if (!roleName) return;

    const user =
      (application.userId
        ? await this.prisma.user.findUnique({
            where: { id: application.userId },
            include: { role: true },
          })
        : null) ??
      (await this.prisma.user.findUnique({
        where: { email: application.email.trim().toLowerCase() },
        include: { role: true },
      }));

    if (!user) {
      throw new BadRequestException(
        'No user account found for this application. The applicant must register first.',
      );
    }

    if (user.role.name === RoleName.ADMIN) {
      throw new BadRequestException(
        'Cannot change role of a Central Admin account',
      );
    }
    if (
      application.target === BecomeTarget.STATE_ADMIN &&
      user.role.name === RoleName.STATE_ADMIN
    ) {
      // Already a state admin — still allow state reassignment below.
    }

    if (roleName === RoleName.SERVICE_PROVIDER_ADMIN) {
      const hasApproved = await this.prisma.serviceProvider.findFirst({
        where: {
          approvalStatus: ProviderApprovalStatus.APPROVED,
          OR: [
            { admins: { some: { userId: user.id } } },
            { createdById: user.id, creatorAssociated: { not: false } },
          ],
        },
      });
      if (!hasApproved) {
        throw new BadRequestException(
          'Applicant must have an approved service provider to become a Provider Admin',
        );
      }
    }

    const role = await this.prisma.role.findUniqueOrThrow({
      where: { name: roleName },
    });

    let nextStateId = user.stateId;
    if (roleName === RoleName.STATE_ADMIN) {
      nextStateId = stateId?.trim() || user.stateId;
      if (!nextStateId) {
        throw new BadRequestException(
          'State is required when approving a state admin application',
        );
      }
      const state = await this.prisma.state.findUnique({
        where: { id: nextStateId },
      });
      if (!state) throw new BadRequestException('Selected state was not found');
      if (!state.isActive) {
        throw new BadRequestException('Selected state is inactive');
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: {
          roleId: role.id,
          isActive: true,
          ...(roleName === RoleName.STATE_ADMIN && nextStateId
            ? { stateId: nextStateId }
            : {}),
          ...(application.name && !user.name ? { name: application.name } : {}),
          ...(application.phone && !user.phone
            ? { phone: application.phone }
            : {}),
        },
      });

      if (roleName === RoleName.STATE_ADMIN && nextStateId) {
        if (user.stateId && user.stateId !== nextStateId) {
          await tx.userState.updateMany({
            where: { userId: user.id, isPrimary: true },
            data: { isPrimary: false },
          });
        }
        await tx.userState.upsert({
          where: {
            userId_stateId: { userId: user.id, stateId: nextStateId },
          },
          update: { isPrimary: true },
          create: {
            userId: user.id,
            stateId: nextStateId,
            isPrimary: true,
          },
        });
      }

      // Link application to the resolved user when submit only had email
      if (!application.userId) {
        await tx.becomeApplication.update({
          where: { id: application.id },
          data: { userId: user.id },
        });
      }
    });

    return { userId: user.id, roleName, stateId: nextStateId };
  }

  private async revokeMobileSessions(userId: string) {
    await Promise.all([
      this.prisma.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
      this.prisma.session.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);
    invalidateAuthCache(userId);
  }

  async updateApplication(
    id: string,
    dto: UpdateBecomeApplicationDto,
    currentUser?: AuthUser,
  ) {
    const existing = await this.getApplication(id, currentUser);

    let promotedUserId: string | null = null;
    let promotedRole: RoleName | null = null;
    if (dto.status === BecomeApplicationStatus.APPROVED) {
      const result = await this.promoteApplicantOnApproval(
        existing,
        dto.stateId,
      );
      promotedUserId = result?.userId ?? null;
      promotedRole = result?.roleName ?? null;
    }

    const updated = await this.prisma.becomeApplication.update({
      where: { id },
      data: {
        ...(dto.status !== undefined && { status: dto.status }),
        ...(dto.adminNote !== undefined && {
          adminNote: dto.adminNote?.trim() || null,
        }),
      },
      include: {
        answers: { orderBy: { createdAt: 'asc' } },
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            stateId: true,
            state: { select: { id: true, name: true } },
            role: { select: { name: true } },
          },
        },
      },
    });

    const becameApproved =
      dto.status === BecomeApplicationStatus.APPROVED &&
      existing.status !== BecomeApplicationStatus.APPROVED;
    if (becameApproved) {
      const recipientId =
        promotedUserId || updated.userId || updated.user?.id || existing.userId;
      if (recipientId) {
        const roleLabel = String(updated.target)
          .replace(/_/g, ' ')
          .toLowerCase();
        const isStateAdmin = promotedRole === RoleName.STATE_ADMIN;
        if (isStateAdmin) {
          await this.revokeMobileSessions(recipientId);
          void this.push.markConversationsPeerUnavailable(recipientId);
          void this.push.notifyApproval(
            [recipientId],
            'You are now a State Admin',
            'Your state admin application was approved. Sign in to the admin dashboard with the same email and password. You have been signed out of the mobile app.',
            { action: 'STATE_ADMIN_PROMOTED', forceLogout: '1' },
          );
        } else {
          void this.push.notifyApproval(
            [recipientId],
            'Application approved',
            `Your application to become ${roleLabel} has been approved.`,
            { action: 'BECOME_APPROVED', target: updated.target },
          );
        }
      }
    }

    let emailSent = false;
    let emailTo: string | null = null;
    if (becameApproved) {
      const email = updated.user?.email || existing.email;
      const approvedRole =
        promotedRole ||
        (updated.target === BecomeTarget.PROVIDER_ADMIN
          ? RoleName.SERVICE_PROVIDER_ADMIN
          : updated.target === BecomeTarget.VOLUNTEER
            ? RoleName.VOLUNTEER
            : updated.target === BecomeTarget.STATE_ADMIN
              ? RoleName.STATE_ADMIN
              : null);
      emailTo = email?.trim() || null;
      if (emailTo && approvedRole) {
        const result = await this.mail.sendRoleApproval(emailTo, {
          name: updated.user?.name || updated.name,
          role: approvedRole,
        });
        emailSent = result.sent;
      }
    }

    return { ...updated, emailSent, emailTo };
  }

  /**
   * Second step after volunteer approval: assign a state and promote the user to STATE_ADMIN.
   * Revokes mobile sessions so the app signs them out (dashboard-only role).
   */
  async promoteVolunteerToStateAdmin(
    id: string,
    dto: PromoteVolunteerToStateAdminDto,
    currentUser?: AuthUser,
  ) {
    const existing = await this.getApplication(id, currentUser);
    if (existing.target !== BecomeTarget.VOLUNTEER) {
      throw new BadRequestException(
        'Only an approved volunteer application can be promoted to state admin',
      );
    }
    if (existing.status !== BecomeApplicationStatus.APPROVED) {
      throw new BadRequestException(
        'Approve the volunteer application first, then promote to state admin',
      );
    }

    const linkedUser =
      (existing.userId
        ? await this.prisma.user.findUnique({
            where: { id: existing.userId },
            include: { role: true },
          })
        : null) ??
      (await this.prisma.user.findUnique({
        where: { email: existing.email.trim().toLowerCase() },
        include: { role: true },
      }));
    if (linkedUser?.role.name === RoleName.STATE_ADMIN) {
      throw new BadRequestException('This user is already a state admin');
    }
    if (linkedUser?.role.name === RoleName.ADMIN) {
      throw new BadRequestException(
        'Cannot change role of a Central Admin account',
      );
    }

    const stateId = dto.stateId?.trim();
    if (!stateId) {
      throw new BadRequestException(
        'State is required to make this user a state admin',
      );
    }

    const result = await this.promoteApplicantOnApproval(
      { ...existing, target: BecomeTarget.STATE_ADMIN },
      stateId,
    );
    if (!result?.userId) {
      throw new BadRequestException(
        'Could not resolve the applicant user account',
      );
    }

    const note =
      dto.adminNote?.trim() ||
      existing.adminNote ||
      'Promoted from approved volunteer to state admin';

    // Audit row so mobile/admin show an approved state-admin application.
    const stateAdminApp = await this.prisma.becomeApplication.create({
      data: {
        target: BecomeTarget.STATE_ADMIN,
        status: BecomeApplicationStatus.APPROVED,
        name: existing.name,
        email: existing.email,
        phone: existing.phone,
        userId: result.userId,
        adminNote: note,
      },
      include: {
        answers: { orderBy: { createdAt: 'asc' } },
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            stateId: true,
            state: { select: { id: true, name: true } },
            role: { select: { name: true } },
          },
        },
      },
    });

    if (dto.adminNote !== undefined) {
      await this.prisma.becomeApplication.update({
        where: { id: existing.id },
        data: { adminNote: note },
      });
    }

    await this.revokeMobileSessions(result.userId);
    void this.push.markConversationsPeerUnavailable(result.userId);

    const stateName = stateAdminApp.user?.state?.name;
    void this.push.notifyApproval(
      [result.userId],
      'You are now a State Admin',
      `You have been promoted to state admin${stateName ? ` for ${stateName}` : ''}. Sign in to the admin dashboard with the same email and password. You have been signed out of the mobile app.`,
      { action: 'STATE_ADMIN_PROMOTED', forceLogout: '1' },
    );
    const emailTo = (stateAdminApp.user?.email || existing.email)?.trim() || null;
    let emailSent = false;
    if (emailTo) {
      const result = await this.mail.sendRoleApproval(emailTo, {
        name: stateAdminApp.user?.name || existing.name,
        role: RoleName.STATE_ADMIN,
      });
      emailSent = result.sent;
    }

    return { ...stateAdminApp, emailSent, emailTo };
  }

  async listMine(params: { userId?: string; email?: string }) {
    const userId = params.userId?.trim() || undefined;
    const email = params.email?.trim().toLowerCase() || undefined;
    if (!userId && !email) {
      throw new BadRequestException('userId or email is required');
    }

    const applications = await this.prisma.becomeApplication.findMany({
      where: applicationIdentityWhere(userId, email),
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        target: true,
        status: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    const pending = applications.find(
      (a) => a.status === BecomeApplicationStatus.PENDING,
    );
    const approvedTargets = applications
      .filter((a) => a.status === BecomeApplicationStatus.APPROVED)
      .map((a) => a.target);
    const isVolunteer =
      approvedTargets.includes(BecomeTarget.VOLUNTEER) ||
      (userId
        ? Boolean(
            await this.prisma.user.findFirst({
              where: {
                id: userId,
                role: { name: RoleName.VOLUNTEER },
              },
              select: { id: true },
            }),
          )
        : false) ||
      (email
        ? Boolean(
            await this.prisma.user.findFirst({
              where: {
                email,
                role: { name: RoleName.VOLUNTEER },
              },
              select: { id: true },
            }),
          )
        : false);

    const allowedTargets = (
      Object.values(BecomeTarget) as BecomeTarget[]
    ).filter((target) => {
      if (approvedTargets.includes(target)) return false;
      if (pending) return false;
      // Only volunteers may apply to become state admin
      if (target === BecomeTarget.STATE_ADMIN && !isVolunteer) return false;
      // Volunteers cannot apply to become provider admin
      if (isVolunteer && target === BecomeTarget.PROVIDER_ADMIN) return false;
      return true;
    });

    return {
      applications,
      pending: pending
        ? { id: pending.id, target: pending.target, status: pending.status }
        : null,
      latest: applications[0]
        ? {
            id: applications[0].id,
            target: applications[0].target,
            status: applications[0].status,
          }
        : null,
      approvedTargets,
      isVolunteer,
      menuDisabled: Boolean(pending),
      allowedTargets,
    };
  }

  async submitApplication(dto: CreateBecomeApplicationDto) {
    const email = dto.email.trim().toLowerCase();
    const name = dto.name.trim();
    if (!name) throw new BadRequestException('Name is required');

    const identityWhere = applicationIdentityWhere(dto.userId, email);

    const anyPending = await this.prisma.becomeApplication.findFirst({
      where: {
        status: BecomeApplicationStatus.PENDING,
        ...identityWhere,
      },
    });
    if (anyPending) {
      throw new BadRequestException(
        'You already have a pending application. Wait for admin review before applying again.',
      );
    }

    const alreadyApproved = await this.prisma.becomeApplication.findFirst({
      where: {
        target: dto.target,
        status: BecomeApplicationStatus.APPROVED,
        ...identityWhere,
      },
    });
    if (alreadyApproved) {
      throw new BadRequestException('You are already approved for this role');
    }

    const isVolunteer =
      Boolean(
        await this.prisma.becomeApplication.findFirst({
          where: {
            target: BecomeTarget.VOLUNTEER,
            status: BecomeApplicationStatus.APPROVED,
            ...identityWhere,
          },
          select: { id: true },
        }),
      ) ||
      (dto.userId
        ? Boolean(
            await this.prisma.user.findFirst({
              where: { id: dto.userId, role: { name: RoleName.VOLUNTEER } },
              select: { id: true },
            }),
          )
        : false);

    if (dto.target === BecomeTarget.STATE_ADMIN && !isVolunteer) {
      throw new BadRequestException(
        'Only volunteers can apply to become state admin',
      );
    }

    if (isVolunteer && dto.target === BecomeTarget.PROVIDER_ADMIN) {
      throw new BadRequestException(
        'Volunteers can apply to become state admin, but not provider admin',
      );
    }

    const questions = await this.prisma.becomeQuestion.findMany({
      where: { target: dto.target, isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });

    if (questions.length === 0) {
      throw new BadRequestException(
        'No questions are configured for this role yet',
      );
    }

    const answerByQuestion = new Map(
      dto.answers.map((a) => [a.questionId, a.answerText?.trim() ?? '']),
    );

    const answerRows: Prisma.BecomeAnswerCreateWithoutApplicationInput[] = [];

    for (const question of questions) {
      const answerText = answerByQuestion.get(question.id) ?? '';
      if (question.isRequired && !answerText) {
        throw new BadRequestException(`Please answer: ${question.prompt}`);
      }
      if (!answerText && !question.isRequired) {
        continue;
      }

      const options = optionsFromJson(question.options);
      let selectedOption: string | null = null;

      if (question.type === BecomeQuestionType.SINGLE_CHOICE) {
        if (!options.includes(answerText)) {
          throw new BadRequestException(
            `Invalid choice for: ${question.prompt}`,
          );
        }
        selectedOption = answerText;
      }

      if (question.type === BecomeQuestionType.MULTI_CHOICE) {
        const selected = parseMultiAnswer(answerText);
        if (question.isRequired && selected.length === 0) {
          throw new BadRequestException(`Please answer: ${question.prompt}`);
        }
        const unknown = selected.filter((option) => !options.includes(option));
        if (unknown.length) {
          throw new BadRequestException(
            `Invalid choice for: ${question.prompt}`,
          );
        }
        const ordered = options.filter((option) => selected.includes(option));
        if (!ordered.length) continue;
        const label = ordered.join(', ');
        answerRows.push({
          question: { connect: { id: question.id } },
          questionPrompt: question.prompt,
          questionType: question.type,
          answerText: label,
          selectedOption: label,
        });
        continue;
      }

      answerRows.push({
        question: { connect: { id: question.id } },
        questionPrompt: question.prompt,
        questionType: question.type,
        answerText,
        selectedOption,
      });
    }

    let resolvedUserId = dto.userId || null;
    if (!resolvedUserId) {
      const existingUser = await this.prisma.user.findUnique({
        where: { email },
        select: { id: true },
      });
      if (existingUser) resolvedUserId = existingUser.id;
    }

    return this.prisma.becomeApplication.create({
      data: {
        target: dto.target,
        name,
        email,
        phone: dto.phone?.trim() || null,
        userId: resolvedUserId,
        status: BecomeApplicationStatus.PENDING,
        answers: { create: answerRows },
      },
      include: { answers: true },
    });
  }
}
