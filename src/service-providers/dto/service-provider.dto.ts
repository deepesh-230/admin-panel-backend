import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  BusinessVerificationStatus,
  CategoryType,
  CoverageFlag,
  ProviderApprovalStatus,
} from '@prisma/client';

export class CreateServiceProviderDto {
  @IsString()
  @MinLength(2)
  @MaxLength(200)
  name!: string;

  @IsUUID()
  categoryId!: string;

  @IsOptional()
  @IsUUID()
  subcategoryId?: string;

  /** Preferred: multiple subcategories under the same category. */
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  subcategoryIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  landline?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  website?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  city?: string;

  @IsUUID()
  stateId!: string;

  @IsOptional()
  @IsEnum(CoverageFlag)
  coverageFlag?: CoverageFlag;

  @IsOptional()
  @IsUUID()
  coverageStateId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  coverageCity?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  latitude?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  longitude?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  googlePlaceId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  about?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  services?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  coverPhotoUrl?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  gallery?: string[];

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsBoolean()
  creatorAssociated?: boolean;

  @IsOptional()
  @IsEnum(ProviderApprovalStatus)
  approvalStatus?: ProviderApprovalStatus;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  mcaId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  din?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v != null && String(v).trim() !== '')
  @IsString()
  @Matches(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/i, {
    message: 'Invalid GSTIN format',
  })
  @MaxLength(15)
  gstin?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  nmcId?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v != null && String(v).trim() !== '')
  @IsString()
  @Matches(/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/i, {
    message: 'Invalid PAN format',
  })
  @MaxLength(10)
  panId?: string | null;
}

export class UpdateServiceProviderDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @IsOptional()
  @IsUUID()
  subcategoryId?: string | null;

  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  subcategoryIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  landline?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  website?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  city?: string;

  @IsOptional()
  @IsUUID()
  stateId?: string;

  @IsOptional()
  @IsEnum(CoverageFlag)
  coverageFlag?: CoverageFlag;

  @IsOptional()
  @IsUUID()
  coverageStateId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  coverageCity?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  latitude?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  longitude?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  googlePlaceId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  about?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  services?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  coverPhotoUrl?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  gallery?: string[];

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsBoolean()
  creatorAssociated?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  mcaId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  din?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v != null && String(v).trim() !== '')
  @IsString()
  @Matches(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/i, {
    message: 'Invalid GSTIN format',
  })
  @MaxLength(15)
  gstin?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  nmcId?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v != null && String(v).trim() !== '')
  @IsString()
  @Matches(/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/i, {
    message: 'Invalid PAN format',
  })
  @MaxLength(10)
  panId?: string | null;
}

export class RejectServiceProviderDto {
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  reason!: string;
}

export class AssignProviderAdminDto {
  @IsUUID()
  userId!: string;

  @IsOptional()
  @IsBoolean()
  isPrimary?: boolean;
}

export class ListServiceProvidersQueryDto {
  @IsOptional()
  @IsString()
  search?: string;

  /** Explicit keyword term (also resolves related subcategory keywords) */
  @IsOptional()
  @IsString()
  keyword?: string;

  /** One id or comma-separated ids for multi-state filters. */
  @IsOptional()
  @IsString()
  stateId?: string;

  /** One id or comma-separated ids for multi-category filters. */
  @IsOptional()
  @IsString()
  categoryId?: string;

  /** CARE = Service (mobile Home), SERVICE = Emergency Service (mobile Service tab) */
  @IsOptional()
  @IsEnum(CategoryType)
  categoryType?: CategoryType;

  /** One id or comma-separated ids for multi-subcategory filters. */
  @IsOptional()
  @IsString()
  subcategoryId?: string;

  /** Filter providers that have this user as a provider admin */
  @IsOptional()
  @IsUUID()
  adminUserId?: string;

  @IsOptional()
  @IsString()
  city?: string;

  /** Limit the list to one visibility: nationwide, statewide, or local. */
  @IsOptional()
  @IsEnum(CoverageFlag)
  coverageFlag?: CoverageFlag;

  /** Signed-in viewer's state. Statewide listings match this; radius does not apply. */
  @IsOptional()
  @IsUUID()
  viewerStateId?: string;

  /** Signed-in viewer's city. Local listings match this, then the radius. */
  @IsOptional()
  @IsString()
  viewerCity?: string;

  @IsOptional()
  @IsEnum(ProviderApprovalStatus)
  approvalStatus?: ProviderApprovalStatus;

  @IsOptional()
  @IsEnum(BusinessVerificationStatus)
  businessVerificationStatus?: BusinessVerificationStatus;

  @IsOptional()
  @IsString()
  isActive?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  latitude?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  longitude?: number;

  /** Search radius in kilometers (requires latitude + longitude) */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.1)
  @Max(100)
  radius?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number = 20;

  @IsOptional()
  @IsString()
  sortBy?: string = 'createdAt';

  @IsOptional()
  @IsString()
  sortOrder?: 'asc' | 'desc' = 'desc';
}
