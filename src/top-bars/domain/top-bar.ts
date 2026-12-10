import { ApiProperty } from '@nestjs/swagger';

export class TopBar {
  @ApiProperty({
    type: () => String,
    nullable: false,
  })
  url: string;

  @ApiProperty({
    type: () => String,
    nullable: false,
  })
  buttonContent: string;

  @ApiProperty({
    type: () => String,
    nullable: false,
  })
  title: string;

  @ApiProperty({
    type: () => String,
    nullable: false,
  })
  language: string;

  @ApiProperty({
    type: () => String,
    nullable: true,
  })
  icon?: string | null;

  @ApiProperty({
    type: Boolean,
    description:
      'Shown on the site. Off keeps the bar for later (vande-0612 #024).',
  })
  isActive: boolean;

  @ApiProperty({
    type: String,
  })
  id: string;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}
