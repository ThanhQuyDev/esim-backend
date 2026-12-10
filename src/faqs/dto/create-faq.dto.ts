import {
  // decorators here

  IsString,
  IsNumber,
  IsBoolean,
  IsOptional,
  IsArray,
} from 'class-validator';

import {
  // decorators here
  ApiProperty,
} from '@nestjs/swagger';

export class CreateFaqDto {
  @ApiProperty({
    required: false,
    type: () => String,
  })
  @IsOptional()
  @IsString()
  url?: string | null;

  /** Several pages for one question (vande-0612 #040); wins over `url`. */
  @ApiProperty({ required: false, type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  urls?: string[];

  @ApiProperty({
    required: true,
    type: () => String,
  })
  @IsString()
  language: string;

  @ApiProperty({
    required: false,
    type: () => Boolean,
  })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiProperty({
    required: true,
    type: () => Number,
  })
  @IsNumber()
  sortOrder: number;

  @ApiProperty({
    required: true,
    type: () => String,
  })
  @IsString()
  answer: string;

  @ApiProperty({
    required: true,
    type: () => String,
  })
  @IsString()
  question: string;

  // Don't forget to use the class-validator decorators in the DTO properties.
}
