import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

const idType = Number;

export class RegionRef {
  @ApiProperty({ type: Number })
  id: number;

  @ApiProperty({ type: String })
  name: string;

  @ApiProperty({ type: String })
  slug: string;

  @ApiPropertyOptional({ type: String })
  slugVi: string | null;

  @ApiPropertyOptional({ type: String })
  avatarUrl: string | null;
}

export class Destination {
  @ApiProperty({
    type: idType,
  })
  id: number;

  @ApiProperty({
    type: String,
    example: 'Japan',
  })
  name: string;

  @ApiProperty({
    type: String,
    example: 'japan',
  })
  slug: string;

  @ApiPropertyOptional({
    type: String,
    example: 'nhat-ban',
  })
  slugVi: string | null;

  @ApiProperty({
    type: String,
    example: 'JP',
  })
  countryCode: string;

  @ApiPropertyOptional({ type: Number, example: 1 })
  parentId: number | null;

  /**
   * On the page of a city under a country ("Hà Nội" under Vietnam): the
   * country, whose plans the city sells and whose name the cart shows
   * (vande-0612 #022).
   */
  @ApiPropertyOptional({ type: Object })
  parent?: {
    id: number;
    name: string;
    title: string | null;
    titleVi: string | null;
    slug: string;
    slugVi: string | null;
    flagUrl: string | null;
  } | null;

  @ApiPropertyOptional({
    type: String,
    example: 'https://example.com/flags/jp.png',
  })
  flagUrl: string | null;

  @ApiPropertyOptional({
    type: String,
    example: 'https://example.com/avatars/japan.png',
  })
  avatarUrl: string | null;

  @ApiPropertyOptional({
    type: String,
    example: 'japan nippon tokyo',
  })
  keySearch: string | null;

  @ApiProperty({
    type: Boolean,
    example: false,
  })
  isPopular: boolean;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description:
      'Place among the five on the home page on a phone (vande-1411 #021).',
  })
  mobileHomeRank?: number | null;

  @ApiPropertyOptional({
    type: String,
    enum: ['travel', 'local'],
    description: 'Travel, or a domestic eSIM carrier page (vande-1411 #025).',
  })
  esimType?: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Supplier of a local destination, "vietnamobile-noidia".',
  })
  localProvider?: string | null;

  @ApiProperty({
    type: Boolean,
    example: true,
  })
  isActive: boolean;

  @ApiPropertyOptional({
    type: String,
    example: 'High-speed 4G/5G coverage across Japan',
  })
  description: string | null;

  @ApiPropertyOptional({
    type: String,
    example: 'Phủ sóng 4G/5G tốc độ cao trên toàn Nhật Bản',
  })
  descriptionVi: string | null;

  @ApiPropertyOptional({
    type: String,
    example: 'airalo,esimaccess',
  })
  providers?: string | null;

  @ApiPropertyOptional({
    type: String,
    example: 'eSIM Japan - Fast Mobile Data Plans',
  })
  title: string | null;

  @ApiPropertyOptional({
    type: String,
    example: 'eSIM Nhật Bản - Gói Data Tốc Độ Cao Giá Rẻ',
  })
  titleVi: string | null;

  @ApiPropertyOptional({
    type: String,
    example: '<p>Install the eSIM <strong>before</strong> you leave.</p>',
    description:
      'Note shown at the top of the website page, sanitised HTML (doitac-1410 #078).',
  })
  notice?: string | null;

  @ApiPropertyOptional({
    type: String,
    example: '<p>Cài eSIM <strong>trước</strong> khi khởi hành.</p>',
  })
  noticeVi?: string | null;

  @ApiPropertyOptional({ type: () => [RegionRef] })
  regions?: RegionRef[];

  @ApiPropertyOptional({ type: Number, example: 100000 })
  fromPrice?: number | null;

  /** In a list: plans on sale now (vande-1411 #031). */
  planCount?: number;

  @ApiProperty({
    type: Number,
    example: 350,
    description:
      "Units sold across this destination's plans, recounted hourly (#053).",
  })
  /** Written by the recount job only, so new destinations leave it to the DB default. */
  soldCount?: number;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;

  @ApiProperty()
  deletedAt: Date;
}
