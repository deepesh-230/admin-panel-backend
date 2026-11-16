import { IsOptional, IsString, MinLength } from 'class-validator';

export class AutocompleteQueryDto {
  @IsString()
  @MinLength(2)
  q!: string;

  /** Client-generated session id so Autocomplete + Details bill as one session. */
  @IsOptional()
  @IsString()
  sessionToken?: string;

  /** Which screen triggered the call (register, edit_profile, admin_provider, …). */
  @IsOptional()
  @IsString()
  action?: string;
}

export class DetailsQueryDto {
  @IsString()
  @MinLength(1)
  placeId!: string;

  @IsOptional()
  @IsString()
  fallback?: string;

  @IsOptional()
  @IsString()
  sessionToken?: string;

  @IsOptional()
  @IsString()
  action?: string;
}
