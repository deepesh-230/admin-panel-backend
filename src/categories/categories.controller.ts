import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { CategoryType, RoleName } from '@prisma/client';
import { CurrentUser, type AuthUser } from '../common/decorators/current-user.decorator';
import { Permissions } from '../common/decorators/permissions.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { CategoriesService } from './categories.service';
import { CreateCategoryDto, UpdateCategoryDto } from './dto/category.dto';
import { parseStateIds } from '../common/utils/state-scope';

@Controller('categories')
@Roles(RoleName.ADMIN, RoleName.STATE_ADMIN)
export class CategoriesController {
  constructor(private readonly categoriesService: CategoriesService) {}

  @Get()
  @Permissions('categories.read')
  findAll(
    @Query('search') search?: string,
    @Query('isActive') isActive?: string,
    @Query('type') type?: CategoryType,
  ) {
    const activeFilter =
      isActive === 'true' ? true : isActive === 'false' ? false : undefined;
    const typeFilter =
      type === CategoryType.CARE || type === CategoryType.SERVICE
        ? type
        : undefined;
    return this.categoriesService.findAll(search, activeFilter, typeFilter);
  }

  @Get('export')
  @Permissions('categories.read')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header(
    'Content-Disposition',
    'attachment; filename="categories-subcategories.csv"',
  )
  exportCsv() {
    return this.categoriesService.exportCsv();
  }

  @Get('subcategories')
  @Permissions('categories.read')
  listSubcategoriesBulk(@Query('categoryId') categoryId?: string) {
    return this.categoriesService.listSubcategoriesByCategoryIds(
      parseStateIds(categoryId),
    );
  }

  @Get(':categoryId/subcategories')
  @Permissions('categories.read')
  listSubcategories(@Param('categoryId') categoryId: string) {
    return this.categoriesService.listSubcategories(categoryId);
  }

  @Get(':id')
  @Permissions('categories.read')
  findOne(@Param('id') id: string) {
    return this.categoriesService.findOne(id);
  }

  @Post()
  @Permissions('categories.write')
  create(@Body() dto: CreateCategoryDto, @CurrentUser() user: AuthUser) {
    return this.categoriesService.create(dto, user.id);
  }

  @Patch(':id')
  @Permissions('categories.write')
  update(@Param('id') id: string, @Body() dto: UpdateCategoryDto) {
    return this.categoriesService.update(id, dto);
  }

  @Delete(':id')
  @Permissions('categories.write')
  remove(@Param('id') id: string) {
    return this.categoriesService.remove(id);
  }
}
