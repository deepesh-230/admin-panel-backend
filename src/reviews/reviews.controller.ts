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
import { RoleName } from '@prisma/client';
import {
  CurrentUser,
  type AuthUser,
} from '../common/decorators/current-user.decorator';
import { Permissions } from '../common/decorators/permissions.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import {
  CreateReviewDto,
  ListAdminReviewsQueryDto,
  ListPublicReviewsQueryDto,
  UpdateReviewDto,
} from './dto/review.dto';
import { ReviewsService } from './reviews.service';

@Controller('reviews')
export class ReviewsController {
  constructor(private readonly reviewsService: ReviewsService) {}

  /** Public list + average for a product or provider detail screen. */
  @Public()
  @Get('public')
  listPublic(@Query() query: ListPublicReviewsQueryDto) {
    return this.reviewsService.listPublic(query);
  }

  /** Logged-in app user submits a review (one per target). */
  @Post()
  @Roles(
    RoleName.END_USER,
    RoleName.VOLUNTEER,
    RoleName.SERVICE_PROVIDER_ADMIN,
    RoleName.STATE_ADMIN,
    RoleName.ADMIN,
  )
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateReviewDto) {
    return this.reviewsService.create(user, dto);
  }

  @Get()
  @Roles(RoleName.ADMIN, RoleName.STATE_ADMIN)
  @Permissions('cms.read')
  listAdmin(@Query() query: ListAdminReviewsQueryDto) {
    return this.reviewsService.listAdmin(query);
  }

  @Patch(':id')
  @Roles(RoleName.ADMIN, RoleName.STATE_ADMIN)
  @Permissions('cms.write')
  updateAdmin(@Param('id') id: string, @Body() dto: UpdateReviewDto) {
    return this.reviewsService.updateAdmin(id, dto);
  }

  @Delete(':id')
  @Roles(RoleName.ADMIN, RoleName.STATE_ADMIN)
  @Permissions('cms.write')
  removeAdmin(@Param('id') id: string) {
    return this.reviewsService.removeAdmin(id);
  }
}
