import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Plan } from '../../plans/domain/plan';

const idType = Number;

export class OrderItem {
  @ApiProperty({ type: idType })
  id: number;

  @ApiProperty({ type: idType })
  orderId: number;

  @ApiProperty({ type: idType })
  planId: number;

  @ApiPropertyOptional({ type: () => Plan })
  plan?: Plan;

  @ApiPropertyOptional({ type: String })
  orderRequestId: string | null;

  @ApiPropertyOptional({ type: String })
  providerOrderId: string | null;

  @ApiPropertyOptional({ type: String })
  providerOrderCode: string | null;

  @ApiProperty({ type: String, example: 'pending' })
  status: string;

  @ApiProperty({ type: Number, example: 9.99 })
  price: number;

  @ApiProperty({ type: String, example: 'USD' })
  currency: string;

  @ApiProperty({ type: Number, example: 1 })
  quantity: number;

  @ApiProperty({ type: Number, example: 450000, description: 'Price in VND' })
  vndPrice: number;

  @ApiProperty({
    type: Number,
    example: 300000,
    description: 'Cost price in VND at time of purchase',
  })
  vndCostPrice: number;

  @ApiPropertyOptional({
    type: Number,
    example: 7,
    description: 'Number of days for multidate plans',
  })
  periodNum: number | null;

  @ApiPropertyOptional({
    type: Number,
    description:
      'The city page it was bought on, for the sales count of that page (vande-0612 #022)',
  })
  sourceDestinationId?: number | null;

  @ApiProperty({
    type: Number,
    description: 'Times the supplier was asked to take this line (vande #003)',
  })
  provisionAttempts?: number;

  @ApiProperty({
    type: String,
    nullable: true,
    description: "The supplier's last refusal; null once it takes the line",
  })
  lastProvisionError?: string | null;

  @ApiProperty({ type: Date, nullable: true })
  lastProvisionAttemptAt?: Date | null;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}
