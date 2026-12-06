import {
  BadRequestException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { CreateCouponDto } from './dto/create-coupon.dto';
import { UpdateCouponDto } from './dto/update-coupon.dto';
import { NullableType } from '../utils/types/nullable.type';
import { FilterCouponDto, SortCouponDto } from './dto/query-coupon.dto';
import { CouponRepository } from './infrastructure/persistence/coupon.repository';
import { Coupon } from './domain/coupon';
import { IPaginationOptions } from '../utils/types/pagination-options';
import {
  ValidateCouponDto,
  ValidateCouponResponseDto,
} from './dto/validate-coupon.dto';
import {
  computeCouponDiscount,
  effectiveDiscountPercent,
} from './coupon-discount';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { OrderEntity } from '../orders/infrastructure/persistence/relational/entities/order.entity';

/**
 * A code that is taken, said in Vietnamese (doitac-3010 #016): the error used
 * to carry only "codeAlreadyExists", and the CMS showed "API error: 422".
 */
function duplicateCodeError(code: string) {
  const message = `Mã giảm giá "${code.trim().toUpperCase()}" đã tồn tại trên hệ thống (đang dùng hoặc đã xoá), vui lòng chọn mã khác.`;
  return new UnprocessableEntityException({
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message,
    errors: { code: message },
  });
}

@Injectable()
export class CouponsService {
  constructor(
    private readonly couponRepository: CouponRepository,
    @InjectRepository(OrderEntity)
    private readonly orderRepo: Repository<OrderEntity>,
  ) {}

  async create(createCouponDto: CreateCouponDto): Promise<Coupon> {
    // A deleted code counts too: the database keeps it unique, and the save
    // then failed with an English error (doitac-3010 #016).
    const existing = await this.couponRepository.findByCode(
      createCouponDto.code.toUpperCase(),
      { withDeleted: true },
    );
    if (existing) throw duplicateCodeError(createCouponDto.code);

    return this.couponRepository.create({
      code: createCouponDto.code.toUpperCase(),
      discountPercent: createCouponDto.discountPercent,
      discountType: createCouponDto.discountType ?? 'percent',
      discountAmount: createCouponDto.discountAmount ?? 0,
      maxDiscountAmount: createCouponDto.maxDiscountAmount ?? null,
      maxUsage: createCouponDto.maxUsage ?? null,
      maxUsagePerUser: createCouponDto.maxUsagePerUser ?? null,
      usageCount: 0,
      minOrderAmount: createCouponDto.minOrderAmount ?? null,
      expiresAt: createCouponDto.expiresAt
        ? new Date(createCouponDto.expiresAt)
        : null,
      isActive: createCouponDto.isActive ?? true,
      isPopular: createCouponDto.isPopular ?? false,
      // Codes are listed on the cart page unless the admin says otherwise.
      isPublic: createCouponDto.isPublic ?? true,
      partnerId: createCouponDto.partnerId ?? null,
    } as Coupon);
  }

  findManyWithPagination({
    filterOptions,
    sortOptions,
    paginationOptions,
  }: {
    filterOptions?: FilterCouponDto | null;
    sortOptions?: SortCouponDto[] | null;
    paginationOptions: IPaginationOptions;
  }): Promise<[Coupon[], number]> {
    return this.couponRepository.findManyWithPagination({
      filterOptions,
      sortOptions,
      paginationOptions,
    });
  }

  findById(id: Coupon['id']): Promise<NullableType<Coupon>> {
    return this.couponRepository.findById(id);
  }

  findByCode(code: string): Promise<NullableType<Coupon>> {
    return this.couponRepository.findByCode(code.toUpperCase());
  }

  async update(
    id: Coupon['id'],
    updateCouponDto: UpdateCouponDto,
  ): Promise<Coupon | null> {
    const payload: Partial<Coupon> = {};
    if (updateCouponDto.code !== undefined) {
      const code = updateCouponDto.code.toUpperCase();
      const existing = await this.couponRepository.findByCode(code, {
        withDeleted: true,
      });
      if (existing && existing.id !== Number(id)) {
        throw duplicateCodeError(code);
      }
      payload.code = code;
    }
    if (updateCouponDto.discountPercent !== undefined)
      payload.discountPercent = updateCouponDto.discountPercent;
    if (updateCouponDto.discountType !== undefined)
      payload.discountType = updateCouponDto.discountType;
    if (updateCouponDto.discountAmount !== undefined)
      payload.discountAmount = updateCouponDto.discountAmount;
    if (updateCouponDto.maxDiscountAmount !== undefined)
      payload.maxDiscountAmount = updateCouponDto.maxDiscountAmount;
    if (updateCouponDto.maxUsage !== undefined)
      payload.maxUsage = updateCouponDto.maxUsage;
    if (updateCouponDto.maxUsagePerUser !== undefined)
      payload.maxUsagePerUser = updateCouponDto.maxUsagePerUser;
    if (updateCouponDto.minOrderAmount !== undefined)
      payload.minOrderAmount = updateCouponDto.minOrderAmount;
    if (updateCouponDto.expiresAt !== undefined)
      payload.expiresAt = updateCouponDto.expiresAt
        ? new Date(updateCouponDto.expiresAt)
        : null;
    if (updateCouponDto.isActive !== undefined)
      payload.isActive = updateCouponDto.isActive;
    if (updateCouponDto.isPopular !== undefined)
      payload.isPopular = updateCouponDto.isPopular;
    if (updateCouponDto.isPublic !== undefined)
      payload.isPublic = updateCouponDto.isPublic;
    if (updateCouponDto.partnerId !== undefined)
      payload.partnerId = updateCouponDto.partnerId;

    return this.couponRepository.update(id, payload);
  }

  async validateCoupon(
    dto: ValidateCouponDto,
    userId: number,
  ): Promise<ValidateCouponResponseDto> {
    const coupon = await this.couponRepository.findByCode(
      dto.code.toUpperCase(),
    );
    if (!coupon) {
      throw new NotFoundException('Coupon not found');
    }

    // A partner's code stops working while the partner is held or locked
    // (doitac-1410 #004).
    if (!coupon.isActive || coupon.suspendedAt) {
      throw new BadRequestException('Coupon is inactive');
    }

    if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) {
      throw new BadRequestException('Coupon has expired');
    }

    // Orders still waiting for payment count too (security 12/11/2026):
    // the limit was only checked here and only counted paid orders, so a
    // pile of pending orders all got the code and were all paid later.
    if (coupon.maxUsage !== null) {
      const pending = await this.orderRepo.count({
        where: { couponCode: coupon.code, status: 'pending' },
      });
      if (coupon.usageCount + pending >= coupon.maxUsage) {
        throw new BadRequestException('Coupon usage limit reached');
      }
    }

    if (coupon.maxUsagePerUser !== null) {
      const userUsageCount = await this.orderRepo.count({
        where: {
          userId,
          couponCode: coupon.code,
          status: In(['paid', 'pending']),
        },
      });
      if (userUsageCount >= coupon.maxUsagePerUser) {
        throw new BadRequestException(
          'You have reached the maximum usage for this coupon',
        );
      }
    }

    if (
      coupon.minOrderAmount !== null &&
      dto.orderAmount < coupon.minOrderAmount
    ) {
      throw new BadRequestException(
        `Minimum order amount is ${coupon.minOrderAmount}`,
      );
    }

    // Percentage, flat amount and "percent up to X" all resolve here (#082).
    const discountAmount = computeCouponDiscount(coupon, dto.orderAmount);
    const finalAmount =
      Math.round((dto.orderAmount - discountAmount) * 100) / 100;

    return {
      valid: true,
      discountPercent: coupon.discountPercent,
      discountType: coupon.discountType ?? 'percent',
      maxDiscountAmount: coupon.maxDiscountAmount ?? null,
      // The share actually taken off — a capped or flat code is no longer
      // described by its configured percentage.
      effectiveDiscountPercent: effectiveDiscountPercent(
        discountAmount,
        dto.orderAmount,
      ),
      discountAmount,
      finalAmount,
    };
  }

  /**
   * An admin placing orders for customers (vande-0612 #004): the code must
   * exist, be on, not expired, and have uses left for `orders` orders —
   * checked before any account or order is made. The per-customer limit and
   * the minimum order are checked per order, as at checkout.
   */
  async assertUsableForAdminOrders(code: string, orders = 1): Promise<string> {
    const coupon = await this.couponRepository.findByCode(code.toUpperCase());
    if (!coupon) {
      throw new BadRequestException(`Không tìm thấy voucher ${code}.`);
    }
    if (!coupon.isActive || coupon.suspendedAt) {
      throw new BadRequestException(`Voucher ${coupon.code} đang tắt.`);
    }
    if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) {
      throw new BadRequestException(`Voucher ${coupon.code} đã hết hạn.`);
    }
    if (coupon.maxUsage !== null) {
      const pending = await this.orderRepo.count({
        where: { couponCode: coupon.code, status: 'pending' },
      });
      const left = coupon.maxUsage - coupon.usageCount - pending;
      if (left < orders) {
        throw new BadRequestException(
          orders > 1
            ? `Voucher ${coupon.code} chỉ còn ${Math.max(0, left)} lượt, không đủ cho ${orders} đơn.`
            : `Voucher ${coupon.code} đã hết lượt dùng.`,
        );
      }
    }
    return coupon.code;
  }

  async applyCoupon(couponCode: string): Promise<void> {
    const coupon = await this.couponRepository.findByCode(
      couponCode.toUpperCase(),
    );
    if (coupon) {
      await this.couponRepository.incrementUsage(coupon.id);
    }
  }

  async releaseCoupon(couponCode: string): Promise<void> {
    // Feature 3.1 — counterpart of applyCoupon. Used when an order is
    // cancelled before payment so the buyer can re-use the same code.
    const coupon = await this.couponRepository.findByCode(
      couponCode.toUpperCase(),
    );
    if (coupon) {
      await this.couponRepository.decrementUsage(coupon.id);
    }
  }

  async remove(id: Coupon['id']): Promise<void> {
    await this.couponRepository.remove(id);
  }
}
