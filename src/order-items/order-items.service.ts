import { Injectable } from '@nestjs/common';
import { CreateOrderItemDto } from './dto/create-order-item.dto';
import { UpdateOrderItemDto } from './dto/update-order-item.dto';
import { NullableType } from '../utils/types/nullable.type';
import {
  FilterOrderItemDto,
  SortOrderItemDto,
} from './dto/query-order-item.dto';
import { OrderItemRepository } from './infrastructure/persistence/order-item.repository';
import { OrderItem } from './domain/order-item';
import { IPaginationOptions } from '../utils/types/pagination-options';

@Injectable()
export class OrderItemsService {
  constructor(private readonly orderItemsRepository: OrderItemRepository) {}

  async create(createOrderItemDto: CreateOrderItemDto): Promise<OrderItem> {
    return this.orderItemsRepository.create({
      orderId: createOrderItemDto.orderId,
      planId: createOrderItemDto.planId,
      orderRequestId: createOrderItemDto.orderRequestId ?? null,
      providerOrderId: createOrderItemDto.providerOrderId ?? null,
      providerOrderCode: createOrderItemDto.providerOrderCode ?? null,
      status: createOrderItemDto.status ?? 'pending',
      price: createOrderItemDto.price,
      currency: createOrderItemDto.currency,
      quantity: createOrderItemDto.quantity ?? 1,
      vndPrice: createOrderItemDto.vndPrice ?? 0,
      vndCostPrice: createOrderItemDto.vndCostPrice ?? 0,
      periodNum: createOrderItemDto.periodNum ?? null,
      sourceDestinationId: createOrderItemDto.sourceDestinationId ?? null,
    });
  }

  findManyWithPagination({
    filterOptions,
    sortOptions,
    paginationOptions,
  }: {
    filterOptions?: FilterOrderItemDto | null;
    sortOptions?: SortOrderItemDto[] | null;
    paginationOptions: IPaginationOptions;
  }): Promise<[OrderItem[], number]> {
    return this.orderItemsRepository.findManyWithPagination({
      filterOptions,
      sortOptions,
      paginationOptions,
    });
  }

  findById(id: OrderItem['id']): Promise<NullableType<OrderItem>> {
    return this.orderItemsRepository.findById(id);
  }

  findByOrderId(orderId: number): Promise<OrderItem[]> {
    return this.orderItemsRepository.findByOrderId(orderId);
  }

  countByOrderIds(orderIds: number[]): Promise<Map<number, number>> {
    return this.orderItemsRepository.countByOrderIds(orderIds);
  }

  /** Total eSIMs per order — quantities summed, not lines counted (#064). */
  countProvisionErrorsByOrderIds(
    orderIds: number[],
  ): Promise<Map<number, number>> {
    return this.orderItemsRepository.countProvisionErrorsByOrderIds(orderIds);
  }

  sumQuantityByOrderIds(orderIds: number[]): Promise<Map<number, number>> {
    return this.orderItemsRepository.sumQuantityByOrderIds(orderIds);
  }

  findByOrderRequestId(orderRequestId: string): Promise<OrderItem[]> {
    return this.orderItemsRepository.findByOrderRequestId(orderRequestId);
  }

  findUnplacedForRetry(params: {
    providers: string[];
    since: Date;
    maxAttempts: number;
  }): Promise<(OrderItem & { provider: string })[]> {
    return this.orderItemsRepository.findUnplacedForRetry(params);
  }

  findPendingByProvider(provider: string): Promise<OrderItem[]> {
    return this.orderItemsRepository.findPendingByProvider(provider);
  }

  async update(
    id: OrderItem['id'],
    updateOrderItemDto: UpdateOrderItemDto,
  ): Promise<OrderItem | null> {
    return this.orderItemsRepository.update(id, {
      orderId: updateOrderItemDto.orderId,
      planId: updateOrderItemDto.planId,
      orderRequestId: updateOrderItemDto.orderRequestId,
      providerOrderId: updateOrderItemDto.providerOrderId,
      providerOrderCode: updateOrderItemDto.providerOrderCode,
      status: updateOrderItemDto.status,
      price: updateOrderItemDto.price,
      currency: updateOrderItemDto.currency,
      quantity: updateOrderItemDto.quantity,
    });
  }

  /** The supplier's answer to one try at ordering this line (vande #003). */
  recordProvision(
    id: OrderItem['id'],
    fields: Pick<
      OrderItem,
      'provisionAttempts' | 'lastProvisionError' | 'lastProvisionAttemptAt'
    >,
  ): Promise<OrderItem | null> {
    return this.orderItemsRepository.update(id, fields);
  }

  async remove(id: OrderItem['id']): Promise<void> {
    await this.orderItemsRepository.remove(id);
  }
}
