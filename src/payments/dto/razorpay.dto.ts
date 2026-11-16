import {
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEmail,
  Matches,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';

export class CreateRazorpayOrderDto {
  /** Plan code: silver | gold | platinum */
  @IsString()
  @MaxLength(50)
  planId!: string;

  @IsOptional()
  @IsUUID()
  userId?: string;

  /** Businesses to sponsor — amount = plan × count. Required for Get Featured. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  serviceProviderIds!: string[];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  payerName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  payerEmail?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  payerPhone?: string;

  /** Optional note from the payer (shown in admin payments list). */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  payerNote?: string;
}

export class CreateDonationOrderDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(500000)
  amountRupees!: number;

  @IsUUID()
  userId!: string;

  @IsString()
  @MaxLength(200)
  payerName!: string;

  @IsEmail()
  @MaxLength(200)
  payerEmail!: string;

  @IsString()
  @MaxLength(30)
  payerPhone!: string;

  @IsString()
  @MaxLength(2000)
  address!: string;

  @IsString()
  @MaxLength(120)
  city!: string;

  @IsString()
  @MaxLength(20)
  pincode!: string;

  @IsString()
  @MaxLength(120)
  state!: string;

  @IsString()
  @Matches(/^[A-Z]{5}[0-9]{4}[A-Z]$/i, {
    message: 'Enter a valid PAN (e.g. ABCDE1234F)',
  })
  pan!: string;

  @IsBoolean()
  needReceipt!: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  payerNote?: string;
}

export class VerifyRazorpayPaymentDto {
  @IsString()
  @MaxLength(200)
  razorpayOrderId!: string;

  @IsString()
  @MaxLength(200)
  razorpayPaymentId!: string;

  @IsString()
  @MaxLength(500)
  razorpaySignature!: string;
}

export class MarkRazorpayFailedDto {
  @IsString()
  @MaxLength(200)
  razorpayOrderId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
