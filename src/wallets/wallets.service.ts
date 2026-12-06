import {
  BadRequestException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Brackets,
  DataSource,
  EntityManager,
  In,
  LessThan,
  Repository,
} from 'typeorm';
import { EsimsService } from '../esims/esims.service';
import { Order } from '../orders/domain/order';
import { OrderEntity } from '../orders/infrastructure/persistence/relational/entities/order.entity';
import { UserEntity } from '../users/infrastructure/persistence/relational/entities/user.entity';
import { RefundOrderDto } from './dto/admin-wallet.dto';
import {
  AdminWalletListItemDto,
  ReferralProfileDto,
  WalletMeDto,
  WalletTransactionDto,
} from './dto/wallet-response.dto';
import { OrderReferralEntity } from './infrastructure/persistence/relational/entities/order-referral.entity';
import { OrderRefundEntity } from './infrastructure/persistence/relational/entities/order-refund.entity';
import { UserReferralProfileEntity } from './infrastructure/persistence/relational/entities/user-referral-profile.entity';
import { UserWalletEntity } from './infrastructure/persistence/relational/entities/user-wallet.entity';
import { WalletHoldEntity } from './infrastructure/persistence/relational/entities/wallet-hold.entity';
import { WalletTransactionEntity } from './infrastructure/persistence/relational/entities/wallet-transaction.entity';
import { UserSpendTransactionEntity } from './infrastructure/persistence/relational/entities/user-spend-transaction.entity';
import { OrderType } from '../topup/topup.constants';
import { resolveTierSummary } from './tier/tier.resolver';
import { tierBands } from './tier/tier-bands';
import { calculateCumulativeReversalVnd } from './wallets.refund';
import {
  TierSourceEnum,
  UserSpendTransactionTypeEnum,
  MembershipTierCode,
} from './tier/tier.enum';
import {
  EXU_EXPIRY_DAYS,
  OrderReferralStatusEnum,
  OrderRefundModeEnum,
  OrderRefundStatusEnum,
  REFERRAL_MIN_ORDER_VND,
  WalletHoldStatusEnum,
  WalletStatusEnum,
  WalletTransactionTypeEnum,
} from './wallets.enum';

const HOLD_MINUTES = 30;

/**
 * Order statuses that prove a buyer has already completed a purchase, so a
 * referral code (first order only) must be refused. `paid` alone was too
 * narrow: a refunded or completed order is still a prior purchase.
 */
export const REFERRAL_BLOCKING_ORDER_STATUSES = [
  'paid',
  'completed',
  'refunded',
] as const;
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

/** A customer editing their own referral code: exactly 10 letters/digits. */
export const CUSTOMER_REFERRAL_CODE_PATTERN = /^[A-Z0-9]{10}$/;

/** An admin editing a customer's code: 3-50 letters/digits (#026). */
export const ADMIN_REFERRAL_CODE_PATTERN = /^[A-Z0-9]{3,50}$/;

export type ReferralValidationResult = {
  referralCode: string;
  referrerUserId: number;
  buyerDiscountVnd: number;
  rewardVnd: number;
  membershipTierSnapshot: MembershipTierCode;
  tierSourceSnapshot: TierSourceEnum;
};

type WalletTransactionInput = {
  sourceType?: string | null;
  sourceId?: string | null;
  orderId?: number | null;
  refUserId?: number | null;
  idempotencyKey?: string | null;
  reason?: string | null;
  metadata?: Record<string, unknown> | null;
  createdByAdminId?: number | null;
};

@Injectable()
export class WalletsService {
  private readonly logger = new Logger(WalletsService.name);

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(UserWalletEntity)
    private readonly walletRepository: Repository<UserWalletEntity>,
    @InjectRepository(WalletTransactionEntity)
    private readonly transactionRepository: Repository<WalletTransactionEntity>,
    @InjectRepository(WalletHoldEntity)
    private readonly holdRepository: Repository<WalletHoldEntity>,
    @InjectRepository(UserReferralProfileEntity)
    private readonly referralProfileRepository: Repository<UserReferralProfileEntity>,
    @InjectRepository(OrderReferralEntity)
    private readonly orderReferralRepository: Repository<OrderReferralEntity>,
    @InjectRepository(OrderRefundEntity)
    private readonly orderRefundRepository: Repository<OrderRefundEntity>,
    @InjectRepository(OrderEntity)
    private readonly orderRepository: Repository<OrderEntity>,
    @InjectRepository(UserEntity)
    private readonly userRepository: Repository<UserEntity>,
    @InjectRepository(UserSpendTransactionEntity)
    private readonly spendTransactionRepository: Repository<UserSpendTransactionEntity>,
    @Inject(forwardRef(() => EsimsService))
    private readonly esimsService: EsimsService,
  ) {}

  async getWalletSummary(userId: number): Promise<WalletMeDto> {
    const wallet = await this.getOrCreateWallet(userId);
    const availableBalanceVnd = await this.getAvailableBalance(userId);
    const expiresAt = wallet.expiresAt;
    const daysLeft = expiresAt
      ? Math.max(
          0,
          Math.ceil((expiresAt.getTime() - Date.now()) / MILLISECONDS_PER_DAY),
        )
      : null;

    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException(`User ${userId} not found`);
    const tierSummary = resolveTierSummary(
      Number(user.lifetimeSpendVnd ?? 0),
      user.tierOverride,
    );

    return {
      balanceVnd: Number(wallet.balanceVnd),
      availableBalanceVnd,
      status: wallet.status,
      expiresAt,
      daysLeft,
      lifetimeSpendVnd: Number(user.lifetimeSpendVnd ?? 0),
      automaticTier: tierSummary.automaticTier,
      membershipTier: tierSummary.membershipTier,
      tierSource: tierSummary.tierSource,
      cashbackPercent: tierSummary.benefits.cashbackPercent,
      referralRewardVnd: tierSummary.benefits.referralRewardVnd,
      refereeDiscountVnd: tierSummary.benefits.refereeDiscountVnd,
      tierBenefits: tierSummary.benefits,
      nextTier: tierSummary.nextTier,
      nextTierThresholdVnd: tierSummary.nextTierThresholdVnd,
      progressPercent: tierSummary.progressPercent,
    };
  }

  async getTransactions(
    userId: number,
    limit = 50,
  ): Promise<WalletTransactionDto[]> {
    const take = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const entities = await this.transactionRepository.find({
      where: { userId },
      order: { createdAt: 'DESC' },
      take,
    });

    return entities.map((entity) => ({
      id: entity.id,
      userId: entity.userId,
      type: entity.type,
      amountVnd: Number(entity.amountVnd),
      balanceAfterVnd: Number(entity.balanceAfterVnd),
      orderId: entity.orderId,
      reason: entity.reason,
      createdAt: entity.createdAt,
    }));
  }

  async listWallets(options: {
    page?: number;
    limit?: number;
    email?: string;
    /** Mã khách hàng as staff sees it — `KH-000123`; digits only carry meaning (#057). */
    customerCode?: string;
    /** Tên khách hàng, matched across first and last name (#057). */
    customerName?: string;
    /** Hạng khách hàng — the EFFECTIVE tier, same as the customer list (#057). */
    membershipTiers?: MembershipTierCode[];
  }): Promise<{
    data: AdminWalletListItemDto[];
    hasNextPage: boolean;
    totalCount: number;
  }> {
    const page = options.page || 1;
    const limit = Math.min(Math.max(options.limit || 10, 1), 200);

    const queryBuilder = this.walletRepository
      .createQueryBuilder('wallet')
      .leftJoinAndSelect('wallet.user', 'u');

    if (options.email) {
      queryBuilder.andWhere('u.email ILIKE :email', {
        email: `%${options.email}%`,
      });
    }

    if (options.customerCode) {
      // Same rule as the customer list: whatever separators were typed, only the
      // digits matter, and a code with none can match nothing.
      const digits = options.customerCode.replace(/\D/g, '');
      const userId = digits ? Number(digits) : 0;
      queryBuilder.andWhere('wallet."userId" = :customerId', {
        customerId: Number.isSafeInteger(userId) && userId > 0 ? userId : 0,
      });
    }

    if (options.customerName?.trim()) {
      const term = `%${options.customerName.trim()}%`;
      // Matched against the full name too, so "Nguyễn Văn A" finds a row whose
      // first and last name only match when joined.
      queryBuilder.andWhere(
        `(u."firstName" ILIKE :name
          OR u."lastName" ILIKE :name
          OR CONCAT(COALESCE(u."firstName", ''), ' ', COALESCE(u."lastName", '')) ILIKE :name)`,
        { name: term },
      );
    }

    if (options.membershipTiers?.length) {
      // The effective tier is `tierOverride ?? automaticTier(spend)` and is never
      // stored, so it becomes "pinned to this tier" OR "spend falls in its band" —
      // the same translation the customer list does, over the shared bands (#057).
      const bands = tierBands(options.membershipTiers);
      if (bands.length) {
        queryBuilder.andWhere(
          new Brackets((qb) => {
            qb.where('u."tierOverride" IN (:...pinnedTiers)', {
              pinnedTiers: bands.map((band) => band.tier),
            });
            bands.forEach((band, index) => {
              const floorKey = `tierFloor${index}`;
              if (band.ceilingVnd === null) {
                qb.orWhere(
                  `(u."tierOverride" IS NULL AND u."lifetimeSpendVnd" >= :${floorKey})`,
                  { [floorKey]: band.floorVnd },
                );
              } else {
                const ceilingKey = `tierCeiling${index}`;
                qb.orWhere(
                  `(u."tierOverride" IS NULL AND u."lifetimeSpendVnd" BETWEEN :${floorKey} AND :${ceilingKey})`,
                  { [floorKey]: band.floorVnd, [ceilingKey]: band.ceilingVnd },
                );
              }
            });
          }),
        );
      }
    }

    queryBuilder.orderBy('wallet.updatedAt', 'DESC');

    const totalCount = await queryBuilder.getCount();

    queryBuilder.skip((page - 1) * limit).take(limit);

    const wallets = await queryBuilder.getMany();

    const data = wallets.map((wallet) => ({
      id: wallet.id,
      userId: wallet.userId,
      user: wallet.user
        ? {
            id: wallet.user.id,
            email: wallet.user.email,
            firstName: wallet.user.firstName,
            lastName: wallet.user.lastName,
            // The tier the customer list shows, resolved the same way so the two
            // screens can be reconciled (#057).
            membershipTier: resolveTierSummary(
              Number(wallet.user.lifetimeSpendVnd ?? 0),
              wallet.user.tierOverride,
            ).membershipTier,
          }
        : null,
      balanceVnd: Number(wallet.balanceVnd),
      status: wallet.status,
      expiresAt: wallet.expiresAt,
      createdAt: wallet.createdAt,
      updatedAt: wallet.updatedAt,
    }));

    return {
      data,
      hasNextPage: page * limit < totalCount,
      totalCount,
    };
  }

  async getTransactionsForAdmin(
    userId: number,
    limit = 100,
  ): Promise<WalletTransactionDto[]> {
    const take = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const entities = await this.transactionRepository.find({
      where: { userId },
      order: { createdAt: 'DESC' },
      take,
    });

    return entities.map((entity) => ({
      id: entity.id,
      userId: entity.userId,
      type: entity.type,
      amountVnd: Number(entity.amountVnd),
      balanceAfterVnd: Number(entity.balanceAfterVnd),
      orderId: entity.orderId,
      reason: entity.reason,
      createdAt: entity.createdAt,
    }));
  }

  async getAllTransactionsForAdmin(params: {
    limit?: number;
    type?: string;
    email?: string;
  }): Promise<WalletTransactionDto[]> {
    const take = Math.min(Math.max(Number(params.limit) || 100, 1), 500);

    const queryBuilder = this.transactionRepository
      .createQueryBuilder('txn')
      .leftJoinAndSelect('txn.user', 'user')
      .orderBy('txn.createdAt', 'DESC')
      .take(take);

    if (params.type) {
      queryBuilder.andWhere('txn.type = :type', { type: params.type });
    }

    if (params.email) {
      queryBuilder.andWhere('user.email ILIKE :email', {
        email: `%${params.email}%`,
      });
    }

    const entities = await queryBuilder.getMany();

    return entities.map((entity) => ({
      id: entity.id,
      userId: entity.userId,
      type: entity.type,
      amountVnd: Number(entity.amountVnd),
      balanceAfterVnd: Number(entity.balanceAfterVnd),
      orderId: entity.orderId,
      reason: entity.reason,
      createdAt: entity.createdAt,
    }));
  }

  async getWalletForAdmin(userId: number): Promise<WalletMeDto> {
    return this.getWalletSummary(userId);
  }

  async getReferralProfile(userId: number): Promise<ReferralProfileDto> {
    const profile = await this.getOrCreateReferralProfile(userId);
    return {
      userId: profile.userId,
      code: profile.code,
      isActive: profile.isActive,
    };
  }

  async updateReferralCode(
    userId: number,
    newCode: string,
  ): Promise<ReferralProfileDto> {
    const code = newCode.trim().toUpperCase();

    if (!CUSTOMER_REFERRAL_CODE_PATTERN.test(code)) {
      throw new BadRequestException(
        'Mã giới thiệu phải đủ 10 ký tự, chỉ gồm chữ hoặc số.',
      );
    }

    return this.saveReferralCode(userId, code);
  }

  /**
   * Admin override of a customer's referral code (#026). Support hands out
   * short or vanity codes ("VIP", a partner's brand), so the 10-character rule
   * customers follow does not apply — only letters/digits, 3 to 50 of them.
   */
  async adminUpdateReferralCode(
    userId: number,
    newCode: string,
  ): Promise<ReferralProfileDto> {
    const code = newCode.trim().toUpperCase();

    if (!ADMIN_REFERRAL_CODE_PATTERN.test(code)) {
      throw new BadRequestException(
        'Mã giới thiệu phải từ 3 đến 50 ký tự, chỉ gồm chữ hoặc số.',
      );
    }

    return this.saveReferralCode(userId, code);
  }

  private async saveReferralCode(
    userId: number,
    code: string,
  ): Promise<ReferralProfileDto> {
    const profile = await this.getOrCreateReferralProfile(userId);

    // Check uniqueness
    const existing = await this.referralProfileRepository.findOne({
      where: { code },
    });
    if (existing && existing.userId !== userId) {
      throw new BadRequestException(
        'Mã giới thiệu này đã được sử dụng bởi người dùng khác.',
      );
    }

    profile.code = code;
    const saved = await this.referralProfileRepository.save(profile);

    return {
      userId: saved.userId,
      code: saved.code,
      isActive: saved.isActive,
    };
  }

  async validateReferralForOrder(
    userId: number,
    referralCode: string,
    subtotalVndPrice: number,
    hasCoupon: boolean,
  ): Promise<ReferralValidationResult> {
    if (hasCoupon) {
      throw new BadRequestException(
        'Mã giới thiệu không được áp dụng đồng thời với mã giảm giá khác.',
      );
    }

    if (subtotalVndPrice < REFERRAL_MIN_ORDER_VND) {
      throw new BadRequestException(
        'Mã giảm giá này không áp dụng cho đơn hàng có tổng giá trị dưới 100.000đ.',
      );
    }

    const code = referralCode.trim().toUpperCase();
    const profile = await this.referralProfileRepository.findOne({
      where: { code, isActive: true },
    });
    if (!profile) {
      throw new NotFoundException('Referral code not found');
    }

    // Check if referrer's wallet is locked
    const referrerWallet = await this.walletRepository.findOne({
      where: { userId: profile.userId },
    });
    if (referrerWallet && referrerWallet.status !== WalletStatusEnum.ACTIVE) {
      throw new BadRequestException('Mã giới thiệu này không còn hợp lệ.');
    }

    if (profile.userId === userId) {
      throw new BadRequestException(
        'Bạn không thể sử dụng mã giới thiệu của chính mình.',
      );
    }

    // A referral is first-order-only, so any order the buyer has already
    // settled disqualifies them — not just ones still sitting in `paid`.
    // Refunded and completed orders were previously invisible to this check,
    // which let returning buyers keep re-applying the discount.
    const paidOrders = await this.orderRepository.count({
      where: { userId, status: In([...REFERRAL_BLOCKING_ORDER_STATUSES]) },
    });
    if (paidOrders > 0) {
      throw new BadRequestException(
        'Mã giới thiệu chỉ áp dụng cho đơn hàng đầu tiên.',
      );
    }

    const referralBenefits = await this.orderReferralRepository.count({
      where: [
        { refereeUserId: userId, status: OrderReferralStatusEnum.PENDING },
        { refereeUserId: userId, status: OrderReferralStatusEnum.CREDITED },
      ],
    });
    if (referralBenefits > 0) {
      throw new BadRequestException('Bạn đã sử dụng mã giới thiệu trước đó.');
    }

    const referrer = await this.userRepository.findOne({
      where: { id: profile.userId },
    });
    if (!referrer) {
      throw new NotFoundException('Referrer not found');
    }
    const tierSummary = resolveTierSummary(
      Number(referrer.lifetimeSpendVnd ?? 0),
      referrer.tierOverride,
    );

    return {
      referralCode: code,
      referrerUserId: profile.userId,
      // By the tier of whoever referred them: the buyer has no order yet, and
      // the two rewards should match (vande-0411 #056).
      buyerDiscountVnd: tierSummary.benefits.refereeDiscountVnd,
      rewardVnd: tierSummary.benefits.referralRewardVnd,
      membershipTierSnapshot: tierSummary.membershipTier,
      tierSourceSnapshot: tierSummary.tierSource,
    };
  }

  async createOrderReferral(
    orderId: number,
    refereeUserId: number,
    referral: ReferralValidationResult,
  ): Promise<OrderReferralEntity> {
    const existing = await this.orderReferralRepository.findOne({
      where: { orderId },
    });
    if (existing) return existing;

    return this.orderReferralRepository.save(
      this.orderReferralRepository.create({
        orderId,
        referrerUserId: referral.referrerUserId,
        refereeUserId,
        referralCode: referral.referralCode,
        buyerDiscountVnd: referral.buyerDiscountVnd,
        rewardVnd: referral.rewardVnd,
        membershipTierSnapshot: referral.membershipTierSnapshot,
        tierSourceSnapshot: referral.tierSourceSnapshot,
        status: OrderReferralStatusEnum.PENDING,
      }),
    );
  }

  async createHold(
    orderId: number,
    userId: number,
    amountVnd: number,
  ): Promise<WalletHoldEntity | null> {
    const amount = Math.round(Number(amountVnd));
    if (amount <= 0) return null;

    return this.dataSource.transaction(async (manager) => {
      const holdRepo = manager.getRepository(WalletHoldEntity);
      const existing = await holdRepo.findOne({ where: { orderId } });
      if (existing) return existing;

      const wallet = await this.getOrCreateWalletWithManager(userId, manager);
      // Concurrent checkouts wait for each other here, so each sees the
      // holds the others made (security 12/11/2026: N parallel checkouts
      // each spent the whole balance and got N orders).
      await manager
        .getRepository(UserWalletEntity)
        .createQueryBuilder('wallet')
        .setLock('pessimistic_write')
        .where('wallet.id = :id', { id: wallet.id })
        .getOne();
      if (wallet.status !== WalletStatusEnum.ACTIVE) {
        throw new BadRequestException('Ví eXu đang bị khóa.');
      }

      const availableBalance = await this.getAvailableBalanceWithManager(
        userId,
        manager,
      );
      if (amount > availableBalance) {
        throw new BadRequestException('Số dư eXu không đủ.');
      }

      return holdRepo.save(
        holdRepo.create({
          walletId: wallet.id,
          userId,
          orderId,
          amountVnd: amount,
          status: WalletHoldStatusEnum.HELD,
          expiresAt: this.addMinutes(new Date(), HOLD_MINUTES),
        }),
      );
    });
  }

  async captureHoldForOrder(
    orderId: number,
  ): Promise<WalletTransactionEntity | null> {
    return this.dataSource.transaction(async (manager) => {
      const holdRepo = manager.getRepository(WalletHoldEntity);
      // Locked: two captures of one hold must not both go through.
      const hold = await holdRepo.findOne({
        where: { orderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!hold) return null;
      if (hold.status === WalletHoldStatusEnum.CAPTURED) return null;
      if (hold.status !== WalletHoldStatusEnum.HELD) return null;

      const transaction = await this.createTransactionWithManager(
        hold.userId,
        WalletTransactionTypeEnum.REDEMPTION_CAPTURE,
        -Number(hold.amountVnd),
        {
          orderId,
          sourceType: 'order',
          sourceId: String(orderId),
          idempotencyKey: `redemption_capture:${orderId}`,
          reason: 'Use eXu for order payment',
        },
        manager,
      );

      hold.status = WalletHoldStatusEnum.CAPTURED;
      await holdRepo.save(hold);
      return transaction;
    });
  }

  async releaseHoldForOrder(orderId: number): Promise<void> {
    const hold = await this.holdRepository.findOne({ where: { orderId } });
    if (!hold || hold.status !== WalletHoldStatusEnum.HELD) return;
    hold.status = WalletHoldStatusEnum.RELEASED;
    await this.holdRepository.save(hold);
  }

  /**
   * Feature 3.1 — Cancel a pending referral attached to an order. Used when
   * the buyer cancels the order before payment so the referral code can be
   * re-applied to a future order. Safe to call multiple times: only PENDING
   * referrals are flipped to REVERSED, anything else is a no-op.
   */
  async reversePendingReferralForOrder(orderId: number): Promise<void> {
    const referral = await this.orderReferralRepository.findOne({
      where: { orderId },
    });
    if (!referral) return;
    if (referral.status !== OrderReferralStatusEnum.PENDING) return;
    referral.status = OrderReferralStatusEnum.REVERSED;
    await this.orderReferralRepository.save(referral);
  }

  async completePaidOrderBenefits(order: Order): Promise<void> {
    // A topup runs no promotion of any kind (#032): no coupon, no referral
    // reward, no affiliate commission, no eXu cashback. The money still has to
    // move, though — the eXu the customer spent is captured either way, and it
    // is only the rewards below that are skipped.
    const isTopup = order.orderType === OrderType.TOPUP;

    // Lifetime spend is not one of the four programmes #032 excludes, and a
    // topup order carries `eligibleSpendVnd = 0` anyway, so it stays as it was.
    await this.recordPurchaseSpend(order);

    if (order.walletSpentVndAmount > 0) {
      await this.captureHoldForOrder(order.id);
    }

    // A distribution partner's own purchase earns no eXU cashback and no
    // referral reward (doitac-0911 #021): the agent price is the whole deal.
    if (order.paymentMethod === 'partner_wallet') {
      if (order.cashbackAmountVnd > 0) {
        this.logger.warn(
          `Order ${order.id} is a partner purchase carrying cashbackAmountVnd=${order.cashbackAmountVnd}; not credited (doitac-0911 #021)`,
        );
      }
      return;
    }

    // An order an admin places for a customer earns no eXU (vande-0612 #006):
    // no cashback and no referral reward. Its spend was recorded above, so
    // the customer's tier still moves as for any other order.
    if (order.paymentMethod === 'admin_manual') {
      if (order.cashbackAmountVnd > 0) {
        this.logger.warn(
          `Order ${order.id} was placed by an admin and carries cashbackAmountVnd=${order.cashbackAmountVnd}; not credited (vande-0612 #006)`,
        );
      }
      return;
    }

    if (isTopup) {
      // Guard, not an assumption: a topup order is created with these fields at
      // zero, but that is the only thing stopping a reward today. If a figure
      // ever lands on one — a bad migration, an admin edit, a future code path —
      // it must not turn into eXu.
      if (order.cashbackAmountVnd > 0) {
        this.logger.warn(
          `Order ${order.id} is a TOPUP carrying cashbackAmountVnd=${order.cashbackAmountVnd}; not credited (#032)`,
        );
      }
      return;
    }

    if (order.cashbackAmountVnd > 0 && !order.cashbackTransactionId) {
      const transaction = await this.createTransaction(
        order.userId,
        WalletTransactionTypeEnum.ORDER_CASHBACK,
        order.cashbackAmountVnd,
        {
          orderId: order.id,
          sourceType: 'order',
          sourceId: String(order.id),
          idempotencyKey: `order_cashback:${order.id}`,
          reason: `${order.cashbackPercentSnapshot}% eXu cashback for paid order`,
        },
      );
      await this.orderRepository.update(order.id, {
        cashbackTransactionId: transaction.id,
      });
    }

    const referral = await this.orderReferralRepository.findOne({
      where: { orderId: order.id },
    });
    if (
      referral &&
      referral.status === OrderReferralStatusEnum.PENDING &&
      !referral.rewardTransactionId
    ) {
      const transaction = await this.createTransaction(
        referral.referrerUserId,
        WalletTransactionTypeEnum.REFERRAL_REWARD,
        Number(referral.rewardVnd),
        {
          orderId: order.id,
          refUserId: referral.refereeUserId,
          sourceType: 'order_referral',
          sourceId: String(referral.id),
          idempotencyKey: `referral_reward:${order.id}`,
          reason: 'Referral reward for successful first order',
        },
      );
      referral.rewardTransactionId = transaction.id;
      referral.status = OrderReferralStatusEnum.CREDITED;
      await this.orderReferralRepository.save(referral);
    }
  }

  private async recordPurchaseSpend(order: Order): Promise<void> {
    const amountVnd = Math.max(
      0,
      Math.round(Number(order.eligibleSpendVnd ?? 0)),
    );
    if (amountVnd === 0) return;

    await this.dataSource.transaction(async (manager) => {
      const spendRepo = manager.getRepository(UserSpendTransactionEntity);
      const idempotencyKey = `lifetime_spend:purchase:${order.id}`;
      const existing = await spendRepo.findOne({ where: { idempotencyKey } });
      if (existing) return;

      const user = await manager.getRepository(UserEntity).findOne({
        where: { id: order.userId },
        lock: { mode: 'pessimistic_write' },
        // UserEntity has four eager relations, and a `find` loads them as LEFT
        // JOINs. Postgres rejects `FOR UPDATE` over the nullable side of an
        // outer join, so with the joins in place this row lock threw
        // "FOR UPDATE cannot be applied to the nullable side of an outer join"
        // and took the whole paid-order flow down with it. We only need the
        // row locked, never its relations.
        loadEagerRelations: false,
      });
      if (!user) throw new NotFoundException(`User ${order.userId} not found`);

      await spendRepo.save(
        spendRepo.create({
          userId: order.userId,
          orderId: order.id,
          refundId: null,
          type: UserSpendTransactionTypeEnum.PURCHASE,
          amountVnd,
          idempotencyKey,
          metadata: {
            membershipTier: order.membershipTierSnapshot,
            tierSource: order.tierSourceSnapshot,
          },
        }),
      );
      user.lifetimeSpendVnd = Number(user.lifetimeSpendVnd ?? 0) + amountVnd;
      await manager.getRepository(UserEntity).save(user);
    });
  }

  private async recordRefundSpend(
    order: Order,
    refund: OrderRefundEntity,
    refundedAmountVnd: number,
    totalOrderValue: number,
  ): Promise<void> {
    const eligibleSpendVnd = Math.max(
      0,
      Math.round(Number(order.eligibleSpendVnd ?? 0)),
    );
    if (eligibleSpendVnd === 0 || totalOrderValue <= 0) return;

    await this.dataSource.transaction(async (manager) => {
      const spendRepo = manager.getRepository(UserSpendTransactionEntity);
      const idempotencyKey = `lifetime_spend:refund:${refund.id}`;
      const existing = await spendRepo.findOne({ where: { idempotencyKey } });
      if (existing) return;

      const reversed = await spendRepo
        .createQueryBuilder('spend')
        .select('COALESCE(SUM(ABS(spend.amountVnd)), 0)', 'sum')
        .where('spend.orderId = :orderId', { orderId: order.id })
        .andWhere('spend.type = :type', {
          type: UserSpendTransactionTypeEnum.REFUND,
        })
        .getRawOne<{ sum: string }>();
      const alreadyReversedVnd = Number(reversed?.sum ?? 0);
      const reversalVnd = calculateCumulativeReversalVnd(
        eligibleSpendVnd,
        refundedAmountVnd,
        totalOrderValue,
        alreadyReversedVnd,
      );
      if (reversalVnd === 0) return;

      const user = await manager.getRepository(UserEntity).findOne({
        where: { id: order.userId },
        lock: { mode: 'pessimistic_write' },
        // UserEntity has four eager relations, and a `find` loads them as LEFT
        // JOINs. Postgres rejects `FOR UPDATE` over the nullable side of an
        // outer join, so with the joins in place this row lock threw
        // "FOR UPDATE cannot be applied to the nullable side of an outer join"
        // and took the whole paid-order flow down with it. We only need the
        // row locked, never its relations.
        loadEagerRelations: false,
      });
      if (!user) throw new NotFoundException(`User ${order.userId} not found`);

      await spendRepo.save(
        spendRepo.create({
          userId: order.userId,
          orderId: order.id,
          refundId: refund.id,
          type: UserSpendTransactionTypeEnum.REFUND,
          amountVnd: -reversalVnd,
          idempotencyKey,
          metadata: { refundedAmountVnd, totalOrderValue },
        }),
      );
      user.lifetimeSpendVnd = Math.max(
        0,
        Number(user.lifetimeSpendVnd ?? 0) - reversalVnd,
      );
      await manager.getRepository(UserEntity).save(user);
    });
  }

  private async getWalletBenefitReversalVnd(
    orderId: number,
    type: WalletTransactionTypeEnum,
    originalAmountVnd: number,
    refundedAmountVnd: number,
    totalOrderValue: number,
  ): Promise<number> {
    const reversed = await this.transactionRepository
      .createQueryBuilder('transaction')
      .select('COALESCE(SUM(ABS(transaction.amountVnd)), 0)', 'sum')
      .where('transaction.orderId = :orderId', { orderId })
      .andWhere('transaction.type = :type', { type })
      .getRawOne<{ sum: string }>();
    return calculateCumulativeReversalVnd(
      originalAmountVnd,
      refundedAmountVnd,
      totalOrderValue,
      Number(reversed?.sum ?? 0),
    );
  }

  async adminAdjustWallet(
    userId: number,
    amountVnd: number,
    reason: string | null,
    adminId: number,
  ): Promise<WalletTransactionEntity> {
    const amount = Math.round(Number(amountVnd));
    if (amount === 0) {
      throw new BadRequestException('amountVnd must be different from 0');
    }

    return this.createTransaction(
      userId,
      amount > 0
        ? WalletTransactionTypeEnum.MANUAL_CREDIT
        : WalletTransactionTypeEnum.MANUAL_DEBIT,
      amount,
      {
        sourceType: 'admin',
        sourceId: String(adminId),
        reason,
        createdByAdminId: adminId,
      },
    );
  }

  async cancelWalletBalance(
    userId: number,
    reason: string | null,
    adminId: number,
  ): Promise<WalletTransactionEntity | null> {
    const wallet = await this.getOrCreateWallet(userId);
    const balance = Number(wallet.balanceVnd);
    if (balance === 0) return null;

    return this.createTransaction(
      userId,
      WalletTransactionTypeEnum.MANUAL_CANCEL,
      -balance,
      {
        sourceType: 'admin',
        sourceId: String(adminId),
        reason,
        createdByAdminId: adminId,
      },
    );
  }

  async updateWalletStatus(
    userId: number,
    status: WalletStatusEnum,
  ): Promise<UserWalletEntity> {
    const wallet = await this.getOrCreateWallet(userId);
    wallet.status = status;
    return this.walletRepository.save(wallet);
  }

  /** What an order has refunded so far, into eXU and by bank transfer (#009). */
  async getRefundTotalsByOrderId(orderId: number): Promise<{
    walletVnd: number;
    directVnd: number;
    cashbackReversedVnd: number;
  }> {
    const refunds = await this.orderRefundRepository.find({
      where: { orderId },
    });
    const reversal = await this.transactionRepository
      .createQueryBuilder('transaction')
      .select('COALESCE(SUM(ABS(transaction.amountVnd)), 0)', 'sum')
      .where('transaction.orderId = :orderId', { orderId })
      .andWhere('transaction.type = :type', {
        type: WalletTransactionTypeEnum.ORDER_CASHBACK_REVERSAL,
      })
      .getRawOne<{ sum: string }>();
    let walletVnd = 0;
    let directVnd = 0;
    for (const refund of refunds) {
      if (refund.status !== OrderRefundStatusEnum.COMPLETED) continue;
      if (refund.mode === OrderRefundModeEnum.WALLET) {
        walletVnd += Number(refund.amountVnd) || 0;
      } else {
        directVnd += Number(refund.amountVnd) || 0;
      }
    }
    return {
      walletVnd,
      directVnd,
      cashbackReversedVnd: Number(reversal?.sum ?? 0),
    };
  }

  async refundOrder(
    order: Order,
    dto: RefundOrderDto,
    adminId: number,
  ): Promise<OrderRefundEntity> {
    // A failed order is refunded only for an eSIM it delivered anyway
    // (vande-1411 #009); OrdersService checks that.
    if (!['paid', 'refunded', 'failed'].includes(order.status)) {
      throw new BadRequestException('Only paid orders can be refunded');
    }
    // A failed order's eXU hold was released when it failed: only the cash
    // can come back, or the eXU would be given twice.
    const failed = order.status === 'failed';

    const amount = Math.round(Number(dto.amountVnd));
    if (amount <= 0) {
      throw new BadRequestException('Refund amount must be greater than 0');
    }

    // Total order value = cash paid + eXU spent
    const totalOrderValue =
      Number(order.payableVndPrice ?? order.vndPrice ?? 0) +
      (failed ? 0 : Number(order.walletSpentVndAmount ?? 0));
    const alreadyRefunded = Number(order.refundedAmountVnd ?? 0);

    if (amount > totalOrderValue - alreadyRefunded) {
      throw new BadRequestException(
        'Refund amount cannot exceed the remaining refundable amount',
      );
    }

    // Calculate how much goes back to eXU wallet vs external
    const walletSpent = failed ? 0 : Number(order.walletSpentVndAmount ?? 0);

    // Proportional refund: eXU portion = amount * (walletSpent / totalOrderValue)
    const exuRefundAmount =
      totalOrderValue > 0
        ? Math.round((amount * walletSpent) / totalOrderValue)
        : 0;
    const cashRefundAmount = amount - exuRefundAmount;

    const refund = await this.orderRefundRepository.save(
      this.orderRefundRepository.create({
        orderId: order.id,
        userId: order.userId,
        mode: dto.mode,
        amountVnd: amount,
        status: OrderRefundStatusEnum.COMPLETED,
        reason: dto.reason ?? null,
        adminNote: dto.adminNote ?? null,
        walletTransactionId: null,
        createdByAdminId: adminId,
      }),
    );

    const refundedAmountVnd = alreadyRefunded + amount;

    const cashbackAmountVnd = Number(order.cashbackAmountVnd ?? 0);
    const cashbackReversalVnd = await this.getWalletBenefitReversalVnd(
      order.id,
      WalletTransactionTypeEnum.ORDER_CASHBACK_REVERSAL,
      cashbackAmountVnd,
      refundedAmountVnd,
      totalOrderValue,
    );
    if (cashbackReversalVnd > 0) {
      await this.createTransaction(
        order.userId,
        WalletTransactionTypeEnum.ORDER_CASHBACK_REVERSAL,
        -cashbackReversalVnd,
        {
          orderId: order.id,
          sourceType: 'order_refund',
          sourceId: String(refund.id),
          idempotencyKey: `order_cashback_reversal:${refund.id}`,
          reason: 'Reverse order cashback proportionally after refund',
          metadata: { refundedAmountVnd, totalOrderValue },
          createdByAdminId: adminId,
        },
      );
    }
    if (cashbackAmountVnd > 0 && refundedAmountVnd >= totalOrderValue) {
      await this.orderRepository.update(order.id, {
        cashbackReversedAt: new Date(),
      });
    }

    const referral = await this.orderReferralRepository.findOne({
      where: { orderId: order.id },
    });
    if (referral && referral.status === OrderReferralStatusEnum.CREDITED) {
      const referralRewardVnd = Number(referral.rewardVnd ?? 0);
      const referralReversalVnd = await this.getWalletBenefitReversalVnd(
        order.id,
        WalletTransactionTypeEnum.REFERRAL_REWARD_REVERSAL,
        referralRewardVnd,
        refundedAmountVnd,
        totalOrderValue,
      );
      let reversedTransactionId = referral.reversedTransactionId;
      if (referralReversalVnd > 0) {
        const reverseTransaction = await this.createTransaction(
          referral.referrerUserId,
          WalletTransactionTypeEnum.REFERRAL_REWARD_REVERSAL,
          -referralReversalVnd,
          {
            orderId: order.id,
            refUserId: referral.refereeUserId,
            sourceType: 'order_refund',
            sourceId: String(refund.id),
            idempotencyKey: `referral_reward_reversal:${refund.id}`,
            reason: 'Reverse referral reward proportionally after refund',
            metadata: { refundedAmountVnd, totalOrderValue },
            createdByAdminId: adminId,
          },
        );
        reversedTransactionId = reverseTransaction.id;
      }
      if (refundedAmountVnd >= totalOrderValue) {
        if (!reversedTransactionId) {
          const lastReversal = await this.transactionRepository.findOne({
            where: {
              orderId: order.id,
              type: WalletTransactionTypeEnum.REFERRAL_REWARD_REVERSAL,
            },
            order: { createdAt: 'DESC' },
          });
          reversedTransactionId = lastReversal?.id ?? null;
        }
        referral.reversedTransactionId = reversedTransactionId;
        referral.status = OrderReferralStatusEnum.REVERSED;
        await this.orderReferralRepository.save(referral);
      }
    } else if (
      referral &&
      referral.status === OrderReferralStatusEnum.PENDING
    ) {
      referral.status = OrderReferralStatusEnum.REVERSED;
      await this.orderReferralRepository.save(referral);
    }

    // Refund eXU portion back to wallet (always, regardless of mode)
    if (exuRefundAmount > 0) {
      await this.createTransaction(
        order.userId,
        WalletTransactionTypeEnum.REFUND_TO_WALLET,
        exuRefundAmount,
        {
          orderId: order.id,
          sourceType: 'order_refund',
          sourceId: String(refund.id),
          idempotencyKey: `refund_exu_return:${refund.id}`,
          reason: 'Hoàn eXU đã sử dụng cho đơn hàng',
          createdByAdminId: adminId,
        },
      );
    }

    // Refund cash portion to wallet if mode is WALLET
    if (dto.mode === OrderRefundModeEnum.WALLET && cashRefundAmount > 0) {
      const walletTransaction = await this.createTransaction(
        order.userId,
        WalletTransactionTypeEnum.REFUND_TO_WALLET,
        cashRefundAmount,
        {
          orderId: order.id,
          sourceType: 'order_refund',
          sourceId: String(refund.id),
          idempotencyKey: `refund_to_wallet:${refund.id}`,
          reason: dto.reason ?? 'Refund to eXu wallet',
          createdByAdminId: adminId,
        },
      );
      refund.walletTransactionId = walletTransaction.id;
      await this.orderRefundRepository.save(refund);
    }

    await this.recordRefundSpend(
      order,
      refund,
      refundedAmountVnd,
      totalOrderValue,
    );
    const isFullyRefunded = refundedAmountVnd >= totalOrderValue;
    await this.orderRepository.update(order.id, {
      status: isFullyRefunded ? 'refunded' : 'paid',
      refundStatus: OrderRefundStatusEnum.COMPLETED,
      refundedAmountVnd,
    });

    if (!isFullyRefunded) return refund;

    // Mark all eSIMs tied to this order as `refunded` so they no longer
    // appear in the user's /my/list. Failure here must NOT block the refund —
    // the wallet/order side is already committed.
    try {
      const affected = await this.esimsService.markRefundedByOrderId(order.id);
      this.logger.log(
        `Marked ${affected} eSIM(s) as refunded for order ${order.id}`,
      );
    } catch (err) {
      this.logger.error(
        `Failed to mark eSIMs as refunded for order ${order.id}: ${(err as Error).message}`,
      );
    }

    return refund;
  }

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async expireWallets(): Promise<void> {
    const wallets = await this.walletRepository.find({
      where: {
        status: WalletStatusEnum.ACTIVE,
        expiresAt: LessThan(new Date()),
      },
    });

    for (const wallet of wallets) {
      const balance = Number(wallet.balanceVnd);
      if (balance <= 0) continue;
      await this.createTransaction(
        wallet.userId,
        WalletTransactionTypeEnum.EXPIRY_DEBIT,
        -balance,
        {
          sourceType: 'expiry',
          sourceId: wallet.expiresAt?.toISOString() ?? String(wallet.id),
          idempotencyKey: `wallet_expiry:${wallet.id}:${wallet.expiresAt?.toISOString() ?? 'unknown'}`,
          reason: 'eXu expired after 365 days',
        },
      );
    }
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async expireHolds(): Promise<void> {
    await this.holdRepository.update(
      {
        status: WalletHoldStatusEnum.HELD,
        expiresAt: LessThan(new Date()),
      },
      { status: WalletHoldStatusEnum.EXPIRED },
    );
  }

  private async getOrCreateWallet(userId: number): Promise<UserWalletEntity> {
    return this.dataSource.transaction((manager) =>
      this.getOrCreateWalletWithManager(userId, manager),
    );
  }

  private async getOrCreateWalletWithManager(
    userId: number,
    manager: EntityManager,
  ): Promise<UserWalletEntity> {
    const walletRepo = manager.getRepository(UserWalletEntity);
    let wallet = await walletRepo.findOne({ where: { userId } });
    if (!wallet) {
      wallet = await walletRepo.save(
        walletRepo.create({
          userId,
          balanceVnd: 0,
          status: WalletStatusEnum.ACTIVE,
          expiresAt: null,
        }),
      );
    }
    return wallet;
  }

  private async getOrCreateReferralProfile(
    userId: number,
  ): Promise<UserReferralProfileEntity> {
    let profile = await this.referralProfileRepository.findOne({
      where: { userId },
    });
    if (profile) return profile;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = this.generateReferralCode(userId);
      try {
        profile = await this.referralProfileRepository.save(
          this.referralProfileRepository.create({
            userId,
            code,
            isActive: true,
          }),
        );
        return profile;
      } catch (error) {
        if (attempt === 4) throw error;
      }
    }

    throw new BadRequestException('Could not generate referral code');
  }

  private async getAvailableBalance(userId: number): Promise<number> {
    return this.dataSource.transaction((manager) =>
      this.getAvailableBalanceWithManager(userId, manager),
    );
  }

  private async getAvailableBalanceWithManager(
    userId: number,
    manager: EntityManager,
  ): Promise<number> {
    const wallet = await this.getOrCreateWalletWithManager(userId, manager);
    if (wallet.status !== WalletStatusEnum.ACTIVE) return 0;
    if (wallet.expiresAt && wallet.expiresAt.getTime() < Date.now()) return 0;

    const activeHolds = await manager
      .getRepository(WalletHoldEntity)
      .createQueryBuilder('hold')
      .select('COALESCE(SUM(hold.amountVnd), 0)', 'sum')
      .where('hold.userId = :userId', { userId })
      .andWhere('hold.status = :status', { status: WalletHoldStatusEnum.HELD })
      .andWhere('hold.expiresAt > :now', { now: new Date() })
      .getRawOne<{ sum: string }>();

    return Math.max(
      0,
      Number(wallet.balanceVnd) - Number(activeHolds?.sum ?? 0),
    );
  }

  private async createTransaction(
    userId: number,
    type: WalletTransactionTypeEnum,
    amountVnd: number,
    input: WalletTransactionInput,
  ): Promise<WalletTransactionEntity> {
    return this.dataSource.transaction((manager) =>
      this.createTransactionWithManager(
        userId,
        type,
        amountVnd,
        input,
        manager,
      ),
    );
  }

  private async createTransactionWithManager(
    userId: number,
    type: WalletTransactionTypeEnum,
    amountVnd: number,
    input: WalletTransactionInput,
    manager: EntityManager,
  ): Promise<WalletTransactionEntity> {
    const amount = Math.round(Number(amountVnd));
    if (amount === 0) {
      throw new BadRequestException('Wallet transaction amount cannot be 0');
    }

    const transactionRepo = manager.getRepository(WalletTransactionEntity);
    if (input.idempotencyKey) {
      const existing = await transactionRepo.findOne({
        where: { idempotencyKey: input.idempotencyKey },
      });
      if (existing) return existing;
    }

    const wallet = await this.getOrCreateWalletWithManager(userId, manager);
    const balanceAfterVnd = Number(wallet.balanceVnd) + amount;
    wallet.balanceVnd = balanceAfterVnd;
    if (this.shouldResetExpiry(type, amount)) {
      wallet.expiresAt = this.addDays(new Date(), EXU_EXPIRY_DAYS);
    }
    await manager.getRepository(UserWalletEntity).save(wallet);

    return transactionRepo.save(
      transactionRepo.create({
        walletId: wallet.id,
        userId,
        type,
        amountVnd: amount,
        balanceAfterVnd,
        sourceType: input.sourceType ?? null,
        sourceId: input.sourceId ?? null,
        orderId: input.orderId ?? null,
        refUserId: input.refUserId ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        reason: input.reason ?? null,
        metadata: input.metadata ?? null,
        createdByAdminId: input.createdByAdminId ?? null,
      }),
    );
  }

  private shouldResetExpiry(
    type: WalletTransactionTypeEnum,
    amountVnd: number,
  ): boolean {
    if (amountVnd <= 0) return false;
    return [
      WalletTransactionTypeEnum.ORDER_CASHBACK,
      WalletTransactionTypeEnum.REFERRAL_REWARD,
      WalletTransactionTypeEnum.REFUND_TO_WALLET,
      WalletTransactionTypeEnum.MANUAL_CREDIT,
    ].includes(type);
  }

  private generateReferralCode(userId: number): string {
    const random = Math.random().toString(36).slice(2, 8).toUpperCase();
    return `EXU${userId}${random}`.slice(0, 20);
  }

  private addDays(date: Date, days: number): Date {
    return new Date(date.getTime() + days * MILLISECONDS_PER_DAY);
  }

  private addMinutes(date: Date, minutes: number): Date {
    return new Date(date.getTime() + minutes * 60 * 1000);
  }
}
