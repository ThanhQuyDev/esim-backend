import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsDateString,
  IsEmail,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsArray,
  IsBoolean,
  ValidateNested,
  Min,
  MaxLength,
  IsInt,
  Max,
  ArrayMinSize,
  ArrayMaxSize,
} from 'class-validator';
import { Type } from 'class-transformer';

/** What the first page of the session noted (vande-0411 #052). */
export class TrafficSignalsDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  referrer?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  utmSource?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  utmMedium?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  utmCampaign?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @MaxLength(30, { each: true })
  clickIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(20)
  secFetchSite?: string;

  @IsOptional()
  @IsBoolean()
  textFragment?: boolean;

  @IsOptional()
  @IsBoolean()
  partnerLink?: boolean;
}

export class SubmitOrderInvoiceDto {
  @ApiProperty({ example: 'Công ty TNHH ABC', maxLength: 255 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  companyName!: string;

  @ApiProperty({ example: '0312345678', maxLength: 32 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  taxCode!: string;

  @ApiProperty({
    example: '123 Nguyen Hue, District 1, Ho Chi Minh City',
    maxLength: 500,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  address!: string;

  @ApiProperty({ example: '+84901234567', maxLength: 20 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  invoicePhone!: string;

  @ApiProperty({ example: 'finance@example.com' })
  @IsEmail()
  @IsNotEmpty()
  invoiceEmail!: string;
}

export class SubmitOrderItemDto {
  @ApiProperty({ type: Number, description: 'Plan ID from the plans table' })
  @IsNotEmpty()
  @IsNumber()
  planId!: number;

  // Whole numbers only (security 12/11/2026): 1.01 was charged as 1.01
  // and delivered as 2 Gadget Korea eSIMs.
  @ApiProperty({ example: 1 })
  @IsInt()
  @Min(1)
  @Max(100)
  quantity!: number;

  @ApiPropertyOptional({
    type: Number,
    example: 7,
    description:
      'Number of days for multidate plans (only when plan.isAbleMultidate is true)',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  periodNum?: number;

  @ApiPropertyOptional({
    type: Number,
    example: 228,
    description:
      'The city page ("Hà Nội" under Vietnam) the plan was put in the cart on, ' +
      'for the sales count of that page (vande-0612 #022). Ignored unless the ' +
      'destination is a city under the country of the plan.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  sourceDestinationId?: number;
}

export class SubmitOrderDto {
  @ApiPropertyOptional({ type: String, example: 'stripe' })
  @IsOptional()
  @IsString()
  paymentMethod?: string;

  @ApiPropertyOptional({ type: String, example: 'pi_xxx' })
  @IsOptional()
  @IsString()
  paymentId?: string;

  @ApiProperty({ example: 'USD', type: String })
  @IsNotEmpty()
  @IsString()
  @MaxLength(3)
  currency!: string;

  @ApiProperty({ type: [SubmitOrderItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => SubmitOrderItemDto)
  items!: SubmitOrderItemDto[];

  @ApiPropertyOptional({ type: String, example: 'SUMMER10' })
  @IsOptional()
  @IsString()
  couponCode?: string;

  @ApiPropertyOptional({ type: String, example: 'EXU123ABC' })
  @IsOptional()
  @IsString()
  referralCode?: string;

  @ApiPropertyOptional({
    type: String,
    example: 'AB12CD34',
    description:
      'KOL marketing-link attribution code, read from the esim_partner_link cookie set by /go/[code] on the public site. Independent of referralCode/couponCode — grants the KOL commission, does not affect buyer pricing.',
  })
  @IsOptional()
  @IsString()
  partnerLinkCode?: string;

  @ApiPropertyOptional({
    type: String,
    example: '2026-08-15T09:30:00.000Z',
    description:
      'When the buyer last opened the marketing link, from the esim_partner_link_at cookie. An order only earns the KOL commission within 30 days of that visit; omitted for cookies set before this field existed, in which case the window is checked against the click log instead.',
  })
  @IsOptional()
  @IsDateString()
  partnerLinkClickedAt?: string;

  @ApiPropertyOptional({
    type: String,
    example: '9f1c7b2a4d6e8f0a1b3c5d7e9f0a1b2c',
    description:
      'The signed click token from the storefront HttpOnly cookie set at /go/[code] (doitac-1410 #026); a bare click id only for a click from before tokens (#039). Outranks partnerLinkCode when both arrive.',
  })
  @IsOptional()
  @IsString()
  // A signed click token is longer than the bare id (doitac-1410 #026).
  @MaxLength(128)
  partnerClickId?: string;

  @ApiPropertyOptional({
    type: TrafficSignalsDto,
    description: 'Where the buyer came from (vande-0411 #052)',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => TrafficSignalsDto)
  trafficSignals?: TrafficSignalsDto;

  @ApiPropertyOptional({
    type: String,
    example: 'b6f0b1d0-7d5e-4f7a-9a3e-1f2c3d4e5f60',
    description:
      "The browser's own id, from the esim_visitor_id cookie. Used only to flag several affiliate orders coming from one device (#036); it never changes whether the order earns commission.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  visitorId?: string;

  @ApiPropertyOptional({
    type: String,
    example: '+84901234567',
    description: 'Phone number for contact. Saved to user profile if not set.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  phoneNumber?: string;

  @ApiPropertyOptional({
    type: String,
    example: 'buyer@example.com',
    description: 'Buyer email for order confirmation.',
  })
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiPropertyOptional({ type: Number, example: 20000 })
  @IsOptional()
  @IsInt()
  @Min(0)
  useWalletAmountVnd?: number;

  @ApiPropertyOptional({
    type: () => SubmitOrderInvoiceDto,
    description:
      'Optional financial invoice details. When provided, the system will create a PENDING invoice linked 1:1 with the order. Customers tick "Xuất hóa đơn" at checkout to populate this.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => SubmitOrderInvoiceDto)
  invoice?: SubmitOrderInvoiceDto;

  @ApiPropertyOptional({
    type: String,
    example: 'vi',
    description:
      'UI locale at checkout ("vi" | "en"). Controls OnePay gateway language and which localized result page the buyer returns to.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(5)
  locale?: string;

  @ApiPropertyOptional({
    type: String,
    example: 'https://esim.vn/thanh-toan/ket-qua',
    description:
      'Absolute URL OnePay redirects to after payment. Must be on the configured frontend domain; otherwise it is ignored and the default env return URL is used. Lets the buyer land on the result page in their current language.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  returnUrl?: string;
}
