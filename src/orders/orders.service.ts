import {
  loadSurchargePercents,
  surchargeFactor,
} from '../provider-surcharges/surcharge-percent';
import { esimLifecycleSql, esimLifecycleStatus } from '../esims/esim-lifecycle';
import {
  discountedRetailVnd,
  MarginTier,
  multidayRetailVnd,
} from '../plans/multiday-price';
import { planPurchaseKind } from '../plans/plan-purchase-kind';
import { PARTNER_WALLET_PAYMENT_METHOD } from '../topup/topup.constants';
import {
  ALL_RETRY_PROVIDERS,
  AUTO_RETRY_WINDOW_HOURS,
  MAX_PROVISION_ATTEMPTS,
  RETRY_LINES_PER_RUN,
  isRateLimited,
  nextAutoRetryAt,
  autoRetryStopReason,
  provisionErrorText,
  retryStaggerMs,
} from './provision-retry';
import {
  PACING_EMAIL_DEFAULT,
  PACING_FILE_DEFAULT,
  PACING_MAX_SEC,
  pacingGapMs,
  pacingRange,
  pacingSchedule,
  type PacingRange,
} from './provision-pacing';
import { deviceInfo, deviceType, storedUserAgent } from '../utils/device-info';
import { isPlanRefundable } from '../plans/plan-refund-policy';
import {
  airaloRefundOutcome,
  AiraloRefundReason,
} from '../esim-providers/airalo/airalo-refund';
import { Esim } from '../esims/domain/esim';
import {
  allocateDiscount,
  netLineVnd,
  netUnitVnd,
  orderDiscountVnd,
  PricedLine,
  refundedCostVnd,
} from './order-refund-values';
import { OrderItem } from '../order-items/domain/order-item';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
  forwardRef,
} from '@nestjs/common';
import { Cron, CronExpression, Interval } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { CreateOrderDto } from './dto/create-order.dto';
import { UpdateOrderDto } from './dto/update-order.dto';
import { SubmitOrderDto } from './dto/submit-order.dto';
import { NullableType } from '../utils/types/nullable.type';
import { FilterOrderDto, SortOrderDto } from './dto/query-order.dto';
import { OrderRepository } from './infrastructure/persistence/order.repository';
import { Order } from './domain/order';
import { IPaginationOptions } from '../utils/types/pagination-options';
import { PlansService } from '../plans/plans.service';
import { OrderItemsService } from '../order-items/order-items.service';
import { AiraloService } from '../esim-providers/airalo/airalo.service';
import { EsimAccessService } from '../esim-providers/esimaccess/esimaccess.service';
import { GadgetKoreaService } from '../esim-providers/gadgetkorea/gadgetkorea.service';
import { MicroEsimService } from '../esim-providers/microesim/microesim.service';
import { BillionService } from '../esim-providers/billion/billion.service';
import { parseBillionPlanId } from '../esim-providers/billion/billion-catalogue';
import {
  AfterSaleUpdate,
  FINAL_AFTER_SALE_STATUSES,
  afterSaleFromF020,
  afterSaleNote,
  afterSaleReasonLabel,
} from '../esim-providers/billion/billion-after-sale';
import { AllConfigType } from '../config/config.type';
import { CouponsService } from '../coupons/coupons.service';
import { EsimsService } from '../esims/esims.service';
import { UserOrderDetailDto } from './dto/user-order-detail.dto';
import {
  AdminOrderDetailDto,
  AdminOrderTopupDto,
} from './dto/admin-order-detail.dto';
import { CartsService } from '../carts/carts.service';
import { MailService } from '../mail/mail.service';
import { UsersService } from '../users/users.service';
import { ExchangeRateService } from '../plans/exchange-rate.service';
import { User } from '../users/domain/user';
import { CreateUserDto } from '../users/dto/create-user.dto';
import { RoleEnum } from '../roles/roles.enum';
import { StatusEnum } from '../statuses/statuses.enum';
import { Plan } from '../plans/domain/plan';
import { WalletsService } from '../wallets/wallets.service';
import type { ReferralValidationResult } from '../wallets/wallets.service';
import { RefundOrderDto } from '../wallets/dto/admin-wallet.dto';
import { OrderRefundModeEnum } from '../wallets/wallets.enum';
import {
  MembershipTierEnum,
  TierSourceEnum,
  MembershipTierCode,
} from '../wallets/tier/tier.enum';
import { InvoiceRepository } from '../invoices/infrastructure/persistence/invoice.repository';
import { InvoiceStatus } from '../invoices/invoices.enum';
import {
  PartnersService,
  type AttributionTrace,
} from '../partners/partners.service';
import { SessionShapeEnum } from '../partners/partners.enum';
import { generateOrderNumber } from '../utils/order-number';
import { parseOrderImportFile } from '../utils/order-import-file';
import { ipLocation, publicIp } from './buyer-location';
import { orderTrafficFields } from './traffic-source';
import { PENDING_ORDER_TTL_MINUTES } from './pending-order-ttl';
import { randomBytes } from 'crypto';
import { downloadFilename } from '../utils/download-filename';
import { activationDeadlineFromDays } from '../plans/plan-activation';
import {
  BULK_ORDER_MAX_ROWS,
  BulkEsimRow,
  BulkOrderTag,
  buildBulkEsimList,
  bulkEmailInterval,
  ESIM_STATE_LABEL,
} from './bulk-esim-list';
import { checkoutLocaleOf, isPaymentUsdIssue } from './payment-usd';

/**
 * What share of an order a commission came to (#095).
 *
 * The commission row stores dong, not a percentage — the rate can change per
 * tier and per campaign — so the figure an admin sees is worked out against
 * the money the order actually took, which is the number they are checking it
 * against anyway.
 */
/**
 * "Tỷ lệ trên giá trị đơn" of an affiliate commission (#014, test round 4).
 *
 * The rate the commission was set at wins when it was recorded. Otherwise it
 * is worked out against what the customer PAID (cash + eXU) — the value the
 * commission is calculated on. It used to divide by the list total before
 * the partner's coupon, so a 7% partner read "6.9%" on every discounted
 * order (44 240 ÷ 642 000 instead of ÷ 632 000).
 */
export function commissionShareOfOrder(
  earnedCommissionVnd: number,
  order: {
    vndPrice?: number | string | null;
    payableVndPrice?: number | string | null;
    walletSpentVndAmount?: number | string | null;
    subtotalVndPrice?: number | string | null;
  },
  percentSnapshot?: number | null,
): number {
  // Four decimals, never one (vande #007): "18.1%" of 2 121 000 is 383 901,
  // 299đ short of the 384 200 actually paid; 18.1141% is the exact share.
  if (percentSnapshot != null && Number(percentSnapshot) > 0) {
    return Math.round(Number(percentSnapshot) * 10_000) / 10_000;
  }
  const paid =
    Number(order.payableVndPrice ?? order.vndPrice ?? 0) +
    Number(order.walletSpentVndAmount ?? 0);
  const base = paid > 0 ? paid : Number(order.subtotalVndPrice ?? 0);
  if (!(base > 0) || !(earnedCommissionVnd > 0)) return 0;
  return Math.round((earnedCommissionVnd / base) * 1_000_000) / 10_000;
}

function getPlanPeriodMultiplier(
  plan: Plan,
  periodNum?: number | null,
): number {
  if (!plan.isAbleMultidate) return 1;
  return Math.max(1, Math.round(Number(periodNum ?? 1)));
}

export function getDiscountedVndPrice(
  plan: Plan,
  periodNum?: number | null,
  /** Margin tiers: a day pass is priced on its whole cost (vande #014). */
  tiers?: MarginTier[] | null,
): number {
  return discountedRetailVnd(plan, periodNum, tiers);
}

/**
 * Price of a plan in DOLLARS.
 *
 * `plan.price` is dollars for API suppliers but VND for local inventory, so
 * reading it directly recorded a đồng figure as USD on the order — roughly a
 * 25,000x overstatement on Viettel and other domestic plans (#037). `usdPrice`
 * is maintained in dollars for every provider by the hourly exchange-rate job.
 *
 * Falls back to 0 rather than to `price` for local plans: a missing dollar
 * figure is obvious, a VND number labelled USD is not.
 */
export function getPlanUsdPrice(
  plan: Plan,
  periodNum?: number | null,
  tiers?: MarginTier[] | null,
): number {
  const multiplier = getPlanPeriodMultiplier(plan, periodNum);
  const usd = Number(plan.usdPrice ?? 0);

  // A multi-day pass in dollars at the same ratio as its đồng price (#014).
  const perDayVnd = Number(plan.vndPrice ?? 0);
  if (usd > 0 && multiplier > 1 && tiers?.length && perDayVnd > 0) {
    const totalVnd = multidayRetailVnd(plan, multiplier, tiers);
    return Math.round(((usd * totalVnd) / perDayVnd) * 100) / 100;
  }
  if (usd > 0) return usd * multiplier;
  if (plan.isLocalInventory) return 0;

  return plan.price * multiplier;
}

/** What a list row says about an eSIM that has not come (vande-0411 #011). */
export function missingEsimReason(line: {
  orderRequestId?: string | null;
  lastProvisionError?: string | null;
}): string {
  if (line.orderRequestId) return 'Nhà cung cấp đang cấp, chưa có eSIM';
  return line.lastProvisionError
    ? 'LỖI: nhà cung cấp chưa nhận đơn'
    : 'Chưa có eSIM';
}

/**
 * What one line unit costs esim.vn in đồng, to the đồng and with the supplier's
 * tax/fee: the same figure the plan list shows and the price comparison reads
 * (vande-0411 #004). The bare `costPrice` left out the fee, so a Gadget Korea or
 * Billion order showed a cost 20 % below the plan's and overstated its profit.
 */
export function getPlanUnitCostVnd(
  plan: Plan,
  periodNum: number | null | undefined,
  vndRate: number | null | undefined,
  /**
   * The supplier's tax/fee as a factor (vande-1411 #006). `vndCostExact`
   * already has it; the fallbacks below did not, so an order of a plan whose
   * đồng figures the rate job had not filled yet — every Billion plan just
   * after a catalogue sync — kept its cost without the 20% on top, and the
   * overview counted that as profit.
   */
  surcharge = 1,
): number {
  const days = getPlanPeriodMultiplier(plan, periodNum);
  const exact = Number(plan.vndCostExact ?? 0);
  if (exact > 0) return Math.round(exact * days);
  const cost = Number(plan.costPrice ?? 0) * days * surcharge;
  if (plan.isLocalInventory || plan.currency === 'VND') return Math.round(cost);
  return vndRate ? Math.round(cost * vndRate) : 0;
}

type OrderPlanDetail = SubmitOrderDto['items'][number] & { plan: Plan };

type OrderPricing = {
  totalAmount: number;
  discountAmount: number;
  finalAmount: number;
  couponCode: string | null;
  subtotalVndPrice: number;
  couponDiscountVndAmount: number;
  referralCode: string | null;
  referrerUserId: number | null;
  referralDiscountVndAmount: number;
  walletSpentVndAmount: number;
  payableVndPrice: number;
  cashbackAmountVnd: number;
  membershipTierSnapshot: MembershipTierCode;
  tierSourceSnapshot: TierSourceEnum;
  cashbackPercentSnapshot: number;
  eligibleSpendVnd: number;
  referral?: ReferralValidationResult;
};

/**
 * Data and duration spelled out in a topup package code, e.g.
 * "change-plus-7days-3gb-topup" → { "3 GB", 7 } (#021).
 */
export function topupFromPackageCode(code: string): {
  dataText: string | null;
  durationDays: number | null;
} {
  const days = code.match(/(\d+)\s*days?\b/i);
  const data = code.match(/(\d+(?:\.\d+)?)\s*(gb|mb)\b/i);
  return {
    dataText: data ? `${data[1]} ${data[2].toUpperCase()}` : null,
    durationDays: days ? Number(days[1]) : null,
  };
}

/**
 * The dates of a local eSIM from the moment it is sold (vande-0411 #046). No
 * Vietnamese carrier reports them, and it is running once bought: created,
 * installed and activated are the sale, and it ends its days later. A domestic
 * eSIM too, 360 days from the sale rather than the date in the import file.
 */
export function localEsimExpiry(
  plan: { durationDays?: number | null },
  soldAt: Date = new Date(),
): {
  createdAt: Date;
  installedAt: Date;
  activatedAt: Date;
  expiresAt?: Date;
} {
  const days = Number(plan.durationDays ?? 0);
  return {
    createdAt: soldAt,
    installedAt: soldAt,
    activatedAt: soldAt,
    ...(days > 0
      ? { expiresAt: new Date(soldAt.getTime() + days * 86_400_000) }
      : {}),
  };
}

/**
 * The address the buyer typed for their eSIM at checkout (doitac-1410 #066),
 * cleaned up; null when none was given or it is not an email, so the eSIM
 * falls back to the account's own address.
 */
export function checkoutDeliveryEmail(
  email: string | null | undefined,
): string | null {
  const value = String(email ?? '')
    .trim()
    .toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : null;
}

/** "Đặt đơn hộ khách": an order an admin places and marks paid. */
const ADMIN_MANUAL_PAYMENT = 'admin_manual';

/** Failed orders are kept in the list this long (vande-0612 #008: 3 months). */
export const FAILED_ORDER_KEEP_DAYS = 90;

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly orderRepository: OrderRepository,
    private readonly plansService: PlansService,
    private readonly orderItemsService: OrderItemsService,
    private readonly airaloService: AiraloService,
    private readonly esimAccessService: EsimAccessService,
    private readonly gadgetKoreaService: GadgetKoreaService,
    private readonly microEsimService: MicroEsimService,
    private readonly billionService: BillionService,
    private readonly configService: ConfigService<AllConfigType>,
    @Inject(forwardRef(() => CouponsService))
    private readonly couponsService: CouponsService,
    private readonly esimsService: EsimsService,
    private readonly cartsService: CartsService,
    private readonly mailService: MailService,
    private readonly usersService: UsersService,
    private readonly walletsService: WalletsService,
    private readonly invoiceRepository: InvoiceRepository,
    private readonly partnersService: PartnersService,
    private readonly exchangeRateService: ExchangeRateService,
    /**
     * Chỉ dùng để định giá lại dòng hàng của đơn đối tác (#046) — repository
     * của order_item không có `vndPrice` trong DTO cập nhật.
     */
    private readonly dataSource: DataSource,
  ) {}

  /**
   * Resolve an optional KOL partner-link code (from checkout, sourced from the
   * `esim_partner_link` cookie set at /go/[code]) into partner attribution
   * fields for the new order. Independent of coupon/referral — a buyer can
   * have both a discount code AND arrive via a KOL link.
   *
   * `clickedAt` is when the buyer last opened the link. The partner only earns
   * on an order placed within the window of their tier (#037); the check itself
   * lives in `PartnersService.resolveLinkForAttribution`, which falls back to
   * the click log when the checkout sends no stamp.
   *
   * `partnerClickId` is the sturdier signal: an id the server minted at the
   * click and put in the redirect URL, so an iOS browser that dropped the
   * cookie still credits the partner (#039).
   */
  private async resolvePartnerAttribution(
    partnerLinkCode?: string | null,
    clickedAt?: string | null,
    couponCode?: string | null,
    buyerUserId?: number | null,
    partnerClickId?: string | null,
    ipHash?: string | null,
    userAgent?: string | null,
  ): Promise<{
    partnerLinkCode: string | null;
    attributedPartnerId: number | null;
    linkId: number | null;
    trace?: AttributionTrace;
  }> {
    // The precedence rules themselves (#033, #034, #035, #038) live in
    // PartnersService, where they can be read — and tested — in one piece.
    return this.partnersService.resolveOrderAttribution({
      linkCode: partnerLinkCode ?? null,
      clickedAt: clickedAt ?? null,
      clickId: partnerClickId ?? null,
      couponCode: couponCode ?? null,
      buyerUserId: buyerUserId ?? null,
      ipHash: ipHash ?? null,
      userAgent: userAgent ?? null,
    });
  }

  /**
   * Fraud-watch signals for an affiliate order (#036, #040).
   *
   * The order is never refused: the brief says it still earns the commission.
   * What it gets is a mark, so an admin reviewing a partner can see that these
   * orders came from one device or one network rather than from an audience.
   */
  private async resolveFraudSignals(
    attributedPartnerId: number | null,
    visitorId: string | null,
    ipHash: string | null,
    clickId?: string | null,
    userAgent?: string | null,
  ): Promise<{
    visitorId: string | null;
    ipHash: string | null;
    warning: string | null;
  }> {
    if (!attributedPartnerId) {
      return { visitorId, ipHash, warning: null };
    }

    const warnings: string[] = [];

    if (visitorId || ipHash) {
      const seenBefore = await this.partnersService.hasOrderFromSameOrigin(
        attributedPartnerId,
        visitorId,
        ipHash,
      );
      if (seenBefore) warnings.push('same_device_or_ip');
    }

    // The partner's own computer or network (doitac-1410 #025): compared with
    // where the partner was seen using the portal, not only with their other
    // orders.
    if (ipHash) {
      try {
        const own = await this.partnersService.matchPartnerOrigin(
          attributedPartnerId,
          ipHash,
          userAgent ?? null,
        );
        if (own === 'device') warnings.push('partner_device');
        else if (own === 'ip') warnings.push('partner_ip');
      } catch (err) {
        this.logger?.error(
          `resolveFraudSignals: partner origin check failed: ${(err as Error).message}`,
        );
      }
    }

    // What the session looked like on the way here (#040): an order that never
    // opened a plan, or opened twenty in ten seconds, is worth a look.
    const shape = await this.partnersService.evaluateSessionShape({
      visitorId,
      clickId,
    });
    if (shape && shape !== SessionShapeEnum.NATURAL) warnings.push(shape);

    // How the click itself looked (doitac-3010 #020): a bot dressed as a
    // browser gets past the redirect, but its score follows it to the order.
    try {
      if (await this.partnersService.clickBotSignals(clickId)) {
        warnings.push('bot_click');
      }
    } catch (err) {
      this.logger?.error(
        `resolveFraudSignals: click bot check failed: ${(err as Error).message}`,
      );
    }

    return {
      visitorId,
      ipHash,
      warning: warnings.length ? warnings.join(',') : null,
    };
  }

  /**
   * Create the PENDING commission snapshot for a newly-created order that
   * carries partner attribution. Errors are logged but never propagated —
   * commission bookkeeping must not block order placement.
   */
  private async createPendingCommissionIfAttributed(
    order: Order,
    attribution: { attributedPartnerId: number | null; linkId: number | null },
    /** Email and phone typed at checkout (doitac-1410 #027). */
    contact: { email?: string | null; phone?: string | null } = {},
  ): Promise<void> {
    if (!attribution.attributedPartnerId) return;
    try {
      await this.partnersService.createPendingCommissionForOrder({
        orderId: order.id,
        partnerId: attribution.attributedPartnerId,
        linkId: attribution.linkId,
        // Lets the partners module refuse a partner buying through their own
        // link (#095).
        buyerUserId: order.userId,
        // Top-ups earn no commission (#025).
        orderType: order.orderType,
        // Commission base is the order value AFTER discounts but BEFORE the
        // buyer's eXU wallet spend: eXU is the customer paying with store
        // credit, not a discount, so it must not shrink what the partner earns.
        // `payableVndPrice` subtracts it, `eligibleSpendVnd` does not.
        orderValueVnd:
          order.eligibleSpendVnd ??
          order.payableVndPrice ??
          order.vndPrice ??
          0,
        // A partner's own code is paid out of their commission (#060).
        couponCode: order.couponCode ?? null,
        // Self-referral is caught on what was typed at checkout too (#027).
        contactEmail: contact.email ?? null,
        contactPhone: contact.phone ?? null,
        couponDiscountVnd: Number(order.couponDiscountVndAmount ?? 0),
        // Counts only once paid (doitac-3010 #002); `finalizePaidOrder`
        // switches it on.
        paid: order.status === 'paid' || order.status === 'completed',
      });
    } catch (err) {
      this.logger.error(
        `Failed to create pending partner commission for order ${order.id}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Persist the optional invoice request that comes alongside a checkout payload.
   * Errors are logged but never propagate — invoice creation must not block
   * order placement / payment.
   */
  private async createInvoiceForCheckoutIfRequested(
    order: Order,
    invoiceDto: SubmitOrderDto['invoice'],
  ): Promise<void> {
    if (!invoiceDto) return;
    try {
      await this.invoiceRepository.create({
        status: InvoiceStatus.PENDING,
        companyName: invoiceDto.companyName,
        taxCode: invoiceDto.taxCode,
        address: invoiceDto.address,
        invoicePhone: invoiceDto.invoicePhone,
        invoiceEmail: invoiceDto.invoiceEmail,
        orderId: order.id,
        order,
      });
      this.logger.log(
        `Invoice request stored for order ${order.orderNumber} (id=${order.id})`,
      );
    } catch (err) {
      this.logger.error(
        `Failed to create invoice for order ${order.orderNumber}: ${(err as Error).message}`,
      );
    }
  }

  create(createOrderDto: CreateOrderDto): Promise<Order> {
    return this.orderRepository.create({
      userId: createOrderDto.userId,
      orderNumber: createOrderDto.orderNumber,
      status: createOrderDto.status ?? 'pending',
      totalAmount: createOrderDto.totalAmount,
      currency: createOrderDto.currency,
      paymentMethod: createOrderDto.paymentMethod,
      paymentId: createOrderDto.paymentId,
      couponCode: null,
      discountAmount: 0,
      vndPrice: 0,
      vndCostPrice: 0,
      subtotalVndPrice: 0,
      couponDiscountVndAmount: 0,
      referralCode: null,
      referrerUserId: null,
      partnerLinkCode: null,
      attributedPartnerId: null,
      referralDiscountVndAmount: 0,
      walletSpentVndAmount: 0,
      payableVndPrice: 0,
      cashbackAmountVnd: 0,
      membershipTierSnapshot: MembershipTierEnum.TRAVELER,
      tierSourceSnapshot: TierSourceEnum.AUTOMATIC,
      cashbackPercentSnapshot: 2,
      eligibleSpendVnd: 0,
      cashbackTransactionId: null,
      cashbackReversedAt: null,
      refundStatus: null,
      refundedAmountVnd: 0,
    });
  }

  /**
   * Refuses an order of more local eSIMs (Viettel, domestic carriers) than
   * are left (vande-1411 #008). The cart used to let the quantity past the
   * stock and the order went through; the eSIMs that did not exist were
   * never delivered.
   */
  private async assertLocalStock(
    planDetails: { quantity: number; plan: Plan }[],
  ): Promise<void> {
    const wanted = new Map<number, { quantity: number; plan: Plan }>();
    for (const item of planDetails) {
      if (!item.plan.isLocalInventory) continue;
      const id = Number(item.plan.id);
      const prev = wanted.get(id);
      wanted.set(id, {
        plan: item.plan,
        quantity: (prev?.quantity ?? 0) + Number(item.quantity ?? 0),
      });
    }
    if (!wanted.size) return;
    const stock = await this.plansService.stockByPlanIds([...wanted.keys()]);
    for (const [id, { plan, quantity }] of wanted) {
      const left = Number(stock[id] ?? 0);
      if (quantity > left) {
        const name = plan.standardName || plan.name || `#${id}`;
        throw new BadRequestException(
          left > 0
            ? `Gói "${name}" chỉ còn ${left} eSIM, vui lòng giảm số lượng.`
            : `Gói "${name}" đã hết eSIM, vui lòng chọn gói khác.`,
        );
      }
    }
  }

  async submitOrder(
    userId: number,
    dto: SubmitOrderDto,
    /** Hashed network address of the buyer, for fraud watching (#036). */
    clientIpHash?: string | null,
    /** The buyer's user agent, for the device backstop in #039. */
    clientUserAgent?: string | null,
    /** The buyer's address itself, for "Vị trí & IP" (vande #058). */
    clientIp?: string | null,
  ): Promise<Order> {
    // Save phone number to user profile
    if (dto.phoneNumber) {
      try {
        await this.usersService.update(userId, {
          phoneNumber: dto.phoneNumber,
        });
      } catch {
        // Non-blocking: phone save failure should not block order
      }
    }

    // 1. Resolve all plans and validate
    const planDetails = await Promise.all(
      dto.items.map(async (item) => {
        // Never charge a plan at its bare cost (vande #078).
        const plan = await this.plansService.findForSale(item.planId);
        if (!plan) {
          throw new NotFoundException(`Plan ${item.planId} not found`);
        }
        // A plan taken off sale (a provider removed, like Japan Travel SIM in
        // #008, or dropped by the catalogue sync) could still sit in a cart;
        // charging for it would sell an eSIM nobody delivers.
        if (!plan.isActive) {
          throw new BadRequestException(
            `Plan ${item.planId} is no longer on sale`,
          );
        }
        return { ...item, plan };
      }),
    );
    // No more local eSIMs than there are (vande-1411 #008).
    await this.assertLocalStock(planDetails);

    const pricing = await this.calculateOrderPricing(userId, dto, planDetails);
    // An order an admin places for a customer is a direct sale (doitac-3010
    // #003): no partner, rate or commission, even when the customer once came
    // through a partner's link.
    const attribution =
      dto.paymentMethod === ADMIN_MANUAL_PAYMENT
        ? { partnerLinkCode: null, attributedPartnerId: null, linkId: null }
        : await this.resolvePartnerAttribution(
            dto.partnerLinkCode,
            dto.partnerLinkClickedAt,
            pricing.couponCode,
            userId,
            dto.partnerClickId,
            clientIpHash,
            clientUserAgent,
          );

    // Same device or network as another order for this partner still earns the
    // commission, but is flagged for review (#036).
    const fraudSignals = await this.resolveFraudSignals(
      attribution.attributedPartnerId,
      dto.visitorId ?? null,
      clientIpHash ?? null,
      dto.partnerClickId ?? null,
      clientUserAgent ?? null,
    );

    // 3. Create order
    const orderNumber = generateOrderNumber();
    const order = await this.orderRepository.create({
      userId,
      orderNumber,
      status: 'pending',
      totalAmount: pricing.finalAmount,
      // `totalAmount` is always dollars (#017): a VND plan's currency here
      // labelled a dollar figure as đồng on manual / partner orders.
      currency: 'USD',
      // "Email nhận eSIM" typed at checkout (doitac-1410 #066): the QR codes
      // go there rather than to the account that is signed in.
      deliveryEmail: checkoutDeliveryEmail(dto.email),
      paymentMethod: dto.paymentMethod ?? null,
      paymentId: dto.paymentId ?? null,
      couponCode: pricing.couponCode,
      discountAmount: pricing.discountAmount,
      vndPrice: pricing.payableVndPrice,
      vndCostPrice: 0,
      subtotalVndPrice: pricing.subtotalVndPrice,
      couponDiscountVndAmount: pricing.couponDiscountVndAmount,
      referralCode: pricing.referralCode,
      referrerUserId: pricing.referrerUserId,
      partnerLinkCode: attribution.partnerLinkCode,
      attributedPartnerId: attribution.attributedPartnerId,
      buyerIpHash: fraudSignals.ipHash,
      buyerIp: publicIp(clientIp),
      buyerLocation: await ipLocation(clientIp),
      // "Nguồn truy cập" (vande-0411 #052).
      ...orderTrafficFields(dto.trafficSignals, clientUserAgent),
      // English checkout = prices read in $ (doitac-3010 #043).
      checkoutLocale: checkoutLocaleOf(dto.locale),
      buyerVisitorId: fraudSignals.visitorId,
      attributionWarning: fraudSignals.warning,
      // "Thiết bị" on the order and the overview chart (doitac-1410 #082, #083).
      userAgent: storedUserAgent(clientUserAgent),
      deviceType: deviceType(clientUserAgent),
      referralDiscountVndAmount: pricing.referralDiscountVndAmount,
      walletSpentVndAmount: pricing.walletSpentVndAmount,
      payableVndPrice: pricing.payableVndPrice,
      // An order an admin places for a customer earns no eXU (vande-0612
      // #006); the spend still counts towards the customer's tier.
      cashbackAmountVnd:
        dto.paymentMethod === ADMIN_MANUAL_PAYMENT
          ? 0
          : pricing.cashbackAmountVnd,
      membershipTierSnapshot: pricing.membershipTierSnapshot,
      tierSourceSnapshot: pricing.tierSourceSnapshot,
      cashbackPercentSnapshot: pricing.cashbackPercentSnapshot,
      eligibleSpendVnd: pricing.eligibleSpendVnd,
      cashbackTransactionId: null,
      cashbackReversedAt: null,
      refundStatus: null,
      refundedAmountVnd: 0,
    });

    // Which clicks and codes were weighed for the partner (doitac-3010 #022).
    if ('trace' in attribution) {
      await this.partnersService.saveAttributionTrace(
        order.id,
        attribution.trace,
      );
    }

    if (pricing.referral) {
      await this.walletsService.createOrderReferral(
        order.id,
        userId,
        pricing.referral,
      );
    }

    if (pricing.walletSpentVndAmount > 0) {
      await this.walletsService.createHold(
        order.id,
        userId,
        pricing.walletSpentVndAmount,
      );
    }

    await this.createPendingCommissionIfAttributed(order, attribution, {
      email: dto.email ?? null,
      phone: dto.phoneNumber ?? null,
    });

    // 4. Group items by provider
    const airaloItems = planDetails.filter((i) => i.plan.provider === 'airalo');
    const esimAccessItems = planDetails.filter(
      (i) => i.plan.provider === 'esimaccess',
    );
    const gadgetKoreaItems = planDetails.filter(
      (i) => i.plan.provider === 'gadgetkorea',
    );
    const localItems = planDetails.filter((i) => i.plan.isLocalInventory);

    // 5. Call Airalo API — one call per plan
    for (const item of airaloItems) {
      let orderRequestId: string | null = null;
      try {
        const backendDomain = this.configService.getOrThrow(
          'app.backendDomain',
          { infer: true },
        );
        const webhookUrl = `${backendDomain}/api/v1/webhooks/airalo`;
        this.logger.log(`Airalo webhook URL: ${webhookUrl}`);

        const result = await this.airaloService.submitOrderAsync({
          packageId: item.plan.providerPlanId,
          quantity: item.quantity,
          type: 'sim',
          webhookUrl,
        });
        orderRequestId = result.request_id ?? null;
      } catch (err) {
        this.logger.error(
          `Airalo order failed for plan ${item.planId}: ${(err as Error).message}`,
        );
      }

      await this.orderItemsService.create({
        orderId: order.id,
        planId: item.planId,
        orderRequestId,
        status: 'pending',
        price: item.plan.price,
        currency: dto.currency,
        quantity: item.quantity,
      });
    }

    // 6. Call EsimAccess API — one call for all esimaccess items
    if (esimAccessItems.length > 0) {
      const txnId = `${orderNumber}-esimaccess`;

      let esimAccessOrderNo: string | null = null;
      try {
        const result = await this.esimAccessService.submitPlanOrder({
          transactionId: txnId,
          // Day passes are charged for every day bought (#013, round 4).
          lines: esimAccessItems.map((i) => ({
            packageCode: i.plan.providerPlanId,
            count: i.quantity,
            unitPriceUsd: Number(i.plan.costPrice),
            periodNum: i.periodNum,
          })),
        });
        esimAccessOrderNo = result.orderNo ?? null;
      } catch (err) {
        this.logger.error(`EsimAccess order failed: ${(err as Error).message}`);
      }

      for (const item of esimAccessItems) {
        await this.orderItemsService.create({
          orderId: order.id,
          planId: item.planId,
          orderRequestId: esimAccessOrderNo,
          status: 'pending',
          price: item.plan.price,
          currency: dto.currency,
          quantity: item.quantity,
          periodNum: item.periodNum ?? null,
        });
      }
    }

    // 7. Call Gadget Korea API — one call for all gadgetkorea items.
    // The provider returns one topupId per unit (qty 2 → 2 topupIds), and the
    // webhook fires once per topupId. So we expand each line into one
    // order-item per unit (quantity = 1), each bound to its own topupId, to
    // keep a strict 1:1 mapping (order-item → topupId → eSIM webhook).
    if (gadgetKoreaItems.length > 0) {
      const gkOrderId = `${orderNumber}-gk`;
      // optionId -> queue of topupIds (one entry per unit)
      const topupIdsByOption = new Map<string, string[]>();
      try {
        const result = await this.gadgetKoreaService.submitOrder({
          orderId: gkOrderId,
          products: gadgetKoreaItems.map((i) => ({
            optionId: i.plan.providerPlanId.toLowerCase(),
            qty: i.quantity,
          })),
        });
        // result.products: [{ topupId, optionId }] — one per unit
        for (const p of result.products ?? []) {
          if (p.topupId && p.optionId) {
            const key = p.optionId.toLowerCase();
            const queue = topupIdsByOption.get(key) ?? [];
            queue.push(p.topupId);
            topupIdsByOption.set(key, queue);
          }
        }
      } catch (err) {
        this.logger.error(
          `Gadget Korea order failed: ${(err as Error).message}`,
        );
      }

      for (const item of gadgetKoreaItems) {
        const queue =
          topupIdsByOption.get(item.plan.providerPlanId.toLowerCase()) ?? [];
        for (let u = 0; u < item.quantity; u++) {
          const topupId = queue.shift() ?? null;
          await this.orderItemsService.create({
            orderId: order.id,
            planId: item.planId,
            orderRequestId: topupId,
            status: 'pending',
            price: item.plan.price,
            currency: dto.currency,
            quantity: 1,
          });
        }
      }
    }

    // 9. Local providers (esimvn) — assign available esims from inventory
    const localOrderItemIds: number[] = [];
    for (const item of localItems) {
      const orderItem = await this.orderItemsService.create({
        orderId: order.id,
        planId: item.planId,
        orderRequestId: null,
        status: 'pending',
        price: item.plan.price,
        currency: dto.currency,
        quantity: item.quantity,
      });

      try {
        const availableEsims = await this.esimsService.findAvailableByPlanId(
          item.planId,
          item.quantity,
        );

        if (availableEsims.length < item.quantity) {
          this.logger.warn(
            `Not enough local esims for plan ${item.planId}: need ${item.quantity}, found ${availableEsims.length}`,
          );
        }

        for (const esim of availableEsims) {
          await this.esimsService.update(esim.id, {
            orderItemId: orderItem.id,
            userId,
            status: 'sold',
          });
          await this.esimsService.stampLocalSale(
            esim.id,
            localEsimExpiry(item.plan),
          );
        }

        if (availableEsims.length >= item.quantity) {
          await this.orderItemsService.update(orderItem.id, {
            status: 'completed',
          });
          localOrderItemIds.push(orderItem.id);
        }
      } catch (err) {
        this.logger.error(
          `Local esim assignment failed for plan ${item.planId}: ${(err as Error).message}`,
        );
      }
    }

    // Increment coupon usage after order created
    if (pricing.couponCode) {
      await this.couponsService.applyCoupon(pricing.couponCode);
    }

    await this.cartsService.clearCart(userId);

    // Send esim purchase email for local items
    await this.sendEsimPurchaseEmails(
      userId,
      orderNumber,
      localOrderItemIds,
      localItems,
    );

    // Persist optional invoice request (customer ticked "Xuất hóa đơn" at checkout)
    await this.createInvoiceForCheckoutIfRequested(order, dto.invoice);

    return order;
  }

  async createPendingOrder(
    userId: number,
    dto: SubmitOrderDto,
    orderNumber: string,
    vndRate?: number,
    /** Hashed network address of the buyer, for fraud watching (#036). */
    clientIpHash?: string | null,
    /** The buyer's user agent, for the device backstop in #039. */
    clientUserAgent?: string | null,
    /** The buyer's address itself, for "Vị trí & IP" (vande #058). */
    clientIp?: string | null,
    /**
     * One line per eSIM, whatever the supplier (vande-1411 #003): a paced
     * order asks for its eSIMs one by one, so each needs its own line.
     */
    options: { oneEsimPerLine?: boolean } = {},
  ): Promise<Order> {
    // Save phone number to user profile if provided and user doesn't have one yet
    if (dto.phoneNumber) {
      try {
        await this.usersService.update(userId, {
          phoneNumber: dto.phoneNumber,
        });
      } catch {
        // Non-blocking
      }
    }

    const planDetails = await Promise.all(
      dto.items.map(async (item) => {
        // Never charge a plan at its bare cost (vande #078).
        const plan = await this.plansService.findForSale(item.planId);
        if (!plan) {
          throw new NotFoundException(`Plan ${item.planId} not found`);
        }
        // A plan taken off sale (a provider removed, like Japan Travel SIM in
        // #008, or dropped by the catalogue sync) could still sit in a cart;
        // charging for it would sell an eSIM nobody delivers.
        if (!plan.isActive) {
          throw new BadRequestException(
            `Plan ${item.planId} is no longer on sale`,
          );
        }
        return { ...item, plan };
      }),
    );
    // No more local eSIMs than there are (vande-1411 #008).
    await this.assertLocalStock(planDetails);

    const pricing = await this.calculateOrderPricing(userId, dto, planDetails);
    // An order an admin places for a customer is a direct sale (doitac-3010
    // #003): no partner, rate or commission, even when the customer once came
    // through a partner's link.
    const attribution =
      dto.paymentMethod === ADMIN_MANUAL_PAYMENT
        ? { partnerLinkCode: null, attributedPartnerId: null, linkId: null }
        : await this.resolvePartnerAttribution(
            dto.partnerLinkCode,
            dto.partnerLinkClickedAt,
            pricing.couponCode,
            userId,
            dto.partnerClickId,
            clientIpHash,
            clientUserAgent,
          );

    // Same device and network as another order for this partner still earns
    // the commission, but is flagged for an admin to look at (#036).
    const fraudSignals = await this.resolveFraudSignals(
      attribution.attributedPartnerId,
      dto.visitorId ?? null,
      clientIpHash ?? null,
      dto.partnerClickId ?? null,
      clientUserAgent ?? null,
    );

    // Cost with the supplier's tax/fee on top (vande-1411 #006).
    const surcharges = await loadSurchargePercents(this.dataSource);
    const costOf = (item: OrderPlanDetail) =>
      getPlanUnitCostVnd(
        item.plan,
        item.periodNum,
        vndRate,
        surchargeFactor(surcharges, item.plan.provider),
      );
    const totalVndCostPrice = planDetails.reduce(
      (sum, item) => sum + costOf(item) * item.quantity,
      0,
    );

    const order = await this.orderRepository.create({
      userId,
      orderNumber,
      status: 'pending',
      totalAmount: pricing.finalAmount,
      // `totalAmount` is always dollars (#017): a VND plan's currency here
      // labelled a dollar figure as đồng on manual / partner orders.
      currency: 'USD',
      // "Email nhận eSIM" typed at checkout (doitac-1410 #066): the QR codes
      // go there rather than to the account that is signed in.
      deliveryEmail: checkoutDeliveryEmail(dto.email),
      paymentMethod: null,
      paymentId: null,
      couponCode: pricing.couponCode,
      discountAmount: pricing.discountAmount,
      vndPrice: pricing.payableVndPrice,
      vndCostPrice: totalVndCostPrice,
      subtotalVndPrice: pricing.subtotalVndPrice,
      couponDiscountVndAmount: pricing.couponDiscountVndAmount,
      referralCode: pricing.referralCode,
      referrerUserId: pricing.referrerUserId,
      partnerLinkCode: attribution.partnerLinkCode,
      attributedPartnerId: attribution.attributedPartnerId,
      buyerIpHash: fraudSignals.ipHash,
      buyerIp: publicIp(clientIp),
      buyerLocation: await ipLocation(clientIp),
      // "Nguồn truy cập" (vande-0411 #052).
      ...orderTrafficFields(dto.trafficSignals, clientUserAgent),
      // English checkout = prices read in $ (doitac-3010 #043).
      checkoutLocale: checkoutLocaleOf(dto.locale),
      buyerVisitorId: fraudSignals.visitorId,
      attributionWarning: fraudSignals.warning,
      // "Thiết bị" on the order and the overview chart (doitac-1410 #082, #083).
      userAgent: storedUserAgent(clientUserAgent),
      deviceType: deviceType(clientUserAgent),
      referralDiscountVndAmount: pricing.referralDiscountVndAmount,
      walletSpentVndAmount: pricing.walletSpentVndAmount,
      payableVndPrice: pricing.payableVndPrice,
      // An order an admin places for a customer earns no eXU (vande-0612
      // #006); the spend still counts towards the customer's tier.
      cashbackAmountVnd:
        dto.paymentMethod === ADMIN_MANUAL_PAYMENT
          ? 0
          : pricing.cashbackAmountVnd,
      membershipTierSnapshot: pricing.membershipTierSnapshot,
      tierSourceSnapshot: pricing.tierSourceSnapshot,
      cashbackPercentSnapshot: pricing.cashbackPercentSnapshot,
      eligibleSpendVnd: pricing.eligibleSpendVnd,
      cashbackTransactionId: null,
      cashbackReversedAt: null,
      refundStatus: null,
      refundedAmountVnd: 0,
    });

    // Which clicks and codes were weighed for the partner (doitac-3010 #022).
    if ('trace' in attribution) {
      await this.partnersService.saveAttributionTrace(
        order.id,
        attribution.trace,
      );
    }

    if (pricing.referral) {
      await this.walletsService.createOrderReferral(
        order.id,
        userId,
        pricing.referral,
      );
    }

    await this.createPendingCommissionIfAttributed(order, attribution, {
      email: dto.email ?? null,
      phone: dto.phoneNumber ?? null,
    });

    if (pricing.walletSpentVndAmount > 0) {
      await this.walletsService.createHold(
        order.id,
        userId,
        pricing.walletSpentVndAmount,
      );
    }

    // The same tiers the pricing used, for each line's price (vande #014).
    const tiers = await this.plansService.marginTiers();
    for (const item of planDetails) {
      const unitVndCostPrice = costOf(item);
      const itemVndCostPrice = unitVndCostPrice * item.quantity;
      const sourceDestinationId = await this.citySoldOn(item);

      // Gadget Korea returns one topupId per unit and the webhook fires once
      // per topupId, so expand into one order-item per unit (quantity = 1
      // each). Total price/cost is preserved because each row carries the
      // per-unit amounts.
      if (item.plan.provider === 'gadgetkorea' || options.oneEsimPerLine) {
        const count = Math.max(1, item.quantity);
        for (let u = 0; u < count; u++) {
          await this.orderItemsService.create({
            orderId: order.id,
            planId: item.planId,
            orderRequestId: null,
            status: 'pending',
            price: getPlanUsdPrice(item.plan, item.periodNum, tiers),
            currency: 'USD',
            quantity: 1,
            vndPrice: getDiscountedVndPrice(item.plan, item.periodNum, tiers),
            vndCostPrice: unitVndCostPrice,
            periodNum: item.periodNum ?? null,
            sourceDestinationId,
          });
        }
        continue;
      }

      await this.orderItemsService.create({
        orderId: order.id,
        planId: item.planId,
        orderRequestId: null,
        status: 'pending',
        price: getPlanUsdPrice(item.plan, item.periodNum, tiers),
        // `price` is dollars for every plan, local ones included (#017).
        currency: 'USD',
        quantity: item.quantity,
        vndPrice:
          getDiscountedVndPrice(item.plan, item.periodNum, tiers) *
          item.quantity,
        vndCostPrice: itemVndCostPrice,
        periodNum: item.periodNum ?? null,
        sourceDestinationId,
      });
    }

    // Persist optional invoice request (customer ticked "Xuất hóa đơn" at checkout)
    await this.createInvoiceForCheckoutIfRequested(order, dto.invoice);

    return order;
  }

  /**
   * The city page a line was bought on, kept only when that page really is a
   * city under the plan's country (vande-0612 #022): its "Lượt bán" counts
   * these lines, so a made-up id must not move it.
   */
  private async citySoldOn(item: OrderPlanDetail): Promise<number | null> {
    const id = Number(item.sourceDestinationId);
    const country = Number(item.plan.destinationId);
    if (!(id > 0) || !(country > 0)) return null;
    const rows: unknown[] = await this.dataSource.query(
      `SELECT 1 FROM "destination"
        WHERE "id" = $1 AND "parentId" = $2 AND "deletedAt" IS NULL`,
      [id, country],
    );
    return rows.length ? id : null;
  }

  private async calculateOrderPricing(
    userId: number,
    dto: SubmitOrderDto,
    planDetails: OrderPlanDetail[],
  ): Promise<OrderPricing> {
    // Day passes are priced on their whole cost (vande #014).
    const tiers = await this.plansService.marginTiers();
    // totalAmount in USD, local inventory included (#017, test round 4): its
    // dollar price comes from `usdPrice`, which the exchange-rate job keeps up
    // for every plan. Leaving those lines out put a Viettel-only order at $0
    // and short-changed the total of every mixed order.
    const totalAmount = planDetails.reduce(
      (sum, item) =>
        sum + getPlanUsdPrice(item.plan, item.periodNum, tiers) * item.quantity,
      0,
    );
    const subtotalVndPrice = planDetails.reduce(
      (sum, item) =>
        sum +
        getDiscountedVndPrice(item.plan, item.periodNum, tiers) * item.quantity,
      0,
    );

    let discountAmount = 0;
    let couponCode: string | null = null;
    let couponDiscountVndAmount = 0;
    let referral: ReferralValidationResult | undefined;
    let referralCode: string | null = null;
    let referrerUserId: number | null = null;
    let referralDiscountVndAmount = 0;

    if (dto.couponCode && dto.referralCode) {
      throw new BadRequestException(
        'Mã giới thiệu không được áp dụng đồng thời với mã giảm giá khác.',
      );
    }

    if (dto.referralCode) {
      referral = await this.walletsService.validateReferralForOrder(
        userId,
        dto.referralCode,
        subtotalVndPrice,
        Boolean(dto.couponCode),
      );
      referralCode = referral.referralCode;
      referrerUserId = referral.referrerUserId;
      referralDiscountVndAmount = referral.buyerDiscountVnd;
    }

    if (dto.couponCode) {
      const couponResult = await this.couponsService.validateCoupon(
        { code: dto.couponCode, orderAmount: subtotalVndPrice },
        userId,
      );
      couponCode = dto.couponCode.toUpperCase();
      // To the đồng, not the thousand (vande #080): 5% of 2,145,000 is
      // 107,250, and rounding it to 107,000 charged the customer 250đ more,
      // paid the partner 250đ more and left every line's net price off by an
      // odd few đồng (684,084 instead of 684,000) once shared out per line.
      couponDiscountVndAmount = Math.round(couponResult.discountAmount);
      // Derive the USD discount from the share actually taken off, not the
      // coupon's configured percentage: a capped or flat-amount code (#082)
      // is no longer described by that number, and the two currencies would
      // disagree about the same order.
      const discountShare = couponResult.effectiveDiscountPercent / 100;
      discountAmount = Math.round(totalAmount * discountShare * 100) / 100;
    }

    const finalAmount = Math.round((totalAmount - discountAmount) * 100) / 100;
    const eligibleSpendVnd = Math.max(
      0,
      subtotalVndPrice - couponDiscountVndAmount - referralDiscountVndAmount,
    );
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException(`User ${userId} not found`);
    }
    const membershipTierSnapshot =
      user.membershipTier ?? MembershipTierEnum.TRAVELER;
    const tierSourceSnapshot = user.tierSource ?? TierSourceEnum.AUTOMATIC;
    const cashbackPercentSnapshot = user.tierBenefits?.cashbackPercent ?? 2;
    const requestedWalletAmount = Math.max(
      0,
      Math.round(Number(dto.useWalletAmountVnd ?? 0)),
    );
    const walletSpentVndAmount = Math.min(
      requestedWalletAmount,
      eligibleSpendVnd,
    );
    const payableVndPrice = Math.max(
      0,
      eligibleSpendVnd - walletSpentVndAmount,
    );
    const cashbackAmountVnd = Math.round(
      (eligibleSpendVnd * cashbackPercentSnapshot) / 100,
    );

    return {
      totalAmount,
      discountAmount,
      finalAmount,
      couponCode,
      subtotalVndPrice,
      couponDiscountVndAmount,
      referralCode,
      referrerUserId,
      referralDiscountVndAmount,
      walletSpentVndAmount,
      payableVndPrice,
      cashbackAmountVnd,
      membershipTierSnapshot,
      tierSourceSnapshot,
      cashbackPercentSnapshot,
      eligibleSpendVnd,
      referral,
    };
  }

  async findByOrderNumber(orderNumber: string): Promise<NullableType<Order>> {
    return this.orderRepository.findByOrderNumber(orderNumber);
  }

  async findByBankTransferCode(code: string): Promise<NullableType<Order>> {
    return this.orderRepository.findByBankTransferCode(code);
  }

  async findByOrderNumberAndUserId(
    orderNumber: string,
    userId: number,
  ): Promise<UserOrderDetailDto | null> {
    const order = await this.orderRepository.findByOrderNumberAndUserId(
      orderNumber,
      userId,
    );
    if (!order) return null;

    const orderItems = await this.orderItemsService.findByOrderId(order.id);
    const [esims, plans] = await Promise.all([
      this.esimsService.findByOrderItemIds(orderItems.map((i) => i.id)),
      Promise.all(orderItems.map((i) => this.plansService.findById(i.planId))),
    ]);

    const esimsByOrderItemId = new Map<number, typeof esims>();
    for (const esim of esims) {
      if (esim.orderItemId == null) continue;
      const list = esimsByOrderItemId.get(esim.orderItemId) ?? [];
      list.push(esim);
      esimsByOrderItemId.set(esim.orderItemId, list);
    }

    return {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      vndPrice: order.vndPrice,
      paymentMethod: order.paymentMethod,
      couponCode: order.couponCode,
      walletSpentVndAmount: order.walletSpentVndAmount,
      cashbackAmountVnd: order.cashbackAmountVnd,
      createdAt: order.createdAt,
      items: orderItems.map((item, idx) => {
        const plan = plans[idx];
        return {
          id: item.id,
          planId: item.planId,
          plan: plan
            ? {
                id: plan.id,
                name: plan.name,
                // The name under the one rule, for the payment result (vande-0411 #043).
                standardName: plan.standardName ?? null,
                slug: plan.slug,
                durationDays: plan.durationDays,
                dataMb: plan.dataMb,
                price: plan.price,
                vndPrice: plan.vndPrice,
                currency: plan.currency,
                speed: plan.speed,
                fupSpeed: plan.fupSpeed,
                validityStart: plan.validityStart ?? null,
                operatorName: plan.operatorName,
                countryCode: plan.countryCode,
                // Minutes / SMS and the plan type for the payment-success card
                // (#033, test round 4).
                type: plan.type,
                call: plan.call ?? null,
                sms: plan.sms ?? null,
                locationInfo: this.buildLocationInfo(plan),
              }
            : null,
          // The supplier's order id is what a forged supplier webhook needs
          // (security 12/11/2026); the customer has no use for it.
          orderRequestId: null,
          status: item.status,
          vndPrice: item.vndPrice,
          quantity: item.quantity,
          esims: esimsByOrderItemId.get(item.id) ?? [],
        };
      }),
    };
  }

  /**
   * Ask the suppliers again for the eSIMs an order never received (#030).
   *
   * The usual cause is the deposit with a supplier running dry mid-order: the
   * customer has paid, some lines came back with an eSIM and the rest failed.
   * An admin tops the deposit up and presses the button.
   *
   * The important part is what it REFUSES to do. `submitProviders` orders every
   * line it is given, so running it again over a whole order would buy a second
   * eSIM for every line that already worked — real money, and duplicate eSIMs
   * for the customer. So a line is retried only when BOTH are true:
   *   - it has no eSIM yet, and
   *   - it has no provider order reference, i.e. the supplier never accepted it.
   * A line that was accepted but is still waiting on the provider's webhook
   * (Airalo, Billion, MicroEsim deliver asynchronously) is left alone.
   */
  async retryProvisioning(
    orderId: number,
    options: { itemIds?: number[] } = {},
  ): Promise<{
    retriedItemIds: number[];
    skippedItemIds: number[];
    emailsSent: number;
    message: string;
  }> {
    const order = await this.orderRepository.findById(orderId);
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);

    if (order.status !== 'paid') {
      throw new UnprocessableEntityException(
        `Order ${order.orderNumber} is ${order.status}; only a paid order can be re-sent to the supplier`,
      );
    }

    const allItems = await this.orderItemsService.findByOrderId(orderId);

    // An explicit selection from the picker (#014) narrows WHICH lines are
    // considered — it never overrides the eligibility rules below, so ticking a
    // line that already has an eSIM still cannot buy a second one.
    const chosen = options.itemIds?.length
      ? new Set(options.itemIds.map(Number))
      : null;
    if (chosen) {
      const known = new Set(allItems.map((item) => Number(item.id)));
      const unknown = [...chosen].filter((id) => !known.has(id));
      if (unknown.length) {
        throw new UnprocessableEntityException(
          `Order ${order.orderNumber} has no item(s) ${unknown.join(', ')}`,
        );
      }
    }
    const items = chosen
      ? allItems.filter((item) => chosen.has(Number(item.id)))
      : allItems;

    const esims = await this.esimsService.findByOrderItemIds(
      items.map((item) => Number(item.id)),
    );
    const itemIdsWithEsim = new Set(
      esims.map((esim) => Number(esim.orderItemId)),
    );

    const retriedItemIds: number[] = [];
    const skippedItemIds: number[] = [];

    for (const item of items) {
      const id = Number(item.id);
      const hasEsim = itemIdsWithEsim.has(id);
      const acceptedByProvider = !!item.orderRequestId;
      // Its money already went back: a delivery now would be a free eSIM
      // (doitac-0911 #001, PTN-261104004736115-O6YPBE).
      const settled = ['failed', 'refunded', 'cancelled'].includes(
        String(item.status ?? ''),
      );

      if (hasEsim || acceptedByProvider || settled) {
        skippedItemIds.push(id);
      } else {
        retriedItemIds.push(id);
      }
    }

    if (retriedItemIds.length === 0) {
      return {
        retriedItemIds,
        skippedItemIds,
        emailsSent: 0,
        message:
          'Không có sản phẩm nào cần gọi lại: tất cả đã có eSIM, đã được nhà cung cấp tiếp nhận hoặc đã hoàn tiền.',
      };
    }

    this.logger.log(
      `retryProvisioning: re-submitting items ${retriedItemIds.join(', ')} of order ${order.orderNumber}`,
    );

    if (this.provisionInFlight.has(orderId)) {
      return {
        retriedItemIds: [],
        skippedItemIds: [...skippedItemIds, ...retriedItemIds],
        emailsSent: 0,
        message:
          'Hệ thống đang tự gọi lại nhà cung cấp cho đơn này. Vui lòng đợi một lát rồi tải lại trang.',
      };
    }

    // Muted: the mail goes out ONCE, just below. `submitProviders` mails the
    // local-stock eSIMs it assigns on its own, so the retry used to send every
    // Viettel eSIM twice — "2 eSIMs re-sent, 4 in the email" (#020, round 4).
    this.provisionInFlight.add(orderId);
    try {
      await this.submitProviders(orderId, {
        onlyItemIds: retriedItemIds,
        mutedEmail: true,
      });
    } finally {
      this.provisionInFlight.delete(orderId);
    }

    // Refused again (a 429 most often): say so, instead of "eSIM chưa về" as if
    // the supplier had taken it (vande-1411 #002).
    const after = await this.orderItemsService.findByOrderId(orderId);
    const refused = (after ?? []).filter(
      (item) =>
        retriedItemIds.includes(Number(item.id)) &&
        !item.orderRequestId &&
        !!item.lastProvisionError,
    );
    const stillMissingEsim = new Set(
      (
        await this.esimsService.findByOrderItemIds(
          refused.map((item) => Number(item.id)),
        )
      ).map((esim) => Number(esim.orderItemId)),
    );
    const stillRefused = refused.filter(
      (item) => !stillMissingEsim.has(Number(item.id)),
    );
    if (stillRefused.length === retriedItemIds.length) {
      return {
        retriedItemIds,
        skippedItemIds,
        emailsSent: 0,
        message: `Nhà cung cấp vẫn chưa nhận ${stillRefused.length} sản phẩm: ${stillRefused[0].lastProvisionError}. Vui lòng thử lại sau ít phút.`,
      };
    }

    // Mail whatever came back on this run (#014). Suppliers that deliver over a
    // webhook (Airalo, Billion, MicroEsim) have nothing yet, and their webhook
    // sends the email itself when the eSIM lands — so 0 here is a normal
    // outcome, not a failure.
    let emailsSent = 0;
    try {
      const mailed = await this.resendEsimEmail(orderId, {
        onlyOrderItemIds: retriedItemIds,
      });
      emailsSent = mailed.sent;
    } catch (err) {
      // The supplier call already succeeded; a mail failure must not turn that
      // into an error the admin reads as "the retry did not work".
      this.logger.error(
        `retryProvisioning: re-order succeeded but email failed for order ${order.orderNumber}: ${(err as Error).message}`,
      );
    }

    const emailNote =
      emailsSent > 0
        ? ` Đã gửi lại email eSIM (${emailsSent} eSIM).`
        : ' Nhà cung cấp giao bất đồng bộ nên eSIM chưa về; email sẽ tự gửi khi eSIM về.';

    return {
      retriedItemIds,
      skippedItemIds,
      emailsSent,
      message: `Đã gọi lại nhà cung cấp cho ${retriedItemIds.length} sản phẩm.${emailNote}`,
    };
  }

  /**
   * Order the eSIMs from the suppliers.
   *
   * `onlyItemIds` restricts the run to part of the order — used by the retry
   * button (#030) so lines that already came back with an eSIM are never
   * ordered a second time.
   */
  async submitProviders(
    orderId: number,
    options: { mutedEmail?: boolean; onlyItemIds?: number[] } = {},
  ): Promise<void> {
    const order = await this.orderRepository.findById(orderId);
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);

    const allItems = await this.orderItemsService.findByOrderId(orderId);
    const orderItems = options.onlyItemIds?.length
      ? allItems.filter((item) =>
          options.onlyItemIds!.includes(Number(item.id)),
        )
      : allItems;

    if (orderItems.length === 0) return;

    const itemsWithPlans = await Promise.all(
      orderItems.map(async (oi) => {
        const plan = await this.plansService.findById(oi.planId);
        if (!plan) throw new NotFoundException(`Plan ${oi.planId} not found`);
        return { ...oi, plan };
      }),
    );

    const airaloItems = itemsWithPlans.filter(
      (i) => i.plan.provider === 'airalo',
    );
    const esimAccessItems = itemsWithPlans.filter(
      (i) => i.plan.provider === 'esimaccess',
    );
    const gadgetKoreaItems = itemsWithPlans.filter(
      (i) => i.plan.provider === 'gadgetkorea',
    );
    const microEsimItems = itemsWithPlans.filter(
      (i) => i.plan.provider === 'microesim',
    );
    const billionItems = itemsWithPlans.filter(
      (i) => i.plan.provider === 'billion',
    );
    const localItems = itemsWithPlans.filter((i) => i.plan.isLocalInventory);

    for (const item of airaloItems) {
      try {
        const backendDomain = this.configService.getOrThrow(
          'app.backendDomain',
          { infer: true },
        );
        const webhookUrl = `${backendDomain}/api/v1/webhooks/airalo`;
        const result = await this.airaloService.submitOrderAsync({
          packageId: item.plan.providerPlanId,
          quantity: item.quantity,
          type: 'sim',
          webhookUrl,
        });
        await this.orderItemsService.update(item.id, {
          orderRequestId: result.request_id ?? null,
        });
        await this.recordProvisionAttempt([item], null);
      } catch (err) {
        this.logger.error(
          `Airalo order failed for plan ${item.planId}: ${(err as Error).message}`,
        );
        await this.recordProvisionAttempt([item], err);
      }
    }

    // A paced order (vande-1411 #003) asks for each line on its own, so each
    // line has its own transaction id — the same one on every repeat of it,
    // which is what keeps a repeat from buying twice.
    const pacedIds = await this.pacedItemIds(
      esimAccessItems.map((i) => Number(i.id)),
    );
    const esimAccessCalls =
      pacedIds.size > 0
        ? esimAccessItems.map((i) => ({
            txnId: pacedIds.has(Number(i.id))
              ? `${order.orderNumber}-esimaccess-${i.id}`
              : `${order.orderNumber}-esimaccess`,
            items: [i],
          }))
        : esimAccessItems.length > 0
          ? [
              {
                txnId: `${order.orderNumber}-esimaccess`,
                items: esimAccessItems,
              },
            ]
          : [];
    for (const call of esimAccessCalls) {
      try {
        const result = await this.esimAccessService.submitPlanOrder({
          transactionId: call.txnId,
          // Day passes are charged for every day bought (#013, round 4).
          lines: call.items.map((i) => ({
            packageCode: i.plan.providerPlanId,
            count: i.quantity,
            unitPriceUsd: Number(i.plan.costPrice),
            periodNum: i.periodNum,
          })),
        });
        for (const item of call.items) {
          await this.orderItemsService.update(item.id, {
            orderRequestId: result.orderNo ?? null,
          });
        }
        await this.recordProvisionAttempt(call.items, null);
      } catch (err) {
        this.logger.error(`EsimAccess order failed: ${(err as Error).message}`);
        // Kept on the line and retried by retryUnplacedProviderItems (#003).
        await this.recordProvisionAttempt(call.items, err);
      }
    }

    if (gadgetKoreaItems.length > 0) {
      const gkOrderId = `${order.orderNumber}-gk`;
      // optionId -> queue of topupIds (one entry per unit)
      const topupIdsByOption = new Map<string, string[]>();
      // Aggregate qty per optionId since items are now one-per-unit
      const qtyByOption = new Map<string, number>();
      for (const item of gadgetKoreaItems) {
        const key = item.plan.providerPlanId.toLowerCase();
        qtyByOption.set(key, (qtyByOption.get(key) ?? 0) + item.quantity);
      }
      try {
        const result = await this.gadgetKoreaService.submitOrder({
          orderId: gkOrderId,
          products: [...qtyByOption.entries()].map(([optionId, qty]) => ({
            optionId,
            qty,
          })),
        });
        for (const p of result.products ?? []) {
          if (p.topupId && p.optionId) {
            const key = p.optionId.toLowerCase();
            const queue = topupIdsByOption.get(key) ?? [];
            queue.push(p.topupId);
            topupIdsByOption.set(key, queue);
          }
        }
      } catch (err) {
        this.logger.error(
          `Gadget Korea order failed: ${(err as Error).message}`,
        );
        await this.recordProvisionAttempt(gadgetKoreaItems, err);
      }

      for (const item of gadgetKoreaItems) {
        const queue =
          topupIdsByOption.get(item.plan.providerPlanId.toLowerCase()) ?? [];
        const topupId = queue.shift() ?? null;
        if (topupId) {
          await this.orderItemsService.update(item.id, {
            orderRequestId: topupId,
          });
          await this.recordProvisionAttempt([item], null);
        }
      }
    }

    // 8b. Call MicroEsim API — one esimSubscribe per order item (number = qty).
    // eSIMs are provisioned asynchronously: MicroEsim pushes to our webhook, and
    // MicroEsimService also schedules a topupDetail poll as a fallback.
    if (microEsimItems.length > 0) {
      const backendDomain = this.configService.getOrThrow('app.backendDomain', {
        infer: true,
      });
      const notifyUrl = `${backendDomain}/api/v1/webhooks/microesim`;
      const topupIds: string[] = [];

      for (const item of microEsimItems) {
        try {
          const topupId = await this.microEsimService.submitOrder({
            channelDataplanId: item.plan.providerPlanId,
            number: item.quantity,
            customOrderNo: `${order.orderNumber}-me-${item.id}`,
            notifyUrl,
          });
          await this.orderItemsService.update(item.id, {
            orderRequestId: topupId,
          });
          await this.recordProvisionAttempt([item], null);
          topupIds.push(topupId);
        } catch (err) {
          this.logger.error(
            `MicroEsim order failed for plan ${item.planId}: ${(err as Error).message}`,
          );
          await this.recordProvisionAttempt([item], err);
        }
      }

      this.microEsimService.scheduleCallbackAfterSubmit(topupIds);
    }

    // 8c. Call BILLION API — one F040 create-eSIM-order per BILLION order.
    // eSIMs are provisioned asynchronously: BILLION pushes the QR (N009) to our
    // webhook. Unlike MicroEsim there is no query that returns the QR/LPA, so
    // there is no poll fallback — we only record the wait (see BillionService).
    if (billionItems.length > 0) {
      // Never the customer's address: BILLION emails the eSIM to it, which
      // gave away the supplier. We email the customer ourselves (v3 #002).
      const email = this.billionService.orderEmail;

      const channelOrderId = `${order.orderNumber}-bl`;
      try {
        const result = await this.billionService.submitOrder({
          channelOrderId,
          email,
          subOrderList: billionItems.map((item) => {
            // A per-duration plan of a self-selected sku stores its copies in
            // the plan id ("skuId:7" = buy 7 days).
            const { skuId, copies, rechargeable } = parseBillionPlanId(
              item.plan.providerPlanId,
            );
            return {
              channelSubOrderId: `${order.orderNumber}-bl-${item.id}`,
              deviceSkuId: skuId,
              planSkuCopies: copies,
              number: item.quantity,
              rechargeable,
            };
          }),
        });

        // Every order-item in this BILLION order shares the main orderId, which
        // is how the N009 webhook (findByOrderRequestId) locates them.
        for (const item of billionItems) {
          await this.orderItemsService.update(item.id, {
            orderRequestId: result.orderId,
          });
        }
        await this.recordProvisionAttempt(billionItems, null);
        this.billionService.scheduleCallbackAfterSubmit([result.orderId]);
      } catch (err) {
        this.logger.error(
          `BILLION order failed for order ${order.orderNumber}: ${(err as Error).message}`,
        );
        await this.recordProvisionAttempt(billionItems, err);
      }
    }

    // 9. Local providers (esimvn) — assign available esims from inventory
    const localOrderItemIds: number[] = [];
    for (const item of localItems) {
      try {
        const availableEsims = await this.esimsService.findAvailableByPlanId(
          item.planId,
          item.quantity,
        );

        if (availableEsims.length < item.quantity) {
          this.logger.warn(
            `Not enough local esims for plan ${item.planId}: need ${item.quantity}, found ${availableEsims.length}`,
          );
        }

        for (const esim of availableEsims) {
          await this.esimsService.update(esim.id, {
            orderItemId: item.id,
            userId: order.userId,
            status: 'sold',
          });
          await this.esimsService.stampLocalSale(
            esim.id,
            localEsimExpiry(item.plan),
          );
        }

        const completed = availableEsims.length >= item.quantity;
        await this.orderItemsService.update(item.id, {
          status: completed ? 'completed' : 'pending',
        });
        if (completed) localOrderItemIds.push(item.id);
      } catch (err) {
        this.logger.error(
          `Local esim assignment failed for plan ${item.planId}: ${(err as Error).message}`,
        );
      }
    }

    // Send esim purchase email for local items (skip when muted, e.g. admin manual orders)
    if (!options.mutedEmail) {
      await this.sendEsimPurchaseEmails(
        order.userId,
        order.orderNumber,
        localOrderItemIds,
        localItems,
      );
    } else {
      this.logger.log(
        `submitProviders: muted email for order ${order.orderNumber}`,
      );
    }
  }

  /**
   * The rows of an order file for "Đặt đơn hộ khách" (doitac-1410 #084), each
   * resolved to the plan it names — nothing is ordered here. The admin sees
   * the plans filled into the dialog and places the order as before.
   */
  async previewManualOrderFile(
    buffer: Buffer,
    filename: string,
    // A bulk order takes up to 50 rows, each with the email its QR codes go
    // to (vande #057).
    options: { bulk?: boolean } = {},
  ): Promise<{
    lines: {
      row: number;
      slug: string;
      quantity: number;
      /** Days of a day pass; null for any other plan (vande-0411 #010). */
      days: number | null;
      email: string | null;
      plan: {
        id: number;
        slug: string;
        packageCode: string;
        label: string;
      } | null;
      error: string | null;
    }[];
    errorCount: number;
  }> {
    // One manual order takes at most 20 plans (SubmitManualOrderDto).
    const rows = await parseOrderImportFile(buffer, filename, {
      maxRows: options.bulk ? BULK_ORDER_MAX_ROWS : 20,
      withEmail: Boolean(options.bulk),
    });
    const plans = new Map<
      string,
      Awaited<ReturnType<PlansService['findByOrderCode']>>
    >();
    for (const code of new Set(rows.filter((r) => r.slug).map((r) => r.slug))) {
      plans.set(code, await this.plansService.findByOrderCode(code));
    }
    // The price of the days asked for, not of one day (vande-0411 #010).
    const tiers = rows.some((row) => (row.days ?? 1) > 1)
      ? await this.plansService.marginTiers()
      : null;
    const previewVnd = (plan: Plan, days: number | null) =>
      days && days > 1
        ? getDiscountedVndPrice(plan, days, tiers)
        : Number(plan.vndPrice);
    const lines = rows.map((row) => {
      const found = row.slug ? plans.get(row.slug) : null;
      const plan = found?.plan ?? null;
      let error = row.error;
      if (!error && found?.ambiguous) {
        error = `Mã "${row.slug}" trùng ở nhiều nhà cung cấp, hãy dùng slug của gói.`;
      } else if (!error && !plan) {
        error = `Không thấy gói có mã "${row.slug}".`;
      } else if (!error && plan && !plan.isActive) {
        error = 'Gói đang ngừng bán.';
      }
      return {
        row: row.row,
        slug: row.slug,
        quantity: row.quantity,
        days: plan?.isAbleMultidate ? (row.days ?? 1) : null,
        email: row.email,
        plan:
          plan && !error
            ? {
                id: Number(plan.id),
                slug: plan.slug,
                packageCode: plan.providerPlanId,
                label: `${plan.name} · ${previewVnd(plan, row.days).toLocaleString('vi-VN')}đ`,
              }
            : null,
        error,
      };
    });
    return { lines, errorCount: lines.filter((l) => l.error).length };
  }

  /**
   * "Đặt đơn hộ": what a line will cost us and sell for, once the plan, the
   * days and the quantity are picked (vande-1411 #015) — by the very rules
   * the order is then placed with: the cost with the supplier's tax/fee, the
   * price of a day pass on its whole cost.
   */
  async manualOrderQuote(input: {
    planId: number;
    days?: number | null;
    quantity?: number | null;
  }): Promise<{
    days: number | null;
    quantity: number;
    unitCostVnd: number;
    unitPriceVnd: number;
    totalCostVnd: number;
    totalPriceVnd: number;
  }> {
    const plan = await this.plansService.findForSale(Number(input.planId));
    if (!plan) throw new NotFoundException(`Plan ${input.planId} not found`);
    const days =
      plan.isAbleMultidate && Number(input.days) > 1
        ? Math.min(365, Math.round(Number(input.days)))
        : null;
    const quantity = Math.max(1, Math.round(Number(input.quantity) || 1));
    const tiers = await this.plansService.marginTiers();
    const vndRate = await this.exchangeRateService.getUsdToVndRate();
    const surcharges = await loadSurchargePercents(this.dataSource);
    const unitCostVnd = getPlanUnitCostVnd(
      plan,
      days,
      vndRate,
      surchargeFactor(surcharges, plan.provider),
    );
    const unitPriceVnd = getDiscountedVndPrice(plan, days, tiers);
    return {
      days,
      quantity,
      unitCostVnd,
      unitPriceVnd,
      totalCostVnd: unitCostVnd * quantity,
      totalPriceVnd: unitPriceVnd * quantity,
    };
  }

  /**
   * Admin "đặt đơn hộ" — bypass OnePay/QR generation, mark order PAID immediately,
   * provision eSIMs via providers, and never auto-send the eSIM email.
   * The admin will trigger {@link resendEsimEmail} manually after verifying
   * the offline payment.
   */
  async submitManualOrder(
    adminUserId: number,
    dto: {
      email: string;
      packageCode?: string;
      slug?: string;
      quantity?: number;
      customerName?: string | null;
      /** Several plans at once (#031, test round 4). */
      items?: {
        packageCode: string;
        slug: string;
        quantity: number;
        /** Days of a day pass (vande #014). */
        periodNum?: number;
      }[];
      /** Seconds between two supplier calls (vande-1411 #003). */
      pacingMinSec?: number;
      pacingMaxSec?: number;
      /** A voucher the customer is owed (vande-0612 #004). */
      couponCode?: string | null;
    },
    /** Part of a bulk order from a file (vande #057). */
    bulk?: BulkOrderTag,
    /** Ask for the eSIMs one by one, this far apart (vande-1411 #003). */
    pacingOverride?: PacingRange | null,
  ): Promise<Order & { provisionEta?: string | null }> {
    // 1. Resolve every plan by slug (primary) and verify its packageCode.
    //
    // Before the buyer, because resolving the buyer now has a side effect: it
    // creates the account (#041). A bad plan must not leave a stray account
    // behind for an order that never happened.
    const lines = dto.items?.length
      ? dto.items
      : dto.slug && dto.packageCode && dto.quantity
        ? [
            {
              slug: dto.slug,
              packageCode: dto.packageCode,
              quantity: dto.quantity,
            },
          ]
        : [];
    if (lines.length === 0) {
      throw new BadRequestException('Chưa chọn gói eSIM nào cho đơn.');
    }
    const resolved: {
      plan: Plan;
      quantity: number;
      periodNum: number | null;
    }[] = [];
    for (const line of lines as {
      slug: string;
      packageCode: string;
      quantity: number;
      periodNum?: number;
    }[]) {
      const plan = await this.plansService.findBySlug(line.slug);
      if (!plan) {
        throw new NotFoundException(`Plan slug ${line.slug} not found`);
      }
      if (plan.providerPlanId !== line.packageCode) {
        throw new BadRequestException(
          `Plan slug ${line.slug} does not match packageCode ${line.packageCode} (expected ${plan.providerPlanId})`,
        );
      }
      // Days only mean something on a day pass (vande #014).
      const periodNum =
        plan.isAbleMultidate && line.periodNum && line.periodNum > 1
          ? Math.min(365, Math.round(line.periodNum))
          : null;
      resolved.push({ plan, quantity: line.quantity, periodNum });
    }
    const plan = resolved[0].plan;

    // A voucher (vande-0612 #004), checked before the account is made: a
    // bad code must not leave a stray account behind either.
    const couponCode = dto.couponCode?.trim()
      ? bulk
        ? dto.couponCode.trim().toUpperCase()
        : await this.couponsService.assertUsableForAdminOrders(
            dto.couponCode.trim(),
          )
      : null;

    // 2. Resolve the buyer, creating the account when there is none (#041).
    //
    // The whole point of đặt đơn hộ is that the customer does not want to touch
    // the website, so refusing an unknown email meant telling them to go and
    // register first — the errand the feature exists to remove.
    const buyer =
      (await this.usersService.findByEmail(dto.email)) ??
      (await this.createBuyerForManualOrder(
        adminUserId,
        dto.email,
        dto.customerName ?? null,
      ));

    // 3. Build a SubmitOrderDto-compatible payload: no wallet or referral; a
    // voucher priced exactly as at checkout (vande-0612 #004).
    const submitDto: SubmitOrderDto = {
      ...(couponCode ? { couponCode } : {}),
      currency: plan.currency,
      // One line per plan and number of days (#031, vande #014); repeating
      // both adds up the quantity.
      items: [
        ...resolved
          .reduce((acc, line) => {
            const key = `${line.plan.id}:${line.periodNum ?? ''}`;
            const prev = acc.get(key);
            acc.set(key, {
              planId: line.plan.id,
              periodNum: line.periodNum,
              quantity: (prev?.quantity ?? 0) + line.quantity,
            });
            return acc;
          }, new Map<string, { planId: number; periodNum: number | null; quantity: number }>())
          .values(),
      ].map(({ planId, quantity, periodNum }) => ({
        planId,
        quantity,
        ...(periodNum ? { periodNum } : {}),
      })),
      paymentMethod: ADMIN_MANUAL_PAYMENT,
    };

    // 4. Create the pending order at the real USD→VND rate.
    //
    // This used to pass no rate at all, on the reasoning that "cost figures are
    // not critical for an admin-bypassed order". They are: with no rate,
    // `createPendingOrder` stores `vndCostPrice = 0` on the order and on every
    // item, so an đặt đơn hộ order showed no giá vốn on its detail page and
    // contributed nothing to the margin on the overview — it looked like pure
    // profit (#042). The rate is cached for an hour and never throws, so there
    // is no FX call to avoid.
    const vndRate = await this.exchangeRateService.getUsdToVndRate();
    // Same readable date-time code as every other order (#051, test round 4):
    // MAN-yyMMddHHmmssSSS-XXXXXX.
    const orderNumber = generateOrderNumber('MAN-');
    // Several kinds of eSIM are asked for one by one (vande-1411 #003): the
    // admin sees the gap from the second kind on, 10–30 seconds by default.
    const pacing =
      pacingOverride ??
      (resolved.length >= 2
        ? pacingRange(
            { minSec: dto.pacingMinSec, maxSec: dto.pacingMaxSec },
            PACING_EMAIL_DEFAULT,
          )
        : null);
    const order = await this.createPendingOrder(
      Number(buyer.id),
      submitDto,
      orderNumber,
      vndRate,
      undefined,
      undefined,
      undefined,
      { oneEsimPerLine: !!pacing },
    );
    // Before any eSIM exists, so every mail of it — now or by a supplier's
    // webhook later — is queued or held back (vande #057).
    if (bulk) await this.tagBulkOrder(order.id, bulk);

    this.logger.log(
      `Admin ${adminUserId} created manual order ${orderNumber} for buyer ${buyer.id} (${dto.email}) — ${resolved.map((l) => `${l.plan.slug} x${l.quantity}`).join(', ')}`,
    );

    // 5. Mark as PAID via internal admin approval (no OnePay).
    // Mute auto invoice email — admin manually triggers it after verifying
    // the offline payment using `resendEsimEmail`.
    const paid = await this.finalizePaidOrder(order.id, {
      paymentMethod: ADMIN_MANUAL_PAYMENT,
      paymentId: `ADMIN-${adminUserId}`,
      mutedEmail: true,
    });
    if (!paid) {
      throw new BadRequestException(
        `Đơn ${orderNumber} không còn ở trạng thái chờ thanh toán.`,
      );
    }
    // One use of the voucher, as a paid checkout counts it (vande-0612 #004).
    if (paid.couponCode) {
      await this.couponsService.applyCoupon(paid.couponCode);
    }

    // 6. Provision with providers but mute the auto email — one by one when
    // paced (vande-1411 #003), all at once otherwise.
    let provisionEta: string | null = null;
    if (pacing) {
      provisionEta = (
        await this.schedulePacedProvisioning(order.id, pacing, bulk?.batch)
      ).endsAt.toISOString();
      void this.dispatchPacedProvisioning();
    } else {
      try {
        await this.submitProviders(order.id, { mutedEmail: true });
      } catch (err) {
        this.logger.error(
          `submitManualOrder: provider submission failed for ${orderNumber}: ${(err as Error).message}`,
        );
      }
    }

    const finalOrder = await this.orderRepository.findById(order.id);
    return Object.assign(finalOrder ?? order, { provisionEta });
  }

  /**
   * Đối tác phân phối tự đặt mua hàng bằng ví ký quỹ (#046).
   *
   * Giống `submitManualOrder` ở chỗ không đi qua cổng thanh toán, khác ở ba
   * điểm quan trọng:
   *
   * 1. Đơn được **định giá lại** theo giá vốn + markup hạng của đối tác. Giữ
   *    nguyên giá bán lẻ sẽ cộng vào doanh thu esim.vn một khoản chưa ai trả.
   * 2. Ví bị trừ **trước** khi gọi nhà cung cấp, qua `onDebit`. Trừ sau thì có
   *    lúc đối tác đã cầm eSIM mà ví không còn đủ tiền để trừ. `onDebit` ném
   *    lỗi thì đơn dừng ở `pending` và không có eSIM nào được cấp.
   * 3. **Không gửi email eSIM**: chốt 02/10/2026, đối tác nhận hàng bằng file
   *    Excel tải về. Gửi hàng trăm email cho một lần mua 100 cái là spam chính
   *    hộp thư của đối tác.
   */
  async submitPartnerPurchase(input: {
    buyerUserId: number;
    planId: number;
    quantity: number;
    unitPriceVnd: number;
    /**
     * Several plans in one order — the partner's cart (doitac-1410 #035).
     * When given, it replaces planId / quantity / unitPriceVnd.
     */
    items?: {
      planId: number;
      quantity: number;
      unitPriceVnd: number;
      /** Days of a day pass (vande #014). */
      periodNum?: number | null;
    }[];
    /** The partner's customer the QR codes go to (doitac-1410 #034). */
    deliveryEmail?: string | null;
    /** Part of a bulk order from a file (vande #057). */
    bulk?: BulkOrderTag | null;
    /** Ask for the eSIMs one by one, this far apart (vande-1411 #003). */
    pacing?: PacingRange | null;
    onDebit: (orderId: number, orderNumber: string) => Promise<void>;
  }): Promise<Order & { provisionEta?: string | null }> {
    const lines = input.items?.length
      ? input.items
      : [
          {
            planId: input.planId,
            quantity: input.quantity,
            unitPriceVnd: input.unitPriceVnd,
          },
        ];
    let plan: Plan | null = null;
    for (const line of lines) {
      const linePlan = await this.plansService.findById(line.planId);
      if (!linePlan) {
        throw new NotFoundException(`Plan ${line.planId} not found`);
      }
      if (!linePlan.isActive) {
        throw new BadRequestException(
          `Plan ${line.planId} is no longer on sale`,
        );
      }
      plan ??= linePlan;
    }

    const vndRate = await this.exchangeRateService.getUsdToVndRate();
    // Same readable date-time code as every other order (#051, test round 4):
    // PTN-yyMMddHHmmssSSS-XXXXXX.
    const orderNumber = generateOrderNumber('PTN-');

    const order = await this.createPendingOrder(
      input.buyerUserId,
      {
        currency: plan!.currency,
        items: lines.map((l) => ({
          planId: l.planId,
          quantity: l.quantity,
          ...('periodNum' in l && l.periodNum
            ? { periodNum: l.periodNum }
            : {}),
        })),
        paymentMethod: 'partner_wallet',
      } as SubmitOrderDto,
      orderNumber,
      vndRate,
      undefined,
      undefined,
      undefined,
      { oneEsimPerLine: !!input.pacing },
    );

    // Định giá lại theo giá đối tác. `createPendingOrder` tính theo giá bán lẻ
    // vì nó dùng chung với giỏ hàng của khách; ở đây số tiền thật là số tiền
    // trừ khỏi ví, nên mọi cột doanh thu của đơn phải mang đúng số đó.
    const totalVnd = lines.reduce(
      (sum, l) => sum + l.unitPriceVnd * l.quantity,
      0,
    );
    await this.orderRepository.update(order.id, {
      // The dollar total follows the repriced đồng figure (#017).
      totalAmount:
        vndRate > 0 ? Math.round((totalVnd / vndRate) * 100) / 100 : 0,
      currency: 'USD',
      vndPrice: totalVnd,
      subtotalVndPrice: totalVnd,
      payableVndPrice: totalVnd,
      eligibleSpendVnd: totalVnd,
      discountAmount: 0,
      couponDiscountVndAmount: 0,
      // An agent earns no eXU on what they buy (doitac-0911 #021): the
      // order was first priced as a customer's, 1% cashback included.
      cashbackAmountVnd: 0,
      // Set before any eSIM exists, so every mail of it — now or by a
      // supplier's webhook later — goes to the customer (doitac-1410 #034).
      deliveryEmail: input.deliveryEmail ?? null,
    } as Partial<Order>);
    if (input.bulk) await this.tagBulkOrder(order.id, input.bulk);
    for (const line of lines) {
      // Matched on the days too: one plan can be two lines (#014).
      const days =
        'periodNum' in line && line.periodNum ? line.periodNum : null;
      await this.dataSource.query(
        `UPDATE order_item SET "vndPrice" = $1
          WHERE "orderId" = $2 AND "planId" = $3
            AND "periodNum" IS NOT DISTINCT FROM $4`,
        [line.unitPriceVnd, order.id, line.planId, days],
      );
    }

    // Trừ ví trước khi có bất kỳ eSIM nào tồn tại. Không bọc try/catch: ví
    // thiếu tiền thì đơn phải dừng lại ở đây, không được cấp hàng.
    await input.onDebit(order.id, orderNumber);

    const paid = await this.finalizePaidOrder(order.id, {
      paymentMethod: 'partner_wallet',
      paymentId: `PARTNER-${input.buyerUserId}`,
      mutedEmail: true,
    });
    // Cancelled (and refunded) while the wallet was being debited: no eSIM.
    if (!paid) {
      throw new BadRequestException(
        `Đơn ${orderNumber} đã bị huỷ trước khi hoàn tất, không cấp eSIM.`,
      );
    }

    // A paced upload (vande-1411 #003): the eSIMs are asked for one by one
    // and each is mailed as it comes, by the dispatcher.
    if (input.pacing) {
      const { endsAt } = await this.schedulePacedProvisioning(
        order.id,
        input.pacing,
        input.bulk?.batch,
      );
      void this.dispatchPacedProvisioning();
      const pacedOrder = await this.orderRepository.findById(order.id);
      return Object.assign(pacedOrder ?? order, {
        provisionEta: endsAt.toISOString(),
      });
    }

    try {
      await this.submitProviders(order.id, { mutedEmail: true });
    } catch (err) {
      // Nuốt lỗi ở đây để trả đơn về cho phía gọi đếm số eSIM thực cấp và
      // quyết định hoàn tiền — ném ra sẽ giấu mất đơn vừa bị trừ tiền.
      this.logger.error(
        `submitPartnerPurchase: provider submission failed for ${orderNumber}: ${(err as Error).message}`,
      );
    }

    // eSIMs handed out on the spot (local stock) are mailed now; those a
    // supplier sends by webhook are mailed when they land (doitac-1410 #034).
    if (input.deliveryEmail) {
      try {
        await this.resendEsimEmail(order.id);
      } catch (err) {
        this.logger.error(
          `submitPartnerPurchase: could not mail ${orderNumber}: ${(err as Error).message}`,
        );
      }
    }

    const finalOrder = await this.orderRepository.findById(order.id);
    return finalOrder ?? order;
  }

  /** Mark an order as part of a bulk upload (vande #057). */
  private async tagBulkOrder(orderId: number, bulk: BulkOrderTag) {
    await this.dataSource.query(
      `UPDATE "order"
          SET "bulkMode" = $2, "bulkBatch" = $3, "bulkEmailIntervalSec" = $4
        WHERE id = $1`,
      [
        orderId,
        bulk.mode,
        bulk.batch,
        bulk.mode === 'email' ? bulkEmailInterval(bulk.intervalSec) : null,
      ],
    );
  }

  /**
   * Admin "Đặt eSIM hàng loạt" (vande #057), from the rows of an uploaded
   * file — up to 50, each a plan, a quantity and, to mail it, an email.
   *
   * - `email`: one order per customer email, each eSIM mailed from the queue
   *   `emailIntervalSec` after the one before, so a group's QR codes are not
   *   sent back to back.
   * - `file`: ONE order, under the admin's own account, nothing mailed; the
   *   eSIMs are downloaded as a list from the order's page.
   *
   * Paid like "Đặt đơn hộ khách" (admin_manual). A row with an error stops
   * the whole upload: half an order for a travel group is worse than none.
   */
  async submitBulkOrders(
    adminUserId: number,
    dto: {
      mode: 'email' | 'file';
      emailIntervalSec?: number;
      /** Seconds between two eSIMs, a random value of the range (#003). */
      pacingMinSec?: number;
      pacingMaxSec?: number;
      /** One voucher for every order (vande-0612 #004). */
      couponCode?: string | null;
      rows: {
        slug: string;
        quantity: number;
        days?: number | null;
        email?: string | null;
      }[];
    },
  ): Promise<{
    batch: string;
    mode: 'email' | 'file';
    orders: { id: number; orderNumber: string; email: string; esims: number }[];
    /** The gap used, and when the last eSIM is asked for (vande-1411 #003). */
    pacing: PacingRange;
    provisionEta: string | null;
  }> {
    if (!dto.rows?.length) {
      throw new BadRequestException('Chưa có dòng gói cước nào.');
    }
    if (dto.rows.length > BULK_ORDER_MAX_ROWS) {
      throw new BadRequestException(
        `Mỗi lần đặt tối đa ${BULK_ORDER_MAX_ROWS} dòng.`,
      );
    }
    const resolved: {
      slug: string;
      packageCode: string;
      quantity: number;
      periodNum?: number;
      email: string | null;
    }[] = [];
    for (const [index, row] of dto.rows.entries()) {
      const { plan } = await this.plansService.findByOrderCode(row.slug);
      if (!plan || !plan.isActive) {
        throw new BadRequestException(
          `Dòng ${index + 1}: ${plan ? 'gói đang ngừng bán' : `không thấy gói có mã "${row.slug}"`}.`,
        );
      }
      const email = row.email?.trim().toLowerCase() || null;
      if (dto.mode === 'email' && !email) {
        throw new BadRequestException(
          `Dòng ${index + 1}: thiếu email nhận mã QR.`,
        );
      }
      resolved.push({
        slug: plan.slug,
        packageCode: plan.providerPlanId,
        quantity: row.quantity,
        // Days only mean something on a day pass (vande-0411 #010).
        ...(plan.isAbleMultidate && row.days && row.days > 1
          ? { periodNum: row.days }
          : {}),
        email,
      });
    }

    // Every eSIM is asked for on its own, a random gap after the one before,
    // and mailed as soon as it comes (vande-1411 #003): the gap is the email
    // gap too, so the mail queue no longer adds one of its own.
    const pacing = pacingRange(
      dto.pacingMinSec != null || dto.pacingMaxSec != null
        ? { minSec: dto.pacingMinSec, maxSec: dto.pacingMaxSec }
        : dto.emailIntervalSec != null && dto.mode === 'email'
          ? { minSec: dto.emailIntervalSec, maxSec: dto.emailIntervalSec }
          : null,
      dto.mode === 'email' ? PACING_EMAIL_DEFAULT : PACING_FILE_DEFAULT,
    );
    const tag: BulkOrderTag = {
      mode: dto.mode,
      batch: `BULK-${randomBytes(8).toString('hex')}`,
      intervalSec: 0,
    };

    // One order per customer, or one order for all of it.
    const groups = new Map<string, typeof resolved>();
    if (dto.mode === 'file') {
      const admin = await this.usersService.findById(adminUserId);
      if (!admin?.email) {
        throw new BadRequestException('Tài khoản admin chưa có email.');
      }
      groups.set(admin.email, resolved);
    } else {
      for (const line of resolved) {
        groups.set(line.email!, [...(groups.get(line.email!) ?? []), line]);
      }
    }

    // One voucher for every order of the upload, with uses left for all of
    // them — checked before the first order (vande-0612 #004).
    const couponCode = dto.couponCode?.trim()
      ? await this.couponsService.assertUsableForAdminOrders(
          dto.couponCode.trim(),
          groups.size,
        )
      : null;

    const orders: {
      id: number;
      orderNumber: string;
      email: string;
      esims: number;
    }[] = [];
    let provisionEta: string | null = null;
    for (const [email, lines] of groups) {
      const order = await this.submitManualOrder(
        adminUserId,
        {
          email,
          items: lines.map(({ slug, packageCode, quantity, periodNum }) => ({
            slug,
            packageCode,
            quantity,
            ...(periodNum ? { periodNum } : {}),
          })),
          couponCode,
        },
        tag,
        pacing,
      );
      // A manual order is muted until the admin confirms payment; a bulk
      // email order is the admin asking for it to go out — eSIM by eSIM, by
      // the dispatcher, as each comes (vande-1411 #003).
      if (order.provisionEta) provisionEta = order.provisionEta;
      orders.push({
        id: Number(order.id),
        orderNumber: order.orderNumber,
        email,
        esims: lines.reduce((sum, l) => sum + l.quantity, 0),
      });
    }
    return { batch: tag.batch, mode: dto.mode, orders, pacing, provisionEta };
  }

  /**
   * The eSIMs of an order as the bulk list (vande #057). `userId` limits it
   * to the buyer's own order — the partner's download; the admin's copy adds
   * the supplier and the cost price.
   */
  async bulkEsimList(
    orderRef: { id?: number; orderNumber?: string },
    options: { forAdmin: boolean; userId?: number },
  ): Promise<{ filename: string; content: Buffer }> {
    const [order] = await this.dataSource.query(
      `SELECT o.id, o."orderNumber", o."createdAt", o."userId", u.email,
              o."paymentMethod"
         FROM "order" o LEFT JOIN "user" u ON u.id = o."userId"
        WHERE o."deletedAt" IS NULL
          AND (o.id = $1 OR o."orderNumber" = $2)
          AND ($3::int IS NULL OR o."userId" = $3)`,
      [
        orderRef.id ?? null,
        orderRef.orderNumber ?? null,
        options.userId ?? null,
      ],
    );
    if (!order) throw new NotFoundException('Không tìm thấy đơn hàng.');

    const rows: Record<string, any>[] = await this.dataSource.query(
      `SELECT e.id, e.iccid, e.lpa, e."smdpAddress", e."activationCode",
              e."qrAccessToken", e."phoneNumber", e."createdAt" AS "esimAt",
              e.provider AS "esimProvider",
              ${esimLifecycleSql('e')} AS lifecycle,
              oi.quantity, oi."vndPrice", oi."vndCostPrice",
              p.name, p.slug, p."providerPlanId", p.provider, p.type,
              p."durationDays", p."dataMb", p."fupSpeed", p.call, p.sms,
              p."topUp", p."activationValidityDays", p."activationValidUntil",
              COALESCE(NULLIF(d."titleVi", ''), d.name,
                       NULLIF(r."titleVi", ''), r.name, '') AS destination
         FROM esim e
         JOIN order_item oi ON oi.id = e."orderItemId"
         LEFT JOIN plan p ON p.id = oi."planId"
         LEFT JOIN destination d ON d.id = p."destinationId"
         LEFT JOIN region r ON r.id = p."regionId"
        WHERE oi."orderId" = $1 AND e."deletedAt" IS NULL
        ORDER BY oi.id, e.id`,
      [order.id],
    );

    const rate = await this.exchangeRateService.getUsdToVndRate();
    const backendDomain = this.configService.getOrThrow('app.backendDomain', {
      infer: true,
    });
    // One eSIM's price: a line stores its total, except on a partner's own
    // purchase, which is repriced per eSIM; the cost is always the line's.
    const perEsim = order.paymentMethod !== 'partner_wallet';
    const list: BulkEsimRow[] = rows.map((r) => {
      const quantity = Math.max(1, Number(r.quantity ?? 1));
      const priceVnd = Math.round(
        Number(r.vndPrice ?? 0) / (perEsim ? quantity : 1),
      );
      const lpa =
        (r.lpa as string | null)?.trim() ||
        (r.smdpAddress && r.activationCode
          ? `LPA:1$${r.smdpAddress}$${r.activationCode}`
          : '');
      const validUntil = r.activationValidUntil as Date | string | null;
      return {
        orderNumber: order.orderNumber,
        iccid: r.iccid,
        planName: r.name ?? '',
        destination: r.destination ?? '',
        planType: r.type ?? null,
        durationDays: r.durationDays == null ? null : Number(r.durationDays),
        dataMb: r.dataMb == null ? null : Number(r.dataMb),
        fupSpeed: r.fupSpeed ?? null,
        phoneNumber: r.phoneNumber ?? null,
        call: r.call == null ? null : Number(r.call),
        sms: r.sms == null ? null : Number(r.sms),
        topUp: Boolean(r.topUp),
        packageCode: r.providerPlanId ?? null,
        slug: r.slug ?? null,
        provider: r.esimProvider ?? r.provider ?? null,
        costVnd:
          r.vndCostPrice == null
            ? null
            : Math.round(Number(r.vndCostPrice) / quantity),
        priceVnd,
        priceUsd: rate > 0 ? Math.round((priceVnd / rate) * 100) / 100 : 0,
        createdBy: order.email ?? '',
        orderedAt: new Date(order.createdAt),
        activationDeadline: validUntil
          ? validUntil instanceof Date
            ? validUntil.toISOString()
            : String(validUntil)
          : activationDeadlineFromDays(
              r.activationValidityDays,
              new Date(r.esimAt),
            ),
        lpa,
        // Its state now, refunded included (doitac-0911 #018).
        stateLabel: ESIM_STATE_LABEL[String(r.lifecycle ?? '')] ?? null,
        qrUrl:
          r.id && r.qrAccessToken
            ? `${backendDomain}/api/v1/esims/${r.id}/qrcode/view?token=${r.qrAccessToken}`
            : '',
      };
    });

    // What was ordered and did not come: without these rows, 5 ordered read as
    // a list of 3 with nothing saying 2 are missing (vande-0411 #011).
    const lines: Record<string, any>[] = await this.dataSource.query(
      `SELECT oi.id, oi.quantity, oi."vndPrice", oi."vndCostPrice",
              oi."orderRequestId", oi."lastProvisionError",
              p.name, p.slug, p."providerPlanId", p.provider, p.type,
              p."durationDays", p."dataMb", p."fupSpeed", p.call, p.sms, p."topUp",
              COALESCE(NULLIF(d."titleVi", ''), d.name,
                       NULLIF(r."titleVi", ''), r.name, '') AS destination,
              (SELECT COUNT(*) FROM esim e
                WHERE e."orderItemId" = oi.id AND e."deletedAt" IS NULL)::int AS delivered
         FROM order_item oi
         LEFT JOIN plan p ON p.id = oi."planId"
         LEFT JOIN destination d ON d.id = p."destinationId"
         LEFT JOIN region r ON r.id = p."regionId"
        WHERE oi."orderId" = $1
        ORDER BY oi.id`,
      [order.id],
    );
    for (const line of lines) {
      const quantity = Math.max(1, Number(line.quantity ?? 1));
      const priceVnd = Math.round(
        Number(line.vndPrice ?? 0) / (perEsim ? quantity : 1),
      );
      for (let i = Number(line.delivered ?? 0); i < quantity; i += 1) {
        list.push({
          orderNumber: order.orderNumber,
          iccid: '',
          planName: line.name ?? '',
          destination: line.destination ?? '',
          planType: line.type ?? null,
          durationDays:
            line.durationDays == null ? null : Number(line.durationDays),
          dataMb: line.dataMb == null ? null : Number(line.dataMb),
          fupSpeed: line.fupSpeed ?? null,
          phoneNumber: null,
          call: line.call == null ? null : Number(line.call),
          sms: line.sms == null ? null : Number(line.sms),
          topUp: Boolean(line.topUp),
          packageCode: line.providerPlanId ?? null,
          slug: line.slug ?? null,
          provider: line.provider ?? null,
          costVnd:
            line.vndCostPrice == null
              ? null
              : Math.round(Number(line.vndCostPrice) / quantity),
          priceVnd,
          priceUsd: rate > 0 ? Math.round((priceVnd / rate) * 100) / 100 : 0,
          createdBy: order.email ?? '',
          orderedAt: new Date(order.createdAt),
          activationDeadline: null,
          lpa: '',
          qrUrl: '',
          missingReason: missingEsimReason(line),
        });
      }
    }

    return {
      filename: downloadFilename(`Danh-sach-eSIM-${order.orderNumber}`),
      content: await buildBulkEsimList(list, options),
    };
  }

  /**
   * Create the buyer's account so an đặt đơn hộ order has an owner (#041).
   *
   * Deliberately WITHOUT a password. The customer asked staff to order for them
   * precisely because they did not want to deal with the website, so minting a
   * temporary password and emailing it would put the errand back — and an
   * unsolicited credentials email to someone who never signed up is worse than
   * no email. The account is otherwise a normal customer account: the eSIM is
   * delivered to this address, the order shows up under it, and if they ever do
   * want to sign in, "quên mật khẩu" sets a password the usual way.
   *
   * The name is whatever the admin typed; blank leaves it null rather than
   * guessing one from the email address.
   */
  private async createBuyerForManualOrder(
    adminUserId: number,
    email: string,
    customerName: string | null,
  ): Promise<User> {
    const name = customerName?.trim() || null;

    const buyer = await this.usersService.create({
      email,
      firstName: name,
      lastName: null,
      role: { id: RoleEnum.user },
      status: { id: StatusEnum.active },
    } as CreateUserDto);

    this.logger.log(
      `submitManualOrder: admin ${adminUserId} created account ${buyer.id} for ${email} (no password set)`,
    );

    return buyer;
  }

  /**
   * Resend the eSIM activation email for an existing paid order. Looks up the
   * eSIMs already stored against the order's items and reuses the same mail
   * template as the initial purchase flow.
   *
   * This action is strictly eSIM-only. Sending the invoice email is a separate
   * concern handled by the "Issue invoice" flow (PATCH /invoices/:id with
   * status = ISSUED). Mixing the two channels into one button caused
   * misleading UX where clicking "Resend eSIM" would silently dispatch an
   * invoice mail.
   */
  async resendEsimEmail(
    orderId: number,
    options: {
      onlyOrderItemIds?: number[];
      onlyIccid?: string;
      /**
       * A person pressed "Gửi lại email eSIM": mail every eSIM again. Without
       * it an eSIM already mailed is skipped (doitac-3010 #004).
       */
      force?: boolean;
    } = {},
  ): Promise<{
    sent: number;
    skippedReason?: string;
  }> {
    const order = await this.orderRepository.findById(orderId);
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);

    const buyer = await this.usersService.findById(order.userId);
    if (!buyer?.email) {
      return { sent: 0, skippedReason: 'buyer-has-no-email' };
    }

    const allItems = await this.orderItemsService.findByOrderId(orderId);
    if (!allItems.length) {
      return { sent: 0, skippedReason: 'no-order-items' };
    }

    // The retry button mails only the lines it just re-ordered (#014): mailing
    // the whole order would send the customer a second copy of every eSIM they
    // already had.
    const orderItems = options.onlyOrderItemIds?.length
      ? allItems.filter((item) =>
          options.onlyOrderItemIds!.includes(Number(item.id)),
        )
      : allItems;

    const provisioned = (
      await this.esimsService.findByOrderItemIds(orderItems.map((i) => i.id))
    ).filter(
      // "Gửi lại email eSIM" from one eSIM's page mails that eSIM only
      // (doitac-1410 #039).
      (esim) => !options.onlyIccid || esim.iccid === options.onlyIccid,
    );
    // A refunded eSIM is no longer the customer's: resending its QR code
    // would hand back what was paid back (doitac-3010 #005) — whether the
    // eSIM was refunded alone or with its whole line.
    const refundedItemIds = new Set(
      orderItems
        .filter((item) => item.status === 'refunded')
        .map((item) => Number(item.id)),
    );
    const esims = provisioned.filter(
      (esim) =>
        esim.status !== 'refunded' &&
        !refundedItemIds.has(Number(esim.orderItemId)),
    );

    if (provisioned.length > 0 && esims.length === 0) {
      return { sent: 0, skippedReason: 'all-esims-refunded' };
    }
    if (esims.length === 0) {
      this.logger.warn(
        `resendEsimEmail: no esims provisioned yet for order ${orderId}`,
      );
      return { sent: 0, skippedReason: 'no-esims-provisioned-yet' };
    }

    const plansById = new Map<number, Plan>();
    for (const item of orderItems) {
      if (!plansById.has(item.planId)) {
        const plan = await this.plansService.findById(item.planId);
        if (plan) plansById.set(item.planId, plan);
      }
    }

    let sent = 0;
    for (const esim of esims) {
      const plan = esim.planId != null ? plansById.get(esim.planId) : undefined;
      try {
        await this.mailService.sendEsimPurchase(
          {
            to: buyer.email,
            esimId: esim.id,
            qrAccessToken: esim.qrAccessToken,
            iccid: esim.iccid,
            activationCode: esim.activationCode,
            lpa: esim.lpa,
            smdpAddress: esim.smdpAddress,
            apn: esim.apnValue,
            phoneNumber: esim.phoneNumber,
            planName: plan?.standardName || plan?.name || '',
            callMinutes: plan?.call ?? null,
            smsCount: plan?.sms ?? null,
            planData: plan ?? null,
            orderNumber: order.orderNumber,
          },
          { force: options.force },
        );
        sent += 1;
      } catch (err) {
        this.logger.error(
          `resendEsimEmail: failed to send for esim ${esim.id} of order ${orderId}: ${(err as Error).message}`,
        );
      }
    }

    return { sent };
  }

  private async sendEsimPurchaseEmails(
    userId: number,
    orderNumber: string,
    orderItemIds: number[],
    // `call` / `sms` so the email can state the allowance (#023).
    localItems: Array<{
      planId: number;
      plan: {
        name: string;
        /** The name under the one naming rule (vande #020). */
        standardName?: string | null;
        call?: number | null;
        sms?: number | null;
        dataMb?: number | null;
        durationDays?: number | null;
        type?: string | null;
      };
    }>,
  ): Promise<void> {
    if (orderItemIds.length === 0) return;

    try {
      const user = await this.usersService.findById(userId);
      if (!user?.email) return;

      const esims = await this.esimsService.findByOrderItemIds(orderItemIds);

      for (const esim of esims) {
        const plan = localItems.find((i) => i.planId === esim.planId);
        await this.mailService.sendEsimPurchase({
          to: user.email,
          esimId: esim.id,
          qrAccessToken: esim.qrAccessToken,
          iccid: esim.iccid,
          activationCode: esim.activationCode,
          lpa: esim.lpa,
          smdpAddress: esim.smdpAddress,
          apn: esim.apnValue,
          phoneNumber: esim.phoneNumber,
          planName: plan?.plan.standardName || plan?.plan.name || '',
          callMinutes: plan?.plan.call ?? null,
          smsCount: plan?.plan.sms ?? null,
          planData: plan?.plan ?? null,
          orderNumber,
        });
      }
    } catch (err) {
      this.logger.error(
        `Failed to send esim purchase email: ${(err as Error).message}`,
      );
    }
  }

  async findManyWithPagination({
    filterOptions,
    sortOptions,
    paginationOptions,
  }: {
    filterOptions?: FilterOrderDto | null;
    sortOptions?: SortOrderDto[] | null;
    paginationOptions: IPaginationOptions;
  }): Promise<[Order[], number]> {
    const [orders, count] = await this.orderRepository.findManyWithPagination({
      filterOptions,
      sortOptions,
      paginationOptions,
    });

    if (orders.length > 0) {
      const orderIds = orders.map((o) => o.id);

      // Batch fetch invoice existence, item counts and affiliate commissions
      const [
        invoiceOrderIds,
        itemCounts,
        productQuantities,
        commissions,
        esimErrors,
      ] = await Promise.all([
        this.invoiceRepository.findOrderIdsWithInvoice(orderIds),
        this.orderItemsService.countByOrderIds(orderIds),
        this.orderItemsService.sumQuantityByOrderIds(orderIds),
        // One query for the page, so the affiliate badge costs nothing
        // per row (#095).
        this.partnersService.getCommissionSummariesByOrderIds(orderIds),
        // The badge beside the order number (vande-0411 #010).
        this.orderItemsService.countProvisionErrorsByOrderIds(orderIds),
      ]);

      const invoiceSet = new Set(invoiceOrderIds);
      for (const order of orders) {
        order.isInvoice = invoiceSet.has(order.id);
        order.esimErrorCount = esimErrors.get(order.id) ?? 0;
        // A topup order has no order lines: it is one package put on one
        // eSIM, so it counts as 1, not 0 (vande #023).
        const isTopup = order.orderType === 'TOPUP';
        order.itemCount = itemCounts.get(order.id) || (isTopup ? 1 : 0);
        // What the customer counts: eSIMs, not order lines (#064).
        order.productQuantity =
          productQuantities.get(order.id) || (isTopup ? 1 : 0);

        const commission = commissions.get(order.id);
        order.partnerCommission = commission
          ? {
              partnerId: commission.partnerId,
              partnerName: commission.partnerName,
              commissionVnd: commission.commissionVnd,
              commissionPercent: commissionShareOfOrder(
                commission.commissionVnd +
                  (commission.reversedCommissionVnd ?? 0),
                order,
                commission.commissionPercentSnapshot,
              ),
              status: commission.status,
            }
          : null;
      }
    }

    return [orders, count];
  }

  findById(id: Order['id']): Promise<NullableType<Order>> {
    return this.orderRepository.findById(id);
  }

  /**
   * The topup half of an order detail (#015): what the package gave, and the
   * eSIM it was applied to so the result can be reconciled.
   *
   * The package details come from the snapshot stored at checkout, never from a
   * fresh provider lookup — a catalogue that has moved on must not rewrite
   * history on a past order.
   */
  /**
   * Topups placed before the package snapshot existed (22/09/2026) have no
   * package name, data, duration, and a cost of 0đ (#021, test round 4).
   * Airalo still lists the package for the eSIM, so the snapshot is read back
   * from it once and stored on the order; failing that, what the package code
   * itself says ("change-plus-7days-3gb-topup" → 3 GB, 7 days) is used.
   * Mutates `order` so the page shows the figures on this very request.
   */
  private async healTopupSnapshot(order: Order): Promise<void> {
    const missingSnapshot = !order.topupPackageName;
    const missingCost = !(Number(order.vndCostPrice) > 0);
    if (!missingSnapshot && !missingCost) return;

    const patch: Partial<Order> = {};
    if (
      order.topupProvider?.toUpperCase() === 'AIRALO' &&
      order.targetIccid &&
      order.topupPackageId
    ) {
      try {
        const packages = await this.airaloService.listTopupPackages(
          order.targetIccid,
        );
        const pkg = packages.find((p) => p.id === order.topupPackageId);
        if (pkg) {
          if (missingSnapshot) {
            patch.topupPackageName = pkg.title ?? null;
            patch.topupDataText = pkg.data ?? null;
            patch.topupDurationDays = pkg.day ?? null;
            patch.topupIsUnlimited = !!pkg.is_unlimited;
          }
          if (missingCost && Number(pkg.net_price) > 0) {
            const rate = await this.exchangeRateService.getUsdToVndRate();
            patch.vndCostPrice = Math.round(Number(pkg.net_price) * rate);
          }
        }
      } catch (err) {
        this.logger.warn(
          `healTopupSnapshot: Airalo lookup failed for ${order.orderNumber}: ${(err as Error).message}`,
        );
      }
    }

    if (missingSnapshot && !patch.topupPackageName && order.topupPackageId) {
      const parsed = topupFromPackageCode(order.topupPackageId);
      if (parsed.dataText || parsed.durationDays) {
        patch.topupDataText = parsed.dataText;
        patch.topupDurationDays = parsed.durationDays;
        patch.topupPackageName = [
          parsed.dataText,
          parsed.durationDays ? `${parsed.durationDays} days` : null,
        ]
          .filter(Boolean)
          .join(' - ');
      }
    }

    if (Object.keys(patch).length === 0) return;
    Object.assign(order, patch);
    try {
      await this.orderRepository.update(order.id, patch);
    } catch (err) {
      this.logger.warn(
        `healTopupSnapshot: could not store the snapshot of ${order.orderNumber}: ${(err as Error).message}`,
      );
    }
  }

  private async buildTopupDetail(
    order: Order,
  ): Promise<AdminOrderTopupDto | null> {
    if (order.orderType !== 'TOPUP' || !order.targetIccid) return null;

    const esim = await this.esimsService.findByIccid(order.targetIccid);
    let planName: string | null = null;
    if (esim?.planId != null) {
      const plan = await this.plansService.findById(esim.planId);
      planName = plan?.name ?? null;
    }

    // The order the eSIM came from, so an admin can jump back to the purchase
    // — shown by its order number, not its id (#021, test round 4).
    let originalOrderId: number | null = null;
    let originalOrderNumber: string | null = null;
    if (esim?.orderItemId != null) {
      const orderItem = await this.orderItemsService.findById(esim.orderItemId);
      originalOrderId =
        orderItem?.orderId != null ? Number(orderItem.orderId) : null;
      if (originalOrderId != null) {
        const original = await this.orderRepository.findById(originalOrderId);
        originalOrderNumber = original?.orderNumber ?? null;
      }
    }

    await this.healTopupSnapshot(order);

    return {
      targetIccid: order.targetIccid,
      provider: order.topupProvider ?? null,
      packageId: order.topupPackageId ?? null,
      packageName: order.topupPackageName ?? null,
      dataText: order.topupDataText ?? null,
      durationDays: order.topupDurationDays ?? null,
      isUnlimited: !!order.topupIsUnlimited,
      targetEsim: esim
        ? {
            id: esim.id,
            iccid: esim.iccid,
            status: esim.status,
            provider: esim.provider ?? null,
            planName,
            dataUsed: esim.dataUsed ?? null,
            dataTotal: esim.dataTotal ?? null,
            expiresAt: esim.expiresAt ?? null,
            activatedAt: esim.activatedAt ?? null,
            originalOrderId,
            originalOrderNumber,
          }
        : null,
    };
  }

  /**
   * "Ghi chú" an admin keeps on an order (doitac-1410 #067), for the record.
   */
  async addOrderNote(orderId: number, body: string, adminId: number) {
    const text = String(body ?? '').trim();
    if (text.length < 2) {
      throw new BadRequestException('Vui lòng nhập nội dung ghi chú.');
    }
    const order = await this.orderRepository.findById(orderId);
    if (!order) throw new NotFoundException('Không tìm thấy đơn hàng.');
    const [note] = await this.dataSource.query(
      `INSERT INTO order_note ("orderId", "adminId", body)
       VALUES ($1, $2, $3)
       RETURNING id, "orderId", body, "createdAt"`,
      [orderId, adminId, text.slice(0, 2000)],
    );
    return note;
  }

  /**
   * The order's admin notes and every refund with its reason and the
   * admin's own note (doitac-1410 #067) — the refund note used to be saved
   * and shown nowhere.
   */
  private async orderNotesAndRefunds(orderId: number): Promise<{
    notes: { id: number; body: string; createdAt: Date; by: string }[];
    refunds: {
      id: number;
      createdAt: Date;
      mode: string;
      amountVnd: number;
      esimCount: number | null;
      reason: string | null;
      adminNote: string | null;
      by: string | null;
    }[];
  }> {
    const adminName = `COALESCE(NULLIF(TRIM(CONCAT(u."firstName", ' ', u."lastName")), ''), u.email)`;
    const [notes, refunds] = await Promise.all([
      this.dataSource.query(
        `SELECT n.id, n.body, n."createdAt", ${adminName} AS "by"
           FROM order_note n
           LEFT JOIN "user" u ON u.id = n."adminId"
          WHERE n."orderId" = $1
          ORDER BY n."createdAt" DESC, n.id DESC`,
        [orderId],
      ),
      this.dataSource.query(
        `SELECT r.id, r."createdAt", r.mode, r."amountVnd", r."esimCount",
                r.reason, r."adminNote", ${adminName} AS "by"
           FROM order_refund r
           LEFT JOIN "user" u ON u.id = r."createdByAdminId"
          WHERE r."orderId" = $1
          ORDER BY r."createdAt" DESC, r.id DESC`,
        [orderId],
      ),
    ]);
    return {
      notes: (notes as Record<string, any>[]).map((n) => ({
        id: Number(n.id),
        body: String(n.body),
        createdAt: n.createdAt,
        by: n.by ?? 'Admin',
      })),
      refunds: (refunds as Record<string, any>[]).map((r) => ({
        id: Number(r.id),
        createdAt: r.createdAt,
        mode: String(r.mode),
        amountVnd: Number(r.amountVnd ?? 0),
        esimCount: r.esimCount == null ? null : Number(r.esimCount),
        reason: r.reason ?? null,
        adminNote: r.adminNote ?? null,
        by: r.by ?? null,
      })),
    };
  }

  async findDetailById(id: Order['id']): Promise<AdminOrderDetailDto | null> {
    const order = await this.orderRepository.findById(id);
    if (!order) return null;

    // What a refund claws back, as it was fixed when the order was placed
    // (vande #065): the referrer's reward and their tier at that moment.
    const [referral] = (await this.dataSource.query(
      `SELECT "rewardVnd", status, "membershipTierSnapshot"
         FROM order_referral WHERE "orderId" = $1`,
      [order.id],
    )) as {
      rewardVnd: string;
      status: string;
      membershipTierSnapshot: string;
    }[];

    const orderItems = await this.orderItemsService.findByOrderId(order.id);

    const [esims, plans, user, coupon, invoice, partnerCommission] =
      await Promise.all([
        this.esimsService.findByOrderItemIds(orderItems.map((i) => i.id)),
        Promise.all(
          orderItems.map((i) => this.plansService.findById(i.planId)),
        ),
        this.usersService.findById(order.userId),
        order.couponCode
          ? this.couponsService.findByCode(order.couponCode)
          : Promise.resolve(null),
        this.invoiceRepository.findByOrderId(order.id),
        // Who earned on this order and how much (#095).
        this.partnersService.getCommissionSummaryByOrderId(order.id),
      ]);

    const paidTopupsByIccid = new Map(
      await Promise.all(
        esims
          .filter((esim) => esim.iccid)
          .map(
            async (esim) =>
              [
                esim.iccid,
                (await this.esimsService.findTopupsByIccid(esim.iccid)).map(
                  (topup) => ({
                    orderId: topup.orderId,
                    orderNumber: topup.orderNumber,
                    vndPrice: topup.vndPrice,
                  }),
                ),
              ] as const,
          ),
      ),
    );
    const esimsByOrderItemId = new Map<number, typeof esims>();
    for (const esim of esims) {
      if (esim.orderItemId == null) continue;
      const list = esimsByOrderItemId.get(esim.orderItemId) ?? [];
      list.push(esim);
      esimsByOrderItemId.set(esim.orderItemId, list);
    }

    const topup = await this.buildTopupDetail(order);
    const pacedProvision = await this.pacedProvisionState(Number(order.id));
    const { notes, refunds } = await this.orderNotesAndRefunds(order.id);

    // Money before / after refunds (#009, round 4), and each line's share of
    // the discount, which is what refunding that line pays back.
    const shares = allocateDiscount(
      orderItems as PricedLine[],
      orderDiscountVnd(order),
    );
    const refundTotals = await this.walletsService.getRefundTotalsByOrderId(
      order.id,
    );
    const originalOrderValueVnd =
      Number(order.payableVndPrice ?? order.vndPrice ?? 0) +
      Number(order.walletSpentVndAmount ?? 0);
    const refundedVnd = Number(order.refundedAmountVnd ?? 0);
    const orderValueVnd = Math.max(originalOrderValueVnd - refundedVnd, 0);
    const originalVndCostPrice = Number(order.vndCostPrice ?? 0);
    const originalTotalAmount = Number(order.totalAmount ?? 0);
    const afterRefund = {
      originalOrderValueVnd,
      orderValueVnd,
      originalVndCostPrice,
      vndCostPrice: Math.max(
        originalVndCostPrice -
          refundedCostVnd(orderItems as PricedLine[], esims),
        0,
      ),
      originalTotalAmount,
      totalAmount:
        originalOrderValueVnd > 0
          ? Math.round(
              (originalTotalAmount * orderValueVnd * 100) /
                originalOrderValueVnd,
            ) / 100
          : originalTotalAmount,
      refundedVnd,
      refundedToWalletVnd: refundTotals.walletVnd,
      refundedDirectVnd: refundTotals.directVnd,
      originalCashbackVnd: Number(order.cashbackAmountVnd ?? 0),
      cashbackVnd: Math.max(
        Number(order.cashbackAmountVnd ?? 0) - refundTotals.cashbackReversedVnd,
        0,
      ),
      originalCommissionVnd: partnerCommission
        ? partnerCommission.commissionVnd +
          (partnerCommission.reversedCommissionVnd ?? 0)
        : null,
      commissionVnd: partnerCommission?.commissionVnd ?? null,
    };

    return {
      id: order.id,
      // The buyer's tier and cashback rate when they ordered (vande #065).
      membershipTierSnapshot: order.membershipTierSnapshot ?? null,
      cashbackPercentSnapshot:
        order.cashbackPercentSnapshot == null
          ? null
          : Number(order.cashbackPercentSnapshot),
      referralReward: referral
        ? {
            rewardVnd: Number(referral.rewardVnd ?? 0),
            status: referral.status,
            referrerTierSnapshot: referral.membershipTierSnapshot ?? null,
          }
        : null,
      // "Vị trí & IP" (vande #058).
      buyerIp: order.buyerIp ?? null,
      buyerLocation: order.buyerLocation ?? null,
      trafficSource: order.trafficSource ?? null,
      trafficDetail: order.trafficDetail ?? null,
      // "payment $" (doitac-3010 #043).
      checkoutLocale: order.checkoutLocale ?? null,
      paymentUsdIssue: isPaymentUsdIssue(order),
      // Ordered in bulk from a file (vande #057).
      bulkMode: order.bulkMode ?? null,
      bulkEmailIntervalSec: order.bulkEmailIntervalSec ?? null,
      pacedProvision,
      subtotalVndPrice: Number(order.subtotalVndPrice ?? 0),
      payableVndPrice: Number(order.payableVndPrice ?? 0),
      refundedAmountVnd: refundedVnd,
      refundStatus: order.refundStatus ?? null,
      afterRefund,
      // doitac-1410 #067
      notes,
      refunds,
      userId: order.userId,
      user: user
        ? {
            id: user.id,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            phoneNumber: user.phoneNumber ?? null,
          }
        : null,
      orderNumber: order.orderNumber,
      // Desktop / mobile / tablet and the browser it was bought from (#082).
      device: order.userAgent ? deviceInfo(order.userAgent) : null,
      status: order.status,
      orderType: order.orderType ?? 'BUY_NEW',
      topup,
      totalAmount: order.totalAmount,
      currency: order.currency,
      paymentMethod: order.paymentMethod,
      paymentId: order.paymentId,
      couponCode: order.couponCode,
      referralCode: order.referralCode ?? null,
      referralDiscountVndAmount: order.referralDiscountVndAmount ?? 0,
      partnerCommission: partnerCommission
        ? {
            partnerId: partnerCommission.partnerId,
            partnerName: partnerCommission.partnerName,
            partnerStatus: partnerCommission.partnerStatus,
            linkCode: partnerCommission.linkCode,
            commissionVnd: partnerCommission.commissionVnd,
            // Against what was earned, so a partial refund does not make the
            // rate look lower than the partner's tier (#014).
            commissionPercent: commissionShareOfOrder(
              partnerCommission.commissionVnd +
                (partnerCommission.reversedCommissionVnd ?? 0),
              order,
              partnerCommission.commissionPercentSnapshot,
            ),
            status: partnerCommission.status,
            rejectionReason: partnerCommission.rejectionReason,
            tierSnapshot: partnerCommission.tierSnapshot,
          }
        : null,
      attributionWarning: order.attributionWarning ?? null,
      // Every click and code weighed for the partner (doitac-3010 #022).
      attributionTrace: await this.partnersService
        .findAttributionTrace(order.id)
        .catch(() => null),
      discountAmount: order.discountAmount,
      couponDiscountVndAmount: order.couponDiscountVndAmount ?? 0,
      vndPrice: order.vndPrice,
      vndCostPrice: order.vndCostPrice,
      walletSpentVndAmount: order.walletSpentVndAmount,
      cashbackAmountVnd: order.cashbackAmountVnd,
      coupon: coupon ?? null,
      items: orderItems.map((item, idx) => {
        const plan = plans[idx];
        return {
          id: item.id,
          planId: item.planId,
          plan: plan
            ? {
                id: plan.id,
                name: plan.name,
                slug: plan.slug,
                durationDays: plan.durationDays,
                dataMb: plan.dataMb,
                price: plan.price,
                vndPrice: plan.vndPrice,
                currency: plan.currency,
                speed: plan.speed,
                fupSpeed: plan.fupSpeed,
                validityStart: plan.validityStart ?? null,
                operatorName: plan.operatorName,
                countryCode: plan.countryCode,
                provider: plan.provider,
                call: plan.call ?? null,
                sms: plan.sms ?? null,
                locationInfo: this.buildLocationInfo(plan),
                // Greys the line out of the refund picker (doitac-1410 #080).
                isRefundable: isPlanRefundable(plan),
                // "Thông tin kỹ thuật" of each eSIM (doitac-1410 #081).
                ipExport: plan.ipExport ?? null,
                topUp: !!plan.topUp,
                purchaseKind: planPurchaseKind(plan),
                // The order's product block (vande #024).
                standardName: plan.standardName ?? null,
                providerPlanId: plan.providerPlanId,
                type: plan.type,
                isAddOn: !!plan.isAddOn,
                isAbleMultidate: !!plan.isAbleMultidate,
                isKyc: !!plan.isKyc,
                dailyResetPolicy: plan.dailyResetPolicy ?? null,
                dailyResetUtcOffset: plan.dailyResetUtcOffset ?? null,
              }
            : null,
          orderRequestId: item.orderRequestId,
          providerOrderId: item.providerOrderId,
          providerOrderCode: item.providerOrderCode,
          // Why the supplier has not taken this line yet (vande #003).
          provisioning: item.lastProvisionError
            ? {
                attempts: item.provisionAttempts ?? 0,
                lastError: item.lastProvisionError,
                lastAttemptAt: item.lastProvisionAttemptAt ?? null,
                nextAutoRetryAt: nextAutoRetryAt(
                  order,
                  item,
                  plans[idx]?.provider ?? null,
                ),
                stopReason: autoRetryStopReason(
                  order,
                  item,
                  plans[idx]?.provider ?? null,
                ),
              }
            : null,
          status: item.status,
          price: item.price,
          currency: item.currency,
          quantity: item.quantity,
          // Days the customer picked for a day pass (vande #006): the plan's
          // own durationDays is 1, so the admin read "1 ngày" for a 30-day buy.
          periodNum: item.periodNum ?? null,
          vndPrice: item.vndPrice,
          vndCostPrice: item.vndCostPrice,
          discountShareVnd: shares.get(Number(item.id)) ?? 0,
          netVndPrice: netLineVnd(
            item as PricedLine,
            shares.get(Number(item.id)) ?? 0,
          ),
          // The same status the eSIM list shows — sent / in use / expired /
          // refunded — not the raw supplier status (vande #024).
          esims: (esimsByOrderItemId.get(item.id) ?? []).map((esim) => ({
            ...esim,
            lifecycleStatus: esimLifecycleStatus(esim, plan ?? null),
            // What the refund screen warns about (vande-0411 #008).
            paidTopups: paidTopupsByIccid.get(esim.iccid) ?? [],
          })),
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        };
      }),
      invoice: invoice
        ? {
            id: invoice.id,
            status: invoice.status,
            companyName: invoice.companyName,
            taxCode: invoice.taxCode,
            address: invoice.address,
            invoicePhone: invoice.invoicePhone,
            invoiceEmail: invoice.invoiceEmail,
            // "Số hóa đơn VAT" (doitac-3010 #044).
            invoiceNumber: invoice.invoiceNumber ?? null,
            buyerType: invoice.buyerType ?? 'company',
            createdAt: invoice.createdAt,
            updatedAt: invoice.updatedAt,
          }
        : null,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };
  }

  async update(
    id: Order['id'],
    updateOrderDto: Partial<Order> & UpdateOrderDto,
  ): Promise<Order | null> {
    return this.orderRepository.update(id, {
      ...(updateOrderDto.userId !== undefined && {
        userId: updateOrderDto.userId,
      }),
      ...(updateOrderDto.orderNumber !== undefined && {
        orderNumber: updateOrderDto.orderNumber,
      }),
      ...(updateOrderDto.status !== undefined && {
        status: updateOrderDto.status,
      }),
      ...(updateOrderDto.totalAmount !== undefined && {
        totalAmount: updateOrderDto.totalAmount,
      }),
      ...(updateOrderDto.currency !== undefined && {
        currency: updateOrderDto.currency,
      }),
      ...(updateOrderDto.paymentMethod !== undefined && {
        paymentMethod: updateOrderDto.paymentMethod,
      }),
      ...(updateOrderDto.paymentId !== undefined && {
        paymentId: updateOrderDto.paymentId,
      }),
      ...(updateOrderDto.bankTransferCode !== undefined && {
        bankTransferCode: updateOrderDto.bankTransferCode,
      }),
      // The SePay account the QR named (vande-1411 #046).
      ...(updateOrderDto.sepayAccount !== undefined && {
        sepayAccount: updateOrderDto.sepayAccount,
      }),
      ...(updateOrderDto.cashbackTransactionId !== undefined && {
        cashbackTransactionId: updateOrderDto.cashbackTransactionId,
      }),
      ...(updateOrderDto.cashbackReversedAt !== undefined && {
        cashbackReversedAt: updateOrderDto.cashbackReversedAt,
      }),
      ...(updateOrderDto.refundStatus !== undefined && {
        refundStatus: updateOrderDto.refundStatus,
      }),
      ...(updateOrderDto.refundedAmountVnd !== undefined && {
        refundedAmountVnd: updateOrderDto.refundedAmountVnd,
      }),
    });
  }

  async finalizePaidOrder(
    id: Order['id'],
    payload: {
      paymentMethod: string;
      paymentId?: string | null;
      mutedEmail?: boolean;
    },
  ): Promise<Order | null> {
    // Only the call that moves the order out of `pending` goes on (security
    // 12/11/2026): the signed OnePay parameters come back to the buyer on the
    // return URL, and replaying them at once used to provision the order once
    // per request. A cancelled or already-paid order is not paid again.
    const claimed = await this.claimPendingOrder(id, 'paid', {
      paymentMethod: payload.paymentMethod,
      paymentId: payload.paymentId ?? null,
    });
    if (!claimed) {
      this.logger.warn(
        `finalizePaidOrder: order ${id} is no longer pending — not paid again`,
      );
      return null;
    }
    const updatedOrder = await this.findById(id);
    if (updatedOrder) {
      await this.walletsService.completePaidOrderBenefits(updatedOrder);
      if (updatedOrder.attributedPartnerId) {
        try {
          await this.partnersService.creditCommissionForOrder(updatedOrder.id);
        } catch (err) {
          this.logger.error(
            `Failed to credit partner commission for order ${updatedOrder.id}: ${(err as Error).message}`,
          );
        }
      }
      // Auto-send the invoice confirmation email when an invoice request was
      // attached to the order at checkout. Skip when explicitly muted, e.g.
      // admin "đặt đơn hộ" (the admin will trigger this manually after
      // verifying the offline payment).
      if (!payload.mutedEmail) {
        await this.sendInvoiceEmailIfRequested(updatedOrder);
      }
    }
    return updatedOrder;
  }

  /**
   * Move an order from `pending` to `status` in one statement, so of several
   * concurrent payment notices exactly one wins (security 12/11/2026).
   * Returns false when the order was not pending any more.
   */
  async claimPendingOrder(
    id: Order['id'],
    status: string,
    fields: { paymentMethod?: string | null; paymentId?: string | null } = {},
  ): Promise<boolean> {
    const rows: unknown[] = await this.dataSource.query(
      `UPDATE "order"
          SET status = $2,
              "paymentMethod" = COALESCE($3, "paymentMethod"),
              "paymentId" = COALESCE($4, "paymentId"),
              "updatedAt" = now()
        WHERE id = $1 AND status = 'pending'
        RETURNING id`,
      [
        Number(id),
        status,
        fields.paymentMethod ?? null,
        fields.paymentId ?? null,
      ],
    );
    // pg returns [rows, count] for UPDATE … RETURNING through TypeORM.
    const list = Array.isArray(rows[0]) ? (rows[0] as unknown[]) : rows;
    return list.length > 0;
  }

  /**
   * Look up the optional invoice request attached to an order and send the
   * invoice-issued email to the customer's `invoiceEmail`. Errors are logged
   * but never propagated — the email is a side-effect of paid-order
   * finalization and must not break that flow.
   */
  private async sendInvoiceEmailIfRequested(order: Order): Promise<void> {
    try {
      const invoice = await this.invoiceRepository.findByOrderId(order.id);
      if (!invoice) return;

      await this.mailService.sendInvoiceIssued({
        to: invoice.invoiceEmail,
        orderNumber: order.orderNumber,
        companyName: invoice.companyName,
        taxCode: invoice.taxCode,
        address: invoice.address,
        totalAmountVnd: order.payableVndPrice ?? order.vndPrice ?? 0,
      });
      this.logger.log(
        `Invoice email sent for order ${order.orderNumber} to ${invoice.invoiceEmail}`,
      );
    } catch (err) {
      this.logger.error(
        `Failed to send invoice email for order ${order.orderNumber}: ${(err as Error).message}`,
      );
    }
  }

  async releaseWalletHoldForOrder(orderId: number): Promise<void> {
    await this.walletsService.releaseHoldForOrder(orderId);
  }

  async refundOrder(id: Order['id'], dto: RefundOrderDto, adminId: number) {
    const order = await this.orderRepository.findById(id);
    if (!order) throw new NotFoundException(`Order ${id} not found`);

    // Checked before any supplier is asked to cancel. An order marked failed
    // whose eSIM came back anyway can be refunded too (vande-1411 #009), from
    // the eSIM's page; one with no eSIM delivered has nothing to refund.
    if (order.status === 'failed') {
      const lines = await this.orderItemsService.findByOrderId(order.id);
      const delivered = await this.esimsService.findByOrderItemIds(
        lines.map((line) => Number(line.id)),
      );
      if (!delivered.some((esim) => esim.status !== 'refunded')) {
        throw new UnprocessableEntityException(
          `Đơn ${order.orderNumber} đang lỗi và chưa có eSIM nào được giao, không có gì để hoàn.`,
        );
      }
    } else if (order.status && !['paid', 'refunded'].includes(order.status)) {
      // The wallet checks it again, after the suppliers; refusing here
      // spares a supplier cancel of an order that cannot be refunded.
      throw new BadRequestException('Only paid orders can be refunded');
    }

    // Per-item refund (#027) and per-eSIM refund (#008, round 4): validate the
    // selection belongs to this order before touching any supplier, and cap the
    // amount at what it is actually worth so a slip cannot refund more than was
    // paid for it.
    const isPartial = !!(dto.orderItemIds?.length || dto.esimIds?.length);
    // How many eSIMs this refund gives back is counted as the difference,
    // before and after: several steps mark eSIMs refunded on the way (the
    // supplier cancel of local stock, the wallet when the order ends fully
    // refunded), and counting only those still unmarked at the end gave
    // "Khách hoàn 3 eSIM" for a refund of 4 (doitac-3010 #011).
    const refundedBefore = await this.countRefundedEsims(order.id);
    let selectedItemIds: number[] = [];
    let selectedEsims: Esim[] = [];
    let orderItems: OrderItem[] = [];
    if (!isPartial) {
      // The refund screen makes the admin pick the lines of such an order; a
      // whole-order request must not get round it (vande-0411 #007).
      const blocked: string[] = [];
      for (const item of await this.orderItemsService.findByOrderId(order.id)) {
        if (item.status === 'refunded') continue;
        const plan = await this.plansService.findById(item.planId);
        if (plan && !isPlanRefundable(plan)) {
          blocked.push(plan.name ?? `#${item.id}`);
        }
      }
      if (blocked.length) {
        throw new UnprocessableEntityException(
          `Gói không hỗ trợ hoàn tiền: ${blocked.join(', ')}`,
        );
      }
    }
    if (isPartial) {
      orderItems = await this.orderItemsService.findByOrderId(order.id);
      const validIds = new Set(orderItems.map((item) => Number(item.id)));
      const unknown = (dto.orderItemIds ?? []).filter(
        (id) => !validIds.has(id),
      );
      if (unknown.length) {
        throw new NotFoundException(
          `Order items ${unknown.join(', ')} do not belong to order ${order.id}`,
        );
      }
      selectedItemIds = dto.orderItemIds ?? [];

      if (dto.esimIds?.length) {
        const orderEsims = await this.esimsService.findByOrderItemIds([
          ...validIds,
        ]);
        const byId = new Map(orderEsims.map((esim) => [Number(esim.id), esim]));
        const unknownEsims = dto.esimIds.filter((id) => !byId.has(id));
        if (unknownEsims.length) {
          throw new NotFoundException(
            `eSIMs ${unknownEsims.join(', ')} do not belong to order ${order.id}`,
          );
        }
        const picked = dto.esimIds.map((id) => byId.get(id)!);
        const done = picked.filter((esim) => esim.status === 'refunded');
        if (done.length) {
          throw new UnprocessableEntityException(
            `eSIMs ${done.map((e) => e.iccid).join(', ')} were already refunded`,
          );
        }
        // An eSIM of a line refunded whole is already covered by that line.
        selectedEsims = picked.filter(
          (esim) => !selectedItemIds.includes(Number(esim.orderItemId)),
        );
      }

      // Lines and eSIMs of a plan that is not refundable cannot be picked
      // (doitac-1410 #080): the supplier does not take them back.
      const pickedLineIds = new Set([
        ...selectedItemIds,
        ...selectedEsims.map((esim) => Number(esim.orderItemId)),
      ]);
      const blocked: string[] = [];
      for (const item of orderItems) {
        if (!pickedLineIds.has(Number(item.id))) continue;
        const plan = await this.plansService.findById(item.planId);
        if (plan && !isPlanRefundable(plan)) {
          blocked.push(plan.name ?? `#${item.id}`);
        }
      }
      if (blocked.length) {
        throw new UnprocessableEntityException(
          `Gói không hỗ trợ hoàn tiền: ${blocked.join(', ')}`,
        );
      }

      // Valued AFTER the order's discount, shared over the lines by price
      // (#009, round 4): at list price, refunding every line one by one paid
      // the whole coupon back on top of what the customer had paid.
      const itemById = new Map(orderItems.map((i) => [Number(i.id), i]));
      const shares = allocateDiscount(
        orderItems as PricedLine[],
        orderDiscountVnd(order),
      );
      const shareOf = (itemId: number) => shares.get(itemId) ?? 0;
      const selectedValue =
        orderItems
          .filter((item) => selectedItemIds.includes(Number(item.id)))
          .reduce(
            (sum, item) =>
              sum + netLineVnd(item as PricedLine, shareOf(Number(item.id))),
            0,
          ) +
        selectedEsims.reduce((sum, esim) => {
          const line = itemById.get(Number(esim.orderItemId));
          return line
            ? sum + netUnitVnd(line as PricedLine, shareOf(Number(line.id)))
            : sum;
        }, 0);

      if (Number(dto.amountVnd) > selectedValue) {
        throw new UnprocessableEntityException(
          `Refund ${dto.amountVnd} exceeds the value of the selected items (${selectedValue})`,
        );
      }
    }

    // A partner paid from the deposit wallet, so the money goes back there,
    // never to the eXU wallet of the partner's user account (doitac-0911
    // #001: PTN-261104004736115-O6YPBE got 359.000đ in eXU). Checked before
    // any supplier is asked, against what the deposit wallet has not had back.
    const partnerRefund =
      order.paymentMethod === PARTNER_WALLET_PAYMENT_METHOD
        ? await this.partnersService.partnerPurchaseRefundRoom(order.id)
        : null;
    if (order.paymentMethod === PARTNER_WALLET_PAYMENT_METHOD) {
      if (!partnerRefund) {
        throw new UnprocessableEntityException(
          'Không tìm thấy ví ký quỹ của đối tác đã mua đơn này.',
        );
      }
      if (Math.round(Number(dto.amountVnd)) > partnerRefund.remainingVnd) {
        throw new UnprocessableEntityException(
          `Số tiền hoàn vượt số còn lại có thể hoàn vào ví ký quỹ (${partnerRefund.remainingVnd}đ).`,
        );
      }
      dto = { ...dto, mode: OrderRefundModeEnum.PARTNER_WALLET };
    } else if (dto.mode === OrderRefundModeEnum.PARTNER_WALLET) {
      throw new UnprocessableEntityException(
        'Chỉ đơn đối tác mua bằng ví ký quỹ mới hoàn vào ví ký quỹ.',
      );
    }

    // Cancel with suppliers before processing refund. A supplier refusing does
    // not stop the refund — the customer is owed it either way — but the admin
    // is told, so they can chase the supplier for our money (v3 #002).
    // Only ICCIDs picked = no whole line to cancel; an empty list must NOT fall
    // through to "the whole order".
    const supplierWarnings: string[] =
      !isPartial || selectedItemIds.length
        ? ((await this.cancelOrderWithSuppliers(
            order.id,
            isPartial ? selectedItemIds : undefined,
          )) ?? [])
        : [];
    if (selectedEsims.length) {
      supplierWarnings.push(
        ...(await this.cancelEsimsWithSuppliers(
          selectedEsims,
          orderItems,
          !!dto.airaloRefundReason,
        )),
      );
    }

    // Billion takes delivered eSIMs back through after-sale requests (vande
    // #004) — F008 only cancels an order it has not shipped.
    const supplierRequests: string[] = [];
    const billion = await this.requestBillionRefunds(order, dto, {
      isPartial,
      selectedItemIds,
      selectedEsims,
      orderItems,
      adminId,
    });
    supplierRequests.push(...billion.requests);
    supplierWarnings.push(...billion.warnings);

    // Airalo has no cancel, but takes refund requests (doitac-1410 #079).
    if (dto.airaloRefundReason) {
      const airalo = await this.requestAiraloRefunds(order, dto, {
        isPartial,
        selectedItemIds,
        selectedEsims,
        orderItems,
        adminId,
      });
      supplierRequests.push(...airalo.requests);
      supplierWarnings.push(...airalo.warnings);
    }

    const refund = await this.walletsService.refundOrder(order, dto, adminId);
    if (partnerRefund && refund?.id) {
      await this.partnersService.refundWalletForPurchase(
        partnerRefund.partnerId,
        {
          orderId: order.id,
          orderNumber: order.orderNumber,
          amountVnd: Math.round(Number(dto.amountVnd)),
          suffix: `order-refund:${refund.id}`,
          reason: `Hoàn tiền đơn ${order.orderNumber}: ${dto.reason ?? 'admin hoàn tiền'}`,
          createdByAdminId: adminId,
        },
      );
    }

    // Mark the refunded lines so they drop out of revenue/cost reporting and
    // the CMS can show which part of the order was given back. The overview
    // only counts items with status `completed`.
    for (const itemId of selectedItemIds) {
      await this.markItemRefunded(itemId);
    }

    // How many eSIMs this refund gave back, for the partner's order history
    // (doitac-1410 #020).
    let refundedEsimCount = 0;
    if (!isPartial || selectedItemIds.length) {
      refundedEsimCount += await this.markRefundedEsims(
        order.id,
        isPartial ? selectedItemIds : undefined,
      );
    }

    // Single eSIMs: refunded one by one; their line follows once every eSIM
    // of it has been given back.
    if (selectedEsims.length) {
      for (const esim of selectedEsims) {
        try {
          await this.esimsService.update(esim.id, { status: 'refunded' });
          refundedEsimCount += 1;
        } catch (err) {
          this.logger.error(
            `refundOrder: failed to mark esim ${esim.id} refunded: ${(err as Error).message}`,
          );
        }
      }
      const touchedItems = [
        ...new Set(selectedEsims.map((e) => Number(e.orderItemId))),
      ];
      const after = await this.esimsService.findByOrderItemIds(touchedItems);
      for (const itemId of touchedItems) {
        const lineEsims = after.filter((e) => Number(e.orderItemId) === itemId);
        if (
          lineEsims.length &&
          lineEsims.every((e) => e.status === 'refunded')
        ) {
          await this.markItemRefunded(itemId);
        }
      }
    }

    if (refund?.id) {
      try {
        const counted = Math.max(
          0,
          (await this.countRefundedEsims(order.id)) - refundedBefore,
        );
        await this.dataSource.query(
          `UPDATE order_refund SET "esimCount" = $1 WHERE id = $2`,
          [counted || refundedEsimCount, refund.id],
        );
      } catch (err) {
        this.logger.error(
          `refundOrder: failed to record the eSIM count of refund ${refund.id}: ${(err as Error).message}`,
        );
      }
    }

    if (order.attributedPartnerId) {
      const totalOrderValue =
        Number(order.payableVndPrice ?? order.vndPrice ?? 0) +
        Number(order.walletSpentVndAmount ?? 0);
      const refundedAmountVnd =
        Number(order.refundedAmountVnd ?? 0) +
        Math.round(Number(dto.amountVnd));
      const isFullRefund = refundedAmountVnd >= totalOrderValue;
      try {
        if (isFullRefund) {
          await this.partnersService.reverseCommissionForOrder(order.id, {
            fullRefund: true,
          });
        } else {
          // Only the refunded products lose their commission (#018); the rest
          // of the order still earned it.
          await this.partnersService.adjustCommissionForPartialRefund({
            orderId: order.id,
            refundedAmountVnd,
            orderValueVnd: totalOrderValue,
          });
        }
      } catch (err) {
        this.logger.error(
          `refundOrder: failed to reverse partner commission for order ${order.id}: ${(err as Error).message}`,
        );
      }
    }

    const linked = await this.refundLinkedTopups(order, dto, adminId, {
      isPartial,
      selectedItemIds,
      selectedEsims,
      orderItems,
    });
    supplierRequests.push(...linked.requests);
    supplierWarnings.push(...linked.warnings);

    return { ...refund, supplierWarnings, supplierRequests };
  }

  /**
   * The topups and add-ons of the eSIMs just refunded follow them back
   * (vande-0411 #008): the eSIM is gone, so what was bought on top of it is too,
   * and the supplier's cancel takes them along. The refund screen says so before
   * the admin confirms. Never stops the refund already made: a failure is told
   * to the admin, who can refund that order by hand.
   */
  private async refundLinkedTopups(
    order: Order,
    dto: RefundOrderDto,
    adminId: number,
    ctx: {
      isPartial: boolean;
      selectedItemIds: number[];
      selectedEsims: Esim[];
      orderItems: OrderItem[];
    },
  ): Promise<{ requests: string[]; warnings: string[] }> {
    const requests: string[] = [];
    const warnings: string[] = [];
    if (order.orderType === 'TOPUP') return { requests, warnings };
    try {
      const wholeLines = ctx.isPartial
        ? ctx.selectedItemIds
        : (await this.orderItemsService.findByOrderId(order.id)).map((item) =>
            Number(item.id),
          );
      const lineEsims = wholeLines.length
        ? await this.esimsService.findByOrderItemIds(wholeLines)
        : [];
      const iccids = [
        ...new Set(
          [...lineEsims, ...ctx.selectedEsims]
            .map((esim) => esim.iccid)
            .filter(Boolean),
        ),
      ];
      for (const iccid of iccids) {
        for (const row of await this.esimsService.findTopupsByIccid(iccid)) {
          const topup = await this.orderRepository.findById(row.orderId);
          if (!topup) continue;
          const left =
            Number(topup.payableVndPrice ?? topup.vndPrice ?? 0) +
            Number(topup.walletSpentVndAmount ?? 0) -
            Number(topup.refundedAmountVnd ?? 0);
          // Bought from a partner's deposit wallet: back to that wallet
          // (doitac-0911 #002).
          if (topup.paymentMethod === PARTNER_WALLET_PAYMENT_METHOD) {
            if (['refunded', 'failed', 'cancelled'].includes(topup.status)) {
              continue;
            }
            const linked =
              await this.partnersService.refundPartnerTopupsOfIccids([iccid], {
                sourceOrderNumber: order.orderNumber,
                reason: dto.reason ?? 'Hoàn kèm eSIM',
                adminId,
              });
            for (const done of linked.refunded) {
              requests.push(
                `Đã hoàn kèm đơn ${done.orderNumber} vào ví ký quỹ: ${done.amountVnd.toLocaleString('vi-VN')}đ.`,
              );
            }
            warnings.push(...linked.warnings);
            continue;
          }
          if (left <= 0) continue;
          try {
            // A topup that went through ends "completed"; the wallet refunds
            // only what it reads as paid.
            await this.walletsService.refundOrder(
              { ...topup, status: 'paid' } as Order,
              {
                mode: dto.mode,
                amountVnd: left,
                reason: dto.reason,
                adminNote: `Hoàn kèm eSIM ${iccid} của đơn ${order.orderNumber}`,
              } as RefundOrderDto,
              adminId,
            );
            if (topup.attributedPartnerId) {
              await this.partnersService.reverseCommissionForOrder(topup.id, {
                fullRefund: true,
              });
            }
            requests.push(
              `Đã hoàn kèm đơn ${topup.orderNumber}: ${left.toLocaleString('vi-VN')}đ.`,
            );
            // Only eSIM Access is known to cancel the topup with the eSIM.
            if (topup.topupProvider?.toUpperCase() !== 'ESIM_ACCESS') {
              warnings.push(
                `Đơn ${topup.orderNumber}: kiểm tra nhà cung cấp ${topup.topupProvider ?? ''} có hoàn lại phần mua thêm không.`,
              );
            }
          } catch (err) {
            this.logger.error(
              `refundLinkedTopups: ${topup.orderNumber}: ${(err as Error).message}`,
            );
            warnings.push(
              `Chưa hoàn được đơn ${topup.orderNumber}: ${(err as Error).message}. Vui lòng hoàn đơn này thủ công.`,
            );
          }
        }
      }
    } catch (err) {
      this.logger.error(
        `refundLinkedTopups: order ${order.orderNumber}: ${(err as Error).message}`,
      );
      warnings.push(
        `Không kiểm tra được đơn mua thêm của đơn ${order.orderNumber}: ${(err as Error).message}. Vui lòng kiểm tra thủ công.`,
      );
    }
    return { requests, warnings };
  }

  /**
   * Ask Airalo to refund the Airalo eSIMs of this refund (doitac-1410 #079):
   * whole lines refunded and single eSIMs picked. Airalo reviews each request
   * by hand and pays in Airalo credit, so what was sent is kept as an order
   * note for the admin to follow up. Never stops the customer's refund.
   */
  private async requestAiraloRefunds(
    order: Order,
    dto: RefundOrderDto,
    ctx: {
      isPartial: boolean;
      selectedItemIds: number[];
      selectedEsims: Esim[];
      orderItems: OrderItem[];
      adminId: number;
    },
  ): Promise<{ requests: string[]; warnings: string[] }> {
    const requests: string[] = [];
    const warnings: string[] = [];
    let iccids: string[] = [];
    try {
      const items = ctx.orderItems.length
        ? ctx.orderItems
        : await this.orderItemsService.findByOrderId(order.id);
      const airaloItemIds = new Set<number>();
      for (const item of items) {
        const plan = await this.plansService.findById(item.planId);
        if (plan?.provider === 'airalo') airaloItemIds.add(Number(item.id));
      }
      if (!airaloItemIds.size) return { requests, warnings };

      const wholeLines = (
        ctx.isPartial ? ctx.selectedItemIds : [...airaloItemIds]
      ).filter((id) => airaloItemIds.has(Number(id)));
      const lineEsims = wholeLines.length
        ? await this.esimsService.findByOrderItemIds(wholeLines)
        : [];
      iccids = [
        ...lineEsims.filter((e) => e.status !== 'refunded'),
        ...ctx.selectedEsims.filter((e) =>
          airaloItemIds.has(Number(e.orderItemId)),
        ),
      ]
        .map((e) => e.iccid)
        .filter(Boolean);
    } catch (err) {
      warnings.push(
        `Airalo: không xác định được eSIM cần hoàn — ${(err as Error).message}`,
      );
      return { requests, warnings };
    }
    if (!iccids.length) return { requests, warnings };

    const reason = dto.airaloRefundReason as AiraloRefundReason;
    if (reason === 'OTHERS' && !dto.airaloRefundNotes?.trim()) {
      warnings.push(
        `Airalo: chưa gửi yêu cầu hoàn tiền cho ICCID ${iccids.join(', ')} vì chọn "Lý do khác" mà chưa nhập nội dung.`,
      );
      return { requests, warnings };
    }
    // Written for Airalo. `dto.reason` is what the customer reads, not this.
    const notes = [
      dto.airaloRefundNotes?.trim(),
      `Order ${order.orderNumber ?? order.id}`,
    ]
      .filter(Boolean)
      .join(' — ');
    try {
      const results = await this.airaloService.requestRefund({
        iccids,
        reason,
        notes,
      });
      for (const r of results) {
        await this.recordAiraloRefundRequest(order, r, reason);
        requests.push(
          `Airalo: đã gửi yêu cầu hoàn tiền #${r.refundId} cho ICCID ${r.iccids.join(', ')} (lý do ${reason}) — Airalo duyệt thủ công, hoàn bằng credit.`,
        );
      }
    } catch (err) {
      this.logger.error(
        `refundOrder: Airalo refund request for order ${order.id} failed: ${(err as Error).message}`,
      );
      warnings.push(
        `Airalo: chưa gửi được yêu cầu hoàn tiền cho ICCID ${iccids.join(', ')} — ${(err as Error).message}`,
      );
    }

    // On the order, so the follow-up with Airalo is not lost.
    for (const line of [...requests, ...warnings]) {
      try {
        await this.addOrderNote(order.id, line, ctx.adminId);
      } catch (err) {
        this.logger.error(
          `refundOrder: failed to note the Airalo request on order ${order.id}: ${(err as Error).message}`,
        );
      }
    }
    return { requests, warnings };
  }

  /**
   * Keep a request taken by Airalo, to follow it up (vande-0411 #009). A failure
   * here must not read as the request having failed: it went through.
   */
  private async recordAiraloRefundRequest(
    order: Order,
    result: { refundId: string; iccids: string[] },
    reason: string,
  ): Promise<void> {
    try {
      const rows: { providerOrderId: string | null }[] =
        await this.dataSource.query(
          `SELECT DISTINCT oi."providerOrderId"
             FROM esim e JOIN order_item oi ON oi.id = e."orderItemId"
            WHERE e.iccid = ANY($1) AND oi."orderId" = $2`,
          [result.iccids, order.id],
        );
      await this.dataSource.query(
        `INSERT INTO airalo_refund_request ("refundId", "orderId", iccids, "airaloOrderIds", reason)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT ("refundId") DO NOTHING`,
        [
          result.refundId,
          order.id,
          result.iccids.join(', '),
          rows
            .map((row) => row.providerOrderId)
            .filter(Boolean)
            .join(','),
          reason,
        ],
      );
    } catch (err) {
      this.logger.error(
        `refundOrder: failed to record Airalo refund ${result.refundId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Read the Airalo orders behind the refund requests still open (vande-0411
   * #009): Airalo has no notice for this. Requests older than 60 days are left
   * alone. Reads only; a change lands as a note on the order.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async refreshAiraloRefundRequests(): Promise<void> {
    let rows: {
      id: number;
      refundId: string;
      orderId: number;
      iccids: string;
      airaloOrderIds: string;
      statusText: string | null;
    }[] = [];
    try {
      rows = await this.dataSource.query(
        `SELECT id, "refundId", "orderId", iccids, "airaloOrderIds", "statusText"
           FROM airalo_refund_request
          WHERE status = 'pending' AND "createdAt" > now() - interval '60 days'
          ORDER BY id`,
      );
    } catch (err) {
      this.logger.error(
        `refreshAiraloRefundRequests: ${(err as Error).message}`,
      );
      return;
    }
    for (const row of rows) {
      for (const airaloOrderId of row.airaloOrderIds
        .split(',')
        .filter(Boolean)) {
        // Airalo said 429: this can wait for the next hour (vande-2011 #003).
        if (this.airaloService?.isRateLimited?.()) return;
        try {
          const { name, slug } =
            await this.airaloService.getOrderStatus(airaloOrderId);
          const outcome = airaloRefundOutcome(slug);
          const text = name ?? slug ?? '';
          if (outcome === 'pending' || text === row.statusText) continue;
          await this.dataSource.query(
            `UPDATE airalo_refund_request
                SET status = $2, "statusText" = $3, "updatedAt" = now()
              WHERE id = $1`,
            [row.id, outcome === 'refunded' ? 'refunded' : 'pending', text],
          );
          await this.dataSource.query(
            `INSERT INTO order_note ("orderId", "adminId", body) VALUES ($1, NULL, $2)`,
            [
              row.orderId,
              outcome === 'refunded'
                ? `Airalo đã hoàn tiền cho yêu cầu #${row.refundId} (ICCID ${row.iccids}): đơn Airalo chuyển trạng thái "${text}".`
                : `Yêu cầu hoàn tiền Airalo #${row.refundId} (ICCID ${row.iccids}): đơn Airalo đổi trạng thái thành "${text}". Vui lòng kiểm tra trên trang Airalo.`,
            ],
          );
          break;
        } catch (err) {
          this.logger.warn(
            `refreshAiraloRefundRequests: ${row.refundId}: ${(err as Error).message}`,
          );
        }
      }
    }
  }

  /**
   * Ask Billion to refund its delivered eSIMs of this refund (vande #004):
   * whole lines refunded and single eSIMs picked, one F017 after-sale request
   * per order line and reason. Refunds used to call F008, which only cancels an
   * order Billion has not shipped — for delivered eSIMs it answered "1018 - The
   * order has been shipped" and Billion never gave the money back.
   *
   * Billion reviews each request and refunds later: the request is kept as an
   * order note and a `billion_after_sale` row that its N004 / N005 notices
   * (and F020 reads) bring up to date. Never stops the customer's refund.
   */
  private async requestBillionRefunds(
    order: Order,
    dto: RefundOrderDto,
    ctx: {
      isPartial: boolean;
      selectedItemIds: number[];
      selectedEsims: Esim[];
      orderItems: OrderItem[];
      adminId: number;
    },
  ): Promise<{ requests: string[]; warnings: string[] }> {
    const requests: string[] = [];
    const warnings: string[] = [];
    const byItem = new Map<number, string[]>();
    try {
      const items = ctx.orderItems.length
        ? ctx.orderItems
        : await this.orderItemsService.findByOrderId(order.id);
      const billionItemIds = new Set<number>();
      for (const item of items) {
        const plan = await this.plansService.findById(item.planId);
        if (plan?.provider === 'billion') billionItemIds.add(Number(item.id));
      }
      if (!billionItemIds.size) return { requests, warnings };

      const wholeLines = (
        ctx.isPartial ? ctx.selectedItemIds : [...billionItemIds]
      ).filter((id) => billionItemIds.has(Number(id)));
      const lineEsims = wholeLines.length
        ? await this.esimsService.findByOrderItemIds(wholeLines)
        : [];
      for (const esim of [
        ...lineEsims.filter((e) => e.status !== 'refunded'),
        ...ctx.selectedEsims.filter((e) =>
          billionItemIds.has(Number(e.orderItemId)),
        ),
      ]) {
        if (!esim.iccid) continue;
        const itemId = Number(esim.orderItemId);
        const iccids = byItem.get(itemId) ?? [];
        if (!iccids.includes(esim.iccid)) iccids.push(esim.iccid);
        byItem.set(itemId, iccids);
      }
    } catch (err) {
      warnings.push(
        `Billion: không xác định được eSIM cần hoàn — ${(err as Error).message}`,
      );
      return { requests, warnings };
    }

    for (const [itemId, iccids] of byItem) {
      // 29 "eSIM not downloaded" or 20 "no reason", eSIM by eSIM.
      const byReason = new Map<string, string[]>();
      for (const iccid of iccids) {
        const reason = await this.billionService.afterSaleReason(iccid);
        byReason.set(reason, [...(byReason.get(reason) ?? []), iccid]);
      }
      for (const [reason, group] of byReason) {
        try {
          // The ids F040 was sent, which Billion files the order under.
          const afterSaleId = await this.billionService.requestAfterSale({
            channelOrderId: `${order.orderNumber}-bl`,
            channelSubOrderId: `${order.orderNumber}-bl-${itemId}`,
            iccids: group,
            reason: reason as '20' | '29',
            comment: dto.reason || undefined,
          });
          requests.push(
            `Billion: đã gửi yêu cầu hoàn tiền #${afterSaleId} cho ICCID ${group.join(', ')} (${afterSaleReasonLabel(reason)}) — Billion duyệt rồi tự hoàn tiền, kết quả sẽ ghi vào ghi chú đơn.`,
          );
          try {
            await this.dataSource.query(
              `INSERT INTO billion_after_sale ("afterSaleId", "orderId", "orderItemId", iccids, reason)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT ("afterSaleId") DO NOTHING`,
              [afterSaleId, order.id, itemId, group.join(', '), reason],
            );
          } catch (err) {
            this.logger.error(
              `refundOrder: failed to record Billion after-sale ${afterSaleId}: ${(err as Error).message}`,
            );
          }
        } catch (err) {
          this.logger.error(
            `refundOrder: Billion after-sale for order ${order.id} failed: ${(err as Error).message}`,
          );
          warnings.push(
            `Billion: chưa gửi được yêu cầu hoàn tiền cho ICCID ${group.join(', ')} — ${(err as Error).message}`,
          );
        }
      }
    }

    // On the order, so the follow-up with Billion is not lost.
    for (const line of [...requests, ...warnings]) {
      try {
        await this.addOrderNote(order.id, line, ctx.adminId);
      } catch (err) {
        this.logger.error(
          `refundOrder: failed to note the Billion request on order ${order.id}: ${(err as Error).message}`,
        );
      }
    }
    return { requests, warnings };
  }

  /**
   * What Billion did with an after-sale request — from its N004 / N005 notice
   * or a F020 read (vande #004). Saved on the request and noted on its order
   * when it changed; an unknown request is ignored.
   */
  async recordBillionAfterSale(
    afterSaleId: string,
    update: AfterSaleUpdate,
  ): Promise<boolean> {
    const [row] = await this.dataSource.query(
      `SELECT id, "orderId", iccids, status, opinion FROM billion_after_sale WHERE "afterSaleId" = $1`,
      [String(afterSaleId)],
    );
    if (!row) return false;
    if (
      row.status === update.status &&
      (row.opinion ?? null) === update.opinion
    ) {
      return false;
    }
    // A late "approved" never undoes a refund already made.
    if (
      FINAL_AFTER_SALE_STATUSES.includes(row.status) &&
      !FINAL_AFTER_SALE_STATUSES.includes(update.status)
    ) {
      return false;
    }
    await this.dataSource.query(
      `UPDATE billion_after_sale SET status = $2, opinion = $3, "updatedAt" = now() WHERE id = $1`,
      [row.id, update.status, update.opinion],
    );
    await this.dataSource.query(
      `INSERT INTO order_note ("orderId", "adminId", body) VALUES ($1, NULL, $2)`,
      [
        row.orderId,
        afterSaleNote(afterSaleId, row.iccids, update).slice(0, 2000),
      ],
    );
    return true;
  }

  /**
   * Read the Billion after-sale requests still open (F020): a notice Billion
   * failed to deliver must not leave the admin waiting forever. Requests older
   * than 60 days are left alone.
   */
  @Cron(CronExpression.EVERY_30_MINUTES)
  async refreshBillionAfterSales(): Promise<void> {
    let rows: { afterSaleId: string }[] = [];
    try {
      rows = await this.dataSource.query(
        `SELECT "afterSaleId" FROM billion_after_sale
         WHERE status <> ALL($1::varchar[]) AND "createdAt" > now() - interval '60 days'
         ORDER BY id LIMIT 50`,
        [FINAL_AFTER_SALE_STATUSES],
      );
    } catch (err) {
      this.logger.error(`refreshBillionAfterSales: ${(err as Error).message}`);
      return;
    }
    for (const { afterSaleId } of rows) {
      try {
        const info = await this.billionService.getAfterSale(afterSaleId);
        await this.recordBillionAfterSale(afterSaleId, afterSaleFromF020(info));
      } catch (err) {
        this.logger.warn(
          `refreshBillionAfterSales: F020 ${afterSaleId} failed: ${(err as Error).message}`,
        );
      }
    }
  }

  /**
   * Cancel order items with their respective suppliers.
   * - Airalo: skip (no cancel API)
   * - EsimAccess: call POST /api/v1/open/esim/cancel with esimTranNo from esim table
   * - Gadget Korea: call POST /api/v2/cancel/{orderRequestId} from order-item
   * - Viettel (local): clear userId and orderItemId in esim table
   */
  /**
   * Cancel with the suppliers behind an order.
   *
   * `onlyItemIds` limits it to part of the order (#027): an order can mix
   * suppliers, and refunding the esimaccess line must NOT cancel the airalo
   * line sitting next to it.
   */
  /**
   * Put the refunded eSIMs into `refunded` status (#019).
   *
   * `cancelOrderWithSuppliers` only did this for local inventory, so an eSIM from
   * esimaccess / airalo / gadgetkorea / microesim / billion stayed `sold` after a
   * refund and the eSIM list showed it as a live eSIM. It is done here rather
   * than in the supplier loop because it is bookkeeping, not a supplier call: the
   * money has been given back whether or not the supplier's cancel API answered.
   *
   * `resolveDeliveredStatus` never overwrites `refunded`, so a late provider
   * callback cannot resurrect one of these.
   */
  /** Marks the eSIMs refunded and returns how many it marked. */
  /** eSIMs of the order already given back. */
  private async countRefundedEsims(orderId: number): Promise<number> {
    const items = await this.orderItemsService.findByOrderId(orderId);
    if (!items.length) return 0;
    const esims = await this.esimsService.findByOrderItemIds(
      items.map((item) => Number(item.id)),
    );
    return esims.filter((esim) => esim.status === 'refunded').length;
  }

  private async markRefundedEsims(
    orderId: number,
    onlyItemIds?: number[],
  ): Promise<number> {
    const allItems = await this.orderItemsService.findByOrderId(orderId);
    const itemIds = (
      onlyItemIds?.length
        ? allItems.filter((item) => onlyItemIds.includes(Number(item.id)))
        : allItems
    ).map((item) => Number(item.id));
    if (itemIds.length === 0) return 0;

    const esims = await this.esimsService.findByOrderItemIds(itemIds);
    let marked = 0;
    for (const esim of esims) {
      if (esim.status === 'refunded') continue;
      try {
        await this.esimsService.update(esim.id, { status: 'refunded' });
        marked += 1;
      } catch (err) {
        this.logger.error(
          `refundOrder: failed to mark esim ${esim.id} refunded: ${(err as Error).message}`,
        );
      }
    }
    return marked;
  }

  private async markItemRefunded(itemId: number): Promise<void> {
    try {
      await this.orderItemsService.update(itemId, {
        status: 'refunded',
      } as never);
    } catch (err) {
      this.logger.error(
        `refundOrder: failed to mark order item ${itemId} refunded: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Cancel single eSIMs of a line with their supplier (#008, round 4).
   * esimaccess and MicroEsim cancel per eSIM and local stock is released;
   * Billion and Gadget Korea only cancel a whole supplier order and Airalo
   * cannot cancel at all, so for those the admin is told to settle the spare
   * ICCID with the supplier by hand.
   *
   * @returns one line per eSIM the supplier did not cancel, for the admin.
   */
  private async cancelEsimsWithSuppliers(
    esims: Esim[],
    orderItems: OrderItem[],
    airaloRequested = false,
  ): Promise<string[]> {
    const warnings: string[] = [];
    const itemById = new Map(orderItems.map((i) => [Number(i.id), i]));
    for (const esim of esims) {
      const item = itemById.get(Number(esim.orderItemId));
      const plan = item ? await this.plansService.findById(item.planId) : null;
      if (!plan) continue;
      const label = `ICCID ${esim.iccid} (${plan.provider})`;
      try {
        if (plan.provider === 'esimaccess') {
          if (esim.esimTranNo) {
            await this.esimAccessService.cancelEsim(esim.esimTranNo);
          }
        } else if (plan.provider === 'microesim') {
          if (item?.orderRequestId && esim.esimTranNo) {
            await this.microEsimService.terminate(
              item.orderRequestId,
              esim.esimTranNo,
            );
          }
        } else if (plan.isLocalInventory) {
          // Marked refunded but left on its order line, like every other
          // supplier's eSIM: cutting it loose made it vanish from the order and
          // from the refund picker, which then could not show it greyed out
          // (vande #026).
          await this.esimsService.update(esim.id, { status: 'refunded' });
        } else if (plan.provider === 'airalo' && airaloRequested) {
          // No cancel; a refund request goes out instead when the admin asks
          // for one (doitac-1410 #079).
        } else if (plan.provider === 'billion') {
          // An after-sale request goes out for it (requestBillionRefunds).
        } else {
          warnings.push(
            `${label}: nhà cung cấp không hủy được riêng 1 eSIM — cần liên hệ nhà cung cấp để hoàn eSIM này`,
          );
        }
      } catch (err) {
        this.logger.error(
          `Failed to cancel esim ${esim.id} with provider ${plan.provider}: ${(err as Error).message}`,
        );
        warnings.push(
          `${label}: nhà cung cấp chưa hủy — ${(err as Error).message}`,
        );
      }
    }
    return warnings;
  }

  /** @returns one line per supplier that did not cancel, for the admin. */
  private async cancelOrderWithSuppliers(
    orderId: number,
    onlyItemIds?: number[],
  ): Promise<string[]> {
    const warnings: string[] = [];
    const allItems = await this.orderItemsService.findByOrderId(orderId);
    const orderItems = onlyItemIds?.length
      ? allItems.filter((item) => onlyItemIds.includes(Number(item.id)))
      : allItems;

    const itemsWithPlans = await Promise.all(
      orderItems.map(async (oi) => {
        const plan = await this.plansService.findById(oi.planId);
        return { ...oi, plan };
      }),
    );

    for (const item of itemsWithPlans) {
      if (!item.plan) continue;

      try {
        if (item.plan.provider === 'esimaccess') {
          // Cancel esimaccess: find esims by orderItemId and cancel each by esimTranNo
          const esims = await this.esimsService.findByOrderItemIds([item.id]);
          for (const esim of esims) {
            if (esim.esimTranNo) {
              await this.esimAccessService.cancelEsim(esim.esimTranNo);
            }
          }
        } else if (item.plan.provider === 'gadgetkorea') {
          // Cancel gadgetkorea: use orderRequestId from order-item
          if (item.orderRequestId) {
            await this.gadgetKoreaService.cancelOrder(item.orderRequestId);
          }
        } else if (item.plan.provider === 'microesim') {
          // Cancel microesim: terminate each eSIM by topup_id (orderRequestId)
          // + device_id (stored as esimTranNo).
          const esims = await this.esimsService.findByOrderItemIds([item.id]);
          for (const esim of esims) {
            if (item.orderRequestId && esim.esimTranNo) {
              await this.microEsimService.terminate(
                item.orderRequestId,
                esim.esimTranNo,
              );
            }
          }
        } else if (item.plan.provider === 'billion') {
          // Delivered eSIMs go back through an after-sale request
          // (requestBillionRefunds, vande #004). F008 only cancels an order
          // Billion has not shipped — a line still waiting for its eSIMs.
          const esims = await this.esimsService.findByOrderItemIds([item.id]);
          if (item.orderRequestId && esims.length === 0) {
            await this.billionService.cancelOrder(item.orderRequestId);
          }
        } else if (item.plan.isLocalInventory) {
          // Viettel (local): mark esim as refunded, still on its order line
          // (vande #026).
          const esims = await this.esimsService.findByOrderItemIds([item.id]);
          for (const esim of esims) {
            await this.esimsService.update(esim.id, { status: 'refunded' });
          }
        }
        // Airalo: skip — no cancel API
      } catch (err) {
        this.logger.error(
          `Failed to cancel order item ${item.id} with provider ${item.plan.provider}: ${(err as Error).message}`,
        );
        // Continue with refund even if supplier cancellation fails
        warnings.push(
          `${item.plan.name ?? `Sản phẩm #${item.id}`} (${item.plan.provider}): nhà cung cấp chưa hủy — ${(err as Error).message}`,
        );
      }
    }
    return warnings;
  }

  async remove(id: Order['id']): Promise<void> {
    await this.orderRepository.remove(id);
  }

  /**
   * Feature 3.1 — Instant cancel for a PENDING order.
   *
   * Mirrors the resource-rollback contract that the cron-job @ {@link failExpiredPendingOrders}
   * was indirectly applying after 30 minutes, except the cancel happens
   * immediately so the buyer can re-use coupons / referral codes / wallet
   * eXu balance for a new order without waiting.
   *
   * Strict guards:
   *   • only the order's owner (or an admin via {@link cancelOrder}) can
   *     cancel — the user check is enforced at the controller level.
   *   • only orders in PENDING status are cancellable. Orders that are
   *     already paid, refunded, failed or topup-related must go through
   *     the refund workflow instead.
   *
   * Resource rollback (best effort, errors logged but never propagated):
   *   1. status → FAILED (matches the cron job's terminology + downstream
   *      reporting).
   *   2. release the wallet hold so the eXu balance becomes immediately
   *      available again.
   *   3. decrement the coupon `usageCount` so it can be re-applied.
   *   4. reverse any pending referral so the referral code is freed up.
   */
  async cancelOrder(orderId: number, userId?: number): Promise<Order> {
    const order = await this.orderRepository.findById(orderId);
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);

    if (userId !== undefined && order.userId !== userId) {
      throw new BadRequestException('Bạn không có quyền hủy đơn hàng này.');
    }

    if (order.status !== 'pending') {
      throw new BadRequestException(
        `Chỉ có thể hủy đơn đang chờ thanh toán. Trạng thái hiện tại: ${order.status}`,
      );
    }

    // 1. Move the order to FAILED — this matches the cron-job terminology
    // and removes the order from the buyer's "đang chờ thanh toán" list.
    // Only while it is still pending (security 12/11/2026): a cancel racing
    // the payment notice gave the eXU back while the eSIM was delivered.
    const cancelled = await this.claimPendingOrder(order.id, 'failed');
    if (!cancelled) {
      throw new BadRequestException(
        'Đơn hàng vừa được thanh toán hoặc đã huỷ, không thể huỷ nữa.',
      );
    }

    // 2-4. Release wallet hold, decrement coupon usage, reverse pending
    //      referral. Each step is independent so a failure in one does not
    //      block the others — the order has already been moved to FAILED.
    try {
      await this.walletsService.releaseHoldForOrder(order.id);
    } catch (err) {
      this.logger.error(
        `cancelOrder: failed to release wallet hold for order ${order.id}: ${(err as Error).message}`,
      );
    }

    // The coupon is counted when an order is paid, never before, so a
    // cancelled pending order has nothing to give back (security 12/11/2026:
    // giving it back reset the code's limit, one cancel at a time).

    try {
      await this.walletsService.reversePendingReferralForOrder(order.id);
    } catch (err) {
      this.logger.error(
        `cancelOrder: failed to reverse pending referral for order ${order.id}: ${(err as Error).message}`,
      );
    }

    if (order.attributedPartnerId) {
      try {
        // A cancelled order is void in full, so a commission already credited
        // is clawed back too — into a negative balance if need be (#007).
        await this.partnersService.reverseCommissionForOrder(order.id, {
          cancelled: true,
        });
      } catch (err) {
        this.logger.error(
          `cancelOrder: failed to reverse pending partner commission for order ${order.id}: ${(err as Error).message}`,
        );
      }
    }

    this.logger.log(
      `cancelOrder: order ${order.orderNumber} (id=${order.id}) cancelled by ${
        userId !== undefined ? `user ${userId}` : 'admin'
      } — coupon=${order.couponCode ?? '-'}, referral=${order.referralCode ?? '-'}, walletHold=${order.walletSpentVndAmount}`,
    );

    return { ...order, status: 'failed' } as Order;
  }

  async applyCouponAndClearCart(
    couponCode: string,
    userId: number,
  ): Promise<void> {
    await this.couponsService.applyCoupon(couponCode);
    await this.cartsService.clearCart(userId);
  }

  async clearCartForUser(userId: number): Promise<void> {
    await this.cartsService.clearCart(userId);
  }

  /**
   * Keep the supplier's answer on each line (vande #003): a refusal is shown in
   * the order and drives the automatic retry; a success clears it. Never lets
   * a bookkeeping failure break the order flow.
   */
  private async recordProvisionAttempt(
    items: {
      id: number;
      provisionAttempts?: number | null;
    }[],
    err: unknown,
  ): Promise<void> {
    const now = new Date();
    for (const item of items) {
      try {
        await this.orderItemsService.recordProvision(item.id, {
          provisionAttempts: (item.provisionAttempts ?? 0) + 1,
          lastProvisionAttemptAt: now,
          lastProvisionError: err ? provisionErrorText(err) : null,
        });
      } catch (e) {
        this.logger.error(
          `recordProvisionAttempt: line ${item.id}: ${(e as Error).message}`,
        );
      }
    }
  }

  /**
   * Give each line of a paced order the moment it is first asked for
   * (vande-1411 #003). The first eSIM goes at once, or a gap after the last
   * one of the same upload when other orders of it came before; every next
   * one a random gap after that. Returns when the last one is due.
   */
  async schedulePacedProvisioning(
    orderId: number,
    range: PacingRange,
    batch?: string | null,
    random: () => number = Math.random,
  ): Promise<{ count: number; endsAt: Date }> {
    return this.dataSource.transaction(async (manager) => {
      // Two checkouts of one upload must not take the same moments.
      if (batch) {
        await manager.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          `paced_provision:${batch}`,
        ]);
      }
      const items: { id: number }[] = await manager.query(
        `SELECT id FROM order_item
          WHERE "orderId" = $1 AND "orderRequestId" IS NULL
            AND status = 'pending'
          ORDER BY id`,
        [orderId],
      );
      const now = new Date();
      let start = now;
      if (batch) {
        const [last] = await manager.query(
          `SELECT max(oi."provisionNotBefore") AS at
             FROM order_item oi JOIN "order" o ON o.id = oi."orderId"
            WHERE o."bulkBatch" = $1 AND o.id <> $2`,
          [batch, orderId],
        );
        if (last?.at) {
          const next = new Date(
            new Date(last.at).getTime() + pacingGapMs(range, random),
          );
          if (next > start) start = next;
        }
      }
      const times = pacingSchedule(items.length, range, start, random);
      for (const [i, item] of items.entries()) {
        await manager.query(
          `UPDATE order_item SET "provisionNotBefore" = $2 WHERE id = $1`,
          [item.id, times[i]],
        );
      }
      return { count: items.length, endsAt: times[times.length - 1] ?? now };
    });
  }

  /**
   * eSIMs of a paced order not asked for yet, and when the last is due
   * (vande-1411 #003): "Đang lấy eSIM… dự kiến xong lúc …", so nobody
   * downloads the list while it is still filling.
   */
  async pacedProvisionState(
    orderId: number,
  ): Promise<{ remaining: number; endsAt: string } | null> {
    if (!this.dataSource) return null;
    const [row] = await this.dataSource.query(
      `SELECT count(*)::int AS remaining,
              max(oi."provisionNotBefore") AS "endsAt"
         FROM order_item oi
        WHERE oi."orderId" = $1
          AND oi."provisionNotBefore" IS NOT NULL
          AND oi."provisionAttempts" = 0
          AND oi."orderRequestId" IS NULL
          AND oi.status = 'pending'
          AND NOT EXISTS (SELECT 1 FROM esim e WHERE e."orderItemId" = oi.id)`,
      [orderId],
    );
    if (!row || !Number(row.remaining)) return null;
    return {
      remaining: Number(row.remaining),
      endsAt: new Date(row.endsAt).toISOString(),
    };
  }

  /** Which of these lines belong to a paced order (vande-1411 #003). */
  private async pacedItemIds(ids: number[]): Promise<Set<number>> {
    if (!ids.length || !this.dataSource) return new Set();
    const rows: { id: number }[] = await this.dataSource.query(
      `SELECT id FROM order_item
        WHERE id = ANY($1::int[]) AND "provisionNotBefore" IS NOT NULL`,
      [ids],
    );
    return new Set(rows.map((r) => Number(r.id)));
  }

  /**
   * Ask the supplier for the lines of paced orders whose moment has come
   * (vande-1411 #003), one by one, and mail each eSIM of a bulk "email"
   * order as soon as it is there. Lines already late (a restart) keep the
   * gaps they were given. A line the supplier refuses goes on to the retry
   * job like any other.
   */
  @Interval(5000)
  async dispatchPacedProvisioning(now: Date = new Date()): Promise<void> {
    if (this.pacedDispatchRunning) return;
    this.pacedDispatchRunning = true;
    try {
      const due: {
        id: number;
        orderId: number;
        at: Date;
        bulkMode: string | null;
      }[] = await this.dataSource.query(
        `SELECT oi.id, oi."orderId", oi."provisionNotBefore" AS at,
                o."bulkMode"
           FROM order_item oi
           JOIN "order" o ON o.id = oi."orderId"
          WHERE oi."provisionNotBefore" IS NOT NULL
            AND oi."provisionNotBefore" <= $1
            AND oi."provisionAttempts" = 0
            AND oi."orderRequestId" IS NULL
            AND oi.status = 'pending'
            AND o.status = 'paid' AND o."deletedAt" IS NULL
            AND NOT EXISTS (SELECT 1 FROM esim e WHERE e."orderItemId" = oi.id)
          ORDER BY oi."provisionNotBefore", oi.id
          LIMIT 20`,
        [now],
      );
      let previous: number | null = null;
      for (const line of due) {
        const at = new Date(line.at).getTime();
        if (previous != null && at > previous) {
          await this.pauseBetweenRetries(
            Math.min(at - previous, PACING_MAX_SEC * 1000),
          );
        }
        previous = at;
        const orderId = Number(line.orderId);
        if (this.provisionInFlight.has(orderId)) continue;
        this.provisionInFlight.add(orderId);
        try {
          await this.submitProviders(orderId, {
            onlyItemIds: [Number(line.id)],
            mutedEmail: true,
          });
          // What came back at once (local stock, a synchronous supplier) is
          // mailed now; a webhook delivery is mailed when it lands.
          if (line.bulkMode === 'email') {
            await this.resendEsimEmail(orderId, {
              onlyOrderItemIds: [Number(line.id)],
            });
          }
        } catch (err) {
          this.logger.error(
            `dispatchPacedProvisioning: line ${line.id} of order ${orderId}: ${(err as Error).message}`,
          );
        } finally {
          this.provisionInFlight.delete(orderId);
        }
      }
    } finally {
      this.pacedDispatchRunning = false;
    }
  }

  private pacedDispatchRunning = false;

  /**
   * Ask the supplier again for paid lines it refused (vande #003) — what the
   * KDDI integration used to do. Gives up after {@link MAX_PROVISION_ATTEMPTS}
   * tries or once the order is a day old; the refusal stays on the order for
   * the admin either way. See `provision-retry` for which lines are safe to
   * repeat.
   *
   * vande-1411 #001: runs every minute and asks again 1–4 minutes after a
   * failed try (each line its own wait). The calls of one run go out one by
   * one, 10–20 seconds apart, and a supplier that answers 429 is left alone
   * for the rest of the run: two lines refused together used to be asked again
   * at the same second, so the rate limit refused one of them every time.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async retryUnplacedProviderItems(now: Date = new Date()): Promise<void> {
    if (this.provisionRetryRunning) return;
    this.provisionRetryRunning = true;
    try {
      const since = new Date(
        now.getTime() - AUTO_RETRY_WINDOW_HOURS * 3600_000,
      );
      const lines = await this.orderItemsService.findUnplacedForRetry({
        providers: ALL_RETRY_PROVIDERS,
        since,
        maxAttempts: MAX_PROVISION_ATTEMPTS,
      });
      // One call each: the eSIM Access lines of an order together (they share
      // one transaction id), any other line on its own.
      const calls: { orderId: number; provider: string; itemIds: number[] }[] =
        [];
      const askedPerSupplier = new Map<string, number>();
      for (const line of lines) {
        const order = await this.orderRepository.findById(line.orderId);
        if (!order) continue;
        const due = nextAutoRetryAt(order, line, line.provider, now);
        if (!due || due.getTime() > now.getTime()) continue;
        const supplier = String(line.provider ?? '').toLowerCase();
        const shared =
          supplier === 'esimaccess'
            ? calls.find(
                (c) => c.orderId === order.id && c.provider === supplier,
              )
            : undefined;
        if (shared) {
          shared.itemIds.push(Number(line.id));
          continue;
        }
        // A few per run: a 429 means slow down, not ask harder.
        const asked = askedPerSupplier.get(supplier) ?? 0;
        if (asked >= RETRY_LINES_PER_RUN) continue;
        askedPerSupplier.set(supplier, asked + 1);
        calls.push({
          orderId: order.id,
          provider: supplier,
          itemIds: [Number(line.id)],
        });
      }
      const throttled = new Set<string>();
      let first = true;
      for (const call of calls) {
        if (throttled.has(call.provider)) continue;
        // The admin is re-sending this order right now: both going out at once
        // is how a line gets bought twice.
        if (this.provisionInFlight.has(call.orderId)) continue;
        if (!first) await this.pauseBetweenRetries(retryStaggerMs());
        first = false;
        this.provisionInFlight.add(call.orderId);
        this.logger.log(
          `retryUnplacedProviderItems: order ${call.orderId}, lines ${call.itemIds.join(', ')}`,
        );
        try {
          await this.submitProviders(call.orderId, {
            onlyItemIds: call.itemIds,
          });
          const after = await this.orderItemsService.findByOrderId(
            call.orderId,
          );
          const limited = (after ?? []).some(
            (item) =>
              call.itemIds.includes(Number(item.id)) &&
              !item.orderRequestId &&
              isRateLimited(item.lastProvisionError ?? null),
          );
          if (limited) throttled.add(call.provider);
        } catch (err) {
          this.logger.error(
            `retryUnplacedProviderItems: order ${call.orderId}: ${(err as Error).message}`,
          );
        } finally {
          this.provisionInFlight.delete(call.orderId);
        }
      }
    } finally {
      this.provisionRetryRunning = false;
    }
  }

  /** The gap between two retry calls; replaced in tests. */
  protected pauseBetweenRetries(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private provisionRetryRunning = false;

  /** Orders being re-sent to a supplier right now, by the job or the admin. */
  private get provisionInFlight(): Set<number> {
    return (this.provisionInFlightOrders ??= new Set<number>());
  }
  private provisionInFlightOrders?: Set<number>;

  @Cron(CronExpression.EVERY_5_MINUTES)
  async failExpiredPendingOrders(): Promise<void> {
    const failedOrderIds = await this.orderRepository.failExpiredPendingOrders(
      PENDING_ORDER_TTL_MINUTES,
    );
    if (failedOrderIds.length > 0) {
      this.logger.log(
        `Auto-failed ${failedOrderIds.length} expired pending orders`,
      );
      for (const orderId of failedOrderIds) {
        try {
          await this.walletsService.releaseHoldForOrder(orderId);
        } catch (err) {
          this.logger.error(
            `failExpiredPendingOrders: failed to release hold for order ${orderId}: ${(err as Error).message}`,
          );
        }
        try {
          await this.walletsService.reversePendingReferralForOrder(orderId);
        } catch (err) {
          this.logger.error(
            `failExpiredPendingOrders: failed to reverse referral for order ${orderId}: ${(err as Error).message}`,
          );
        }
      }
    }
  }

  /**
   * Failed orders are kept three months, then deleted for good (vande-0612
   * #008). One tied to money or an eSIM is never deleted: it is at most
   * hidden from the list. Runs daily at 3:00 AM.
   */
  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async cleanupFailedOrders(): Promise<void> {
    const purged = await this.orderRepository.purgeFailedOlderThan(
      FAILED_ORDER_KEEP_DAYS,
    );
    const hidden = await this.orderRepository.softDeleteByStatusOlderThan(
      'failed',
      FAILED_ORDER_KEEP_DAYS,
    );

    if (purged > 0 || hidden > 0) {
      this.logger.log(
        `Failed orders older than ${FAILED_ORDER_KEEP_DAYS} days: ${purged} deleted, ${hidden} hidden`,
      );
    }
  }

  /**
   * Part 12 Feature 3.1 — Build locationInfo from plan's destination or region.
   * Returns null if neither destination nor region is populated.
   */
  private buildLocationInfo(plan: Plan): {
    type: string;
    locationCode: string | null;
    slug: string;
    title: string | null;
    titleVi: string | null;
    thumbnailUrl: string | null;
  } | null {
    if (plan.destination) {
      return {
        type: 'DESTINATION',
        locationCode: plan.destination.countryCode ?? null,
        slug: plan.destination.slug,
        title: plan.destination.title ?? null,
        titleVi: plan.destination.titleVi ?? null,
        thumbnailUrl: plan.destination.flagUrl ?? null,
      };
    }

    if (plan.region) {
      return {
        type: 'REGION',
        locationCode: null,
        slug: plan.region.slug,
        title: plan.region.title ?? null,
        titleVi: plan.region.titleVi ?? null,
        thumbnailUrl: plan.region.iconUrl ?? null,
      };
    }

    return null;
  }
}
