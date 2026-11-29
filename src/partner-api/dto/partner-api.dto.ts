import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { PARTNER_API_EVENT_TYPES } from '../partner-api.types';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || undefined : value;

export class ApiOrderItemDto {
  @ApiProperty({ example: 1234, description: 'id của gói, lấy từ GET /plans' })
  @Type(() => Number)
  @IsInt({ message: 'planId phải là số nguyên.' })
  @Min(1, { message: 'planId không hợp lệ.' })
  planId!: number;

  @ApiProperty({ example: 2 })
  @Type(() => Number)
  @IsInt({ message: 'quantity phải là số nguyên.' })
  @Min(1, { message: 'quantity tối thiểu là 1.' })
  @Max(500, { message: 'quantity tối đa 500 eSIM mỗi dòng.' })
  quantity!: number;

  @ApiPropertyOptional({
    example: 7,
    description: 'Chỉ cho gói theo ngày (isDayPass = true): số ngày 1–365.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'days phải là số nguyên.' })
  @Min(1, { message: 'days tối thiểu là 1.' })
  @Max(365, { message: 'days tối đa là 365.' })
  days?: number;
}

export class ApiQuoteDto {
  @ApiProperty({ type: [ApiOrderItemDto] })
  @IsArray({ message: 'items phải là một mảng.' })
  @ArrayMinSize(1, { message: 'Cần ít nhất một dòng trong items.' })
  @ArrayMaxSize(50, { message: 'Tối đa 50 dòng mỗi đơn.' })
  @ValidateNested({ each: true })
  @Type(() => ApiOrderItemDto)
  items!: ApiOrderItemDto[];
}

export class ApiCreateOrderDto extends ApiQuoteDto {
  @ApiPropertyOptional({
    example: 'khach@example.com',
    description:
      'Email khách nhận QR. Bỏ trống thì esim.vn không gửi email cho ai, bạn tự lấy QR qua API.',
  })
  @IsOptional()
  @Transform(trim)
  @IsEmail({}, { message: 'recipientEmail không hợp lệ.' })
  recipientEmail?: string;

  @ApiPropertyOptional({
    example: 'WEB-100045',
    description: 'Mã đơn bên hệ thống của bạn. Duy nhất trong tài khoản.',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100, { message: 'externalRef tối đa 100 ký tự.' })
  @Matches(/^[A-Za-z0-9._:\-/#]+$/, {
    message: 'externalRef chỉ gồm chữ, số và các ký tự . _ : - / #',
  })
  externalRef?: string;
}

export class ApiCreateTopupDto {
  @ApiProperty({
    example: 'PKG-3GB-7D',
    description: 'Lấy từ GET /esims/{iccid}/topup-packages',
  })
  @IsString()
  @MinLength(1, { message: 'Thiếu packageId.' })
  @MaxLength(200)
  packageId!: string;

  @ApiPropertyOptional({ example: 'WEB-TOPUP-889' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100, { message: 'externalRef tối đa 100 ký tự.' })
  @Matches(/^[A-Za-z0-9._:\-/#]+$/, {
    message: 'externalRef chỉ gồm chữ, số và các ký tự . _ : - / #',
  })
  externalRef?: string;
}

export class ApiRetryDto {
  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true })
  itemIds?: number[];
}

export class ApiEsimReportDto {
  @ApiProperty({ enum: ['fault', 'refund'] })
  @IsIn(['fault', 'refund'], { message: 'kind là "fault" hoặc "refund".' })
  kind!: 'fault' | 'refund';

  @ApiProperty({ example: 'Khách quét QR báo mã đã được dùng' })
  @IsString()
  @MinLength(5, { message: 'reason ít nhất 5 ký tự.' })
  @MaxLength(2000, { message: 'reason tối đa 2000 ký tự.' })
  reason!: string;
}

const EVENT_CHOICES = [...PARTNER_API_EVENT_TYPES, '*'];

export class ApiWebhookCreateDto {
  @ApiProperty({ example: 'https://shop.example.com/hooks/esim' })
  @IsString()
  @IsUrl(
    { protocols: ['https'], require_protocol: true, require_tld: true },
    { message: 'url phải là địa chỉ https:// công khai.' },
  )
  @MaxLength(500)
  url!: string;

  @ApiPropertyOptional({
    type: [String],
    example: ['order.completed', 'esim.ready'],
    description: 'Bỏ trống hoặc ["*"] để nhận mọi sự kiện.',
  })
  @IsOptional()
  @IsArray()
  @IsIn(EVENT_CHOICES, {
    each: true,
    message: 'Có sự kiện không tồn tại trong events.',
  })
  events?: string[];

  @ApiPropertyOptional({ example: 'Máy chủ web chính' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(200)
  description?: string;
}

export class ApiWebhookUpdateDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsUrl(
    { protocols: ['https'], require_protocol: true, require_tld: true },
    { message: 'url phải là địa chỉ https:// công khai.' },
  )
  @MaxLength(500)
  url?: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsIn(EVENT_CHOICES, {
    each: true,
    message: 'Có sự kiện không tồn tại trong events.',
  })
  events?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(200)
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

/** Portal (signed in): a new key. */
export class CreateApiKeyDto {
  @ApiProperty({ example: 'Website bán hàng' })
  @IsString()
  @MinLength(1, { message: 'Hãy đặt tên cho key.' })
  @MaxLength(100)
  name!: string;

  @ApiProperty({ enum: ['live', 'test'] })
  @IsIn(['live', 'test'], { message: 'mode là "live" hoặc "test".' })
  mode!: 'live' | 'test';

  @ApiPropertyOptional({ type: [String], example: ['203.0.113.10'] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  ipAllowlist?: string[];
}

export class UpdateApiKeyDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name?: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  ipAllowlist?: string[];
}

export class PortalWebhookCreateDto extends ApiWebhookCreateDto {
  @ApiProperty({ enum: ['live', 'test'] })
  @IsIn(['live', 'test'], { message: 'mode là "live" hoặc "test".' })
  mode!: 'live' | 'test';
}

export class SetApiAccessDto {
  @ApiProperty()
  @IsBoolean()
  enabled!: boolean;
}
