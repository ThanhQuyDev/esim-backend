import { planNameWithDaysSql } from '../plans/standard-plan-name';
import { topupDataMb } from '../esims/esims.service';
import { esimLifecycleSql } from '../esims/esim-lifecycle';
import { fetchPartnerLogo } from '../esims/partner-qr-logo';
import { renderEsimQrCode } from '../esims/esim-qrcode';
import { downloadFilename } from '../utils/download-filename';
import { parseOrderImportFile } from '../utils/order-import-file';
import { vnFold, vnFoldSql } from '../utils/vn-fold';
import { sanitizeNotificationHtml } from './notification-html';
import { partnerCommissionAmount } from './partner-commission-amount';
import { multidayRetailVnd } from '../plans/multiday-price';
import {
  applyLimiters,
  assertApplicationComplete,
  isVisitorAddress,
  tooManyApplications,
} from './partner-apply-guard';
import {
  PLAN_PURCHASE_KIND_LABEL,
  planPurchaseKind,
  type PlanPurchaseKind,
} from '../plans/plan-purchase-kind';
import { BILLION_ADDON_PACKAGE_PREFIX } from '../topup/billion-addon';
import {
  AUTO_RETRY_PROVIDERS,
  isDefiniteRefusal,
  isDuplicateOrderRefusal,
  nextAutoRetryAt,
} from '../orders/provision-retry';
import {
  Optional,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PartnerTierEvaluationEntity } from './infrastructure/persistence/relational/entities/partner-tier-evaluation.entity';
import {
  PARTNER_CARD_TOPUP_FEE_PERCENT,
  PARTNER_DEPOSIT_MAX_VND,
  PARTNER_DEPOSIT_REF_PREFIX,
} from './partners.constants';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { extname, join } from 'path';
import { readFileSync } from 'fs';
import {
  PARTNER_DEPOSIT_PROOFS_DIR,
  PARTNER_DOCUMENTS_DIR,
  PARTNER_DOCUMENT_MAX_FILES,
  documentUploadToken,
  isAllowedPartnerDocument,
  verifyDocumentUploadToken,
} from './partner-documents';
import type { PartnerDocument } from './infrastructure/persistence/relational/entities/partner.entity';
import { partnerDeviceFingerprint } from './partner-device-fingerprint';
import {
  CLICK_BOT_SUSPECT_SCORE,
  CLICK_RATE_HARD_LIMIT,
  CLICK_RATE_SOFT_LIMIT,
  CLICK_RATE_WINDOW_MS,
  clickBotScore,
  knownBotFlags,
} from './partner-click-bot-score';
import {
  ATTRIBUTION_REJECT_REASONS,
  AttributionRejectReason,
  isClickToken,
  signClickToken,
  verifyClickToken,
} from './partner-click-token';
import {
  PartnerPurchaseQuote,
  partnerPurchaseQuote,
  partnerPurchaseRejection,
  partnerPurchaseUnitPriceVnd,
  type CostMarkup,
  type CostMarkupRange,
  partnerSuggestedRetailVnd,
  planRefundSupported,
  partnerLineDays,
  partnerPlanCostVnd,
} from './partner-purchase';
import { readPartnerBrand, sanitizeBrandInput } from './partner-brand';
import {
  buildPurchaseDeliveryWorkbook,
  purchaseDeliveryFilename,
} from './purchase-delivery-workbook';
import { PartnerEsimFaultReportEntity } from './infrastructure/persistence/relational/entities/partner-esim-fault-report.entity';
import * as ExcelJS from 'exceljs';
import { PassThrough, Writable } from 'stream';
import {
  ExchangeRateService,
  FALLBACK_USD_VND_RATE,
} from '../plans/exchange-rate.service';
import { PlansService } from '../plans/plans.service';
import { Plan } from '../plans/domain/plan';
import { TicketsService } from '../tickets/tickets.service';
import {
  LEDGER_KIND_LABEL,
  LEDGER_TYPES,
  type LedgerKind,
  ledgerCode,
  ledgerDescription,
  ledgerKindOf,
} from './partner-ledger';
import {
  In,
  IsNull,
  Not,
  DataSource,
  EntityManager,
  MoreThan,
  Raw,
  Repository,
} from 'typeorm';
import { AllConfigType } from '../config/config.type';
import { MailService } from '../mail/mail.service';
import { OnepayService } from '../payment/onepay.service';
import { RoleEnum } from '../roles/roles.enum';
import { StatusEnum } from '../statuses/statuses.enum';
import { UserEntity } from '../users/infrastructure/persistence/relational/entities/user.entity';
import {
  buildTransferMemo,
  buildVietQrUrl,
  generateBankTransferCode,
} from '../payment/bank-transfer.util';
import { sepayAccountFor } from '../payment/sepay-account';
import { PartnerEntity } from './infrastructure/persistence/relational/entities/partner.entity';
import { PartnerWalletEntity } from './infrastructure/persistence/relational/entities/partner-wallet.entity';
import { PartnerWalletTransactionEntity } from './infrastructure/persistence/relational/entities/partner-wallet-transaction.entity';
import { PartnerDepositRequestEntity } from './infrastructure/persistence/relational/entities/partner-deposit-request.entity';
import { PartnerTierEntity } from './infrastructure/persistence/relational/entities/partner-tier.entity';
import { PartnerLinkEntity } from './infrastructure/persistence/relational/entities/partner-link.entity';
import { PartnerLinkClickEntity } from './infrastructure/persistence/relational/entities/partner-link-click.entity';
import { OrderPartnerCommissionEntity } from './infrastructure/persistence/relational/entities/order-partner-commission.entity';
import { PartnerPayoutEntity } from './infrastructure/persistence/relational/entities/partner-payout.entity';
import { CouponEntity } from '../coupons/infrastructure/persistence/relational/entities/coupon.entity';
import { PartnerMemberAttributionEntity } from './infrastructure/persistence/relational/entities/partner-member-attribution.entity';
import { PartnerSessionEventEntity } from './infrastructure/persistence/relational/entities/partner-session-event.entity';
import { PartnerStatusChangeEntity } from './infrastructure/persistence/relational/entities/partner-status-change.entity';
import { PartnerReconciliationEntity } from './infrastructure/persistence/relational/entities/partner-reconciliation.entity';
import { PartnerLinkEventEntity } from './infrastructure/persistence/relational/entities/partner-link-event.entity';
import { PartnerDepositPromotionEntity } from './infrastructure/persistence/relational/entities/partner-deposit-promotion.entity';
import { PartnerProgramSettingEntity } from './infrastructure/persistence/relational/entities/partner-program-setting.entity';
import { PartnerNotificationEntity } from './infrastructure/persistence/relational/entities/partner-notification.entity';
import { PartnerNotificationReadEntity } from './infrastructure/persistence/relational/entities/partner-notification-read.entity';
import {
  AdminCreatePartnerDto,
  PartnerApplyDto,
} from './dto/partner-apply.dto';
import { CreatePartnerCouponDto } from './dto/partner-coupon.dto';
import { UpdatePartnerProfileDto } from './dto/update-partner-profile.dto';
import { RequestBankAccountChangeDto } from './dto/partner-bank-account.dto';
import {
  fileNamePart,
  buildCreditStatementWorkbook,
  CreditStatementLine,
  creditStatementRows,
} from './credit-statement-workbook';
import {
  buildReconciliationWorkbook,
  ReconciliationParty,
  ReconciliationTransaction,
} from './reconciliation-workbook';
import { ESIM_COMPANY, RECONCILIATION_VAT_PERCENT } from './company-details';
import {
  QueryPartnerDto,
  QueryPartnerCommissionDto,
} from './dto/query-partner.dto';
import {
  AdjustPartnerWalletDto,
  UpsertDepositPromotionDto,
  AssignPartnerTierDto,
  BulkPartnerStatusDto,
  CreateDepositRequestDto,
  CreateManualDepositRequestDto,
  CreatePartnerPayoutDto,
  RejectPartnerDto,
  UpdatePartnerProfileByAdminDto,
  UpdatePartnerStatusDto,
  UpdatePartnerProgramSettingDto,
  CreatePartnerNotificationDto,
  UpdatePartnerNotificationDto,
  UpdateReconciliationStatusDto,
  BulkPayoutDecisionDto,
} from './dto/admin-partner.dto';
import {
  CreatePartnerLinkDto,
  PARTNER_LINK_CODE_MIN_LENGTH,
  DecideLinkRestoreDto,
  QueryMyLinksDto,
  SetLinkSuspensionDto,
  UpdatePartnerLinkDto,
} from './dto/partner-link.dto';
import {
  PartnerOrderRowDto,
  type PartnerOrderInvalidReason,
  type PartnerOrderValidity,
} from './dto/partner-order-row.dto';
import {
  CreatePartnerTierDto,
  UpdatePartnerTierDto,
} from './dto/partner-tier.dto';
import {
  CommissionRejectionReasonEnum,
  OrderPartnerCommissionStatusEnum,
  PartnerDepositRequestStatusEnum,
  PartnerLinkStatusEnum,
  PartnerPayoutStatusEnum,
  PartnerStatusEnum,
  PartnerTypeEnum,
  PartnerWalletStatusEnum,
  PartnerEsimFaultStatusEnum,
  PartnerTopupMethodEnum,
  PartnerDepositModeEnum,
  PartnerWalletTransactionTypeEnum,
  SessionEventTypeEnum,
  SessionShapeEnum,
  PARTNER_LINK_ATTRIBUTION_DAYS,
} from './partners.enum';
import { couponSourceLabel } from './partner-coupon-label';

/**
 * What a partner needs in order to pay (#047).
 *
 * One shape for both methods: a transfer gets a QR and the account to send to, a
 * card gets a URL to open. The three amounts are always there, because the
 * amount paid and the amount credited are different numbers for a card.
 */
/**
 * A partner's latest act and what it was (doitac-3010 #035): signing in, a
 * link created or changed, a withdrawal, a support ticket — and for a
 * distribution partner a purchase or a deposit. Null when there is none.
 */
export function partnerLastActivity(row: Record<string, unknown> | undefined): {
  lastActivityAt: Date | null;
  lastActivityLabel: string | null;
} {
  const kinds: [string, string][] = [
    ['lastLoginAt', 'Đăng nhập'],
    ['lastLinkAt', 'Thao tác link tiếp thị'],
    ['lastPayoutAt', 'Tạo yêu cầu rút tiền'],
    ['lastTicketAt', 'Gửi yêu cầu hỗ trợ'],
    ['lastDepositAt', 'Nạp ký quỹ'],
    ['lastPurchaseAt', 'Đặt mua eSIM'],
  ];
  let best: { at: Date; label: string } | null = null;
  for (const [key, label] of kinds) {
    const value = row?.[key];
    if (!value) continue;
    const at = new Date(value as string | Date);
    if (Number.isNaN(at.getTime())) continue;
    if (!best || at > best.at) best = { at, label };
  }
  return {
    lastActivityAt: best?.at ?? null,
    lastActivityLabel: best?.label ?? null,
  };
}

/** One month on "Đơn hàng" (doitac-3010 #029). */
export type PurchaseMonthFigures = {
  orders: number;
  paidVnd: number;
  esims: number;
  refundedVnd: number;
};

/**
 * An order's eSIMs as the order list needs them (doitac-3010 #029): which can
 * still ask for a refund, and the request open on any of them — a refund
 * outranks a fault, as it is the one the partner waits on for money.
 */
export function purchaseEsims(raw: unknown): {
  esims: {
    iccid: string;
    refundable: boolean;
    openReport: 'fault' | 'refund' | null;
  }[];
  openReport: 'fault' | 'refund' | null;
} {
  const list = (Array.isArray(raw) ? raw : []) as Record<string, unknown>[];
  const esims = list
    .filter((e) => typeof e.iccid === 'string' && e.iccid)
    .map((e) => ({
      iccid: String(e.iccid),
      refundable: planRefundSupported({
        provider: (e.provider as string) ?? null,
        name: (e.name as string) ?? null,
        operatorName: (e.operatorName as string) ?? null,
      }),
      openReport: (e.openReport as 'fault' | 'refund' | null) ?? null,
    }));
  const openReport = esims.some((e) => e.openReport === 'refund')
    ? 'refund'
    : esims.some((e) => e.openReport === 'fault')
      ? 'fault'
      : null;
  return { esims, openReport };
}

/** One month on "Quản lý eSIM" (doitac-3010 #028). */
export type EsimMonthFigures = {
  /** eSIMs issued in the month. */
  count: number;
  /** Of those, switched on (in use or used up). */
  activated: number;
  idle: number;
  costVnd: number;
};

export type PartnerTopupInstruction = {
  id: number;
  amountVnd: number;
  feeVnd: number;
  creditedVnd: number;
  method: PartnerTopupMethodEnum;
  bankTransferCode: string;
  status: PartnerDepositRequestStatusEnum;
  /** Bank transfer only. */
  qrUrl?: string;
  accountNumber?: string;
  accountName?: string;
  bankCode?: string;
  /** Card only. */
  paymentUrl?: string;
  paymentRef?: string;
  /**
   * The promotion bonus this top-up earns if the money arrives while the
   * promotion still runs (doitac-3010 #023), so the partner is told before
   * paying rather than finding an extra line afterwards.
   */
  expectedBonusVnd?: number;
  promotionName?: string | null;
  promotionBonusPercent?: number | null;
};

type WalletTransactionInput = {
  sourceType?: string | null;
  sourceId?: string | null;
  orderId?: number | null;
  idempotencyKey?: string | null;
  reason?: string | null;
  metadata?: Record<string, unknown> | null;
  createdByAdminId?: number | null;
};

/**
 * One-line rendering of a partner's saved payout account, used when a
 * withdrawal request does not carry its own account details.
 */
/**
 * What a distribution partner pays for an eSIM at their tier (#073).
 *
 * Cost plus a markup, not list minus a discount — the two are not the same
 * sum, and the brief is explicit: "giá gốc là 100.000đ + (100.000đ x 10%) =
 * 110.000đ". The higher the tier the smaller the markup, so the price moves
 * towards what the eSIM actually cost us.
 *
 * Rounded to the dong, because a price with a fraction of a dong on it cannot
 * be charged or displayed.
 */
export function partnerUnitPriceVnd(
  costVnd: number,
  costMarkupPercent: number,
): number {
  const cost = Math.max(0, Number(costVnd) || 0);
  const markup = Math.max(0, Number(costMarkupPercent) || 0);
  return Math.round(cost * (1 + markup / 100));
}

function formatPartnerBankAccount(partner: {
  bankName?: string | null;
  bankAccountNumber?: string | null;
  bankAccountHolder?: string | null;
  bankBranch?: string | null;
}): string | null {
  const parts = [
    partner.bankName,
    partner.bankAccountNumber,
    partner.bankAccountHolder,
    partner.bankBranch,
  ].filter((v): v is string => !!v && v.trim().length > 0);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** A withdrawal request with the partner and the account behind it (#069). */
/**
 * A payout's "Kỳ tài chính" as `YYYY-MM`: the statement month for one the
 * system raised, otherwise the Vietnam month it was asked in (createdAt is
 * stored as UTC wall time) — doitac-1410 #057.
 */
/**
 * "Mã yêu cầu" of a withdrawal (vande #067): WD- and the id in six digits,
 * e.g. WD-000123 — the code the partner already reads in their own portal.
 * A deposit request already has its own code, the transfer memo.
 */
export function payoutRequestCode(id: number): string {
  return `WD-${String(id).padStart(6, '0')}`;
}

/** The payout id in "WD-000123" / "wd123", or null when it is not one. */
export function payoutIdFromCode(text: string): number | null {
  const match = /^WD-?0*(\d{1,9})$/i.exec(text.trim());
  return match ? Number(match[1]) : null;
}

const PAYOUT_PERIOD_SQL = `COALESCE(pay."reconciliationPeriod",
  to_char((pay."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM'))`;

/** The filters of "Đơn hàng đối tác" (#071, doitac-1410 #058). */
export type AdminPartnerOrderQuery = {
  partnerType?: string;
  partnerId?: number | string;
  search?: string;
  status?: string;
  limit?: number | string;
  planName?: string;
  iccid?: string;
  email?: string;
  /** Distribution: BUY_NEW or TOPUP. */
  orderType?: string;
  /** Marketing: link, coupon or member. */
  source?: string;
  /** Vietnamese days, YYYY-MM-DD. */
  from?: string;
  to?: string;
  unbounded?: boolean;
};

/** One announcement on a partner's bell or banner (#079, doitac-1410 #062). */
type MyNotificationRow = {
  id: number;
  title: string;
  body: string;
  createdAt: Date;
  isRead: boolean;
  priority: string;
  isFeatured: boolean;
};

type AdminPayoutRow = {
  id: number;
  /** "Mã yêu cầu", e.g. WD-000123 (vande #067). */
  code: string;
  partnerId: number;
  contactName: string | null;
  /** A company by its own name, a person by theirs (doitac-1410 #057). */
  partnerName: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  partnerType: string | null;
  amountVnd: number;
  status: string;
  adminNote: string | null;
  createdAt: Date;
  processedAt: Date | null;
  /** The month the request was made, as `YYYY-MM`. */
  period: string;
  bankName: string | null;
  bankAccountNumber: string | null;
  bankAccountHolder: string | null;
  bankBranch: string | null;
  bankAccountLast4: string | null;
  bankAccountInfo: string | null;
};

/** An admin list row: the partner plus the numbers the console triages on. */
type AdminPartnerListRow = PartnerEntity & {
  walletBalanceVnd: number;
  /** Balance less anything already claimed and waiting to be paid (#060). */
  availableBalanceVnd: number;
  revenue30dVnd: number;
  /**
   * The partner's latest act — signing in or what they did in the portal
   * (#060, doitac-3010 #035) — and what it was.
   */
  lastActivityAt: Date | null;
  lastActivityLabel: string | null;
  lastLoginAt: Date | null;
  lastOrderAt: Date | null;
  /** Lifetime paid/completed orders attributed to this partner (#095). */
  totalOrders: number;
  /** Lifetime value of those orders. */
  totalRevenueVnd: number;
  /** Revenue less cost of goods less what we paid the partner. */
  profitVnd: number;
  /** Lifetime commission credited to this partner — what we have paid them. */
  totalCommissionVnd: number;
  /** Share of their orders that ended up refunded, 0–100 by order count. */
  refundRatePercent: number;
};

/** What an admin needs to see about the affiliate behind an order (#095). */
export interface OrderPartnerCommissionSummary {
  partnerId: number;
  partnerName: string | null;
  partnerStatus: string | null;
  /** The link the buyer arrived through, when the order came from one. */
  linkCode: string | null;
  commissionVnd: number;
  /** Taken back by partial refunds; earned = commissionVnd + this (#009). */
  reversedCommissionVnd?: number;
  status: string;
  /** Why a `rejected` commission earned nothing — see #041. */
  rejectionReason: string | null;
  tierSnapshot: string | null;
  /** The rate this commission was worked out at, when it is known (#042). */
  commissionPercentSnapshot: number | null;
  createdAt: Date;
}
/** Order states that will never pay a commission, however they got here. */
/** Orders that only top up an eSIM the customer already has (#025). */
const TOPUP_ORDER_TYPE = 'TOPUP';

/**
 * Comparisons for the self-referral check (#041).
 *
 * Written down rather than inlined because the whole check turns on them: a
 * partner who registered `+84 901 234 567` and ordered as `0901234567` is the
 * same person, and a check that missed it would be no check at all.
 */
function sameEmail(a?: string | null, b?: string | null): boolean {
  const left = a?.trim().toLowerCase();
  const right = b?.trim().toLowerCase();
  return Boolean(left && right && left === right);
}

/** Vietnamese numbers, written any of the usual ways: 0901…, +84901…, 84901… */
function normalisePhone(value?: string | null): string | null {
  const digits = value?.replace(/\D/g, '');
  if (!digits || digits.length < 8) return null;
  const national = digits.startsWith('84') ? digits.slice(2) : digits;
  return national.replace(/^0+/, '');
}

function samePhone(a?: string | null, b?: string | null): boolean {
  const left = normalisePhone(a);
  const right = normalisePhone(b);
  return Boolean(left && right && left === right);
}

/**
 * What one attributed order is worth to the partner (#020).
 *
 * `vndPrice` is only the part the customer paid with money: an order settled
 * from their eXU wallet has `vndPrice = 0`, which is why the partner's order
 * list showed 0đ. `eligibleSpendVnd` is the order value after discounts and
 * before the wallet spend — the very base the commission is calculated from,
 * so revenue and commission on the same row now agree with each other.
 */
const ORDER_REVENUE_SQL = `COALESCE(NULLIF(o."eligibleSpendVnd", 0), NULLIF(o."payableVndPrice" + o."walletSpentVndAmount", 0), o."vndPrice")`;

/** A partner who transacted in this many days counts as active (doitac-1410 #047). */
const ACTIVE_PARTNER_DAYS = 30;

/**
 * What a partner's own purchase left esim.vn with (doitac-1410 #046): the
 * order total less any eSIM refunded to their wallet after a fault report —
 * such a refund leaves the order "paid", so the order total alone overstates
 * it. Used wherever the admin sees a distribution partner's revenue.
 */
const PARTNER_PURCHASE_KEPT_SQL = `(${ORDER_REVENUE_SQL} - COALESCE((
    SELECT SUM(rt."amountVnd") FROM partner_wallet_transaction rt
     WHERE rt."orderId" = o.id
       AND rt.type = 'order_purchase_reversal'), 0))`;

/**
 * How long an affiliate order sits as "Chờ xác nhận" before the commission is
 * approved (#019) — the window in which customers cancel or ask for a refund.
 */
const COMMISSION_HOLD_HOURS = 24;

/** How long an emailed bank-change code stays good, and how hard it may be guessed (#005). */
const BANK_CHANGE_OTP_TTL_MS = 10 * 60 * 1000;
const BANK_CHANGE_OTP_RESEND_MS = 60 * 1000;
const BANK_CHANGE_OTP_MAX_ATTEMPTS = 5;

/**
 * A tier as a partner may see it: everything but the % added to cost price,
 * which is a trade secret and is never shown to a partner (doitac-1410 #006).
 */
function withoutCostMarkup<
  T extends { costMarkupPercent?: unknown; costMarkupRanges?: unknown },
>(tier: T): Omit<T, 'costMarkupPercent' | 'costMarkupRanges'> {
  const rest = { ...tier };
  delete rest.costMarkupPercent;
  // The bands are the same secret (doitac-3010 #040).
  delete rest.costMarkupRanges;
  return rest;
}

/**
 * "Cấu hình chung" keeps each floor at or below its ceiling (doitac-3010
 * #041): a 500.000đ minimum under a 200.000đ maximum would leave no amount a
 * partner could enter. A withdrawal ceiling of 0 means none.
 */
export function assertProgramLimitsConsistent(s: {
  payoutMinKolVnd: number;
  payoutMinDistributionVnd: number;
  depositMinKolVnd: number;
  depositMinDistributionVnd: number;
  payoutMaxKolVnd?: number | null;
  payoutMaxDistributionVnd?: number | null;
  depositMaxKolVnd?: number | null;
  depositMaxDistributionVnd?: number | null;
}): void {
  const checks: [string, number, number | null | undefined, boolean][] = [
    [
      'rút tiền hoa hồng của đối tác tiếp thị',
      s.payoutMinKolVnd,
      s.payoutMaxKolVnd,
      true,
    ],
    [
      'rút tiền hoa hồng của đối tác phân phối',
      s.payoutMinDistributionVnd,
      s.payoutMaxDistributionVnd,
      true,
    ],
    [
      'nạp ký quỹ của đối tác tiếp thị',
      s.depositMinKolVnd,
      s.depositMaxKolVnd,
      false,
    ],
    [
      'nạp ký quỹ của đối tác phân phối',
      s.depositMinDistributionVnd,
      s.depositMaxDistributionVnd,
      false,
    ],
  ];
  for (const [label, min, max, zeroIsNone] of checks) {
    // Not set yet (a row from before #041): the code's default applies.
    if (max == null) continue;
    const lo = Number(min) || 0;
    const hi = Number(max) || 0;
    if (!zeroIsNone && hi <= 0) {
      throw new BadRequestException(`Ngưỡng ${label} tối đa phải lớn hơn 0.`);
    }
    if (hi > 0 && lo > hi) {
      throw new BadRequestException(
        `Ngưỡng ${label}: tối thiểu không được lớn hơn tối đa.`,
      );
    }
  }
}

/**
 * A tier's cost bands as saved (doitac-3010 #040): in price order, each "từ"
 * no higher than its "đến", and no two bands covering the same cost — a cost
 * in two bands would get whichever came first, which nobody reading the form
 * could tell.
 */
export function normalizeCostMarkupRanges(
  ranges: CostMarkupRange[] | null | undefined,
): CostMarkupRange[] {
  const sorted = (ranges ?? [])
    .map((r) => ({
      fromVnd: Math.max(0, Math.round(Number(r.fromVnd) || 0)),
      toVnd: Math.max(0, Math.round(Number(r.toVnd) || 0)),
      percent: Math.max(0, Number(r.percent) || 0),
      fixedVnd: Math.max(0, Math.round(Number(r.fixedVnd) || 0)),
    }))
    .sort((a, b) => a.fromVnd - b.fromVnd);
  const vnd = (n: number) => n.toLocaleString('vi-VN') + 'đ';
  sorted.forEach((r, i) => {
    if (r.fromVnd > r.toVnd) {
      throw new BadRequestException(
        `Khoảng giá ${vnd(r.fromVnd)} – ${vnd(r.toVnd)}: "Từ" phải nhỏ hơn hoặc bằng "Đến".`,
      );
    }
    const prev = sorted[i - 1];
    if (prev && r.fromVnd <= prev.toVnd) {
      throw new BadRequestException(
        `Khoảng giá ${vnd(r.fromVnd)} – ${vnd(r.toVnd)} trùng với khoảng ${vnd(prev.fromVnd)} – ${vnd(prev.toVnd)}.`,
      );
    }
  });
  return sorted;
}

/**
 * Withdrawals whose amount is held off the available balance: from the
 * request until the transfer is recorded (or the request is turned down), so
 * an approval can never hand the money back to be claimed again
 * (doitac-1410 #005).
 */
const PAYOUT_RESERVED_STATUSES = [
  PartnerPayoutStatusEnum.PENDING,
  PartnerPayoutStatusEnum.APPROVED,
];

/** How long a partner can bring a deleted link back themselves (doitac-1410 #018). */
const LINK_RESTORE_DAYS = 30;

/** Vietnam's offset from UTC; the country keeps no daylight saving. */
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

/**
 * The Vietnamese calendar day a filter value names, as [year, month, day].
 *
 * A bare "2026-10-14" is that day in Vietnam. A full timestamp is turned into
 * the Vietnamese day it falls on.
 */
function vnCalendarDay(value: string): [number, number, number] | null {
  const plain = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (plain) return [Number(plain[1]), Number(plain[2]), Number(plain[3])];
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const vn = new Date(d.getTime() + VN_OFFSET_MS);
  return [vn.getUTCFullYear(), vn.getUTCMonth() + 1, vn.getUTCDate()];
}

/** The instant a Vietnamese calendar day starts. */
function vnDayStart([y, m, d]: [number, number, number]): Date {
  return new Date(Date.UTC(y, m - 1, d) - VN_OFFSET_MS);
}

/**
 * The first instant of this month, and of last month, in Vietnam
 * (doitac-1410 #028). `date_trunc('month', now())` cut on the database's UTC
 * clock, so from 00:00 to 07:00 on the 1st the "tháng này" figures still
 * counted the month before.
 */
const VN_MONTH_START_SQL =
  "(date_trunc('month', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh')";
const VN_PREV_MONTH_START_SQL =
  "(date_trunc('month', (now() AT TIME ZONE 'Asia/Ho_Chi_Minh') - INTERVAL '1 month') AT TIME ZONE 'Asia/Ho_Chi_Minh')";

/**
 * "Số dư ví không đủ…" and what to do about it — topping up for a deposit,
 * waiting for the 1st or asking for more on credit (vande #056).
 */
function shortfallMessage(
  needVnd: number,
  shortVnd: number,
  onCredit: boolean,
): string {
  const head = `Số dư ví không đủ: cần ${needVnd.toLocaleString('vi-VN')}đ, còn thiếu ${shortVnd.toLocaleString('vi-VN')}đ.`;
  return onCredit
    ? `${head} Hạn mức giao dịch tháng này còn không đủ — hạn mức được đặt lại lúc 0h ngày 1 tháng sau, hoặc liên hệ esim.vn để nâng hạn mức.`
    : `${head} Vui lòng nạp thêm.`;
}

/**
 * `YYYY-MM` of the Vietnamese month `offset` months from now — 0 this month,
 * -1 the month before (vande #053).
 */
export function vnMonth(offset = 0, now = new Date()): string {
  const vn = new Date(now.getTime() + VN_OFFSET_MS);
  const d = new Date(
    Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth() + offset, 1),
  );
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * 0:00 Vietnam time on the 1st of the month `offset` months after `period`
 * ("YYYY-MM"), as a UTC instant — when a monthly review's result takes
 * effect (doitac-3010 #030).
 */
export function vnMonthStartUtc(period: string, offset = 0): Date {
  const [year, month] = period.split('-').map(Number);
  return new Date(Date.UTC(year!, month! - 1 + offset, 1) - VN_OFFSET_MS);
}

/**
 * `column` falls inside the Vietnamese month whose first day (`YYYY-MM-01`)
 * is bound to `param` — cut on Hanoi midnight, like VN_MONTH_START_SQL.
 */
function vnMonthSql(column: string, param: string): string {
  return `${column} >= (${param}::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
    AND ${column} < ((${param}::timestamp + INTERVAL '1 month') AT TIME ZONE 'Asia/Ho_Chi_Minh')`;
}

/**
 * Day bounds for the dashboard window (#010), in Vietnamese days
 * (doitac-1410 #017).
 *
 * `to` is pushed to the start of the next day so the last day counts in full —
 * an order placed at 16:00 today belongs to "Hôm nay". The days used to be cut
 * on the server's clock, which runs on UTC: "Hôm nay" began at 07:00 in
 * Hanoi, so an order at 02:35 on the 14th landed under "Hôm qua".
 */
function resolveSummaryRange(range: { from?: string; to?: string }): {
  from: Date;
  to: Date;
} {
  const fromDay = range.from ? vnCalendarDay(range.from) : null;

  if (!fromDay) {
    const now = new Date();
    const thirtyDaysAgo = new Date(now);
    thirtyDaysAgo.setDate(now.getDate() - 30);
    return { from: thirtyDaysAgo, to: new Date(now.getTime() + 1000) };
  }

  const toDay = (range.to ? vnCalendarDay(range.to) : null) ?? fromDay;
  const from = vnDayStart(fromDay);
  const to = new Date(vnDayStart(toDay).getTime() + 24 * 60 * 60 * 1000);
  return { from, to };
}

/**
 * A reconciliation month (`YYYY-MM`) as a Vietnam-time range: 00:00:00 on the
 * 1st to the end of 23:59:59 on the last day (doitac-0911 #004).
 */
export function reconciliationPeriodRange(period: string): {
  from: Date;
  to: Date;
} {
  const [year, month] = period.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return resolveSummaryRange({
    from: `${period}-01`,
    to: `${period}-${String(lastDay).padStart(2, '0')}`,
  });
}

/**
 * A commission belongs to the month it was APPROVED in (doitac-0911 #004):
 * approved means credited to the wallet, which happens 24h after the order.
 * An order still waiting is not money yet, so it is not in the statement; one
 * bought on the 31st is approved on the 1st and counts for the next month.
 * `$from`/`$to` are the placeholders of the period range.
 */
function creditedInPeriodSql(from: string, to: string): string {
  return `c.status = 'credited' AND ${approvedInPeriodSql(from, to)}`;
}

/**
 * Approved in the period, whatever happened after — a refund that took the
 * commission back still counts the order for "Tỷ lệ đơn hoàn tiền"
 * (doitac-0911 #007).
 */
function approvedInPeriodSql(from: string, to: string): string {
  // Typed timestamptz: an untyped Date parameter is read as a wall-clock
  // time in the app's own time zone, so a machine on Vietnam time put the
  // 04:00 1/11 approvals in October (doitac-0911 #007).
  return `EXISTS (SELECT 1 FROM partner_wallet_transaction ct
                   WHERE ct.id = c."rewardTransactionId"
                     AND ct."createdAt" >= ${from}::timestamptz
                     AND ct."createdAt" < ${to}::timestamptz)`;
}

/**
 * The esim.vn logo, mark and words, for the statement's corner (vande-2011
 * #025: the mark alone was the wrong logo), or null when it is missing.
 */
function reconciliationLogo(): Buffer | null {
  try {
    return readFileSync(join(__dirname, '..', 'assets', 'logo_esimvn.png'));
  } catch {
    return null;
  }
}

/**
 * What a partner is told when an admin locks or unlocks the account
 * (doitac-0911 #023), or null for a change that is not one of those (an
 * approval, a rejection).
 */
export function partnerStatusNotice(
  from: string,
  to: string,
  reason?: string | null,
): { title: string; body: string } | null {
  const why = reason?.trim() ? ` Lý do: ${reason.trim()}.` : '';
  const live = ['active', 'hold', 'disabled'];
  if (!live.includes(from) || !live.includes(to) || from === to) return null;
  if (to === 'hold') {
    return {
      title: 'Tài khoản đối tác của bạn đang bị tạm khoá',
      body: `esim.vn đã tạm khoá tài khoản đối tác của bạn.${why}
Trong thời gian tạm khoá, bạn chưa thể đặt mua eSIM, topup, nạp hay rút tiền. Vui lòng liên hệ admin để được hỗ trợ.`,
    };
  }
  if (to === 'disabled') {
    return {
      title: 'Tài khoản đối tác của bạn đã bị khoá',
      body: `esim.vn đã khoá tài khoản đối tác của bạn.${why}
Bạn không thể đăng nhập cổng đối tác cho tới khi tài khoản được mở khoá. Vui lòng liên hệ admin để được hỗ trợ.`,
    };
  }
  return {
    title: 'Tài khoản đối tác của bạn đã được mở khoá',
    body: `esim.vn đã mở khoá tài khoản đối tác của bạn.${why}
Bạn có thể dùng lại đầy đủ các chức năng của cổng đối tác.`,
  };
}

/**
 * The name a partner is called by (doitac-0911 #012): a company by its own
 * name everywhere, a person by theirs.
 */
export function partnerDisplayName(partner: {
  legalType?: string | null;
  companyName?: string | null;
  contactName?: string | null;
}): string | null {
  const company = partner.companyName?.trim();
  if (partner.legalType === 'company' && company) return company;
  return partner.contactName?.trim() || company || null;
}

/** `part` of `whole` as a percent with one decimal; 0 of nothing. */
function percentOf(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0;
}

/**
 * Growth against the same period last month, as a whole percent (#008).
 *
 * With nothing to compare against, a first month of earnings is not "+∞%": it
 * reads as 100% when there is something now and 0% when there is not.
 */
function growthPercent(current: number, previous: number): number {
  if (previous > 0) return Math.round(((current - previous) / previous) * 100);
  return current > 0 ? 100 : 0;
}

/** `thu.ha@esim.vn` -> `th***@esim.vn`, so the portal can say where it went. */
function maskEmail(email: string): string {
  const [name, domain] = email.split('@');
  if (!domain) return email;
  const head = name.slice(0, 2);
  return `${head}${'*'.repeat(Math.max(name.length - 2, 1))}@${domain}`;
}

const DEAD_ORDER_STATUS_LIST = ['cancelled', 'failed', 'refunded'];
const DEAD_ORDER_STATUSES = new Set(DEAD_ORDER_STATUS_LIST);

/** Order states where the money has actually arrived. */
const SETTLED_ORDER_STATUS_LIST = ['paid', 'completed'];
const SETTLED_ORDER_STATUSES = new Set(SETTLED_ORDER_STATUS_LIST);

/**
 * Is this order one the partner gets paid for (#095, ý 3)?
 *
 * The partner's own order list showed every attributed order the same way, so
 * a cancelled order and a credited one looked identical and the totals never
 * matched what landed in the wallet. Three outcomes, because two would lie:
 * an order still on its way is not a rejection, and saying so avoids a support
 * message every time an order is paid before the commission is reconciled.
 */
export function classifyPartnerOrder(
  orderStatus: string | null | undefined,
  commissionStatus: string | null | undefined,
  isSelfReferral = false,
): {
  validity: PartnerOrderValidity;
  invalidReason: PartnerOrderInvalidReason | null;
} {
  // Said first, because "đơn không phát sinh hoa hồng" would leave the partner
  // wondering; this one has a reason they can act on.
  //
  // A `rejected` commission is the same verdict reached from the other side:
  // the buyer's details matched the partner's own registration, and the row
  // records which one (#041).
  if (
    isSelfReferral ||
    commissionStatus === OrderPartnerCommissionStatusEnum.REJECTED
  ) {
    return { validity: 'invalid', invalidReason: 'self_referral' };
  }
  if (commissionStatus === OrderPartnerCommissionStatusEnum.REVERSED) {
    return { validity: 'invalid', invalidReason: 'commission_reversed' };
  }
  if (orderStatus && DEAD_ORDER_STATUSES.has(orderStatus)) {
    return { validity: 'invalid', invalidReason: 'order_cancelled' };
  }
  // Attributed but no commission row: the tier paid 0%, or the order was
  // ruled out. Either way the partner earns nothing and should be told.
  if (!commissionStatus) {
    return { validity: 'invalid', invalidReason: 'no_commission' };
  }
  if (
    commissionStatus === OrderPartnerCommissionStatusEnum.CREDITED &&
    orderStatus &&
    SETTLED_ORDER_STATUSES.has(orderStatus)
  ) {
    return { validity: 'valid', invalidReason: null };
  }
  return { validity: 'pending', invalidReason: null };
}

/** Filters of the admin's "Tiếp thị liên kết" list (doitac-1410 #052). */
export type AdminLinkListQuery = {
  page?: number | string;
  limit?: number | string;
  /** Name / email / phone / id of the partner. */
  partner?: string;
  /** Link name / landing page / marketing link. */
  link?: string;
  /** `utm_source` of the landing page. */
  channel?: string;
  /** active | inactive | suspended | appealing | deleted | restore_pending */
  status?: string;
  createdFrom?: string;
  createdTo?: string;
  updatedFrom?: string;
  updatedTo?: string;
  /** Who made the latest change: admin | partner. */
  actor?: string;
};

/** What the admin's link list calls a link's state (doitac-1410 #052). */
function adminLinkState(row: Record<string, any>): string {
  if (row.deletedAt)
    return row.restoreRequestedAt ? 'restore_pending' : 'deleted';
  if (row.status === 'suspended')
    return row.appealedAt ? 'appealing' : 'suspended';
  return row.status === 'active' ? 'active' : 'inactive';
}

/** Repeat opens of a link from one device inside this window are one click (vande #079). */
export const DUPLICATE_CLICK_WINDOW_MS = 30_000;

/**
 * How long after the click its landing page may still confirm it (doitac-3010
 * #018). A real visitor's page shows within seconds; this only has to cover a
 * slow phone on a bad network.
 */
export const CLICK_CONFIRM_WINDOW_MS = 15 * 60_000;

/**
 * A content link clicked this recently is not overridden by a partner's code
 * typed at checkout (doitac-3010 #022, rule 6).
 */
export const RECENT_LINK_BEATS_COUPON_MS = 30 * 60_000;

/** Which rule picked an order's partner (doitac-3010 #022). */
export type AttributionRule =
  | 'none'
  | 'link_click'
  | 'link_cookie_code'
  | 'link_account'
  | 'link_device'
  | 'coupon_only'
  | 'same_partner'
  | 'public_code_no_override'
  | 'recent_link_beats_coupon'
  | 'coupon_beats_link';

/** One signal weighed for an order's partner (doitac-3010 #022). */
export type AttributionCandidate = {
  source:
    | 'coupon'
    | 'click'
    | 'cookie_code'
    | 'account'
    | 'device'
    | 'device_click';
  partnerId: number | null;
  linkId: number | null;
  /** The link's code, or the coupon code. */
  code?: string | null;
  isPublic?: boolean;
  clickId?: string | null;
  clickedAt?: string | null;
  confirmed?: boolean;
  botScore?: number;
  outcome: 'won' | 'lost' | 'rejected' | 'considered';
  /** Why a signal was rejected. */
  note?: string;
};

export type AttributionTrace = {
  rule: AttributionRule;
  candidates: AttributionCandidate[];
};

/**
 * The share of raw clicks whose landing page never showed (doitac-3010 #018):
 * bots, prefetches, people who closed the tab during the redirect. Null when
 * there is no click to divide by.
 */
export function landingDropRate(
  rawClicks: number,
  validClicks: number,
): number | null {
  if (!rawClicks) return null;
  const dropped = Math.max(0, rawClicks - validClicks);
  return Math.round((dropped / rawClicks) * 1000) / 10;
}

/**
 * The "Báo lỗi" / "Yêu cầu hoàn tiền" still open on eSIM `e` — its kind, or
 * null (doitac-3010 #006). Open means its ticket is not "Đã giải quyết" or
 * closed yet: a refund done by the admin leaves "Đang xem xét hoàn tiền"
 * showing until the ticket is resolved, and a ticket resolved without a
 * refund frees the buttons again. A report with no ticket counts while it is
 * pending.
 */
export const OPEN_ESIM_REPORT_SQL = `(SELECT fr.kind FROM partner_esim_fault_report fr
                LEFT JOIN ticket ft ON ft.id = fr."ticketId"
                WHERE fr.iccid = e.iccid
                  AND (CASE WHEN fr."ticketId" IS NOT NULL AND ft.id IS NOT NULL
                            THEN ft.status NOT IN ('resolved', 'closed')
                            ELSE fr.status = 'pending' END)
                ORDER BY fr.id DESC LIMIT 1)`;

/**
 * What an eSIM holds, for the partner's eSIM pages (doitac-3010 #006): what
 * the usage refresh stored, but never less than a fixed plan plus its
 * completed top-ups — a supplier reports only the package running now, so a
 * 20 GB eSIM topped up with 5 GB read "100 MB / 5 GB". An older webhook
 * stored "5GB" rather than MB. `row` carries dataTotal, planType, dataMb and
 * topupData (the top-ups' data texts).
 */
export function esimAllowanceTotal(row: Record<string, any>): number | null {
  const stored = /gb$/i.test(String(row.dataTotal ?? ''))
    ? topupDataMb(String(row.dataTotal))
    : Number(row.dataTotal);
  const allowance =
    row.planType === 'fixed' && Number(row.dataMb) > 0
      ? Number(row.dataMb) +
        ((row.topupData as (string | null)[] | null) ?? []).reduce(
          (sum: number, text) => sum + topupDataMb(text),
          0,
        )
      : 0;
  if (row.dataTotal == null && !allowance) return null;
  return Math.max(Number.isFinite(stored) ? stored : 0, allowance);
}

/**
 * A link code compared without case (doitac-3010 #015): codes are kept as
 * typed, and "Vana2026" is the same link as "VANA2026".
 */
function sameLinkCode(code: string) {
  return Raw((column) => `UPPER(${column}) = UPPER(:linkCode)`, {
    linkCode: code.trim(),
  });
}

/** A link's state as the admin reads it, for "đang ở trạng thái …". */
function linkStatusText(link: { status: string; deletedAt?: Date | null }) {
  if (link.deletedAt) return 'Đã xóa';
  switch (link.status) {
    case PartnerLinkStatusEnum.ACTIVE:
      return 'Hoạt động';
    case PartnerLinkStatusEnum.SUSPENDED:
      return 'Bị đình chỉ';
    default:
      return 'Tạm tắt';
  }
}

/** Plans per page when the price list is exported (vande-0612 #012). */
export const CATALOGUE_EXPORT_PAGE = 5000;

@Injectable()
export class PartnersService {
  /** Per address and overall, for the public application (vande-0411 #006). */
  private applyLimiters?: ReturnType<typeof applyLimiters>;

  private readonly logger = new Logger(PartnersService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly configService: ConfigService<AllConfigType>,
    @InjectRepository(PartnerEntity)
    private readonly partnerRepository: Repository<PartnerEntity>,
    @InjectRepository(PartnerWalletEntity)
    private readonly walletRepository: Repository<PartnerWalletEntity>,
    @InjectRepository(PartnerWalletTransactionEntity)
    private readonly transactionRepository: Repository<PartnerWalletTransactionEntity>,
    @InjectRepository(PartnerDepositRequestEntity)
    private readonly depositRequestRepository: Repository<PartnerDepositRequestEntity>,
    @InjectRepository(PartnerTierEntity)
    private readonly tierRepository: Repository<PartnerTierEntity>,
    @InjectRepository(PartnerLinkEntity)
    private readonly linkRepository: Repository<PartnerLinkEntity>,
    @InjectRepository(PartnerLinkClickEntity)
    private readonly linkClickRepository: Repository<PartnerLinkClickEntity>,
    @InjectRepository(OrderPartnerCommissionEntity)
    private readonly commissionRepository: Repository<OrderPartnerCommissionEntity>,
    @InjectRepository(PartnerPayoutEntity)
    private readonly payoutRepository: Repository<PartnerPayoutEntity>,
    @InjectRepository(UserEntity)
    private readonly userRepository: Repository<UserEntity>,
    @InjectRepository(PartnerTierEvaluationEntity)
    private readonly tierEvaluationRepository: Repository<PartnerTierEvaluationEntity>,
    @InjectRepository(CouponEntity)
    private readonly couponRepository: Repository<CouponEntity>,
    @InjectRepository(PartnerMemberAttributionEntity)
    private readonly memberAttributionRepository: Repository<PartnerMemberAttributionEntity>,
    @InjectRepository(PartnerSessionEventEntity)
    private readonly sessionEventRepository: Repository<PartnerSessionEventEntity>,
    @InjectRepository(PartnerStatusChangeEntity)
    private readonly statusChangeRepository: Repository<PartnerStatusChangeEntity>,
    @InjectRepository(PartnerReconciliationEntity)
    private readonly reconciliationRepository: Repository<PartnerReconciliationEntity>,
    @InjectRepository(PartnerProgramSettingEntity)
    private readonly programSettingRepository: Repository<PartnerProgramSettingEntity>,
    @InjectRepository(PartnerNotificationEntity)
    private readonly notificationRepository: Repository<PartnerNotificationEntity>,
    @InjectRepository(PartnerNotificationReadEntity)
    private readonly notificationReadRepository: Repository<PartnerNotificationReadEntity>,
    @InjectRepository(PartnerEsimFaultReportEntity)
    private readonly faultReportRepository: Repository<PartnerEsimFaultReportEntity>,
    private readonly mailService: MailService,
    /**
     * Only to build a payment URL for a card top-up (#047). Provided directly
     * in this module rather than importing PaymentModule, which would close a
     * cycle back through OrdersModule.
     */
    private readonly onepayService: OnepayService,
    /** The admin's plan filters, reused for the price list (doitac-1410 #033). */
    @Optional() private readonly plansService?: PlansService,
    /** eSIM reports open a support ticket (doitac-1410 #039). */
    @Optional() private readonly ticketsService?: TicketsService,
    /** Dollar prices next to the đồng ones on the price list (vande #055). */
    @Optional() private readonly exchangeRateService?: ExchangeRateService,
  ) {}

  /**
   * Mail an applicant the outcome, without letting the mail server decide
   * whether the decision itself stands (#095).
   *
   * The applicant is already approved or rejected in the database by the time
   * this runs; a timeout or a missing template must not turn that into a 500
   * for the admin who clicked the button, so the failure is logged and dropped.
   */
  private notifyPartnerDecision(
    partner: PartnerEntity,
    outcome: 'approved' | 'rejected',
  ): void {
    if (!partner.contactEmail) return;

    const send =
      outcome === 'approved'
        ? this.mailService.sendPartnerApproved({
            to: partner.contactEmail,
            contactName: partnerDisplayName(partner) ?? partner.contactName,
          })
        : this.mailService.sendPartnerRejected({
            to: partner.contactEmail,
            contactName: partnerDisplayName(partner) ?? partner.contactName,
            reason: partner.rejectionReason,
          });

    void send.catch((error) => {
      this.logger.error(
        `Failed to send partner ${outcome} email to ${partner.contactEmail}: ${error}`,
      );
    });
  }

  // ───────────────────────── Registration ─────────────────────────

  async apply(
    dto: PartnerApplyDto,
    visitorIp?: string,
  ): Promise<{ partnerId: number; userId: number }> {
    // Complete first, so a mistake in the form costs none of the limit below.
    assertApplicationComplete(dto);
    const limiters = (this.applyLimiters ??= applyLimiters());
    if (isVisitorAddress(visitorIp) && !limiters.byIp.hit(visitorIp).ok) {
      throw tooManyApplications();
    }
    if (!limiters.total.hit('all').ok) throw tooManyApplications();

    const existing = await this.userRepository.findOne({
      where: { email: dto.contactEmail },
    });
    if (existing) {
      const rejected = await this.partnerRepository.findOne({
        where: {
          userId: existing.id,
          status: PartnerStatusEnum.REJECTED,
        },
      });

      // The rejection email tells the applicant to fill the form in again, so
      // their own email must be accepted a second time (#003). The profile is
      // rewritten with what they just sent and goes back in the queue.
      if (rejected) {
        return this.reapply(existing.id, rejected, dto);
      }

      throw new UnprocessableEntityException({
        status: HttpStatus.UNPROCESSABLE_ENTITY,
        errors: { contactEmail: 'emailAlreadyExists' },
      });
    }

    // The account starts on the "Hạng mặc định" of its type (doitac-1410 #059).
    const tierCode = await this.defaultTierCode(partnerTypeFor(dto));

    return this.dataSource.transaction(async (manager) => {
      const salt = await bcrypt.genSalt();
      const password = await bcrypt.hash(dto.password, salt);

      const userRepo = manager.getRepository(UserEntity);
      const user = await userRepo.save(
        userRepo.create({
          email: dto.contactEmail,
          password,
          provider: 'email',
          firstName: dto.contactName,
          lastName: null,
          phoneNumber: dto.contactPhone,
          role: { id: RoleEnum.partner } as UserEntity['role'],
          status: { id: StatusEnum.inactive } as UserEntity['status'],
        }),
      );

      const partnerRepo = manager.getRepository(PartnerEntity);
      const partner = await partnerRepo.save(
        partnerRepo.create({
          userId: user.id,
          tierCode,
          // An API applicant runs as a distribution partner; what they picked
          // is kept for the admin (#053, test round 4).
          partnerType: partnerTypeFor(dto),
          requestedType: dto.requestedType ?? dto.partnerType,
          legalType: dto.legalType,
          companyName: dto.companyName ?? null,
          taxCode: dto.taxCode ?? null,
          businessAddress: dto.businessAddress ?? null,
          contactName: dto.contactName,
          contactPhone: dto.contactPhone,
          contactEmail: dto.contactEmail,
          channelInfo: dto.channelInfo ?? null,
          status: PartnerStatusEnum.PENDING,
          notes: dto.notes ?? null,
        }),
      );

      const walletRepo = manager.getRepository(PartnerWalletEntity);
      await walletRepo.save(
        walletRepo.create({
          partnerId: partner.id,
          balanceVnd: 0,
          status: PartnerWalletStatusEnum.ACTIVE,
        }),
      );

      return { partnerId: partner.id, userId: user.id };
    });
  }

  /**
   * Second attempt after a rejection (#003).
   *
   * Everything the applicant just filled in replaces what was on file, the
   * rejection reason is cleared so the admin reviews a clean profile, and the
   * password they typed becomes their login — they may well have forgotten the
   * one from the first attempt.
   */
  private async reapply(
    userId: number,
    partner: PartnerEntity,
    dto: PartnerApplyDto,
  ): Promise<{ partnerId: number; userId: number }> {
    return this.dataSource.transaction(async (manager) => {
      const salt = await bcrypt.genSalt();
      const password = await bcrypt.hash(dto.password, salt);

      await manager.getRepository(UserEntity).update(userId, {
        password,
        firstName: dto.contactName,
        phoneNumber: dto.contactPhone,
      });

      const partnerRepo = manager.getRepository(PartnerEntity);
      await partnerRepo.save(
        partnerRepo.merge(partner, {
          // An API applicant runs as a distribution partner; what they picked
          // is kept for the admin (#053, test round 4).
          partnerType: partnerTypeFor(dto),
          requestedType: dto.requestedType ?? dto.partnerType,
          legalType: dto.legalType,
          companyName: dto.companyName ?? null,
          taxCode: dto.taxCode ?? null,
          businessAddress: dto.businessAddress ?? null,
          contactName: dto.contactName,
          contactPhone: dto.contactPhone,
          contactEmail: dto.contactEmail,
          channelInfo: dto.channelInfo ?? null,
          status: PartnerStatusEnum.PENDING,
          notes: dto.notes ?? null,
          rejectionReason: null,
        }),
      );

      return { partnerId: partner.id, userId };
    });
  }

  // ───────────────────────── Self-service ─────────────────────────

  async getPartnerByUserId(userId: number): Promise<PartnerEntity> {
    const partner = await this.partnerRepository.findOne({ where: { userId } });
    if (!partner) {
      throw new NotFoundException('Bạn chưa có hồ sơ đối tác.');
    }
    return partner;
  }

  async updateMyProfile(
    userId: number,
    dto: UpdatePartnerProfileDto,
  ): Promise<PartnerEntity> {
    const partner = await this.getPartnerByUserId(userId);
    // "Cấu hình thương hiệu" is normalised before it is stored, so the eSIM
    // email never renders a bad colour, URL or address (doitac-1410 #044).
    let brandInfo: Record<string, unknown> | undefined;
    if (dto.brandInfo !== undefined) {
      try {
        brandInfo = sanitizeBrandInput(dto.brandInfo);
      } catch (err) {
        throw new BadRequestException((err as Error).message);
      }
    }
    Object.assign(partner, {
      ...(dto.contactName !== undefined && { contactName: dto.contactName }),
      ...(dto.contactPhone !== undefined && { contactPhone: dto.contactPhone }),
      ...(dto.companyName !== undefined && { companyName: dto.companyName }),
      ...(dto.taxCode !== undefined && { taxCode: dto.taxCode }),
      ...(dto.businessAddress !== undefined && {
        businessAddress: dto.businessAddress,
      }),
      ...(dto.channelInfo !== undefined && { channelInfo: dto.channelInfo }),
      ...(brandInfo !== undefined && { brandInfo }),
    });
    // Bank details deliberately absent: they move through the emailed code
    // (#005), see requestBankAccountChange / confirmBankAccountChange.
    return this.partnerRepository.save(partner);
  }

  /**
   * Step one of changing where the money goes (#005).
   *
   * The new account is parked on the partner row with the hash of a six-digit
   * code mailed to the address on file. Nothing about the live account changes
   * yet, so someone who gets hold of a session still cannot redirect a payout
   * without also reading the partner's inbox.
   */
  async requestBankAccountChange(
    userId: number,
    dto: RequestBankAccountChangeDto,
  ): Promise<{ sentTo: string; expiresAt: string }> {
    const partner = await this.getPartnerByUserId(userId);

    if (!partner.contactEmail) {
      throw new UnprocessableEntityException({
        status: HttpStatus.UNPROCESSABLE_ENTITY,
        errors: { contactEmail: 'Hồ sơ chưa có email để nhận mã xác nhận.' },
      });
    }

    const pending = partner.pendingBankChange;
    if (
      pending &&
      Date.now() - new Date(pending.requestedAt).getTime() <
        BANK_CHANGE_OTP_RESEND_MS
    ) {
      throw new UnprocessableEntityException({
        status: HttpStatus.UNPROCESSABLE_ENTITY,
        errors: { otp: 'otpRecentlySent' },
      });
    }

    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = new Date(Date.now() + BANK_CHANGE_OTP_TTL_MS);

    partner.pendingBankChange = {
      values: {
        bankName: dto.bankName,
        bankAccountNumber: dto.bankAccountNumber,
        bankAccountHolder: dto.bankAccountHolder,
        bankBranch: dto.bankBranch ?? null,
      },
      otpHash: await bcrypt.hash(otp, 10),
      expiresAt: expiresAt.toISOString(),
      attempts: 0,
      requestedAt: new Date().toISOString(),
    };
    await this.partnerRepository.save(partner);

    await this.mailService.sendPartnerBankChangeOtp({
      to: partner.contactEmail,
      contactName: partnerDisplayName(partner) ?? partner.contactName,
      otp,
      bankSummary: `${dto.bankName} — ${dto.bankAccountNumber} — ${dto.bankAccountHolder}`,
      expiresInMinutes: Math.round(BANK_CHANGE_OTP_TTL_MS / 60000),
    });

    return {
      sentTo: maskEmail(partner.contactEmail),
      expiresAt: expiresAt.toISOString(),
    };
  }

  /** Step two: the code releases exactly the account that was requested (#005). */
  async confirmBankAccountChange(
    userId: number,
    otp: string,
  ): Promise<PartnerEntity> {
    const partner = await this.getPartnerByUserId(userId);
    const pending = partner.pendingBankChange;

    if (!pending) {
      throw new UnprocessableEntityException({
        status: HttpStatus.UNPROCESSABLE_ENTITY,
        errors: { otp: 'otpNotFound' },
      });
    }

    if (Date.now() > new Date(pending.expiresAt).getTime()) {
      partner.pendingBankChange = null;
      await this.partnerRepository.save(partner);
      throw new UnprocessableEntityException({
        status: HttpStatus.UNPROCESSABLE_ENTITY,
        errors: { otp: 'otpExpired' },
      });
    }

    if (pending.attempts >= BANK_CHANGE_OTP_MAX_ATTEMPTS) {
      partner.pendingBankChange = null;
      await this.partnerRepository.save(partner);
      throw new UnprocessableEntityException({
        status: HttpStatus.UNPROCESSABLE_ENTITY,
        errors: { otp: 'otpMaxAttemptsExceeded' },
      });
    }

    if (!(await bcrypt.compare(otp, pending.otpHash))) {
      partner.pendingBankChange = {
        ...pending,
        attempts: pending.attempts + 1,
      };
      await this.partnerRepository.save(partner);
      throw new UnprocessableEntityException({
        status: HttpStatus.UNPROCESSABLE_ENTITY,
        errors: { otp: 'otpInvalid' },
      });
    }

    partner.bankName = pending.values.bankName;
    partner.bankAccountNumber = pending.values.bankAccountNumber;
    partner.bankAccountHolder = pending.values.bankAccountHolder;
    partner.bankBranch = pending.values.bankBranch;
    partner.pendingBankChange = null;

    return this.partnerRepository.save(partner);
  }

  /**
   * The partner's money, in the three buckets the brief names (#095, ý 2):
   * "Chờ đối soát - Khả dụng - Đã rút luỹ kế".
   *
   * Only two of them existed. `pendingPayoutVnd` is money already claimed in a
   * withdrawal request, which is a different thing from commission that has not
   * been reconciled yet — a partner reading the old summary could see 0đ while
   * having millions in unreconciled commission, and reasonably conclude the
   * programme had not paid them for anything.
   */
  async getWalletSummaryForPartner(partnerId: number) {
    const wallet = await this.getOrCreateWallet(partnerId);
    const [pendingPayouts, pendingCommissions, paidPayouts] = await Promise.all(
      [
        this.payoutRepository
          .createQueryBuilder('payout')
          .select('COALESCE(SUM(payout.amountVnd), 0)', 'sum')
          .where('payout.partnerId = :partnerId', { partnerId })
          // Held from the moment it is requested until the transfer is
          // recorded: an approved request is still money on its way out, and
          // releasing it at approval let the partner request it a second
          // time (doitac-1410 #005).
          .andWhere('payout.status IN (:...statuses)', {
            statuses: PAYOUT_RESERVED_STATUSES,
          })
          .getRawOne<{ sum: string }>(),
        // Earned but not yet credited: the order is done, reconciliation is not.
        this.commissionRepository
          .createQueryBuilder('commission')
          .select('COALESCE(SUM(commission.commissionVnd), 0)', 'sum')
          .where('commission.partnerId = :partnerId', { partnerId })
          .andWhere('commission.status = :status', {
            status: OrderPartnerCommissionStatusEnum.PENDING,
          })
          .getRawOne<{ sum: string }>(),
        // Lifetime paid out, so the partner can reconcile against their bank —
        // with the number of payments behind it (#029).
        this.payoutRepository
          .createQueryBuilder('payout')
          .select('COALESCE(SUM(payout.amountVnd), 0)', 'sum')
          .addSelect('COUNT(*)', 'count')
          .where('payout.partnerId = :partnerId', { partnerId })
          .andWhere('payout.status = :status', {
            status: PartnerPayoutStatusEnum.PAID,
          })
          .getRawOne<{ sum: string; count: string }>(),
      ],
    );

    const balanceVnd = Number(wallet.balanceVnd);
    const pendingPayoutVnd = Number(pendingPayouts?.sum ?? 0);
    const partner = await this.partnerRepository.findOne({
      where: { id: partnerId },
    });
    const creditLimitVnd = partner?.noDepositRequired
      ? Number(partner.creditLimitVnd ?? 0)
      : 0;

    return {
      /**
       * "Không cần ký quỹ" (vande #056): the balance is what is left of this
       * month's limit, filled back up at 0h on the 1st.
       */
      creditLimit: partner?.noDepositRequired
        ? {
            limitVnd: creditLimitVnd,
            usedVnd: Math.max(0, creditLimitVnd - balanceVnd),
            remainingVnd: balanceVnd,
          }
        : null,
      balanceVnd,
      availableBalanceVnd: Math.max(0, balanceVnd - pendingPayoutVnd),
      /**
       * Commission clawed back after it was already paid out, shown as a debt
       * rather than hidden behind a floored available balance (#007): the next
       * commissions pay it off before anything becomes withdrawable again.
       */
      carriedDebtVnd: Math.max(0, -balanceVnd),
      pendingPayoutVnd,
      /** Commission earned but still awaiting reconciliation. */
      pendingCommissionVnd: Number(pendingCommissions?.sum ?? 0),
      /** Lifetime total actually paid out. */
      withdrawnVnd: Number(paidPayouts?.sum ?? 0),
      /** How many payments that was, for "từ N lần thanh toán" (#029). */
      payoutCount: Number(paidPayouts?.count ?? 0),
      status: wallet.status,
      /**
       * The rules the top-up screen has to state, from the one place they are
       * declared, so the form and the server cannot disagree (#047).
       */
      topupPolicy: {
        ...(await this.depositLimitsFor(
          await this.getPartnerOrThrowById(partnerId),
        )),
        cardFeePercent: PARTNER_CARD_TOPUP_FEE_PERCENT,
      },
      /**
       * The smallest withdrawal, from "Cấu hình chung" (doitac-1410 #010). The
       * payout screen had 100.000đ written into it, so the admin's setting
       * changed what the server accepted but not what the partner was told.
       */
      /**
       * Deposit promotions running now (doitac-1410 #015). Information only:
       * an unreadable list shows none rather than taking the wallet down.
       */
      depositPromotions: (
        await this.runningDepositPromotions().catch(() => [])
      ).map((p) => ({
        name: p.name,
        bonusPercent: Number(p.bonusPercent),
        minDepositVnd: Number(p.minDepositVnd),
        maxBonusVnd: p.maxBonusVnd != null ? Number(p.maxBonusVnd) : null,
        endsAt: p.endsAt,
      })),
      payoutMinVnd: await this.payoutMinVndFor(
        (await this.getPartnerOrThrowById(partnerId)).partnerType,
      ),
      // null = no ceiling (doitac-3010 #041).
      payoutMaxVnd: await this.payoutMaxVndFor(
        (await this.getPartnerOrThrowById(partnerId)).partnerType,
      ),
      /**
       * Below this the portal nags a distribution partner to top up (#077).
       *
       * A warning, never a block: running out in the middle of an order is
       * what this is meant to prevent, and stopping them early would cause
       * exactly that.
       */
      lowDepositWarningVnd: (await this.getProgramSettings())
        .lowDepositWarningVnd,
    };
  }

  async getWalletTransactions(partnerId: number, limit = 50) {
    // Up to a year of lines: the portal pages them itself (doitac-0911 #015).
    const take = Math.min(Math.max(Number(limit) || 50, 1), 2000);
    const rows = await this.transactionRepository.find({
      where: { partnerId },
      order: { createdAt: 'DESC' },
      take,
    });
    return this.withReferences(rows);
  }

  /**
   * "Mã đối chiếu" of each wallet line (doitac-0911 #015): the order it is
   * for, the withdrawal request (WD-000123) or the deposit's transfer code,
   * so a line can be matched to what caused it.
   */
  private async withReferences(
    rows: PartnerWalletTransactionEntity[],
  ): Promise<
    (PartnerWalletTransactionEntity & { reference: string | null })[]
  > {
    const orderIds = [
      ...new Set(rows.map((r) => Number(r.orderId)).filter((id) => id > 0)),
    ];
    const depositIds = [
      ...new Set(
        rows
          .filter((r) => r.sourceType === 'partner_deposit_request')
          .map((r) => Number(r.sourceId))
          .filter((id) => id > 0),
      ),
    ];
    const orders: { id: number; orderNumber: string }[] = orderIds.length
      ? await this.dataSource.query(
          `SELECT id, "orderNumber" FROM "order" WHERE id = ANY($1::int[])`,
          [orderIds],
        )
      : [];
    const deposits: { id: number; code: string | null }[] = depositIds.length
      ? await this.dataSource.query(
          `SELECT id, "bankTransferCode" AS code
             FROM partner_deposit_request WHERE id = ANY($1::int[])`,
          [depositIds],
        )
      : [];
    const orderNumberOf = new Map(
      orders.map((o) => [Number(o.id), String(o.orderNumber)]),
    );
    const depositCodeOf = new Map(
      deposits.map((d) => [Number(d.id), d.code ?? null]),
    );
    return rows.map((row) => {
      let reference: string | null = null;
      if (row.orderId)
        reference = orderNumberOf.get(Number(row.orderId)) ?? null;
      else if (row.sourceType === 'partner_payout' && Number(row.sourceId) > 0)
        reference = payoutRequestCode(Number(row.sourceId));
      else if (row.sourceType === 'partner_deposit_request')
        reference = depositCodeOf.get(Number(row.sourceId)) ?? null;
      return Object.assign(row, { reference });
    });
  }

  /**
   * The transaction history in the admin's wallet popup (doitac-1410 #004).
   *
   * Only money a person moved: for a marketing partner, the admin's manual
   * credits and debits to their commission; for a distribution partner, also
   * the deposits they paid in. Order-by-order lines are left out — those are
   * on the orders and commission pages, and here they buried the adjustments.
   */
  async adminWalletHistory(partnerId: number, limit = 100) {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const types: PartnerWalletTransactionTypeEnum[] = [
      PartnerWalletTransactionTypeEnum.MANUAL_CREDIT,
      PartnerWalletTransactionTypeEnum.MANUAL_DEBIT,
    ];
    if (partner.partnerType !== PartnerTypeEnum.KOL) {
      types.push(
        PartnerWalletTransactionTypeEnum.DEPOSIT,
        // A promotion's extra on a top-up (doitac-1410 #015).
        PartnerWalletTransactionTypeEnum.DEPOSIT_BONUS,
      );
    }
    return this.transactionRepository.find({
      where: { partnerId, type: In(types) },
      order: { createdAt: 'DESC' },
      take: Math.min(Math.max(Number(limit) || 100, 1), 500),
    });
  }

  /**
   * Freeze or release the wallet on its own, from the wallet popup
   * (doitac-1410 #004): "Tạm khóa (đóng băng hoa hồng hoặc số dư ký quỹ)".
   *
   * A frozen wallet stops withdrawals and stock purchases while the partner
   * can still sign in. It cannot be released while the account itself is held
   * or locked — that freeze belongs to the account, and is lifted with it.
   */
  async setWalletLocked(partnerId: number, locked: boolean) {
    const partner = await this.getPartnerOrThrowById(partnerId);
    if (!locked && partner.status !== PartnerStatusEnum.ACTIVE) {
      throw new BadRequestException(
        'Tài khoản đối tác đang bị khóa nên ví cũng bị đóng băng theo. Mở khóa tài khoản để mở lại ví.',
      );
    }
    const wallet = await this.getOrCreateWallet(partnerId);
    await this.walletRepository.update(
      { id: wallet.id },
      {
        status: locked
          ? PartnerWalletStatusEnum.LOCKED
          : PartnerWalletStatusEnum.ACTIVE,
      },
    );
    return this.getWalletSummaryForPartner(partnerId);
  }

  /**
   * May this partner run the affiliate programme (#048)?
   *
   * A marketing partner is the affiliate programme. A distribution partner buys
   * stock, and only earns commission as well when esim.vn has granted it.
   */
  /**
   * A partner on "Tạm khoá" or "Khoá tài khoản" makes nothing new (doitac-3010
   * #009): their links and codes are suspended with the account, and a new
   * one used to come out "Hoạt động", as if the lock did not apply to it.
   */
  private assertPartnerActive(partner: PartnerEntity, what: string): void {
    if (!partner.status || partner.status === PartnerStatusEnum.ACTIVE) return;
    throw new ForbiddenException(
      partner.status === PartnerStatusEnum.HOLD ||
        partner.status === PartnerStatusEnum.DISABLED
        ? `Tài khoản của bạn đang bị tạm khoá nên không thể tạo thêm ${what} mới. Vui lòng liên hệ admin để được hỗ trợ.`
        : `Tài khoản của bạn chưa được duyệt nên chưa thể tạo ${what}.`,
    );
  }

  private assertMayAffiliate(partner: PartnerEntity, what: string): void {
    if (partner.partnerType === PartnerTypeEnum.KOL) return;
    if (partner.canAffiliate) return;
    throw new BadRequestException(
      `Tài khoản của bạn chưa được cấp quyền tiếp thị nên không dùng được ${what}. Liên hệ esim.vn nếu bạn muốn tham gia chương trình tiếp thị.`,
    );
  }

  async createDepositRequest(
    partnerId: number,
    dto: CreateDepositRequestDto,
  ): Promise<PartnerTopupInstruction> {
    // A marketing partner has nothing to deposit against — they earn
    // commission, they do not buy stock (#013). The portal hides the screen;
    // this is the rule itself, so a stale tab or a direct call cannot open a
    // deposit request that would never be spent.
    const partner = await this.getPartnerOrThrowById(partnerId);
    if (partner.partnerType === PartnerTypeEnum.KOL) {
      throw new BadRequestException(
        'Đối tác tiếp thị không dùng ví ký quỹ. Thu nhập của bạn là hoa hồng, rút ở mục Rút tiền.',
      );
    }
    // Buying on credit (vande #056): a deposit would be mixed into the
    // monthly limit and billed back; the month is settled by the statement.
    if (partner.noDepositRequired) {
      throw new BadRequestException(
        'Tài khoản của bạn dùng hạn mức giao dịch (không cần ký quỹ) nên không nạp ký quỹ. Tiền hàng được đối soát và thanh toán vào tháng sau.',
      );
    }

    // "Nạp tiền thủ công" (vande #068): a company pays from its own bank
    // account, which SePay and OnePay never see — the transfer is reported
    // with proof instead, and an admin confirms it.
    if (partner.depositMode === PartnerDepositModeEnum.MANUAL) {
      throw new BadRequestException(
        'Tài khoản của bạn nạp ký quỹ thủ công: chuyển khoản từ tài khoản công ty rồi gửi thông tin chuyển khoản kèm bằng chứng để esim.vn duyệt.',
      );
    }

    const sepayConfig = this.configService.get('sepay', { infer: true });
    if (!sepayConfig?.accountNumber) {
      throw new BadRequestException(
        'Chưa cấu hình tài khoản nhận chuyển khoản (SEPAY_ACCOUNT_NUMBER).',
      );
    }
    // The personal or company account the admin chose for this partner
    // (vande-1411 #046).
    const sepay = sepayAccountFor(sepayConfig, partner.sepayAccount);

    const amountVnd = Math.round(dto.amountVnd);
    await this.assertDepositWithinLimits(partner, amountVnd);

    const method = dto.method ?? PartnerTopupMethodEnum.BANK_TRANSFER;
    // A card payment goes through OnePay, which charges for it, and the brief
    // puts that cost on the partner: 100.000đ sent by card credits 94.000đ
    // (#047). A transfer costs nothing and is credited in full.
    const feeVnd =
      method === PartnerTopupMethodEnum.CARD
        ? Math.round((amountVnd * PARTNER_CARD_TOPUP_FEE_PERCENT) / 100)
        : 0;
    const creditedVnd = amountVnd - feeVnd;

    const bankTransferCode = generateBankTransferCode();
    const request = await this.depositRequestRepository.save(
      this.depositRequestRepository.create({
        partnerId,
        amountVnd,
        method,
        feeVnd,
        creditedVnd,
        bankTransferCode,
        status: PartnerDepositRequestStatusEnum.PENDING,
        // Card payments never reach SePay.
        sepayAccount: method === PartnerTopupMethodEnum.CARD ? null : sepay.key,
      }),
    );

    // What the running promotion adds (doitac-3010 #023) — the same rule the
    // money is credited by once it arrives. Never at the cost of the request.
    const bonus = await this.depositBonusFor(amountVnd, new Date()).catch(
      () => null,
    );

    const common = {
      id: request.id,
      amountVnd,
      feeVnd,
      creditedVnd,
      method,
      bankTransferCode,
      status: request.status,
      expectedBonusVnd: bonus?.bonusVnd ?? 0,
      promotionName: bonus?.promotion.name ?? null,
      promotionBonusPercent:
        bonus != null ? Number(bonus.promotion.bonusPercent) : null,
    };

    if (method === PartnerTopupMethodEnum.CARD) {
      // The reference carries the row id so the IPN can find it without a
      // lookup table, and the prefix tells it apart from an order (#047).
      const paymentRef = `${PARTNER_DEPOSIT_REF_PREFIX}-${request.id}-${bankTransferCode}`;
      const paymentUrl = this.onepayService.buildPaymentUrl({
        orderNumber: paymentRef,
        vndAmount: amountVnd,
        clientIp: '127.0.0.1',
        orderInfo: `Nap ky quy doi tac #${partnerId}`,
        title: 'Nạp ký quỹ đối tác',
        cardList: 'INTERNATIONAL',
      });
      return { ...common, paymentRef, paymentUrl };
    }

    const memo = buildTransferMemo(bankTransferCode, sepay.memoPrefix);
    const qrUrl = buildVietQrUrl({
      bankCode: sepay.bankCode,
      accountNumber: sepay.accountNumber,
      accountName: sepay.accountName,
      amountVnd,
      transferCode: memo,
    });

    return {
      ...common,
      // The portal shows this as the memo to type, so it is the full memo.
      bankTransferCode: memo,
      qrUrl,
      accountNumber: sepay.accountNumber,
      accountName: sepay.accountName,
      bankCode: sepay.bankCode,
    };
  }

  /**
   * "Gửi yêu cầu ký quỹ" for a partner on manual top-ups (vande #069): the
   * money has already gone from their own bank account, so this records what
   * they paid, the memo they wrote and the proof, and waits for an admin.
   * Nothing reaches the wallet until "Duyệt" in "Tài chính". The request
   * cannot be edited or deleted afterwards — a mistake is a new request.
   */
  async createManualDepositRequest(
    partnerId: number,
    dto: CreateManualDepositRequestDto,
    files: Express.Multer.File[],
  ): Promise<PartnerDepositRequestEntity> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    if (partner.partnerType === PartnerTypeEnum.KOL) {
      throw new BadRequestException(
        'Đối tác tiếp thị không dùng ví ký quỹ. Thu nhập của bạn là hoa hồng, rút ở mục Rút tiền.',
      );
    }
    if (partner.noDepositRequired) {
      throw new BadRequestException(
        'Tài khoản của bạn dùng hạn mức giao dịch (không cần ký quỹ) nên không nạp ký quỹ.',
      );
    }
    if (partner.depositMode !== PartnerDepositModeEnum.MANUAL) {
      throw new BadRequestException(
        'Tài khoản của bạn nạp ký quỹ tự động qua chuyển khoản QR hoặc thẻ — số dư được cộng ngay, không cần gửi bằng chứng.',
      );
    }
    if (!files?.length) {
      throw new BadRequestException(
        'Vui lòng đính kèm bằng chứng chuyển tiền (ảnh chụp giao dịch hoặc ủy nhiệm chi).',
      );
    }
    if (files.length > PARTNER_DOCUMENT_MAX_FILES) {
      throw new BadRequestException(
        `Tối đa ${PARTNER_DOCUMENT_MAX_FILES} file bằng chứng cho mỗi yêu cầu.`,
      );
    }
    for (const file of files) {
      const problem = isAllowedPartnerDocument(file);
      if (problem) throw new BadRequestException(problem);
    }

    const amountVnd = Math.round(dto.amountVnd);
    // The same limits as an automatic top-up: a manual request skipped them,
    // so the admin's limit for this partner did nothing (vande-0411 #014).
    await this.assertDepositWithinLimits(partner, amountVnd);
    const dir = join(PARTNER_DEPOSIT_PROOFS_DIR, String(partnerId));
    await mkdir(dir, { recursive: true });
    const proofFiles: PartnerDocument[] = [];
    for (const file of files) {
      const id = `${randomBytes(12).toString('hex')}${extname(file.originalname).toLowerCase()}`;
      await writeFile(join(dir, id), file.buffer);
      proofFiles.push({
        id,
        // Multer reads the name as latin1; Vietnamese names need it back.
        name: Buffer.from(file.originalname, 'latin1').toString('utf8'),
        mimeType: file.mimetype,
        sizeBytes: file.size,
        uploadedAt: new Date().toISOString(),
      });
    }

    return this.depositRequestRepository.save(
      this.depositRequestRepository.create({
        partnerId,
        amountVnd,
        method: PartnerTopupMethodEnum.MANUAL_TRANSFER,
        feeVnd: 0,
        creditedVnd: amountVnd,
        // A code of our own still, so the request has a "Mã yêu cầu" like
        // any other; the partner's memo is kept beside it as they wrote it.
        bankTransferCode: generateBankTransferCode(),
        status: PartnerDepositRequestStatusEnum.PENDING,
        transferContent: dto.transferContent.trim(),
        partnerNote: dto.note?.trim() || null,
        proofFiles,
      }),
    );
  }

  /**
   * One proof file of a manual top-up (vande #069) — for an admin, or for the
   * partner who sent it (`partnerId`), who may look but not change it.
   */
  async readDepositProof(
    requestId: number,
    fileId: string,
    partnerId?: number,
  ): Promise<{ document: PartnerDocument; content: Buffer }> {
    const request = await this.depositRequestRepository.findOne({
      where: { id: requestId },
    });
    if (
      !request ||
      (partnerId !== undefined && request.partnerId !== partnerId)
    ) {
      throw new NotFoundException('Không tìm thấy bằng chứng chuyển tiền.');
    }
    const document = (request.proofFiles ?? []).find((d) => d.id === fileId);
    // The id is ours (hex + extension), never a path the caller chose.
    if (!document || !/^[a-f0-9]{24}\.[a-z]+$/.test(document.id)) {
      throw new NotFoundException('Không tìm thấy bằng chứng chuyển tiền.');
    }
    const content = await readFile(
      join(PARTNER_DEPOSIT_PROOFS_DIR, String(request.partnerId), document.id),
    );
    return { document, content };
  }

  /**
   * Credit a card top-up once OnePay says the payment went through (#047).
   *
   * Idempotent, like the SePay path: OnePay redelivers its notification, and a
   * partner reloading the return page must not top up twice.
   */
  async confirmCardTopupByOnePay(
    paymentRef: string,
    paymentId: string | null,
    isSuccess: boolean,
  ): Promise<PartnerDepositRequestEntity | null> {
    const id = Number(paymentRef.split('-')[1]);
    if (!Number.isInteger(id) || id <= 0) return null;

    const request = await this.depositRequestRepository.findOne({
      where: { id },
    });
    if (!request) return null;
    if (request.status !== PartnerDepositRequestStatusEnum.PENDING) {
      return request;
    }

    if (!isSuccess) {
      request.status = PartnerDepositRequestStatusEnum.CANCELLED;
      request.paymentId = paymentId;
      return this.depositRequestRepository.save(request);
    }

    request.paymentId = paymentId;
    return this.creditDepositRequest(request, {
      adminId: null,
      reason: `Nạp ký quỹ qua thẻ (OnePay), phí ${PARTNER_CARD_TOPUP_FEE_PERCENT}%`,
      metadata: paymentId ? { onepayTransactionNo: paymentId } : undefined,
    });
  }

  /**
   * "Lịch sử giao dịch" with its filters (doitac-1410 #031): by code (order
   * number, WD-… withdrawal, transfer reference), by kind, and by a from–to
   * range in Vietnamese days. Each line carries its kind, code and a sentence
   * that says what happened.
   */
  async getMyLedger(
    partnerId: number,
    filters: {
      code?: string;
      kind?: string;
      from?: string;
      to?: string;
      limit?: number;
    } = {},
  ) {
    const kind =
      (filters.kind ?? '') in LEDGER_TYPES
        ? (filters.kind as LedgerKind)
        : null;
    const types = kind ? LEDGER_TYPES[kind] : null;
    // A purchase and a top-up share a stored type; the order tells them apart
    // (doitac-3010 #024).
    const topupOnly =
      kind === 'topup' ? true : kind === 'purchase' ? false : null;
    const range =
      filters.from || filters.to
        ? resolveSummaryRange({
            from: filters.from || filters.to,
            to: filters.to || filters.from,
          })
        : null;
    const code = filters.code?.trim().replace(/^#+/, '') || null;
    const limit = Math.min(Math.max(Number(filters.limit) || 200, 1), 5000);

    const rows: Array<Record<string, unknown>> = await this.dataSource.query(
      `SELECT t.id, t.type, t."amountVnd", t."balanceAfterVnd", t.reason,
              t."createdAt",
              o."orderNumber", o."orderType",
              COALESCE(o."topupPackageName", o."topupDataText") AS "topupName",
              o."targetIccid",
              (
                SELECT string_agg(p.name || ' x' || oi.quantity, ', ' ORDER BY oi.id)
                FROM order_item oi JOIN plan p ON p.id = oi."planId"
                WHERE oi."orderId" = o.id
              ) AS items,
              -- Each product with its eSIMs and agent price, for "+ N sản
              -- phẩm khác" (doitac-0911 #016); a line stores its unit price.
              (
                SELECT json_agg(json_build_object(
                         -- The standard name, as on the orders page.
                         'planName', ${planNameWithDaysSql()},
                         'quantity', oi.quantity,
                         'vndPrice', oi."vndPrice" * oi.quantity) ORDER BY oi.id)
                FROM order_item oi JOIN plan p ON p.id = oi."planId"
                WHERE oi."orderId" = o.id
              ) AS products,
              po.id AS "payoutId",
              dr."bankTransferCode" AS "depositCode",
              dr.method AS "depositMethod"
       FROM partner_wallet_transaction t
       LEFT JOIN "order" o ON o.id = t."orderId"
       LEFT JOIN partner_payout po
         ON t."sourceType" = 'partner_payout' AND po.id::text = t."sourceId"
       LEFT JOIN partner_deposit_request dr
         ON t."sourceType" = 'partner_deposit_request' AND dr.id::text = t."sourceId"
       WHERE t."partnerId" = $1
         AND ($2::text[] IS NULL OR t.type = ANY($2))
         AND ($3::timestamptz IS NULL OR t."createdAt" >= $3)
         AND ($4::timestamptz IS NULL OR t."createdAt" < $4)
         AND ($5::text IS NULL
              OR o."orderNumber" ILIKE '%' || $5 || '%'
              OR dr."bankTransferCode" ILIKE '%' || $5 || '%'
              OR ('WD-' || lpad(po.id::text, 6, '0')) ILIKE '%' || $5 || '%')
         AND ($7::boolean IS NULL
              OR (upper(COALESCE(o."orderType", '')) = 'TOPUP') = $7)
       ORDER BY t."createdAt" DESC, t.id DESC
       LIMIT $6`,
      [
        partnerId,
        types,
        range?.from ?? null,
        range?.to ?? null,
        code,
        limit,
        topupOnly,
      ],
    );

    return rows.map((r) => {
      const source = {
        type: String(r.type),
        reason: (r.reason as string | null) ?? null,
        orderNumber: (r.orderNumber as string | null) ?? null,
        items: (r.items as string | null) ?? null,
        payoutId: r.payoutId == null ? null : Number(r.payoutId),
        depositCode: (r.depositCode as string | null) ?? null,
        depositMethod: (r.depositMethod as string | null) ?? null,
        orderType: (r.orderType as string | null) ?? null,
        topupName: (r.topupName as string | null) ?? null,
        targetIccid: (r.targetIccid as string | null) ?? null,
      };
      const rowKind = ledgerKindOf(source.type, source.orderType);
      return {
        id: Number(r.id),
        createdAt: r.createdAt as Date,
        type: source.type,
        kind: rowKind,
        kindLabel: LEDGER_KIND_LABEL[rowKind],
        code: ledgerCode(source),
        description: ledgerDescription(source),
        // An eSIM purchase or its refund: the products behind "+ N sản
        // phẩm khác" (doitac-0911 #016). A top-up has none.
        products:
          (rowKind === 'purchase' || rowKind === 'refund') &&
          Array.isArray(r.products)
            ? (r.products as Record<string, unknown>[]).map((p) => ({
                planName: String(p.planName ?? ''),
                quantity: Number(p.quantity ?? 0),
                vndPrice: Number(p.vndPrice ?? 0),
              }))
            : [],
        amountVnd: Number(r.amountVnd),
        balanceAfterVnd: Number(r.balanceAfterVnd),
      };
    });
  }

  /**
   * One file with everything (doitac-1410 #031): the filtered ledger, and the
   * deposit and withdrawal histories on their own sheets.
   */
  async exportMyLedgerToExcel(
    partnerId: number,
    filters: { code?: string; kind?: string; from?: string; to?: string } = {},
  ): Promise<Buffer> {
    const [ledger, deposits, payouts] = await Promise.all([
      this.getMyLedger(partnerId, { ...filters, limit: 5000 }),
      this.getMyDepositRequests(partnerId, 5000),
      this.getMyPayouts(partnerId, 5000),
    ]);
    const vnTime = (value: Date | string | null | undefined) => {
      if (!value) return '';
      const d = new Date(new Date(value).getTime() + 7 * 60 * 60 * 1000);
      const pad = (n: number) => String(n).padStart(2, '0');
      return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} ${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
    };

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'esim.vn';
    workbook.created = new Date();

    const money = '#,##0';
    const tx = workbook.addWorksheet('Lịch sử giao dịch');
    tx.columns = [
      { header: 'Thời điểm', key: 'at', width: 22 },
      { header: 'Loại giao dịch', key: 'kind', width: 16 },
      { header: 'Mã giao dịch', key: 'code', width: 30 },
      { header: 'Nội dung', key: 'description', width: 60 },
      {
        header: 'Số tiền biến động (VND)',
        key: 'amount',
        width: 22,
        style: { numFmt: money },
      },
      {
        header: 'Số dư sau giao dịch (VND)',
        key: 'balance',
        width: 24,
        style: { numFmt: money },
      },
    ];
    for (const r of ledger) {
      tx.addRow({
        at: vnTime(r.createdAt),
        kind: r.kindLabel,
        code: r.code ?? '',
        description: r.description,
        amount: r.amountVnd,
        balance: r.balanceAfterVnd,
      });
    }

    const dep = workbook.addWorksheet('Lịch sử nạp tiền');
    dep.columns = [
      { header: 'Ngày tạo', key: 'at', width: 22 },
      { header: 'Hình thức', key: 'method', width: 16 },
      {
        header: 'Số tiền (VND)',
        key: 'amount',
        width: 16,
        style: { numFmt: money },
      },
      { header: 'Phí (VND)', key: 'fee', width: 12, style: { numFmt: money } },
      {
        header: 'Cộng vào ví (VND)',
        key: 'credited',
        width: 18,
        style: { numFmt: money },
      },
      { header: 'Mã đối chiếu', key: 'code', width: 24 },
      { header: 'Trạng thái', key: 'status', width: 16 },
    ];
    const depositStatus: Record<string, string> = {
      pending: 'Chờ thanh toán',
      confirmed: 'Đã xác nhận',
      cancelled: 'Đã huỷ',
      rejected: 'Từ chối', // doitac-1410 #063
    };
    for (const d of deposits) {
      dep.addRow({
        at: vnTime(d.createdAt),
        method: d.method === 'card' ? 'Thẻ tín dụng' : 'Chuyển khoản',
        amount: Number(d.amountVnd),
        fee: Number(d.feeVnd ?? 0),
        credited: Number(d.creditedVnd ?? d.amountVnd),
        code: d.bankTransferCode,
        status:
          d.status === 'rejected' && d.rejectionReason
            ? `Từ chối: ${d.rejectionReason}`
            : (depositStatus[d.status] ?? d.status),
      });
    }

    const wd = workbook.addWorksheet('Lịch sử rút tiền');
    wd.columns = [
      { header: 'Mã yêu cầu', key: 'code', width: 14 },
      { header: 'Ngày tạo', key: 'at', width: 22 },
      {
        header: 'Số tiền (VND)',
        key: 'amount',
        width: 16,
        style: { numFmt: money },
      },
      { header: 'Tài khoản nhận', key: 'bank', width: 40 },
      { header: 'Trạng thái', key: 'status', width: 14 },
      { header: 'Ngày xử lý', key: 'processed', width: 22 },
      { header: 'Ghi chú', key: 'note', width: 40 },
    ];
    const payoutStatus: Record<string, string> = {
      pending: 'Chờ duyệt',
      approved: 'Đã duyệt',
      paid: 'Đã chuyển',
      rejected: 'Bị từ chối',
    };
    for (const p of payouts) {
      wd.addRow({
        code: `WD-${String(p.id).padStart(6, '0')}`,
        at: vnTime(p.createdAt),
        amount: Number(p.amountVnd),
        bank: p.bankAccountInfo ?? '',
        status: payoutStatus[p.status] ?? p.status,
        processed: vnTime(p.processedAt),
        note: p.adminNote ?? '',
      });
    }

    for (const sheet of [tx, dep, wd]) {
      sheet.getRow(1).font = { bold: true };
      sheet.views = [{ state: 'frozen', ySplit: 1 }];
    }
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  async getMyDepositRequests(partnerId: number, take = 100) {
    return this.depositRequestRepository.find({
      where: { partnerId },
      order: { createdAt: 'DESC' },
      take,
    });
  }

  /**
   * The partner's links (doitac-1410 #018), filtered and ordered as the list
   * asks, each with its clicks, orders and commission over the chosen window.
   *
   * Deleted links stay in the list, marked by `deletedAt`, so the portal can
   * show them as "Đã xóa" (#054, test round 4) and restore them within
   * {@link LINK_RESTORE_DAYS} days. They are excluded everywhere a link is
   * resolved, so they earn nothing.
   */
  async getMyLinks(partnerId: number, query: QueryMyLinksDto = {}) {
    // No window means since the link was made ("Từ khi tạo").
    const window = query.from
      ? resolveSummaryRange({ from: query.from, to: query.to })
      : { from: new Date(0), to: new Date(Date.now() + 60_000) };
    const created =
      query.createdFrom || query.createdTo
        ? resolveSummaryRange({
            from: query.createdFrom ?? '1970-01-01',
            to: query.createdTo ?? query.createdFrom,
          })
        : null;

    const params: unknown[] = [partnerId, window.from, window.to];
    const where: string[] = ['l."partnerId" = $1'];
    if (query.status === 'deleted') {
      where.push('l."deletedAt" IS NOT NULL');
    } else if (query.status === 'live') {
      // Everything but the deleted, which have their own tab (doitac-1410 #019).
      where.push('l."deletedAt" IS NULL');
    } else if (query.status) {
      params.push(query.status);
      where.push(`l."deletedAt" IS NULL AND l.status = $${params.length}`);
    }
    if (query.channel) {
      params.push(query.channel);
      where.push(
        `split_part(substring(l."targetPath" from 'utm_source=([^&]*)'), '&', 1) = $${params.length}`,
      );
    }
    if (created) {
      params.push(created.from, created.to);
      where.push(
        `l."createdAt" >= $${params.length - 1} AND l."createdAt" < $${params.length}`,
      );
    }

    const order: Record<string, string> = {
      updated: '"lastChangedAt" DESC NULLS LAST',
      created: 'l."createdAt" DESC',
      orders: '"periodOrders" DESC, l."createdAt" DESC',
      commission: '"periodCommissionVnd" DESC, l."createdAt" DESC',
      lastClick: 'l."lastClickedAt" DESC NULLS LAST, l."createdAt" DESC',
    };

    const rows = await this.dataSource.query(
      `SELECT l.*,
              COALESCE(ck.n, 0)::int AS "periodClicks",
              COALESCE(ck.valid, 0)::int AS "periodValidClicks",
              COALESCE(co.orders, 0)::int AS "periodOrders",
              COALESCE(co.commission, 0) AS "periodCommissionVnd",
              ev."lastChangedAt",
              ev."deletedBy",
              COALESCE(ev.restores, 0)::int AS "restoreCount",
              COALESCE(ev.edits, 0)::int AS "editCount"
         FROM partner_link l
         LEFT JOIN LATERAL (
           SELECT COUNT(*) AS n,
                  COUNT(*) FILTER (WHERE c."confirmedAt" IS NOT NULL) AS valid
             FROM partner_link_click c
            WHERE c."linkId" = l.id AND c."clickedAt" >= $2 AND c."clickedAt" < $3
         ) ck ON TRUE
         LEFT JOIN LATERAL (
           SELECT COUNT(DISTINCT c."orderId") FILTER (WHERE c.status NOT IN ('reversed', 'unpaid')) AS orders,
                  COALESCE(SUM(c."commissionVnd") FILTER (WHERE c.status NOT IN ('reversed', 'unpaid')), 0) AS commission
             FROM order_partner_commission c
            WHERE c."linkId" = l.id AND c."createdAt" >= $2 AND c."createdAt" < $3
         ) co ON TRUE
         LEFT JOIN LATERAL (
           SELECT MAX(e."createdAt") AS "lastChangedAt",
                  COUNT(*) FILTER (WHERE e.action IN ('renamed', 'retargeted')) AS edits,
                  -- Restores within the last 30 days: from the second on, an
                  -- admin decides (doitac-1410 #019).
                  COUNT(*) FILTER (
                    WHERE e.action = 'restored' AND e."createdAt" >= now() - INTERVAL '30 days'
                  ) AS restores,
                  (ARRAY_AGG(e."actorRole" ORDER BY e."createdAt" DESC)
                     FILTER (WHERE e.action = 'deleted'))[1] AS "deletedBy"
             FROM partner_link_event e WHERE e."linkId" = l.id
         ) ev ON TRUE
        WHERE ${where.join(' AND ')}
        ORDER BY ${order[query.sort ?? 'created'] ?? order.created}`,
      params,
    );

    return (rows as Record<string, any>[]).map((row) => this.linkRow(row));
  }

  /** A link as the portal reads it: numbers as numbers, dates as dates. */
  private linkRow(row: Record<string, any>) {
    const deletedAt = row.deletedAt ? new Date(row.deletedAt) : null;
    return {
      id: Number(row.id),
      partnerId: Number(row.partnerId),
      code: String(row.code),
      label: row.label,
      targetPath: row.targetPath ?? null,
      status: row.status,
      clickCount: Number(row.clickCount ?? 0),
      // Raw hits against pages really shown (doitac-3010 #018).
      validClickCount: Number(row.validClickCount ?? 0),
      landingDropRate: landingDropRate(
        Number(row.clickCount ?? 0),
        Number(row.validClickCount ?? 0),
      ),
      conversionCount: Number(row.conversionCount ?? 0),
      // A decimal column comes back as text; summed as text in the browser it
      // read a million times too large (doitac-1410 #018).
      totalCommissionVnd: Number(row.totalCommissionVnd ?? 0),
      periodClicks: Number(row.periodClicks ?? 0),
      periodValidClicks: Number(row.periodValidClicks ?? 0),
      periodLandingDropRate: landingDropRate(
        Number(row.periodClicks ?? 0),
        Number(row.periodValidClicks ?? 0),
      ),
      periodOrders: Number(row.periodOrders ?? 0),
      periodCommissionVnd: Number(row.periodCommissionVnd ?? 0),
      editCount: Number(row.editCount ?? 0),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastChangedAt: row.lastChangedAt ?? row.updatedAt ?? null,
      lastClickedAt: row.lastClickedAt ?? null,
      deletedAt,
      restorableUntil: deletedAt
        ? new Date(
            deletedAt.getTime() + LINK_RESTORE_DAYS * 24 * 60 * 60 * 1000,
          )
        : null,
      suspendedByAdmin: Boolean(row.suspendedByAdmin),
      suspendedReason: row.suspendedReason ?? null,
      appealedAt: row.appealedAt ?? null,
      // Deleted links (doitac-1410 #019): who deleted it, and whether the
      // partner may bring it back alone or has to ask.
      deletedBy: row.deletedBy ?? null,
      restoreCount: Number(row.restoreCount ?? 0),
      canSelfRestore: Boolean(
        deletedAt &&
        Number(row.restoreCount ?? 0) === 0 &&
        Date.now() <=
          deletedAt.getTime() + LINK_RESTORE_DAYS * 24 * 60 * 60 * 1000,
      ),
      restoreRequestedAt: row.restoreRequestedAt ?? null,
      restoreRequestReason: row.restoreRequestReason ?? null,
    };
  }

  /** Something happened to a link: write it to its history (doitac-1410 #018). */
  private async logLinkEvent(
    link: { id: number; partnerId: number },
    action: string,
    actorRole: 'partner' | 'admin' | 'system',
    actorId: number | null,
    detail?: Record<string, unknown>,
  ): Promise<void> {
    // The history records what was done; failing to record it must not undo
    // or refuse the change itself.
    try {
      const events = this.dataSource.getRepository(PartnerLinkEventEntity);
      await events.save(
        events.create({
          linkId: link.id,
          partnerId: link.partnerId,
          action,
          actorRole,
          actorId,
          detail: detail ?? null,
        }),
      );
    } catch (err) {
      // Optional: a bare service in a unit test has no logger.
      this.logger?.error(
        `Link ${link.id} history (${action}) not written: ${(err as Error).message}`,
      );
    }
  }

  private async linkCreated(
    link: PartnerLinkEntity,
  ): Promise<PartnerLinkEntity> {
    await this.logLinkEvent(link, 'created', 'partner', null, {
      label: link.label,
      targetPath: link.targetPath ?? null,
    });
    return link;
  }

  /**
   * One link for the detail popup (doitac-1410 #018): its figures over the
   * chosen window, its timeline and its history, newest first.
   */
  async getMyLinkDetail(
    partnerId: number,
    linkId: number,
    range: { from?: string; to?: string } = {},
  ) {
    const [link] = await this.getMyLinksByIds(partnerId, [linkId], range);
    if (!link) throw new NotFoundException('Không tìm thấy link.');
    const events = await this.dataSource
      .getRepository(PartnerLinkEventEntity)
      .find({ where: { linkId }, order: { createdAt: 'DESC', id: 'DESC' } });
    const statusEvents = [
      'created',
      'paused',
      'resumed',
      'suspended',
      'unsuspended',
      'restored',
      'deleted',
    ];
    const statusSince =
      events.find((e) => statusEvents.includes(e.action))?.createdAt ??
      link.createdAt;
    return {
      ...link,
      statusSince,
      createdBy:
        events.find((e) => e.action === 'created')?.actorRole ?? 'partner',
      lastChangedBy: events[0]?.actorRole ?? 'partner',
      retargetCount: events.filter((e) => e.action === 'retargeted').length,
      events: events.map((e) => ({
        id: e.id,
        action: e.action,
        actorRole: e.actorRole,
        detail: e.detail ?? null,
        createdAt: e.createdAt,
      })),
    };
  }

  private async getMyLinksByIds(
    partnerId: number,
    ids: number[],
    range: { from?: string; to?: string },
  ) {
    const all = await this.getMyLinks(partnerId, {
      from: range.from,
      to: range.to,
    });
    return all.filter((l) => ids.includes(l.id));
  }

  /** Bring back a link deleted within {@link LINK_RESTORE_DAYS} days (doitac-1410 #018). */
  async restoreMyLink(partnerId: number, linkId: number) {
    const link = await this.linkRepository.findOne({
      where: { id: linkId, partnerId },
      withDeleted: true,
    });
    if (!link || !link.deletedAt) {
      throw new NotFoundException('Không tìm thấy link đã xóa.');
    }
    const [row] = await this.getMyLinksByIds(partnerId, [linkId], {});
    if (!row?.canSelfRestore) {
      throw new BadRequestException(
        row && row.restoreCount > 0
          ? 'Link này đã được khôi phục 1 lần trong 30 ngày qua. Từ lần khôi phục thứ hai trong vòng 30 ngày, vui lòng gửi yêu cầu để admin duyệt.'
          : `Đã quá ${LINK_RESTORE_DAYS} ngày kể từ khi xóa, vui lòng gửi yêu cầu khôi phục để esim.vn hỗ trợ.`,
      );
    }
    await this.linkRepository.restore({ id: linkId });
    await this.logLinkEvent(link, 'restored', 'partner', null);
    const [restored] = await this.getMyLinksByIds(partnerId, [linkId], {});
    return restored;
  }

  /**
   * Ask esim.vn to restore a deleted link the partner cannot restore alone
   * (doitac-1410 #019): more than 30 days on, or restored once already. The
   * link stays deleted until an admin decides.
   */
  async requestMyLinkRestore(
    partnerId: number,
    linkId: number,
    reason: string,
  ) {
    const link = await this.linkRepository.findOne({
      where: { id: linkId, partnerId },
      withDeleted: true,
    });
    if (!link || !link.deletedAt) {
      throw new NotFoundException('Không tìm thấy link đã xóa.');
    }
    if (link.restoreRequestedAt) {
      throw new BadRequestException('Link này đang chờ admin phê duyệt.');
    }
    await this.linkRepository.update(
      { id: linkId },
      { restoreRequestedAt: new Date(), restoreRequestReason: reason.trim() },
    );
    await this.logLinkEvent(link, 'restore_requested', 'partner', null, {
      reason: reason.trim(),
    });
    const [updated] = await this.getMyLinksByIds(partnerId, [linkId], {});
    return updated;
  }

  /**
   * An admin brings back a deleted link, with or without a request from the
   * partner (doitac-1410 #053, #055); the reason goes into its history and
   * the partner is told.
   */
  async adminRestoreLink(linkId: number, reason: string, adminId: number) {
    const link = await this.linkRepository.findOne({
      where: { id: linkId },
      withDeleted: true,
    });
    if (!link) throw new NotFoundException('Không tìm thấy link.');
    if (!link.deletedAt) {
      throw new BadRequestException('Link này chưa bị xóa.');
    }
    const note = reason.trim();
    await this.linkRepository.update(
      { id: linkId },
      { restoreRequestedAt: null, restoreRequestReason: null },
    );
    await this.linkRepository.restore({ id: linkId });
    await this.logLinkEvent(link, 'restored', 'admin', adminId, {
      reason: note,
    });
    await this.notifyOnePartner(
      link.partnerId,
      `Link "${link.label}" đã được khôi phục`,
      `esim.vn đã khôi phục link https://esim.vn/go/${link.code}. Lý do: ${note}`,
      adminId,
    );
    const [updated] = await this.getMyLinksByIds(link.partnerId, [linkId], {});
    return updated;
  }

  /**
   * One link for the admin's "Xem chi tiết" (doitac-1410 #054, #055): what
   * the partner sees in their own popup — figures, status since, history —
   * plus whose link it is. Works for a deleted link too.
   */
  async adminGetLinkDetail(
    linkId: number,
    range: { from?: string; to?: string } = {},
  ) {
    const link = await this.linkRepository.findOne({
      where: { id: linkId },
      withDeleted: true,
    });
    if (!link) throw new NotFoundException('Không tìm thấy link.');
    const partner = await this.getPartnerOrThrowById(link.partnerId);
    const detail = await this.getMyLinkDetail(link.partnerId, linkId, range);
    const notes = await this.dataSource.query(
      `SELECT n.id, n.body, n."createdAt", n."adminId",
              NULLIF(TRIM(CONCAT(u."firstName", ' ', u."lastName")), '') AS "adminName",
              u.email AS "adminEmail"
         FROM partner_link_note n
         LEFT JOIN "user" u ON u.id = n."adminId"
        WHERE n."linkId" = $1
        ORDER BY n."createdAt" DESC, n.id DESC`,
      [linkId],
    );
    return {
      ...detail,
      // Admin-only (doitac-1410 #055).
      internalNotes: (notes as Record<string, any>[]).map((n) => ({
        id: Number(n.id),
        body: String(n.body),
        createdAt: n.createdAt,
        by: n.adminName ?? n.adminEmail ?? 'Admin',
      })),
      partner: {
        id: partner.id,
        name:
          (partner.legalType === 'company' && partner.companyName) ||
          partner.contactName,
        email: partner.contactEmail,
      },
    };
  }

  /**
   * "Thay đổi trạng thái" for the ticked links (doitac-1410 #053). Each link
   * goes through the same single-link action, so the rules, history and
   * partner notice are the same; a link the action does not fit (already
   * suspended, not deleted…) is skipped and reported, not failed for all.
   */
  async adminBulkLinkStatus(
    input: {
      linkIds: number[];
      action: 'suspend' | 'unsuspend' | 'restore';
      reason: string;
      internalNote?: string;
    },
    adminId: number,
  ): Promise<{ done: number[]; skipped: { id: number; reason: string }[] }> {
    const done: number[] = [];
    const skipped: { id: number; reason: string }[] = [];
    for (const id of [...new Set(input.linkIds.map(Number))]) {
      try {
        if (input.action === 'restore') {
          await this.adminRestoreLink(id, input.reason, adminId);
        } else {
          await this.adminSetLinkSuspension(
            id,
            { suspended: input.action === 'suspend', reason: input.reason },
            adminId,
          );
        }
        done.push(id);
        if (input.internalNote?.trim()) {
          await this.adminAddLinkNote(id, input.internalNote, adminId);
        }
      } catch (err) {
        skipped.push({ id, reason: (err as Error).message });
      }
    }
    return { done, skipped };
  }

  /**
   * "Ghi chú nội bộ" on a link (doitac-1410 #055): for admins only, never in
   * the history the partner reads.
   */
  async adminAddLinkNote(linkId: number, body: string, adminId: number) {
    const text = String(body ?? '').trim();
    if (!text) throw new BadRequestException('Vui lòng nhập nội dung ghi chú.');
    const [link] = await this.dataSource.query(
      `SELECT id FROM partner_link WHERE id = $1`,
      [linkId],
    );
    if (!link) throw new NotFoundException('Không tìm thấy link.');
    const [note] = await this.dataSource.query(
      `INSERT INTO partner_link_note ("linkId", "adminId", body)
       VALUES ($1, $2, $3)
       RETURNING id, "linkId", "adminId", body, "createdAt"`,
      [linkId, adminId, text.slice(0, 1000)],
    );
    return note;
  }

  /**
   * "Xuất file" of the admin's link list, with its filters (doitac-1410 #053).
   */
  async adminExportLinksToExcel(query: AdminLinkListQuery): Promise<Buffer> {
    const rows: Awaited<ReturnType<PartnersService['adminListLinks']>>['data'] =
      [];
    for (let page = 1; page <= 50; page += 1) {
      const { data, total } = await this.adminListLinks({
        ...query,
        page,
        limit: 100,
      });
      rows.push(...data);
      if (!data.length || rows.length >= total) break;
    }
    const stateLabel: Record<string, string> = {
      active: 'Hoạt động',
      inactive: 'Tạm tắt',
      suspended: 'Bị đình chỉ',
      appealing: 'Đang kháng nghị',
      deleted: 'Đã xóa',
      restore_pending: 'Chờ duyệt khôi phục',
    };
    const actor: Record<string, string> = {
      admin: 'Admin',
      partner: 'Đối tác',
      system: 'Hệ thống',
    };
    const vnTime = (value: unknown) =>
      value
        ? new Date(value as string).toLocaleString('vi-VN', {
            timeZone: 'Asia/Ho_Chi_Minh',
          })
        : '';
    const param = (path: string | null, key: string) =>
      path
        ? (new URLSearchParams(path.split('?')[1] ?? '').get(key) ?? '')
        : '';

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'esim.vn';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('Danh sách liên kết');
    sheet.columns = [
      { header: 'Mã ID đối tác', key: 'partnerId', width: 12 },
      { header: 'Tên đối tác', key: 'partner', width: 30 },
      { header: 'Tên liên kết', key: 'label', width: 32 },
      { header: 'Link tiếp thị', key: 'link', width: 34 },
      { header: 'Trang đích', key: 'target', width: 40 },
      { header: 'Kênh quảng bá', key: 'channel', width: 14 },
      { header: 'Mã phân biệt nguồn', key: 'subid', width: 20 },
      { header: 'Trạng thái', key: 'state', width: 20 },
      { header: 'Lý do đình chỉ', key: 'suspendedReason', width: 30 },
      { header: 'Thời gian tạo', key: 'createdAt', width: 20 },
      { header: 'Tạo bởi', key: 'createdBy', width: 10 },
      { header: 'Thời gian cập nhật', key: 'updatedAt', width: 20 },
      { header: 'Cập nhật bởi', key: 'updatedBy', width: 12 },
      { header: 'Số lần sửa', key: 'edits', width: 10 },
      { header: 'Lượt nhấp', key: 'clicks', width: 10 },
      { header: 'Số đơn', key: 'orders', width: 10 },
      {
        header: 'Hoa hồng (VND)',
        key: 'commission',
        width: 16,
        style: { numFmt: '#,##0' },
      },
    ];
    for (const r of rows) {
      sheet.addRow({
        partnerId: r.partner.id,
        partner: r.partner.name ?? '',
        label: r.label ?? '',
        link: `esim.vn/go/${r.code}`,
        target: (r.targetPath ?? '/').split('?')[0],
        channel: param(r.targetPath, 'utm_source'),
        subid:
          param(r.targetPath, 'utm_content') || param(r.targetPath, 'subid'),
        state: stateLabel[r.state] ?? r.state,
        suspendedReason: r.suspendedReason ?? '',
        createdAt: vnTime(r.createdAt),
        createdBy: actor[r.createdBy] ?? r.createdBy,
        updatedAt: vnTime(r.updatedAt),
        updatedBy: actor[r.updatedBy] ?? r.updatedBy,
        edits: r.editCount,
        clicks: r.clicks,
        orders: r.orders,
        commission: r.commissionVnd,
      });
    }
    sheet.getRow(1).font = { bold: true };
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  /** An admin decides a restore request (doitac-1410 #019); the partner is told. */
  async adminDecideLinkRestore(
    linkId: number,
    dto: DecideLinkRestoreDto,
    adminId: number,
  ) {
    const link = await this.linkRepository.findOne({
      where: { id: linkId },
      withDeleted: true,
    });
    if (!link || !link.deletedAt || !link.restoreRequestedAt) {
      throw new NotFoundException('Không có yêu cầu khôi phục cho link này.');
    }
    await this.linkRepository.update(
      { id: linkId },
      { restoreRequestedAt: null, restoreRequestReason: null },
    );
    const note = dto.note?.trim();
    if (dto.approve) {
      await this.linkRepository.restore({ id: linkId });
      await this.logLinkEvent(link, 'restored', 'admin', adminId, {
        ...(note ? { reason: note } : {}),
      });
    } else {
      await this.logLinkEvent(link, 'restore_rejected', 'admin', adminId, {
        ...(note ? { reason: note } : {}),
      });
    }
    await this.notifyOnePartner(
      link.partnerId,
      dto.approve
        ? `Link "${link.label}" đã được khôi phục`
        : `Yêu cầu khôi phục link "${link.label}" chưa được duyệt`,
      dto.approve
        ? `esim.vn đã khôi phục link https://esim.vn/go/${link.code} theo yêu cầu của bạn.${note ? ` Ghi chú: ${note}` : ''}`
        : `esim.vn chưa duyệt yêu cầu khôi phục link https://esim.vn/go/${link.code}.${note ? ` Lý do: ${note}` : ''}`,
      adminId,
    );
    const [updated] = await this.getMyLinksByIds(link.partnerId, [linkId], {});
    return updated;
  }

  /**
   * "Hiệu suất theo kênh" (doitac-1410 #019): revenue, commission, clicks and
   * orders per channel over the chosen window. Deleted links still count —
   * what they earned was earned.
   */
  async getMyChannelPerformance(
    partnerId: number,
    range: { from?: string; to?: string } = {},
  ) {
    const window = range.from
      ? resolveSummaryRange(range)
      : { from: new Date(0), to: new Date(Date.now() + 60_000) };
    const rows = await this.dataSource.query(
      `WITH links AS (
         SELECT l.id,
                COALESCE(
                  NULLIF(split_part(substring(l."targetPath" from 'utm_source=([^&]*)'), '&', 1), ''),
                  'other'
                ) AS channel
           FROM partner_link l
          WHERE l."partnerId" = $1
       )
       SELECT k.channel,
              COUNT(DISTINCT k.id)::int AS links,
              COALESCE(SUM(ck.n), 0)::int AS clicks,
              COALESCE(SUM(co.orders), 0)::int AS orders,
              COALESCE(SUM(co.revenue), 0) AS "revenueVnd",
              COALESCE(SUM(co.commission), 0) AS "commissionVnd"
         FROM links k
         LEFT JOIN LATERAL (
           SELECT COUNT(*) AS n FROM partner_link_click c
            WHERE c."linkId" = k.id AND c."clickedAt" >= $2 AND c."clickedAt" < $3
         ) ck ON TRUE
         LEFT JOIN LATERAL (
           SELECT COUNT(DISTINCT c."orderId") AS orders,
                  COALESCE(SUM(${ORDER_REVENUE_SQL}), 0) AS revenue,
                  COALESCE(SUM(c."commissionVnd"), 0) AS commission
             FROM order_partner_commission c
             JOIN "order" o ON o.id = c."orderId" AND o."deletedAt" IS NULL
            WHERE c."linkId" = k.id AND c.status NOT IN ('reversed', 'unpaid')
              AND c."createdAt" >= $2 AND c."createdAt" < $3
         ) co ON TRUE
        GROUP BY k.channel
        ORDER BY "revenueVnd" DESC, clicks DESC`,
      [partnerId, window.from, window.to],
    );
    const pct = (orders: number, clicks: number) =>
      clicks > 0 ? Math.round((orders / clicks) * 1000) / 10 : 0;
    const channels = (rows as Record<string, any>[]).map((r) => {
      const clicks = Number(r.clicks ?? 0);
      const orders = Number(r.orders ?? 0);
      return {
        channel: String(r.channel),
        links: Number(r.links ?? 0),
        clicks,
        orders,
        revenueVnd: Number(r.revenueVnd ?? 0),
        commissionVnd: Number(r.commissionVnd ?? 0),
        conversionPercent: pct(orders, clicks),
      };
    });
    const total = channels.reduce(
      (t, c) => ({
        links: t.links + c.links,
        clicks: t.clicks + c.clicks,
        orders: t.orders + c.orders,
        revenueVnd: t.revenueVnd + c.revenueVnd,
        commissionVnd: t.commissionVnd + c.commissionVnd,
      }),
      { links: 0, clicks: 0, orders: 0, revenueVnd: 0, commissionVnd: 0 },
    );
    return {
      channels,
      total: { ...total, conversionPercent: pct(total.orders, total.clicks) },
    };
  }

  /**
   * The partner appeals an admin's suspension of a link (doitac-1410 #018).
   * The ticket itself is opened from the portal; this records that it was.
   */
  async appealMyLink(partnerId: number, linkId: number, ticketId?: number) {
    const link = await this.linkRepository.findOne({
      where: { id: linkId, partnerId },
    });
    if (!link) throw new NotFoundException('Không tìm thấy link.');
    if (!link.suspendedByAdmin) {
      throw new BadRequestException('Link này không bị esim.vn đình chỉ.');
    }
    if (link.appealedAt) {
      throw new BadRequestException('Link này đang được kháng nghị.');
    }
    await this.linkRepository.update(
      { id: linkId },
      { appealedAt: new Date(), appealTicketId: ticketId ?? null },
    );
    await this.logLinkEvent(link, 'appealed', 'partner', null, {
      ...(ticketId ? { ticketId } : {}),
    });
    const [updated] = await this.getMyLinksByIds(partnerId, [linkId], {});
    return updated;
  }

  /**
   * Every partner's links for the admin's "Tiếp thị liên kết" list
   * (doitac-1410 #052, #054), with the filters the brief lists. The status
   * shown is the one an admin acts on: a suspended link under appeal reads
   * "Đang kháng nghị", a deleted one with a restore request "Chờ duyệt khôi
   * phục". "Cập nhật" is the latest thing that happened to the link, by
   * whoever did it.
   */
  async adminListLinks(query: AdminLinkListQuery = {}) {
    const page = Math.max(1, Number(query.page) || 1);
    // Up to 200 a page, as the admin tables offer (doitac-3010 #036).
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 200);
    const params: unknown[] = [];
    const where: string[] = ['p."deletedAt" IS NULL'];
    const add = (sql: string, ...values: unknown[]) => {
      const start = params.length;
      params.push(...values);
      where.push(sql.replace(/\$(\d+)/g, (_, i) => `$${start + Number(i)}`));
    };

    const partner = query.partner?.trim().replace(/^#+\s*/, '');
    if (partner && /^\d{1,5}$/.test(partner)) {
      // A short number is a partner id ("9"), not every phone holding a 9
      // (doitac-1410 #057's complaint).
      add(`p.id = $1`, Number(partner));
    } else if (partner) {
      add(
        `(p."contactName" ILIKE '%' || $1 || '%' OR p."companyName" ILIKE '%' || $1 || '%'
          OR p."contactEmail" ILIKE '%' || $1 || '%' OR p."contactPhone" ILIKE '%' || $1 || '%')`,
        partner,
      );
    }
    const link = query.link?.trim();
    if (link) {
      // A pasted "esim.vn/go/CODE" finds the link by its code.
      const code = link.replace(/^.*\/go\//i, '');
      add(
        `(l.label ILIKE '%' || $1 || '%' OR l."targetPath" ILIKE '%' || $1 || '%'
          OR l.code ILIKE '%' || $2 || '%')`,
        link,
        code,
      );
    }
    if (query.channel) {
      add(
        `split_part(substring(l."targetPath" from 'utm_source=([^&]*)'), '&', 1) = $1`,
        query.channel,
      );
    }
    const status: Record<string, string> = {
      active: `l."deletedAt" IS NULL AND l.status = 'active'`,
      inactive: `l."deletedAt" IS NULL AND l.status = 'inactive'`,
      suspended: `l."deletedAt" IS NULL AND l.status = 'suspended' AND l."appealedAt" IS NULL`,
      appealing: `l."deletedAt" IS NULL AND l.status = 'suspended' AND l."appealedAt" IS NOT NULL`,
      deleted: `l."deletedAt" IS NOT NULL AND l."restoreRequestedAt" IS NULL`,
      restore_pending: `l."deletedAt" IS NOT NULL AND l."restoreRequestedAt" IS NOT NULL`,
    };
    if (query.status && status[query.status]) where.push(status[query.status]);
    // "Từ" alone runs to today, "đến" alone from the start (doitac-1410 #052).
    const today = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    if (query.createdFrom || query.createdTo) {
      const r = resolveSummaryRange({
        from: query.createdFrom || '2000-01-01',
        to: query.createdTo || today,
      });
      add(`l."createdAt" >= $1 AND l."createdAt" < $2`, r.from, r.to);
    }
    if (query.updatedFrom || query.updatedTo) {
      const r = resolveSummaryRange({
        from: query.updatedFrom || '2000-01-01',
        to: query.updatedTo || today,
      });
      add(
        `COALESCE(ev."lastChangedAt", l."updatedAt") >= $1
         AND COALESCE(ev."lastChangedAt", l."updatedAt") < $2`,
        r.from,
        r.to,
      );
    }
    if (query.actor === 'admin' || query.actor === 'partner') {
      add(`COALESCE(ev."lastActor", 'partner') = $1`, query.actor);
    }

    const from = `
      FROM partner_link l
      JOIN partner p ON p.id = l."partnerId"
      LEFT JOIN LATERAL (
        SELECT MAX(e."createdAt") AS "lastChangedAt",
               (ARRAY_AGG(e."actorRole" ORDER BY e."createdAt" DESC))[1] AS "lastActor",
               (ARRAY_AGG(e."actorRole" ORDER BY e."createdAt" ASC)
                  FILTER (WHERE e.action = 'created'))[1] AS "createdBy",
               COUNT(*) FILTER (WHERE e.action IN ('renamed', 'retargeted'))::int AS edits
          FROM partner_link_event e WHERE e."linkId" = l.id
      ) ev ON TRUE
      WHERE ${where.join(' AND ')}`;

    const [{ total }] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS total ${from}`,
      params,
    );
    const rows = await this.dataSource.query(
      `SELECT l.id, l.code, l.label, l."targetPath", l.status, l."deletedAt",
              l."appealedAt", l."restoreRequestedAt", l."suspendedReason",
              l."createdAt", l."updatedAt", l."clickCount", l."validClickCount",
              p.id AS "partnerId", p."contactName", p."companyName", p."legalType",
              ev."lastChangedAt", ev."lastActor", ev."createdBy",
              COALESCE(ev.edits, 0) AS edits,
              (SELECT COUNT(DISTINCT c."orderId")::int FROM order_partner_commission c
                WHERE c."linkId" = l.id AND c.status NOT IN ('reversed', 'unpaid')) AS orders,
              (SELECT COALESCE(SUM(c."commissionVnd"), 0) FROM order_partner_commission c
                WHERE c."linkId" = l.id AND c.status NOT IN ('reversed', 'unpaid')) AS "commissionVnd"
       ${from}
       ORDER BY COALESCE(ev."lastChangedAt", l."updatedAt") DESC, l.id DESC
       OFFSET ${(page - 1) * limit} LIMIT ${limit}`,
      params,
    );

    return {
      total: Number(total ?? 0),
      page,
      limit,
      data: (rows as Record<string, any>[]).map((r) => ({
        id: Number(r.id),
        code: String(r.code),
        label: r.label ?? null,
        targetPath: r.targetPath ?? null,
        state: adminLinkState(r),
        partner: {
          id: Number(r.partnerId),
          // A company is shown by its own name (doitac-1410 #056, #057).
          name:
            (r.legalType === 'company' && r.companyName) ||
            r.contactName ||
            r.companyName ||
            null,
        },
        suspendedReason: r.suspendedReason ?? null,
        createdAt: r.createdAt,
        createdBy: (r.createdBy as string) ?? 'partner',
        updatedAt: r.lastChangedAt ?? r.updatedAt,
        updatedBy: (r.lastActor as string) ?? 'partner',
        editCount: Number(r.edits ?? 0),
        clicks: Number(r.clickCount ?? 0),
        validClicks: Number(r.validClickCount ?? 0),
        landingDropRate: landingDropRate(
          Number(r.clickCount ?? 0),
          Number(r.validClickCount ?? 0),
        ),
        orders: Number(r.orders ?? 0),
        commissionVnd: Number(r.commissionVnd ?? 0),
      })),
    };
  }

  /**
   * The four figures on top of the admin's "Tiếp thị liên kết" page
   * (doitac-1410 #051). Counts of links are as they stand now; orders,
   * commission and landing-page changes are over the chosen window, whose
   * length in days the page prints ("Đổi trang đích trong 7 ngày").
   */
  async adminLinkStats(range: { from?: string; to?: string } = {}) {
    const { from, to } = resolveSummaryRange(range);
    const [links] = await this.dataSource.query(
      `SELECT
         COUNT(*) FILTER (WHERE l."deletedAt" IS NULL)::int AS total,
         COUNT(*) FILTER (WHERE l."deletedAt" IS NULL AND l.status = 'active')::int AS active,
         COUNT(*) FILTER (WHERE l."deletedAt" IS NULL AND l.status = 'inactive')::int AS paused,
         COUNT(*) FILTER (WHERE l."deletedAt" IS NULL AND l.status = 'suspended')::int AS suspended,
         COUNT(*) FILTER (WHERE l."deletedAt" IS NULL AND l.status = 'suspended'
                            AND l."appealedAt" IS NOT NULL)::int AS appealing,
         COUNT(*) FILTER (WHERE l."deletedAt" IS NOT NULL)::int AS deleted,
         COUNT(*) FILTER (WHERE l."deletedAt" IS NOT NULL
                            AND l."restoreRequestedAt" IS NOT NULL)::int AS "restorePending"
       FROM partner_link l
       JOIN partner p ON p.id = l."partnerId" AND p."deletedAt" IS NULL`,
    );
    const [period] = await this.dataSource.query(
      `SELECT
         (SELECT COUNT(DISTINCT c."orderId")::int FROM order_partner_commission c
           WHERE c."linkId" IS NOT NULL AND c.status NOT IN ('reversed', 'unpaid')
             AND c."createdAt" >= $1 AND c."createdAt" < $2) AS orders,
         (SELECT COALESCE(SUM(c."commissionVnd"), 0) FROM order_partner_commission c
           WHERE c."linkId" IS NOT NULL AND c.status NOT IN ('reversed', 'unpaid')
             AND c."createdAt" >= $1 AND c."createdAt" < $2) AS "commissionVnd",
         (SELECT COUNT(DISTINCT e."linkId")::int FROM partner_link_event e
           WHERE e.action = 'retargeted'
             AND e."createdAt" >= $1 AND e."createdAt" < $2) AS retargeted`,
      [from, to],
    );
    const n = (v: unknown) => Number(v ?? 0);
    return {
      range: { from: from.toISOString(), to: to.toISOString() },
      days: Math.max(
        1,
        Math.round((to.getTime() - from.getTime()) / 86_400_000),
      ),
      total: {
        links: n(links?.total),
        active: n(links?.active),
        orders: n(period?.orders),
        commissionVnd: n(period?.commissionVnd),
      },
      retargeted: n(period?.retargeted),
      suspended: { links: n(links?.suspended), appealing: n(links?.appealing) },
      restorePending: {
        links: n(links?.restorePending),
        deleted: n(links?.deleted),
        paused: n(links?.paused),
      },
    };
  }

  /**
   * An admin suspends, or releases, one link (doitac-1410 #018).
   *
   * The partner is told why, by email and in the portal, at once: a link in
   * a running campaign going quiet with no explanation is exactly what the
   * brief warns about.
   */
  async adminSetLinkSuspension(
    linkId: number,
    dto: SetLinkSuspensionDto,
    adminId: number,
  ) {
    const link = await this.linkRepository.findOne({ where: { id: linkId } });
    if (!link) throw new NotFoundException('Không tìm thấy link.');
    const reason = dto.reason.trim();

    if (dto.suspended) {
      if (link.suspendedByAdmin) {
        throw new BadRequestException('Link này đang bị đình chỉ.');
      }
      await this.linkRepository.update(
        { id: linkId },
        {
          statusBeforeSuspend:
            link.status === PartnerLinkStatusEnum.SUSPENDED
              ? link.statusBeforeSuspend
              : link.status,
          status: PartnerLinkStatusEnum.SUSPENDED,
          suspendedByAdmin: true,
          suspendedReason: reason,
          appealedAt: null,
          appealTicketId: null,
        },
      );
    } else {
      if (!link.suspendedByAdmin) {
        throw new BadRequestException('Link này không bị đình chỉ.');
      }
      const partner = await this.getPartnerOrThrowById(link.partnerId);
      // Still suspended with the account if the account itself is locked.
      const accountFrozen = partner.status !== PartnerStatusEnum.ACTIVE;
      await this.linkRepository.update(
        { id: linkId },
        {
          ...(accountFrozen
            ? {}
            : {
                status:
                  link.statusBeforeSuspend ?? PartnerLinkStatusEnum.ACTIVE,
                statusBeforeSuspend: null,
              }),
          suspendedByAdmin: false,
          suspendedReason: null,
          appealedAt: null,
          appealTicketId: null,
        },
      );
    }

    await this.logLinkEvent(
      link,
      dto.suspended ? 'suspended' : 'unsuspended',
      'admin',
      adminId,
      { reason },
    );

    // No quotes in the subject — they arrived as "&quot;" — and the link
    // written in full, https:// included (doitac-3010 #014).
    const title = dto.suspended
      ? `Link tiếp thị: ${link.label} của bạn đã bị đình chỉ`
      : `Link tiếp thị: ${link.label} của bạn đã được gỡ đình chỉ`;
    const body = dto.suspended
      ? `esim.vn đã đình chỉ link https://esim.vn/go/${link.code}. Lý do: ${reason}\nTừ lúc này lượt nhấp mới không được ghi nhận cho bạn. Nếu bạn cho rằng chưa đúng, hãy bấm "Gửi kháng nghị" ở trang Link tiếp thị.`
      : `esim.vn đã gỡ đình chỉ link https://esim.vn/go/${link.code}. Lý do: ${reason}\nLink hoạt động lại như trước khi bị đình chỉ.`;
    await this.notifyOnePartner(link.partnerId, title, body, adminId);

    const [updated] = await this.getMyLinksByIds(link.partnerId, [linkId], {});
    return updated;
  }

  /** A notice to one partner, in the portal and by email (doitac-1410 #018). */
  private async notifyOnePartner(
    partnerId: number,
    title: string,
    body: string,
    adminId: number | null,
  ): Promise<void> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const notification = await this.notificationRepository.save(
      this.notificationRepository.create({
        title,
        body,
        audience: 'partner',
        partnerId,
        sendEmail: Boolean(partner.contactEmail),
        createdByAdminId: adminId,
      }),
    );
    if (!partner.contactEmail) return;
    try {
      await this.mailService.sendPartnerNotification({
        to: partner.contactEmail,
        contactName: partnerDisplayName(partner) ?? 'Quý đối tác',
        title,
        body,
      });
      notification.emailsSent = 1;
      await this.notificationRepository.save(notification);
    } catch (err) {
      this.logger.error(
        `Notice to partner ${partnerId} failed to email: ${(err as Error).message}`,
      );
    }
  }

  async createLink(partnerId: number, dto: CreatePartnerLinkDto) {
    const partner = await this.partnerRepository.findOne({
      where: { id: partnerId },
    });
    if (!partner) {
      throw new ForbiddenException('Không tìm thấy đối tác.');
    }
    // A distribution partner may create links too, once esim.vn has granted
    // them the affiliate programme (#048).
    this.assertMayAffiliate(partner, 'link tiếp thị');
    this.assertPartnerActive(partner, 'liên kết');

    // A memorable code is the whole point when it has to be read aloud in a
    // video, but it is a privilege an admin grants per partner (#014) — every
    // good short name would otherwise be taken within a week. A taken code is
    // reported as such instead of being silently swapped for a random string.
    if (dto.code) {
      if (!partner.canCustomLinkCode) {
        throw new ForbiddenException(
          'Tài khoản của bạn chưa được cấp quyền đặt tên link tiếp thị. Hệ thống sẽ tạo mã ngẫu nhiên, liên hệ hỗ trợ nếu bạn cần tên riêng cho chiến dịch.',
        );
      }

      // Kept as typed — "vana-2026" stays lower case — and compared without
      // case, so "VANA-2026" is the same code (doitac-3010 #015).
      const code = dto.code.trim();
      if (code.length < PARTNER_LINK_CODE_MIN_LENGTH) {
        throw new UnprocessableEntityException({
          status: HttpStatus.UNPROCESSABLE_ENTITY,
          errors: {
            code: `Mã giới thiệu cần từ ${PARTNER_LINK_CODE_MIN_LENGTH} ký tự trở lên.`,
          },
        });
      }
      const taken = await this.linkRepository.findOne({
        where: { code: sameLinkCode(code) },
        withDeleted: true,
      });
      if (taken) {
        throw new UnprocessableEntityException({
          status: HttpStatus.UNPROCESSABLE_ENTITY,
          errors: { code: 'Mã giới thiệu này đã có người dùng.' },
        });
      }

      return this.linkCreated(
        await this.linkRepository.save(
          this.linkRepository.create({
            partnerId,
            code,
            label: dto.label,
            targetPath: dto.targetPath ?? null,
            status: PartnerLinkStatusEnum.ACTIVE,
          }),
        ),
      );
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = this.generateLinkCode();
      try {
        return this.linkCreated(
          await this.linkRepository.save(
            this.linkRepository.create({
              partnerId,
              code,
              label: dto.label,
              targetPath: dto.targetPath ?? null,
              status: PartnerLinkStatusEnum.ACTIVE,
            }),
          ),
        );
      } catch (error) {
        if (attempt === 4) throw error;
      }
    }
    throw new BadRequestException('Không thể tạo mã link, vui lòng thử lại.');
  }

  async updateLink(
    partnerId: number,
    linkId: number,
    dto: UpdatePartnerLinkDto,
  ) {
    const link = await this.linkRepository.findOne({
      where: { id: linkId, partnerId },
    });
    if (!link) throw new NotFoundException('Không tìm thấy link.');
    if (
      link.status === PartnerLinkStatusEnum.SUSPENDED &&
      dto.isActive !== undefined
    ) {
      throw new BadRequestException(
        'Link đang bị đình chỉ vì tài khoản đang bị khóa, chưa thể bật/tắt.',
      );
    }

    const before = {
      label: link.label,
      targetPath: link.targetPath ?? null,
      status: link.status,
    };
    Object.assign(link, {
      ...(dto.label !== undefined && { label: dto.label }),
      ...(dto.targetPath !== undefined && { targetPath: dto.targetPath }),
      ...(dto.isActive !== undefined && {
        status: dto.isActive
          ? PartnerLinkStatusEnum.ACTIVE
          : PartnerLinkStatusEnum.INACTIVE,
      }),
    });
    const saved = await this.linkRepository.save(link);

    // What changed, for the link's history (doitac-1410 #018).
    if (dto.label !== undefined && dto.label !== before.label) {
      await this.logLinkEvent(saved, 'renamed', 'partner', null, {
        from: before.label,
        to: saved.label,
      });
    }
    if (
      dto.targetPath !== undefined &&
      (dto.targetPath ?? null) !== before.targetPath
    ) {
      await this.logLinkEvent(saved, 'retargeted', 'partner', null, {
        from: before.targetPath,
        to: saved.targetPath ?? null,
      });
    }
    if (saved.status !== before.status) {
      await this.logLinkEvent(
        saved,
        saved.status === PartnerLinkStatusEnum.ACTIVE ? 'resumed' : 'paused',
        'partner',
        null,
      );
    }
    return saved;
  }

  /**
   * The partner's links as a spreadsheet (#017).
   *
   * Same columns they see on screen, so a partner reconciling a campaign in
   * Excel is looking at the same numbers as the portal — commission included is
   * already net of orders that were refunded or cancelled.
   */
  async exportMyLinksToExcel(partnerId: number): Promise<Buffer> {
    const links = await this.linkRepository.find({
      where: { partnerId },
      order: { createdAt: 'DESC' },
    });

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'esim.vn';
    workbook.created = new Date();

    const sheet = workbook.addWorksheet('Link tiếp thị');
    sheet.columns = [
      { header: 'Tên chiến dịch', key: 'label', width: 32 },
      { header: 'Trang đích', key: 'landing', width: 32 },
      { header: 'Link tiếp thị', key: 'link', width: 30 },
      { header: 'Số lượt click', key: 'clicks', width: 14 },
      { header: 'Click hợp lệ', key: 'validClicks', width: 14 },
      { header: 'Tỷ lệ rớt trước trang đích (%)', key: 'dropRate', width: 18 },
      { header: 'Tổng đơn hàng', key: 'orders', width: 14 },
      { header: 'Tổng hoa hồng (VND)', key: 'commission', width: 20 },
      { header: 'Trạng thái', key: 'status', width: 18 },
    ];
    sheet.getRow(1).font = { bold: true };

    for (const link of links) {
      sheet.addRow({
        label: link.label,
        // Without the utm parameters the portal appends, which are noise in a
        // column meant to answer "where does this link send people".
        landing: (link.targetPath ?? '').split('?')[0] || 'Trang chủ',
        link: `esim.vn/go/${link.code}`,
        clicks: Number(link.clickCount ?? 0),
        validClicks: Number(link.validClickCount ?? 0),
        dropRate:
          landingDropRate(
            Number(link.clickCount ?? 0),
            Number(link.validClickCount ?? 0),
          ) ?? '',
        orders: Number(link.conversionCount ?? 0),
        commission: Number(link.totalCommissionVnd ?? 0),
        status:
          link.status === PartnerLinkStatusEnum.ACTIVE
            ? 'Đang hoạt động'
            : link.status === PartnerLinkStatusEnum.SUSPENDED
              ? 'Bị đình chỉ'
              : 'Đã tắt',
      });
    }

    sheet.getColumn('commission').numFmt = '#,##0';

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  /**
   * Retire a link the partner no longer wants (#016).
   *
   * Soft delete on purpose: the code stays reserved and the orders it already
   * brought keep pointing at something, so a reconciliation query months later
   * still says where that commission came from.
   */
  async deleteLink(partnerId: number, linkId: number): Promise<void> {
    const link = await this.linkRepository.findOne({
      where: { id: linkId, partnerId },
    });
    if (!link) throw new NotFoundException('Không tìm thấy link.');

    await this.linkRepository.softRemove(link);
    await this.logLinkEvent(link, 'deleted', 'partner', null, {
      restorableUntil: new Date(
        Date.now() + LINK_RESTORE_DAYS * 24 * 60 * 60 * 1000,
      ).toISOString(),
    });
  }

  /**
   * The affiliate commission attached to an order, if any (#095).
   *
   * Admins looking at an order need to see who earned on it and how much —
   * the order list showed only the referral CODE, which says nothing about
   * the partner behind it or what we owe them.
   *
   * The percentage is derived, not stored: the row keeps the dong figure and
   * the tier it was set at, so the share is worked out against the order value
   * the commission was calculated from.
   */
  async getCommissionSummariesByOrderIds(
    orderIds: number[],
  ): Promise<Map<number, OrderPartnerCommissionSummary>> {
    const summaries = new Map<number, OrderPartnerCommissionSummary>();
    if (orderIds.length === 0) return summaries;

    const rows = await this.commissionRepository.find({
      where: { orderId: In(orderIds) },
      relations: { partner: true, link: true },
    });

    for (const row of rows) {
      summaries.set(row.orderId, {
        partnerId: row.partnerId,
        partnerName: row.partner?.contactName ?? null,
        partnerStatus: row.partner?.status ?? null,
        linkCode: row.link?.code ?? null,
        commissionVnd: Number(row.commissionVnd) || 0,
        reversedCommissionVnd: Number(row.reversedCommissionVnd) || 0,
        status: row.status,
        rejectionReason: row.rejectionReason ?? null,
        tierSnapshot: row.tierSnapshot ?? null,
        commissionPercentSnapshot:
          row.commissionPercentSnapshot == null
            ? null
            : Number(row.commissionPercentSnapshot),
        createdAt: row.createdAt,
      });
    }

    return summaries;
  }

  async getCommissionSummaryByOrderId(
    orderId: number,
  ): Promise<OrderPartnerCommissionSummary | null> {
    const summaries = await this.getCommissionSummariesByOrderIds([orderId]);
    return summaries.get(orderId) ?? null;
  }
  async getMyCommissions(partnerId: number, query: QueryPartnerCommissionDto) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const [data, count] = await this.commissionRepository.findAndCount({
      where: {
        partnerId,
        ...(query.status && {
          status: query.status as OrderPartnerCommissionStatusEnum,
        }),
      },
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { data, totalCount: count };
  }

  async createPayoutRequest(partnerId: number, dto: CreatePartnerPayoutDto) {
    // A held or locked partner's commission is frozen: no withdrawal until the
    // account is unlocked (doitac-1410 #004).
    const requester = await this.getPartnerOrThrowById(partnerId);
    if (requester.status !== PartnerStatusEnum.ACTIVE) {
      throw new BadRequestException(
        'Tài khoản đang bị tạm khóa, số tiền hoa hồng đang bị đóng băng nên chưa thể tạo yêu cầu rút tiền. Vui lòng liên hệ admin.',
      );
    }

    // On credit the wallet holds esim.vn's money, not the partner's: nothing
    // in it can be withdrawn (vande #056).
    if (requester.noDepositRequired) {
      throw new BadRequestException(
        'Tài khoản dùng hạn mức giao dịch (không cần ký quỹ): số dư trên ví là hạn mức esim.vn cấp, không rút được.',
      );
    }

    // Withdrawing is part of the affiliate programme: a distributor's ký quỹ
    // balance is there to buy stock with (#048).
    this.assertMayAffiliate(
      await this.getPartnerOrThrowById(partnerId),
      'chức năng rút tiền',
    );

    // The DTO's @Min is the floor that shipped with the code; the programme's
    // own minimum is editable and can be higher, so it is checked here (#075).
    const partnerForLimits = await this.getPartnerOrThrowById(partnerId);
    const payoutMinVnd = await this.payoutMinVndFor(
      partnerForLimits.partnerType,
    );
    if (dto.amountVnd < payoutMinVnd) {
      throw new BadRequestException(
        `Số tiền rút tối thiểu là ${payoutMinVnd.toLocaleString('vi-VN')}đ.`,
      );
    }
    // The ceiling, from the same settings (doitac-3010 #041).
    const payoutMaxVnd = await this.payoutMaxVndFor(
      partnerForLimits.partnerType,
    );
    if (payoutMaxVnd !== null && dto.amountVnd > payoutMaxVnd) {
      throw new BadRequestException(
        `Số tiền rút tối đa mỗi lần là ${payoutMaxVnd.toLocaleString('vi-VN')}đ.`,
      );
    }

    const summary = await this.getWalletSummaryForPartner(partnerId);
    // The admin can freeze the commission alone, from the wallet popup,
    // without locking the whole account (doitac-1410 #004).
    if (summary.status === PartnerWalletStatusEnum.LOCKED) {
      throw new BadRequestException(
        'Số tiền hoa hồng của bạn đang bị tạm khóa nên chưa thể tạo yêu cầu rút tiền. Vui lòng liên hệ admin.',
      );
    }
    if (dto.amountVnd > summary.availableBalanceVnd) {
      throw new BadRequestException(
        'Số dư khả dụng không đủ để tạo yêu cầu rút tiền này.',
      );
    }

    // Snapshot the account this payout goes to: the request keeps it even if
    // the partner later edits the account saved on their profile.
    const partner = await this.getPartnerOrThrowById(partnerId);
    const bankAccountInfo =
      dto.bankAccountInfo ?? formatPartnerBankAccount(partner);

    return this.payoutRepository.save(
      this.payoutRepository.create({
        partnerId,
        amountVnd: Math.round(dto.amountVnd),
        bankAccountInfo,
        // The same account field by field, so the admin's popup and the export
        // do not have to unpick the joined string (#069).
        bankName: partner.bankName ?? null,
        bankAccountNumber: partner.bankAccountNumber ?? null,
        bankAccountHolder: partner.bankAccountHolder ?? null,
        bankBranch: partner.bankBranch ?? null,
        status: PartnerPayoutStatusEnum.PENDING,
      }),
    );
  }

  async getMyPayouts(partnerId: number, take = 100) {
    return this.payoutRepository.find({
      where: { partnerId },
      order: { createdAt: 'DESC' },
      take,
    });
  }

  // ───────────────────────── Admin: partners ─────────────────────────

  async adminList(query: QueryPartnerDto) {
    const page = query.page ?? 1;
    // Up to 200 a page, as the admin tables offer (doitac-3010 #033).
    const limit = Math.min(query.limit ?? 10, 200);

    const qb = this.partnerRepository
      .createQueryBuilder('partner')
      .leftJoinAndSelect('partner.user', 'user');

    if (query.partnerType) {
      qb.andWhere('partner.partnerType = :partnerType', {
        partnerType: query.partnerType,
      });
    }
    if (query.status) {
      qb.andWhere('partner.status = :status', { status: query.status });
    } else if (query.approvedOnly) {
      // "Danh sách đối tác" lists the partners esim.vn approved; an
      // application still waiting or turned down lives only on "Duyệt đăng
      // ký đối tác" (doitac-3010 #034).
      qb.andWhere('partner.status NOT IN (:...unapproved)', {
        unapproved: [PartnerStatusEnum.PENDING, PartnerStatusEnum.REJECTED],
      });
    }
    if (query.tierCode) {
      qb.andWhere('partner.tierCode = :tierCode', { tierCode: query.tierCode });
    }
    let looksLikeId = false;
    if (query.search) {
      // Phone included because that is what an admin has in front of them when
      // the applicant rings to ask where their approval got to (#055); the id
      // because that is what the reconciliation file quotes back (#058).
      const asId = Number(query.search.trim().replace(/^#/, ''));
      looksLikeId = Number.isInteger(asId) && asId > 0;
      // Names compared without diacritics: an admin typing "Dung" must find
      // "Hoàng Đình Dũng" (doitac-1410 #002).
      qb.andWhere(
        `(${vnFoldSql('partner.contactName')} LIKE :folded OR ${vnFoldSql('partner.companyName')} LIKE :folded OR partner.contactEmail ILIKE :search OR partner.contactPhone ILIKE :search${
          looksLikeId ? ' OR partner.id = :id' : ''
        })`,
        {
          search: `%${query.search.trim()}%`,
          folded: `%${vnFold(query.search.trim())}%`,
          ...(looksLikeId && { id: asId }),
        },
      );
    }

    // "xếp thứ tự theo doanh số cao đến thấp" (#095). The revenue figures are
    // attached after pagination, so ordering has to happen HERE — sorting the
    // page after the fact would look sorted while page 2 held bigger partners
    // than page 1. Newest-first stays as the tie-breaker so partners with no
    // sales yet still appear in a sensible order.
    //
    // The subquery is selected under an alias and ordered by that alias:
    // `orderBy()` given the raw subquery splits it at the first dot and looks
    // for an alias named `(SELECT COALESCE(SUM(o`, failing the whole list.
    // `offset/limit` rather than `skip/take`: `user` is many-to-one, so rows
    // never multiply, and skip/take's distinct-id wrapper cannot see the alias.
    const totalCount = await qb.getCount();
    // A search for "9" also matches every phone number holding a 9; the
    // partner whose id IS 9 is the one meant, so it comes first.
    if (looksLikeId) {
      qb.addSelect('CASE WHEN partner.id = :id THEN 0 ELSE 1 END', 'id_first');
      qb.orderBy('id_first', 'ASC');
    }
    if (query.sort === 'newest') {
      // The approvals screen: the latest application first (doitac-1410 #049).
      qb.addOrderBy('partner.createdAt', 'DESC').addOrderBy(
        'partner.id',
        'DESC',
      );
    } else {
      qb.addSelect(
        `(SELECT COALESCE(SUM(${ORDER_REVENUE_SQL}), 0) FROM "order" o
          WHERE o."attributedPartnerId" = partner.id
            AND o."deletedAt" IS NULL
            AND o.status IN ('paid', 'completed'))`,
        'revenue_sort',
      )
        .addOrderBy('revenue_sort', 'DESC')
        .addOrderBy('partner.createdAt', 'DESC');
    }
    qb.offset((page - 1) * limit).limit(limit);
    const data = await qb.getMany();

    // The list is an operations screen: 30-day value, money held and last
    // activity are what an admin triages on, so they come back with the row
    // rather than needing a click into each partner.
    const enriched = await this.attachAdminListMetrics(data);

    return {
      data: enriched,
      totalCount,
      hasNextPage: page * limit < totalCount,
    };
  }

  /**
   * The links and discount codes one partner has created (#095).
   *
   * "bấm xem chi tiết đối tác để xem các mã/liên kết đối tác đã tạo" — the admin
   * detail screen showed the partner's contact and company details and nothing
   * about what they are actually promoting with, so an admin investigating a
   * suspicious order or a reconciliation query had no way to see which codes
   * belong to whom without going into the database.
   *
   * Deliberately a separate endpoint rather than more relations on
   * `adminFindById`: that method is also what `approve()` and `reject()` load
   * before saving, and quietly widening what they hydrate is how cascade
   * surprises happen.
   */
  async adminGetPartnerMarketing(partnerId: number) {
    // Throws 404 for an id that does not exist, rather than answering with two
    // empty lists as though the partner were real but idle.
    await this.getPartnerOrThrowById(partnerId);

    const [links, coupons] = await Promise.all([
      this.getMyLinks(partnerId),
      this.getMyCoupons(partnerId),
    ]);

    return { links, coupons };
  }

  /**
   * The performance figures on a partner's detail screen, last 30 days (#061).
   *
   * Two different questions, because the two programmes are two businesses. A
   * marketing partner is judged link by link — clicks, orders, commission, and
   * how many came back. A distribution partner has no links: what matters is
   * what they bought (at their price, not esim.vn's list price), how many
   * orders that was across eSIMs and top-ups together, and the same refund
   * rate.
   */
  async adminPartnerPerformance(partnerId: number): Promise<{
    partnerType: string;
    links: {
      id: number;
      code: string;
      label: string | null;
      clicks: number;
      orders: number;
      commissionVnd: number;
      refundedOrders: number;
      refundRatePercent: number;
    }[];
    coupons: {
      code: string;
      orders: number;
      commissionVnd: number;
      refundedOrders: number;
      refundRatePercent: number;
    }[];
    distribution: {
      revenueVnd: number;
      orders: number;
      refundedOrders: number;
      refundRatePercent: number;
    } | null;
  }> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const rate = (refunded: number, total: number) =>
      total > 0 ? Math.round((refunded / total) * 1000) / 10 : 0;

    if (partner.partnerType === PartnerTypeEnum.DISTRIBUTION) {
      const [row] = await this.dataSource.query(
        `SELECT
           COALESCE(SUM(${ORDER_REVENUE_SQL}) FILTER (
             WHERE o.status IN ('paid', 'completed')
           ), 0) AS "revenueVnd",
           COUNT(*) FILTER (WHERE o.status IN ('paid', 'completed')) AS orders,
           COUNT(*) FILTER (WHERE o.status = 'refunded') AS "refundedOrders"
         FROM "order" o
         WHERE o."userId" = $1
           AND o."deletedAt" IS NULL
           AND o."createdAt" >= now() - INTERVAL '30 days'`,
        [partner.userId],
      );

      const orders = Number(row?.orders ?? 0);
      const refundedOrders = Number(row?.refundedOrders ?? 0);
      return {
        partnerType: partner.partnerType,
        links: [],
        coupons: [],
        distribution: {
          // What they paid us — their buying price, not esim.vn's list price.
          revenueVnd: Number(row?.revenueVnd ?? 0),
          // eSIM and top-up orders together, as the brief asks.
          orders,
          refundedOrders,
          refundRatePercent: rate(refundedOrders, orders + refundedOrders),
        },
      };
    }

    const linkRows = await this.dataSource.query(
      `SELECT l.id, l.code, l.label,
              COALESCE(cl.clicks, 0) AS clicks,
              COALESCE(o.orders, 0) AS orders,
              COALESCE(o."commissionVnd", 0) AS "commissionVnd",
              COALESCE(o."refundedOrders", 0) AS "refundedOrders"
       FROM partner_link l
       LEFT JOIN LATERAL (
         SELECT COUNT(*) AS clicks FROM partner_link_click c
         WHERE c."linkId" = l.id AND c."clickedAt" >= now() - INTERVAL '30 days'
       ) cl ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*) FILTER (WHERE ord.status IN ('paid', 'completed')) AS orders,
                COUNT(*) FILTER (WHERE ord.status = 'refunded') AS "refundedOrders",
                COALESCE(SUM(opc."commissionVnd") FILTER (
                  WHERE opc.status NOT IN ('reversed', 'unpaid')
                ), 0) AS "commissionVnd"
         FROM order_partner_commission opc
         JOIN "order" ord ON ord.id = opc."orderId" AND ord."deletedAt" IS NULL
         WHERE opc."linkId" = l.id
           AND ord."createdAt" >= now() - INTERVAL '30 days'
       ) o ON TRUE
       WHERE l."partnerId" = $1
       ORDER BY orders DESC, clicks DESC`,
      [partnerId],
    );

    const couponRows = await this.dataSource.query(
      `SELECT c.code,
              COUNT(*) FILTER (WHERE o.status IN ('paid', 'completed')) AS orders,
              COUNT(*) FILTER (WHERE o.status = 'refunded') AS "refundedOrders",
              COALESCE(SUM(opc."commissionVnd") FILTER (
                WHERE opc.status NOT IN ('reversed', 'unpaid')
              ), 0) AS "commissionVnd"
       FROM coupon c
       JOIN "order" o
         ON o."couponCode" = c.code
        AND o."deletedAt" IS NULL
        AND o."createdAt" >= now() - INTERVAL '30 days'
       LEFT JOIN order_partner_commission opc ON opc."orderId" = o.id
       WHERE c."partnerId" = $1
       GROUP BY c.code
       ORDER BY orders DESC`,
      [partnerId],
    );

    return {
      partnerType: partner.partnerType,
      links: (linkRows as Record<string, any>[]).map((r) => {
        const orders = Number(r.orders ?? 0);
        const refundedOrders = Number(r.refundedOrders ?? 0);
        return {
          id: Number(r.id),
          code: String(r.code),
          label: r.label ?? null,
          clicks: Number(r.clicks ?? 0),
          orders,
          commissionVnd: Number(r.commissionVnd ?? 0),
          refundedOrders,
          refundRatePercent: rate(refundedOrders, orders + refundedOrders),
        };
      }),
      coupons: (couponRows as Record<string, any>[]).map((r) => {
        const orders = Number(r.orders ?? 0);
        const refundedOrders = Number(r.refundedOrders ?? 0);
        return {
          code: String(r.code),
          orders,
          commissionVnd: Number(r.commissionVnd ?? 0),
          refundedOrders,
          refundRatePercent: rate(refundedOrders, orders + refundedOrders),
        };
      }),
      distribution: null,
    };
  }

  /**
   * The figures on the admin's partner page, over a period the admin picks
   * (doitac-1410 #004).
   *
   * Each side shows what that partner sees on their own dashboard, read by the
   * very same queries, so the admin and the partner can never be looking at
   * two different numbers for one month. A marketing partner's view adds the
   * refunded orders and their share, which the partner's own dashboard leaves
   * out. A distribution partner who also runs the marketing programme gets both.
   */
  async adminPartnerStats(
    partnerId: number,
    range: { from?: string; to?: string } = {},
  ) {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const isDistribution = partner.partnerType === PartnerTypeEnum.DISTRIBUTION;
    const runsProgramme = !isDistribution || Boolean(partner.canAffiliate);

    let marketing: Record<string, unknown> | null = null;
    if (runsProgramme) {
      const summary = await this.getMySummary(partnerId, range);
      const { from, to } = resolveSummaryRange(range);
      const [refunds] = await this.dataSource.query(
        `SELECT COUNT(*) AS "refundedOrders"
         FROM "order" o
         WHERE o."attributedPartnerId" = $1
           AND o."deletedAt" IS NULL
           AND o."orderType" <> '${TOPUP_ORDER_TYPE}'
           AND o.status = 'refunded'
           AND o."createdAt" >= $2 AND o."createdAt" < $3`,
        [partnerId, from, to],
      );
      const orders = Number(summary.performance.orders ?? 0);
      const refundedOrders = Number(refunds?.refundedOrders ?? 0);
      const all = orders + refundedOrders;
      marketing = {
        ...summary,
        refundedOrders,
        refundRatePercent:
          all > 0 ? Math.round((refundedOrders / all) * 1000) / 10 : 0,
      };
    }

    const distribution = isDistribution
      ? await this.getMyDistributionSummary(partnerId, range)
      : null;

    return {
      partnerType: partner.partnerType,
      wallet: await this.getWalletSummaryForPartner(partnerId),
      marketing,
      distribution,
    };
  }

  /**
   * Create a marketing link on a partner's behalf (#061).
   *
   * "Admin có quyền tạo link tiếp thị/mã tiếp thị giúp đối tác mà không bị giới
   * hạn gì cả" — usually for a VIP who wants a memorable code and should not
   * have to ask twice. The partner's own limits do not apply; what the admin
   * types is what they get.
   */
  async adminCreateLinkForPartner(
    partnerId: number,
    dto: CreatePartnerLinkDto,
    adminId: number | null = null,
  ) {
    const partner = await this.getPartnerOrThrowById(partnerId);
    // As typed, from 2 characters, "-", "_" and "." allowed (doitac-3010
    // #015). A deleted link keeps its name for ever: the check used to skip
    // deleted links, and the database then refused the save in English.
    const code = dto.code?.trim() || this.generateLinkCode();

    const taken = await this.linkRepository.findOne({
      where: { code: sameLinkCode(code) },
      withDeleted: true,
    });
    if (taken) {
      throw new BadRequestException(
        `Link tiếp thị "${taken.code}" đã tồn tại trên hệ thống và đang ở trạng thái "${linkStatusText(taken)}" nên không được phép tạo mới. Tên link đã dùng được giữ chỗ vĩnh viễn, vui lòng chọn tên khác.`,
      );
    }

    const link = await this.linkRepository.save(
      this.linkRepository.create({
        partnerId: partner.id,
        code,
        label: dto.label ?? null,
        targetPath: dto.targetPath ?? null,
        status: PartnerLinkStatusEnum.ACTIVE,
      }),
    );
    // "Tạo bởi Admin" in the list and the partner's history (doitac-1410 #053).
    await this.logLinkEvent(link, 'created', 'admin', adminId, {
      label: link.label,
      targetPath: link.targetPath ?? null,
    });
    return link;
  }

  /**
   * The partner list as a spreadsheet (#062).
   *
   * Same filters as the screen, because an admin exports what they are looking
   * at: filtering to "đang tạm khoá, hạng Vàng" and then getting the whole
   * programme in the file would be a trap. The columns are the ones the list
   * shows plus the contract lines, which is what the file is usually opened for.
   */
  async adminExportPartnersToExcel(query: QueryPartnerDto): Promise<Buffer> {
    // Everything that matches, not one page of it — an export of page 1 is
    // rarely what anybody wanted. `adminList` caps a page at 50, so the pages
    // are walked; the ceiling is there so one filter-less export cannot pull
    // the whole table into memory.
    const MAX_ROWS = 5_000;
    const PAGE_SIZE = 50;
    const rows: AdminPartnerListRow[] = [];
    for (let page = 1; rows.length < MAX_ROWS; page += 1) {
      const { data } = await this.adminList({
        ...query,
        page,
        limit: PAGE_SIZE,
      });
      rows.push(...(data as AdminPartnerListRow[]));
      if (data.length < PAGE_SIZE) break;
    }

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'esim.vn';
    workbook.created = new Date();

    const sheet = workbook.addWorksheet('Danh sách đối tác');
    sheet.columns = [
      { header: 'ID', key: 'id', width: 8 },
      { header: 'Tên đối tác', key: 'name', width: 28 },
      { header: 'Email', key: 'email', width: 28 },
      { header: 'Số điện thoại', key: 'phone', width: 16 },
      { header: 'Loại đối tác', key: 'type', width: 18 },
      { header: 'Pháp nhân', key: 'legal', width: 12 },
      { header: 'Công ty', key: 'company', width: 26 },
      { header: 'Mã số thuế', key: 'taxCode', width: 16 },
      { header: 'Kênh bán', key: 'channel', width: 30 },
      { header: 'Hạng', key: 'tier', width: 12 },
      { header: 'Trạng thái', key: 'status', width: 18 },
      { header: 'Doanh thu 30 ngày (VND)', key: 'revenue30d', width: 22 },
      { header: 'Số dư ví (VND)', key: 'wallet', width: 18 },
      { header: 'Khả dụng (VND)', key: 'available', width: 18 },
      { header: 'Tổng đơn', key: 'orders', width: 12 },
      { header: 'Tỷ lệ hoàn (%)', key: 'refundRate', width: 14 },
      { header: 'Đăng nhập gần nhất', key: 'lastLogin', width: 20 },
      { header: 'Ngày đăng ký', key: 'createdAt', width: 16 },
      { header: 'Thông tin hợp đồng', key: 'contract', width: 40 },
      { header: 'Ghi chú của quản trị viên', key: 'adminNote', width: 40 },
    ];
    sheet.getRow(1).font = { bold: true };

    const TYPE_LABEL: Record<string, string> = {
      kol: 'Đối tác tiếp thị',
      distribution: 'Đối tác phân phối',
    };
    const STATUS_LABEL: Record<string, string> = {
      pending: 'Chờ duyệt',
      active: 'Đang hoạt động',
      hold: 'Tạm khoá',
      disabled: 'Đã khoá',
      rejected: 'Bị từ chối',
    };
    const asDate = (value: Date | string | null | undefined) =>
      value ? new Date(value).toLocaleString('vi-VN') : '';

    for (const row of rows) {
      sheet.addRow({
        id: row.id,
        name: row.companyName || row.contactName,
        email: row.contactEmail,
        phone: row.contactPhone,
        type: TYPE_LABEL[row.partnerType] ?? row.partnerType,
        legal: row.legalType === 'company' ? 'Công ty' : 'Cá nhân',
        company: row.companyName ?? '',
        taxCode: row.taxCode ?? '',
        channel: Object.entries(row.channelInfo ?? {})
          .map(([key, value]) => `${key}: ${String(value)}`)
          .join(' · '),
        tier: row.tierCode ?? '',
        status: STATUS_LABEL[row.status] ?? row.status,
        revenue30d: Number(row.revenue30dVnd ?? 0),
        wallet: Number(row.walletBalanceVnd ?? 0),
        available: Number(row.availableBalanceVnd ?? 0),
        orders: Number(row.totalOrders ?? 0),
        refundRate: Number(row.refundRatePercent ?? 0),
        lastLogin: asDate(row.lastLoginAt),
        createdAt: asDate(row.createdAt),
        // One cell, one line per contract detail: the file is read by a person,
        // not parsed.
        contract: (row.contractInfo ?? [])
          .map((line) => `${line.label}: ${line.value}`)
          .join('\n'),
        adminNote: row.adminNote ?? '',
      });
    }

    for (const key of ['revenue30d', 'wallet', 'available']) {
      sheet.getColumn(key).numFmt = '#,##0';
    }
    sheet.getColumn('contract').alignment = { wrapText: true, vertical: 'top' };

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  /**
   * The five figures at the head of "Hoa hồng & Đối soát" (#063).
   *
   * They are five different stages of the same money, and the partner count
   * beside each is what turns a total into something an admin can act on:
   * 40 triệu owed to two partners is a different afternoon from 40 triệu owed
   * to two hundred.
   *
   * - Chờ xác nhận: inside the 24-hour hold after the order (#019).
   * - Đã duyệt, chờ chi: credited to the wallet, not yet withdrawn.
   * - Đang yêu cầu thanh toán: the partner has asked for it.
   * - Đã chi trả tháng này: actually paid out, this calendar month.
   * - Điều chỉnh/hoàn: taken back after a refund, a cancellation or a breach.
   */
  async adminCommissionSummary(): Promise<{
    pendingConfirmation: { totalVnd: number; partners: number };
    approvedAwaitingPayout: { totalVnd: number; partners: number };
    payoutRequested: { totalVnd: number; partners: number };
    paidThisMonth: { totalVnd: number; partners: number };
    reversed: { totalVnd: number; partners: number };
  }> {
    const [commissions] = await this.dataSource.query(
      `SELECT
         COALESCE(SUM("commissionVnd") FILTER (WHERE status = $1), 0) AS "pendingVnd",
         COUNT(DISTINCT "partnerId") FILTER (WHERE status = $1) AS "pendingPartners",
         COALESCE(SUM("commissionVnd") FILTER (WHERE status = $2), 0) AS "creditedVnd",
         COUNT(DISTINCT "partnerId") FILTER (WHERE status = $2) AS "creditedPartners",
         -- Taken back after the fact: a refund, a cancellation or a breach.
         COALESCE(SUM("reversedCommissionVnd"), 0) AS "reversedVnd",
         COUNT(DISTINCT "partnerId") FILTER (
           WHERE COALESCE("reversedCommissionVnd", 0) > 0
         ) AS "reversedPartners"
       FROM order_partner_commission`,
      [
        OrderPartnerCommissionStatusEnum.PENDING,
        OrderPartnerCommissionStatusEnum.CREDITED,
      ],
    );

    const [payouts] = await this.dataSource.query(
      `SELECT
         COALESCE(SUM("amountVnd") FILTER (WHERE status = $1), 0) AS "requestedVnd",
         COUNT(DISTINCT "partnerId") FILTER (WHERE status = $1) AS "requestedPartners",
         COALESCE(SUM("amountVnd") FILTER (
           WHERE status = $2 AND "processedAt" >= ${VN_MONTH_START_SQL}
         ), 0) AS "paidVnd",
         COUNT(DISTINCT "partnerId") FILTER (
           WHERE status = $2 AND "processedAt" >= ${VN_MONTH_START_SQL}
         ) AS "paidPartners"
       FROM partner_payout`,
      [PartnerPayoutStatusEnum.PENDING, PartnerPayoutStatusEnum.PAID],
    );

    const n = (v: unknown) => Number(v ?? 0);
    return {
      pendingConfirmation: {
        totalVnd: n(commissions?.pendingVnd),
        partners: n(commissions?.pendingPartners),
      },
      approvedAwaitingPayout: {
        totalVnd: n(commissions?.creditedVnd),
        partners: n(commissions?.creditedPartners),
      },
      payoutRequested: {
        totalVnd: n(payouts?.requestedVnd),
        partners: n(payouts?.requestedPartners),
      },
      paidThisMonth: {
        totalVnd: n(payouts?.paidVnd),
        partners: n(payouts?.paidPartners),
      },
      reversed: {
        totalVnd: n(commissions?.reversedVnd),
        partners: n(commissions?.reversedPartners),
      },
    };
  }

  /**
   * "Đơn hàng đối tác" for the admin (#071).
   *
   * Deliberately the same read models the partners see on their own screens —
   * `getMyOrders` for marketing, `getMyPurchases` for distribution — with the
   * partner filter opened up. Rebuilding the queries here would let the admin's
   * figures drift from the partner's, and a partner disputing a number needs
   * both screens to agree.
   */
  async adminListPartnerOrders(query: AdminPartnerOrderQuery) {
    const partnerId = Number(query.partnerId) || null;
    // The file takes every matching order, the screen one page (#058).
    const limit = query.unbounded
      ? 5000
      : // Up to 1000, paged on the screen (doitac-3010 #039).
        Math.min(Math.max(Number(query.limit) || 50, 1), 1000);

    if (query.partnerType === PartnerTypeEnum.DISTRIBUTION) {
      return this.getMyPurchases(partnerId, {
        search: query.search,
        status: query.status,
        limit,
        unbounded: query.unbounded,
        // doitac-1410 #058: the partner's own filters, for the admin too.
        planName: query.planName,
        iccid: query.iccid,
        email: query.email,
        orderType: query.orderType,
        from: query.from,
        to: query.to,
      });
    }

    // From–to in Vietnamese days, as on every other partner screen.
    const range =
      query.from || query.to
        ? resolveSummaryRange({
            from: query.from || query.to,
            to: query.to || query.from,
          })
        : null;
    return this.getMyOrders(partnerId, limit, {
      search: query.search,
      status: query.status,
      from: range?.from,
      to: range?.to,
      planName: query.planName,
      iccid: query.iccid,
      email: query.email,
      source: query.source,
    });
  }

  /**
   * "Xem chi tiết" of a partner order for the admin (doitac-1410 #058): the
   * very screen the partner reads — the attributed order for a marketing
   * partner, the purchase for a distribution one — plus who the partner is.
   */
  async adminGetPartnerOrderDetail(orderNumber: string, partnerType?: string) {
    const code = String(orderNumber ?? '')
      .trim()
      .replace(/^#+\s*/, '');
    if (partnerType === PartnerTypeEnum.DISTRIBUTION) {
      const [row] = await this.dataSource.query(
        `SELECT pa.id FROM "order" o
           JOIN partner pa ON pa."userId" = o."userId"
            AND pa."deletedAt" IS NULL
            AND pa."partnerType" = '${PartnerTypeEnum.DISTRIBUTION}'
          WHERE o."orderNumber" = $1 AND o."deletedAt" IS NULL`,
        [code],
      );
      if (!row) throw new NotFoundException('Không tìm thấy đơn hàng.');
      const partner = await this.getPartnerOrThrowById(Number(row.id));
      return {
        partner: this.partnerBadge(partner),
        ...(await this.getMyPurchaseDetail(partner.id, code)),
      };
    }
    const [row] = await this.dataSource.query(
      `SELECT "attributedPartnerId" AS id FROM "order"
        WHERE "orderNumber" = $1 AND "deletedAt" IS NULL`,
      [code],
    );
    if (!row?.id) throw new NotFoundException('Không tìm thấy đơn hàng.');
    const partner = await this.getPartnerOrThrowById(Number(row.id));
    return {
      partner: this.partnerBadge(partner),
      ...(await this.getMyOrderDetail(partner.id, code)),
    };
  }

  private partnerBadge(partner: PartnerEntity) {
    return {
      id: partner.id,
      name:
        (partner.legalType === 'company' && partner.companyName) ||
        partner.contactName ||
        `Đối tác #${partner.id}`,
      contactName: partner.contactName ?? null,
      email: partner.contactEmail ?? null,
    };
  }

  /**
   * "Hoàn tiền" on a distribution partner's order (doitac-1410 #058): the
   * admin picks eSIMs (or whole products) and their agent price goes back to
   * the partner's wallet — the partner paid from the wallet, so that is where
   * the money returns, never the customer eXU wallet the order screen uses.
   *
   * One wallet entry per eSIM, keyed by its ICCID, so a double click or a
   * retry cannot pay twice; a pending fault report on the same eSIM is closed
   * with it so it cannot be approved into a second refund.
   */
  async adminRefundPartnerPurchase(
    orderNumber: string,
    input: { iccids?: string[]; itemIds?: number[]; reason: string },
    adminId: number,
  ): Promise<{
    refundedVnd: number;
    esims: string[];
    topups?: { orderNumber: string; amountVnd: number; iccid: string }[];
    warnings?: string[];
  }> {
    const reason = String(input.reason ?? '').trim();
    if (reason.length < 5) {
      throw new BadRequestException(
        'Vui lòng nhập lý do hoàn tiền (ít nhất 5 ký tự).',
      );
    }
    const code = String(orderNumber ?? '')
      .trim()
      .replace(/^#+\s*/, '');
    const [order] = await this.dataSource.query(
      `SELECT o.id, o."orderNumber", o."orderType", o.status, pa.id AS "partnerId",
              (SELECT COALESCE(-SUM(t."amountVnd"), 0)::bigint
                 FROM partner_wallet_transaction t
                WHERE t."orderId" = o.id
                  AND t.type IN ('${PartnerWalletTransactionTypeEnum.ORDER_PURCHASE}',
                                 '${PartnerWalletTransactionTypeEnum.ORDER_PURCHASE_REVERSAL}')
              ) AS "remainingVnd"
         FROM "order" o
         JOIN partner pa ON pa."userId" = o."userId"
          AND pa."deletedAt" IS NULL
          AND pa."partnerType" = '${PartnerTypeEnum.DISTRIBUTION}'
        WHERE o."orderNumber" = $1 AND o."deletedAt" IS NULL`,
      [code],
    );
    if (!order) throw new NotFoundException('Không tìm thấy đơn hàng.');
    let remaining = Number(order.remainingVnd ?? 0);
    if (order.status === 'refunded' || remaining <= 0) {
      throw new BadRequestException('Đơn hàng này đã được hoàn tiền hết.');
    }

    const credit = async (amountVnd: number, suffix: string, what: string) => {
      const amount = Math.min(Math.round(amountVnd), remaining);
      if (amount <= 0) return 0;
      await this.refundWalletForPurchase(Number(order.partnerId), {
        orderId: Number(order.id),
        orderNumber: order.orderNumber,
        amountVnd: amount,
        suffix,
        reason: `Hoàn tiền ${what} — đơn ${order.orderNumber}: ${reason}`,
        createdByAdminId: adminId,
      });
      remaining -= amount;
      return amount;
    };

    // A topup has no eSIM of its own: what is left of it goes back whole.
    if (order.orderType === 'TOPUP') {
      const refundedVnd = await credit(remaining, 'admin-topup', 'topup');
      await this.dataSource.query(
        `UPDATE "order" SET status = 'refunded' WHERE id = $1`,
        [order.id],
      );
      return { refundedVnd, esims: [] };
    }

    const itemIds = (input.itemIds ?? []).map(Number).filter((n) => n > 0);
    const iccids = (input.iccids ?? [])
      .map((v) => String(v).trim())
      .filter(Boolean);
    if (!itemIds.length && !iccids.length) {
      throw new BadRequestException(
        'Chọn ít nhất một sản phẩm hoặc một eSIM để hoàn tiền.',
      );
    }
    const picked: Record<string, any>[] = await this.dataSource.query(
      `SELECT e.iccid, oi.id AS "itemId", oi."vndPrice"
         FROM esim e
         JOIN order_item oi ON oi.id = e."orderItemId"
        WHERE oi."orderId" = $1
          AND e."deletedAt" IS NULL
          AND COALESCE(e.status, '') <> 'refunded'
          AND (e.iccid = ANY($2::text[]) OR oi.id = ANY($3::int[]))
        ORDER BY e.id`,
      [order.id, iccids, itemIds],
    );
    // A product line that never got its eSIMs is refunded by the line.
    const bare: Record<string, any>[] = itemIds.length
      ? await this.dataSource.query(
          `SELECT oi.id, oi."vndPrice", oi.quantity FROM order_item oi
            WHERE oi."orderId" = $1 AND oi.id = ANY($2::int[])
              AND NOT EXISTS (SELECT 1 FROM esim e WHERE e."orderItemId" = oi.id)`,
          [order.id, itemIds],
        )
      : [];
    if (!picked.length && !bare.length) {
      throw new BadRequestException('Các eSIM đã chọn đều đã được hoàn tiền.');
    }

    let refundedVnd = 0;
    const done: string[] = [];
    for (const esim of picked) {
      const amount = await credit(
        Number(esim.vndPrice ?? 0),
        `admin-${esim.iccid}`,
        `eSIM ${esim.iccid}`,
      );
      refundedVnd += amount;
      done.push(String(esim.iccid));
      await this.dataSource.query(
        `UPDATE esim SET status = 'refunded' WHERE iccid = $1`,
        [esim.iccid],
      );
      await this.dataSource.query(
        `UPDATE partner_esim_fault_report
            SET status = '${PartnerEsimFaultStatusEnum.APPROVED}', "refundVnd" = $2,
                "reviewedByAdminId" = $3, "reviewedAt" = now(),
                "adminNote" = 'Đã hoàn tiền tại Đơn hàng đối tác'
          WHERE iccid = $1 AND status = '${PartnerEsimFaultStatusEnum.PENDING}'`,
        [esim.iccid, amount, adminId],
      );
    }
    for (const line of bare) {
      refundedVnd += await credit(
        Number(line.vndPrice ?? 0) * Number(line.quantity ?? 1),
        `admin-item-${line.id}`,
        'sản phẩm chưa cấp eSIM',
      );
    }
    await this.dataSource.query(
      `UPDATE "order" o SET status = 'refunded'
        WHERE o.id = $1
          AND EXISTS (SELECT 1 FROM esim e JOIN order_item oi ON oi.id = e."orderItemId"
                       WHERE oi."orderId" = o.id)
          AND NOT EXISTS (SELECT 1 FROM esim e JOIN order_item oi ON oi.id = e."orderItemId"
                           WHERE oi."orderId" = o.id AND e.status <> 'refunded')`,
      [order.id],
    );
    // Their topups follow them back (doitac-0911 #002).
    const linked = await this.refundPartnerTopupsOfIccids(done, {
      sourceOrderNumber: order.orderNumber,
      reason,
      adminId,
    });
    return {
      refundedVnd,
      esims: done,
      topups: linked.refunded,
      warnings: linked.warnings,
    };
  }

  /** The names for the "lọc theo đối tác" select box (#071). */
  async adminPartnerOptions(
    partnerType?: string,
  ): Promise<{ id: number; name: string; email: string | null }[]> {
    // A company by its own name (doitac-1410 #058).
    const rows = await this.dataSource.query(
      `SELECT id,
              CASE WHEN "legalType" = 'company' AND "companyName" IS NOT NULL
                   THEN "companyName" ELSE "contactName" END AS name,
              "contactEmail" AS email
       FROM partner
       WHERE "deletedAt" IS NULL
         AND ($1::text IS NULL OR "partnerType" = $1)
       ORDER BY name ASC NULLS LAST
       LIMIT 1000`,
      [partnerType || null],
    );

    return (rows as Record<string, any>[]).map((row) => ({
      id: Number(row.id),
      name: row.name ?? `Đối tác #${row.id}`,
      email: row.email ?? null,
    }));
  }

  /** The admin's partner-order list as a spreadsheet (#071). */
  async adminExportPartnerOrdersToExcel(
    query: AdminPartnerOrderQuery,
  ): Promise<Buffer> {
    const distribution = query.partnerType === PartnerTypeEnum.DISTRIBUTION;
    const rows = (await this.adminListPartnerOrders({
      ...query,
      unbounded: true,
    })) as Record<string, any>[];

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'esim.vn';
    workbook.created = new Date();

    const sheet = workbook.addWorksheet(
      distribution ? 'Don phan phoi' : 'Don tiep thi',
    );

    // The columns follow the table on screen, which differs by partner type:
    // a marketing order earns commission, a distribution order is a purchase.
    sheet.columns = distribution
      ? [
          { header: 'Mã đơn hàng', key: 'orderNumber', width: 28 },
          { header: 'Mã ID đối tác', key: 'partnerId', width: 14 },
          { header: 'Đối tác', key: 'partnerName', width: 26 },
          { header: 'Sản phẩm', key: 'products', width: 40 },
          { header: 'Loại đơn', key: 'orderType', width: 12 },
          { header: 'Email nhận eSIM', key: 'deliveryEmail', width: 28 },
          { header: 'Giá niêm yết (VND)', key: 'listVnd', width: 20 },
          { header: 'Đã thanh toán (VND)', key: 'paidVnd', width: 20 },
          { header: 'Hoàn tiền (VND)', key: 'refundedVnd', width: 18 },
          { header: 'Số lượng eSIM', key: 'esimCount', width: 14 },
          { header: 'Trạng thái', key: 'status', width: 16 },
          { header: 'Ngày đặt hàng', key: 'createdAt', width: 20 },
        ]
      : [
          { header: 'Mã đơn hàng', key: 'orderNumber', width: 28 },
          { header: 'Mã ID đối tác', key: 'partnerId', width: 14 },
          { header: 'Đối tác', key: 'partnerName', width: 26 },
          { header: 'Sản phẩm', key: 'products', width: 40 },
          { header: 'Doanh thu (VND)', key: 'revenue', width: 20 },
          { header: 'Nguồn ghi nhận', key: 'source', width: 24 },
          { header: 'Khách hàng', key: 'customer', width: 16 },
          { header: 'Số lượng eSIM', key: 'esimCount', width: 14 },
          { header: 'Mức % hoa hồng', key: 'commissionPercent', width: 16 },
          { header: 'Tiền hoa hồng (VND)', key: 'commission', width: 20 },
          { header: 'Trạng thái', key: 'status', width: 18 },
          { header: 'Ngày đặt hàng', key: 'createdAt', width: 20 },
        ];
    sheet.getRow(1).font = { bold: true };

    for (const row of rows) {
      const products = (row.items ?? [])
        .map(
          (item: Record<string, any>) =>
            `${item.planName ?? '—'} x${item.quantity ?? 0}`,
        )
        .join(', ');

      sheet.addRow(
        distribution
          ? {
              orderNumber: row.orderNumber,
              partnerId: row.partnerId,
              partnerName: row.partnerName ?? '',
              products:
                row.orderType === 'TOPUP' && row.topupPackageName
                  ? `Topup ${row.topupPackageName}`
                  : products,
              orderType: row.orderType === 'TOPUP' ? 'Nạp topup' : 'Mua eSIM',
              deliveryEmail: row.deliveryEmail ?? '',
              listVnd: row.listVnd,
              paidVnd: row.paidVnd,
              refundedVnd: row.refundedVnd,
              esimCount: row.esimCount,
              status: row.status,
              createdAt: row.createdAt,
            }
          : {
              orderNumber: row.orderNumber,
              partnerId: row.partnerId,
              partnerName: row.partnerName ?? '',
              products,
              revenue: row.vndPrice,
              source: row.linkCode
                ? `Link ${row.linkCode}`
                : row.couponCode
                  ? couponSourceLabel(row.couponCode, row, 'Mã ')
                  : '—',
              customer: row.customerType === 'new' ? 'Khách mới' : 'Khách cũ',
              esimCount: row.esimCount,
              commissionPercent: row.commissionPercent ?? '',
              commission: row.commissionVnd ?? 0,
              status: row.status,
              createdAt: row.createdAt,
            },
      );
    }

    for (const key of distribution
      ? ['listVnd', 'paidVnd', 'refundedVnd']
      : ['revenue', 'commission']) {
      sheet.getColumn(key).numFmt = '#,##0';
    }
    sheet.getColumn('createdAt').numFmt = 'dd/mm/yyyy hh:mm';

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  /**
   * The four figures at the head of "Tài chính" (#067).
   *
   * Two kinds of money sit on this page and they point opposite ways: what is
   * owed out to marketing partners, and what distribution partners have paid
   * in and not yet spent. Both belong here because both are the finance team's
   * exposure on the partner channel.
   *
   * "Lũy kế" is deliberately every payout ever made, not a rolling window —
   * it is the number an accountant reconciles against the bank statement.
   */
  async adminPayoutSummary(): Promise<{
    payoutRequested: { totalVnd: number; partners: number; requests: number };
    paidThisMonth: { totalVnd: number; partners: number };
    paidAllTime: { totalVnd: number; partners: number };
    distributionDeposit: { totalVnd: number; partners: number };
    depositRequested: { totalVnd: number; partners: number; requests: number };
  }> {
    const [payouts] = await this.dataSource.query(
      `SELECT
         COALESCE(SUM("amountVnd") FILTER (WHERE status = $1), 0) AS "requestedVnd",
         COUNT(DISTINCT "partnerId") FILTER (WHERE status = $1) AS "requestedPartners",
         COUNT(*) FILTER (WHERE status = $1) AS "requestedCount",
         COALESCE(SUM("amountVnd") FILTER (
           WHERE status = $2 AND "processedAt" >= ${VN_MONTH_START_SQL}
         ), 0) AS "paidMonthVnd",
         COUNT(DISTINCT "partnerId") FILTER (
           WHERE status = $2 AND "processedAt" >= ${VN_MONTH_START_SQL}
         ) AS "paidMonthPartners",
         COALESCE(SUM("amountVnd") FILTER (WHERE status = $2), 0) AS "paidAllVnd",
         COUNT(DISTINCT "partnerId") FILTER (WHERE status = $2) AS "paidAllPartners"
       FROM partner_payout`,
      [PartnerPayoutStatusEnum.PENDING, PartnerPayoutStatusEnum.PAID],
    );

    // Money the distribution partners have put in and not yet spent. A partner
    // with no wallet row has put nothing in, which is a zero rather than a
    // missing row, so the count comes off partner and the sum off the join.
    const [deposits] = await this.dataSource.query(
      `SELECT COALESCE(SUM(w."balanceVnd"), 0) AS "totalVnd",
              COUNT(*) AS partners
       FROM partner p
       LEFT JOIN partner_wallet w ON w."partnerId" = p.id
       WHERE p."deletedAt" IS NULL AND p."partnerType" = $1`,
      [PartnerTypeEnum.DISTRIBUTION],
    );

    // "Đang yêu cầu ký quỹ" (vande #067): deposits waiting on an admin —
    // mostly companies paying by their own bank transfer, confirmed by hand.
    const [requested] = await this.dataSource.query(
      `SELECT COALESCE(SUM("amountVnd"), 0) AS "totalVnd",
              COUNT(DISTINCT "partnerId") AS partners,
              COUNT(*) AS requests
         FROM partner_deposit_request
        WHERE status = $1`,
      [PartnerDepositRequestStatusEnum.PENDING],
    );

    const n = (v: unknown) => Number(v ?? 0);
    return {
      payoutRequested: {
        totalVnd: n(payouts?.requestedVnd),
        partners: n(payouts?.requestedPartners),
        requests: n(payouts?.requestedCount),
      },
      paidThisMonth: {
        totalVnd: n(payouts?.paidMonthVnd),
        partners: n(payouts?.paidMonthPartners),
      },
      paidAllTime: {
        totalVnd: n(payouts?.paidAllVnd),
        partners: n(payouts?.paidAllPartners),
      },
      distributionDeposit: {
        totalVnd: n(deposits?.totalVnd),
        partners: n(deposits?.partners),
      },
      depositRequested: {
        totalVnd: n(requested?.totalVnd),
        partners: n(requested?.partners),
        requests: n(requested?.requests),
      },
    };
  }

  /**
   * The reconciliation list: one row per partner for one period (#065).
   *
   * The commission list is a row per order, which is the wrong grain for a
   * monthly sign-off — an admin approves "tháng 9 của đối tác A", not four
   * hundred commissions one at a time.
   *
   * Everything except the status and the note is worked out from the
   * commissions each time. Storing a copy would go stale the first time an
   * order was refunded, and a statement that disagrees with the orders behind
   * it is worse than no statement.
   */
  async adminListReconciliations(query: {
    period?: string;
    search?: string;
    status?: string;
  }): Promise<{
    period: string;
    rows: {
      partnerId: number;
      contactName: string | null;
      /** A company by its own name (doitac-1410 #056). */
      partnerName: string | null;
      contactEmail: string | null;
      /** Ticked "Gửi email đối soát" (doitac-0911 #008). */
      sendReconciliationEmail: boolean;
      validOrders: number;
      esimsSold: number;
      viaCouponPercent: number;
      /** "Tỷ lệ khách hàng mới" (doitac-0911 #007). */
      newCustomerPercent: number;
      /** "Tỷ lệ đơn hoàn tiền" (doitac-0911 #007). */
      refundPercent: number;
      revenueVnd: number;
      commissionVnd: number;
      status: string;
      note: string | null;
    }[];
  }> {
    // The current month and its bounds in Vietnam, not on the server's UTC
    // clock (doitac-1410 #056).
    const period = /^\d{4}-\d{2}$/.test(query.period ?? '')
      ? (query.period as string)
      : new Date()
          .toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' })
          .slice(0, 7);
    const { from: start, to: end } = reconciliationPeriodRange(period);
    // An order on the statement: its commission still stands and the order
    // is settled (doitac-0911 #004).
    const VALID = `c.status = 'credited' AND o.status = ANY($6)`;

    const search = query.search?.trim() || null;
    const asId = Number((query.search ?? '').trim().replace(/^#/, ''));
    const searchId = Number.isInteger(asId) && asId > 0 ? asId : null;

    const rows = await this.dataSource.query(
      `SELECT p.id AS "partnerId",
              p."contactName",
              CASE WHEN p."legalType" = 'company' AND p."companyName" IS NOT NULL
                   THEN p."companyName" ELSE p."contactName" END AS "partnerName",
              p."contactEmail",
              p."sendReconciliationEmail",
              agg."validOrders",
              agg."esimsSold",
              agg."viaCouponOrders",
              agg."newCustomerOrders",
              agg."approvedOrders",
              agg."refundedOrders",
              agg."revenueVnd",
              agg."commissionVnd",
              r.status AS "storedStatus",
              r.note
       FROM partner p
       JOIN LATERAL (
         -- One row per order inside here, so an order with five lines still
         -- counts once and its value is not multiplied by five.
         SELECT COUNT(*) FILTER (WHERE ${VALID}) AS "validOrders",
                COALESCE(SUM(items.qty) FILTER (WHERE ${VALID}), 0) AS "esimsSold",
                COUNT(*) FILTER (
                  WHERE ${VALID} AND o."couponCode" IS NOT NULL
                ) AS "viaCouponOrders",
                -- First order of this customer through this partner, the
                -- rule of "Khách mới" on the orders page (doitac-0911 #007).
                COUNT(*) FILTER (
                  WHERE ${VALID}
                    AND NOT EXISTS (
                      SELECT 1 FROM "order" prev
                       WHERE prev."userId" = o."userId"
                         AND prev."attributedPartnerId" = o."attributedPartnerId"
                         AND prev.id <> o.id
                         AND prev."deletedAt" IS NULL
                         AND prev.status IN ('paid', 'completed')
                         AND prev."createdAt" < o."createdAt")
                ) AS "newCustomerOrders",
                -- Of every order approved in the month, those the customer
                -- got money back on, in part or in full (doitac-0911 #007).
                COUNT(*) AS "approvedOrders",
                COUNT(*) FILTER (
                  WHERE c.status = 'reversed'
                     OR COALESCE(o."refundedAmountVnd", 0) > 0
                ) AS "refundedOrders",
                COALESCE(SUM(${ORDER_REVENUE_SQL}) FILTER (
                  WHERE ${VALID}
                ), 0) AS "revenueVnd",
                COALESCE(SUM(c."commissionVnd") FILTER (
                  WHERE c.status = 'credited'
                ), 0) AS "commissionVnd"
         FROM order_partner_commission c
         JOIN "order" o
           ON o.id = c."orderId"
          AND o."deletedAt" IS NULL
          -- Approved in the month, not placed in it (doitac-0911 #004).
          AND ${approvedInPeriodSql('$1', '$2')}
         LEFT JOIN LATERAL (
           SELECT COALESCE(SUM(oi.quantity), 0) AS qty
           FROM order_item oi WHERE oi."orderId" = o.id
         ) items ON TRUE
         WHERE c."partnerId" = p.id
       ) agg ON TRUE
       LEFT JOIN partner_reconciliation r
         ON r."partnerId" = p.id AND r.period = $3
       WHERE p."deletedAt" IS NULL
         AND agg."validOrders" > 0
         AND ($4::text IS NULL
              OR p."contactName" ILIKE '%' || $4 || '%'
              OR p."companyName" ILIKE '%' || $4 || '%'
              OR p."contactEmail" ILIKE '%' || $4 || '%'
              OR p."contactPhone" ILIKE '%' || $4 || '%'
              OR ($5::int IS NOT NULL AND p.id = $5))
       ORDER BY agg."commissionVnd" DESC`,
      [start, end, period, search, searchId, SETTLED_ORDER_STATUS_LIST],
    );

    const wanted = query.status && query.status !== 'all' ? query.status : null;

    return {
      period,
      rows: (rows as Record<string, any>[])
        .map((row) => {
          const validOrders = Number(row.validOrders ?? 0);
          const viaCoupon = Number(row.viaCouponOrders ?? 0);
          return {
            partnerId: Number(row.partnerId),
            contactName: row.contactName ?? null,
            partnerName: row.partnerName ?? row.contactName ?? null,
            contactEmail: row.contactEmail ?? null,
            sendReconciliationEmail: Boolean(row.sendReconciliationEmail),
            validOrders,
            esimsSold: Number(row.esimsSold ?? 0),
            // Share of the completed orders that arrived through a code.
            viaCouponPercent:
              validOrders > 0
                ? Math.round((viaCoupon / validOrders) * 1000) / 10
                : 0,
            newCustomerPercent: percentOf(
              Number(row.newCustomerOrders ?? 0),
              validOrders,
            ),
            refundPercent: percentOf(
              Number(row.refundedOrders ?? 0),
              Number(row.approvedOrders ?? 0),
            ),
            revenueVnd: Number(row.revenueVnd ?? 0),
            commissionVnd: Number(row.commissionVnd ?? 0),
            // No row yet means nobody has looked at this month.
            status: row.storedStatus ?? 'pending',
            note: row.note ?? null,
          };
        })
        .filter((row) => !wanted || row.status === wanted),
    };
  }

  /**
   * Sign off (or hold) one or more statements (#065).
   *
   * Upserted per partner and period, so ticking twenty rows and approving them
   * is one decision recorded twenty times rather than twenty screens.
   */
  async adminSetReconciliationStatus(
    dto: UpdateReconciliationStatusDto,
    adminId: number,
  ): Promise<{ updated: number }> {
    const partnerIds = [...new Set(dto.partnerIds)];
    let updated = 0;

    for (const partnerId of partnerIds) {
      const existing = await this.reconciliationRepository.findOne({
        where: { partnerId, period: dto.period },
      });

      if (existing) {
        existing.status = dto.status;
        // An omitted note leaves the previous one alone: an admin approving a
        // row should not silently erase what somebody wrote on it.
        if (dto.note !== undefined) existing.note = dto.note.trim() || null;
        existing.updatedByAdminId = adminId;
        await this.reconciliationRepository.save(existing);
      } else {
        await this.reconciliationRepository.save(
          this.reconciliationRepository.create({
            partnerId,
            period: dto.period,
            status: dto.status,
            note: dto.note?.trim() || null,
            updatedByAdminId: adminId,
          }),
        );
      }
      updated += 1;
    }

    return { updated };
  }

  /** The reconciliation list as a spreadsheet (#066). */
  async adminExportReconciliationsToExcel(query: {
    period?: string;
    search?: string;
    status?: string;
  }): Promise<Buffer> {
    const { period, rows } = await this.adminListReconciliations(query);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'esim.vn';
    workbook.created = new Date();

    const sheet = workbook.addWorksheet(`Doi soat ${period}`);
    sheet.columns = [
      { header: 'Mã ID', key: 'id', width: 10 },
      { header: 'Đối tác', key: 'name', width: 28 },
      { header: 'Email', key: 'email', width: 28 },
      { header: 'Kỳ đối soát', key: 'period', width: 14 },
      { header: 'Số đơn hợp lệ', key: 'orders', width: 16 },
      { header: 'Tổng eSIM đã bán', key: 'esims', width: 18 },
      { header: '% qua mã', key: 'viaCoupon', width: 12 },
      { header: 'Tổng doanh số (VND)', key: 'revenue', width: 20 },
      { header: 'Tổng hoa hồng (VND)', key: 'commission', width: 20 },
      { header: 'Trạng thái', key: 'status', width: 18 },
      { header: 'Ghi chú', key: 'note', width: 40 },
    ];
    sheet.getRow(1).font = { bold: true };

    const STATUS_LABEL: Record<string, string> = {
      pending: 'Chờ xác nhận',
      reviewing: 'Đang kiểm tra',
      approved: 'Đã duyệt',
    };

    for (const row of rows) {
      sheet.addRow({
        id: row.partnerId,
        name: row.partnerName ?? row.contactName ?? '',
        email: row.contactEmail ?? '',
        period,
        orders: row.validOrders,
        esims: row.esimsSold,
        viaCoupon: row.viaCouponPercent,
        revenue: row.revenueVnd,
        commission: row.commissionVnd,
        status: STATUS_LABEL[row.status] ?? row.status,
        note: row.note ?? '',
      });
    }

    for (const key of ['revenue', 'commission']) {
      sheet.getColumn(key).numFmt = '#,##0';
    }

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  async adminFindById(id: number): Promise<PartnerEntity> {
    const partner = await this.partnerRepository.findOne({
      where: { id },
      relations: ['user'],
    });
    if (!partner) throw new NotFoundException(`Partner ${id} not found`);
    return partner;
  }

  async approve(id: number, adminId: number): Promise<PartnerEntity> {
    const partner = await this.adminFindById(id);
    // A rejection is a decision, not a dead end (#056): the applicant sends the
    // missing paper, or the reviewer was wrong, and an admin may approve them
    // by hand without making them apply again.
    const approvable: PartnerStatusEnum[] = [
      PartnerStatusEnum.PENDING,
      PartnerStatusEnum.REJECTED,
    ];
    if (!approvable.includes(partner.status)) {
      throw new BadRequestException(
        'Chỉ có thể duyệt đối tác đang chờ duyệt hoặc đã bị từ chối.',
      );
    }

    // Put on the "Hạng mặc định" of their type unless an admin already chose
    // one (doitac-1410 #059).
    if (!partner.tierCode) {
      partner.tierCode = await this.defaultTierCode(partner.partnerType);
    }

    const saved = await this.dataSource.transaction(async (manager) => {
      partner.status = PartnerStatusEnum.ACTIVE;
      partner.approvedAt = new Date();
      partner.approvedByAdminId = adminId;
      // Otherwise an approved partner keeps a "bị từ chối vì..." line on their
      // record, which is what support would read back to them.
      partner.rejectionReason = null;
      const saved = await manager.getRepository(PartnerEntity).save(partner);

      await manager.getRepository(UserEntity).update(partner.userId, {
        status: { id: StatusEnum.active } as UserEntity['status'],
      });

      return saved;
    });

    // Outside the transaction: an applicant who was approved stays approved
    // even if the mail fails (#095).
    this.notifyPartnerDecision(saved, 'approved');
    return saved;
  }

  async reject(
    id: number,
    dto: RejectPartnerDto,
    adminId: number,
  ): Promise<PartnerEntity> {
    const partner = await this.adminFindById(id);
    if (partner.status !== PartnerStatusEnum.PENDING) {
      throw new BadRequestException(
        'Chỉ có thể từ chối đối tác đang ở trạng thái chờ duyệt.',
      );
    }
    partner.status = PartnerStatusEnum.REJECTED;
    partner.rejectionReason = dto.reason;
    partner.approvedByAdminId = adminId;
    const saved = await this.partnerRepository.save(partner);

    // The applicant is told why, so they can fix the application and reapply
    // instead of guessing (#095).
    this.notifyPartnerDecision(saved, 'rejected');
    return saved;
  }

  /**
   * Change one partner's status, with everything that follows from it (#061).
   *
   * The status is not a label: "tạm khoá" freezes the money and stops the
   * partner trading, "khoá tài khoản" additionally signs them out everywhere so
   * an open tab is not a way back in. Doing only the first half is how a locked
   * partner keeps selling until their session happens to expire.
   */
  async updateStatus(
    id: number,
    dto: UpdatePartnerStatusDto,
    adminId?: number,
    reason?: string,
  ): Promise<PartnerEntity> {
    const partner = await this.adminFindById(id);
    const fromStatus = partner.status;
    if (fromStatus === dto.status) return partner;

    const locking =
      dto.status === PartnerStatusEnum.HOLD ||
      dto.status === PartnerStatusEnum.DISABLED;
    if (locking && !reason?.trim()) {
      throw new BadRequestException(
        'Cần nhập lý do khi tạm khoá hoặc khoá tài khoản đối tác.',
      );
    }

    partner.status = dto.status;
    const saved = await this.partnerRepository.save(partner);
    await this.applyStatusConsequences(saved, fromStatus);
    await this.recordStatusChange({
      partnerId: saved.id,
      fromStatus,
      toStatus: dto.status,
      reason: reason?.trim() || null,
      adminId: adminId ?? null,
    });

    await this.sendStatusNotice(
      saved.id,
      fromStatus,
      dto.status,
      reason,
      adminId,
    );

    return saved;
  }

  /**
   * Tạm khoá / khoá / mở khoá are told at once, by email and on the bell
   * (doitac-0911 #023). An approval has its own email (#095). Both the detail
   * page and the list's row menu (the bulk path) send it: the row menu did not,
   * which is why partners locked from the list heard nothing (vande-2011 #024).
   */
  private async sendStatusNotice(
    partnerId: number,
    fromStatus: string,
    toStatus: string,
    reason: string | null | undefined,
    adminId: number | null | undefined,
  ): Promise<void> {
    const notice = partnerStatusNotice(fromStatus, toStatus, reason);
    if (!notice) return;
    try {
      await this.notifyOnePartner(
        partnerId,
        notice.title,
        notice.body,
        adminId ?? null,
      );
    } catch (err) {
      this.logger.error(
        `Status notice to partner ${partnerId} failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * What a status change actually does to the partner's account (#061).
   *
   * - Tạm khoá: the wallet is frozen, so nothing can be spent or withdrawn, and
   *   a marketing partner's links and codes stop attributing.
   * - Khoá tài khoản: the same, plus every session is destroyed — an open tab
   *   must not be a way back into a locked account.
   * - Mở khoá: the wallet works again and the links they had switched off with
   *   the account come back on.
   */
  private async applyStatusConsequences(
    partner: PartnerEntity,
    fromStatus: PartnerStatusEnum,
  ): Promise<void> {
    const frozen =
      partner.status === PartnerStatusEnum.HOLD ||
      partner.status === PartnerStatusEnum.DISABLED;

    await this.walletRepository.update(
      { partnerId: partner.id },
      {
        status: frozen
          ? PartnerWalletStatusEnum.LOCKED
          : PartnerWalletStatusEnum.ACTIVE,
      },
    );

    // Links and codes are the marketing partner's half of "dừng hoạt động":
    // both go to "Bị đình chỉ", which stops clicks and codes earning
    // commission. Each link remembers whether the partner had it on or paused,
    // and unlocking gives that back rather than switching everything on
    // (doitac-1410 #004). A distributor without the affiliate grant (#048)
    // has none.
    const runsProgramme =
      partner.partnerType === PartnerTypeEnum.KOL || partner.canAffiliate;
    if (runsProgramme && frozen) {
      await this.dataSource.query(
        `UPDATE partner_link
            SET "statusBeforeSuspend" = status, status = $2
          WHERE "partnerId" = $1 AND status <> $2`,
        [partner.id, PartnerLinkStatusEnum.SUSPENDED],
      );
      await this.dataSource.query(
        `UPDATE coupon SET "suspendedAt" = now()
          WHERE "partnerId" = $1 AND "suspendedAt" IS NULL`,
        [partner.id],
      );
    } else if (runsProgramme) {
      // A link an admin suspended on its own stays suspended: unlocking the
      // account is not a decision about that link (doitac-1410 #018).
      await this.dataSource.query(
        `UPDATE partner_link
            SET status = COALESCE("statusBeforeSuspend", $3),
                "statusBeforeSuspend" = NULL
          WHERE "partnerId" = $1 AND status = $2
            AND "suspendedByAdmin" = false`,
        [
          partner.id,
          PartnerLinkStatusEnum.SUSPENDED,
          PartnerLinkStatusEnum.ACTIVE,
        ],
      );
      await this.dataSource.query(
        `UPDATE coupon SET "suspendedAt" = NULL WHERE "partnerId" = $1`,
        [partner.id],
      );
    }

    if (partner.status === PartnerStatusEnum.DISABLED) {
      // Signed out everywhere, so a tab left open is not a way back in.
      await this.dataSource.query(`DELETE FROM session WHERE "userId" = $1`, [
        partner.userId,
      ]);
    }

    this.logger.log(
      `Partner ${partner.id}: ${fromStatus} -> ${partner.status}` +
        `${frozen ? ' (ví bị đóng băng)' : ' (ví hoạt động lại)'}`,
    );
  }

  // ─────────────────────── Announcements (#079) ────────────────────────────

  /**
   * Who an announcement is addressed to (#079).
   *
   * Only active partners: an announcement is news somebody should act on, and
   * a locked account cannot act on anything.
   */
  private notificationAudienceWhere(audience: string): {
    sql: string;
    params: unknown[];
  } {
    if (
      audience === PartnerTypeEnum.KOL ||
      audience === PartnerTypeEnum.DISTRIBUTION
    ) {
      return {
        sql: `p."deletedAt" IS NULL AND p.status = $1 AND p."partnerType" = $2`,
        params: [PartnerStatusEnum.ACTIVE, audience],
      };
    }
    return {
      sql: `p."deletedAt" IS NULL AND p.status = $1`,
      params: [PartnerStatusEnum.ACTIVE],
    };
  }

  /**
   * Compose and send an announcement (#079).
   *
   * The bell is the delivery that always happens: it is a row everybody in the
   * audience can read, and it cannot fail per-partner. The email is the extra,
   * and a partner with no address on file simply does not get one — which is
   * why the count of emails sent is recorded rather than assumed.
   */
  async adminCreateNotification(
    dto: CreatePartnerNotificationDto,
    adminId: number,
  ): Promise<PartnerNotificationEntity> {
    const notification = await this.notificationRepository.save(
      this.notificationRepository.create({
        title: dto.title.trim(),
        // Rich text from the editor, with what could run taken out (#062).
        body: sanitizeNotificationHtml(dto.body),
        audience: dto.audience ?? 'all',
        sendEmail: dto.sendEmail ?? false,
        priority: dto.priority ?? 'normal',
        isFeatured: dto.isFeatured ?? false,
        createdByAdminId: adminId,
      }),
    );

    if (!notification.sendEmail) return notification;

    const where = this.notificationAudienceWhere(notification.audience);
    const recipients = await this.dataSource.query(
      `SELECT p.id, p."contactName", p."contactEmail", p."legalType", p."companyName"
       FROM partner p
       WHERE ${where.sql} AND p."contactEmail" IS NOT NULL`,
      where.params,
    );

    let emailsSent = 0;
    for (const recipient of recipients as Record<string, any>[]) {
      try {
        await this.mailService.sendPartnerNotification({
          to: recipient.contactEmail,
          contactName: partnerDisplayName(recipient) ?? 'Quý đối tác',
          title: notification.title,
          body: notification.body,
        });
        emailsSent++;
      } catch (err) {
        // One address bouncing is one partner's email. The announcement is
        // already on their bell either way.
        this.logger.error(
          `Notification ${notification.id} email to partner ${recipient.id} failed: ${
            (err as Error).message
          }`,
        );
      }
    }

    notification.emailsSent = emailsSent;
    return this.notificationRepository.save(notification);
  }

  /**
   * "Sửa" on a sent announcement (doitac-1410 #062). Bells and banners show
   * the new text at once; no email goes out again.
   */
  async adminUpdateNotification(
    id: number,
    dto: UpdatePartnerNotificationDto,
  ): Promise<PartnerNotificationEntity> {
    const notification = await this.notificationRepository.findOne({
      where: { id },
    });
    if (!notification || notification.partnerId) {
      throw new NotFoundException('Không tìm thấy thông báo.');
    }
    Object.assign(notification, {
      ...(dto.title !== undefined && { title: dto.title.trim() }),
      ...(dto.body !== undefined && {
        body: sanitizeNotificationHtml(dto.body),
      }),
      ...(dto.audience !== undefined && { audience: dto.audience }),
      ...(dto.priority !== undefined && { priority: dto.priority }),
      ...(dto.isFeatured !== undefined && { isFeatured: dto.isFeatured }),
      updatedAt: new Date(),
    });
    return this.notificationRepository.save(notification);
  }

  /** "Xóa" a sent announcement: gone from every bell and banner (#062). */
  async adminDeleteNotification(id: number): Promise<{ ok: true }> {
    const notification = await this.notificationRepository.findOne({
      where: { id },
    });
    if (!notification || notification.partnerId) {
      throw new NotFoundException('Không tìm thấy thông báo.');
    }
    await this.notificationRepository.softDelete(id);
    return { ok: true };
  }

  /** Everything an admin has sent, with how far it reached (#079). */
  async adminListNotifications(
    limit = 50,
  ): Promise<
    (PartnerNotificationEntity & { recipients: number; readCount: number })[]
  > {
    const take = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const rows = await this.dataSource.query(
      `SELECT n.*,
              (
                SELECT COUNT(*)::int FROM partner p
                WHERE p."deletedAt" IS NULL
                  AND p.status = $1
                  AND (n.audience = 'all' OR p."partnerType" = n.audience)
              ) AS recipients,
              (
                SELECT COUNT(*)::int FROM partner_notification_read r
                WHERE r."notificationId" = n.id
              ) AS "readCount"
       FROM partner_notification n
       -- Broadcasts only; a notice to one partner is not an announcement.
       WHERE n."partnerId" IS NULL AND n."deletedAt" IS NULL
       ORDER BY n."createdAt" DESC
       LIMIT $2`,
      [PartnerStatusEnum.ACTIVE, take],
    );

    return (rows as Record<string, any>[]).map((row) => ({
      ...row,
      id: Number(row.id),
      emailsSent: Number(row.emailsSent ?? 0),
      isFeatured: Boolean(row.isFeatured),
      recipients: Number(row.recipients ?? 0),
      readCount: Number(row.readCount ?? 0),
    })) as (PartnerNotificationEntity & {
      recipients: number;
      readCount: number;
    })[];
  }

  /**
   * The announcements one partner can see, newest first (#079).
   *
   * Read state comes from the join rather than a flag on the announcement,
   * because the same announcement is read by one partner and not another.
   */
  async getMyNotifications(
    partnerId: number,
    limit = 20,
  ): Promise<{
    unreadCount: number;
    data: MyNotificationRow[];
    /** "Nổi bật" ones for the top of the page, read or not (#062). */
    featured: MyNotificationRow[];
  }> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const take = Math.min(Math.max(Number(limit) || 20, 1), 100);

    const select = `SELECT n.id, n.title, n.body, n."createdAt", n.priority,
              n."isFeatured", (r.id IS NOT NULL) AS "isRead"
       FROM partner_notification n
       LEFT JOIN partner_notification_read r
         ON r."notificationId" = n.id AND r."partnerId" = $1
       WHERE n."deletedAt" IS NULL
         AND ((n."partnerId" IS NULL AND (n.audience = 'all' OR n.audience = $2))
              OR n."partnerId" = $1)`;
    const [rows, featuredRows] = await Promise.all([
      this.dataSource.query(`${select} ORDER BY n."createdAt" DESC LIMIT $3`, [
        partnerId,
        partner.partnerType,
        take,
      ]),
      this.dataSource.query(
        `${select} AND n."isFeatured" ORDER BY n."createdAt" DESC LIMIT 20`,
        [partnerId, partner.partnerType],
      ),
    ]);

    const toRow = (row: Record<string, any>): MyNotificationRow => ({
      id: Number(row.id),
      title: row.title,
      body: row.body,
      createdAt: row.createdAt,
      isRead: Boolean(row.isRead),
      priority: row.priority ?? 'normal',
      isFeatured: Boolean(row.isFeatured),
    });
    const data = (rows as Record<string, any>[]).map(toRow);

    return {
      unreadCount: data.filter((row) => !row.isRead).length,
      data,
      featured: (featuredRows as Record<string, any>[]).map(toRow),
    };
  }

  /**
   * Mark one announcement read (#079).
   *
   * Reading twice is not an error, so the insert is idempotent — the bell
   * firing a request on every render must not be able to fail.
   */
  async markNotificationRead(
    partnerId: number,
    notificationId: number,
  ): Promise<{ ok: true }> {
    await this.dataSource.query(
      `INSERT INTO partner_notification_read ("notificationId", "partnerId")
       VALUES ($1, $2)
       ON CONFLICT ("notificationId", "partnerId") DO NOTHING`,
      [notificationId, partnerId],
    );
    return { ok: true };
  }

  /** Mark every announcement this partner can see as read (#079). */
  async markAllNotificationsRead(partnerId: number): Promise<{ ok: true }> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    await this.dataSource.query(
      `INSERT INTO partner_notification_read ("notificationId", "partnerId")
       SELECT n.id, $1 FROM partner_notification n
       WHERE n."deletedAt" IS NULL
         AND ((n."partnerId" IS NULL AND (n.audience = 'all' OR n.audience = $2))
              OR n."partnerId" = $1)
       ON CONFLICT ("notificationId", "partnerId") DO NOTHING`,
      [partnerId, partner.partnerType],
    );
    return { ok: true };
  }

  // ───────────────────── Programme settings (#075, #076, #077) ─────────────

  /**
   * The programme's settings, as one row (#075, #076, #077).
   *
   * Created on first read rather than assumed to exist: a fresh database that
   * somehow missed the seed should still be able to take a withdrawal rather
   * than throw on every request.
   */
  async getProgramSettings(): Promise<PartnerProgramSettingEntity> {
    const existing = await this.programSettingRepository.findOne({
      where: { id: 1 },
    });
    if (existing) return existing;

    return this.programSettingRepository.save(
      this.programSettingRepository.create({ id: 1 }),
    );
  }

  /** Edit the programme's settings (#075, #076, #077). */
  async updateProgramSettings(
    dto: UpdatePartnerProgramSettingDto,
    adminId: number,
  ): Promise<PartnerProgramSettingEntity> {
    const settings = await this.getProgramSettings();

    Object.assign(settings, {
      ...(dto.payoutMinKolVnd !== undefined && {
        payoutMinKolVnd: dto.payoutMinKolVnd,
      }),
      ...(dto.payoutMinDistributionVnd !== undefined && {
        payoutMinDistributionVnd: dto.payoutMinDistributionVnd,
      }),
      ...(dto.depositMinKolVnd !== undefined && {
        depositMinKolVnd: dto.depositMinKolVnd,
      }),
      ...(dto.depositMinDistributionVnd !== undefined && {
        depositMinDistributionVnd: dto.depositMinDistributionVnd,
      }),
      // The ceilings beside the floors (doitac-3010 #041).
      ...(dto.payoutMaxKolVnd !== undefined && {
        payoutMaxKolVnd: dto.payoutMaxKolVnd,
      }),
      ...(dto.payoutMaxDistributionVnd !== undefined && {
        payoutMaxDistributionVnd: dto.payoutMaxDistributionVnd,
      }),
      ...(dto.depositMaxKolVnd !== undefined && {
        depositMaxKolVnd: dto.depositMaxKolVnd,
      }),
      ...(dto.depositMaxDistributionVnd !== undefined && {
        depositMaxDistributionVnd: dto.depositMaxDistributionVnd,
      }),
      ...(dto.lowDepositWarningVnd !== undefined && {
        lowDepositWarningVnd: dto.lowDepositWarningVnd,
      }),
      ...(dto.reconciliationEmailEnabled !== undefined && {
        reconciliationEmailEnabled: dto.reconciliationEmailEnabled,
      }),
      ...(dto.reconciliationEmailDayOfMonth !== undefined && {
        // Capped at 28 so the schedule fires in February too — a statement
        // due on the 30th would silently skip one month in twelve.
        reconciliationEmailDayOfMonth: Math.min(
          28,
          Math.max(1, dto.reconciliationEmailDayOfMonth),
        ),
      }),
      updatedByAdminId: adminId,
    });
    assertProgramLimitsConsistent(settings);

    return this.programSettingRepository.save(settings);
  }

  /**
   * The largest withdrawal this partner's type may request, or null for none
   * (doitac-3010 #041).
   */
  async payoutMaxVndFor(partnerType: string): Promise<number | null> {
    const settings = await this.getProgramSettings();
    const max = Number(
      partnerType === PartnerTypeEnum.DISTRIBUTION
        ? settings.payoutMaxDistributionVnd
        : settings.payoutMaxKolVnd,
    );
    return max > 0 ? max : null;
  }

  /** The smallest withdrawal this partner's type may request (#075). */
  async payoutMinVndFor(partnerType: string): Promise<number> {
    const settings = await this.getProgramSettings();
    return partnerType === PartnerTypeEnum.DISTRIBUTION
      ? settings.payoutMinDistributionVnd
      : settings.payoutMinKolVnd;
  }

  /**
   * The deposit limits that apply to one partner (#061).
   *
   * The programme-wide numbers are the default; a partner may be given their
   * own, which is what a distributor turning over hundreds of millions needs.
   */
  /**
   * This partner's own limits when they have been given any, the programme
   * default otherwise (#061).
   */
  private async assertDepositWithinLimits(
    partner: PartnerEntity,
    amountVnd: number,
  ): Promise<void> {
    const limits = await this.depositLimitsFor(partner);
    if (amountVnd < limits.minVnd) {
      throw new BadRequestException(
        `Số tiền nạp tối thiểu là ${limits.minVnd.toLocaleString('vi-VN')}đ.`,
      );
    }
    if (amountVnd > limits.maxVnd) {
      throw new BadRequestException(
        `Số tiền nạp tối đa mỗi lần là ${limits.maxVnd.toLocaleString('vi-VN')}đ.`,
      );
    }
  }

  async depositLimitsFor(
    partner: PartnerEntity,
  ): Promise<{ minVnd: number; maxVnd: number }> {
    const settings = await this.getProgramSettings();
    const distribution = partner.partnerType === PartnerTypeEnum.DISTRIBUTION;
    const programMin = distribution
      ? settings.depositMinDistributionVnd
      : settings.depositMinKolVnd;
    // From "Cấu hình chung" now, not a constant (doitac-3010 #041).
    const programMax =
      Number(
        distribution
          ? settings.depositMaxDistributionVnd
          : settings.depositMaxKolVnd,
      ) || PARTNER_DEPOSIT_MAX_VND;

    return {
      minVnd: partner.depositMinVnd ?? programMin,
      maxVnd: partner.depositMaxVnd ?? programMax,
    };
  }

  /**
   * Contract details and per-partner deposit limits (#061).
   *
   * Saved together because they are the same screen's "Lưu lại": an admin
   * editing a contract line and a deposit ceiling in one sitting should not
   * have to think about which of two buttons writes which.
   */
  async updatePartnerByAdmin(
    id: number,
    dto: UpdatePartnerProfileByAdminDto,
  ): Promise<PartnerEntity> {
    const partner = await this.adminFindById(id);

    if (dto.contractInfo !== undefined) {
      // Blank lines are what an admin leaves behind after clicking "+" and
      // changing their mind; they have no business reaching the file.
      partner.contractInfo = dto.contractInfo
        .filter((line) => line.label?.trim())
        .map((line) => ({
          label: line.label.trim(),
          value: (line.value ?? '').trim(),
        }));
    }
    if (dto.depositMinVnd !== undefined) {
      partner.depositMinVnd = dto.depositMinVnd;
    }
    // "Sepay cá nhân / Sepay công ty" (vande-1411 #046), either kind of partner.
    if (dto.sepayAccount !== undefined) {
      partner.sepayAccount = dto.sepayAccount;
    }
    if (dto.depositMaxVnd !== undefined) {
      partner.depositMaxVnd = dto.depositMaxVnd;
    }
    // Only a partner with a ký quỹ wallet tops up (vande #068).
    if (dto.depositMode !== undefined) {
      if (partner.partnerType === PartnerTypeEnum.KOL) {
        throw new BadRequestException(
          'Đối tác tiếp thị không nạp ký quỹ nên không chọn cách nạp tiền.',
        );
      }
      partner.depositMode = dto.depositMode;
    }

    const min = partner.depositMinVnd;
    const max = partner.depositMaxVnd;
    if (min != null && max != null && min > max) {
      throw new BadRequestException(
        'Mức nạp tối thiểu không được lớn hơn mức nạp tối đa.',
      );
    }

    return this.partnerRepository.save(partner);
  }

  /**
   * Create a partner account by hand (#059).
   *
   * Some partners are signed over the phone and cannot be asked to fill in a
   * form and wait for a review. The admin supplies everything the form asks
   * for except the password — they must not choose somebody else's — so the
   * system mints one, emails it, and marks the account so that password is
   * replaced at the first sign-in.
   *
   * The partner is active immediately: an admin adding them by hand has already
   * made the decision the queue exists to make.
   */
  async adminCreatePartner(
    dto: AdminCreatePartnerDto,
    adminId: number,
  ): Promise<{ partnerId: number; userId: number }> {
    // Said in words, with the address (doitac-1410 #011): the code alone
    // reached the admin as a bare "Request failed". Case is ignored, as it is
    // at sign-in, so "An@" and "an@" are the same account.
    const existing = await this.userRepository
      .createQueryBuilder('user')
      .withDeleted()
      .where('LOWER(user.email) = LOWER(:email)', {
        email: dto.contactEmail.trim(),
      })
      .getOne();
    if (existing) {
      throw new UnprocessableEntityException({
        status: HttpStatus.UNPROCESSABLE_ENTITY,
        message: `Email ${dto.contactEmail.trim()} đã tồn tại trên hệ thống. Vui lòng dùng email khác.`,
        errors: { contactEmail: 'emailAlreadyExists' },
      });
    }

    // Long enough to be worth nothing to a guesser, short enough to retype
    // from an email without a mistake.
    const temporaryPassword = randomBytes(6).toString('base64url');

    const defaultTier = await this.defaultTierCode(dto.partnerType);
    const created = await this.dataSource.transaction(async (manager) => {
      const salt = await bcrypt.genSalt();
      const password = await bcrypt.hash(temporaryPassword, salt);

      const userRepo = manager.getRepository(UserEntity);
      const user = await userRepo.save(
        userRepo.create({
          email: dto.contactEmail,
          password,
          provider: 'email',
          firstName: dto.contactName,
          lastName: null,
          phoneNumber: dto.contactPhone,
          role: { id: RoleEnum.partner } as UserEntity['role'],
          // Active straight away: there is nothing left to approve.
          status: { id: StatusEnum.active } as UserEntity['status'],
          mustChangePassword: true,
        }),
      );

      const partnerRepo = manager.getRepository(PartnerEntity);
      const partner = await partnerRepo.save(
        partnerRepo.create({
          userId: user.id,
          // doitac-1410 #059
          tierCode: defaultTier,
          partnerType: dto.partnerType,
          requestedType: dto.partnerType,
          legalType: dto.legalType,
          companyName: dto.companyName ?? null,
          taxCode: dto.taxCode ?? null,
          businessAddress: dto.businessAddress ?? null,
          contactName: dto.contactName,
          contactPhone: dto.contactPhone,
          contactEmail: dto.contactEmail,
          channelInfo: dto.channelInfo ?? null,
          status: PartnerStatusEnum.ACTIVE,
          notes: dto.notes ?? null,
          approvedAt: new Date(),
          approvedByAdminId: adminId,
        }),
      );

      const walletRepo = manager.getRepository(PartnerWalletEntity);
      await walletRepo.save(
        walletRepo.create({
          partnerId: partner.id,
          balanceVnd: 0,
          status: PartnerWalletStatusEnum.ACTIVE,
        }),
      );

      return { partnerId: partner.id, userId: user.id };
    });

    await this.recordStatusChange({
      partnerId: created.partnerId,
      fromStatus: null,
      toStatus: PartnerStatusEnum.ACTIVE,
      reason: 'Admin tạo tài khoản đối tác thủ công',
      adminId,
    });

    // Outside the transaction: the account exists either way, and a failed
    // email is something support can resend rather than a reason to lose it.
    void this.mailService
      .sendPartnerAccountCreated({
        to: dto.contactEmail,
        contactName: dto.contactName,
        email: dto.contactEmail,
        temporaryPassword,
      })
      .catch((error) => {
        this.logger.error(
          `Partner ${created.partnerId} was created but the credentials email failed: ${error}`,
        );
      });

    return created;
  }

  /**
   * Change several partners' status in one go (#059).
   *
   * The reason is required for a hold or a lock: those are the decisions
   * somebody has to answer for a month later, and the old flow changed the
   * status with nothing recorded but the new value (#060).
   */
  async bulkUpdateStatus(
    dto: BulkPartnerStatusDto,
    adminId: number,
  ): Promise<{ updated: number; skipped: number[] }> {
    const locking =
      dto.status === PartnerStatusEnum.HOLD ||
      dto.status === PartnerStatusEnum.DISABLED;
    if (locking && !dto.reason?.trim()) {
      throw new BadRequestException(
        'Cần nhập lý do khi tạm khoá hoặc khoá tài khoản đối tác.',
      );
    }

    const ids: number[] = [...new Set(dto.ids)];
    const partners = await this.partnerRepository.find({
      where: { id: In(ids) },
    });
    const found = new Set(partners.map((p) => p.id));

    let updated = 0;
    for (const partner of partners) {
      if (partner.status === dto.status) continue;
      const fromStatus = partner.status;
      partner.status = dto.status;
      const saved = await this.partnerRepository.save(partner);
      // The row menu goes through this bulk path too, so it must freeze the
      // wallet, suspend links/codes and sign a locked partner out exactly like
      // the single-partner endpoint. It did not, which is why "Tạm khóa" and
      // "Khóa tài khoản" changed the badge and nothing else (doitac-1410 #004).
      await this.applyStatusConsequences(saved, fromStatus);
      await this.recordStatusChange({
        partnerId: partner.id,
        fromStatus,
        toStatus: dto.status,
        reason: dto.reason?.trim() || null,
        adminId,
      });
      await this.sendStatusNotice(
        partner.id,
        fromStatus,
        dto.status,
        dto.reason,
        adminId,
      );
      updated += 1;
    }

    return { updated, skipped: ids.filter((id) => !found.has(id)) };
  }

  /** Append to a partner's status history (#059, #060). */
  private async recordStatusChange(entry: {
    partnerId: number;
    fromStatus: string | null;
    toStatus: string;
    reason: string | null;
    adminId: number | null;
  }): Promise<void> {
    await this.statusChangeRepository.save(
      this.statusChangeRepository.create({
        partnerId: entry.partnerId,
        fromStatus: entry.fromStatus,
        toStatus: entry.toStatus,
        reason: entry.reason,
        changedByAdminId: entry.adminId,
      }),
    );
  }

  /** A partner's status history, newest first (#060). */
  async getStatusHistory(partnerId: number, limit = 50) {
    // With who did it, by name (doitac-3010 #009): the reasons were saved but
    // nowhere to be read.
    const rows: Record<string, any>[] = await this.dataSource.query(
      `SELECT sc.id, sc."partnerId", sc."fromStatus", sc."toStatus", sc.reason,
              sc."changedByAdminId", sc."createdAt",
              NULLIF(TRIM(CONCAT_WS(' ', u."firstName", u."lastName")), '')
                AS "changedByName",
              u.email AS "changedByEmail"
         FROM partner_status_change sc
         LEFT JOIN "user" u ON u.id = sc."changedByAdminId"
        WHERE sc."partnerId" = $1
        ORDER BY sc."createdAt" DESC
        LIMIT $2`,
      [partnerId, Math.min(Math.max(limit, 1), 200)],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      partnerId: Number(r.partnerId),
      fromStatus: r.fromStatus ?? null,
      toStatus: String(r.toStatus),
      reason: r.reason ?? null,
      changedByAdminId:
        r.changedByAdminId == null ? null : Number(r.changedByAdminId),
      changedByName: r.changedByName ?? r.changedByEmail ?? null,
      createdAt: r.createdAt,
    }));
  }

  /**
   * Record an admin's own note on a partner (#056).
   *
   * Kept apart from the applicant's own `notes`: this is the reviewer's memory
   * of the decision — who they called, what they checked, what to look at next
   * time — and it survives approval and rejection alike.
   */
  async setAdminNote(id: number, adminNote: string): Promise<PartnerEntity> {
    const partner = await this.adminFindById(id);
    partner.adminNote = adminNote.trim() || null;
    return this.partnerRepository.save(partner);
  }

  /**
   * Let a distribution partner run the affiliate programme too, or stop them
   * (#048).
   *
   * Revoking hides the screens and refuses new links or codes, but leaves what
   * they already created alone: a code printed on somebody's video is still a
   * code customers are typing, and the commission already earned is theirs.
   */
  async setAffiliateGrant(
    id: number,
    canAffiliate: boolean,
  ): Promise<PartnerEntity> {
    const partner = await this.adminFindById(id);
    // The monthly credit refill would swallow commission paid into the
    // wallet (vande #056).
    if (canAffiliate && partner.noDepositRequired) {
      throw new BadRequestException(
        'Đối tác đang dùng hạn mức giao dịch (không cần ký quỹ). Tắt "Không cần ký quỹ" trước khi bật phân quyền affiliate.',
      );
    }
    partner.canAffiliate = canAffiliate;
    return this.partnerRepository.save(partner);
  }

  /** "Gửi email đối soát", for any type of partner (doitac-0911 #008). */
  async setReconciliationEmail(
    id: number,
    sendReconciliationEmail: boolean,
  ): Promise<PartnerEntity> {
    const partner = await this.adminFindById(id);
    partner.sendReconciliationEmail = sendReconciliationEmail;
    return this.partnerRepository.save(partner);
  }

  /**
   * Let this partner name their own link codes, or stop them (#014).
   *
   * Revoking does not touch codes already created: the campaign they printed on
   * a video is still the campaign customers are typing.
   */
  async setLinkCodePermission(
    id: number,
    canCustomLinkCode: boolean,
  ): Promise<PartnerEntity> {
    const partner = await this.adminFindById(id);
    partner.canCustomLinkCode = canCustomLinkCode;
    return this.partnerRepository.save(partner);
  }

  async assignTier(
    id: number,
    dto: AssignPartnerTierDto,
  ): Promise<PartnerEntity> {
    const partner = await this.adminFindById(id);
    const tier = await this.tierRepository.findOne({
      where: { partnerType: partner.partnerType, tierCode: dto.tierCode },
    });
    if (!tier) {
      throw new NotFoundException(
        `Không tìm thấy tier ${dto.tierCode} cho loại đối tác ${partner.partnerType}.`,
      );
    }
    // A tier change applies from now on, never backwards (#042): the date is
    // what an admin shows a partner asking which orders earned at which rate.
    const tierBefore = partner.tierCode ?? null;
    partner.tierCode = dto.tierCode;
    if (tierBefore !== dto.tierCode) {
      partner.tierEffectiveFrom = new Date();
    }
    const saved = await this.partnerRepository.save(partner);

    if (tierBefore !== dto.tierCode) {
      // The monthly review leaves a trail; a change made by hand used to leave
      // none at all.
      await this.tierEvaluationRepository.save(
        this.tierEvaluationRepository.create({
          partnerId: partner.id,
          revenueVnd: 0,
          validOrders: 0,
          tierBefore,
          tierAfter: dto.tierCode,
          result: 'manual',
        }),
      );
    }

    return saved;
  }

  // ───────────────────────── Admin: wallet / deposits ─────────────────────────

  async adjustWallet(
    partnerId: number,
    dto: AdjustPartnerWalletDto,
    adminId: number,
  ): Promise<PartnerWalletTransactionEntity> {
    const amount = Math.round(Number(dto.amountVnd));
    if (amount === 0) {
      throw new BadRequestException('amountVnd must be different from 0');
    }
    return this.createWalletTransaction(
      partnerId,
      amount > 0
        ? PartnerWalletTransactionTypeEnum.MANUAL_CREDIT
        : PartnerWalletTransactionTypeEnum.MANUAL_DEBIT,
      amount,
      {
        sourceType: 'admin',
        sourceId: String(adminId),
        reason: dto.reason,
        createdByAdminId: adminId,
      },
    );
  }

  /**
   * "Yêu cầu nạp ký quỹ" as a list (doitac-1410 #063): who asked (a company
   * by its own name), how much, the fee, what reaches the wallet, how, and
   * where it stands — searchable by partner name / ID / email or the code.
   */
  async adminListDepositRequests(
    query: {
      status?: string;
      search?: string;
      limit?: number | string;
      // "Tài chính" lists deposits beside withdrawals (vande #067), so they
      // take the same filters.
      dateFrom?: string;
      dateTo?: string;
      period?: string;
    } = {},
  ): Promise<Record<string, unknown>[]> {
    const status =
      query.status && query.status !== 'all' ? String(query.status) : null;
    const raw = String(query.search ?? '').trim();
    // A short number is a partner ID; "9" is in every phone and code (#057).
    const idOnly = /^#?\d{1,5}$/.test(raw);
    const search = raw && !idOnly ? raw : null;
    const partnerId = idOnly ? Number(raw.replace(/^#/, '')) : null;
    // The whole list, paged in the admin (doitac-3010 #038).
    const limit = Math.min(Math.max(Number(query.limit) || 200, 1), 1000);
    const period = /^\d{4}-\d{2}$/.test(query.period ?? '')
      ? query.period!
      : null;
    // Calendar days in Vietnam, inclusive of the end day, as on withdrawals.
    const dateFrom = /^\d{4}-\d{2}-\d{2}$/.test(query.dateFrom ?? '')
      ? query.dateFrom!
      : null;
    const dateTo = /^\d{4}-\d{2}-\d{2}$/.test(query.dateTo ?? '')
      ? query.dateTo!
      : null;
    const vnDay = `(r."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh'`;

    const rows: Record<string, any>[] = await this.dataSource.query(
      `SELECT r.*,
              CASE WHEN p."legalType" = 'company' AND p."companyName" IS NOT NULL
                   THEN p."companyName" ELSE p."contactName" END AS "partnerName",
              p."contactName", p."contactEmail", p."partnerType",
              p."bankName", p."bankAccountNumber", p."bankAccountHolder",
              to_char(${vnDay}, 'YYYY-MM') AS period
         FROM partner_deposit_request r
         JOIN partner p ON p.id = r."partnerId"
        WHERE ($1::text IS NULL OR r.status = $1)
          AND ($2::int IS NULL OR r."partnerId" = $2)
          AND ($3::text IS NULL
               OR p."contactName" ILIKE '%' || $3 || '%'
               OR p."companyName" ILIKE '%' || $3 || '%'
               OR p."contactEmail" ILIKE '%' || $3 || '%'
               OR r."bankTransferCode" ILIKE '%' || $3 || '%')
          AND ($5::text IS NULL OR to_char(${vnDay}, 'YYYY-MM') = $5)
          AND ($6::date IS NULL OR (${vnDay})::date >= $6::date)
          AND ($7::date IS NULL OR (${vnDay})::date <= $7::date)
        ORDER BY (r.status = 'pending') DESC, r."createdAt" DESC
        LIMIT $4`,
      [status, partnerId, search, limit, period, dateFrom, dateTo],
    );
    return rows.map((row) => ({
      ...row,
      // The account the partner has on file — a deposit is paid in from it.
      bankAccountLast4: row.bankAccountNumber
        ? String(row.bankAccountNumber).slice(-4)
        : null,
      id: Number(row.id),
      partnerId: Number(row.partnerId),
      amountVnd: Number(row.amountVnd ?? 0),
      feeVnd: Number(row.feeVnd ?? 0),
      // What reaches the wallet; older rows had no fee.
      creditedVnd: Number(row.creditedVnd ?? row.amountVnd ?? 0),
      partnerName: row.partnerName ?? row.contactName ?? null,
    }));
  }

  /**
   * "Từ chối" a deposit request (doitac-1410 #063): nothing reaches the
   * wallet, the reason goes into the partner's deposit history, and like a
   * confirmation it cannot be undone.
   */
  async rejectDepositRequest(
    id: number,
    reason: string,
    adminId: number,
  ): Promise<PartnerDepositRequestEntity> {
    const text = String(reason ?? '').trim();
    if (text.length < 5) {
      throw new BadRequestException(
        'Vui lòng nhập lý do từ chối (ít nhất 5 ký tự) để đối tác biết.',
      );
    }
    const request = await this.getDepositRequestOrThrow(id);
    if (request.status !== PartnerDepositRequestStatusEnum.PENDING) {
      throw new BadRequestException('Yêu cầu nạp tiền này đã được xử lý.');
    }
    request.status = PartnerDepositRequestStatusEnum.REJECTED;
    request.rejectionReason = text.slice(0, 500);
    request.rejectedByAdminId = adminId;
    request.rejectedAt = new Date();
    return this.depositRequestRepository.save(request);
  }

  /**
   * The SePay accounts an admin can pick for a partner (vande-1411 #046):
   * each one's bank, holder and last 4 digits, and whether the company one is
   * set up yet. A partner set to "company" before then pays the personal one.
   */
  sepayAccountChoices(): {
    key: 'personal' | 'company';
    configured: boolean;
    bankCode: string;
    accountName: string;
    last4: string;
  }[] {
    const config = this.configService.get('sepay', { infer: true });
    const last4 = (n?: string) => String(n ?? '').slice(-4);
    return [
      {
        key: 'personal',
        configured: Boolean(config?.accountNumber),
        bankCode: config?.bankCode ?? '',
        accountName: config?.accountName ?? '',
        last4: last4(config?.accountNumber),
      },
      {
        key: 'company',
        configured: Boolean(config?.company?.accountNumber),
        bankCode: config?.company?.bankCode || config?.bankCode || '',
        accountName: config?.company?.accountName ?? '',
        last4: last4(config?.company?.accountNumber),
      },
    ];
  }

  /**
   * The SePay account a partner's transfers go to (vande-1411 #046), for a
   * customer's order that came through this partner. Null for no partner.
   */
  async sepayAccountOfPartner(
    partnerId: number | null | undefined,
  ): Promise<string | null> {
    if (!partnerId) return null;
    const partner = await this.partnerRepository.findOne({
      where: { id: Number(partnerId) },
      select: { id: true, sepayAccount: true },
    });
    return partner?.sepayAccount ?? null;
  }

  /**
   * Looked up by PaymentService's SePay webhook handler when an incoming
   * transfer's code doesn't match any Order — see AddPartnerAttributionToOrder
   * webhook branch in payment.service.ts.
   */
  async findDepositRequestByBankTransferCode(
    code: string,
  ): Promise<PartnerDepositRequestEntity | null> {
    return this.depositRequestRepository.findOne({
      where: { bankTransferCode: code },
    });
  }

  async confirmDepositRequest(
    id: number,
    adminId: number,
  ): Promise<PartnerDepositRequestEntity> {
    const request = await this.getDepositRequestOrThrow(id);
    if (request.status !== PartnerDepositRequestStatusEnum.PENDING) {
      throw new BadRequestException('Yêu cầu nạp tiền này đã được xử lý.');
    }
    return this.creditDepositRequest(request, {
      adminId,
      reason: 'Xác nhận nạp ký quỹ qua chuyển khoản',
    });
  }

  /**
   * SePay webhook variant of {@link confirmDepositRequest} — no adminId (the
   * transfer was matched automatically), and idempotent: a request that's
   * already CONFIRMED/CANCELLED is returned as-is instead of throwing, since
   * SePay may redeliver the same webhook event.
   */
  async confirmDepositRequestBySePay(
    id: number,
    paymentId: string | null,
  ): Promise<PartnerDepositRequestEntity> {
    const request = await this.getDepositRequestOrThrow(id);
    if (request.status !== PartnerDepositRequestStatusEnum.PENDING) {
      return request;
    }
    // A manual top-up is paid into the company account and confirmed by an
    // admin against the proof (vande #069); SePay never credits it.
    if (request.method === PartnerTopupMethodEnum.MANUAL_TRANSFER) {
      return request;
    }
    return this.creditDepositRequest(request, {
      adminId: null,
      reason: 'Xác nhận nạp ký quỹ qua chuyển khoản (SePay tự động)',
      metadata: paymentId ? { sepayPaymentId: paymentId } : undefined,
    });
  }

  private async getDepositRequestOrThrow(
    id: number,
  ): Promise<PartnerDepositRequestEntity> {
    const request = await this.depositRequestRepository.findOne({
      where: { id },
    });
    if (!request)
      throw new NotFoundException(`Deposit request ${id} not found`);
    return request;
  }

  private async creditDepositRequest(
    request: PartnerDepositRequestEntity,
    opts: {
      adminId: number | null;
      reason: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<PartnerDepositRequestEntity> {
    // What reaches the wallet, not what was sent: a card top-up has the
    // gateway's fee taken out of it (#047). Rows written before the fee existed
    // have no `creditedVnd`, and for those the two are the same number.
    const creditVnd = Number(request.creditedVnd ?? request.amountVnd);

    const transaction = await this.createWalletTransaction(
      request.partnerId,
      PartnerWalletTransactionTypeEnum.DEPOSIT,
      creditVnd,
      {
        sourceType: 'partner_deposit_request',
        sourceId: String(request.id),
        idempotencyKey: `partner_deposit:${request.id}`,
        reason: opts.reason,
        metadata: opts.metadata ?? null,
        createdByAdminId: opts.adminId,
      },
    );

    request.status = PartnerDepositRequestStatusEnum.CONFIRMED;
    request.confirmedByAdminId = opts.adminId;
    request.confirmedAt = new Date();
    request.walletTransactionId = transaction.id;
    const saved = await this.depositRequestRepository.save(request);

    // The promotion running when the money arrived (doitac-1410 #015). A
    // failure here must not undo a deposit that has already been credited.
    try {
      await this.applyDepositBonus(request, request.confirmedAt);
    } catch (err) {
      this.logger.error(
        `Deposit bonus for request ${request.id} failed: ${(err as Error).message}`,
      );
    }
    return saved;
  }

  /**
   * The bonus a top-up earns under the promotion running at `at`
   * (doitac-1410 #015): the best one whose minimum the amount reaches.
   * Worked on what the partner sent, not on what reached the wallet after a
   * card fee, so the advertised "nạp 5 triệu tặng 5%" is what they get.
   */
  async depositBonusFor(
    amountVnd: number,
    at: Date,
  ): Promise<{
    promotion: PartnerDepositPromotionEntity;
    bonusVnd: number;
  } | null> {
    const promotions = await this.dataSource
      .getRepository(PartnerDepositPromotionEntity)
      .createQueryBuilder('p')
      .where('p.isActive = true')
      .andWhere('p.startsAt <= :at AND p.endsAt >= :at', { at })
      .andWhere('p.minDepositVnd <= :amount', { amount: amountVnd })
      .getMany();
    let best: {
      promotion: PartnerDepositPromotionEntity;
      bonusVnd: number;
    } | null = null;
    for (const promotion of promotions) {
      const raw = Math.floor(
        (amountVnd * Number(promotion.bonusPercent)) / 100,
      );
      const cap =
        promotion.maxBonusVnd != null ? Number(promotion.maxBonusVnd) : null;
      const bonusVnd = cap != null ? Math.min(raw, cap) : raw;
      if (bonusVnd > 0 && (!best || bonusVnd > best.bonusVnd)) {
        best = { promotion, bonusVnd };
      }
    }
    return best;
  }

  private async applyDepositBonus(
    request: PartnerDepositRequestEntity,
    at: Date,
  ): Promise<void> {
    const bonus = await this.depositBonusFor(Number(request.amountVnd), at);
    if (!bonus) return;
    await this.createWalletTransaction(
      request.partnerId,
      PartnerWalletTransactionTypeEnum.DEPOSIT_BONUS,
      bonus.bonusVnd,
      {
        sourceType: 'partner_deposit_promotion',
        sourceId: String(bonus.promotion.id),
        // One bonus per top-up, however many times the confirmation runs.
        idempotencyKey: `partner_deposit_bonus:${request.id}`,
        reason: `Khuyến mãi "${bonus.promotion.name}": tặng ${Number(bonus.promotion.bonusPercent)}% khi nạp ký quỹ`,
        createdByAdminId: null,
      },
    );
  }

  /** Deposit promotions, newest first (doitac-1410 #015). */
  adminListDepositPromotions() {
    return this.dataSource
      .getRepository(PartnerDepositPromotionEntity)
      .find({ order: { startsAt: 'DESC' } });
  }

  async adminSaveDepositPromotion(
    id: number | null,
    dto: UpsertDepositPromotionDto,
    adminId: number,
  ) {
    const startsAt = new Date(dto.startsAt);
    const endsAt = new Date(dto.endsAt);
    if (!(endsAt > startsAt)) {
      throw new BadRequestException(
        'Thời gian kết thúc phải sau thời gian bắt đầu.',
      );
    }
    const repo = this.dataSource.getRepository(PartnerDepositPromotionEntity);
    const row = id ? await repo.findOne({ where: { id } }) : repo.create();
    if (!row)
      throw new NotFoundException('Không tìm thấy chương trình khuyến mãi.');
    Object.assign(row, {
      name: dto.name.trim(),
      bonusPercent: dto.bonusPercent,
      minDepositVnd: dto.minDepositVnd,
      maxBonusVnd: dto.maxBonusVnd ?? null,
      startsAt,
      endsAt,
      isActive: dto.isActive ?? true,
      ...(id ? {} : { createdByAdminId: adminId }),
    });
    return repo.save(row);
  }

  async adminDeleteDepositPromotion(id: number) {
    await this.dataSource
      .getRepository(PartnerDepositPromotionEntity)
      .delete({ id });
    return { deleted: true };
  }

  /** What the top-up screen shows a distribution partner right now (doitac-1410 #015). */
  async runningDepositPromotions(at = new Date()) {
    return this.dataSource
      .getRepository(PartnerDepositPromotionEntity)
      .createQueryBuilder('p')
      .where('p.isActive = true')
      .andWhere('p.startsAt <= :at AND p.endsAt >= :at', { at })
      .orderBy('p.minDepositVnd', 'ASC')
      .getMany();
  }

  // ───────────────────────── Admin: commissions / payouts ─────────────────────────

  /**
   * The reconciliation list, with the filters the screen offers (#064).
   *
   * "Đang kiểm tra" is not a status of its own in the data: it is a commission
   * still inside its 24-hour hold whose order carries a fraud-watch mark
   * (#036, #040) — the ones somebody should look at before the money is
   * credited. Treating it as a fourth stored status would mean writing a state
   * nothing ever clears.
   */
  async adminListCommissions(query: QueryPartnerCommissionDto) {
    const page = query.page ?? 1;
    // Up to 200 a page, as the admin tables offer (doitac-3010 #037).
    const limit = Math.min(query.limit ?? 20, 200);

    const qb = this.commissionRepository
      .createQueryBuilder('c')
      .leftJoin('partner', 'p', 'p.id = c."partnerId"')
      .leftJoin('order', 'o', 'o.id = c."orderId"');

    if (query.partnerId) {
      qb.andWhere('c."partnerId" = :partnerId', { partnerId: query.partnerId });
    }

    if (!query.status || query.status === 'all') {
      // An unpaid order earns nothing yet (doitac-3010 #002): kept out of the
      // list unless asked for by name.
      qb.andWhere('c.status <> :unpaid', {
        unpaid: OrderPartnerCommissionStatusEnum.UNPAID,
      });
    } else {
      if (query.status === 'reviewing') {
        qb.andWhere('c.status = :pending', {
          pending: OrderPartnerCommissionStatusEnum.PENDING,
        }).andWhere('o."attributionWarning" IS NOT NULL');
      } else {
        qb.andWhere('c.status = :status', { status: query.status });
      }
    }

    if (query.search?.trim()) {
      const search = `%${query.search.trim()}%`;
      const asId = Number(query.search.trim().replace(/^#/, ''));
      const looksLikeId = Number.isInteger(asId) && asId > 0;
      qb.andWhere(
        `(p."contactName" ILIKE :search OR p."companyName" ILIKE :search OR p."contactEmail" ILIKE :search OR p."contactPhone" ILIKE :search${
          looksLikeId ? ' OR p.id = :id' : ''
        })`,
        looksLikeId ? { search, id: asId } : { search },
      );
    }

    // A reconciliation period is a calendar month, which is how the statements
    // are cut; a from/to is the finer-grained answer to the same question.
    if (query.period?.trim()) {
      const [year, month] = query.period.trim().split('-').map(Number);
      if (Number.isInteger(year) && Number.isInteger(month)) {
        // A Vietnamese month, not the server's UTC one (doitac-1410 #056).
        const pad = (n: number) => String(n).padStart(2, '0');
        const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
        const { from: start, to: end } = resolveSummaryRange({
          from: `${year}-${pad(month)}-01`,
          to: `${year}-${pad(month)}-${pad(last)}`,
        });
        qb.andWhere(
          'c."createdAt" >= :periodStart AND c."createdAt" < :periodEnd',
          {
            periodStart: start,
            periodEnd: end,
          },
        );
      }
    } else if (query.from || query.to) {
      const { from, to } = resolveSummaryRange({
        from: query.from,
        to: query.to,
      });
      qb.andWhere('c."createdAt" >= :from AND c."createdAt" < :to', {
        from,
        to,
      });
    }

    const [data, count] = await qb
      .orderBy('c.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    // What the "Hoa hồng theo đơn" table shows beside each commission
    // (doitac-1410 #056): whose it is (a company by its own name), the order,
    // what it was worth, where the attribution came from and what the system
    // flagged.
    const ids = data.map((c) => Number(c.id));
    const extra = new Map<number, Record<string, any>>();
    if (ids.length) {
      const rows = await this.dataSource.query(
        `SELECT c.id, p."contactName", p."companyName", p."legalType",
                o."orderNumber", o."createdAt" AS "orderAt", o.status AS "orderStatus",
                ${ORDER_REVENUE_SQL} AS "orderRevenueVnd",
                o."attributionWarning", o."couponCode", l.code AS "linkCode"
           FROM order_partner_commission c
           LEFT JOIN partner p ON p.id = c."partnerId"
           LEFT JOIN "order" o ON o.id = c."orderId"
           LEFT JOIN partner_link l ON l.id = c."linkId"
          WHERE c.id = ANY($1)`,
        [ids],
      );
      for (const r of rows as Record<string, any>[]) extra.set(Number(r.id), r);
    }
    const vnMonth = (value: unknown) => {
      if (!value) return null;
      const [, month, year] = new Date(value as string)
        .toLocaleDateString('vi-VN', {
          timeZone: 'Asia/Ho_Chi_Minh',
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
        })
        .split('/');
      return `${month}/${year}`;
    };

    return {
      data: data.map((c) => {
        const x = extra.get(Number(c.id)) ?? {};
        return {
          ...c,
          partnerName:
            (x.legalType === 'company' && x.companyName) ||
            x.contactName ||
            x.companyName ||
            null,
          orderNumber: x.orderNumber ?? null,
          orderAt: x.orderAt ?? null,
          orderStatus: x.orderStatus ?? null,
          orderRevenueVnd: Number(x.orderRevenueVnd ?? 0),
          period: vnMonth(x.orderAt ?? c.createdAt),
          source: x.linkCode
            ? { type: 'link' as const, code: String(x.linkCode) }
            : x.couponCode
              ? { type: 'coupon' as const, code: String(x.couponCode) }
              : { type: 'member' as const, code: null },
          attributionWarning: x.attributionWarning ?? null,
        };
      }),
      totalCount: count,
    };
  }

  /**
   * The withdrawal list on "Tài chính" (#068, #069).
   *
   * Joined to the partner because every filter the brief asks for — name,
   * email, phone, id — lives there rather than on the payout, and because a
   * row reading "Đối tác #14" is not something a finance person can act on.
   *
   * The bank details come off the payout's own snapshot where there is one, so
   * an account the partner has since edited does not rewrite the history of
   * where money was actually sent; the older rows fall back to the profile.
   */
  async adminListPayouts(query: {
    status?: string;
    search?: string;
    dateFrom?: string;
    dateTo?: string;
    period?: string;
    page?: number;
    limit?: number;
  }): Promise<{ data: AdminPayoutRow[]; totalCount: number }> {
    const page = Math.max(1, Number(query.page) || 1);
    // The whole list, paged in the admin (doitac-3010 #038).
    const limit = Math.min(1000, Math.max(1, Number(query.limit) || 50));

    // A short number is a partner ID and nothing else: "9" also sits in every
    // phone number, so matching it as text listed every request (doitac-1410
    // #057). A longer one is still searched as a phone.
    const raw = (query.search ?? '').trim();
    // "WD-000123" is the request itself (vande #067).
    const payoutId = payoutIdFromCode(raw);
    const idOnly = /^#?\d{1,5}$/.test(raw);
    const search = raw && !idOnly && payoutId === null ? raw : null;
    const asId = Number(raw.replace(/^#/, ''));
    const searchId = idOnly && asId > 0 ? asId : null;
    const period = /^\d{4}-\d{2}$/.test(query.period ?? '')
      ? query.period!
      : null;

    const from = query.dateFrom ? new Date(query.dateFrom) : null;
    // An inclusive end date: "đến 30/09" means the whole of the 30th.
    const to = query.dateTo ? new Date(query.dateTo) : null;
    if (to) to.setDate(to.getDate() + 1);

    const status = query.status && query.status !== 'all' ? query.status : null;

    const where = `WHERE ($1::text IS NULL OR pay.status = $1)
         AND ($2::text IS NULL
              OR p."contactName" ILIKE '%' || $2 || '%'
              OR p."companyName" ILIKE '%' || $2 || '%'
              OR p."contactEmail" ILIKE '%' || $2 || '%'
              OR p."contactPhone" ILIKE '%' || $2 || '%')
         AND ($3::int IS NULL OR p.id = $3)
         AND ($4::timestamptz IS NULL OR pay."createdAt" >= $4)
         AND ($5::timestamptz IS NULL OR pay."createdAt" < $5)
         AND ($6::text IS NULL OR ${PAYOUT_PERIOD_SQL} = $6)
         AND ($7::int IS NULL OR pay.id = $7)`;
    const params = [status, search, searchId, from, to, period, payoutId];

    const [[counted], rows] = await Promise.all([
      this.dataSource.query(
        `SELECT COUNT(*)::int AS total
         FROM partner_payout pay
         JOIN partner p ON p.id = pay."partnerId"
         ${where}`,
        params,
      ),
      this.dataSource.query(
        `SELECT pay.id,
                pay."partnerId",
                pay."amountVnd",
                pay.status,
                pay."adminNote",
                pay."createdAt",
                pay."processedAt",
                pay."bankAccountInfo",
                pay."reconciliationPeriod",
                ${PAYOUT_PERIOD_SQL} AS "period",
                p."contactName",
                CASE WHEN p."legalType" = 'company' AND p."companyName" IS NOT NULL
                     THEN p."companyName" ELSE p."contactName" END AS "partnerName",
                p."contactEmail",
                p."contactPhone",
                p."partnerType",
                -- The snapshot where the payout has one, the profile otherwise.
                COALESCE(pay."bankName", p."bankName") AS "bankName",
                COALESCE(pay."bankAccountNumber", p."bankAccountNumber") AS "bankAccountNumber",
                COALESCE(pay."bankAccountHolder", p."bankAccountHolder") AS "bankAccountHolder",
                COALESCE(pay."bankBranch", p."bankBranch") AS "bankBranch"
         FROM partner_payout pay
         JOIN partner p ON p.id = pay."partnerId"
         ${where}
         ORDER BY pay."createdAt" DESC
         LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
        params,
      ),
    ]);

    return {
      data: (rows as Record<string, any>[]).map((row) => {
        const createdAt = new Date(row.createdAt);
        const account = row.bankAccountNumber ?? null;
        return {
          id: Number(row.id),
          code: payoutRequestCode(Number(row.id)),
          partnerId: Number(row.partnerId),
          contactName: row.contactName ?? null,
          partnerName: row.partnerName ?? row.contactName ?? null,
          contactEmail: row.contactEmail ?? null,
          contactPhone: row.contactPhone ?? null,
          partnerType: row.partnerType ?? null,
          amountVnd: Number(row.amountVnd ?? 0),
          status: row.status,
          adminNote: row.adminNote ?? null,
          createdAt,
          processedAt: row.processedAt ? new Date(row.processedAt) : null,
          // "Kỳ tài chính" is the month the partner asked in, which is what a
          // payout run is grouped by — or, for one the system raised with a
          // statement, the month that statement closed (doitac-1410 #012).
          // Worked out in SQL so the "Kỳ tài chính" filter agrees (#057).
          period:
            row.period ??
            row.reconciliationPeriod ??
            `${createdAt.getFullYear()}-${String(createdAt.getMonth() + 1).padStart(2, '0')}`,
          autoRaised: Boolean(row.reconciliationPeriod),
          bankName: row.bankName ?? null,
          bankAccountNumber: account,
          bankAccountHolder: row.bankAccountHolder ?? null,
          bankBranch: row.bankBranch ?? null,
          // The list shows only the last four digits; the popup has the rest.
          bankAccountLast4: account ? String(account).slice(-4) : null,
          bankAccountInfo: row.bankAccountInfo ?? null,
        };
      }),
      totalCount: Number(counted?.total ?? 0),
    };
  }

  /**
   * "Duyệt chi" or "Từ chối" for the rows an admin ticked (#069).
   *
   * A refusal must carry a reason because the partner sees it on their own
   * withdrawal screen — "bị từ chối" with nothing after it is a support
   * ticket, not an answer. Approving needs no such explanation.
   *
   * One already-processed row does not sink the batch: it is reported as
   * skipped, so ticking twenty and finding one was handled a minute ago still
   * settles the other nineteen.
   */
  async adminBulkPayoutDecision(
    dto: BulkPayoutDecisionDto,
    adminId: number,
  ): Promise<{ updated: number; skipped: number[] }> {
    if (dto.decision === 'reject' && !dto.adminNote?.trim()) {
      throw new BadRequestException(
        'Vui lòng nhập lý do từ chối để đối tác nhìn thấy.',
      );
    }

    const ids = [...new Set(dto.ids)];
    const skipped: number[] = [];
    let updated = 0;

    for (const id of ids) {
      try {
        if (dto.decision === 'approve') {
          await this.approvePayout(id, adminId);
        } else {
          await this.rejectPayout(id, dto.adminNote, adminId);
        }
        updated += 1;
      } catch {
        skipped.push(id);
      }
    }

    return { updated, skipped };
  }

  /** The withdrawal list as a spreadsheet (#070). */
  async adminExportPayoutsToExcel(query: {
    status?: string;
    search?: string;
    dateFrom?: string;
    dateTo?: string;
    period?: string;
  }): Promise<Buffer> {
    const MAX_ROWS = 5_000;
    const rows: AdminPayoutRow[] = [];
    for (let page = 1; rows.length < MAX_ROWS; page += 1) {
      const { data } = await this.adminListPayouts({
        ...query,
        page,
        limit: 200,
      });
      rows.push(...data);
      if (data.length < 200) break;
    }

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'esim.vn';
    workbook.created = new Date();

    const sheet = workbook.addWorksheet('Yeu cau rut tien');
    sheet.columns = [
      { header: 'Mã ID đối tác', key: 'partnerId', width: 14 },
      { header: 'Đối tác', key: 'name', width: 28 },
      { header: 'Email', key: 'email', width: 28 },
      { header: 'Kỳ tài chính', key: 'period', width: 14 },
      { header: 'Số tiền (VND)', key: 'amount', width: 18 },
      { header: 'Ngân hàng', key: 'bankName', width: 22 },
      { header: 'Số tài khoản', key: 'bankAccountNumber', width: 22 },
      { header: 'Chủ tài khoản', key: 'bankAccountHolder', width: 24 },
      { header: 'Chi nhánh', key: 'bankBranch', width: 24 },
      { header: 'Ngày yêu cầu', key: 'createdAt', width: 20 },
      { header: 'Trạng thái', key: 'status', width: 16 },
      { header: 'Ghi chú / lý do', key: 'note', width: 40 },
    ];
    sheet.getRow(1).font = { bold: true };

    const STATUS_LABEL: Record<string, string> = {
      pending: 'Chờ duyệt',
      approved: 'Đã duyệt',
      rejected: 'Từ chối',
      paid: 'Đã thanh toán',
    };

    for (const row of rows) {
      sheet.addRow({
        partnerId: row.partnerId,
        name: row.partnerName ?? row.contactName ?? '',
        email: row.contactEmail ?? '',
        period: row.period,
        amount: row.amountVnd,
        bankName: row.bankName ?? '',
        // As text: a long account number would otherwise come out as 8.85e+12.
        bankAccountNumber: row.bankAccountNumber
          ? `'${row.bankAccountNumber}`
          : '',
        bankAccountHolder: row.bankAccountHolder ?? '',
        bankBranch: row.bankBranch ?? '',
        createdAt: row.createdAt,
        status: STATUS_LABEL[row.status] ?? row.status,
        note: row.adminNote ?? '',
      });
    }

    sheet.getColumn('amount').numFmt = '#,##0';
    sheet.getColumn('createdAt').numFmt = 'dd/mm/yyyy hh:mm';

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  async approvePayout(
    id: number,
    adminId: number,
  ): Promise<PartnerPayoutEntity> {
    const payout = await this.getPayoutOrThrow(id);
    if (payout.status !== PartnerPayoutStatusEnum.PENDING) {
      throw new BadRequestException('Yêu cầu rút tiền này đã được xử lý.');
    }
    payout.status = PartnerPayoutStatusEnum.APPROVED;
    payout.processedByAdminId = adminId;
    payout.processedAt = new Date();
    return this.payoutRepository.save(payout);
  }

  async rejectPayout(
    id: number,
    adminNote: string | undefined,
    adminId: number,
  ): Promise<PartnerPayoutEntity> {
    const payout = await this.getPayoutOrThrow(id);
    if (payout.status !== PartnerPayoutStatusEnum.PENDING) {
      throw new BadRequestException('Yêu cầu rút tiền này đã được xử lý.');
    }
    // The partner sees this on their own withdrawal screen, so "bị từ chối"
    // with nothing after it is not an answer (#069).
    if (!adminNote?.trim()) {
      throw new BadRequestException(
        'Vui lòng nhập lý do từ chối để đối tác nhìn thấy.',
      );
    }
    payout.status = PartnerPayoutStatusEnum.REJECTED;
    payout.adminNote = adminNote.trim();
    payout.processedByAdminId = adminId;
    payout.processedAt = new Date();
    return this.payoutRepository.save(payout);
  }

  async markPayoutPaid(
    id: number,
    adminNote: string | undefined,
    adminId: number,
  ): Promise<PartnerPayoutEntity> {
    const payout = await this.getPayoutOrThrow(id);
    if (payout.status !== PartnerPayoutStatusEnum.APPROVED) {
      throw new BadRequestException(
        'Chỉ có thể đánh dấu đã thanh toán cho yêu cầu đã được duyệt.',
      );
    }

    const transaction = await this.createWalletTransaction(
      payout.partnerId,
      PartnerWalletTransactionTypeEnum.PAYOUT,
      -Math.abs(payout.amountVnd),
      {
        sourceType: 'partner_payout',
        sourceId: String(payout.id),
        idempotencyKey: `partner_payout:${payout.id}`,
        reason: 'Thanh toán hoa hồng/rút ký quỹ cho đối tác',
        createdByAdminId: adminId,
      },
    );

    payout.status = PartnerPayoutStatusEnum.PAID;
    payout.adminNote = adminNote ?? payout.adminNote;
    payout.walletTransactionId = transaction.id;
    return this.payoutRepository.save(payout);
  }

  private async getPayoutOrThrow(id: number): Promise<PartnerPayoutEntity> {
    const payout = await this.payoutRepository.findOne({ where: { id } });
    if (!payout) throw new NotFoundException(`Payout ${id} not found`);
    return payout;
  }

  // ───────────────────────── Admin: tiers ─────────────────────────

  async createTier(dto: CreatePartnerTierDto): Promise<PartnerTierEntity> {
    const tierCode = String(dto.tierCode ?? '').trim();
    await this.assertTierCodeFree(dto.partnerType, tierCode);
    const saved = await this.tierRepository.save(
      this.tierRepository.create({
        partnerType: dto.partnerType,
        tierCode,
        tierName: dto.tierName,
        minVolumeVnd: dto.minVolumeVnd ?? 0,
        commissionPercent: dto.commissionPercent ?? 0,
        maxDiscountPercent: dto.maxDiscountPercent ?? 0,
        // The deposit route and the markup a distribution tier buys (#073).
        minDepositVnd: dto.minDepositVnd ?? 0,
        costMarkupPercent: dto.costMarkupPercent ?? 0,
        // By cost band, like Profit Margin Tier (doitac-3010 #040).
        costMarkupRanges: normalizeCostMarkupRanges(dto.costMarkupRanges),
        // Negotiated rather than earned (#074).
        isInternal: dto.isInternal ?? false,
        // Each tier carries its own attribution window (#037).
        attributionDays: dto.attributionDays ?? PARTNER_LINK_ATTRIBUTION_DAYS,
        sortOrder: dto.sortOrder ?? 0,
        isActive: dto.isActive ?? true,
      }),
    );
    if (dto.isDefault && saved.isActive) await this.makeDefaultTier(saved);
    return saved;
  }

  /**
   * "Hạng đối tác" for the admin (doitac-1410 #059, #060): every tier, the
   * inactive ones too — "Trạng thái" is a column, not a filter — with how
   * many partners sit on each.
   */
  async adminListTiers(): Promise<
    (PartnerTierEntity & { partnerCount: number })[]
  > {
    const tiers = await this.tierRepository.find({
      order: { partnerType: 'ASC', sortOrder: 'ASC', id: 'ASC' },
    });
    const counts: { partnerType: string; tierCode: string; n: number }[] =
      await this.dataSource.query(
        `SELECT "partnerType", "tierCode", COUNT(*)::int AS n
           FROM partner
          WHERE "deletedAt" IS NULL AND "tierCode" IS NOT NULL
          GROUP BY 1, 2`,
      );
    return tiers.map((tier) =>
      Object.assign(tier, {
        partnerCount:
          counts.find(
            (c) =>
              c.partnerType === tier.partnerType &&
              c.tierCode === tier.tierCode,
          )?.n ?? 0,
      }),
    );
  }

  /** The tier a new partner of this type starts on, if one is set (#059). */
  async defaultTierCode(partnerType: string): Promise<string | null> {
    const tier = await this.tierRepository.findOne({
      where: {
        partnerType: partnerType as PartnerTypeEnum,
        isDefault: true,
        isActive: true,
      },
    });
    return tier?.tierCode ?? null;
  }

  /** Only one "Hạng mặc định" per partner type (#059). */
  private async makeDefaultTier(tier: PartnerTierEntity): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await manager.query(
        `UPDATE partner_tier SET "isDefault" = false
          WHERE "partnerType" = $1 AND id <> $2 AND "isDefault"`,
        [tier.partnerType, tier.id],
      );
      await manager.query(
        `UPDATE partner_tier SET "isDefault" = true WHERE id = $1`,
        [tier.id],
      );
    });
    tier.isDefault = true;
  }

  private async assertTierCodeFree(
    partnerType: string,
    tierCode: string,
    exceptId?: number,
  ): Promise<void> {
    if (!tierCode) throw new BadRequestException('Vui lòng nhập mã hạng.');
    const [taken] = await this.dataSource.query(
      `SELECT id FROM partner_tier
        WHERE "partnerType" = $1 AND LOWER("tierCode") = LOWER($2)
          AND ($3::int IS NULL OR id <> $3)`,
      [partnerType, tierCode, exceptId ?? null],
    );
    if (taken) {
      throw new ConflictException(
        `Mã hạng ${tierCode} đã có, vui lòng chọn mã khác.`,
      );
    }
  }

  async findAllTiers(
    partnerType?: PartnerTypeEnum,
  ): Promise<PartnerTierEntity[]> {
    return this.tierRepository.find({
      where: { isActive: true, ...(partnerType && { partnerType }) },
      order: { sortOrder: 'ASC' },
    });
  }

  async updateTier(
    id: number,
    dto: UpdatePartnerTierDto,
  ): Promise<PartnerTierEntity> {
    const tier = await this.tierRepository.findOne({ where: { id } });
    if (!tier) throw new NotFoundException(`Tier ${id} not found`);

    // A new code (doitac-1410 #059): the partners on the tier follow it, or
    // they would be left on a code that no longer exists.
    const newCode = dto.tierCode?.trim();
    if (newCode && newCode !== tier.tierCode) {
      await this.assertTierCodeFree(tier.partnerType, newCode, tier.id);
      const oldCode = tier.tierCode;
      await this.dataSource.transaction(async (manager) => {
        await manager.query(
          `UPDATE partner_tier SET "tierCode" = $1 WHERE id = $2`,
          [newCode, tier.id],
        );
        await manager.query(
          `UPDATE partner SET "tierCode" = $1
            WHERE "partnerType" = $2 AND "tierCode" = $3`,
          [newCode, tier.partnerType, oldCode],
        );
      });
      tier.tierCode = newCode;
    }

    Object.assign(tier, {
      ...(dto.tierName !== undefined && { tierName: dto.tierName }),
      ...(dto.minVolumeVnd !== undefined && { minVolumeVnd: dto.minVolumeVnd }),
      ...(dto.commissionPercent !== undefined && {
        commissionPercent: dto.commissionPercent,
      }),
      ...(dto.minDepositVnd !== undefined && {
        minDepositVnd: dto.minDepositVnd,
      }),
      ...(dto.costMarkupPercent !== undefined && {
        costMarkupPercent: dto.costMarkupPercent,
      }),
      ...(dto.costMarkupRanges !== undefined && {
        costMarkupRanges: normalizeCostMarkupRanges(dto.costMarkupRanges),
      }),
      ...(dto.isInternal !== undefined && { isInternal: dto.isInternal }),
      ...(dto.attributionDays !== undefined && {
        attributionDays: dto.attributionDays,
      }),
      ...(dto.maxDiscountPercent !== undefined && {
        maxDiscountPercent: dto.maxDiscountPercent,
      }),
      ...(dto.sortOrder !== undefined && { sortOrder: dto.sortOrder }),
      ...(dto.isActive !== undefined && { isActive: dto.isActive }),
    });
    // An inactive tier cannot be where new partners start.
    if (!tier.isActive || dto.isDefault === false) tier.isDefault = false;
    const saved = await this.tierRepository.save(tier);
    if (dto.isDefault && saved.isActive) await this.makeDefaultTier(saved);
    return saved;
  }

  async removeTier(id: number): Promise<void> {
    await this.tierRepository.softDelete(id);
  }

  // ───────────────────────── Public link click tracking ─────────────────────────

  async recordClick(
    code: string,
    meta: {
      ipHash?: string | null;
      userAgent?: string | null;
      referrer?: string | null;
      visitorId?: string | null;
      /** What the storefront saw of the request (doitac-3010 #020). */
      botFlags?: readonly unknown[] | null;
    },
  ): Promise<{
    targetPath: string | null;
    /** Null when the hit was not recorded (too many from one network). */
    clickId: string | null;
    clickToken: string | null;
  } | null> {
    const link = await this.linkRepository.findOne({
      where: { code: sameLinkCode(code), status: PartnerLinkStatusEnum.ACTIVE },
    });
    if (!link) return null;

    // One visit, one click (vande #079). Pressing Enter on the link counted 2:
    // the browser's address bar fetches the page ahead (prefetch / prerender)
    // and then loads it for real. The same device on the same link within a few
    // seconds is that one visit — it gets the click already recorded.
    const deviceHash = partnerDeviceFingerprint(meta.ipHash, meta.userAgent);
    if (deviceHash) {
      const recent = await this.linkClickRepository.findOne({
        where: {
          linkId: link.id,
          deviceHash,
          clickedAt: MoreThan(new Date(Date.now() - DUPLICATE_CLICK_WINDOW_MS)),
        },
        order: { clickedAt: 'DESC' },
      });
      if (recent?.clickId) {
        return {
          targetPath: link.targetPath ?? null,
          clickId: recent.clickId,
          clickToken: signClickToken(recent.clickId),
        };
      }
    }

    // How often this network has been clicking (doitac-3010 #020): a person
    // opens a few links, a script opens hundreds. Past the hard limit the hit
    // is sent on its way but not counted at all — no click, no cookie.
    const botFlags = knownBotFlags(meta.botFlags);
    if (meta.ipHash) {
      const recentFromNetwork = await this.linkClickRepository.count({
        where: {
          ipHash: meta.ipHash,
          clickedAt: MoreThan(new Date(Date.now() - CLICK_RATE_WINDOW_MS)),
        },
      });
      if (recentFromNetwork >= CLICK_RATE_HARD_LIMIT) {
        this.logger?.warn(
          `Link ${link.id}: click not recorded, ${recentFromNetwork} clicks from one network in 10 minutes`,
        );
        return {
          targetPath: link.targetPath ?? null,
          clickId: null,
          clickToken: null,
        };
      }
      if (recentFromNetwork >= CLICK_RATE_SOFT_LIMIT) {
        botFlags.push('high_rate');
      }
    }
    const botScore = clickBotScore(botFlags);

    // Minted here, on the server, and handed back so the redirect can carry it
    // in the URL (#039). 32 hex characters: guessing one would mean guessing a
    // click that really happened.
    const clickId = randomBytes(16).toString('hex');

    await this.linkClickRepository.save(
      this.linkClickRepository.create({
        linkId: link.id,
        ipHash: meta.ipHash ?? null,
        userAgent: meta.userAgent ?? null,
        referrer: meta.referrer ?? null,
        visitorId: meta.visitorId ?? null,
        clickId,
        deviceHash,
        signed: true,
        botScore,
        botFlags: botFlags.length ? botFlags.join(',') : null,
      }),
    );
    await this.linkRepository.increment({ id: link.id }, 'clickCount', 1);
    // For "Lần nhấp gần nhất" (doitac-1410 #018). Never at the cost of the
    // redirect the customer is waiting on.
    try {
      await this.linkRepository.update(
        { id: link.id },
        { lastClickedAt: new Date() },
      );
    } catch (err) {
      this.logger?.error(
        `Link ${link.id} last click not stamped: ${(err as Error).message}`,
      );
    }

    // The browser keeps the signed token, never the bare id (doitac-1410 #026).
    return {
      targetPath: link.targetPath ?? null,
      clickId,
      clickToken: signClickToken(clickId),
    };
  }

  /** Where an active link points, with no click recorded (doitac-1410 #026). */
  /**
   * Whether the click an order came through looked like a bot (doitac-3010
   * #020): its score and reasons, or null for a human-looking click, a click
   * from before scoring, or no click at all.
   */
  async clickBotSignals(
    clickValue?: string | null,
  ): Promise<{ score: number; flags: string[] } | null> {
    const id = this.clickIdOf(clickValue);
    if (!id) return null;
    const click = await this.linkClickRepository.findOne({
      where: { clickId: id },
    });
    const score = Number(click?.botScore ?? 0);
    if (score < CLICK_BOT_SUSPECT_SCORE) return null;
    return {
      score,
      flags: (click?.botFlags ?? '').split(',').filter(Boolean),
    };
  }

  /**
   * The landing page saying it was really shown (doitac-3010 #018, rule 2).
   *
   * The /go redirect counts a raw click the moment it is hit — and a HEAD, a
   * bot or a prefetch hits it too. Only a page that loaded in a real browser
   * calls this, with the signed click from its own cookie, so only this makes
   * the click valid. Once per click, within a few minutes of it, and from the
   * browser that clicked.
   */
  async confirmClick(
    clickToken: string | null | undefined,
    meta: { userAgent?: string | null } = {},
  ): Promise<{ confirmed: boolean; reason?: string }> {
    const id = isClickToken(clickToken) ? verifyClickToken(clickToken) : null;
    if (!id) return { confirmed: false, reason: 'invalid_token' };

    const click = await this.linkClickRepository.findOne({
      where: { clickId: id },
    });
    if (!click || !click.signed) {
      return { confirmed: false, reason: 'unknown_click' };
    }
    if (click.confirmedAt) return { confirmed: false, reason: 'already' };
    if (Date.now() - click.clickedAt.getTime() > CLICK_CONFIRM_WINDOW_MS) {
      return { confirmed: false, reason: 'too_late' };
    }
    if (
      click.userAgent &&
      meta.userAgent &&
      click.userAgent.trim() !== meta.userAgent.trim()
    ) {
      return { confirmed: false, reason: 'other_browser' };
    }

    // Conditional, so two tabs confirming at once count once.
    const result = await this.linkClickRepository.update(
      { id: click.id, confirmedAt: IsNull() },
      { confirmedAt: new Date() },
    );
    if (!result.affected) return { confirmed: false, reason: 'already' };
    await this.linkRepository.increment(
      { id: click.linkId },
      'validClickCount',
      1,
    );
    return { confirmed: true };
  }

  async linkTarget(
    code: string,
  ): Promise<{ targetPath: string | null } | null> {
    const link = await this.linkRepository.findOne({
      where: { code: sameLinkCode(code), status: PartnerLinkStatusEnum.ACTIVE },
    });
    return link ? { targetPath: link.targetPath ?? null } : null;
  }

  /**
   * The click id a browser value stands for (doitac-1410 #026): the id inside a
   * genuine signed token, or — for a click minted before tokens — the bare id.
   * A forged token is nothing.
   */
  private clickIdOf(value?: string | null): string | null {
    const raw = value?.trim();
    if (!raw) return null;
    if (isClickToken(raw)) return verifyClickToken(raw);
    return /^[0-9a-f]{16,64}$/.test(raw) ? raw : null;
  }

  /**
   * Bind the click in the visitor's signed cookie to their account (#034,
   * doitac-1410 #026) — the cookie is server-set and HttpOnly, so the storefront
   * passes the token itself rather than a link code anyone could type.
   */
  async bindClickToMember(
    userId: number,
    clickToken: string,
  ): Promise<{ partnerId: number; linkId: number } | null> {
    if (!isClickToken(clickToken)) return null;
    const resolved = await this.resolveClickForAttribution(clickToken);
    if (!resolved) return null;
    await this.saveMemberAttribution(
      userId,
      resolved.partnerId,
      resolved.linkId,
    );
    return resolved;
  }

  /**
   * Whether this device clicked this link inside the window (doitac-1410
   * #026). A plain link code and time from an old cookie are anybody's to
   * type; a click from the same network and browser is not.
   */
  private async linkClickedFromDevice(
    linkId: number,
    ipHash: string | null | undefined,
    userAgent: string | null | undefined,
    since: Date,
  ): Promise<boolean> {
    const deviceHash = partnerDeviceFingerprint(ipHash, userAgent);
    if (!deviceHash) return false;
    const click = await this.linkClickRepository.findOne({
      where: { linkId, deviceHash, clickedAt: MoreThan(since) },
    });
    return Boolean(click);
  }

  // ───────────────────────── Partner portal read models ─────────────────────────

  /**
   * Orders attributed to this partner, newest first — the "Đơn hàng" screen.
   *
   * Read-only across modules, so it goes through `dataSource` rather than
   * pulling the orders repositories into this module.
   */
  async getMyOrders(
    partnerId: number | null,
    limit = 50,
    filters: {
      search?: string;
      status?: string;
      /** Chỉ lấy đơn đặt trong khoảng này. */
      from?: Date;
      to?: Date;
      /**
       * Chỉ lấy đơn có hoa hồng được DUYỆT trong khoảng này — file đối soát
       * tháng (doitac-0911 #004).
       */
      creditedFrom?: Date;
      creditedTo?: Date;
      // The admin's "Đơn hàng đối tác" filters (doitac-1410 #058):
      planName?: string;
      iccid?: string;
      /** The customer's account email, or the one the eSIM was sent to. */
      email?: string;
      /** "Nguồn ghi nhận": link, coupon, or a customer tied to the partner. */
      source?: string;
    } = {},
  ): Promise<PartnerOrderRowDto[]> {
    // A null partner is the admin's view of every marketing partner at once
    // (#071); the screen is the same, only the scope is wider.
    // A pasted "#ORD-…" still finds the order (#057, test round 4).
    const search = filters.search?.trim().replace(/^#+\s*/, '') || null;
    const status = filters.status?.trim() || null;
    const text = (value?: string) => value?.trim() || null;
    const source = ['link', 'coupon', 'member'].includes(filters.source ?? '')
      ? filters.source!
      : null;
    const rows = await this.dataSource.query(
      `SELECT o."orderNumber",
              o.status,
              pa.id AS "partnerId",
              -- A company by its own name (doitac-1410 #058).
              CASE WHEN pa."legalType" = 'company' AND pa."companyName" IS NOT NULL
                   THEN pa."companyName" ELSE pa."contactName" END AS "partnerName",
              ${ORDER_REVENUE_SQL} AS "vndPrice",
              COALESCE(o."refundedAmountVnd", 0) AS "refundedAmountVnd",
              o."createdAt",
              c."commissionVnd",
              c.status AS "commissionStatus",
              c."rejectionReason" AS "rejectionReason",
              l.code   AS "linkCode",
              -- The rate the order earns at (#026). Taken from the rate
              -- recorded with the commission; else read back from the money
              -- against the value LEFT after refunds — dividing by the
              -- original value turned 7% into 5.8% after a partial refund
              -- (#056, test round 4).
              COALESCE(
                c."commissionPercentSnapshot",
                CASE
                  WHEN c."commissionVnd" IS NOT NULL
                   AND ${ORDER_REVENUE_SQL} - COALESCE(o."refundedAmountVnd", 0) > 0
                  THEN ROUND(c."commissionVnd" * 100.0
                             / (${ORDER_REVENUE_SQL} - COALESCE(o."refundedAmountVnd", 0)), 4)
                END
              ) AS "commissionPercent",
              -- Which of the partner's discount codes brought the order, when
              -- it came in through a code rather than a link (#024).
              o."couponCode" AS "couponCode",
              -- What the code gave the customer (doitac-1410 #021): its rule,
              -- and the money it took off this order.
              o."couponDiscountVndAmount" AS "couponDiscountVnd",
              (SELECT cp."discountType" FROM coupon cp
               WHERE cp.code = o."couponCode") AS "couponDiscountType",
              (SELECT CASE WHEN cp."discountType" = 'fixed'
                           THEN cp."discountAmount" ELSE cp."discountPercent" END
               FROM coupon cp WHERE cp.code = o."couponCode") AS "couponDiscountValue",
              COALESCE(
                json_agg(
                  json_build_object(
                    'planName', ${planNameWithDaysSql()},
                    'quantity', oi.quantity,
                    -- Per-line price and whether this particular product came
                    -- back (#023): an order can be half refunded, and the
                    -- partner needs to see which half.
                    'vndPrice', oi."vndPrice",
                    'refunded', oi.status = 'refunded',
                    -- eSIMs of this line refunded one by one (#056, test
                    -- round 4) — the line itself stays as it was.
                    'refundedQuantity', (
                      SELECT count(*)::int FROM esim re
                      WHERE re."orderItemId" = oi.id AND re.status = 'refunded'
                    )
                  ) ORDER BY oi.id
                ) FILTER (WHERE oi.id IS NOT NULL),
                '[]'
              ) AS items,
              -- eSIMs the customer kept: refunded ones no longer count (#056).
              (
                SELECT count(*)::int FROM esim e
                JOIN order_item oi2 ON oi2.id = e."orderItemId"
                WHERE oi2."orderId" = o.id
                  AND COALESCE(e.status, '') <> 'refunded'
              ) AS "esimCount",
              -- The partner buying through their own link (#095).
              (o."userId" IS NOT NULL AND o."userId" = pa."userId") AS "isSelfReferral",
              -- New to THIS partner: their first paid order through this
              -- partner, whatever they bought from esim.vn before ("cũ ta, mới
              -- người ấy", #014 test round 4). Same rule as the dashboard tile
              -- so the two screens cannot disagree.
              NOT EXISTS (
                SELECT 1 FROM "order" prev
                WHERE prev."userId" = o."userId"
                  AND prev."attributedPartnerId" = o."attributedPartnerId"
                  AND prev.id <> o.id
                  AND prev."deletedAt" IS NULL
                  AND prev.status IN ('paid', 'completed')
                  AND prev."createdAt" < o."createdAt"
              ) AS "isNewCustomer"
       FROM "order" o
       JOIN partner pa ON pa.id = o."attributedPartnerId"
       LEFT JOIN order_item oi ON oi."orderId" = o.id
       LEFT JOIN plan p ON p.id = oi."planId"
       LEFT JOIN order_partner_commission c ON c."orderId" = o.id
       LEFT JOIN partner_link l ON l.id = c."linkId"
       WHERE ($1::int IS NULL OR o."attributedPartnerId" = $1)
         AND o."deletedAt" IS NULL
         -- Top-ups are the customer's business with their own eSIM, not the
         -- partner's referral (#025).
         AND o."orderType" <> '${TOPUP_ORDER_TYPE}'
         AND ($3::text IS NULL OR o.status = $3)
         -- doitac-3010 #039: one box for the order, ICCID, email and product.
         AND ($4::text IS NULL
              OR o."orderNumber" ILIKE '%' || $4 || '%'
              OR o."couponCode" ILIKE '%' || $4 || '%'
              OR o."deliveryEmail" ILIKE '%' || $4 || '%'
              OR EXISTS (SELECT 1 FROM "user" su
                          WHERE su.id = o."userId" AND su.email ILIKE '%' || $4 || '%')
              OR EXISTS (SELECT 1 FROM order_item si JOIN plan sp ON sp.id = si."planId"
                          WHERE si."orderId" = o.id
                            AND (sp.name ILIKE '%' || $4 || '%'
                                 OR sp."standardName" ILIKE '%' || $4 || '%'))
              OR EXISTS (SELECT 1 FROM order_item si JOIN esim se ON se."orderItemId" = si.id
                          WHERE si."orderId" = o.id AND se.iccid ILIKE '%' || $4 || '%'))
         AND ($5::timestamptz IS NULL OR o."createdAt" >= $5)
         AND ($6::timestamptz IS NULL OR o."createdAt" < $6)
         -- doitac-1410 #058. EXISTS, so an order still lists every product.
         AND (
           $7::text IS NULL
           OR EXISTS (SELECT 1 FROM order_item fi JOIN plan fp ON fp.id = fi."planId"
                       WHERE fi."orderId" = o.id AND fp.name ILIKE '%' || $7 || '%')
         )
         AND (
           $8::text IS NULL
           OR EXISTS (SELECT 1 FROM order_item fi JOIN esim fe ON fe."orderItemId" = fi.id
                       WHERE fi."orderId" = o.id AND fe.iccid ILIKE '%' || $8 || '%')
         )
         AND (
           $9::text IS NULL
           OR o."deliveryEmail" ILIKE '%' || $9 || '%'
           OR EXISTS (SELECT 1 FROM "user" fu
                       WHERE fu.id = o."userId" AND fu.email ILIKE '%' || $9 || '%')
         )
         AND (
           $10::text IS NULL
           OR ($10 = 'link' AND c."linkId" IS NOT NULL)
           OR ($10 = 'coupon' AND c."linkId" IS NULL AND o."couponCode" IS NOT NULL)
           OR ($10 = 'member' AND c."linkId" IS NULL AND o."couponCode" IS NULL)
         )
         AND ($11::timestamptz IS NULL OR (${creditedInPeriodSql('$11', '$12')}))
       GROUP BY o.id, c."commissionVnd", c."commissionPercentSnapshot", c.status, c."rejectionReason", c."linkId", l.code, pa.id, pa."userId"
       ORDER BY o."createdAt" DESC
       LIMIT $2`,
      [
        partnerId,
        limit,
        status,
        search,
        filters.from ?? null,
        filters.to ?? null,
        text(filters.planName),
        text(filters.iccid),
        text(filters.email),
        source,
        filters.creditedFrom ?? null,
        filters.creditedTo ?? null,
      ],
    );

    return rows.map((r: Record<string, any>) => {
      const commissionStatus = r.commissionStatus ?? null;
      const originalCommissionVnd =
        r.commissionVnd == null ? null : Number(r.commissionVnd);
      // A full refund takes the whole commission back, so the order earns
      // 0đ, like its revenue (doitac-0911 #004); the record keeps the old
      // figure for the history.
      const commissionVnd =
        originalCommissionVnd == null
          ? null
          : commissionStatus === 'reversed'
            ? 0
            : originalCommissionVnd;
      const { validity, invalidReason } = classifyPartnerOrder(
        r.status,
        commissionStatus,
        Boolean(r.isSelfReferral),
      );

      // Revenue net of what the customer got back (#018): a partly refunded
      // order is not worth what it was rung up at, and the commission beside
      // it has already been adjusted the same way.
      const refundedVnd = Number(r.refundedAmountVnd ?? 0);
      const grossVnd = Number(r.vndPrice ?? 0);

      return {
        orderNumber: r.orderNumber,
        partnerId: Number(r.partnerId ?? 0),
        partnerName: r.partnerName ?? null,
        status: r.status,
        vndPrice: Math.max(0, grossVnd - refundedVnd),
        grossVndPrice: grossVnd,
        refundedVnd,
        createdAt: r.createdAt,
        commissionVnd,
        originalCommissionVnd,
        commissionPercent:
          r.commissionPercent == null ? null : Number(r.commissionPercent),
        commissionStatus,
        rejectionReason: r.rejectionReason ?? null,
        linkCode: r.linkCode ?? null,
        couponCode: r.couponCode ?? null,
        couponDiscountType: r.couponCode
          ? (r.couponDiscountType ?? null)
          : null,
        couponDiscountValue:
          r.couponCode && r.couponDiscountValue != null
            ? Number(r.couponDiscountValue)
            : null,
        couponDiscountVnd: r.couponCode
          ? Number(r.couponDiscountVnd ?? 0)
          : null,
        customerType: r.isNewCustomer ? 'new' : 'returning',
        esimCount: Number(r.esimCount ?? 0),
        items: r.items ?? [],
        validity,
        invalidReason,
      };
    });
  }

  /**
   * The partner's attributed orders as a spreadsheet (#027).
   *
   * Built from the same read model as the screen, so the file cannot disagree
   * with the list: revenue net of refunds, commission net of reversals, and no
   * top-ups (#025).
   */
  async exportMyOrdersToExcel(partnerId: number): Promise<Buffer> {
    const orders = await this.getMyOrders(partnerId, 5000);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'esim.vn';
    workbook.created = new Date();

    const sheet = workbook.addWorksheet('Đơn hàng');
    sheet.columns = [
      { header: 'Mã đơn hàng', key: 'orderNumber', width: 28 },
      { header: 'Tên sản phẩm', key: 'products', width: 40 },
      { header: 'Giá trị doanh thu (VND)', key: 'revenue', width: 22 },
      { header: 'Nguồn ghi nhận', key: 'source', width: 24 },
      { header: 'Khách hàng', key: 'customer', width: 16 },
      { header: 'Số lượng eSIM', key: 'esimCount', width: 14 },
      { header: 'Mức % hoa hồng', key: 'commissionPercent', width: 16 },
      { header: 'Tiền hoa hồng (VND)', key: 'commission', width: 20 },
      { header: 'Trạng thái', key: 'status', width: 18 },
      { header: 'Ngày đặt hàng', key: 'createdAt', width: 20 },
    ];
    sheet.getRow(1).font = { bold: true };

    const statusLabels: Record<string, string> = {
      pending: 'Chờ xác nhận',
      credited: 'Đã duyệt',
      reversed: 'Đơn hoàn tiền',
    };

    for (const order of orders) {
      sheet.addRow({
        orderNumber: order.orderNumber,
        products: order.items
          .map((item) =>
            item.refunded
              ? `${item.planName} (đã hoàn)`
              : `${item.planName}${item.quantity > 1 ? ` x${item.quantity}` : ''}`,
          )
          .join(' + '),
        revenue: Number(order.vndPrice ?? 0),
        source: order.linkCode
          ? `Link: /go/${order.linkCode}`
          : order.couponCode
            ? couponSourceLabel(order.couponCode, order)
            : '—',
        customer: order.customerType === 'new' ? 'Khách mới' : 'Khách quay lại',
        esimCount: Number(order.esimCount ?? 0),
        commissionPercent:
          order.commissionPercent == null
            ? ''
            : Number(order.commissionPercent),
        commission: Number(order.commissionVnd ?? 0),
        status:
          statusLabels[order.commissionStatus ?? ''] ??
          'Không phát sinh hoa hồng',
        createdAt: new Date(order.createdAt),
      });
    }

    sheet.getColumn('revenue').numFmt = '#,##0';
    sheet.getColumn('commission').numFmt = '#,##0';
    sheet.getColumn('createdAt').numFmt = 'dd/mm/yyyy hh:mm';

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  /**
   * One attributed order in full, with how it came to be attributed (#026).
   *
   * The timeline answers the question a partner actually asks when a commission
   * looks wrong: when did this customer touch my link, when did they buy, when
   * did the eSIM start, and when was the money approved or taken back.
   */
  async getMyOrderDetail(partnerId: number, orderNumber: string) {
    const [row] = await this.dataSource.query(
      `SELECT o.id,
              o."orderNumber",
              o.status,
              o."createdAt",
              o."refundedAmountVnd",
              ${ORDER_REVENUE_SQL} AS "revenueVnd",
              c."commissionVnd",
              c."reversedCommissionVnd",
              c.status AS "commissionStatus",
              c."rejectionReason",
              c."linkId",
              l.code AS "linkCode",
              o."couponCode",
              credit."createdAt" AS "creditedAt",
              reversal."createdAt" AS "reversedAt",
              (
                SELECT MIN(e."activatedAt") FROM esim e
                JOIN order_item oi ON oi.id = e."orderItemId"
                WHERE oi."orderId" = o.id
              ) AS "activatedAt",
              (
                SELECT bool_or(p.provider = 'viettel' OR p."isLocalInventory")
                FROM order_item oi
                JOIN plan p ON p.id = oi."planId"
                WHERE oi."orderId" = o.id
              ) AS "activatesOnPurchase",
              (
                SELECT MAX(k."clickedAt") FROM partner_link_click k
                WHERE k."linkId" = c."linkId" AND k."clickedAt" <= o."createdAt"
              ) AS "clickedAt",
              COALESCE(
                json_agg(
                  json_build_object(
                    'planName', ${planNameWithDaysSql('p2', 'oi2')},
                    'quantity', oi2.quantity,
                    'vndPrice', oi2."vndPrice",
                    'refunded', oi2.status = 'refunded',
                    -- eSIMs of the line given back one by one (doitac-1410 #020).
                    'refundedQuantity', (
                      SELECT count(*)::int FROM esim re
                      WHERE re."orderItemId" = oi2.id AND re.status = 'refunded'
                    )
                  ) ORDER BY oi2.id
                ) FILTER (WHERE oi2.id IS NOT NULL),
                '[]'
              ) AS items,
              -- Every refund of the order, for "Lịch sử ghi nhận" (#020).
              (
                SELECT COALESCE(
                  json_agg(
                    json_build_object(
                      'at', r."createdAt",
                      'amountVnd', r."amountVnd",
                      'esimCount', r."esimCount"
                    ) ORDER BY r."createdAt"
                  ),
                  '[]'
                )
                FROM order_refund r
                WHERE r."orderId" = o.id AND r.status = 'completed'
              ) AS refunds
       FROM "order" o
       LEFT JOIN order_partner_commission c ON c."orderId" = o.id
       LEFT JOIN partner_link l ON l.id = c."linkId"
       LEFT JOIN partner_wallet_transaction credit ON credit.id = c."rewardTransactionId"
       LEFT JOIN partner_wallet_transaction reversal ON reversal.id = c."reversedTransactionId"
       LEFT JOIN order_item oi2 ON oi2."orderId" = o.id
       LEFT JOIN plan p2 ON p2.id = oi2."planId"
       WHERE o."attributedPartnerId" = $1
         AND o."orderNumber" = $2
         AND o."deletedAt" IS NULL
       GROUP BY o.id, c."commissionVnd", c."reversedCommissionVnd", c.status,
                c."rejectionReason", c."linkId", l.code, credit."createdAt",
                reversal."createdAt"`,
      [partnerId, orderNumber],
    );

    if (!row) throw new NotFoundException('Không tìm thấy đơn hàng.');

    const revenueVnd = Number(row.revenueVnd ?? 0);
    const refundedVnd = Number(row.refundedAmountVnd ?? 0);
    // A full refund leaves the order 0đ of commission (doitac-0911 #004).
    const commissionVnd =
      row.commissionVnd == null
        ? null
        : row.commissionStatus === 'reversed'
          ? 0
          : Number(row.commissionVnd);
    // After a partial refund the commission left is the rate on what the
    // customer kept, so the rate is read against that — not against the
    // whole order, which showed 7% as 5.8% (doitac-1410 #020).
    const keptVnd = Math.max(0, revenueVnd - refundedVnd);

    return {
      orderNumber: row.orderNumber,
      status: row.status,
      createdAt: row.createdAt,
      items: row.items ?? [],
      revenueVnd,
      refundedVnd,
      commissionVnd,
      // Read back from the money rather than the tier, so a rate that changed
      // after the order still shows what this order actually paid.
      commissionPercent:
        commissionVnd && keptVnd > 0
          ? Math.round((commissionVnd / keptVnd) * 1000) / 10
          : null,
      refunds: ((row.refunds ?? []) as Array<Record<string, unknown>>).map(
        (r) => ({
          at: r.at as string,
          amountVnd: Number(r.amountVnd ?? 0),
          esimCount: r.esimCount == null ? null : Number(r.esimCount),
        }),
      ),
      commissionStatus: row.commissionStatus ?? null,
      /** Why the order earned nothing, when it was refused (doitac-1410 #027). */
      rejectionReason: row.rejectionReason ?? null,
      source: row.linkCode
        ? { type: 'link' as const, code: row.linkCode }
        : { type: 'coupon' as const, code: row.couponCode ?? null },
      timeline: {
        /** Last click on the link before the order — the visit we attribute to. */
        clickedAt: row.clickedAt ?? null,
        placedAt: row.createdAt,
        /**
         * Viettel and domestic-inventory eSIMs are usable the moment the order
         * goes through, so they count as activated then (#026).
         */
        activatedAt:
          row.activatedAt ?? (row.activatesOnPurchase ? row.createdAt : null),
        creditedAt: row.creditedAt ?? null,
        reversedAt: row.reversedAt ?? null,
      },
    };
  }

  /**
   * A discount the partner funds out of their own commission (#028).
   *
   * The cap is the whole idea: a partner decides how to split the commission
   * they already earn — keep it, or hand part of it to the customer as a
   * discount. The two shares always add up to the original commission, so a
   * code may not give away more than the partner's own rate.
   *
   * Partner codes are never advertised on the cart page: the customer types in
   * the one their KOL gave them, while the house's own codes keep showing.
   */
  async createMyCoupon(partnerId: number, dto: CreatePartnerCouponDto) {
    const partner = await this.getPartnerOrThrowById(partnerId);
    this.assertMayAffiliate(partner, 'mã giảm giá');
    this.assertPartnerActive(partner, 'mã giảm giá');

    const tier = partner.tierCode
      ? await this.tierRepository.findOne({
          where: {
            partnerType: partner.partnerType,
            tierCode: partner.tierCode,
          },
        })
      : null;
    const commissionPercent = Number(tier?.commissionPercent ?? 0);

    if (commissionPercent <= 0) {
      throw new UnprocessableEntityException({
        status: HttpStatus.UNPROCESSABLE_ENTITY,
        errors: {
          discountPercent:
            'Tài khoản của bạn chưa được gán hạng nên chưa có hoa hồng để chia cho khách.',
        },
      });
    }

    if (dto.discountPercent > commissionPercent) {
      throw new UnprocessableEntityException({
        status: HttpStatus.UNPROCESSABLE_ENTITY,
        errors: {
          discountPercent: `Mức giảm tối đa bằng đúng tỷ lệ hoa hồng của bạn (${commissionPercent}%). Phần giữ lại cộng phần nhường khách luôn bằng hoa hồng gốc.`,
        },
      });
    }

    const code = dto.code.trim().toUpperCase();
    const taken = await this.couponRepository.findOne({
      where: { code },
      withDeleted: true,
    });
    if (taken) {
      throw new UnprocessableEntityException({
        status: HttpStatus.UNPROCESSABLE_ENTITY,
        errors: { code: 'Mã giảm giá này đã có người dùng.' },
      });
    }

    const coupon = await this.couponRepository.save(
      this.couponRepository.create({
        code,
        discountPercent: dto.discountPercent,
        discountType: 'percent',
        maxDiscountAmount: dto.maxDiscountAmount ?? null,
        minOrderAmount: dto.minOrderAmount ?? null,
        expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
        maxUsage: dto.maxUsage ?? null,
        maxUsagePerUser: dto.maxUsagePerUser ?? null,
        partnerId,
        isActive: true,
        // Never listed on the cart page — the customer types the one their
        // partner gave them.
        isPublic: false,
      } as Partial<CouponEntity>),
    );

    return {
      id: coupon.id,
      code: coupon.code,
      discountPercent: Number(coupon.discountPercent),
      commissionPercent,
      /** What is left for the partner once the customer's share is given. */
      keptPercent:
        Math.round((commissionPercent - dto.discountPercent) * 100) / 100,
    };
  }

  /** Turn one of the partner's own codes on or off (#028). */
  async setMyCouponActive(
    partnerId: number,
    couponId: number,
    isActive: boolean,
  ) {
    const coupon = await this.couponRepository.findOne({
      where: { id: couponId, partnerId },
    });
    if (!coupon) throw new NotFoundException('Không tìm thấy mã giảm giá.');
    if (coupon.suspendedAt) {
      throw new BadRequestException(
        'Mã đang bị đình chỉ vì tài khoản đang bị khóa, chưa thể bật/tắt.',
      );
    }

    coupon.isActive = isActive;
    await this.couponRepository.save(coupon);
    return { id: coupon.id, isActive: coupon.isActive };
  }

  /**
   * Discount codes owned by this partner, with how many of their attributed
   * orders actually used each code. The buyer-facing behaviour of the code is
   * unchanged; ownership only drives this reporting.
   */
  async getMyCoupons(partnerId: number) {
    const rows = await this.dataSource.query(
      `SELECT c.id,
              c.code,
              c."discountPercent",
              c."discountType",
              c."discountAmount",
              c."maxDiscountAmount",
              c."minOrderAmount",
              c."maxUsagePerUser",
              c."usageCount",
              c."maxUsage",
              c."expiresAt",
              c."isActive",
              c."suspendedAt",
              (
                SELECT COUNT(*)::int FROM "order" o
                WHERE o."attributedPartnerId" = $1
                  AND UPPER(o."couponCode") = UPPER(c.code)
                  AND o."deletedAt" IS NULL
                  AND o.status IN ('paid', 'completed')
              ) AS "myOrders",
              (
                SELECT COALESCE(SUM(o."couponDiscountVndAmount"), 0) FROM "order" o
                WHERE o."attributedPartnerId" = $1
                  AND UPPER(o."couponCode") = UPPER(c.code)
                  AND o."deletedAt" IS NULL
                  AND o.status IN ('paid', 'completed')
              ) AS "discountGivenVnd"
       FROM coupon c
       WHERE c."partnerId" = $1 AND c."deletedAt" IS NULL
       ORDER BY c."createdAt" DESC`,
      [partnerId],
    );

    return rows.map((r: Record<string, any>) => ({
      id: Number(r.id),
      code: r.code,
      discountPercent: Number(r.discountPercent ?? 0),
      // The terms of the code, so the partner can tell a customer exactly
      // what it gives (vande #054): % or a flat amount, the cap on a %, the
      // minimum order and how often one customer may use it.
      discountType: r.discountType === 'fixed' ? 'fixed' : 'percent',
      discountAmount: Number(r.discountAmount ?? 0),
      maxDiscountAmount:
        r.maxDiscountAmount == null ? null : Number(r.maxDiscountAmount),
      minOrderAmount:
        r.minOrderAmount == null ? null : Number(r.minOrderAmount),
      maxUsagePerUser:
        r.maxUsagePerUser == null ? null : Number(r.maxUsagePerUser),
      usageCount: Number(r.usageCount ?? 0),
      maxUsage: r.maxUsage == null ? null : Number(r.maxUsage),
      expiresAt: r.expiresAt ?? null,
      isActive: !!r.isActive,
      /** "Bị đình chỉ" while the partner is held or locked (doitac-1410 #004). */
      suspended: !!r.suspendedAt,
      myOrders: Number(r.myOrders ?? 0),
      discountGivenVnd: Number(r.discountGivenVnd ?? 0),
    }));
  }

  /** A partner's own tier review history, newest first — all of it, paged in the portal (doitac-3010 #030). */
  async getMyTierEvaluations(partnerId: number, limit = 1000) {
    return this.tierEvaluationRepository.find({
      where: { partnerId },
      order: { evaluatedAt: 'DESC' },
      take: limit,
    });
  }

  /**
   * Credit commissions whose 24h hold has passed (#019).
   *
   * Hourly rather than by the minute: the brief's promise is "sau 24h", and an
   * hour of slack on a payout that is reconciled monthly costs nobody anything.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async creditMaturedCommissions(): Promise<void> {
    const rows = await this.dataSource.query(
      `SELECT c."orderId"
       FROM order_partner_commission c
       JOIN "order" o ON o.id = c."orderId"
       WHERE c.status = $1
         AND o."deletedAt" IS NULL
         AND o.status IN ('paid', 'completed')
         AND o."createdAt" <= now() - INTERVAL '${COMMISSION_HOLD_HOURS} hours'
       LIMIT 500`,
      [OrderPartnerCommissionStatusEnum.PENDING],
    );

    let credited = 0;
    for (const row of rows as { orderId: number }[]) {
      try {
        await this.creditCommissionForOrder(row.orderId);
        credited += 1;
      } catch (error) {
        // One bad order must not stop the rest of the sweep.
        this.logger.error(
          `creditMaturedCommissions: order ${row.orderId} failed: ${(error as Error).message}`,
        );
      }
    }

    if (credited > 0) {
      this.logger.log(`Đã duyệt hoa hồng cho ${credited} đơn qua mốc 24h.`);
    }
  }

  /**
   * Dựng file .xlsx đối soát cho một đối tác (#006).
   *
   * Trả về null nếu dựng hỏng, và người gọi vẫn gửi email như cũ: mất file đính
   * kèm còn hơn mất cả thông báo đối soát của cả tháng chỉ vì một hồ sơ thiếu
   * dữ liệu.
   */
  private async buildReconciliationAttachment(
    partnerId: number,
    period: string,
    dates: { periodStart: Date; periodEnd: Date; issuedAt: Date },
    commissionVnd: number,
  ): Promise<{ filename: string; content: Buffer } | null> {
    try {
      const partner = await this.partnerRepository.findOne({
        where: { id: partnerId },
      });
      if (!partner) return null;

      const transactions = await this.partnerReconciliationTransactions(
        partnerId,
        period,
      );

      const partnerName = partner.companyName?.trim() || partner.contactName;
      const content = await buildReconciliationWorkbook({
        partyA: ESIM_COMPANY,
        // The esim.vn mark at the top left, as on the template (doitac-0911
        // #007); the statement still goes out without it.
        logo: reconciliationLogo(),
        ...this.statementPartyB(partner),
        periodStart: dates.periodStart,
        periodEnd: dates.periodEnd,
        issuedAt: dates.issuedAt,
        commissionVnd,
        vatPercent: RECONCILIATION_VAT_PERCENT,
        transactions,
      });

      // Thang-10-2026_Doi-soat-giao-dich_Hoang-Ha-Mobile_03-11-2026_22-24-34
      // (doitac-0911 #007): the partner's name, not an id nobody can read.
      const [year, month] = period.split('-');
      return {
        filename: downloadFilename(
          `Thang-${month}-${year}_Doi-soat-giao-dich_${fileNamePart(partnerName) || `Doi-tac-${partnerId}`}`,
        ),
        content,
      };
    } catch (err) {
      this.logger.error(
        `Reconciliation attachment for partner ${partnerId} (${period}) failed: ${
          (err as Error).message
        }`,
      );
      return null;
    }
  }

  /**
   * Các đơn đứng sau con số hoa hồng của một kỳ, cho sheet "Chi tiết giao dịch"
   * (#006).
   *
   * Dùng lại `getMyOrders` — chính read model của màn hình đơn hàng đối tác và
   * của file xuất Excel ở #027 — thay vì viết câu truy vấn song song. Một bảng
   * kê không cộng ra đúng con số trên biên bản hai bên ký còn tệ hơn là không
   * có bảng kê.
   */
  async partnerReconciliationTransactions(
    partnerId: number,
    period: string,
  ): Promise<ReconciliationTransaction[]> {
    // The orders whose commission was approved in the month, in Vietnam
    // time — the same set as the total on the statement (doitac-0911 #004).
    const { from, to } = reconciliationPeriodRange(period);

    const orders = await this.getMyOrders(partnerId, 5000, {
      creditedFrom: from,
      creditedTo: to,
    });

    // Cùng bộ nhãn với file xuất ở #027, để đối tác đọc hai file thấy giống nhau.
    const statusLabels: Record<string, string> = {
      pending: 'Chờ xác nhận',
      credited: 'Đã duyệt',
      reversed: 'Hoàn tiền',
      rejected: 'Không duyệt',
    };

    return (
      orders
        // Sắp xếp xuôi thời gian: biên bản đọc từ đầu kỳ tới cuối kỳ.
        .slice()
        .sort(
          (a, b) =>
            new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
        )
        .map((order) => ({
          orderNumber: order.orderNumber,
          products: (order.items ?? [])
            .map((item) =>
              item.refunded
                ? `${item.planName} (đã hoàn)`
                : `${item.planName}${item.quantity > 1 ? ` x${item.quantity}` : ''}`,
            )
            .join(' + '),
          revenueVnd: Number(order.vndPrice ?? 0),
          source: order.linkCode
            ? `Link - ${order.linkCode}`
            : order.couponCode
              ? `Mã - ${order.couponCode}`
              : '—',
          customer:
            order.customerType === 'new' ? 'Khách mới' : 'Khách quay lại',
          esims: Number(order.esimCount ?? 0),
          commissionPercent:
            order.commissionPercent == null
              ? null
              : Number(order.commissionPercent),
          commissionVnd: Number(order.commissionVnd ?? 0),
          status:
            statusLabels[order.commissionStatus ?? ''] ??
            'Không phát sinh hoa hồng',
          createdAt: new Date(order.createdAt),
        }))
    );
  }

  /**
   * One marketing partner's statement for one month (vande-1411 #047), the
   * figures and file of the monthly email, for the period an admin picks in
   * the partner's page. A month with no commission reads as zeros.
   */
  async commissionStatement(
    partnerId: number,
    period: string,
  ): Promise<{
    period: string;
    periodLabel: string;
    validOrders: number;
    esimsSold: number;
    viaCouponPercent: number;
    newCustomerPercent: number;
    refundPercent: number;
    revenueVnd: number;
    commissionVnd: number;
    status: string | null;
  }> {
    await this.getPartnerOrThrowById(partnerId);
    const { rows } = await this.adminListReconciliations({ period });
    const row = rows.find((r) => r.partnerId === Number(partnerId));
    const [year, month] = period.split('-');
    return {
      period,
      periodLabel: `Tháng ${month}/${year}`,
      validOrders: row?.validOrders ?? 0,
      esimsSold: row?.esimsSold ?? 0,
      viaCouponPercent: row?.viaCouponPercent ?? 0,
      newCustomerPercent: row?.newCustomerPercent ?? 0,
      refundPercent: row?.refundPercent ?? 0,
      revenueVnd: row?.revenueVnd ?? 0,
      commissionVnd: row?.commissionVnd ?? 0,
      status: row?.status ?? null,
    };
  }

  /** The month's first and last day, as the monthly email dates them. */
  private statementDates(period: string): {
    periodStart: Date;
    periodEnd: Date;
    issuedAt: Date;
  } {
    const [year, month] = period.split('-').map(Number);
    return {
      periodStart: new Date(year, month - 1, 1),
      periodEnd: new Date(year, month, 0),
      issuedAt: new Date(),
    };
  }

  /** The .xlsx of that statement (vande-1411 #047), as the email carries. */
  async commissionStatementWorkbook(
    partnerId: number,
    period: string,
  ): Promise<{ filename: string; content: Buffer }> {
    const statement = await this.commissionStatement(partnerId, period);
    const file = await this.buildReconciliationAttachment(
      partnerId,
      period,
      this.statementDates(period),
      statement.commissionVnd,
    );
    if (!file) {
      throw new BadRequestException('Không dựng được file đối soát.');
    }
    return file;
  }

  /**
   * Email that statement to the partner now (vande-1411 #047). Only the email:
   * the payout is raised by the monthly run, never by a resend.
   */
  async sendCommissionStatement(
    partnerId: number,
    period: string,
  ): Promise<{ sent: number }> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    if (!partner.contactEmail) return { sent: 0 };
    const statement = await this.commissionStatement(partnerId, period);
    const attachment = await this.buildReconciliationAttachment(
      partnerId,
      period,
      this.statementDates(period),
      statement.commissionVnd,
    );
    await this.mailService.sendPartnerReconciliationStatement({
      to: partner.contactEmail,
      contactName:
        partner.companyName?.trim() || partner.contactName || 'Quý đối tác',
      periodLabel: statement.periodLabel,
      validOrders: statement.validOrders,
      esimsSold: statement.esimsSold,
      viaCouponPercent: statement.viaCouponPercent,
      newCustomerPercent: statement.newCustomerPercent,
      refundPercent: statement.refundPercent,
      revenueVnd: statement.revenueVnd,
      commissionVnd: statement.commissionVnd,
      ...(attachment ? { attachment } : {}),
    });
    return { sent: 1 };
  }

  /**
   * Email each partner the previous month's statement (#076).
   *
   * Runs daily and does nothing on all but one day: the schedule is a setting,
   * so the cron cannot be the schedule. An admin choosing the 5th means "ngày
   * 5 của tháng N+1 gửi đối soát tháng N".
   *
   * One partner's send failing is one partner's email, not the whole run's, so
   * each is caught on its own.
   */
  @Cron(CronExpression.EVERY_DAY_AT_8AM)
  async sendScheduledReconciliationEmails(): Promise<void> {
    const settings = await this.getProgramSettings();
    if (!settings.reconciliationEmailEnabled) return;

    const today = new Date();
    if (today.getDate() !== settings.reconciliationEmailDayOfMonth) return;

    // The month that just ended — what the statement is about.
    const previous = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const period = `${previous.getFullYear()}-${String(
      previous.getMonth() + 1,
    ).padStart(2, '0')}`;
    const periodLabel = `Tháng ${String(previous.getMonth() + 1).padStart(
      2,
      '0',
    )}/${previous.getFullYear()}`;

    const { rows } = await this.adminListReconciliations({ period });

    // Ngày cuối của kỳ: ngày 0 của tháng kế tiếp.
    const periodEnd = new Date(
      previous.getFullYear(),
      previous.getMonth() + 1,
      0,
    );

    let sent = 0;
    for (const row of rows) {
      // The month's commission is claimed for the partner the moment the
      // statement goes out (doitac-1410 #012), whether or not they have an
      // email on file.
      try {
        await this.raisePayoutForReconciliation(
          row.partnerId,
          period,
          row.commissionVnd,
        );
      } catch (err) {
        this.logger.error(
          `Reconciliation payout for partner ${row.partnerId} (${period}) failed: ${
            (err as Error).message
          }`,
        );
      }
      // Only a partner ticked "Gửi email đối soát" (doitac-0911 #008).
      if (!row.contactEmail || !row.sendReconciliationEmail) continue;
      try {
        const attachment = await this.buildReconciliationAttachment(
          row.partnerId,
          period,
          { periodStart: previous, periodEnd, issuedAt: today },
          row.commissionVnd,
        );

        await this.mailService.sendPartnerReconciliationStatement({
          to: row.contactEmail,
          // A company by its own name (doitac-0911 #012).
          contactName: row.partnerName ?? row.contactName ?? 'Quý đối tác',
          periodLabel,
          validOrders: row.validOrders,
          esimsSold: row.esimsSold,
          viaCouponPercent: row.viaCouponPercent,
          newCustomerPercent: row.newCustomerPercent,
          refundPercent: row.refundPercent,
          revenueVnd: row.revenueVnd,
          commissionVnd: row.commissionVnd,
          ...(attachment ? { attachment } : {}),
        });
        sent++;
      } catch (err) {
        this.logger.error(
          `Reconciliation email for partner ${row.partnerId} (${period}) failed: ${
            (err as Error).message
          }`,
        );
      }
    }

    this.logger.log(
      `Reconciliation emails for ${period}: ${sent}/${rows.length} sent`,
    );

    // Partners buying on credit get what they owe for the month on the same
    // day (vande #056).
    const credit = await this.sendCreditStatements(period);
    this.logger.log(
      `Credit statements for ${period}: ${credit.sent}/${credit.partners} sent`,
    );
  }

  // ─────────────── "Không cần ký quỹ" — buying on credit (vande #056) ───────────────

  /**
   * Tick "Không cần ký quỹ" and set the "Hạn mức giao dịch" (vande #056).
   *
   * The wallet IS the credit line: switching it on fills the wallet to the
   * limit, a change of limit moves the wallet by the difference (what was
   * already spent this month stays spent), and switching it off takes back
   * whatever credit is left. The 1st of each month fills it to the limit again.
   *
   * A partner still holding their own deposit cannot be switched on: that
   * money would be mixed into the credit and billed back to them. The admin
   * pays it out or settles it first.
   */
  async setCreditLimit(
    id: number,
    dto: { noDepositRequired: boolean; creditLimitVnd?: number },
    adminId: number,
  ): Promise<PartnerEntity> {
    const partner = await this.adminFindById(id);
    if (partner.partnerType === PartnerTypeEnum.KOL) {
      throw new BadRequestException(
        'Đối tác tiếp thị không mua hàng bằng ví, không áp dụng hạn mức giao dịch.',
      );
    }
    const limit = Math.round(Number(dto.creditLimitVnd ?? 0));
    // Commission is credited to the same wallet, so the monthly refill would
    // swallow it, and the credit itself would read as withdrawable.
    if (dto.noDepositRequired && partner.canAffiliate) {
      throw new BadRequestException(
        'Đối tác đang được phân quyền affiliate (hoa hồng cộng vào ví). Tắt "Được phân quyền affiliate" trước khi chuyển sang "Không cần ký quỹ".',
      );
    }
    if (dto.noDepositRequired && !(limit > 0)) {
      throw new BadRequestException('Nhập hạn mức giao dịch lớn hơn 0.');
    }

    const wasOn = Boolean(partner.noDepositRequired);
    const oldLimit = wasOn ? Number(partner.creditLimitVnd ?? 0) : 0;
    const newLimit = dto.noDepositRequired ? limit : 0;

    await this.dataSource.transaction(async (manager) => {
      const balance = await this.lockedWalletBalance(partner.id, manager);
      if (!wasOn && dto.noDepositRequired && balance > 0) {
        throw new BadRequestException(
          `Đối tác còn ${balance.toLocaleString('vi-VN')}đ ký quỹ. Hoàn hoặc trừ số dư này về 0 trước khi chuyển sang "Không cần ký quỹ", để tiền ký quỹ không bị tính chung vào hạn mức.`,
        );
      }

      // Switching off: only the unspent credit goes; the month's spending is
      // still owed and still on the statement.
      const delta = dto.noDepositRequired
        ? newLimit - oldLimit
        : -Math.max(0, balance);
      if (delta === 0 && wasOn && !dto.noDepositRequired) {
        // Nothing left to take back, but the statement still needs to know
        // where buying on credit stopped: a 0đ marker line.
        const wallet = await this.getOrCreateWalletWithManager(
          partner.id,
          manager,
        );
        const transactions = manager.getRepository(
          PartnerWalletTransactionEntity,
        );
        await transactions.save(
          transactions.create({
            walletId: wallet.id,
            partnerId: partner.id,
            type: PartnerWalletTransactionTypeEnum.CREDIT_LIMIT_RESET,
            amountVnd: 0,
            balanceAfterVnd: balance,
            sourceType: 'admin',
            sourceId: String(adminId),
            createdByAdminId: adminId,
            metadata: { creditOff: true },
            reason: 'Chuyển về hình thức ký quỹ (hạn mức đã dùng hết)',
          }),
        );
      }
      if (delta !== 0) {
        await this.createWalletTransactionWithManager(
          partner.id,
          PartnerWalletTransactionTypeEnum.CREDIT_LIMIT_RESET,
          delta,
          {
            sourceType: 'admin',
            sourceId: String(adminId),
            createdByAdminId: adminId,
            // Marks where buying on credit stopped, for the statement.
            ...(dto.noDepositRequired ? {} : { metadata: { creditOff: true } }),
            reason: !dto.noDepositRequired
              ? 'Thu hồi hạn mức còn lại (chuyển về hình thức ký quỹ)'
              : wasOn
                ? `Đổi hạn mức giao dịch ${oldLimit.toLocaleString('vi-VN')}đ → ${newLimit.toLocaleString('vi-VN')}đ`
                : `Cấp hạn mức giao dịch ${newLimit.toLocaleString('vi-VN')}đ (không cần ký quỹ)`,
          },
          manager,
        );
      }

      await manager.getRepository(PartnerEntity).update(
        { id: partner.id },
        {
          noDepositRequired: dto.noDepositRequired,
          creditLimitVnd: newLimit,
        },
      );
    });

    return this.adminFindById(id);
  }

  /** Buying on credit rather than from a deposit (vande #056). */
  private async isOnCredit(partnerId: number): Promise<boolean> {
    const partner = await this.partnerRepository.findOne({
      where: { id: partnerId },
    });
    return Boolean(partner?.noDepositRequired);
  }

  /** The wallet balance, read under a row lock for the rest of the transaction. */
  private async lockedWalletBalance(
    partnerId: number,
    manager: EntityManager,
  ): Promise<number> {
    const wallet = await this.getOrCreateWalletWithManager(partnerId, manager);
    const locked = await manager
      .getRepository(PartnerWalletEntity)
      .createQueryBuilder('wallet')
      .setLock('pessimistic_write')
      .where('wallet.id = :id', { id: wallet.id })
      .getOne();
    return Number(locked?.balanceVnd ?? wallet.balanceVnd);
  }

  /**
   * 0h on the 1st, Vietnam time: every no-deposit partner's wallet goes back
   * to their limit for the new month (vande #056).
   *
   * One ledger line per partner per month, keyed on the month, so a restart
   * or a second instance cannot top anybody up twice.
   */
  @Cron('0 0 1 * *', { timeZone: 'Asia/Ho_Chi_Minh' })
  async resetCreditLimits(month = vnMonth(0)): Promise<number> {
    const partners = await this.partnerRepository.find({
      where: { noDepositRequired: true, status: PartnerStatusEnum.ACTIVE },
    });
    let reset = 0;
    for (const partner of partners) {
      const limit = Number(partner.creditLimitVnd ?? 0);
      if (!(limit > 0)) continue;
      try {
        await this.dataSource.transaction(async (manager) => {
          const balance = await this.lockedWalletBalance(partner.id, manager);
          const delta = limit - balance;
          if (delta === 0) return;
          await this.createWalletTransactionWithManager(
            partner.id,
            PartnerWalletTransactionTypeEnum.CREDIT_LIMIT_RESET,
            delta,
            {
              sourceType: 'system',
              sourceId: month,
              idempotencyKey: `credit_limit_reset:${partner.id}:${month}`,
              reason: `Đặt lại hạn mức giao dịch tháng ${Number(month.slice(5))}/${month.slice(0, 4)}: ${limit.toLocaleString('vi-VN')}đ`,
            },
            manager,
          );
        });
        reset++;
      } catch (err) {
        this.logger.error(
          `Credit limit reset for partner ${partner.id} (${month}) failed: ${(err as Error).message}`,
        );
      }
    }
    this.logger.log(`Credit limits reset for ${month}: ${reset} partner(s)`);
    return reset;
  }

  /**
   * What a distribution partner bought in one Vietnamese month and what they
   * still owe for it (vande #056, doitac-0911 #009): purchases less what was
   * given back, read off the wallet ledger — the same lines that moved their
   * balance. Bought from a deposit is paid; bought on the credit limit is
   * owed.
   */
  async creditStatement(
    partnerId: number,
    period: string,
  ): Promise<{
    period: string;
    periodLabel: string;
    creditLimitVnd: number;
    /** "Số đơn hợp lệ": bought this month and not wholly refunded. */
    orderCount: number;
    /** "Số eSIM đã bán", of those orders. */
    esimCount: number;
    /** "Tỷ lệ hoàn tiền": orders of the month with a refund, %. */
    refundPercent: number;
    purchasedVnd: number;
    refundedVnd: number;
    /** "Tổng doanh số bán ra": purchases less refunds. */
    revenueVnd: number;
    /** "Số tiền đã thanh toán": out of a deposit. */
    paidVnd: number;
    /** "Số tiền chưa thanh toán": on the credit limit. */
    amountDueVnd: number;
    lines: CreditStatementLine[];
  }> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const rows: {
      type: string;
      amountVnd: string;
      balanceAfterVnd: string | null;
      onCredit: boolean;
      orderCreatedAt: Date | null;
      createdAt: Date;
      orderNumber: string | null;
      deliveryEmail: string | null;
      products: string | null;
      esims: number | null;
      orderType: string | null;
      topupPackageId: string | null;
      topupPackageName: string | null;
      targetIccid: string | null;
      iccids: string | null;
      topupCustomer: string | null;
    }[] = await this.dataSource.query(
      `SELECT t.type, t."amountVnd", t."balanceAfterVnd", t."createdAt",
              o."orderNumber", o."createdAt" AS "orderCreatedAt",
              o."orderType", o."topupPackageId", o."topupPackageName",
              o."targetIccid",
              -- No address of its own: the eSIMs went to the partner's login.
              COALESCE(NULLIF(o."deliveryEmail", ''), u.email) AS "deliveryEmail",
              (SELECT string_agg(${planNameWithDaysSql()} || CASE WHEN oi.quantity > 1
                                   THEN ' x' || oi.quantity ELSE '' END, ' + ')
                 FROM order_item oi JOIN plan p ON p.id = oi."planId"
                WHERE oi."orderId" = o.id) AS products,
              (SELECT COALESCE(SUM(oi.quantity), 0)::int
                 FROM order_item oi WHERE oi."orderId" = o.id) AS esims,
              (SELECT string_agg(e.iccid, ', ' ORDER BY e.id)
                 FROM esim e JOIN order_item oi ON oi.id = e."orderItemId"
                WHERE oi."orderId" = o.id AND e."deletedAt" IS NULL) AS iccids,
              -- A topup goes to whoever got the eSIM it was bought for.
              (SELECT COALESCE(NULLIF(eo."deliveryEmail", ''), eu.email)
                 FROM esim e
                 JOIN order_item oi ON oi.id = e."orderItemId"
                 JOIN "order" eo ON eo.id = oi."orderId"
                 LEFT JOIN "user" eu ON eu.id = eo."userId"
                WHERE e.iccid = o."targetIccid"
                ORDER BY e.id LIMIT 1) AS "topupCustomer",
              -- On credit when the latest limit line before it is a grant or
              -- a refill, not the one switching credit off: owed. Otherwise
              -- it came out of a deposit and is already paid (#009).
              COALESCE((
                SELECT (r.metadata->>'creditOff') IS NULL
                  FROM partner_wallet_transaction r
                 WHERE r."partnerId" = t."partnerId"
                   AND r.type = '${PartnerWalletTransactionTypeEnum.CREDIT_LIMIT_RESET}'
                   AND r.id < t.id
                 ORDER BY r.id DESC
                 LIMIT 1), false) AS "onCredit"
         FROM partner_wallet_transaction t
         LEFT JOIN "order" o ON o.id = t."orderId"
         LEFT JOIN "user" u ON u.id = o."userId"
        WHERE t."partnerId" = $1
          AND t.type IN ('${PartnerWalletTransactionTypeEnum.ORDER_PURCHASE}',
                         '${PartnerWalletTransactionTypeEnum.ORDER_PURCHASE_REVERSAL}')
          AND ${vnMonthSql('t."createdAt"', '$2')}
        ORDER BY t."createdAt" ASC, t.id ASC`,
      [partnerId, `${period}-01`],
    );

    const lines: CreditStatementLine[] = rows.map((r) => {
      const purchase =
        r.type === PartnerWalletTransactionTypeEnum.ORDER_PURCHASE;
      const isTopup = r.orderType === 'TOPUP';
      return {
        orderNumber: r.orderNumber ?? '—',
        products: (isTopup ? r.topupPackageName : r.products) ?? '',
        // The ledger stores a purchase as money out (negative); the statement
        // reads it as money owed.
        amountVnd: -Number(r.amountVnd),
        customer: (isTopup ? r.topupCustomer : null) ?? r.deliveryEmail ?? '',
        esims: purchase ? Number(r.esims ?? 0) : 0,
        status: purchase ? 'Đã mua' : 'Hoàn tiền',
        createdAt: new Date(r.createdAt),
        orderKind: !isTopup
          ? 'Mua eSIM'
          : r.topupPackageId?.startsWith(BILLION_ADDON_PACKAGE_PREFIX)
            ? 'Addon'
            : 'Nạp topup',
        quantity: isTopup ? 1 : Number(r.esims ?? 0),
        iccids: (isTopup ? r.targetIccid : r.iccids) ?? '',
        onCredit: Boolean(r.onCredit),
        ...(r.balanceAfterVnd == null
          ? {}
          : { balanceAfterVnd: Number(r.balanceAfterVnd) }),
        ...(r.orderCreatedAt ? { orderedAt: new Date(r.orderCreatedAt) } : {}),
      };
    });
    const purchases = lines.filter((l) => l.status === 'Đã mua');
    const purchasedVnd = purchases.reduce((sum, l) => sum + l.amountVnd, 0);
    const refundedVnd = -lines
      .filter((l) => l.status !== 'Đã mua')
      .reduce((sum, l) => sum + l.amountVnd, 0);
    const net = (onCredit: boolean) =>
      lines
        .filter((l) => Boolean(l.onCredit) === onCredit)
        .reduce((sum, l) => sum + l.amountVnd, 0);

    // The orders bought this month, each as one row (an order and its
    // refunds together).
    const bought = creditStatementRows(lines).filter((r) => r.revenueVnd > 0);
    const valid = bought.filter((r) => r.status !== 'Đã hoàn tiền');

    return {
      period,
      periodLabel: `Tháng ${period.slice(5)}/${period.slice(0, 4)}`,
      creditLimitVnd: Number(partner.creditLimitVnd ?? 0),
      orderCount: valid.length,
      esimCount: valid
        .filter((r) => r.orderKind === 'Mua eSIM')
        .reduce((sum, r) => sum + r.quantity, 0),
      refundPercent: percentOf(
        bought.filter((r) => r.refundVnd > 0).length,
        bought.length,
      ),
      purchasedVnd,
      refundedVnd,
      revenueVnd: purchasedVnd - refundedVnd,
      paidVnd: Math.max(0, net(false)),
      amountDueVnd: Math.max(0, net(true)),
      lines,
    };
  }

  /** Bên B of a statement and its "Căn cứ…" lines (#006, doitac-0911 #009). */
  private statementPartyB(partner: PartnerEntity): {
    partyB: ReconciliationParty;
    contractLines: string[];
  } {
    return {
      partyB: {
        // Đối tác cá nhân không có tên công ty hay MST — dùng tên liên hệ và
        // để trống, thay vì in ra chữ "null" trên văn bản hai bên ký.
        name: partner.companyName?.trim() || partner.contactName,
        address: partner.businessAddress?.trim() || '',
        taxCode: partner.taxCode?.trim() || '',
        representative: partner.contactName,
        position: '',
      },
      contractLines: (partner.contractInfo ?? [])
        .filter((line) => line?.label || line?.value)
        .map((line) =>
          [line.label, line.value].filter(Boolean).join(' ').trim(),
        ),
    };
  }

  /** The statement as the .xlsx attached to its email (vande #056). */
  async creditStatementWorkbook(
    partnerId: number,
    period: string,
  ): Promise<{ filename: string; content: Buffer }> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const statement = await this.creditStatement(partnerId, period);
    const partnerName = partner.companyName?.trim() || partner.contactName;
    const [y, m] = period.split('-').map(Number);
    const content = await buildCreditStatementWorkbook({
      partyA: ESIM_COMPANY,
      logo: reconciliationLogo(),
      ...this.statementPartyB(partner),
      // 00:00:00 on the 1st to 23:59:59 on the last day (#009).
      periodStart: new Date(y, m - 1, 1),
      periodEnd: new Date(y, m, 0),
      issuedAt: new Date(),
      vatPercent: RECONCILIATION_VAT_PERCENT,
      revenueVnd: statement.revenueVnd,
      amountDueVnd: statement.amountDueVnd,
      lines: statement.lines,
    });
    // Thang-10-2026_Doi-soat-giao-dich_Hoang-Ha-Mobile_03-11-2026_22-24-34
    // (vande-0411 #013): the name, since an id says nothing in a mailbox.
    const [year, month] = period.split('-');
    return {
      filename: downloadFilename(
        `Thang-${month}-${year}_Doi-soat-giao-dich_${fileNamePart(partnerName) || `Doi-tac-${partnerId}`}`,
      ),
      content,
    };
  }

  /**
   * Email every distribution partner ticked "Gửi email đối soát" their sales
   * statement for `period` (vande #056, doitac-0911 #009) — what they owe on
   * credit, or that a deposit already paid for it. `partnerId` limits it to
   * one — the admin's "Gửi đối soát" button.
   */
  async sendCreditStatements(
    period: string,
    partnerId?: number,
  ): Promise<{ sent: number; partners: number }> {
    const partners = await this.partnerRepository.find({
      // The monthly run mails only partners ticked "Gửi email đối soát"
      // (doitac-0911 #008); the admin's own button sends regardless.
      where: partnerId
        ? { id: partnerId }
        : {
            partnerType: PartnerTypeEnum.DISTRIBUTION,
            sendReconciliationEmail: true,
          },
    });
    let sent = 0;
    for (const partner of partners) {
      const to = partner.contactEmail?.trim();
      if (!to) continue;
      try {
        const statement = await this.creditStatement(partner.id, period);
        // Nothing bought or refunded: no statement for an empty month,
        // unless asked for.
        if (!partnerId && statement.lines.length === 0) continue;
        let attachment: { filename: string; content: Buffer } | undefined;
        try {
          attachment = await this.creditStatementWorkbook(partner.id, period);
        } catch (err) {
          this.logger.error(
            `Credit statement file for partner ${partner.id} (${period}) failed: ${(err as Error).message}`,
          );
        }
        await this.mailService.sendPartnerCreditStatement({
          to,
          contactName: partnerDisplayName(partner) || 'Quý đối tác',
          periodLabel: statement.periodLabel,
          creditLimitVnd: statement.creditLimitVnd,
          onCredit: Boolean(partner.noDepositRequired),
          orderCount: statement.orderCount,
          esimCount: statement.esimCount,
          refundPercent: statement.refundPercent,
          purchasedVnd: statement.purchasedVnd,
          refundedVnd: statement.refundedVnd,
          revenueVnd: statement.revenueVnd,
          paidVnd: statement.paidVnd,
          amountDueVnd: statement.amountDueVnd,
          ...(attachment ? { attachment } : {}),
        });
        sent++;
      } catch (err) {
        this.logger.error(
          `Credit statement for partner ${partner.id} (${period}) failed: ${(err as Error).message}`,
        );
      }
    }
    return { sent, partners: partners.length };
  }

  /** Applying returns the token that opens the document upload (doitac-1410 #013). */
  documentUploadTokenFor(partnerId: number): string {
    return documentUploadToken(
      partnerId,
      this.configService.getOrThrow('auth.secret', { infer: true }),
    );
  }

  /**
   * Attach files to an application (doitac-1410 #013).
   *
   * Only with the token its own application returned, only while it is still
   * waiting for a decision, and never more than five files in all.
   */
  async attachApplicationDocuments(
    token: string | undefined,
    files: Express.Multer.File[],
  ): Promise<{ documents: PartnerDocument[] }> {
    const partnerId = verifyDocumentUploadToken(
      token,
      this.configService.getOrThrow('auth.secret', { infer: true }),
    );
    if (!partnerId) {
      throw new ForbiddenException(
        'Phiên tải tài liệu đã hết hạn. Vui lòng gửi tài liệu cho esim.vn qua email hỗ trợ.',
      );
    }
    const partner = await this.getPartnerOrThrowById(partnerId);
    if (partner.status !== PartnerStatusEnum.PENDING) {
      throw new BadRequestException('Hồ sơ này đã được xử lý.');
    }
    if (!files?.length) {
      throw new BadRequestException('Vui lòng chọn ít nhất một file.');
    }
    const existing = partner.documents ?? [];
    if (existing.length + files.length > PARTNER_DOCUMENT_MAX_FILES) {
      throw new BadRequestException(
        `Tối đa ${PARTNER_DOCUMENT_MAX_FILES} file cho mỗi hồ sơ.`,
      );
    }
    for (const file of files) {
      const problem = isAllowedPartnerDocument(file);
      if (problem) throw new BadRequestException(problem);
    }

    const dir = join(PARTNER_DOCUMENTS_DIR, String(partnerId));
    await mkdir(dir, { recursive: true });
    const added: PartnerDocument[] = [];
    for (const file of files) {
      const id = `${randomBytes(12).toString('hex')}${extname(file.originalname).toLowerCase()}`;
      await writeFile(join(dir, id), file.buffer);
      added.push({
        id,
        // Multer reads the name as latin1; Vietnamese names need it back.
        name: Buffer.from(file.originalname, 'latin1').toString('utf8'),
        mimeType: file.mimetype,
        sizeBytes: file.size,
        uploadedAt: new Date().toISOString(),
      });
    }
    const documents = [...existing, ...added];
    await this.partnerRepository.update({ id: partnerId }, { documents });
    return { documents };
  }

  /** One attached file, for the admin (doitac-1410 #013). */
  async readApplicationDocument(
    partnerId: number,
    documentId: string,
  ): Promise<{ document: PartnerDocument; content: Buffer }> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const document = (partner.documents ?? []).find((d) => d.id === documentId);
    // The id is ours (hex + extension), never a path the caller chose.
    if (!document || !/^[a-f0-9]{24}\.[a-z]+$/.test(document.id)) {
      throw new NotFoundException('Không tìm thấy tài liệu.');
    }
    const content = await readFile(
      join(PARTNER_DOCUMENTS_DIR, String(partnerId), document.id),
    );
    return { document, content };
  }

  /**
   * Raise the month's withdrawal when its statement is sent (doitac-1410 #012).
   *
   * "Chốt hoa hồng tháng n ... tự động tạo lệnh rút tiền ngay khi gửi đối soát
   * hoa hồng để thanh toán đúng số tiền tại thời điểm chốt". The amount is
   * fixed here: a refund that arrives in month n+1 takes its commission back
   * from the wallet afterwards, which may then go below zero — the debt is
   * shown and paid off by the next commissions (#007), and this request is
   * not touched.
   *
   * Never more than the partner can withdraw right now (an older debt comes
   * first), never twice for one month, and never for an account or wallet
   * that is frozen.
   */
  async raisePayoutForReconciliation(
    partnerId: number,
    period: string,
    commissionVnd: number,
  ): Promise<PartnerPayoutEntity | null> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    if (partner.status !== PartnerStatusEnum.ACTIVE) return null;
    const runsProgramme =
      partner.partnerType === PartnerTypeEnum.KOL ||
      Boolean(partner.canAffiliate);
    if (!runsProgramme) return null;

    const already = await this.payoutRepository.findOne({
      where: { partnerId, reconciliationPeriod: period },
    });
    if (already) return null;

    const summary = await this.getWalletSummaryForPartner(partnerId);
    if (summary.status === PartnerWalletStatusEnum.LOCKED) return null;
    const amountVnd = Math.min(
      Math.round(Number(commissionVnd) || 0),
      summary.availableBalanceVnd,
    );
    if (amountVnd <= 0) return null;

    const [year, month] = period.split('-');
    return this.payoutRepository.save(
      this.payoutRepository.create({
        partnerId,
        amountVnd,
        bankAccountInfo: formatPartnerBankAccount(partner),
        bankName: partner.bankName ?? null,
        bankAccountNumber: partner.bankAccountNumber ?? null,
        bankAccountHolder: partner.bankAccountHolder ?? null,
        bankBranch: partner.bankBranch ?? null,
        status: PartnerPayoutStatusEnum.PENDING,
        reconciliationPeriod: period,
        adminNote: `Hệ thống tự tạo khi gửi đối soát hoa hồng tháng ${month}/${year}.`,
      }),
    );
  }

  /**
   * Valid revenue behind one partner in one Vietnamese calendar month — the
   * figure the monthly tier review decides on (vande #053).
   *
   * What "doanh thu" means depends on which side of the programme the partner
   * is on: orders credited to a marketing partner, orders a distribution
   * partner placed themselves (#072, #073).
   */
  private async tierRevenueInMonth(
    partner: PartnerEntity,
    period: string,
  ): Promise<{ revenueVnd: number; validOrders: number }> {
    const inMonth = vnMonthSql('o."createdAt"', '$2');
    const [row] =
      partner.partnerType === PartnerTypeEnum.DISTRIBUTION
        ? await this.dataSource.query(
            `SELECT COALESCE(SUM(${ORDER_REVENUE_SQL}), 0) AS "revenueVnd",
                    COUNT(*)::int AS "validOrders"
             FROM "order" o
             JOIN partner p ON p."userId" = o."userId"
             WHERE p.id = $1
               AND o."deletedAt" IS NULL
               AND o.status IN ('paid', 'completed')
               AND ${inMonth}`,
            [partner.id, `${period}-01`],
          )
        : await this.dataSource.query(
            `SELECT COALESCE(SUM(${ORDER_REVENUE_SQL}), 0) AS "revenueVnd",
                    COUNT(*)::int AS "validOrders"
             FROM "order" o
             WHERE o."attributedPartnerId" = $1
               AND o."deletedAt" IS NULL
               -- A top-up earns a marketing partner nothing (#025), so it
               -- does not lift their tier either.
               AND o."orderType" <> '${TOPUP_ORDER_TYPE}'
               AND o.status IN ('paid', 'completed')
               AND ${inMonth}`,
            [partner.id, `${period}-01`],
          );
    return {
      revenueVnd: Number(row?.revenueVnd ?? 0),
      validOrders: Number(row?.validOrders ?? 0),
    };
  }

  /**
   * Monthly tier review (vande #053): the valid revenue of month n decides the
   * tier for month n+1 — up or down.
   *
   * It used to run every week on all-time revenue and only ever promote, so
   * one good stretch kept a partner on a high rate for good without selling
   * again. Now each month starts from what was sold in the month before.
   *
   * The books close at 23:59:59 on the month's last day and a new tier takes
   * effect from 0:00 on the 1st, Vietnam time (doitac-3010 #030): the review
   * runs then, for the month just ended, and dates the change to that
   * midnight. The cron skips partners already reviewed for that month (a
   * restart, a second instance); the admin "Xét hạng" button passes `rerun` to
   * review everybody again, e.g. after changing thresholds.
   */
  @Cron('0 0 1 * *', { timeZone: 'Asia/Ho_Chi_Minh' })
  async runMonthlyTierReview(
    opts: { period?: string; rerun?: boolean } = {},
  ): Promise<void> {
    const period = opts.period ?? vnMonth(-1);
    const partners = await this.partnerRepository.find({
      where: { status: PartnerStatusEnum.ACTIVE },
    });
    if (partners.length === 0) return;

    let promoted = 0;
    let demoted = 0;
    for (const partner of partners) {
      try {
        const distribution =
          partner.partnerType === PartnerTypeEnum.DISTRIBUTION;
        const { revenueVnd, validOrders } = await this.tierRevenueInMonth(
          partner,
          period,
        );

        const monthStart = `($3::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`;
        const [flags] = await this.dataSource.query(
          `SELECT
             EXISTS (SELECT 1 FROM partner_tier_evaluation e
                      WHERE e."partnerId" = $1 AND e.period = $2) AS "reviewed",
             (EXISTS (SELECT 1 FROM partner_tier_evaluation e
                       WHERE e."partnerId" = $1 AND e.result = 'manual'
                         AND e."createdAt" >= ${monthStart})
              OR COALESCE(p."approvedAt", p."createdAt") >= ${monthStart}) AS "held"
           FROM partner p WHERE p.id = $1`,
          [partner.id, period, `${period}-01`],
        );
        if (flags?.reviewed && !opts.rerun) continue;

        // A distribution partner also qualifies on what they deposited over
        // the month — from the 1st to 23:59:59 on the last day, not whatever
        // the wallet holds when the review runs (#073, doitac-3010 #030).
        // Either route alone is enough. Only money they sent counts, not a
        // promotion's bonus.
        const depositVnd = distribution
          ? Number(
              (
                await this.dataSource.query(
                  `SELECT COALESCE(SUM(t."amountVnd"), 0) AS "depositVnd"
                     FROM partner_wallet_transaction t
                    WHERE t."partnerId" = $1
                      AND t.type = '${PartnerWalletTransactionTypeEnum.DEPOSIT}'
                      AND ${vnMonthSql('t."createdAt"', '$2')}`,
                  [partner.id, `${period}-01`],
                )
              )[0]?.depositVnd ?? 0,
            )
          : 0;

        const tiers = await this.tierRepository.find({
          // An internal tier is negotiated, not earned, so the review neither
          // moves anybody onto one nor considers it a rung (#074).
          where: {
            partnerType: partner.partnerType,
            isActive: true,
            isInternal: false,
          },
          order: { minVolumeVnd: 'ASC' },
        });

        const qualifies = (t: PartnerTierEntity) =>
          revenueVnd >= Number(t.minVolumeVnd) ||
          (Number(t.minDepositVnd) > 0 &&
            depositVnd >= Number(t.minDepositVnd));

        // Highest tier the month's figures clear; with none cleared, the
        // bottom of the ladder.
        const earned =
          [...tiers].reverse().find(qualifies) ??
          tiers.find((t) => t.isDefault) ??
          tiers[0];

        const currentTier = await this.tierRepository.findOne({
          where: {
            partnerType: partner.partnerType,
            tierCode: partner.tierCode ?? '',
          },
        });

        const rank = (t?: PartnerTierEntity | null) =>
          Number(t?.minVolumeVnd ?? -1);
        let result: 'promoted' | 'demoted' | 'unchanged' = 'unchanged';
        // Somebody placed on an internal tier stays there: the review is not
        // allowed to undo a negotiated rate (#074).
        if (
          earned &&
          !currentTier?.isInternal &&
          earned.tierCode !== partner.tierCode
        ) {
          if (rank(earned) > rank(currentTier)) {
            result = 'promoted';
          } else if (rank(earned) < rank(currentTier) && !flags?.held) {
            // Not for a partner who only joined during the month, nor one an
            // admin placed by hand during it: neither had a whole month to
            // sell in, and the admin's decision would be quietly undone.
            result = 'demoted';
          }
        }

        const tierBefore = partner.tierCode ?? null;
        if (result !== 'unchanged') {
          partner.tierCode = earned!.tierCode;
          // From 0:00 on the 1st, Vietnam time — the moment the month closed
          // (doitac-3010 #030); never backwards past it (#042).
          partner.tierEffectiveFrom = vnMonthStartUtc(period, 1);
          await this.partnerRepository.save(partner);
          if (result === 'promoted') promoted++;
          else demoted++;
        }

        // One row per partner and month (doitac-0911 #020): two runs at
        // the same moment both passed "already reviewed?" and the history
        // showed each month twice. The database refuses a second row now
        // (migration 1805300000000); a rerun updates the month's row.
        const evaluation = {
          partnerId: partner.id,
          period,
          revenueVnd,
          validOrders,
          depositVnd,
          tierBefore: currentTier?.tierCode ?? tierBefore,
          tierAfter: partner.tierCode ?? null,
          result,
        };
        try {
          await this.tierEvaluationRepository.save(
            this.tierEvaluationRepository.create(evaluation),
          );
        } catch (err) {
          if ((err as { code?: string }).code !== '23505') throw err;
          await this.tierEvaluationRepository.update(
            { partnerId: partner.id, period },
            { ...evaluation, evaluatedAt: new Date() },
          );
        }
      } catch (err) {
        this.logger.error(
          `Monthly tier review failed for partner ${partner.id}: ${(err as Error).message}`,
        );
      }
    }

    this.logger.log(
      `Monthly tier review ${period}: ${partners.length} partner(s), ${promoted} promoted, ${demoted} demoted`,
    );
  }

  /** Tiers a partner can be placed in, for the "Hạng đối tác" comparison. */
  async getMyTiers(
    partnerId: number,
  ): Promise<
    Omit<PartnerTierEntity, 'costMarkupPercent' | 'costMarkupRanges'>[]
  > {
    const partner = await this.getPartnerOrThrowById(partnerId);

    // A partner on an internal tier sits outside the ladder altogether: they
    // see the one tier they are on and nothing else — not the rungs they
    // could "climb" to (doitac-1410 #024).
    if (partner.tierCode) {
      const own = await this.tierRepository.findOne({
        where: { partnerType: partner.partnerType, tierCode: partner.tierCode },
      });
      if (own?.isInternal) return [withoutCostMarkup(own)];
    }

    const tiers = await this.tierRepository.find({
      where: {
        partnerType: partner.partnerType,
        isActive: true,
        // The public ladder. An internal tier is a private arrangement and
        // publishing it would invite every other partner to ask for it (#074).
        isInternal: false,
      },
      order: { sortOrder: 'ASC', minVolumeVnd: 'ASC' },
    });

    // The one exception: a partner on an internal tier must still be able to
    // see the terms they are actually on.
    if (
      partner.tierCode &&
      !tiers.some((t) => t.tierCode === partner.tierCode)
    ) {
      const own = await this.tierRepository.findOne({
        where: { partnerType: partner.partnerType, tierCode: partner.tierCode },
      });
      if (own) tiers.push(own);
    }

    return tiers.map(withoutCostMarkup);
  }

  /**
   * Everything the "Tổng quan" screen shows: 30-day performance, lifetime
   * totals, wallet balance and progress towards the next tier.
   */
  /**
   * Where this partner's buyers are going (#012).
   *
   * Same shape as the admin console's "điểm đến mua nhiều": ranked by eSIMs
   * sold, with the revenue behind them, and falling back from destination to
   * region to the plan's country code so a regional plan still lands somewhere.
   */
  async getMyTopDestinations(
    partnerId: number,
    range: { from?: string; to?: string } = {},
    limit = 6,
    /**
     * Whose orders to count (#045). A marketing partner's destinations are the
     * ones their audience bought — orders attributed to them. A distribution
     * partner's are the ones they bought themselves, which is a different set
     * of orders entirely.
     */
    scope: 'attributed' | 'own' = 'attributed',
  ): Promise<{ name: string; plansPurchased: number; revenueVnd: number }[]> {
    const { from, to } = resolveSummaryRange(range);

    let ownerId = partnerId;
    if (scope === 'own') {
      const partner = await this.getPartnerOrThrowById(partnerId);
      ownerId = partner.userId;
    }
    const ownerColumn = scope === 'own' ? 'userId' : 'attributedPartnerId';

    const rows = await this.dataSource.query(
      `SELECT
         COALESCE(d.name, r.name, p."countryCode", 'Không xác định') AS name,
         COALESCE(SUM(oi.quantity), 0) AS "plansPurchased",
         COALESCE(SUM(oi."vndPrice" * oi.quantity), 0) AS "revenueVnd"
       FROM "order" o
       JOIN order_item oi ON oi."orderId" = o.id
       JOIN plan p ON p.id = oi."planId"
       LEFT JOIN destination d ON d.id = p."destinationId"
       LEFT JOIN region r ON r.id = p."regionId"
       WHERE o."${ownerColumn}" = $1
         AND o."deletedAt" IS NULL
         AND o."orderType" <> '${TOPUP_ORDER_TYPE}'
         AND o.status IN ('paid', 'completed')
         AND o."createdAt" >= $2 AND o."createdAt" < $3
       GROUP BY 1
       ORDER BY "plansPurchased" DESC, "revenueVnd" DESC
       LIMIT $4`,
      [ownerId, from, to, Math.min(Math.max(limit, 1), 20)],
    );

    return (rows as Record<string, unknown>[]).map((row) => ({
      name: String(row.name ?? 'Không xác định'),
      plansPurchased: Number(row.plansPurchased ?? 0),
      revenueVnd: Number(row.revenueVnd ?? 0),
    }));
  }

  /**
   * The eSIMs this distribution partner has taken delivery of (#046).
   *
   * Their stock: what was bought, what the customer has switched on, and what
   * is still sitting unused. The affiliate screens have nothing like it because
   * a marketing partner never holds stock — they never touch the eSIM at all.
   */
  async getMyEsims(
    partnerId: number,
    filters: {
      search?: string;
      status?: string;
      limit?: number;
      // doitac-1410 #037:
      /** fixed / daily / unlimited / unlimited-reduce, comma-separated. */
      planType?: string;
      topUp?: boolean;
      /** Created from–to, in Vietnamese days. */
      from?: string;
      to?: string;
      /** The Excel export takes every row, not one screen (doitac-1410 #040). */
      unbounded?: boolean;
    } = {},
  ): Promise<
    {
      iccid: string | null;
      status: string | null;
      planName: string | null;
      destination: string | null;
      orderNumber: string | null;
      costVnd: number;
      dataUsed: number | null;
      dataTotal: number | null;
      activatedAt: string | null;
      expiresAt: string | null;
      createdAt: string | null;
      /** When the eSIM itself was issued, its QR code made (doitac-3010 #028). */
      esimCreatedAt: string | null;
      planType: string | null;
      topUp: boolean;
      /** Topup / Addon / Không (vande-0411 #015). */
      purchaseKind: PlanPurchaseKind;
      // doitac-1410 #038:
      durationDays: number | null;
      /** Finished on this eSIM, shown on its row (vande-0411 #024). */
      topupCount: number;
      addonCount: number;
      hasCallSms: boolean;
      tiktokAi: boolean;
      refundable: boolean;
      /** An open "Báo lỗi" / "Yêu cầu hoàn tiền" on this eSIM. */
      openReport: 'fault' | 'refund' | null;
    }[]
  > {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const limit = Math.min(
      Math.max(filters.limit ?? 100, 1),
      // The whole stock, paged in the portal (doitac-3010 #028).
      filters.unbounded ? 50_000 : 5_000,
    );
    // A pasted "#ORD-…" still finds the order (#057, test round 4).
    const search = filters.search?.trim().replace(/^#+\s*/, '') || null;
    // "Chưa kích hoạt": every eSIM here is on an order, so it is "sold" —
    // an older portal still sends "available" (doitac-3010 #006).
    const rawStatus = filters.status?.trim() || null;
    const status = rawStatus === 'available' ? 'sold' : rawStatus;
    const planTypes =
      filters.planType
        ?.split(',')
        .map((t) => t.trim())
        .filter(Boolean) ?? [];
    const range =
      filters.from || filters.to
        ? resolveSummaryRange({
            from: filters.from || filters.to,
            to: filters.to || filters.from,
          })
        : null;

    const rows = await this.dataSource.query(
      `SELECT e.iccid,
              -- Worked out like the admin's eSIM pages: a webhook stores a
              -- delivered eSIM as "available", so the stored value read
              -- "Chưa kích hoạt" on eSIMs in use (doitac-3010 #006).
              ${esimLifecycleSql('e')} AS status,
              -- The standard name, as the admin shows it (doitac-3010 #028);
              -- the supplier's own name still decides the refund rule.
              ${planNameWithDaysSql()} AS "planName",
              p.name AS "supplierPlanName",
              -- A supplier eSIM is made after the order; one from local stock
              -- was imported before it — either way, issued to this order no
              -- earlier than the order itself (doitac-3010 #028).
              GREATEST(e."createdAt", o."createdAt") AS "esimCreatedAt",
              COALESCE(d.name, r.name, p."countryCode") AS destination,
              o."orderNumber",
              -- What this one eSIM cost. A partner purchase stores the unit
              -- price on its line (submitPartnerPurchase), not the line total —
              -- dividing by the quantity again undercounted (doitac-1410 #042).
              COALESCE(oi."vndPrice", 0) AS "costVnd",
              e."dataUsed",
              e."dataTotal",
              e."activatedAt",
              e."expiresAt",
              o."createdAt",
              p.type AS "planType",
              COALESCE(p."topUp", false) AS "topUp",
              p.provider AS "planProvider", p."isAddOn", p."accelerationSupport", p.apn AS "planApn",
              p.id AS "planId",
              p."dataMb",
              (SELECT array_agg(t."topupDataText") FROM "order" t
                WHERE t."orderType" = 'TOPUP' AND t."targetIccid" = e.iccid
                  AND t.status = 'completed' AND t."deletedAt" IS NULL
                  AND COALESCE(t."topupIsUnlimited", false) = false)
                AS "topupData",
              -- What was bought on top, for the row itself (vande-0411 #024).
              -- An add-on's days are copies billed, not days gained.
              (SELECT json_build_object(
                        'topups', COUNT(*) FILTER (WHERE COALESCE(t."topupPackageId", '') NOT LIKE 'billion-acc:%'),
                        'addons', COUNT(*) FILTER (WHERE t."topupPackageId" LIKE 'billion-acc:%'),
                        'days', COALESCE(SUM(t."topupDurationDays") FILTER (WHERE COALESCE(t."topupPackageId", '') NOT LIKE 'billion-acc:%'), 0))
                 FROM "order" t
                WHERE t."orderType" = 'TOPUP' AND t."targetIccid" = e.iccid
                  AND t.status = 'completed' AND t."deletedAt" IS NULL)
                AS "bought",
              -- The days picked on a day pass, not its 1 (vande-0411 #035).
              COALESCE(NULLIF(oi."periodNum", 0), p."durationDays") AS "durationDays",
              (COALESCE(p.sms, 0) > 0 OR COALESCE(p.call, 0) > 0) AS "hasCallSms",
              p.provider,
              p."operatorName",
              ${OPEN_ESIM_REPORT_SQL} AS "openReport"
       FROM esim e
       JOIN order_item oi ON oi.id = e."orderItemId"
       JOIN "order" o ON o.id = oi."orderId"
       LEFT JOIN plan p ON p.id = oi."planId"
       LEFT JOIN destination d ON d.id = p."destinationId"
       LEFT JOIN region r ON r.id = p."regionId"
       WHERE o."userId" = $1
         AND o."deletedAt" IS NULL
         AND ($2::text IS NULL OR ${esimLifecycleSql('e')} = $2)
         AND (
           $3::text IS NULL
           OR e.iccid ILIKE '%' || $3 || '%'
           OR o."orderNumber" ILIKE '%' || $3 || '%'
           OR p.name ILIKE '%' || $3 || '%'
           OR p."standardName" ILIKE '%' || $3 || '%'
         )
         -- Plan type, top-up and the created range (doitac-1410 #037).
         AND ($5::text[] IS NULL OR p.type = ANY($5))
         AND ($6::boolean IS NULL OR COALESCE(p."topUp", false) = $6)
         AND ($7::timestamptz IS NULL OR o."createdAt" >= $7)
         AND ($8::timestamptz IS NULL OR o."createdAt" < $8)
       ORDER BY o."createdAt" DESC, e.id DESC
       LIMIT $4`,
      [
        partner.userId,
        status,
        search,
        limit,
        planTypes.length ? planTypes : null,
        filters.topUp ?? null,
        range?.from ?? null,
        range?.to ?? null,
      ],
    );

    // TikTok & AI judged exactly as on the price list (doitac-1410 #038).
    const tiktokByPlan = new Map<number, boolean>();
    const planIds = [
      ...new Set(
        (rows as Record<string, any>[])
          .map((r) => Number(r.planId))
          .filter((id) => id > 0),
      ),
    ];
    if (this.plansService && planIds.length) {
      try {
        const plans = (
          await Promise.all(
            planIds.map((id) => this.plansService!.findById(id)),
          )
        ).filter(Boolean) as Plan[];
        for (const plan of await this.plansService.withAppSupport(plans)) {
          tiktokByPlan.set(
            Number(plan.id),
            Boolean(
              plan.appSupport?.tiktokAllDevices && plan.appSupport?.chatGpt,
            ),
          );
        }
      } catch (err) {
        this.logger.warn(
          `getMyEsims: TikTok support not judged: ${(err as Error).message}`,
        );
      }
    }

    return (rows as Record<string, any>[]).map((row) => ({
      iccid: row.iccid ?? null,
      status: row.status ?? null,
      planName: row.planName ?? null,
      destination: row.destination ?? null,
      orderNumber: row.orderNumber ?? null,
      costVnd: Number(row.costVnd ?? 0),
      dataUsed: row.dataUsed == null ? null : Number(row.dataUsed),
      // Same whole allowance as the eSIM page (doitac-3010 #006).
      dataTotal: esimAllowanceTotal(row),
      activatedAt: row.activatedAt ?? null,
      expiresAt: row.expiresAt ?? null,
      createdAt: row.createdAt ?? null,
      esimCreatedAt: row.esimCreatedAt ?? null,
      planType: row.planType ?? null,
      topUp: Boolean(row.topUp),
      purchaseKind: planPurchaseKind({
        provider: row.planProvider,
        topUp: row.topUp,
        isAddOn: row.isAddOn,
        accelerationSupport: row.accelerationSupport,
        apn: row.planApn,
      }),
      durationDays:
        row.durationDays == null
          ? null
          : Number(row.durationDays) + Number(row.bought?.days ?? 0),
      topupCount: Number(row.bought?.topups ?? 0),
      addonCount: Number(row.bought?.addons ?? 0),
      hasCallSms: Boolean(row.hasCallSms),
      tiktokAi: tiktokByPlan.get(Number(row.planId)) ?? false,
      refundable: planRefundSupported({
        provider: row.provider,
        name: row.supplierPlanName ?? row.planName,
        operatorName: row.operatorName,
      }),
      openReport: (row.openReport as 'fault' | 'refund' | null) ?? null,
    }));
  }

  /**
   * The line on top of "Quản lý eSIM" (doitac-3010 #028): this month against
   * last month, in Vietnamese calendar months, by when each eSIM was issued.
   */
  async getMyEsimSummary(
    partnerId: number,
    now: Date = new Date(),
  ): Promise<{
    thisMonth: EsimMonthFigures;
    lastMonth: EsimMonthFigures;
  }> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    // Midnight on the 1st in Vietnam (UTC+7), as UTC instants.
    const vn = new Date(now.getTime() + 7 * 3_600_000);
    const monthStart = (offset: number) =>
      new Date(
        Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth() + offset, 1) -
          7 * 3_600_000,
      );
    // When the eSIM was issued to the order: a stock eSIM was imported
    // before it was sold.
    const ISSUED = 'GREATEST(e."createdAt", o."createdAt")';
    const lastStart = monthStart(-1);
    const thisStart = monthStart(0);
    const nextStart = monthStart(1);

    const [row] = (await this.dataSource.query(
      `SELECT ${['this', 'last']
        .map((m) => {
          const [from, to] = m === 'this' ? ['$2', '$3'] : ['$4', '$2'];
          const inMonth = `${ISSUED} >= ${from} AND ${ISSUED} < ${to}`;
          return `COUNT(*) FILTER (WHERE ${inMonth}) AS "${m}Count",
              COUNT(*) FILTER (WHERE ${inMonth}
                AND ${esimLifecycleSql('e')} IN ('active', 'expired')) AS "${m}Activated",
              COALESCE(SUM(oi."vndPrice") FILTER (WHERE ${inMonth}), 0) AS "${m}Cost"`;
        })
        .join(', ')}
         FROM esim e
         JOIN order_item oi ON oi.id = e."orderItemId"
         JOIN "order" o ON o.id = oi."orderId"
        WHERE o."userId" = $1 AND o."deletedAt" IS NULL
          AND ${ISSUED} >= $4 AND ${ISSUED} < $3`,
      [partner.userId, thisStart, nextStart, lastStart],
    )) as Record<string, string | number | null>[];

    const figures = (m: 'this' | 'last'): EsimMonthFigures => {
      const count = Number(row?.[`${m}Count`] ?? 0);
      const activated = Number(row?.[`${m}Activated`] ?? 0);
      return {
        count,
        activated,
        idle: count - activated,
        costVnd: Number(row?.[`${m}Cost`] ?? 0),
      };
    };
    return { thisMonth: figures('this'), lastMonth: figures('last') };
  }

  /**
   * "Xuất file" on Quản lý eSIM (doitac-1410 #040): every eSIM matching the
   * list's filters, with everything the detail page shows — install codes and
   * links included, so the partner can hand them to customers from the file.
   */
  async exportMyEsimsToExcel(
    partnerId: number,
    filters: Omit<Parameters<PartnersService['getMyEsims']>[1], 'limit'> = {},
  ): Promise<Buffer> {
    const esims = await this.getMyEsims(partnerId, {
      ...filters,
      limit: 50_000,
      unbounded: true,
    });
    const iccids = esims.map((e) => e.iccid).filter(Boolean) as string[];
    const extra = new Map<string, Record<string, any>>();
    if (iccids.length) {
      const rows = await this.dataSource.query(
        `SELECT e.iccid, e."apnValue" AS apn, e."smdpAddress",
                e."activationCode", e.lpa, e."directAppleInstallationUrl",
                e."updatedAt", p.slug AS "planCode", p."dataMb", p.call, p.sms,
                p."operatorName", p.speed
           FROM esim e
           LEFT JOIN order_item oi ON oi.id = e."orderItemId"
           LEFT JOIN plan p ON p.id = oi."planId"
          WHERE e.iccid = ANY($1) AND e."deletedAt" IS NULL`,
        [iccids],
      );
      for (const row of rows as Record<string, any>[]) {
        extra.set(String(row.iccid), row);
      }
    }

    const yes = (v: boolean | undefined) => (v ? 'Có' : 'Không');
    const typeLabel: Record<string, string> = {
      fixed: 'Cố định',
      daily: 'Theo ngày',
      unlimited: 'Không giới hạn',
      'unlimited-reduce': 'Không giới hạn giảm tốc',
    };
    const statusLabel: Record<string, string> = {
      available: 'Chưa kích hoạt',
      sold: 'Chưa kích hoạt',
      active: 'Đang dùng',
      expired: 'Đã hết hạn',
      deactivated: 'Đã ngừng',
      refunded: 'Đã hoàn tiền',
    };
    const mbText = (mb: number | null | undefined) =>
      mb == null
        ? ''
        : mb >= 1024
          ? `${Math.round((mb / 1024) * 100) / 100} GB`
          : `${Math.round(mb)} MB`;
    const vnTime = (value: unknown) => {
      if (!value) return '';
      const date = new Date(value as string);
      return Number.isNaN(date.getTime())
        ? ''
        : date.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
    };

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'esim.vn';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('Danh sách eSIM');
    const money = '#,##0';
    sheet.columns = [
      { header: 'ICCID', key: 'iccid', width: 24 },
      { header: 'Trạng thái', key: 'status', width: 16 },
      { header: 'Mã đơn hàng', key: 'orderNumber', width: 30 },
      { header: 'Tên gói', key: 'planName', width: 36 },
      { header: 'Mã gói cước', key: 'planCode', width: 32 },
      { header: 'Điểm đến', key: 'destination', width: 18 },
      { header: 'Loại gói', key: 'type', width: 22 },
      { header: 'Dung lượng', key: 'data', width: 12 },
      { header: 'Dữ liệu đã dùng', key: 'used', width: 16 },
      { header: 'Số ngày dùng', key: 'days', width: 12 },
      { header: 'Gọi / SMS', key: 'callSms', width: 22 },
      { header: 'Nhà mạng', key: 'operator', width: 18 },
      { header: 'Tốc độ', key: 'speed', width: 10 },
      { header: 'Mua thêm', key: 'topUp', width: 9 },
      { header: 'Tiktok & AI', key: 'tiktok', width: 11 },
      { header: 'Hoàn tiền', key: 'refund', width: 10 },
      {
        header: 'Giá đại lý (VND)',
        key: 'agent',
        width: 16,
        style: { numFmt: money },
      },
      {
        header: 'Giá bán lẻ đề xuất (VND)',
        key: 'retail',
        width: 22,
        style: { numFmt: money },
      },
      { header: 'APN', key: 'apn', width: 16 },
      { header: 'SM-DP+ Address', key: 'smdp', width: 26 },
      { header: 'Activation Code', key: 'activationCode', width: 34 },
      { header: 'LPA', key: 'lpa', width: 50 },
      { header: 'Link cài đặt iPhone', key: 'apple', width: 60 },
      { header: 'Link cài đặt Android', key: 'android', width: 60 },
      { header: 'Thời gian tạo', key: 'createdAt', width: 20 },
      { header: 'Kích hoạt', key: 'activatedAt', width: 20 },
      { header: 'Hết hạn', key: 'expiresAt', width: 20 },
      { header: 'Cập nhật', key: 'updatedAt', width: 20 },
    ];
    for (const e of esims) {
      const x = extra.get(String(e.iccid)) ?? {};
      const lpa: string | null = x.lpa ?? null;
      const call = Number(x.call ?? 0);
      const sms = Number(x.sms ?? 0);
      sheet.addRow({
        iccid: e.iccid ?? '',
        status: statusLabel[e.status ?? ''] ?? e.status ?? '',
        orderNumber: e.orderNumber ?? '',
        planName: e.planName ?? '',
        planCode: x.planCode ?? '',
        destination: e.destination ?? '',
        type: typeLabel[e.planType ?? ''] ?? e.planType ?? '',
        data:
          x.dataMb == null
            ? mbText(e.dataTotal)
            : Number(x.dataMb) <= 0
              ? 'Không giới hạn'
              : mbText(Number(x.dataMb)),
        used: e.dataUsed == null ? '' : mbText(e.dataUsed),
        days: e.durationDays ?? '',
        callSms:
          call > 0 || sms > 0 ? `Gọi ${call} phút · SMS ${sms}` : 'Không',
        operator: x.operatorName ?? '',
        speed: x.speed ?? '',
        topUp: PLAN_PURCHASE_KIND_LABEL[e.purchaseKind],
        tiktok: yes(e.tiktokAi),
        refund: yes(e.refundable),
        agent: e.costVnd,
        retail: partnerSuggestedRetailVnd(e.costVnd),
        apn: x.apn ?? '',
        smdp: x.smdpAddress ?? '',
        activationCode: x.activationCode ?? '',
        lpa: lpa ?? '',
        apple:
          x.directAppleInstallationUrl ||
          (lpa
            ? `https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=${lpa}`
            : ''),
        android: lpa
          ? `https://esimsetup.android.com/esim_qrcode_provisioning?carddata=${lpa}`
          : '',
        createdAt: vnTime(e.createdAt),
        activatedAt: vnTime(e.activatedAt),
        expiresAt: vnTime(e.expiresAt),
        updatedAt: vnTime(x.updatedAt),
      });
    }
    sheet.getRow(1).font = { bold: true };
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  /**
   * The eSIM a partner bought, or a 404 — never someone else's (doitac-1410 #039).
   * An ICCID is printed on the card and easy to guess, so every per-eSIM
   * action (detail, resend, topup) checks ownership here first.
   */
  async assertOwnsEsim(
    partnerId: number,
    iccid: string,
  ): Promise<{ esimId: number; orderId: number; orderNumber: string }> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const rows = await this.dataSource.query(
      `SELECT e.id AS "esimId", o.id AS "orderId", o."orderNumber"
         FROM esim e
         JOIN order_item oi ON oi.id = e."orderItemId"
         JOIN "order" o ON o.id = oi."orderId"
        WHERE e.iccid = $1 AND o."userId" = $2
          AND o."deletedAt" IS NULL AND e."deletedAt" IS NULL
        ORDER BY e.id DESC LIMIT 1`,
      [String(iccid ?? '').trim(), partner.userId],
    );
    if (!rows.length) {
      throw new NotFoundException('Không tìm thấy eSIM này trong kho của bạn.');
    }
    return {
      esimId: Number(rows[0].esimId),
      orderId: Number(rows[0].orderId),
      orderNumber: String(rows[0].orderNumber),
    };
  }

  /**
   * What this partner pays for something whose cost is `costVnd`: the same
   * cost + tier markup, rounded to the thousand, as a new eSIM (#046) — used
   * for a topup bought for a customer (doitac-1410 #039).
   */
  async partnerAgentPriceVnd(
    partnerId: number,
    costVnd: number,
    /** The web's price for it: the agent price never goes above (#040). */
    listPriceVnd?: number,
  ): Promise<number> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    return partnerPurchaseUnitPriceVnd(
      costVnd,
      await this.purchaseMarkupPercentFor(partner),
      listPriceVnd,
    );
  }

  /**
   * Why this partner cannot pay `amountVnd` from the wallet right now, or
   * null — the purchase checks, for a topup bought for a customer
   * (doitac-1410 #039).
   */
  async partnerWalletPaymentRejection(
    partnerId: number,
    amountVnd: number,
  ): Promise<string | null> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const wallet = await this.getOrCreateWallet(partnerId);
    return partnerPurchaseRejection(
      {
        partnerType: partner.partnerType,
        partnerStatus: partner.status,
        walletLocked: wallet.status !== PartnerWalletStatusEnum.ACTIVE,
        balanceVnd: Number(wallet.balanceVnd),
      },
      {
        quantity: 1,
        unitPriceVnd: amountVnd,
        totalVnd: amountVnd,
        listUnitPriceVnd: amountVnd,
        listTotalVnd: amountVnd,
        marginVnd: 0,
        marginPercent: 0,
      },
    );
  }

  /**
   * "Chi tiết eSIM" on the partner portal (doitac-1410 #039): the admin's
   * detail page cut down to what a reseller needs — status, install codes,
   * the plan, the agent / suggested retail price and their own topups. No
   * supplier, supplier cost or buyer data.
   */
  async getMyEsimDetail(partnerId: number, iccid: string) {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const { esimId } = await this.assertOwnsEsim(partnerId, iccid);

    const [row] = await this.dataSource.query(
      `SELECT e.iccid, ${esimLifecycleSql('e')} AS status,
              e."apnValue" AS apn, e."smdpAddress",
              e."activationCode", e.lpa, e."directAppleInstallationUrl",
              e."qrAccessToken", e."dataUsed", e."dataTotal",
              e."activatedAt", e."expiresAt", e."createdAt", e."updatedAt",
              o."orderNumber", o."deliveryEmail",
              COALESCE(oi."vndPrice", 0) AS "costVnd",
              p.id AS "planId", p.name AS "planName", p.slug AS "planCode",
              p.provider, p."operatorName", p.type AS "planType",
              p."dataMb", p."durationDays", p.call, p.sms, p.speed,
              p."ipExport", p."isNonHkIp", p."dailyResetPolicy",
              p."dailyResetUtcOffset", COALESCE(p."topUp", false) AS "topUp",
              p."isAddOn", p."accelerationSupport", p.apn AS "planApn",
              p."fupSpeed", p."isKyc", p."hotSpot", p."hotSpotAllow",
              e."isRoaming", e."phoneNumber", e.eid, e."deviceModel",
              COALESCE(d.name, r.name, p."countryCode") AS destination,
              ${OPEN_ESIM_REPORT_SQL} AS "openReport",
              -- Every top-up that went through, the customer's included: they
              -- all add to what the eSIM holds (doitac-3010 #006).
              (SELECT array_agg(t."topupDataText") FROM "order" t
                WHERE t."orderType" = 'TOPUP' AND t."targetIccid" = e.iccid
                  AND t.status = 'completed' AND t."deletedAt" IS NULL
                  AND COALESCE(t."topupIsUnlimited", false) = false)
                AS "topupData"
         FROM esim e
         JOIN order_item oi ON oi.id = e."orderItemId"
         JOIN "order" o ON o.id = oi."orderId"
         LEFT JOIN plan p ON p.id = oi."planId"
         LEFT JOIN destination d ON d.id = p."destinationId"
         LEFT JOIN region r ON r.id = p."regionId"
        WHERE e.id = $1`,
      [esimId],
    );

    // Only the partner's own topups: a topup the end customer paid for on the
    // storefront has a price the partner never saw.
    const topups = await this.dataSource.query(
      `SELECT o."orderNumber", o.status, o."vndPrice", o."topupPackageName",
              o."topupDataText", o."topupDurationDays", o."topupIsUnlimited",
              o."createdAt"
         FROM "order" o
        WHERE o."orderType" = 'TOPUP' AND o."targetIccid" = $1
          AND o."userId" = $2 AND o."deletedAt" IS NULL
        ORDER BY o."createdAt" DESC`,
      [row.iccid, partner.userId],
    );

    const costVnd = Number(row.costVnd ?? 0);
    const lpa: string | null = row.lpa ?? null;

    // The whole allowance, never the package the supplier happens to report
    // (doitac-3010 #006).
    const dataTotal = esimAllowanceTotal(row);

    // TikTok & AI judged as on the price list (doitac-1410 #038).
    let tiktokAi: boolean | null = null;
    if (this.plansService && row.planId) {
      try {
        const plan = await this.plansService.findById(Number(row.planId));
        if (plan) {
          const [judged] = await this.plansService.withAppSupport([plan]);
          tiktokAi = judged?.appSupport
            ? Boolean(
                judged.appSupport.tiktokAllDevices && judged.appSupport.chatGpt,
              )
            : null;
        }
      } catch {
        tiktokAi = null;
      }
    }
    return {
      iccid: row.iccid as string,
      status: (row.status as string) ?? null,
      orderNumber: row.orderNumber as string,
      deliveryEmail: (row.deliveryEmail as string) ?? null,
      apn: (row.apn as string) ?? null,
      /** The plan's slug — "Mã gói cước" for the partner's own reconciliation. */
      planCode: (row.planCode as string) ?? null,
      ipExport:
        (row.ipExport as string) ||
        (row.isNonHkIp ? 'IP nội địa (không qua Hồng Kông)' : null),
      refundable: planRefundSupported({
        provider: row.provider,
        name: row.planName,
        operatorName: row.operatorName,
      }),
      dailyResetPolicy: (row.dailyResetPolicy as string) ?? null,
      dailyResetUtcOffset:
        row.dailyResetUtcOffset == null
          ? null
          : Number(row.dailyResetUtcOffset),
      agentPriceVnd: costVnd,
      suggestedRetailVnd: partnerSuggestedRetailVnd(costVnd),
      createdAt: row.createdAt ?? null,
      activatedAt: row.activatedAt ?? null,
      expiresAt: row.expiresAt ?? null,
      updatedAt: row.updatedAt ?? null,
      dataUsed: row.dataUsed == null ? null : Number(row.dataUsed),
      dataTotal,
      // Unlimited plans read "100 MB / ∞" (vande-1411 #044).
      planType: (row.planType as string) ?? null,
      // doitac-3010 #006, as on the admin's eSIM page:
      /** "Tốc độ sau khi hết data". */
      throttleSpeed: (row.fupSpeed as string) ?? null,
      kycRequired: Boolean(row.isKyc),
      hotspot: row.hotSpot == null ? null : Boolean(row.hotSpot),
      hotspotAllow: (row.hotSpotAllow as string) ?? null,
      roaming: row.isRoaming == null ? null : Boolean(row.isRoaming),
      phoneNumber: (row.phoneNumber as string) ?? null,
      eid: (row.eid as string) ?? null,
      deviceModel: (row.deviceModel as string) ?? null,
      /** Null when the APN is not known yet — "không rõ", not "no". */
      tiktokAi,
      smdpAddress: (row.smdpAddress as string) ?? null,
      activationCode: (row.activationCode as string) ?? null,
      lpa,
      // Same links as the purchase email (1779400000000).
      appleInstallUrl:
        (row.directAppleInstallationUrl as string) ||
        (lpa
          ? `https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=${lpa}`
          : null),
      androidInstallUrl: lpa
        ? `https://esimsetup.android.com/esim_qrcode_provisioning?carddata=${lpa}`
        : null,
      plan: {
        name: (row.planName as string) ?? null,
        destination: (row.destination as string) ?? null,
        type: (row.planType as string) ?? null,
        dataMb: row.dataMb == null ? null : Number(row.dataMb),
        durationDays:
          row.durationDays == null ? null : Number(row.durationDays),
        call: row.call == null ? null : Number(row.call),
        sms: row.sms == null ? null : Number(row.sms),
        operatorName: (row.operatorName as string) ?? null,
        speed: (row.speed as string) ?? null,
        topUp: Boolean(row.topUp),
        purchaseKind: planPurchaseKind({
          provider: row.provider as string,
          topUp: row.topUp as boolean,
          isAddOn: row.isAddOn as boolean,
          accelerationSupport: row.accelerationSupport as number,
          apn: row.planApn as string,
        }),
        // Billion: whether THIS eSIM takes a topup is known only from its
        // recharge products (F052), so the screen asks for them (#064).
        topUpPerEsim: row.provider === 'billion',
      },
      openReport: (row.openReport as 'fault' | 'refund' | null) ?? null,
      topups: (topups as Record<string, any>[]).map((t) => ({
        orderNumber: String(t.orderNumber),
        status: String(t.status),
        priceVnd: Number(t.vndPrice ?? 0),
        packageName: (t.topupPackageName as string) ?? null,
        dataText: (t.topupDataText as string) ?? null,
        durationDays:
          t.topupDurationDays == null ? null : Number(t.topupDurationDays),
        isUnlimited: Boolean(t.topupIsUnlimited),
        createdAt: t.createdAt ?? null,
      })),
    };
  }

  /**
   * The orders this distribution partner placed themselves (#046).
   *
   * `getMyOrders` above answers the marketing question — orders somebody else
   * placed that were credited to this partner. This one is the opposite: the
   * partner's own buying, which is the only kind of order a distribution
   * partner has.
   */
  async getMyPurchases(
    partnerId: number | null,
    filters: {
      search?: string;
      status?: string;
      limit?: number;
      // The "Đơn hàng" filters (doitac-1410 #041):
      orderNumber?: string;
      planName?: string;
      iccid?: string;
      /** The customer's email the eSIM was sent to. */
      email?: string;
      /** BUY_NEW (a new eSIM) or TOPUP. */
      orderType?: string;
      /** Bought from–to, in Vietnamese days. */
      from?: string;
      to?: string;
      /** The Excel export takes every order, not one screen (doitac-1410 #043). */
      unbounded?: boolean;
    } = {},
  ): Promise<
    {
      orderNumber: string;
      partnerId: number;
      partnerName: string | null;
      status: string;
      orderType: string | null;
      paidVnd: number;
      listVnd: number;
      refundedVnd: number;
      /** Doanh thu bán ra theo giá niêm yết esim.vn. */
      listPriceVnd: number;
      /** Giá vốn đã trừ ví, đã trừ phần hoàn lại. */
      walletCostVnd: number;
      /** Doanh thu bán ra − giá vốn đã trừ ví; có thể âm. */
      marginVnd: number;
      esimCount: number;
      createdAt: string;
      items: { planName: string | null; quantity: number; vndPrice: number }[];
      /** The customer the eSIM was emailed to (doitac-1410 #042). */
      deliveryEmail: string | null;
      /** A topup order's package and the eSIM it went to. */
      topupPackageName: string | null;
      targetIccid: string | null;
      /** The order's eSIMs, for "Báo lỗi" from the order list (doitac-3010 #029). */
      esims: {
        iccid: string;
        refundable: boolean;
        openReport: 'fault' | 'refund' | null;
      }[];
      /** A fault or refund request still open on one of its eSIMs. */
      openReport: 'fault' | 'refund' | null;
    }[]
  > {
    // A null partner is the admin's view of every distribution partner at once
    // (#071). Scoping by the partner's own user id is what makes a "purchase"
    // a purchase, so the wide version joins partner rather than dropping it.
    const partner = partnerId
      ? await this.getPartnerOrThrowById(partnerId)
      : null;
    const limit = Math.min(
      Math.max(filters.limit ?? 50, 1),
      // The whole history, paged in the portal (doitac-3010 #029).
      filters.unbounded ? 50_000 : 5_000,
    );
    // A pasted "#ORD-…" still finds the order (#057, test round 4).
    const search = filters.search?.trim().replace(/^#+\s*/, '') || null;
    const status = filters.status?.trim() || null;
    const text = (value?: string) =>
      value?.trim().replace(/^#+\s*/, '') || null;
    const orderType = ['BUY_NEW', 'TOPUP'].includes(filters.orderType ?? '')
      ? filters.orderType!
      : null;
    const range =
      filters.from || filters.to
        ? resolveSummaryRange({
            from: filters.from || filters.to,
            to: filters.to || filters.from,
          })
        : null;

    const rows = await this.dataSource.query(
      `SELECT o."orderNumber",
              o.status,
              pa.id AS "partnerId",
              -- A company by its own name (doitac-1410 #058).
              CASE WHEN pa."legalType" = 'company' AND pa."companyName" IS NOT NULL
                   THEN pa."companyName" ELSE pa."contactName" END AS "partnerName",
              o."orderType",
              ${ORDER_REVENUE_SQL} AS "paidVnd",
              -- Before any discount, so the page can show what the margin was.
              COALESCE(NULLIF(o."subtotalVndPrice", 0), ${ORDER_REVENUE_SQL}) AS "listVnd",
              COALESCE(o."refundedAmountVnd", 0) AS "refundedVnd",
              -- "Doanh thu bán ra" = giá niêm yết esim.vn (chốt 02/10/2026,
              -- phương án a): đối tác không nhập giá bán của họ, nên đây là
              -- con số duy nhất hệ thống biết chắc.
              COALESCE(SUM(p."vndPrice" * oi.quantity), 0) AS "listPriceVnd",
              -- Giá vốn thật sự đã trừ ví, đã trừ phần hoàn lại. Lấy từ sổ ví
              -- chứ không từ tổng đơn: hoàn tiền eSIM lỗi (#046) ghi vào ví và
              -- không đụng tới đơn, nên tổng đơn sẽ nói sai.
              (
                SELECT COALESCE(-SUM(t."amountVnd"), 0)::bigint
                  FROM partner_wallet_transaction t
                 WHERE t."orderId" = o.id
                   AND t.type IN ('${PartnerWalletTransactionTypeEnum.ORDER_PURCHASE}',
                                  '${PartnerWalletTransactionTypeEnum.ORDER_PURCHASE_REVERSAL}')
              ) AS "walletCostVnd",
              o."createdAt",
              o."deliveryEmail",
              o."topupPackageName",
              o."targetIccid",
              (
                SELECT COALESCE(json_agg(json_build_object(
                         'iccid', e.iccid,
                         'provider', ep.provider,
                         'name', ep.name,
                         'operatorName', ep."operatorName",
                         'openReport', ${OPEN_ESIM_REPORT_SQL}
                       ) ORDER BY e.id), '[]')
                  FROM esim e
                  JOIN order_item eoi ON eoi.id = e."orderItemId"
                  LEFT JOIN plan ep ON ep.id = eoi."planId"
                 WHERE eoi."orderId" = o.id AND e.iccid IS NOT NULL
              ) AS esims,
              COALESCE(
                json_agg(
                  json_build_object(
                    -- The standard name, as the admin shows it (doitac-3010 #029).
                    'planName', ${planNameWithDaysSql()},
                    'quantity', oi.quantity,
                    'vndPrice', oi."vndPrice"
                  ) ORDER BY oi.id
                ) FILTER (WHERE oi.id IS NOT NULL),
                '[]'
              ) AS items,
              (
                SELECT count(*)::int FROM esim e
                JOIN order_item oi2 ON oi2.id = e."orderItemId"
                WHERE oi2."orderId" = o.id
              ) AS "esimCount"
       FROM "order" o
       JOIN partner pa
         ON pa."userId" = o."userId"
        AND pa."deletedAt" IS NULL
        AND pa."partnerType" = '${PartnerTypeEnum.DISTRIBUTION}'
       LEFT JOIN order_item oi ON oi."orderId" = o.id
       LEFT JOIN plan p ON p.id = oi."planId"
       WHERE ($1::int IS NULL OR o."userId" = $1)
         AND o."deletedAt" IS NULL
         AND ($2::text IS NULL OR o.status = $2)
         -- One box for the order number, the customer's email, an ICCID or
         -- a plan name (doitac-3010 #029); EXISTS so a matching order still
         -- lists all its products.
         AND (
           $3::text IS NULL
           OR o."orderNumber" ILIKE '%' || $3 || '%'
           OR o."deliveryEmail" ILIKE '%' || $3 || '%'
           OR o."targetIccid" ILIKE '%' || $3 || '%'
           OR o."topupPackageName" ILIKE '%' || $3 || '%'
           OR EXISTS (SELECT 1 FROM order_item si JOIN plan sp ON sp.id = si."planId"
                       WHERE si."orderId" = o.id
                         AND (sp.name ILIKE '%' || $3 || '%'
                              OR sp."standardName" ILIKE '%' || $3 || '%'))
           OR EXISTS (SELECT 1 FROM order_item si JOIN esim se ON se."orderItemId" = si.id
                       WHERE si."orderId" = o.id AND se.iccid ILIKE '%' || $3 || '%')
         )
         -- doitac-1410 #041. EXISTS rather than a WHERE on the joined line,
         -- so an order still lists all its products when one of them matches.
         AND ($5::text IS NULL OR o."orderNumber" ILIKE '%' || $5 || '%')
         AND (
           $6::text IS NULL
           OR o."topupPackageName" ILIKE '%' || $6 || '%'
           OR EXISTS (SELECT 1 FROM order_item fi JOIN plan fp ON fp.id = fi."planId"
                       WHERE fi."orderId" = o.id
                         AND (fp.name ILIKE '%' || $6 || '%'
                              OR fp."standardName" ILIKE '%' || $6 || '%'))
         )
         AND (
           $7::text IS NULL
           OR o."targetIccid" ILIKE '%' || $7 || '%'
           OR EXISTS (SELECT 1 FROM order_item fi JOIN esim fe ON fe."orderItemId" = fi.id
                       WHERE fi."orderId" = o.id AND fe.iccid ILIKE '%' || $7 || '%')
         )
         AND ($8::text IS NULL OR o."deliveryEmail" ILIKE '%' || $8 || '%')
         AND ($9::text IS NULL OR COALESCE(o."orderType", 'BUY_NEW') = $9)
         AND ($10::timestamptz IS NULL OR o."createdAt" >= $10)
         AND ($11::timestamptz IS NULL OR o."createdAt" < $11)
       GROUP BY o.id, pa.id
       ORDER BY o."createdAt" DESC
       LIMIT $4`,
      [
        partner?.userId ?? null,
        status,
        search,
        limit,
        text(filters.orderNumber),
        text(filters.planName),
        text(filters.iccid),
        text(filters.email),
        orderType,
        range?.from ?? null,
        range?.to ?? null,
      ],
    );

    return (rows as Record<string, any>[]).map((row) => ({
      orderNumber: String(row.orderNumber),
      partnerId: Number(row.partnerId ?? 0),
      partnerName: row.partnerName ?? null,
      status: String(row.status),
      orderType: row.orderType ?? null,
      paidVnd: Number(row.paidVnd ?? 0),
      listVnd: Number(row.listVnd ?? 0),
      refundedVnd: Number(row.refundedVnd ?? 0),
      listPriceVnd: Number(row.listPriceVnd ?? 0),
      walletCostVnd: Number(row.walletCostVnd ?? 0),
      /**
       * Chênh lệch đối tác lãi nếu bán đúng giá niêm yết. Âm là có thật khi
       * markup của hạng vượt giá niêm yết — hiện nguyên số âm thay vì kẹp về 0.
       */
      marginVnd: Number(row.listPriceVnd ?? 0) - Number(row.walletCostVnd ?? 0),
      esimCount: Number(row.esimCount ?? 0),
      createdAt: row.createdAt,
      items: (row.items ?? []).map((item: Record<string, unknown>) => ({
        planName: (item.planName as string) ?? null,
        quantity: Number(item.quantity ?? 0),
        vndPrice: Number(item.vndPrice ?? 0),
      })),
      deliveryEmail: row.deliveryEmail ?? null,
      topupPackageName: row.topupPackageName ?? null,
      targetIccid: row.targetIccid ?? null,
      ...purchaseEsims(row.esims),
    }));
  }

  /**
   * The line on top of "Đơn hàng" (doitac-3010 #029): this month against last
   * month, in Vietnamese calendar months.
   */
  async getMyPurchaseSummary(
    partnerId: number,
    now: Date = new Date(),
  ): Promise<{
    thisMonth: PurchaseMonthFigures;
    lastMonth: PurchaseMonthFigures;
  }> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const vn = new Date(now.getTime() + 7 * 3_600_000);
    const monthStart = (offset: number) =>
      new Date(
        Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth() + offset, 1) -
          7 * 3_600_000,
      );
    const lastStart = monthStart(-1);
    const thisStart = monthStart(0);
    const nextStart = monthStart(1);

    const rows = (await this.dataSource.query(
      `SELECT CASE WHEN o."createdAt" >= $2 THEN 'this' ELSE 'last' END AS month,
              COUNT(*)::int AS orders,
              COALESCE(SUM(${ORDER_REVENUE_SQL}), 0) AS "paidVnd",
              COALESCE(SUM(COALESCE(o."refundedAmountVnd", 0)), 0) AS "refundedVnd",
              COALESCE(SUM((SELECT count(*) FROM esim e
                              JOIN order_item eoi ON eoi.id = e."orderItemId"
                             WHERE eoi."orderId" = o.id)), 0) AS esims
         FROM "order" o
        WHERE o."userId" = $1 AND o."deletedAt" IS NULL
          AND o."createdAt" >= $4 AND o."createdAt" < $3
        GROUP BY 1`,
      [partner.userId, thisStart, nextStart, lastStart],
    )) as Record<string, string | number>[];

    const figures = (month: 'this' | 'last'): PurchaseMonthFigures => {
      const row = rows.find((r) => r.month === month);
      return {
        orders: Number(row?.orders ?? 0),
        paidVnd: Number(row?.paidVnd ?? 0),
        esims: Number(row?.esims ?? 0),
        refundedVnd: Number(row?.refundedVnd ?? 0),
      };
    };
    return { thisMonth: figures('this'), lastMonth: figures('last') };
  }

  /**
   * "Xuất file" on Đơn hàng (doitac-1410 #043): every order matching the
   * list's filters. Sheet "Đơn hàng" has one row per order; sheet "Sản phẩm"
   * one row per product line with its plan details and its ICCIDs.
   */
  async exportMyPurchasesToExcel(
    partnerId: number,
    filters: Omit<
      Parameters<PartnersService['getMyPurchases']>[1],
      'limit'
    > = {},
  ): Promise<Buffer> {
    const purchases = await this.getMyPurchases(partnerId, {
      ...filters,
      limit: 50_000,
      unbounded: true,
    });
    const codes = purchases.map((p) => p.orderNumber);
    const lines: Record<string, any>[] = codes.length
      ? await this.dataSource.query(
          `SELECT o."orderNumber", oi.id, oi.quantity, oi."vndPrice",
                  ${planNameWithDaysSql()} AS "planName", p.slug AS "planCode", p."dataMb",
                  p.call, p.sms, p."durationDays", p."operatorName", p.speed,
                  p.type,
                  COALESCE(d.name, r.name, p."countryCode") AS destination,
                  (SELECT string_agg(e.iccid, ', ' ORDER BY e.id) FROM esim e
                    WHERE e."orderItemId" = oi.id AND e."deletedAt" IS NULL)
                    AS iccids
             FROM "order" o
             JOIN order_item oi ON oi."orderId" = o.id
             LEFT JOIN plan p ON p.id = oi."planId"
             LEFT JOIN destination d ON d.id = p."destinationId"
             LEFT JOIN region r ON r.id = p."regionId"
            WHERE o."orderNumber" = ANY($1)
            ORDER BY o."createdAt" DESC, oi.id`,
          [codes],
        )
      : [];

    const statusLabel: Record<string, string> = {
      pending: 'Chờ thanh toán',
      paid: 'Đã thanh toán',
      processing: 'Đang xử lý',
      completed: 'Hoàn tất',
      cancelled: 'Đã huỷ',
      failed: 'Thất bại',
      refunded: 'Đã hoàn tiền',
      manual_intervention: 'esim.vn đang xử lý',
    };
    const typeLabel: Record<string, string> = {
      fixed: 'Cố định',
      daily: 'Theo ngày',
      unlimited: 'Không giới hạn',
      'unlimited-reduce': 'Không giới hạn giảm tốc',
    };
    const vnTime = (value: unknown) => {
      if (!value) return '';
      const date = new Date(value as string);
      return Number.isNaN(date.getTime())
        ? ''
        : date.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
    };
    const dataText = (mb: unknown) => {
      if (mb == null) return '';
      const n = Number(mb);
      if (n <= 0) return 'Không giới hạn';
      return n >= 1024 ? `${Math.round((n / 1024) * 100) / 100} GB` : `${n} MB`;
    };
    const money = '#,##0';

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'esim.vn';
    workbook.created = new Date();

    const orders = workbook.addWorksheet('Đơn hàng');
    orders.columns = [
      { header: 'Mã đơn hàng', key: 'orderNumber', width: 30 },
      { header: 'Khách hàng (email nhận eSIM)', key: 'email', width: 30 },
      { header: 'Sản phẩm', key: 'products', width: 50 },
      { header: 'Số eSIM', key: 'esims', width: 9 },
      {
        header: 'Tổng tiền (VND)',
        key: 'paid',
        width: 16,
        style: { numFmt: money },
      },
      {
        header: 'Đã hoàn (VND)',
        key: 'refunded',
        width: 14,
        style: { numFmt: money },
      },
      {
        header: 'Tổng giá bán lẻ đề xuất (VND)',
        key: 'retail',
        width: 26,
        style: { numFmt: money },
      },
      { header: 'Loại đơn', key: 'type', width: 10 },
      { header: 'ICCID được topup', key: 'targetIccid', width: 24 },
      { header: 'Ngày mua', key: 'createdAt', width: 20 },
      { header: 'Trạng thái', key: 'status', width: 18 },
    ];
    for (const p of purchases) {
      const own = lines.filter((l) => l.orderNumber === p.orderNumber);
      const isTopup = p.orderType === 'TOPUP';
      orders.addRow({
        orderNumber: p.orderNumber,
        email: p.deliveryEmail ?? '',
        products: isTopup
          ? (p.topupPackageName ?? 'Gói topup')
          : own
              .map((l) => `${l.planName ?? '—'} × ${Number(l.quantity)}`)
              .join('; '),
        esims: p.esimCount,
        paid: p.paidVnd,
        refunded: p.refundedVnd,
        retail: isTopup
          ? null
          : own.reduce(
              (sum, l) =>
                sum +
                partnerSuggestedRetailVnd(Number(l.vndPrice ?? 0)) *
                  Number(l.quantity ?? 0),
              0,
            ),
        type: isTopup ? 'Topup' : 'Mua eSIM',
        targetIccid: p.targetIccid ?? '',
        createdAt: vnTime(p.createdAt),
        status: statusLabel[p.status] ?? p.status,
      });
    }

    const items = workbook.addWorksheet('Sản phẩm');
    items.columns = [
      { header: 'Mã đơn hàng', key: 'orderNumber', width: 30 },
      { header: 'Tên sản phẩm', key: 'planName', width: 36 },
      { header: 'Mã gói cước', key: 'planCode', width: 32 },
      { header: 'Số lượng', key: 'quantity', width: 9 },
      {
        header: 'Giá đại lý / eSIM (VND)',
        key: 'unit',
        width: 20,
        style: { numFmt: money },
      },
      {
        header: 'Tổng giá đại lý (VND)',
        key: 'agent',
        width: 20,
        style: { numFmt: money },
      },
      {
        header: 'Tổng giá bán lẻ đề xuất (VND)',
        key: 'retail',
        width: 26,
        style: { numFmt: money },
      },
      { header: 'Điểm đến', key: 'destination', width: 18 },
      { header: 'Dung lượng', key: 'data', width: 12 },
      { header: 'Gọi / SMS', key: 'callSms', width: 22 },
      { header: 'Thời hạn (ngày)', key: 'days', width: 14 },
      { header: 'Nhà mạng', key: 'operator', width: 18 },
      { header: 'Tốc độ', key: 'speed', width: 10 },
      { header: 'Loại gói', key: 'type', width: 22 },
      { header: 'ICCID', key: 'iccids', width: 60 },
    ];
    for (const l of lines) {
      const unit = Number(l.vndPrice ?? 0);
      const quantity = Number(l.quantity ?? 0);
      const call = Number(l.call ?? 0);
      const sms = Number(l.sms ?? 0);
      items.addRow({
        orderNumber: l.orderNumber,
        planName: l.planName ?? '',
        planCode: l.planCode ?? '',
        quantity,
        unit,
        agent: unit * quantity,
        retail: partnerSuggestedRetailVnd(unit) * quantity,
        destination: l.destination ?? '',
        data: dataText(l.dataMb),
        callSms:
          call > 0 || sms > 0 ? `Gọi ${call} phút · SMS ${sms}` : 'Không',
        days: l.durationDays ?? '',
        operator: l.operatorName ?? '',
        speed: l.speed ?? '',
        type: typeLabel[l.type ?? ''] ?? l.type ?? '',
        iccids: l.iccids ?? '',
      });
    }

    for (const sheet of [orders, items]) {
      sheet.getRow(1).font = { bold: true };
      sheet.views = [{ state: 'frozen', ySplit: 1 }];
    }
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  /**
   * The topups and add-ons a partner bought from the deposit wallet for these
   * eSIMs, refunded with them (doitac-0911 #002): the eSIM is given back, so
   * what was bought on top of it is too. Each topup gets back what its wallet
   * has not had back yet, reads "Đã hoàn tiền", and carries a refund record.
   * Never throws: a failure is returned for the admin to finish by hand.
   */
  async refundPartnerTopupsOfIccids(
    iccids: string[],
    ctx: { sourceOrderNumber: string; reason: string; adminId: number | null },
  ): Promise<{
    refunded: { orderNumber: string; amountVnd: number; iccid: string }[];
    warnings: string[];
  }> {
    const refunded: {
      orderNumber: string;
      amountVnd: number;
      iccid: string;
    }[] = [];
    const warnings: string[] = [];
    const list = [...new Set(iccids.map((v) => String(v).trim()))].filter(
      Boolean,
    );
    if (!list.length) return { refunded, warnings };
    const topups: Record<string, any>[] = await this.dataSource.query(
      `SELECT o.id, o."orderNumber", o."userId", o."targetIccid"
         FROM "order" o
        WHERE o."orderType" = 'TOPUP'
          AND o."paymentMethod" = 'partner_wallet'
          AND o."targetIccid" = ANY($1::text[])
          AND o.status IN ('paid', 'completed')
          AND o."deletedAt" IS NULL
        ORDER BY o.id`,
      [list],
    );
    for (const topup of topups) {
      try {
        const room = await this.partnerPurchaseRefundRoom(Number(topup.id));
        if (!room || room.remainingVnd <= 0) continue;
        const amount = room.remainingVnd;
        await this.refundWalletForPurchase(room.partnerId, {
          orderId: Number(topup.id),
          orderNumber: topup.orderNumber,
          amountVnd: amount,
          suffix: 'with-esim',
          reason: `Hoàn kèm eSIM ${topup.targetIccid} của đơn ${ctx.sourceOrderNumber}: ${ctx.reason}`,
          createdByAdminId: ctx.adminId ?? undefined,
        });
        await this.dataSource.query(
          `INSERT INTO order_refund
             ("orderId", "userId", mode, "amountVnd", status, reason,
              "adminNote", "createdByAdminId", "esimCount")
           VALUES ($1, $2, 'partner_wallet', $3, 'completed', $4, $5, $6, 0)`,
          [
            topup.id,
            topup.userId,
            amount,
            ctx.reason,
            `Hoàn kèm eSIM ${topup.targetIccid} của đơn ${ctx.sourceOrderNumber}`,
            ctx.adminId,
          ],
        );
        await this.dataSource.query(
          `UPDATE "order"
              SET status = 'refunded', "refundStatus" = 'completed',
                  "refundedAmountVnd" = "refundedAmountVnd" + $2
            WHERE id = $1`,
          [topup.id, amount],
        );
        refunded.push({
          orderNumber: topup.orderNumber,
          amountVnd: amount,
          iccid: topup.targetIccid,
        });
      } catch (err) {
        this.logger.error(
          `refundPartnerTopupsOfIccids: ${topup.orderNumber}: ${(err as Error).message}`,
        );
        warnings.push(
          `Chưa hoàn được đơn ${topup.orderNumber} vào ví ký quỹ: ${(err as Error).message}. Vui lòng hoàn đơn này thủ công.`,
        );
      }
    }
    return { refunded, warnings };
  }

  /**
   * Who paid an order from a partner deposit wallet, and how much of it the
   * wallet has not had back yet (doitac-0911 #001) — the cap of any refund.
   */
  async partnerPurchaseRefundRoom(
    orderId: number,
  ): Promise<{ partnerId: number; remainingVnd: number } | null> {
    const [row] = await this.dataSource.query(
      `SELECT pa.id AS "partnerId",
              (SELECT COALESCE(-SUM(t."amountVnd"), 0)::bigint
                 FROM partner_wallet_transaction t
                WHERE t."orderId" = o.id
                  AND t.type IN ('${PartnerWalletTransactionTypeEnum.ORDER_PURCHASE}',
                                 '${PartnerWalletTransactionTypeEnum.ORDER_PURCHASE_REVERSAL}')
              ) AS "remainingVnd"
         FROM "order" o
         JOIN partner pa ON pa."userId" = o."userId" AND pa."deletedAt" IS NULL
        WHERE o.id = $1`,
      [orderId],
    );
    if (!row) return null;
    return {
      partnerId: Number(row.partnerId),
      remainingVnd: Math.max(0, Number(row.remainingVnd ?? 0)),
    };
  }

  /**
   * One of this partner's own orders, or a 404 (doitac-1410 #042) — an order
   * code is easy to guess, so every per-order action checks this first.
   */
  async assertOwnsPurchase(
    partnerId: number,
    orderNumber: string,
  ): Promise<{ orderId: number; orderNumber: string; orderType: string }> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const rows = await this.dataSource.query(
      `SELECT id, "orderNumber", COALESCE("orderType", 'BUY_NEW') AS "orderType"
         FROM "order"
        WHERE "orderNumber" = $1 AND "userId" = $2 AND "deletedAt" IS NULL`,
      [
        String(orderNumber ?? '')
          .trim()
          .replace(/^#+\s*/, ''),
        partner.userId,
      ],
    );
    if (!rows.length) {
      throw new NotFoundException('Không tìm thấy đơn hàng này.');
    }
    return {
      orderId: Number(rows[0].id),
      orderNumber: String(rows[0].orderNumber),
      orderType: String(rows[0].orderType),
    };
  }

  /**
   * Which lines of a purchase are short of eSIMs, and whether the partner may
   * ask the supplier again (vande-0411 #011).
   */
  async purchaseRetryLines(orderId: number): Promise<
    {
      itemId: number;
      missing: number;
      canRetry: boolean;
      accepted: boolean;
      /** Tries made so far, the order's own first one included. */
      attempts: number;
      /** When the automatic retry asks again, or null when it will not. */
      nextRetryAt: string | null;
      /** The last try, for "Lần thử gần nhất" (vande-1411 #002). */
      lastAttemptAt: string | null;
      /** Its money went back (or it was cancelled): never asked again. */
      settled: boolean;
    }[]
  > {
    const rows: Record<string, any>[] = await this.dataSource.query(
      `SELECT oi.id, oi.quantity, oi."orderRequestId", oi."lastProvisionError",
              oi.status AS "itemStatus", oi."provisionAttempts",
              oi."lastProvisionAttemptAt", o."createdAt",
              o.status, p.provider,
              (SELECT COUNT(*) FROM esim e
                WHERE e."orderItemId" = oi.id AND e."deletedAt" IS NULL)::int AS delivered
         FROM order_item oi
         JOIN "order" o ON o.id = oi."orderId"
         LEFT JOIN plan p ON p.id = oi."planId"
        WHERE oi."orderId" = $1`,
      [orderId],
    );
    return rows
      .map((row) => {
        const missing = Number(row.quantity ?? 0) - Number(row.delivered ?? 0);
        const accepted = Boolean(row.orderRequestId);
        // A line whose money already went back (the old automatic refund, or
        // an admin's) must not be asked again: a delivery then hands the
        // partner the eSIM for free (doitac-0911 #001).
        const settled = ['failed', 'refunded', 'cancelled'].includes(
          String(row.itemStatus ?? ''),
        );
        const next =
          settled || accepted
            ? null
            : nextAutoRetryAt(
                { status: row.status, createdAt: row.createdAt },
                {
                  id: Number(row.id),
                  orderRequestId: row.orderRequestId,
                  provisionAttempts: row.provisionAttempts,
                  lastProvisionError: row.lastProvisionError,
                  lastProvisionAttemptAt: row.lastProvisionAttemptAt,
                },
                row.provider ?? null,
              );
        return {
          itemId: Number(row.id),
          missing: Math.max(0, missing),
          accepted,
          attempts: Number(row.provisionAttempts ?? 0),
          nextRetryAt: next ? next.toISOString() : null,
          lastAttemptAt: row.lastProvisionAttemptAt
            ? new Date(row.lastProvisionAttemptAt).toISOString()
            : null,
          settled,
          canRetry:
            missing > 0 &&
            !accepted &&
            !settled &&
            row.status === 'paid' &&
            !isDuplicateOrderRefusal(row.lastProvisionError) &&
            (AUTO_RETRY_PROVIDERS.includes(
              String(row.provider ?? '').toLowerCase(),
            ) ||
              isDefiniteRefusal(row.lastProvisionError)),
        };
      })
      .filter((line) => line.missing > 0);
  }

  /**
   * "Chi tiết đơn hàng" on the partner portal (doitac-1410 #042): the admin's
   * order page without the customer block — the order, the email the QR went
   * to, each product with its total at the agent price and at the suggested
   * retail price, and the eSIMs under it. No supplier or supplier cost.
   */
  async getMyPurchaseDetail(partnerId: number, orderNumber: string) {
    const { orderId, orderNumber: code } = await this.assertOwnsPurchase(
      partnerId,
      orderNumber,
    );
    const [summary] = (
      await this.getMyPurchases(partnerId, { orderNumber: code, limit: 200 })
    ).filter((p) => p.orderNumber === code);

    const [order] = await this.dataSource.query(
      `SELECT o."updatedAt", o."topupDataText", o."topupDurationDays",
              o."topupIsUnlimited"
         FROM "order" o WHERE o.id = $1`,
      [orderId],
    );

    const lines = await this.dataSource.query(
      `SELECT oi.id, oi.quantity, oi."vndPrice",
              -- The standard name, with the days picked (vande-2011 #005);
              -- the supplier's own name was shown here and in the queue.
              ${planNameWithDaysSql()} AS "planName",
              p.provider, p."operatorName", p."dataMb", p.call, p.sms,
              p."durationDays", p.speed, p.type,
              p.slug, p."isKyc", p."topUp", p."fupSpeed",
              p."isAddOn", p."accelerationSupport", p.apn AS "planApn",
              COALESCE(d.name, r.name, p."countryCode") AS destination
         FROM order_item oi
         LEFT JOIN plan p ON p.id = oi."planId"
         LEFT JOIN destination d ON d.id = p."destinationId"
         LEFT JOIN region r ON r.id = p."regionId"
        WHERE oi."orderId" = $1
        ORDER BY oi.id`,
      [orderId],
    );
    const esims = await this.dataSource.query(
      `SELECT e.id, e."orderItemId", e.iccid,
              ${esimLifecycleSql('e')} AS status, e."activatedAt",
              e."expiresAt", e."dataUsed", e."dataTotal",
              ${OPEN_ESIM_REPORT_SQL} AS "openReport",
              -- Topups bought for it from the deposit wallet, refunded with
              -- it (doitac-0911 #002), with what each would give back.
              (SELECT COALESCE(json_agg(json_build_object(
                        'orderNumber', t."orderNumber",
                        'amountVnd', (SELECT COALESCE(-SUM(w."amountVnd"), 0)
                                        FROM partner_wallet_transaction w
                                       WHERE w."orderId" = t.id
                                         AND w.type IN ('${PartnerWalletTransactionTypeEnum.ORDER_PURCHASE}',
                                                        '${PartnerWalletTransactionTypeEnum.ORDER_PURCHASE_REVERSAL}')))
                        ORDER BY t.id), '[]'::json)
                 FROM "order" t
                WHERE t."orderType" = 'TOPUP'
                  AND t."paymentMethod" = 'partner_wallet'
                  AND t."targetIccid" = e.iccid
                  AND t.status IN ('paid', 'completed')
                  AND t."deletedAt" IS NULL) AS "openTopups"
         FROM esim e
         JOIN order_item oi ON oi.id = e."orderItemId"
        WHERE oi."orderId" = $1 AND e."deletedAt" IS NULL
        ORDER BY e.id`,
      [orderId],
    );

    const shortLines = new Map(
      (await this.purchaseRetryLines(orderId)).map((l) => [l.itemId, l]),
    );

    const products = (lines as Record<string, any>[]).map((line) => {
      const quantity = Number(line.quantity ?? 0);
      const short = shortLines.get(Number(line.id));
      // The line stores the unit price (submitPartnerPurchase).
      const unit = Number(line.vndPrice ?? 0);
      const agentTotalVnd = unit * quantity;
      return {
        itemId: Number(line.id),
        planName: (line.planName as string) ?? null,
        quantity,
        /** eSIMs not delivered yet, and what can be done (vande-0411 #011). */
        missingEsims: short?.missing ?? 0,
        canRetryEsims: short?.canRetry ?? false,
        supplierAccepted: short?.accepted ?? false,
        /** For "đã thử N lần, tự gọi lại …" (doitac-0911 #001). */
        provisionAttempts: short?.attempts ?? 0,
        nextRetryAt: short?.nextRetryAt ?? null,
        lastAttemptAt: short?.lastAttemptAt ?? null,
        /** Refunded or cancelled: out of "Hàng đợi eSIM lỗi" (#002). */
        lineSettled: short?.settled ?? false,
        /** One eSIM at the agent price — what a refund of it gives back (#058). */
        unitVnd: unit,
        agentTotalVnd,
        suggestedRetailTotalVnd: partnerSuggestedRetailVnd(unit) * quantity,
        destination: (line.destination as string) ?? null,
        dataMb: line.dataMb == null ? null : Number(line.dataMb),
        call: line.call == null ? null : Number(line.call),
        sms: line.sms == null ? null : Number(line.sms),
        durationDays:
          line.durationDays == null ? null : Number(line.durationDays),
        operatorName: (line.operatorName as string) ?? null,
        speed: (line.speed as string) ?? null,
        type: (line.type as string) ?? null,
        // doitac-3010 #005: like the admin's order page.
        /** "Mã gói cước": our own code, to look the plan up on our side. */
        planCode: (line.slug as string) ?? null,
        kycRequired: Boolean(line.isKyc),
        topUp: Boolean(line.topUp),
        purchaseKind: planPurchaseKind({
          provider: line.provider as string,
          topUp: line.topUp as boolean,
          isAddOn: line.isAddOn as boolean,
          accelerationSupport: line.accelerationSupport as number,
          apn: line.planApn as string,
        }),
        /** "Tốc độ sau khi hết data". */
        throttleSpeed: (line.fupSpeed as string) ?? null,
        refundable: planRefundSupported({
          provider: line.provider,
          name: line.planName,
          operatorName: line.operatorName,
        }),
        esims: (esims as Record<string, any>[])
          .filter((e) => Number(e.orderItemId) === Number(line.id))
          .map((e) => ({
            // The admin opens the eSIM by id (doitac-3010 #039).
            esimId: Number(e.id),
            iccid: String(e.iccid),
            status: (e.status as string) ?? null,
            activatedAt: e.activatedAt ?? null,
            expiresAt: e.expiresAt ?? null,
            dataUsed: e.dataUsed == null ? null : Number(e.dataUsed),
            dataTotal: e.dataTotal == null ? null : Number(e.dataTotal),
            openReport: (e.openReport as 'fault' | 'refund' | null) ?? null,
            openTopups: ((e.openTopups ?? []) as Record<string, any>[])
              .map((t) => ({
                orderNumber: String(t.orderNumber),
                amountVnd: Number(t.amountVnd ?? 0),
              }))
              .filter((t) => t.amountVnd > 0),
          })),
      };
    });

    // Money that went back to the wallet: a fault approved or a refund made
    // on the admin's order screen (doitac-1410 #058). The order's own
    // refunded total never sees these, so the wallet is the record.
    const refunds = (
      (await this.dataSource.query(
        `SELECT t."amountVnd", t.reason, t."createdAt"
           FROM partner_wallet_transaction t
          WHERE t."orderId" = $1
            AND t.type = '${PartnerWalletTransactionTypeEnum.ORDER_PURCHASE_REVERSAL}'
          ORDER BY t."createdAt"`,
        [orderId],
      )) as Record<string, any>[]
    ).map((t) => ({
      amountVnd: Number(t.amountVnd ?? 0),
      reason: (t.reason as string) ?? null,
      at: t.createdAt,
    }));
    const walletRefundedVnd = refunds.reduce((sum, r) => sum + r.amountVnd, 0);
    // eSIMs of a paced upload not asked for yet (vande-1411 #003).
    const [paced] = await this.dataSource.query(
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

    return {
      // For the admin's buttons, which work by id (vande-0411 #011).
      orderId,
      pacedProvision: Number(paced?.remaining)
        ? {
            remaining: Number(paced.remaining),
            endsAt: new Date(paced.endsAt).toISOString(),
          }
        : null,
      orderNumber: code,
      status: summary?.status ?? null,
      orderType: summary?.orderType ?? null,
      createdAt: summary?.createdAt ?? null,
      updatedAt: order?.updatedAt ?? null,
      paymentMethod: 'Ví ký quỹ',
      paidVnd: summary?.paidVnd ?? 0,
      refundedVnd: Math.max(summary?.refundedVnd ?? 0, walletRefundedVnd),
      refunds,
      esimCount: summary?.esimCount ?? 0,
      deliveryEmail: summary?.deliveryEmail ?? null,
      agentTotalVnd: products.reduce((sum, p) => sum + p.agentTotalVnd, 0),
      suggestedRetailTotalVnd: products.reduce(
        (sum, p) => sum + p.suggestedRetailTotalVnd,
        0,
      ),
      topup:
        summary?.orderType === 'TOPUP'
          ? {
              iccid: summary.targetIccid,
              packageName: summary.topupPackageName,
              dataText: (order?.topupDataText as string) ?? null,
              durationDays:
                order?.topupDurationDays == null
                  ? null
                  : Number(order.topupDurationDays),
              isUnlimited: Boolean(order?.topupIsUnlimited),
            }
          : null,
      products,
    };
  }

  /**
   * "Báo lỗi" / "Yêu cầu hoàn tiền" for a whole order (doitac-1410 #042) —
   * one order can hold many eSIMs, so there is no ICCID; it opens a support
   * ticket for esim.vn, which decides per eSIM what to refund.
   */
  async requestForMyPurchase(
    partnerId: number,
    orderNumber: string,
    input: { kind: 'fault' | 'refund'; reason: string; attachments?: string[] },
  ): Promise<{ ticketId: number }> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const detail = await this.getMyPurchaseDetail(partnerId, orderNumber);
    if (detail.status === 'refunded') {
      throw new BadRequestException('Đơn hàng này đã được hoàn tiền.');
    }
    if (
      input.kind === 'refund' &&
      detail.products.length > 0 &&
      !detail.products.some((p) => p.refundable)
    ) {
      throw new BadRequestException(
        'Các gói trong đơn này không hỗ trợ hoàn tiền.',
      );
    }
    if (!this.ticketsService) {
      throw new BadRequestException('Chưa gửi được yêu cầu, vui lòng thử lại.');
    }
    const subject =
      input.kind === 'refund'
        ? 'Hoàn tiền đơn hàng / eSIM lỗi'
        : 'eSIM lỗi hoặc không kích hoạt được';
    const reason = String(input.reason ?? '').trim();
    const ticket = await this.ticketsService
      .create({
        customerEmail: partner.contactEmail,
        subject,
        description: `${subject}\nĐơn hàng: ${detail.orderNumber}\n\n${reason}`,
        orderId: detail.orderNumber,
        planDestination: detail.products[0]?.planName ?? undefined,
        attachments: input.attachments ?? [],
      } as never)
      .catch((err: unknown) => {
        // The tickets module refuses the same request sent twice in a row.
        if ((err as { status?: number })?.status === 409) {
          throw new ConflictException(
            'Bạn vừa gửi yêu cầu này cho đơn hàng, esim.vn đang xử lý. Vui lòng chờ phản hồi.',
          );
        }
        throw err;
      });
    return { ticketId: Number(ticket.id) };
  }

  /**
   * Markup giá vốn của hạng đối tác đang giữ (#046).
   *
   * Chưa gán hạng thì markup 0 — bán đúng giá vốn. Chọn 0 thay vì chặn mua vì
   * một đối tác đã nạp tiền mà không mua được hàng là lỗi nặng hơn, và esim.vn
   * nhìn thấy ngay khi đơn về không có lãi.
   */
  private async purchaseMarkupPercentFor(
    partner: PartnerEntity,
  ): Promise<CostMarkup> {
    if (!partner.tierCode) return { percent: 0, ranges: [] };
    const tier = await this.tierRepository.findOne({
      where: {
        partnerType: partner.partnerType,
        tierCode: partner.tierCode,
      },
    });
    // The bands first, the flat % for a cost outside them (doitac-3010 #040).
    return {
      percent: Number(tier?.costMarkupPercent ?? 0),
      ranges: tier?.costMarkupRanges ?? [],
    };
  }

  /**
   * Bảng giá cho trang "Sản phẩm & bảng giá" của đối tác phân phối (#046).
   *
   * Chốt 02/10/2026: đối tác mua được **mọi gói** đang bán, không có danh sách
   * riêng. Nên bộ lọc duy nhất là `isActive` — cùng điều kiện với trang bán lẻ,
   * để đối tác không thấy một gói mà khách của họ không tra cứu được.
   *
   * Gói chưa có giá vốn (`vndCostPrice = 0`, job tỷ giá chưa chạy tới) vẫn hiện
   * nhưng `purchasable = false`: giấu đi thì đối tác tưởng esim.vn không bán
   * gói đó, còn bán ở mức 0đ thì tặng không hàng loạt.
   */
  async getPurchaseCatalogue(
    partnerId: number,
    filters: {
      search?: string;
      /** `d:<destinationId>` or `r:<regionId>`, as the admin list sends them. */
      location?: string;
      destinationId?: number;
      duration?: number;
      data?: string;
      type?: string;
      topUp?: boolean;
      hasCallSms?: boolean;
      /** "Tiktok & AI" (doitac-1410 #033). */
      tiktokAi?: boolean;
      isCheapest?: boolean;
      page?: number;
      limit?: number;
      /**
       * Pages of up to {@link CATALOGUE_EXPORT_PAGE} for the spreadsheet,
       * not the screen's 500 (vande-0612 #012).
       */
      forExport?: boolean;
    } = {},
  ): Promise<{
    plans: {
      id: number;
      /** The standard name (doitac-3010 #026). */
      name: string;
      /** The supplier's own name for it. */
      supplierName: string;
      slug: string;
      destinationName: string | null;
      destinationFlagUrl: string | null;
      /** ISO 3166-1 alpha-2, "JP" (partner API). */
      destinationCountryCode: string | null;
      region: {
        name: string | null;
        avatarUrl: string | null;
        countries: {
          name: string;
          flagUrl: string | null;
          countryCode: string | null;
        }[];
      } | null;
      durationDays: number;
      dataMb: number;
      type: string | null;
      topUp: boolean;
      purchaseKind: PlanPurchaseKind;
      hasCallSms: boolean;
      tiktokAi: boolean;
      /** False when neither the APN table nor the exit IP tells. */
      tiktokAiKnown: boolean;
      /** The product page's split (#065): per platform, and ChatGPT. */
      tiktokIos: boolean;
      tiktokAndroid: boolean;
      chatGpt: boolean;
      /** "Kích hoạt trước ngày", yyyy-mm-dd in Vietnam (#070). */
      activationDeadline: string | null;
      /** Unsold eSIMs of a local-stock plan; null for on-demand suppliers. */
      availableStock: number | null;
      isKyc: boolean;
      hotSpot: boolean | null;
      hotSpotAllow: string | null;
      // doitac-1410 #034:
      /** "Tốc độ sau giảm tốc". */
      throttleSpeed: string | null;
      sms: number | null;
      call: number | null;
      refundable: boolean;
      /** A day pass: the partner picks 1–365 days (vande #014). */
      isAbleMultidate: boolean;
      isCheapest: boolean;
      /** Giá đại lý × 5/3, làm tròn nghìn. */
      suggestedRetailVnd: number;
      /** Both prices in dollars at today's rate, to the cent (vande #055). */
      unitPriceUsd: number;
      suggestedRetailUsd: number;
      apn: string | null;
      ipExport: string | null;
      isNonHkIp: boolean;
      speed: string | null;
      operatorName: string | null;
      dailyResetPolicy: string | null;
      dailyResetUtcOffset: number | null;
      /** Giá niêm yết esim.vn — "Doanh thu bán ra" của đối tác. */
      listPriceVnd: number;
      /** Giá đối tác phải trả: giá vốn + markup hạng. */
      unitPriceVnd: number;
      /** Chênh lệch một eSIM nếu bán đúng giá niêm yết. */
      marginVnd: number;
      purchasable: boolean;
    }[];
    totalCount: number;
  }> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const markupPercent = await this.purchaseMarkupPercentFor(partner);
    const limit = Math.min(
      Math.max(filters.limit ?? 100, 1),
      filters.forExport ? CATALOGUE_EXPORT_PAGE : 500,
    );
    const page = Math.max(filters.page ?? 1, 1);
    // A pasted "#ORD-…" still finds the order (#057, test round 4).
    const search = filters.search?.trim().replace(/^#+\s*/, '') || undefined;
    const [kind, rawId] = (filters.location ?? '').split(':');
    const locationId = Number(rawId);

    if (!this.plansService) {
      throw new Error('PlansService is required for the price list');
    }
    // Exactly the admin's filters, always on plans that can be bought now, and
    // never the domestic eSIMs — those are not the partner's to resell
    // (doitac-1410 #033). Viettel travel eSIMs are not domestic and stay.
    const [rows, totalCount] = await this.plansService.findManyWithPagination({
      filterOptions: {
        isActive: true,
        isDomesticEsim: false,
        ...(search ? { search } : {}),
        ...(kind === 'd' && locationId ? { destinationId: locationId } : {}),
        ...(kind === 'r' && locationId ? { regionId: locationId } : {}),
        ...(filters.destinationId
          ? { destinationId: filters.destinationId }
          : {}),
        ...(filters.duration ? { duration: filters.duration } : {}),
        ...(filters.data?.trim() ? { data: filters.data.trim() } : {}),
        ...(filters.type ? { type: filters.type } : {}),
        ...(filters.topUp !== undefined ? { topUp: filters.topUp } : {}),
        ...(filters.hasCallSms !== undefined
          ? { hasCallSms: filters.hasCallSms }
          : {}),
        ...(filters.tiktokAi !== undefined
          ? { isNonHkIp: filters.tiktokAi }
          : {}),
        ...(filters.isCheapest !== undefined
          ? { isCheapest: filters.isCheapest }
          : {}),
      },
      sortOptions: [{ orderBy: 'vndPrice', order: 'ASC' }],
      paginationOptions: { page, limit },
    });

    // A partner selling abroad quotes in dollars too (vande #055); the rate
    // is the one the storefront converts with.
    const usdVndRate =
      (await this.exchangeRateService?.getUsdToVndRate()) ||
      FALLBACK_USD_VND_RATE;
    const toUsd = (vnd: number) => Math.round((vnd / usdVndRate) * 100) / 100;
    const deadlines =
      (await this.plansService.activationDeadlinesFor?.(rows)) ??
      new Map<number, string | null>();

    // The markup itself is not sent: it is a trade secret, and the partner
    // reads only the price they pay (doitac-1410 #006).
    return {
      plans: rows.map((plan) => {
        const listPriceVnd = Number(plan.vndPrice ?? 0);
        const unitPriceVnd = partnerPurchaseUnitPriceVnd(
          partnerPlanCostVnd(plan),
          markupPercent,
          listPriceVnd,
        );
        const destination = plan.destination as
          | {
              name?: string;
              titleVi?: string | null;
              flagUrl?: string | null;
              countryCode?: string | null;
            }
          | undefined;
        const region = plan.region as
          | {
              name?: string;
              titleVi?: string | null;
              avatarUrl?: string | null;
              destinations?: {
                id?: number;
                name?: string;
                titleVi?: string | null;
                flagUrl?: string | null;
                countryCode?: string | null;
              }[];
            }
          | undefined;
        const appSupport = plan.appSupport as
          | {
              known?: boolean;
              tiktokAllDevices?: boolean;
              tiktokIos?: boolean;
              tiktokAndroid?: boolean;
              chatGpt?: boolean;
            }
          | undefined;
        const suggestedRetailVnd = partnerSuggestedRetailVnd(unitPriceVnd);
        return {
          id: Number(plan.id),
          // The standard name, as the admin shows it — "Vietnam - Total 5 GB -
          // 7 days" (doitac-3010 #026).
          name: String(plan.standardName || plan.name),
          supplierName: String(plan.name),
          slug: String(plan.slug),
          destinationName:
            destination?.titleVi ||
            destination?.name ||
            region?.titleVi ||
            region?.name ||
            null,
          // A country's flag, or a region with its countries (doitac-3010 #026).
          destinationFlagUrl: destination?.flagUrl ?? null,
          destinationCountryCode: destination?.countryCode || null,
          region: region
            ? {
                name: region.titleVi || region.name || null,
                avatarUrl: region.avatarUrl ?? null,
                countries: (region.destinations ?? []).map((d) => ({
                  name: d.titleVi || d.name || '',
                  flagUrl: d.flagUrl ?? null,
                  countryCode: d.countryCode || null,
                })),
              }
            : null,
          durationDays: Number(plan.durationDays ?? 0),
          dataMb: Number(plan.dataMb ?? 0),
          type: plan.type ?? null,
          topUp: Boolean(plan.topUp),
          purchaseKind: planPurchaseKind(plan),
          hasCallSms: Number(plan.sms ?? 0) > 0 || Number(plan.call ?? 0) > 0,
          tiktokAi: Boolean(
            appSupport?.tiktokAllDevices && appSupport?.chatGpt,
          ),
          // Without an APN entry or a local exit IP nobody knows: "Không rõ",
          // never "Không" — only China blocks TikTok and AI (doitac-3010 #026).
          tiktokAiKnown: Boolean(appSupport?.known || plan.isNonHkIp),
          tiktokIos: Boolean(appSupport?.tiktokIos),
          tiktokAndroid: Boolean(appSupport?.tiktokAndroid),
          chatGpt: Boolean(appSupport?.chatGpt),
          activationDeadline: deadlines.get(Number(plan.id)) ?? null,
          availableStock: plan.isLocalInventory
            ? Number(plan.availableStock ?? 0)
            : null,
          isKyc: Boolean(plan.isKyc),
          hotSpot: plan.hotSpot ?? null,
          hotSpotAllow: plan.hotSpotAllow ?? null,
          throttleSpeed: plan.fupSpeed ?? null,
          sms: plan.sms ?? null,
          call: plan.call ?? null,
          refundable: planRefundSupported(plan),
          isAbleMultidate: Boolean(plan.isAbleMultidate),
          isCheapest: Boolean(plan.isCheapest),
          suggestedRetailVnd,
          unitPriceUsd: toUsd(unitPriceVnd),
          suggestedRetailUsd: toUsd(suggestedRetailVnd),
          apn: plan.apn ?? null,
          ipExport: plan.ipExport ?? null,
          isNonHkIp: Boolean(plan.isNonHkIp),
          // "Thời điểm bắt đầu tính gói" in the detail popup (doitac-0911 #017).
          validityStart: plan.validityStart ?? null,
          speed: plan.speed ?? null,
          operatorName: plan.operatorName ?? null,
          dailyResetPolicy: plan.dailyResetPolicy ?? null,
          dailyResetUtcOffset:
            plan.dailyResetUtcOffset == null
              ? null
              : Number(plan.dailyResetUtcOffset),
          listPriceVnd,
          unitPriceVnd,
          marginVnd: listPriceVnd - unitPriceVnd,
          purchasable: unitPriceVnd > 0,
        };
      }),
      totalCount,
    };
  }

  /**
   * The places the price list has plans for, for its "Điểm đến" box
   * (doitac-1410 #033): only those with a plan the partner can buy.
   */
  async getCatalogueLocations(): Promise<
    { value: string; label: string; keywords: string[] }[]
  > {
    const rows: {
      value: string;
      name: string;
      titleVi: string | null;
      region: boolean;
    }[] = await this.dataSource.query(
      `SELECT DISTINCT 'r:' || r.id AS value, r.name, r."titleVi", true AS region
         FROM plan p JOIN region r ON r.id = p."regionId"
        WHERE p."isActive" AND p."deletedAt" IS NULL
          AND NOT COALESCE(p."isDomesticEsim", false)
       UNION
       SELECT DISTINCT 'd:' || d.id AS value, d.name, d."titleVi", false AS region
         FROM plan p JOIN destination d ON d.id = p."destinationId"
        WHERE p."isActive" AND p."deletedAt" IS NULL
          AND NOT COALESCE(p."isDomesticEsim", false)`,
    );
    // As the admin's picker shows them (doitac-3010 #025): the Vietnamese
    // name with the English one beside it, found by either — and by the
    // Vietnamese typed without its marks.
    const plain = (word: string) =>
      word
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'D');
    return rows
      .map((r) => {
        const vi = r.titleVi?.trim();
        const name =
          vi && vi !== r.name ? `${vi} (${r.name})` : (r.name ?? vi ?? '');
        const words = [vi, r.name].filter((w): w is string => !!w?.trim());
        return {
          value: r.value,
          label: r.region ? `Khu vực: ${name}` : name,
          keywords: [...new Set([...words, ...words.map(plain)])],
          region: r.region,
          sortKey: vi || r.name,
        };
      })
      .sort(
        (a, b) =>
          Number(b.region) - Number(a.region) ||
          a.sortKey.localeCompare(b.sortKey, 'vi'),
      )
      .map(({ value, label, keywords }) => ({ value, label, keywords }));
  }

  /**
   * A day pass's price for each of 1–365 days, for the partner API's plan
   * detail: the figures {@link quotePurchase} would give for that many days,
   * worked out once instead of one quote per day. Null for any other plan.
   * Only the partner's own prices: no cost leaves the server.
   */
  async dayPassPrices(
    partnerId: number,
    planId: number,
  ): Promise<
    | {
        days: number;
        agentVnd: number;
        listVnd: number;
        suggestedRetailVnd: number;
      }[]
    | null
  > {
    const [plan] = await this.dataSource.query(
      `SELECT "vndPrice", "vndCostPrice", "vndCostExact", "isAbleMultidate"
         FROM plan
        WHERE id = $1 AND "isActive" = true AND "deletedAt" IS NULL`,
      [planId],
    );
    if (!plan?.isAbleMultidate) return null;
    const partner = await this.getPartnerOrThrowById(partnerId);
    const markup = await this.purchaseMarkupPercentFor(partner);
    const tiers = (await this.plansService?.marginTiers()) ?? null;
    const dayCost = partnerPlanCostVnd(plan);
    const out: {
      days: number;
      agentVnd: number;
      listVnd: number;
      suggestedRetailVnd: number;
    }[] = [];
    for (let days = 1; days <= 365; days++) {
      const listVnd =
        days > 1
          ? multidayRetailVnd(
              {
                isAbleMultidate: true,
                vndCostPrice: plan.vndCostPrice,
                vndCostExact: plan.vndCostExact,
                vndPrice: plan.vndPrice,
              },
              days,
              tiers,
            )
          : Number(plan.vndPrice ?? 0);
      const agentVnd = partnerPurchaseUnitPriceVnd(
        dayCost * days,
        markup,
        listVnd,
      );
      out.push({
        days,
        agentVnd,
        listVnd,
        suggestedRetailVnd: partnerSuggestedRetailVnd(agentVnd),
      });
    }
    return out;
  }

  /**
   * Báo giá trước khi đối tác bấm mua (#046).
   *
   * Cùng một hàm thuần với lúc trừ ví, nên con số trên nút "Mua" không bao giờ
   * lệch số thực trừ. Trả cả lý do từ chối để nút biết khi nào phải mờ đi.
   */
  async quotePurchase(
    partnerId: number,
    planId: number,
    quantity: number,
    /** Days of a day pass (vande #014). */
    periodNum?: number | null,
  ): Promise<
    PartnerPurchaseQuote & {
      rejection: string | null;
      suggestedRetailUnitVnd: number;
      suggestedRetailTotalVnd: number;
      suggestedMarginVnd: number;
    }
  > {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const plan = await this.dataSource.query(
      `SELECT "vndPrice", "vndCostPrice", "vndCostExact", "isAbleMultidate"
         FROM plan
        WHERE id = $1 AND "isActive" = true AND "deletedAt" IS NULL`,
      [planId],
    );
    if (!plan.length) {
      throw new NotFoundException('Không tìm thấy gói này.');
    }

    // A day pass bought for N days costs N days of cost; the partner's markup
    // applies to that, like to any plan (vande #014).
    const days = partnerLineDays(plan[0], periodNum);
    const wallet = await this.getOrCreateWallet(partnerId);
    const quote = partnerPurchaseQuote({
      unitCostVnd: partnerPlanCostVnd(plan[0]) * days,
      costMarkupPercent: await this.purchaseMarkupPercentFor(partner),
      listPriceVnd:
        days > 1
          ? multidayRetailVnd(
              {
                isAbleMultidate: true,
                vndCostPrice: plan[0].vndCostPrice,
                vndCostExact: plan[0].vndCostExact,
                vndPrice: plan[0].vndPrice,
              },
              days,
              (await this.plansService?.marginTiers()) ?? null,
            )
          : Number(plan[0].vndPrice ?? 0),
      quantity,
    });

    // "Doanh thu bán ra (giá bán lẻ đề xuất)" in the order dialog is the
    // retail price the price list shows the partner, not the storefront's
    // own price (doitac-3010 #026).
    const suggestedRetailUnitVnd = partnerSuggestedRetailVnd(
      quote.unitPriceVnd,
    );
    const suggestedRetailTotalVnd = suggestedRetailUnitVnd * quote.quantity;

    return {
      ...quote,
      suggestedRetailUnitVnd,
      suggestedRetailTotalVnd,
      suggestedMarginVnd: suggestedRetailTotalVnd - quote.totalVnd,
      rejection: partnerPurchaseRejection(
        {
          partnerType: partner.partnerType,
          partnerStatus: partner.status,
          walletLocked: wallet.status !== PartnerWalletStatusEnum.ACTIVE,
          balanceVnd: Number(wallet.balanceVnd),
        },
        quote,
      ),
    };
  }

  /**
   * Báo giá cả giỏ hàng (doitac-1410 #035): mỗi dòng theo đúng giá đại lý của
   * `quotePurchase`, và số dư được so với TỔNG cả giỏ — từng dòng đủ tiền
   * không có nghĩa cả giỏ đủ tiền.
   */
  async quoteCart(
    partnerId: number,
    items: { planId: number; quantity: number; periodNum?: number | null }[],
  ): Promise<{
    lines: {
      planId: number;
      /** Days of a day pass; null for a fixed plan (vande #014). */
      periodNum: number | null;
      name: string;
      quantity: number;
      unitPriceVnd: number;
      totalVnd: number;
      listTotalVnd: number;
      rejection: string | null;
    }[];
    planCount: number;
    esimCount: number;
    totalVnd: number;
    listTotalVnd: number;
    balanceVnd: number;
    rejection: string | null;
  }> {
    // One line per plan and number of days: the same plan twice is one line
    // of the summed count; a day pass for 7 and for 10 days are two (#014).
    const merged = new Map<
      string,
      { planId: number; periodNum: number | null; quantity: number }
    >();
    for (const item of items ?? []) {
      const planId = Number(item.planId);
      const quantity = Math.trunc(Number(item.quantity) || 0);
      const days = Math.trunc(Number(item.periodNum) || 0);
      const periodNum = days > 1 ? Math.min(days, 365) : null;
      if (planId > 0 && quantity > 0) {
        const key = `${planId}:${periodNum ?? ''}`;
        const prev = merged.get(key);
        merged.set(key, {
          planId,
          periodNum,
          quantity: (prev?.quantity ?? 0) + quantity,
        });
      }
    }
    if (!merged.size) {
      throw new BadRequestException('Giỏ hàng đang trống.');
    }

    const lines: Awaited<ReturnType<PartnersService['quoteCart']>>['lines'] =
      [];
    for (const { planId, periodNum: wanted, quantity } of merged.values()) {
      const [plan] = await this.dataSource.query(
        `SELECT name, "isAbleMultidate" FROM plan WHERE id = $1`,
        [planId],
      );
      const days = plan?.isAbleMultidate && wanted ? wanted : null;
      const quote = await this.quotePurchase(partnerId, planId, quantity, days);
      lines.push({
        planId,
        periodNum: days,
        name: days
          ? `${String(plan?.name ?? `Gói #${planId}`)} — ${days} ngày`
          : String(plan?.name ?? `Gói #${planId}`),
        quantity: quote.quantity,
        unitPriceVnd: quote.unitPriceVnd,
        totalVnd: quote.totalVnd,
        listTotalVnd: quote.listTotalVnd,
        // The balance is judged on the whole cart below, not line by line.
        rejection:
          quote.rejection && !quote.rejection.startsWith('Số dư ví không đủ')
            ? quote.rejection
            : null,
      });
    }

    const wallet = await this.getOrCreateWallet(partnerId);
    const balanceVnd = Number(wallet.balanceVnd);
    const totalVnd = lines.reduce((sum, l) => sum + l.totalVnd, 0);
    const lineRejection = lines.find((l) => l.rejection);
    const shortBy = totalVnd - balanceVnd;
    return {
      lines,
      planCount: lines.length,
      esimCount: lines.reduce((sum, l) => sum + l.quantity, 0),
      totalVnd,
      listTotalVnd: lines.reduce((sum, l) => sum + l.listTotalVnd, 0),
      balanceVnd,
      rejection: lineRejection
        ? `${lineRejection.name}: ${lineRejection.rejection}`
        : shortBy > 0
          ? shortfallMessage(
              totalVnd,
              shortBy,
              await this.isOnCredit(partnerId),
            )
          : null,
    };
  }

  /**
   * An order file for the cart (doitac-1410 #084): each row resolved to its
   * plan and priced at this partner's agent price, grouped into one order per
   * "Email nhận QR" (blank = the email typed in the dialog). Nothing is
   * charged here; each group is then paid through the cart checkout, which
   * prices it again.
   */
  async previewCartFile(
    partnerId: number,
    buffer: Buffer,
    filename: string,
  ): Promise<{
    lines: {
      row: number;
      slug: string;
      quantity: number;
      /** Days of a day pass; null for any other plan (vande-0411 #010). */
      days: number | null;
      email: string | null;
      planId: number | null;
      name: string | null;
      destinationName: string | null;
      unitPriceVnd: number;
      totalVnd: number;
      error: string | null;
    }[];
    orders: {
      email: string | null;
      planCount: number;
      esimCount: number;
      totalVnd: number;
    }[];
    totalVnd: number;
    balanceVnd: number;
    errorCount: number;
    rejection: string | null;
  }> {
    // The cart checkout takes at most 50 plans (CreatePartnerCartPurchaseDto).
    const rows = await parseOrderImportFile(buffer, filename, {
      maxRows: 50,
      withEmail: true,
    });

    const slugs = [...new Set(rows.filter((r) => r.slug).map((r) => r.slug))];
    const found: {
      id: number;
      slug: string;
      providerPlanId: string | null;
      isAbleMultidate: boolean | null;
      name: string;
      destinationName: string | null;
    }[] = slugs.length
      ? await this.dataSource.query(
          `SELECT p.id, p.slug, p."providerPlanId", p."isAbleMultidate", p.name,
                  COALESCE(NULLIF(d."titleVi", ''), d.name,
                           NULLIF(r."titleVi", ''), r.name) AS "destinationName"
             FROM plan p
             LEFT JOIN destination d ON d.id = p."destinationId"
             LEFT JOIN region r ON r.id = p."regionId"
            WHERE (p.slug = ANY($1) OR p."providerPlanId" = ANY($1))
              AND p."deletedAt" IS NULL`,
          [slugs],
        )
      : [];
    const bySlug = new Map(found.map((p) => [p.slug, p]));
    // Or by the supplier's code, unless two suppliers share it (vande-0411 #010).
    const byCode = (code: string) => {
      const hits = found.filter((p) => p.providerPlanId === code);
      return hits.length === 1 ? hits[0] : undefined;
    };

    const lines = rows.map((row) => {
      const plan = row.slug
        ? (bySlug.get(row.slug) ?? byCode(row.slug))
        : undefined;
      return {
        row: row.row,
        slug: row.slug,
        quantity: row.quantity,
        days: plan?.isAbleMultidate ? (row.days ?? 1) : null,
        email: row.email,
        planId: plan ? Number(plan.id) : null,
        name: plan?.name ?? null,
        destinationName: plan?.destinationName ?? null,
        unitPriceVnd: 0,
        totalVnd: 0,
        error:
          row.error ??
          (plan ? null : `Không thấy gói có mã "${row.slug}" trong bảng giá.`),
      };
    });

    // Priced per order, by the same quote the checkout shows.
    const groups = new Map<string, typeof lines>();
    for (const line of lines) {
      if (line.error) continue;
      const key = line.email ?? '';
      groups.set(key, [...(groups.get(key) ?? []), line]);
    }
    const orders: Awaited<
      ReturnType<PartnersService['previewCartFile']>
    >['orders'] = [];
    for (const [key, group] of groups) {
      const quote = await this.quoteCart(
        partnerId,
        group.map((l) => ({
          planId: l.planId!,
          quantity: l.quantity,
          periodNum: l.days ?? undefined,
        })),
      );
      for (const line of group) {
        const priced = quote.lines.find(
          (q) =>
            q.planId === line.planId &&
            (q.periodNum ?? null) ===
              (line.days && line.days > 1 ? line.days : null),
        );
        line.unitPriceVnd = priced?.unitPriceVnd ?? 0;
        line.totalVnd = (priced?.unitPriceVnd ?? 0) * line.quantity;
        if (priced?.rejection) line.error = priced.rejection;
      }
      orders.push({
        email: key || null,
        planCount: quote.planCount,
        esimCount: quote.esimCount,
        totalVnd: quote.totalVnd,
      });
    }

    const wallet = await this.getOrCreateWallet(partnerId);
    const balanceVnd = Number(wallet.balanceVnd);
    const totalVnd = orders.reduce((sum, o) => sum + o.totalVnd, 0);
    const errorCount = lines.filter((l) => l.error).length;
    const shortBy = totalVnd - balanceVnd;
    return {
      lines,
      orders,
      totalVnd,
      balanceVnd,
      errorCount,
      rejection: errorCount
        ? `${errorCount} dòng có lỗi, hãy sửa file rồi nhập lại.`
        : shortBy > 0
          ? shortfallMessage(
              totalVnd,
              shortBy,
              await this.isOnCredit(partnerId),
            )
          : null,
    };
  }

  /**
   * The price list as a spreadsheet (doitac-1410 #035): every plan the
   * current filters match, with the columns of the screen.
   */
  async exportCatalogueToExcel(
    partnerId: number,
    filters: Parameters<PartnersService['getPurchaseCatalogue']>[1] = {},
  ): Promise<Buffer> {
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on('data', (c: Buffer) => chunks.push(c));
    await this.writeCatalogueExcel(partnerId, filters, out);
    return Buffer.concat(chunks);
  }

  /**
   * The price list written to `out` as it is read, page by page (vande-0612
   * #012). Built whole first, beta's ~50,000 plans took longer than the 60 s
   * the proxy waits for a first byte, and the partner got "Không xuất được
   * bảng giá". Streamed, the download starts at once however long the list.
   */
  async writeCatalogueExcel(
    partnerId: number,
    filters: Parameters<PartnersService['getPurchaseCatalogue']>[1],
    out: Writable,
  ): Promise<void> {
    const yes = (v: boolean) => (v ? 'Có' : 'Không');
    const typeLabel: Record<string, string> = {
      fixed: 'Cố định',
      daily: 'Theo ngày',
      unlimited: 'Không giới hạn',
      'unlimited-reduce': 'Không giới hạn giảm tốc',
    };
    const data = (mb: number) =>
      mb <= 0
        ? 'Không giới hạn'
        : mb >= 1024
          ? `${Math.round((mb / 1024) * 100) / 100} GB`
          : `${mb} MB`;

    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
      stream: out,
      useStyles: true,
    });
    workbook.creator = 'esim.vn';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('Danh sách sản phẩm', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    const money = '#,##0';
    sheet.columns = [
      { header: 'Mã gói cước', key: 'slug', width: 34 },
      { header: 'Tên gói', key: 'name', width: 44 },
      { header: 'Điểm đến', key: 'destination', width: 20 },
      { header: 'Dữ liệu', key: 'data', width: 14 },
      { header: 'Thời hạn (ngày)', key: 'days', width: 14 },
      { header: 'Tốc độ sau giảm tốc', key: 'throttle', width: 20 },
      { header: 'Gọi / SMS', key: 'callSms', width: 22 },
      { header: 'Loại gói', key: 'type', width: 22 },
      { header: 'Mua thêm', key: 'topUp', width: 9 },
      { header: 'Tiktok & AI', key: 'tiktok', width: 11 },
      { header: 'Hoàn tiền', key: 'refund', width: 10 },
      { header: 'Rẻ nhất', key: 'cheapest', width: 9 },
      {
        header: 'Giá đại lý (VND)',
        key: 'agent',
        width: 16,
        style: { numFmt: money },
      },
      {
        header: 'Giá bán lẻ đề xuất (VND)',
        key: 'retail',
        width: 22,
        style: { numFmt: money },
      },
      // The same two prices in dollars, as on the screen (vande #055).
      {
        header: 'Giá đại lý (USD)',
        key: 'agentUsd',
        width: 16,
        style: { numFmt: '"$"#,##0.00' },
      },
      {
        header: 'Giá bán lẻ đề xuất (USD)',
        key: 'retailUsd',
        width: 22,
        style: { numFmt: '"$"#,##0.00' },
      },
    ];
    sheet.getRow(1).font = { bold: true };

    // Big pages: each one reloads the APN tables, the regions and the stock.
    let written = 0;
    for (let page = 1; page <= 50; page += 1) {
      const { plans, totalCount } = await this.getPurchaseCatalogue(partnerId, {
        ...(filters ?? {}),
        page,
        limit: CATALOGUE_EXPORT_PAGE,
        forExport: true,
      });
      for (const p of plans) {
        sheet
          .addRow({
            slug: p.slug,
            name: p.name,
            destination: p.destinationName ?? '',
            data: data(p.dataMb),
            days: p.durationDays,
            throttle: p.throttleSpeed ?? '',
            callSms: p.hasCallSms
              ? `Có · Gọi ${p.call ?? 0} phút · SMS ${p.sms ?? 0}`
              : 'Không',
            type: typeLabel[p.type ?? ''] ?? p.type ?? '',
            topUp:
              PLAN_PURCHASE_KIND_LABEL[
                p.purchaseKind ?? (p.topUp ? 'topup' : 'none')
              ],
            tiktok: yes(p.tiktokAi),
            refund: yes(p.refundable),
            cheapest: yes(p.isCheapest),
            agent: p.purchasable ? p.unitPriceVnd : null,
            retail: p.purchasable ? p.suggestedRetailVnd : null,
            agentUsd: p.purchasable ? p.unitPriceUsd : null,
            retailUsd: p.purchasable ? p.suggestedRetailUsd : null,
          })
          .commit();
      }
      written += plans.length;
      if (!plans.length || written >= totalCount) break;
    }
    sheet.commit();
    await workbook.commit();
  }

  /**
   * Trừ ví cho một đơn mua hàng, có khoá dòng ví (#046).
   *
   * Khoá bi quan là bắt buộc ở đây chứ không phải thừa: hai tab cùng bấm mua
   * sẽ cùng đọc số dư cũ, và cả hai đều thấy "đủ tiền" — đối tác mua được
   * nhiều hơn số tiền đã nạp. Kiểm tra số dư nằm **trong** transaction, sau khi
   * đã khoá, nên lần thứ hai đọc được số dư đã trừ.
   *
   * `idempotencyKey` là mã đơn: gọi lại cùng một đơn không trừ thêm lần nữa.
   */
  async debitWalletForPurchase(
    partnerId: number,
    input: {
      orderId: number;
      orderNumber: string;
      amountVnd: number;
      reason?: string;
    },
  ): Promise<PartnerWalletTransactionEntity> {
    const amount = Math.round(Number(input.amountVnd));
    if (amount <= 0) {
      throw new BadRequestException('Số tiền trừ ví phải lớn hơn 0.');
    }

    return this.dataSource.transaction(async (manager) => {
      const wallet = await this.getOrCreateWalletWithManager(
        partnerId,
        manager,
      );
      const locked = await manager
        .getRepository(PartnerWalletEntity)
        .createQueryBuilder('wallet')
        .setLock('pessimistic_write')
        .where('wallet.id = :id', { id: wallet.id })
        .getOne();

      const balanceVnd = Number(locked?.balanceVnd ?? wallet.balanceVnd);
      if (balanceVnd < amount) {
        const thieu = amount - balanceVnd;
        throw new BadRequestException(
          shortfallMessage(amount, thieu, await this.isOnCredit(partnerId)),
        );
      }

      return this.createWalletTransactionWithManager(
        partnerId,
        PartnerWalletTransactionTypeEnum.ORDER_PURCHASE,
        -amount,
        {
          orderId: input.orderId,
          sourceType: 'order',
          sourceId: String(input.orderId),
          idempotencyKey: `purchase:${input.orderNumber}`,
          reason: input.reason ?? `Mua hàng đơn ${input.orderNumber}`,
        },
        manager,
      );
    });
  }

  /**
   * Trả tiền về ví khi đơn bị huỷ hoặc eSIM lỗi được duyệt hoàn (#046).
   *
   * `suffix` tách các lần hoàn một phần của cùng một đơn ra khỏi nhau: không có
   * nó, lần hoàn thứ hai trùng `idempotencyKey` với lần đầu và bị nuốt mất, đối
   * tác báo 2 eSIM lỗi mà chỉ nhận lại tiền của 1.
   */
  async refundWalletForPurchase(
    partnerId: number,
    input: {
      orderId: number;
      orderNumber: string;
      amountVnd: number;
      suffix: string;
      reason: string;
      createdByAdminId?: number;
    },
  ): Promise<PartnerWalletTransactionEntity> {
    const amount = Math.round(Number(input.amountVnd));
    if (amount <= 0) {
      throw new BadRequestException('Số tiền hoàn phải lớn hơn 0.');
    }
    return this.createWalletTransaction(
      partnerId,
      PartnerWalletTransactionTypeEnum.ORDER_PURCHASE_REVERSAL,
      amount,
      {
        orderId: input.orderId,
        sourceType: 'order',
        sourceId: String(input.orderId),
        idempotencyKey: `purchase-reversal:${input.orderNumber}:${input.suffix}`,
        reason: input.reason,
        createdByAdminId: input.createdByAdminId ?? null,
      },
    );
  }

  /**
   * File Excel giao eSIM của một đơn đối tác tự mua (#046).
   *
   * Tìm đơn theo mã **và** theo chủ đơn: `orderNumber` đoán được, nên không
   * kiểm chủ sở hữu ở đây là để đối tác này tải được eSIM của đối tác khác.
   */
  async buildPurchaseDelivery(
    partnerId: number,
    orderNumber: string,
  ): Promise<{ filename: string; content: Buffer }> {
    const partner = await this.getPartnerOrThrowById(partnerId);

    const rows = await this.dataSource.query(
      `SELECT o.id,
              o."orderNumber",
              o."createdAt",
              ${planNameWithDaysSql()} AS "planName",
              oi.quantity,
              e.iccid,
              e.lpa,
              e."smdpAddress",
              e."activationCode",
              e.qrcode,
              e."apnValue",
              e.status AS "esimStatus",
              e."expiresAt"
         FROM "order" o
         JOIN order_item oi ON oi."orderId" = o.id
         LEFT JOIN plan p ON p.id = oi."planId"
         LEFT JOIN esim e ON e."orderItemId" = oi.id
        WHERE o."orderNumber" = $1
          AND o."userId" = $2
          AND o."deletedAt" IS NULL
        ORDER BY e.id`,
      [orderNumber, partner.userId],
    );

    if (!rows.length) {
      throw new NotFoundException(`Không tìm thấy đơn ${orderNumber}.`);
    }

    const first = rows[0] as Record<string, any>;
    const costRow = await this.dataSource.query(
      `SELECT COALESCE(-SUM("amountVnd"), 0)::bigint AS "costVnd"
         FROM partner_wallet_transaction
        WHERE "orderId" = $1
          AND type IN ('${PartnerWalletTransactionTypeEnum.ORDER_PURCHASE}',
                       '${PartnerWalletTransactionTypeEnum.ORDER_PURCHASE_REVERSAL}')`,
      [first.id],
    );
    const totalVnd = Number(costRow[0]?.costVnd ?? 0);
    const quantity = Number(first.quantity ?? 0);

    const content = await buildPurchaseDeliveryWorkbook({
      orderNumber: String(first.orderNumber),
      partnerName: partnerDisplayName(partner) ?? `Đối tác #${partner.id}`,
      planName: first.planName ?? '',
      orderedAt: new Date(first.createdAt),
      quantity,
      unitPriceVnd: quantity > 0 ? Math.round(totalVnd / quantity) : 0,
      totalVnd,
      esims: (rows as Record<string, any>[])
        .filter((row) => row.iccid)
        .map((row) => ({
          iccid: String(row.iccid),
          lpa: row.lpa ?? null,
          smdpAddress: row.smdpAddress ?? null,
          activationCode: row.activationCode ?? null,
          qrcode: row.qrcode ?? null,
          apnValue: row.apnValue ?? null,
          status: String(row.esimStatus ?? ''),
          expiresAt: row.expiresAt ? new Date(row.expiresAt) : null,
        })),
    });

    return {
      filename: purchaseDeliveryFilename(String(first.orderNumber)),
      content,
    };
  }

  /**
   * Đối tác báo một eSIM đã mua bị lỗi (#046, quyết định A4).
   *
   * Chỉ tạo phiếu, **không** hoàn tiền: admin duyệt tay mới có tiền về ví.
   * eSIM phải thuộc một đơn của chính đối tác này — không kiểm thì bất kỳ ai
   * cũng gõ được một ICCID lạ vào và xin hoàn tiền cho hàng của người khác.
   */
  async reportFaultyEsim(
    partnerId: number,
    input: {
      orderNumber: string;
      iccid: string;
      reason: string;
      /** `fault` = Báo lỗi, `refund` = Yêu cầu hoàn tiền (doitac-1410 #039). */
      kind?: 'fault' | 'refund';
      attachments?: string[];
    },
  ): Promise<PartnerEsimFaultReportEntity> {
    const kind = input.kind === 'refund' ? 'refund' : 'fault';
    const partner = await this.getPartnerOrThrowById(partnerId);
    const iccid = input.iccid.trim();
    const reason = input.reason.trim();
    if (!iccid) {
      throw new BadRequestException('Thiếu ICCID của eSIM bị lỗi.');
    }
    if (!reason) {
      throw new BadRequestException('Vui lòng mô tả lỗi để esim.vn kiểm tra.');
    }

    const rows = await this.dataSource.query(
      `SELECT o.id AS "orderId", e.status AS "esimStatus",
              p.provider, p.name AS "planName", p."operatorName"
         FROM esim e
         JOIN order_item oi ON oi.id = e."orderItemId"
         JOIN "order" o ON o.id = oi."orderId"
         LEFT JOIN plan p ON p.id = oi."planId"
        WHERE e.iccid = $1
          AND o."orderNumber" = $2
          AND o."userId" = $3
          AND o."deletedAt" IS NULL
        LIMIT 1`,
      [iccid, input.orderNumber, partner.userId],
    );
    if (!rows.length) {
      throw new NotFoundException(
        `Không tìm thấy eSIM ${iccid} trong đơn ${input.orderNumber} của bạn.`,
      );
    }
    if (rows[0].esimStatus === 'refunded') {
      throw new BadRequestException(`eSIM ${iccid} đã được hoàn tiền.`);
    }
    if (
      kind === 'refund' &&
      !planRefundSupported({
        provider: rows[0].provider,
        name: rows[0].planName,
        operatorName: rows[0].operatorName,
      })
    ) {
      throw new BadRequestException(
        `Gói ${rows[0].planName ?? ''} không hỗ trợ hoàn tiền.`.replace(
          '  ',
          ' ',
        ),
      );
    }

    // The same rule as the buttons (doitac-3010 #006): a resolved ticket
    // ends the request, so the partner can report the eSIM again.
    const [open] = await this.dataSource.query(
      `SELECT ${OPEN_ESIM_REPORT_SQL} AS kind FROM esim e WHERE e.iccid = $1`,
      [iccid],
    );
    if (open?.kind) {
      throw new BadRequestException(
        `eSIM ${iccid} đã có phiếu báo lỗi đang chờ esim.vn xử lý.`,
      );
    }
    // A request whose ticket was resolved without a refund still reads
    // "pending" — close it, as only one may be open per eSIM.
    await this.dataSource.query(
      `UPDATE partner_esim_fault_report fr
          SET status = '${PartnerEsimFaultStatusEnum.REJECTED}',
              "reviewedAt" = COALESCE(fr."reviewedAt", now()),
              "adminNote" = COALESCE(fr."adminNote", 'Ticket đã giải quyết')
        WHERE fr.iccid = $1
          AND fr.status = '${PartnerEsimFaultStatusEnum.PENDING}'`,
      [iccid],
    );

    const attachments = (input.attachments ?? []).filter(Boolean).slice(0, 10);
    const report = await this.faultReportRepository.save(
      this.faultReportRepository.create({
        partnerId,
        orderId: Number(rows[0].orderId),
        orderNumber: input.orderNumber,
        iccid,
        reason,
        kind,
        attachments: attachments.length ? attachments : null,
        status: PartnerEsimFaultStatusEnum.PENDING,
        refundVnd: 0,
      }),
    );

    // Into the admin's Tickets, where eSIM support is handled
    // (doitac-1410 #039). The report stays the record of the money; the ticket
    // is the conversation. Never at the cost of the report itself.
    if (this.ticketsService && partner.contactEmail) {
      try {
        const subject =
          kind === 'refund'
            ? 'Hoàn tiền đơn hàng / eSIM lỗi'
            : 'eSIM lỗi hoặc không kích hoạt được';
        const ticket = await this.ticketsService.create({
          customerEmail: partner.contactEmail,
          subject,
          description: `${subject}\nĐơn hàng: ${input.orderNumber}\nICCID: ${iccid}\n\n${reason}`,
          orderId: input.orderNumber,
          iccid,
          planDestination: rows[0].planName ?? undefined,
          attachments,
        } as never);
        report.ticketId = Number(ticket.id);
        await this.faultReportRepository.save(report);
      } catch (err) {
        this.logger.error(
          `reportFaultyEsim: ticket for ${iccid} not opened: ${(err as Error).message}`,
        );
      }
    }
    return report;
  }

  /** Phiếu báo lỗi của một đối tác, hoặc của tất cả khi admin xem (#046). */
  async getEsimFaultReports(
    partnerId: number | null,
    filters: { status?: string; limit?: number } = {},
  ): Promise<PartnerEsimFaultReportEntity[]> {
    const take = Math.min(Math.max(filters.limit ?? 50, 1), 200);
    return this.faultReportRepository.find({
      where: {
        ...(partnerId ? { partnerId } : {}),
        ...(filters.status
          ? { status: filters.status as PartnerEsimFaultStatusEnum }
          : {}),
      },
      order: { createdAt: 'DESC' },
      take,
    });
  }

  /**
   * Admin duyệt hoặc từ chối một phiếu báo eSIM lỗi (#046).
   *
   * Duyệt thì tiền về ví ngay, với `suffix` là id phiếu: hai eSIM lỗi của cùng
   * một đơn là hai phiếu, hai khoá idempotency khác nhau, nên lần hoàn thứ hai
   * không bị nuốt mất.
   *
   * Số tiền hoàn mặc định là **giá vốn một eSIM của chính đơn đó** — lấy từ sổ
   * ví chia cho số eSIM đã cấp, chứ không tính lại từ bảng giá: giá vốn trôi
   * theo tỷ giá, tính lại sau vài tháng sẽ ra một con số đối tác chưa từng trả.
   */
  async reviewEsimFaultReport(
    reportId: number,
    adminId: number,
    decision: { approve: boolean; refundVnd?: number; adminNote?: string },
  ): Promise<PartnerEsimFaultReportEntity> {
    const report = await this.faultReportRepository.findOne({
      where: { id: reportId },
    });
    if (!report) {
      throw new NotFoundException(`Không tìm thấy phiếu báo lỗi ${reportId}.`);
    }
    if (report.status !== PartnerEsimFaultStatusEnum.PENDING) {
      throw new BadRequestException(
        `Phiếu ${reportId} đã được xử lý rồi (${report.status}).`,
      );
    }

    report.reviewedByAdminId = adminId;
    report.reviewedAt = new Date();
    report.adminNote = decision.adminNote?.trim() || null;

    if (!decision.approve) {
      report.status = PartnerEsimFaultStatusEnum.REJECTED;
      report.refundVnd = 0;
      return this.faultReportRepository.save(report);
    }

    const refundVnd =
      decision.refundVnd !== undefined
        ? Math.round(decision.refundVnd)
        : await this.unitCostOfPurchase(report.orderId);

    if (refundVnd <= 0) {
      throw new BadRequestException(
        'Không xác định được số tiền hoàn cho đơn này. Nhập số tiền cụ thể.',
      );
    }

    await this.refundWalletForPurchase(report.partnerId, {
      orderId: report.orderId,
      orderNumber: report.orderNumber,
      amountVnd: refundVnd,
      suffix: `fault-${report.id}`,
      reason: `Hoàn tiền eSIM lỗi ${report.iccid} — đơn ${report.orderNumber}`,
      createdByAdminId: adminId,
    });

    report.status = PartnerEsimFaultStatusEnum.APPROVED;
    report.refundVnd = refundVnd;
    const saved = await this.faultReportRepository.save(report);

    // The eSIM reads "Hoàn tiền" from now on, and an order whose every eSIM
    // was refunded reads "Hoàn tiền" too (doitac-1410 #039).
    await this.dataSource.query(
      `UPDATE esim SET status = 'refunded' WHERE iccid = $1`,
      [report.iccid],
    );
    await this.dataSource.query(
      `UPDATE "order" o SET status = 'refunded'
        WHERE o.id = $1
          AND EXISTS (SELECT 1 FROM esim e JOIN order_item oi ON oi.id = e."orderItemId"
                       WHERE oi."orderId" = o.id)
          AND NOT EXISTS (SELECT 1 FROM esim e JOIN order_item oi ON oi.id = e."orderItemId"
                           WHERE oi."orderId" = o.id AND e.status <> 'refunded')`,
      [report.orderId],
    );
    // Its topups follow it back (doitac-0911 #002).
    await this.refundPartnerTopupsOfIccids([report.iccid], {
      sourceOrderNumber: report.orderNumber,
      reason: `Hoàn kèm eSIM lỗi ${report.iccid}`,
      adminId,
    });
    return saved;
  }

  /** Giá vốn một eSIM của một đơn, theo sổ ví chia cho số eSIM đã cấp. */
  private async unitCostOfPurchase(orderId: number): Promise<number> {
    const rows = await this.dataSource.query(
      `SELECT
         (SELECT COALESCE(-SUM("amountVnd"), 0)::bigint
            FROM partner_wallet_transaction
           WHERE "orderId" = $1
             AND type IN ('${PartnerWalletTransactionTypeEnum.ORDER_PURCHASE}',
                          '${PartnerWalletTransactionTypeEnum.ORDER_PURCHASE_REVERSAL}')
         ) AS "costVnd",
         (SELECT count(*)::int FROM esim e
            JOIN order_item oi ON oi.id = e."orderItemId"
           WHERE oi."orderId" = $1
         ) AS "esimCount"`,
      [orderId],
    );
    const costVnd = Number(rows[0]?.costVnd ?? 0);
    const esimCount = Number(rows[0]?.esimCount ?? 0);
    return esimCount > 0 ? Math.round(costVnd / esimCount) : 0;
  }

  /**
   * Orders bought and eSIMs activated over time, for the chart (#045).
   *
   * Two different dates, so two queries: an order counts on the day it was
   * placed, an eSIM on the day the customer switched it on — which is usually a
   * later day, and sometimes a much later one. Bucketed in Postgres so a year
   * of history is a handful of rows rather than a payload the browser has to
   * fold itself.
   */
  async getMyDistributionSeries(
    partnerId: number,
    range: { from?: string; to?: string } = {},
    groupBy: 'day' | 'week' | 'month' | 'year' = 'day',
  ): Promise<{ bucket: string; orders: number; activatedEsims: number }[]> {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const { from, to } = resolveSummaryRange(range);
    // Never interpolated from the caller: one of four known words.
    const unit = ['day', 'week', 'month', 'year'].includes(groupBy)
      ? groupBy
      : 'day';

    const orderRows = await this.dataSource.query(
      `SELECT date_trunc('${unit}', o."createdAt" + INTERVAL '7 hours') - INTERVAL '7 hours' AS bucket,
              COUNT(*) AS orders
       FROM "order" o
       WHERE o."userId" = $1
         AND o."deletedAt" IS NULL
         AND o.status = ANY($4)
         AND o."createdAt" >= $2 AND o."createdAt" < $3
       GROUP BY 1`,
      [partner.userId, from, to, SETTLED_ORDER_STATUS_LIST],
    );

    const esimRows = await this.dataSource.query(
      `SELECT date_trunc('${unit}', e."activatedAt" + INTERVAL '7 hours') - INTERVAL '7 hours' AS bucket,
              COUNT(*) AS "activatedEsims"
       FROM esim e
       JOIN order_item oi ON oi.id = e."orderItemId"
       JOIN "order" o ON o.id = oi."orderId"
       WHERE o."userId" = $1
         AND o."deletedAt" IS NULL
         AND e."activatedAt" IS NOT NULL
         AND e."activatedAt" >= $2 AND e."activatedAt" < $3
       GROUP BY 1`,
      [partner.userId, from, to],
    );

    const merged = new Map<
      string,
      { orders: number; activatedEsims: number }
    >();
    const bucketKey = (value: unknown) =>
      new Date(value as string).toISOString();

    for (const row of orderRows as Record<string, unknown>[]) {
      const key = bucketKey(row.bucket);
      merged.set(key, {
        orders: Number(row.orders ?? 0),
        activatedEsims: merged.get(key)?.activatedEsims ?? 0,
      });
    }
    for (const row of esimRows as Record<string, unknown>[]) {
      const key = bucketKey(row.bucket);
      merged.set(key, {
        orders: merged.get(key)?.orders ?? 0,
        activatedEsims: Number(row.activatedEsims ?? 0),
      });
    }

    return [...merged.entries()]
      .map(([bucket, counts]) => ({ bucket, ...counts }))
      .sort((a, b) => a.bucket.localeCompare(b.bucket));
  }

  /**
   * Dashboard read model for a distribution partner (#043).
   *
   * A different business from the marketing side, so a different dashboard. A
   * marketing partner earns commission on orders somebody else placed; a
   * distribution partner buys the eSIMs themselves and resells them, so what
   * they need to see is their own buying: how many orders, how many fell over,
   * what they spent, split between eSIMs and top-ups — and how many of the
   * eSIMs they bought have actually been activated, because an unactivated
   * eSIM is stock, not a sale.
   *
   * "Doanh thu" here is what the partner spent with esim.vn, which is the same
   * number esim.vn books as revenue from them (#050).
   */
  async getMyDistributionSummary(
    partnerId: number,
    range: { from?: string; to?: string } = {},
  ) {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const { from, to } = resolveSummaryRange(range);

    // Their own purchases — not orders attributed to them, which is the
    // marketing side's question.
    const [orders] = await this.dataSource.query(
      `SELECT
         COUNT(*) FILTER (WHERE o."orderType" <> $4) AS "esimOrders",
         COUNT(*) FILTER (WHERE o."orderType" <> $4 AND o.status = ANY($5)) AS "esimCancelled",
         COALESCE(SUM(${ORDER_REVENUE_SQL}) FILTER (
           WHERE o."orderType" <> $4 AND o.status = ANY($6)
         ), 0) AS "esimRevenueVnd",
         COUNT(*) FILTER (WHERE o."orderType" = $4) AS "topupOrders",
         COUNT(*) FILTER (WHERE o."orderType" = $4 AND o.status = ANY($5)) AS "topupCancelled",
         COALESCE(SUM(${ORDER_REVENUE_SQL}) FILTER (
           WHERE o."orderType" = $4 AND o.status = ANY($6)
         ), 0) AS "topupRevenueVnd"
       FROM "order" o
       WHERE o."userId" = $1
         AND o."deletedAt" IS NULL
         AND o."createdAt" >= $2
         AND o."createdAt" < $3`,
      [
        partner.userId,
        from,
        to,
        TOPUP_ORDER_TYPE,
        DEAD_ORDER_STATUS_LIST,
        SETTLED_ORDER_STATUS_LIST,
      ],
    );

    // An eSIM the customer never switched on is stock the partner is still
    // holding, so it is counted apart from what they bought.
    const [esims] = await this.dataSource.query(
      `SELECT
         COUNT(*) AS "activatedCount",
         -- order_item."vndPrice" is the unit price of the line (each eSIM
         -- is worth exactly that), not the line total (doitac-1410 #042).
         COALESCE(SUM(oi."vndPrice"), 0) AS "activatedRevenueVnd"
       FROM esim e
       JOIN order_item oi ON oi.id = e."orderItemId"
       JOIN "order" o ON o.id = oi."orderId"
       WHERE o."userId" = $1
         AND o."deletedAt" IS NULL
         AND e."activatedAt" IS NOT NULL
         AND e."activatedAt" >= $2
         AND e."activatedAt" < $3`,
      [partner.userId, from, to],
    );

    const esimOrders = Number(orders?.esimOrders ?? 0);
    const topupOrders = Number(orders?.topupOrders ?? 0);
    const esimRevenueVnd = Number(orders?.esimRevenueVnd ?? 0);
    const topupRevenueVnd = Number(orders?.topupRevenueVnd ?? 0);

    return {
      range: { from: from.toISOString(), to: to.toISOString() },
      /** eSIM purchases and top-ups added together — the header figures. */
      total: {
        orders: esimOrders + topupOrders,
        cancelledOrders:
          Number(orders?.esimCancelled ?? 0) +
          Number(orders?.topupCancelled ?? 0),
        revenueVnd: esimRevenueVnd + topupRevenueVnd,
      },
      esim: {
        orders: esimOrders,
        cancelledOrders: Number(orders?.esimCancelled ?? 0),
        revenueVnd: esimRevenueVnd,
      },
      topup: {
        orders: topupOrders,
        cancelledOrders: Number(orders?.topupCancelled ?? 0),
        revenueVnd: topupRevenueVnd,
      },
      /** eSIMs the end customer switched on inside the window. */
      activatedEsims: {
        count: Number(esims?.activatedCount ?? 0),
        revenueVnd: Number(esims?.activatedRevenueVnd ?? 0),
      },
    };
  }

  /**
   * Dashboard read model for one partner, over a period they choose (#010).
   *
   * `from`/`to` are inclusive day bounds; with neither, the window is the last
   * 30 days, which is what the dashboard opened with before it had a filter.
   */
  async getMySummary(
    partnerId: number,
    range: { from?: string; to?: string } = {},
  ) {
    const partner = await this.getPartnerOrThrowById(partnerId);
    const { from, to } = resolveSummaryRange(range);

    const [perf] = await this.dataSource.query(
      `SELECT
         COALESCE(SUM(${ORDER_REVENUE_SQL}) FILTER (WHERE o."createdAt" >= $2 AND o."createdAt" < $3), 0) AS "revenue30",
         COUNT(*)          FILTER (WHERE o."createdAt" >= $2 AND o."createdAt" < $3) AS "orders30",
         COALESCE(SUM(${ORDER_REVENUE_SQL}), 0) AS "revenueTotal",
         COUNT(*) AS "ordersTotal"
       FROM "order" o
       WHERE o."attributedPartnerId" = $1
         AND o."deletedAt" IS NULL
         AND o."orderType" <> '${TOPUP_ORDER_TYPE}'
         AND o.status IN ('paid', 'completed')`,
      [partnerId, from, to],
    );

    const [comm] = await this.dataSource.query(
      `SELECT
         COALESCE(SUM(c."commissionVnd") FILTER (WHERE c."createdAt" >= $2 AND c."createdAt" < $3), 0) AS "commission30",
         COALESCE(SUM(c."commissionVnd"), 0) AS "commissionTotal",
         COALESCE(SUM(c."commissionVnd") FILTER (WHERE c.status = 'pending'), 0) AS "commissionPending"
       FROM order_partner_commission c
       JOIN "order" o ON o.id = c."orderId"
       WHERE c."partnerId" = $1
         AND c.status NOT IN ('reversed', 'unpaid')
         -- Historical rows from before top-ups stopped earning (#025).
         AND o."orderType" <> '${TOPUP_ORDER_TYPE}'`,
      [partnerId, from, to],
    );

    const [clicks] = await this.dataSource.query(
      `SELECT
         COUNT(*) FILTER (WHERE k."clickedAt" >= $2 AND k."clickedAt" < $3) AS "clicks30",
         COUNT(*) AS "clicksTotal"
       FROM partner_link_click k
       JOIN partner_link l ON l.id = k."linkId"
       WHERE l."partnerId" = $1`,
      [partnerId, from, to],
    );

    // New vs returning buyers behind this partner's orders (#011). "Mới" is
    // read per partner (#014, test round 4): a customer is new to this partner
    // until their first paid order through this partner, whatever they bought
    // from esim.vn before — "cũ ta, mới người ấy".
    const [customers] = await this.dataSource.query(
      `WITH buyers AS (
         SELECT o."userId" AS user_id, MIN(o."createdAt") AS first_in_range
         FROM "order" o
         WHERE o."attributedPartnerId" = $1
           AND o."deletedAt" IS NULL
           AND o."orderType" <> '${TOPUP_ORDER_TYPE}'
           AND o.status IN ('paid', 'completed')
           AND o."createdAt" >= $2 AND o."createdAt" < $3
         GROUP BY o."userId"
       )
       SELECT
         COUNT(*) FILTER (WHERE earlier.id IS NULL) AS "newCustomers",
         COUNT(*) FILTER (WHERE earlier.id IS NOT NULL) AS "returningCustomers"
       FROM buyers b
       LEFT JOIN LATERAL (
         SELECT e.id
         FROM "order" e
         WHERE e."userId" = b.user_id
           AND e."attributedPartnerId" = $1
           AND e."deletedAt" IS NULL
           AND e.status IN ('paid', 'completed')
           AND e."createdAt" < b.first_in_range
         LIMIT 1
       ) earlier ON true`,
      [partnerId, from, to],
    );

    // Same span of this month against last month — "cùng kỳ tháng trước"
    // (#008). Comparing whole months would flatter the 1st of the month and
    // punish the 2nd, which is not what the partner is being shown.
    const [mom] = await this.dataSource.query(
      `WITH bounds AS (
         SELECT
           ${VN_MONTH_START_SQL} AS this_start,
           ${VN_PREV_MONTH_START_SQL} AS prev_start,
           ${VN_PREV_MONTH_START_SQL}
             + (now() - ${VN_MONTH_START_SQL}) AS prev_cutoff
       )
       SELECT
         COALESCE(SUM(c."commissionVnd") FILTER (
           WHERE c."createdAt" >= b.this_start), 0) AS "commissionThis",
         COALESCE(SUM(c."commissionVnd") FILTER (
           WHERE c."createdAt" >= b.prev_start AND c."createdAt" < b.prev_cutoff), 0)
           AS "commissionPrev"
       FROM order_partner_commission c
       CROSS JOIN bounds b
       WHERE c."partnerId" = $1 AND c.status NOT IN ('reversed', 'unpaid')`,
      [partnerId],
    );

    const wallet = await this.getWalletSummaryForPartner(partnerId);
    const tiers = await this.tierRepository.find({
      where: { partnerType: partner.partnerType, isActive: true },
      order: { sortOrder: 'ASC', minVolumeVnd: 'ASC' },
    });
    const currentTier =
      tiers.find((t) => t.tierCode === partner.tierCode) ?? null;
    // Only the public ladder has a "next" rung, and a partner on an internal
    // tier is not on it: they used to read "Còn 0 ₫ doanh số để lên hạng
    // Bạc" (doitac-1410 #024).
    const isInternalTier = Boolean(currentTier?.isInternal);
    const nextTier = isInternalTier
      ? null
      : (tiers.find(
          (t) =>
            !t.isInternal &&
            Number(t.minVolumeVnd) > Number(currentTier?.minVolumeVnd ?? -1),
        ) ?? null);

    const revenueTotal = Number(perf?.revenueTotal ?? 0);
    // The tier for next month is decided on this month's revenue alone
    // (vande #053), so that is what the progress bar measures.
    const tierPeriod = vnMonth(0);
    const { revenueVnd: monthRevenueVnd } = await this.tierRevenueInMonth(
      partner,
      tierPeriod,
    );
    const toNextTierVnd = nextTier
      ? Math.max(0, Number(nextTier.minVolumeVnd) - monthRevenueVnd)
      : 0;
    // What is still missing this month to stay where they are next month.
    const toKeepTierVnd =
      currentTier && !isInternalTier
        ? Math.max(0, Number(currentTier.minVolumeVnd) - monthRevenueVnd)
        : 0;

    return {
      /** The window the figures below cover, echoed back for the header. */
      range: { from: from.toISOString(), to: to.toISOString() },
      performance: {
        clicks: Number(clicks?.clicks30 ?? 0),
        orders: Number(perf?.orders30 ?? 0),
        revenueVnd: Number(perf?.revenue30 ?? 0),
        commissionVnd: Number(comm?.commission30 ?? 0),
      },
      lifetime: {
        clicks: Number(clicks?.clicksTotal ?? 0),
        orders: Number(perf?.ordersTotal ?? 0),
        revenueVnd: revenueTotal,
        commissionVnd: Number(comm?.commissionTotal ?? 0),
      },
      /** Buyers in the window, split by whether esim.vn had seen them before (#011). */
      customers: {
        newCount: Number(customers?.newCustomers ?? 0),
        returningCount: Number(customers?.returningCustomers ?? 0),
      },
      commissionPendingVnd: Number(comm?.commissionPending ?? 0),
      /** This month so far vs the same days of last month (#008). */
      monthOverMonth: {
        commissionVnd: Number(mom?.commissionThis ?? 0),
        previousCommissionVnd: Number(mom?.commissionPrev ?? 0),
        commissionGrowthPercent: growthPercent(
          Number(mom?.commissionThis ?? 0),
          Number(mom?.commissionPrev ?? 0),
        ),
      },
      wallet,
      tier: {
        current: currentTier && withoutCostMarkup(currentTier),
        next: nextTier && withoutCostMarkup(nextTier),
        /** A negotiated tier, outside the revenue ladder (doitac-1410 #024). */
        isInternal: isInternalTier,
        /**
         * When this tier took effect (#042). Orders placed before it kept the
         * rate of the tier the partner was on then — nothing is recalculated
         * backwards, and this is the date that says where the line falls.
         */
        effectiveFrom: partner.tierEffectiveFrom
          ? partner.tierEffectiveFrom.toISOString()
          : null,
        /** The month being counted towards next month's tier (`YYYY-MM`). */
        period: tierPeriod,
        /** Valid revenue so far this month — what next month's tier rests on. */
        monthRevenueVnd,
        toNextTierVnd,
        toKeepTierVnd,
        /** 0–100, how far this month's revenue is towards `next`. */
        progressPercent: nextTier
          ? Math.min(
              100,
              Math.round(
                (monthRevenueVnd / Math.max(1, Number(nextTier.minVolumeVnd))) *
                  100,
              ),
            )
          : 100,
      },
    };
  }

  /**
   * The numbers behind the admin partner list (#095).
   *
   * The brief asks for "tổng Đơn hàng, tổng Doanh thu, Lợi nhuận, tỷ lệ đơn
   * Hoàn tiền"; the list only had a 30-day revenue figure, so an admin could
   * not tell a partner who has sold steadily for a year from one who had a good
   * month, nor see that a partner's orders keep coming back as refunds.
   *
   * Definitions chosen here, since the brief only names the columns:
   *   • revenue/profit count paid and completed orders;
   *   • profit is revenue less cost of goods less the commission we paid that
   *     partner — what they actually contributed to the bottom line;
   *   • the refund rate is by ORDER COUNT ("tỷ lệ đơn"), over every order that
   *     was ever paid, so refunds stay in the denominator.
   *
   * Still one aggregate query for the whole page.
   */
  private async attachAdminListMetrics(
    partners: PartnerEntity[],
  ): Promise<AdminPartnerListRow[]> {
    if (partners.length === 0) return [];
    const ids = partners.map((p) => p.id);

    const rows = await this.dataSource.query(
      `SELECT p.id AS "partnerId",
              COALESCE(w."balanceVnd", 0) AS "walletBalanceVnd",
              COALESCE((
                SELECT SUM(${ORDER_REVENUE_SQL}) FROM "order" o
                WHERE o."attributedPartnerId" = p.id
                  AND o."deletedAt" IS NULL
                  AND o.status IN ('paid', 'completed')
                  AND o."createdAt" >= now() - INTERVAL '30 days'
              ), 0) AS "revenue30dVnd",
              COALESCE(t."totalOrders", 0) AS "totalOrders",
              COALESCE(t."totalRevenueVnd", 0) AS "totalRevenueVnd",
              COALESCE(t."grossProfitVnd", 0)
                - COALESCE(c."commissionVnd", 0) AS "profitVnd",
              COALESCE(c."commissionVnd", 0) AS "totalCommissionVnd",
              COALESCE(t."refundedOrders", 0) AS "refundedOrders",
              COALESCE(t."settledOrders", 0) AS "settledOrders",
              (
                SELECT MAX(o."createdAt") FROM "order" o
                WHERE o."attributedPartnerId" = p.id AND o."deletedAt" IS NULL
              ) AS "lastOrderAt",
              -- "hoạt động gần nhất" is the partner's own latest act (#060,
              -- doitac-3010 #035) — signing in, or what they did in the portal —
              -- never an order that happened to arrive through their link.
              u."lastLoginAt" AS "lastLoginAt",
              (SELECT MAX(e."createdAt") FROM partner_link_event e
                WHERE e."partnerId" = p.id AND e."actorRole" = 'partner') AS "lastLinkAt",
              (SELECT MAX(pay."createdAt") FROM partner_payout pay
                WHERE pay."partnerId" = p.id) AS "lastPayoutAt",
              (SELECT MAX(tk."createdAt") FROM ticket tk
                WHERE tk."fromPartner" = true
                  AND lower(tk."customerEmail") = lower(u.email)) AS "lastTicketAt",
              CASE WHEN p."partnerType" = 'distribution' THEN
                (SELECT MAX(dr."createdAt") FROM partner_deposit_request dr
                  WHERE dr."partnerId" = p.id) END AS "lastDepositAt",
              CASE WHEN p."partnerType" = 'distribution' THEN
                (SELECT MAX(po."createdAt") FROM "order" po
                  WHERE po."userId" = p."userId" AND po."deletedAt" IS NULL) END
                AS "lastPurchaseAt",
              -- What they could actually withdraw or spend: the balance less
              -- anything already claimed and waiting (#060).
              GREATEST(
                COALESCE(w."balanceVnd", 0) - COALESCE(pp."pendingPayoutVnd", 0),
                0
              ) AS "availableBalanceVnd"
       FROM partner p
       LEFT JOIN partner_wallet w ON w."partnerId" = p.id
       LEFT JOIN "user" u ON u.id = p."userId"
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(pay."amountVnd"), 0) AS "pendingPayoutVnd"
         FROM partner_payout pay
         -- Pending and approved alike are still held (doitac-1410 #005).
         WHERE pay."partnerId" = p.id AND pay.status IN ('pending', 'approved')
       ) pp ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*) FILTER (
                  WHERE o.status IN ('paid', 'completed')
                ) AS "totalOrders",
                COALESCE(SUM(${ORDER_REVENUE_SQL}) FILTER (
                  WHERE o.status IN ('paid', 'completed')
                ), 0) AS "totalRevenueVnd",
                COALESCE(SUM(${ORDER_REVENUE_SQL} - COALESCE(o."vndCostPrice", 0)) FILTER (
                  WHERE o.status IN ('paid', 'completed')
                ), 0) AS "grossProfitVnd",
                COUNT(*) FILTER (WHERE o.status = 'refunded') AS "refundedOrders",
                COUNT(*) FILTER (
                  WHERE o.status IN ('paid', 'completed', 'refunded')
                ) AS "settledOrders"
         FROM "order" o
         WHERE o."attributedPartnerId" = p.id AND o."deletedAt" IS NULL
       ) t ON TRUE
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(opc."commissionVnd"), 0) AS "commissionVnd"
         FROM order_partner_commission opc
         WHERE opc."partnerId" = p.id AND opc.status = 'credited'
       ) c ON TRUE
       WHERE p.id = ANY($1)`,
      [ids],
    );

    const byId = new Map<number, Record<string, any>>(
      rows.map((r: Record<string, any>) => [Number(r.partnerId), r]),
    );

    return partners.map((p) => {
      const m = byId.get(p.id);
      const settled = Number(m?.settledOrders ?? 0);
      const refunded = Number(m?.refundedOrders ?? 0);
      return Object.assign(p, {
        walletBalanceVnd: Number(m?.walletBalanceVnd ?? 0),
        availableBalanceVnd: Number(m?.availableBalanceVnd ?? 0),
        revenue30dVnd: Number(m?.revenue30dVnd ?? 0),
        // The latest of the sign-in and what they did themselves (doitac-3010
        // #035), with what it was.
        ...partnerLastActivity(m),
        lastLoginAt: m?.lastLoginAt ?? null,
        lastOrderAt: m?.lastOrderAt ?? null,
        totalOrders: Number(m?.totalOrders ?? 0),
        totalRevenueVnd: Number(m?.totalRevenueVnd ?? 0),
        profitVnd: Number(m?.profitVnd ?? 0),
        totalCommissionVnd: Number(m?.totalCommissionVnd ?? 0),
        // A partner with no orders has no refund rate — 0, never a division by
        // zero showing up as NaN in the table.
        refundRatePercent:
          settled > 0 ? Math.round((refunded / settled) * 1000) / 10 : 0,
      });
    });
  }

  /** Numbers behind the admin "Tổng quan đối tác" screen. */
  /**
   * What esim.vn actually keeps from each kind of partner (#050).
   *
   * Not what the orders were rung up at: "doanh thu của đối tác là số tiền mà
   * esim.vn thu về thực tế". For a marketing partner that is the order value
   * less the commission paid away; for a distribution or API partner it is what
   * they paid us for the eSIMs — their buying price *is* our revenue.
   *
   * Both halves are measured for every type rather than assumed, because a
   * distribution partner granted the affiliate programme (#048) earns on both
   * sides. An order is only counted once: a partner's own purchase that was
   * credited to somebody else belongs to that somebody else.
   */
  async adminRevenueByPartnerType(
    range: { from?: string; to?: string } = {},
  ): Promise<{
    range: { from: string; to: string };
    previousRange: { from: string; to: string };
    byType: {
      partnerType: string;
      partners: number;
      revenueVnd: number;
      previousRevenueVnd: number;
      growthPercent: number;
      /** Order value credited to them, before commission was paid away. */
      attributedGrossVnd: number;
      commissionVnd: number;
      /** What they paid us for stock. */
      purchasesVnd: number;
      /** Settled orders, refunded orders and the share refunded (vande #060). */
      orders: number;
      refundedOrders: number;
      refundRatePercent: number;
      /** What the delivered eSIMs cost esim.vn. */
      costVnd: number;
      /** What esim.vn keeps once the cost is paid: revenue − cost. */
      profitVnd: number;
      esimsSold: number;
    }[];
    totalRevenueVnd: number;
    previousTotalRevenueVnd: number;
    growthPercent: number;
  }> {
    const { from, to } = resolveSummaryRange(range);
    // The same span again, ending where this one starts: comparing a week to a
    // month would make any number look like growth.
    const spanMs = to.getTime() - from.getTime();
    const prevFrom = new Date(from.getTime() - spanMs);
    const prevTo = from;

    const params = [from, to, prevFrom, prevTo, SETTLED_ORDER_STATUS_LIST];

    // The affiliate side: orders credited to a partner, net of what we paid
    // them for it. A reversed commission was never paid, so it comes back.
    const attributed = await this.dataSource.query(
      `SELECT p."partnerType" AS "partnerType",
              COALESCE(SUM(${ORDER_REVENUE_SQL}) FILTER (
                WHERE o."createdAt" >= $1 AND o."createdAt" < $2), 0) AS "grossVnd",
              COALESCE(SUM(
                COALESCE(c."commissionVnd", 0) - COALESCE(c."reversedCommissionVnd", 0)
              ) FILTER (WHERE o."createdAt" >= $1 AND o."createdAt" < $2), 0) AS "commissionVnd",
              COALESCE(SUM(${ORDER_REVENUE_SQL}) FILTER (
                WHERE o."createdAt" >= $3 AND o."createdAt" < $4), 0) AS "prevGrossVnd",
              COALESCE(SUM(
                COALESCE(c."commissionVnd", 0) - COALESCE(c."reversedCommissionVnd", 0)
              ) FILTER (WHERE o."createdAt" >= $3 AND o."createdAt" < $4), 0) AS "prevCommissionVnd"
       FROM "order" o
       JOIN partner p ON p.id = o."attributedPartnerId"
       LEFT JOIN order_partner_commission c
         ON c."orderId" = o.id AND c.status NOT IN ('reversed', 'unpaid')
       WHERE o."deletedAt" IS NULL
         AND o.status = ANY($5)
         AND o."createdAt" >= $3 AND o."createdAt" < $2
       GROUP BY 1`,
      params,
    );

    // The distribution side: what the partner paid us. An order of theirs that
    // was credited to another partner is that partner's, not theirs, so it is
    // left out here and counted above.
    // An eSIM refunded to the wallet after a fault report (#038) leaves the
    // order "paid", so the refund is taken off here: revenue is what esim.vn
    // actually kept (doitac-1410 #046).
    const keptSql = PARTNER_PURCHASE_KEPT_SQL;
    const purchases = await this.dataSource.query(
      `SELECT p."partnerType" AS "partnerType",
              COALESCE(SUM(${keptSql}) FILTER (
                WHERE o."createdAt" >= $1 AND o."createdAt" < $2), 0) AS "purchasesVnd",
              COALESCE(SUM(${keptSql}) FILTER (
                WHERE o."createdAt" >= $3 AND o."createdAt" < $4), 0) AS "prevPurchasesVnd"
       FROM "order" o
       JOIN partner p ON p."userId" = o."userId"
       WHERE o."deletedAt" IS NULL
         AND o.status = ANY($5)
         AND (o."attributedPartnerId" IS NULL OR o."attributedPartnerId" = p.id)
         AND o."createdAt" >= $3 AND o."createdAt" < $2
       GROUP BY 1`,
      params,
    );

    const counts = await this.dataSource.query(
      `SELECT "partnerType", COUNT(*) AS "partners"
       FROM partner
       WHERE "deletedAt" IS NULL AND status <> 'rejected'
       GROUP BY 1`,
    );

    // Orders, refunds, cost and eSIMs of the period on both sides (vande
    // #060), each order once: an order credited to a partner, and a
    // partner's own purchase not credited to another partner. "Hoàn" is an
    // order refunded in full, the rule of the partner list (#095).
    const volume = await this.dataSource.query(
      `WITH scoped AS (
         SELECT p."partnerType", o.id, o.status
           FROM "order" o JOIN partner p ON p.id = o."attributedPartnerId"
          WHERE o."deletedAt" IS NULL AND o."userId" <> p."userId"
            AND o."createdAt" >= $1 AND o."createdAt" < $2
            AND o.status IN ('paid', 'completed', 'refunded')
         UNION
         SELECT p."partnerType", o.id, o.status
           FROM "order" o JOIN partner p ON p."userId" = o."userId"
          WHERE o."deletedAt" IS NULL
            AND (o."attributedPartnerId" IS NULL OR o."attributedPartnerId" = p.id)
            AND o."createdAt" >= $1 AND o."createdAt" < $2
            AND o.status IN ('paid', 'completed', 'refunded')
       )
       SELECT s."partnerType",
              COUNT(*) FILTER (WHERE s.status IN ('paid', 'completed')) AS orders,
              COUNT(*) FILTER (WHERE s.status = 'refunded') AS "refundedOrders",
              COALESCE(SUM((SELECT SUM(oi."vndCostPrice") FROM order_item oi
                             WHERE oi."orderId" = s.id AND oi.status = 'completed'))
                FILTER (WHERE s.status IN ('paid', 'completed')), 0) AS "costVnd",
              COALESCE(SUM((SELECT COUNT(*) FROM esim e
                              JOIN order_item oi ON oi.id = e."orderItemId"
                             WHERE oi."orderId" = s.id AND e."deletedAt" IS NULL
                               AND e.status <> 'refunded'))
                FILTER (WHERE s.status IN ('paid', 'completed')), 0) AS "esimsSold"
         FROM scoped s
        GROUP BY 1`,
      [from, to],
    );

    const n = (v: unknown) => Number(v ?? 0);
    const types = new Set<string>([
      ...(counts as Record<string, any>[]).map((r) => String(r.partnerType)),
      ...(attributed as Record<string, any>[]).map((r) =>
        String(r.partnerType),
      ),
      ...(purchases as Record<string, any>[]).map((r) => String(r.partnerType)),
    ]);

    const byType = [...types].sort().map((partnerType) => {
      const a = (attributed as Record<string, any>[]).find(
        (r) => r.partnerType === partnerType,
      );
      const b = (purchases as Record<string, any>[]).find(
        (r) => r.partnerType === partnerType,
      );
      const c = (counts as Record<string, any>[]).find(
        (r) => r.partnerType === partnerType,
      );
      const v = (volume as Record<string, any>[]).find(
        (r) => r.partnerType === partnerType,
      );

      const attributedGrossVnd = n(a?.grossVnd);
      const commissionVnd = n(a?.commissionVnd);
      const purchasesVnd = n(b?.purchasesVnd);
      const revenueVnd = attributedGrossVnd - commissionVnd + purchasesVnd;
      const previousRevenueVnd =
        n(a?.prevGrossVnd) - n(a?.prevCommissionVnd) + n(b?.prevPurchasesVnd);

      return {
        partnerType,
        partners: n(c?.partners),
        revenueVnd,
        previousRevenueVnd,
        growthPercent: growthPercent(revenueVnd, previousRevenueVnd),
        attributedGrossVnd,
        commissionVnd,
        purchasesVnd,
        orders: n(v?.orders),
        refundedOrders: n(v?.refundedOrders),
        refundRatePercent:
          n(v?.orders) + n(v?.refundedOrders) > 0
            ? Math.round(
                (n(v?.refundedOrders) / (n(v?.orders) + n(v?.refundedOrders))) *
                  1000,
              ) / 10
            : 0,
        costVnd: Math.round(n(v?.costVnd)),
        // Distribution: what they paid − cost; affiliate: order value −
        // commission − cost. `revenueVnd` already holds the first two terms.
        profitVnd: Math.round(revenueVnd - n(v?.costVnd)),
        esimsSold: n(v?.esimsSold),
      };
    });

    const totalRevenueVnd = byType.reduce((sum, r) => sum + r.revenueVnd, 0);
    const previousTotalRevenueVnd = byType.reduce(
      (sum, r) => sum + r.previousRevenueVnd,
      0,
    );

    return {
      range: { from: from.toISOString(), to: to.toISOString() },
      previousRange: { from: prevFrom.toISOString(), to: prevTo.toISOString() },
      byType,
      totalRevenueVnd,
      previousTotalRevenueVnd,
      growthPercent: growthPercent(totalRevenueVnd, previousTotalRevenueVnd),
    };
  }

  /**
   * Orders, live partners and what is waiting to be settled (#051).
   *
   * "Đang hoạt động" here is not the status field: the brief defines it as a
   * partner who has transacted in the last 30 days. A partner approved a year
   * ago who has not sent an order since is active on paper and dormant in fact,
   * and the second is the number worth putting on a dashboard.
   *
   * A transaction is either side of the business: an order credited to them, or
   * one they placed themselves.
   */
  async adminPartnerActivity(
    range: { from?: string; to?: string } = {},
  ): Promise<{
    range: { from: string; to: string };
    /** The 30-day window "đang hoạt động" is judged on (doitac-1410 #047). */
    activeRange: { from: string; to: string };
    orders: {
      total: number;
      byType: { partnerType: string; orders: number }[];
    };
    activePartners: {
      total: number;
      byType: { partnerType: string; partners: number }[];
    };
    pendingApprovals: {
      total: number;
      byType: { partnerType: string; partners: number }[];
    };
    commissionToReconcile: { totalVnd: number; partners: number };
  }> {
    const { from, to } = resolveSummaryRange(range);
    const params = [from, to, SETTLED_ORDER_STATUS_LIST];

    // One row per partner per order, from either side, so a partner is counted
    // once however the order reached them.
    const PARTNER_ORDERS_SQL = `
      SELECT p.id AS "partnerId", p."partnerType" AS "partnerType", o.id AS "orderId"
      FROM "order" o
      JOIN partner p
        ON p.id = o."attributedPartnerId"
        OR (p."userId" = o."userId"
            AND (o."attributedPartnerId" IS NULL OR o."attributedPartnerId" = p.id))
      WHERE o."deletedAt" IS NULL
        AND o.status = ANY($3)
        AND o."createdAt" >= $1 AND o."createdAt" < $2
        AND p."deletedAt" IS NULL`;

    const orderRows = await this.dataSource.query(
      `SELECT "partnerType", COUNT(DISTINCT "orderId") AS orders
       FROM (${PARTNER_ORDERS_SQL}) t
       GROUP BY 1`,
      params,
    );

    // "Đang hoạt động" = transacted in the 30 days up to the end of the period
    // (doitac-1410 #047) — not within the period itself: picking "Hôm nay"
    // would otherwise call everyone who did not order today inactive.
    const activeFrom = new Date(
      to.getTime() - ACTIVE_PARTNER_DAYS * 86_400_000,
    );
    const activeRows = await this.dataSource.query(
      `SELECT "partnerType", COUNT(DISTINCT "partnerId") AS partners
       FROM (${PARTNER_ORDERS_SQL}) t
       GROUP BY 1`,
      [activeFrom, to, SETTLED_ORDER_STATUS_LIST],
    );

    const pendingRows = await this.dataSource.query(
      `SELECT "partnerType", COUNT(*) AS partners
       FROM partner
       WHERE "deletedAt" IS NULL AND status = 'pending'
       GROUP BY 1`,
    );

    // Earned but not yet credited: the order is done, reconciliation is not.
    const [reconcile] = await this.dataSource.query(
      `SELECT COALESCE(SUM("commissionVnd"), 0) AS "totalVnd",
              COUNT(DISTINCT "partnerId") AS partners
       FROM order_partner_commission
       WHERE status = $1`,
      [OrderPartnerCommissionStatusEnum.PENDING],
    );

    const n = (v: unknown) => Number(v ?? 0);
    const byType = (rows: Record<string, any>[], key: 'orders' | 'partners') =>
      rows
        .map((r) => ({ partnerType: String(r.partnerType), [key]: n(r[key]) }))
        .sort((a, b) => a.partnerType.localeCompare(b.partnerType)) as never;

    const sum = (rows: Record<string, any>[], key: string) =>
      rows.reduce((total, r) => total + n(r[key]), 0);

    return {
      range: { from: from.toISOString(), to: to.toISOString() },
      activeRange: { from: activeFrom.toISOString(), to: to.toISOString() },
      orders: {
        total: sum(orderRows, 'orders'),
        byType: byType(orderRows, 'orders'),
      },
      activePartners: {
        total: sum(activeRows, 'partners'),
        byType: byType(activeRows, 'partners'),
      },
      pendingApprovals: {
        total: sum(pendingRows, 'partners'),
        byType: byType(pendingRows, 'partners'),
      },
      commissionToReconcile: {
        totalVnd: n(reconcile?.totalVnd),
        partners: n(reconcile?.partners),
      },
    };
  }

  /**
   * Revenue and order count over time, split by partner type (#052).
   *
   * The same money as #050 — what esim.vn keeps, not what the orders were rung
   * up at — cut by bucket so the shape of a month is visible rather than one
   * number for it. Bucketed in Postgres: a year by day is a few hundred rows
   * either way, but folding it here would mean shipping every order to do it.
   */
  async adminPartnerSeries(
    range: { from?: string; to?: string } = {},
    groupBy: 'day' | 'week' | 'month' | 'year' = 'day',
  ): Promise<{
    range: { from: string; to: string };
    points: {
      bucket: string;
      byType: { partnerType: string; revenueVnd: number; orders: number }[];
    }[];
  }> {
    const { from, to } = resolveSummaryRange(range);
    // Never interpolated from the caller: one of four known words.
    const unit = ['day', 'week', 'month', 'year'].includes(groupBy)
      ? groupBy
      : 'day';
    const params = [from, to, SETTLED_ORDER_STATUS_LIST];

    // Attributed orders net of commission, and the partner's own purchases,
    // in one pass. An order reaches a partner from one side or the other; the
    // union keys off which, so nothing is counted twice.
    const rows = await this.dataSource.query(
      `SELECT date_trunc('${unit}', t."createdAt" + INTERVAL '7 hours') - INTERVAL '7 hours' AS bucket,
              t."partnerType",
              COALESCE(SUM(t."revenueVnd"), 0) AS "revenueVnd",
              COUNT(DISTINCT t."orderId") AS orders
       FROM (
         SELECT o.id AS "orderId", o."createdAt", p."partnerType",
                ${ORDER_REVENUE_SQL} - COALESCE(
                  (SELECT c."commissionVnd" - COALESCE(c."reversedCommissionVnd", 0)
                   FROM order_partner_commission c
                   WHERE c."orderId" = o.id AND c.status NOT IN ('reversed', 'unpaid')), 0
                ) AS "revenueVnd"
         FROM "order" o
         JOIN partner p ON p.id = o."attributedPartnerId"
         WHERE o."deletedAt" IS NULL AND o.status = ANY($3)
           AND o."createdAt" >= $1 AND o."createdAt" < $2

         UNION ALL

         SELECT o.id AS "orderId", o."createdAt", p."partnerType",
                ${PARTNER_PURCHASE_KEPT_SQL} AS "revenueVnd"
         FROM "order" o
         JOIN partner p ON p."userId" = o."userId"
         WHERE o."deletedAt" IS NULL AND o.status = ANY($3)
           AND (o."attributedPartnerId" IS NULL OR o."attributedPartnerId" = p.id)
           AND o."createdAt" >= $1 AND o."createdAt" < $2
       ) t
       GROUP BY 1, 2
       ORDER BY 1`,
      params,
    );

    const byBucket = new Map<
      string,
      { partnerType: string; revenueVnd: number; orders: number }[]
    >();
    for (const row of rows as Record<string, any>[]) {
      const key = new Date(row.bucket as string).toISOString();
      const list = byBucket.get(key) ?? [];
      list.push({
        partnerType: String(row.partnerType),
        revenueVnd: Number(row.revenueVnd ?? 0),
        orders: Number(row.orders ?? 0),
      });
      byBucket.set(key, list);
    }

    return {
      range: { from: from.toISOString(), to: to.toISOString() },
      points: [...byBucket.entries()]
        .map(([bucket, byType]) => ({
          bucket,
          byType: byType.sort((a, b) =>
            a.partnerType.localeCompare(b.partnerType),
          ),
        }))
        .sort((a, b) => a.bucket.localeCompare(b.bucket)),
    };
  }

  /**
   * Where partner-driven orders are going (#052).
   *
   * The admin console already ranks destinations for the shop as a whole; this
   * is the same question asked of the partner programme only, which is the one
   * an admin is on this screen to answer.
   */
  async adminPartnerTopDestinations(
    range: { from?: string; to?: string } = {},
    limit = 8,
  ): Promise<{ name: string; plansPurchased: number; revenueVnd: number }[]> {
    const { from, to } = resolveSummaryRange(range);

    const rows = await this.dataSource.query(
      `SELECT COALESCE(d.name, r.name, p."countryCode", 'Không xác định') AS name,
              COALESCE(SUM(oi.quantity), 0) AS "plansPurchased",
              COALESCE(SUM(oi."vndPrice" * oi.quantity), 0) AS "revenueVnd"
       FROM "order" o
       JOIN order_item oi ON oi."orderId" = o.id
       JOIN plan p ON p.id = oi."planId"
       LEFT JOIN destination d ON d.id = p."destinationId"
       LEFT JOIN region r ON r.id = p."regionId"
       WHERE o."deletedAt" IS NULL
         AND o.status = ANY($3)
         AND o."createdAt" >= $1 AND o."createdAt" < $2
         AND (
           o."attributedPartnerId" IS NOT NULL
           OR EXISTS (
             SELECT 1 FROM partner pa
             WHERE pa."userId" = o."userId" AND pa."deletedAt" IS NULL
           )
         )
       GROUP BY 1
       ORDER BY "plansPurchased" DESC, "revenueVnd" DESC
       LIMIT $4`,
      [from, to, SETTLED_ORDER_STATUS_LIST, Math.min(Math.max(limit, 1), 30)],
    );

    return (rows as Record<string, any>[]).map((row) => ({
      name: String(row.name ?? 'Không xác định'),
      plansPurchased: Number(row.plansPurchased ?? 0),
      revenueVnd: Number(row.revenueVnd ?? 0),
    }));
  }

  /**
   * The partners bringing in the most, for the foot of the overview (#054).
   *
   * Ranked on the same money as everything else on that screen — what esim.vn
   * keeps — so the table and the totals above it cannot tell different stories.
   * Thirty rows because the brief asks for thirty: enough to see the long tail
   * rather than only the names everyone already knows.
   */
  async adminTopPartners(
    range: { from?: string; to?: string } = {},
    limit = 30,
  ): Promise<
    {
      id: number;
      contactName: string | null;
      partnerType: string;
      tierCode: string | null;
      status: string;
      revenueVnd: number;
      orders: number;
      commissionVnd: number;
    }[]
  > {
    const { from, to } = resolveSummaryRange(range);

    const rows = await this.dataSource.query(
      `SELECT p.id,
              p."contactName",
              p."partnerType",
              p."tierCode",
              p.status,
              COALESCE(SUM(t."revenueVnd"), 0) AS "revenueVnd",
              COALESCE(SUM(t."commissionVnd"), 0) AS "commissionVnd",
              COUNT(DISTINCT t."orderId") AS orders
       FROM partner p
       JOIN (
         SELECT o.id AS "orderId", o."attributedPartnerId" AS "partnerId",
                ${ORDER_REVENUE_SQL} - COALESCE(
                  (SELECT c."commissionVnd" - COALESCE(c."reversedCommissionVnd", 0)
                   FROM order_partner_commission c
                   WHERE c."orderId" = o.id AND c.status NOT IN ('reversed', 'unpaid')), 0
                ) AS "revenueVnd",
                COALESCE(
                  (SELECT c."commissionVnd" - COALESCE(c."reversedCommissionVnd", 0)
                   FROM order_partner_commission c
                   WHERE c."orderId" = o.id AND c.status NOT IN ('reversed', 'unpaid')), 0
                ) AS "commissionVnd"
         FROM "order" o
         WHERE o."deletedAt" IS NULL AND o.status = ANY($3)
           AND o."attributedPartnerId" IS NOT NULL
           AND o."createdAt" >= $1 AND o."createdAt" < $2

         UNION ALL

         SELECT o.id AS "orderId", pa.id AS "partnerId",
                ${PARTNER_PURCHASE_KEPT_SQL} AS "revenueVnd",
                0 AS "commissionVnd"
         FROM "order" o
         JOIN partner pa ON pa."userId" = o."userId" AND pa."deletedAt" IS NULL
         WHERE o."deletedAt" IS NULL AND o.status = ANY($3)
           AND (o."attributedPartnerId" IS NULL OR o."attributedPartnerId" = pa.id)
           AND o."createdAt" >= $1 AND o."createdAt" < $2
       ) t ON t."partnerId" = p.id
       WHERE p."deletedAt" IS NULL
       GROUP BY p.id
       ORDER BY "revenueVnd" DESC
       LIMIT $4`,
      [from, to, SETTLED_ORDER_STATUS_LIST, Math.min(Math.max(limit, 1), 100)],
    );

    return (rows as Record<string, any>[]).map((row) => ({
      id: Number(row.id),
      contactName: row.contactName ?? null,
      partnerType: String(row.partnerType),
      tierCode: row.tierCode ?? null,
      status: String(row.status),
      revenueVnd: Number(row.revenueVnd ?? 0),
      orders: Number(row.orders ?? 0),
      commissionVnd: Number(row.commissionVnd ?? 0),
    }));
  }

  /**
   * The four figures at the head of the partner list (#057).
   *
   * All four are about the state of the accounts themselves, which is what that
   * page is a list of — not about who traded recently, which is the overview's
   * question (#051). Locked accounts are left out of the total because the
   * brief says so: a total that counts accounts nobody can use overstates the
   * programme.
   */
  async adminPartnerListStats(): Promise<{
    total: { count: number; byType: { partnerType: string; count: number }[] };
    active: {
      count: number;
      percentOfTotal: number;
      byType: { partnerType: string; count: number }[];
    };
    newThisMonth: {
      count: number;
      byType: { partnerType: string; count: number }[];
    };
    onHold: { count: number; byType: { partnerType: string; count: number }[] };
  }> {
    const rows = await this.dataSource.query(
      // Approved partners only, as the list below lists (doitac-3010 #034):
      // an application waiting or turned down is not a partner yet.
      `SELECT "partnerType",
              COUNT(*) FILTER (WHERE status <> $1) AS "total",
              COUNT(*) FILTER (WHERE status = $2) AS "active",
              COUNT(*) FILTER (WHERE status = $3) AS "onHold",
              COUNT(*) FILTER (
                WHERE status <> $1
                  AND "createdAt" >= ${VN_MONTH_START_SQL}
              ) AS "newThisMonth"
       FROM partner
       WHERE "deletedAt" IS NULL
         AND status NOT IN ($4, $5)
       GROUP BY 1`,
      [
        PartnerStatusEnum.DISABLED,
        PartnerStatusEnum.ACTIVE,
        PartnerStatusEnum.HOLD,
        PartnerStatusEnum.PENDING,
        PartnerStatusEnum.REJECTED,
      ],
    );

    const n = (v: unknown) => Number(v ?? 0);
    const typed = (rows as Record<string, any>[]).map((r) => ({
      partnerType: String(r.partnerType),
      total: n(r.total),
      active: n(r.active),
      onHold: n(r.onHold),
      newThisMonth: n(r.newThisMonth),
    }));

    const sum = (key: 'total' | 'active' | 'onHold' | 'newThisMonth') =>
      typed.reduce((acc, r) => acc + r[key], 0);
    const split = (key: 'total' | 'active' | 'onHold' | 'newThisMonth') =>
      typed
        .map((r) => ({ partnerType: r.partnerType, count: r[key] }))
        .sort((a, b) => a.partnerType.localeCompare(b.partnerType));

    const total = sum('total');
    const active = sum('active');

    return {
      total: { count: total, byType: split('total') },
      active: {
        count: active,
        // Share of the accounts that are live, which is the number the brief
        // asks to see beside it.
        percentOfTotal: total > 0 ? Math.round((active / total) * 100) : 0,
        byType: split('active'),
      },
      newThisMonth: {
        count: sum('newThisMonth'),
        byType: split('newThisMonth'),
      },
      onHold: { count: sum('onHold'), byType: split('onHold') },
    };
  }

  async adminOverview() {
    const [counts] = await this.dataSource.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'pending')  AS "pendingApprovals",
         COUNT(*) FILTER (WHERE status = 'active')   AS "active",
         COUNT(*) FILTER (WHERE status = 'hold')     AS "hold",
         COUNT(*) FILTER (WHERE status = 'disabled') AS "disabled",
         COUNT(*) FILTER (WHERE "partnerType" = 'kol')          AS "kol",
         COUNT(*) FILTER (WHERE "partnerType" = 'distribution') AS "distribution",
         COUNT(*) AS "total"
       FROM partner WHERE "deletedAt" IS NULL`,
    );

    const [queue] = await this.dataSource.query(
      `SELECT
         (SELECT COUNT(*) FROM partner_payout WHERE status = 'pending')          AS "pendingPayouts",
         (SELECT COALESCE(SUM("amountVnd"), 0) FROM partner_payout WHERE status = 'pending')  AS "pendingPayoutVnd",
         (SELECT COUNT(*) FROM partner_deposit_request WHERE status = 'pending') AS "pendingDeposits",
         (SELECT COALESCE(SUM("commissionVnd"), 0) FROM order_partner_commission WHERE status = 'pending') AS "pendingCommissionVnd",
         (SELECT COUNT(*) FROM order_partner_commission WHERE status = 'pending') AS "pendingCommissions",
         -- A partner's ticket waiting on support (vande #060): new, or the
         -- partner wrote last on one not yet closed — the sidebar badge's rule.
         (SELECT COUNT(*) FROM ticket t
           WHERE t."fromPartner" = true
             AND (t.status = 'open' OR (t."lastReplyRole" = 'customer' AND t.status <> 'closed'))
         ) AS "pendingTickets"`,
    );

    const [money] = await this.dataSource.query(
      `SELECT
         COALESCE(SUM(c."commissionVnd") FILTER (WHERE c."createdAt" >= now() - INTERVAL '30 days'), 0) AS "commission30dVnd",
         COALESCE(SUM(c."commissionVnd"), 0) AS "commissionTotalVnd"
       FROM order_partner_commission c WHERE c.status NOT IN ('reversed', 'unpaid')`,
    );

    const [revenue] = await this.dataSource.query(
      `SELECT
         COALESCE(SUM(${ORDER_REVENUE_SQL}) FILTER (WHERE o."createdAt" >= now() - INTERVAL '30 days'), 0) AS "revenue30dVnd",
         COUNT(*) FILTER (WHERE o."createdAt" >= now() - INTERVAL '30 days') AS "orders30d"
       FROM "order" o
       WHERE o."attributedPartnerId" IS NOT NULL
         AND o."deletedAt" IS NULL
         AND o.status IN ('paid', 'completed')`,
    );

    const topPartners = await this.dataSource.query(
      `SELECT p.id, p."contactName", p."partnerType", p."tierCode",
              COALESCE(SUM(${ORDER_REVENUE_SQL}), 0) AS "revenue30dVnd",
              COUNT(o.id) AS "orders30d"
       FROM partner p
       JOIN "order" o
         ON o."attributedPartnerId" = p.id
        AND o."deletedAt" IS NULL
        AND o.status IN ('paid', 'completed')
        AND o."createdAt" >= now() - INTERVAL '30 days'
       GROUP BY p.id
       ORDER BY 5 DESC
       LIMIT 5`,
    );

    const settings = await this.getProgramSettings();

    const n = (v: unknown) => Number(v ?? 0);
    return {
      partners: {
        total: n(counts?.total),
        active: n(counts?.active),
        pendingApprovals: n(counts?.pendingApprovals),
        hold: n(counts?.hold),
        disabled: n(counts?.disabled),
        kol: n(counts?.kol),
        distribution: n(counts?.distribution),
      },
      queue: {
        pendingApprovals: n(counts?.pendingApprovals),
        pendingPayouts: n(queue?.pendingPayouts),
        pendingPayoutVnd: n(queue?.pendingPayoutVnd),
        pendingDeposits: n(queue?.pendingDeposits),
        pendingCommissionVnd: n(queue?.pendingCommissionVnd),
        pendingCommissions: n(queue?.pendingCommissions),
        pendingTickets: n(queue?.pendingTickets),
      },
      money: {
        revenue30dVnd: n(revenue?.revenue30dVnd),
        orders30d: n(revenue?.orders30d),
        commission30dVnd: n(money?.commission30dVnd),
        commissionTotalVnd: n(money?.commissionTotalVnd),
      },
      policy: {
        // From the settings row, so "Cấu hình chung" and this screen cannot
        // show two different rules (#075).
        payoutMinVnd: settings.payoutMinKolVnd,
        payoutMinDistributionVnd: settings.payoutMinDistributionVnd,
        depositMinVnd: settings.depositMinKolVnd,
        depositMinDistributionVnd: settings.depositMinDistributionVnd,
        lowDepositWarningVnd: settings.lowDepositWarningVnd,
        // From "Cấu hình chung" (doitac-3010 #041).
        depositMaxVnd: Number(settings.depositMaxKolVnd),
        depositMaxDistributionVnd: Number(settings.depositMaxDistributionVnd),
        payoutMaxVnd: Number(settings.payoutMaxKolVnd),
        payoutMaxDistributionVnd: Number(settings.payoutMaxDistributionVnd),
        cardTopupFeePercent: PARTNER_CARD_TOPUP_FEE_PERCENT,
      },
      topPartners: topPartners.map((t: Record<string, any>) => ({
        id: Number(t.id),
        contactName: t.contactName,
        partnerType: t.partnerType,
        tierCode: t.tierCode,
        revenue30dVnd: Number(t.revenue30dVnd ?? 0),
        orders30d: Number(t.orders30d ?? 0),
      })),
    };
  }

  /** Public vì `PartnerPurchaseService` ở module khác cần hồ sơ đối tác (#046). */
  async getPartnerOrThrowById(id: number): Promise<PartnerEntity> {
    const partner = await this.partnerRepository.findOne({ where: { id } });
    if (!partner) throw new NotFoundException(`Partner ${id} not found`);
    return partner;
  }

  // ───────────────────────── Order attribution (called by OrdersService) ─────────────────────────

  /** Start of the attribution window: visits older than this earn nothing. */
  private attributionWindowStart(now = new Date(), days?: number | null): Date {
    const window = days && days > 0 ? days : PARTNER_LINK_ATTRIBUTION_DAYS;

    return new Date(now.getTime() - window * 24 * 60 * 60 * 1000);
  }

  /**
   * How many days this partner's clicks keep earning them the order (#037).
   *
   * It comes from their tier — a higher tier is credited for longer — and
   * falls back to the programme default for a partner with no tier yet.
   */
  private async attributionDaysFor(partner: {
    partnerType: PartnerTypeEnum;
    tierCode?: string | null;
  }): Promise<number> {
    if (!partner.tierCode) return PARTNER_LINK_ATTRIBUTION_DAYS;

    const tier = await this.tierRepository.findOne({
      where: { partnerType: partner.partnerType, tierCode: partner.tierCode },
    });

    const days = Number(tier?.attributionDays ?? 0);
    return days > 0 ? days : PARTNER_LINK_ATTRIBUTION_DAYS;
  }

  /**
   * Resolves a partner-link code to an active KOL partner for order attribution.
   * Only KOL partners earn commission via links — distribution partners buy at
   * cost through the separate PARTNER_STOCK order flow.
   *
   * An order counts for the partner only within 30 days of the buyer's most
   * recent visit to the link (#095, ý 3). That window used to live entirely in
   * the browser — the `esim_partner_link` cookie's max-age — with the server
   * accepting whatever code the checkout sent, forever; `PARTNER_LINK_ATTRIBUTION_DAYS`
   * sat in `partners.enum.ts` unused. A cookie that outlives its max-age (kept
   * by a profile restore, an unusual client, or hand-set) therefore went on
   * paying commission indefinitely.
   *
   * Two checks now run here, in order of precision:
   *   • `clickedAt`, when the checkout sends the stamp the redirect wrote — the
   *     buyer's own last visit, which is exactly what the rule is about;
   *   • otherwise the link's own newest click. Any honest visit leaves a click
   *     row, so a link with no click in 30 days cannot have an in-window cookie
   *     behind it — this can never reject a buyer who really did visit.
   */
  /**
   * Has this partner already had an order from the same device or network
   * (#036)?
   *
   * One person buying through their own audience's link over and over looks
   * exactly like this. The order still earns — the brief is explicit — but it
   * is marked so an admin can review the partner's other transactions.
   */
  /**
   * Remember where the partner themself is using esim.vn from (doitac-1410
   * #025). Called as they use the portal; one row per network + device, the
   * last-seen time moved on each visit. Best-effort.
   */
  async recordPartnerOrigin(
    partnerId: number,
    ipHash: string | null,
    userAgent: string | null,
  ): Promise<void> {
    if (!ipHash) return;
    try {
      await this.dataSource.query(
        `INSERT INTO partner_origin ("partnerId", "ipHash", "deviceHash")
         VALUES ($1, $2, $3)
         ON CONFLICT ("partnerId", "ipHash", "deviceHash")
         DO UPDATE SET "lastSeenAt" = now()`,
        [
          partnerId,
          ipHash.slice(0, 32),
          partnerDeviceFingerprint(ipHash, userAgent) ?? '',
        ],
      );
    } catch (err) {
      this.logger.error(
        `recordPartnerOrigin(${partnerId}): ${(err as Error).message}`,
      );
    }
  }

  /**
   * Whether an affiliate order comes from where the partner themself was
   * seen in the last 30 days (doitac-1410 #025): `device` when the network
   * and the browser both match, `ip` when only the network does.
   *
   * The old check only compared the order with the partner's earlier ORDERS,
   * so the partner buying through their own link on their own computer was
   * never flagged — there was nothing of theirs to compare with.
   */
  async matchPartnerOrigin(
    partnerId: number,
    ipHash: string | null,
    userAgent: string | null,
  ): Promise<'device' | 'ip' | null> {
    if (!ipHash) return null;
    const deviceHash = partnerDeviceFingerprint(ipHash, userAgent);
    const [row] = await this.dataSource.query(
      `SELECT bool_or($3::text IS NOT NULL AND "deviceHash" = $3) AS "sameDevice"
       FROM partner_origin
       WHERE "partnerId" = $1
         AND "ipHash" = $2
         AND "lastSeenAt" >= now() - INTERVAL '30 days'`,
      [partnerId, ipHash.slice(0, 32), deviceHash],
    );
    if (row?.sameDevice === true) return 'device';
    if (row?.sameDevice === false) return 'ip';
    return null;
  }

  async hasOrderFromSameOrigin(
    partnerId: number,
    visitorId: string | null,
    ipHash: string | null,
  ): Promise<boolean> {
    if (!visitorId && !ipHash) return false;

    const [row] = await this.dataSource.query(
      `SELECT 1
       FROM "order" o
       WHERE o."attributedPartnerId" = $1
         AND o."deletedAt" IS NULL
         AND (
           ($2::text IS NOT NULL AND o."buyerVisitorId" = $2)
           OR ($3::text IS NOT NULL AND o."buyerIpHash" = $3)
         )
       LIMIT 1`,
      [partnerId, visitorId, ipHash],
    );

    return Boolean(row);
  }

  /**
   * Who earns on this order, in one place (#033, #034, #035, #038).
   *
   * In order of strength:
   *  1. a partner's discount code typed at checkout — the most deliberate act,
   *     and the brief hands the order to whoever's code was used (#033). It is
   *     also what rescues the partner when the customer browsed on a laptop and
   *     bought on a phone without signing in (#035).
   *  2. the link cookie on this device, within the attribution window.
   *  3. the attribution stored against the customer's account, which survives a
   *     change of device (#034).
   *
   * An anonymous click on one device and a purchase on another, with no code
   * and no account carrying the attribution, earns nothing — there is nothing
   * connecting the two, and guessing would pay a partner for somebody else's
   * customer (#035).
   */
  async resolveOrderAttribution(params: {
    linkCode?: string | null;
    clickedAt?: string | null;
    clickId?: string | null;
    couponCode?: string | null;
    buyerUserId?: number | null;
    ipHash?: string | null;
    userAgent?: string | null;
  }): Promise<{
    partnerLinkCode: string | null;
    attributedPartnerId: number | null;
    linkId: number | null;
    /** Every click and code weighed, and the rule that decided (doitac-3010 #022). */
    trace?: AttributionTrace;
  }> {
    const candidates: AttributionCandidate[] = [];
    const coupon = await this.couponForAttribution(params.couponCode);
    const linkSide = await this.resolveLinkAttribution(params, candidates);
    await this.addDeviceClicks(params, candidates);

    // Which one wins (doitac-3010 #022, rule 6):
    // - a code published for everyone ("mã chung") never takes an order away
    //   from the link the customer came through;
    // - a partner's own code beats an older link (#033), but not a content
    //   link the customer clicked in the last 30 minutes — they were reading
    //   that partner's post a moment ago;
    // - with nothing else, the code's partner gets the order.
    let couponWins = false;
    let rule: AttributionRule;
    if (!coupon) {
      rule = linkSide.source ? `link_${linkSide.source}` : 'none';
    } else if (!linkSide.attributedPartnerId) {
      couponWins = true;
      rule = 'coupon_only';
    } else if (coupon.partnerId === linkSide.attributedPartnerId) {
      rule = 'same_partner';
    } else if (coupon.isPublic) {
      rule = 'public_code_no_override';
    } else if (
      linkSide.source === 'click' &&
      linkSide.clickedAt &&
      Date.now() - linkSide.clickedAt.getTime() <= RECENT_LINK_BEATS_COUPON_MS
    ) {
      rule = 'recent_link_beats_coupon';
    } else {
      couponWins = true;
      rule = 'coupon_beats_link';
    }

    if (coupon) {
      if (couponWins) {
        for (const c of candidates) if (c.outcome === 'won') c.outcome = 'lost';
      }
      candidates.unshift({
        source: 'coupon',
        partnerId: coupon.partnerId,
        linkId: null,
        code: coupon.code,
        isPublic: coupon.isPublic,
        outcome: couponWins ? 'won' : 'lost',
      });
    }

    const result =
      couponWins && coupon
        ? {
            partnerLinkCode: null,
            attributedPartnerId: coupon.partnerId,
            linkId: null,
          }
        : {
            partnerLinkCode: linkSide.partnerLinkCode,
            attributedPartnerId: linkSide.attributedPartnerId,
            linkId: linkSide.linkId,
          };
    return { ...result, trace: { rule, candidates } };
  }

  /** A partner's code typed at checkout, and whether it is published for everyone. */
  private async couponForAttribution(
    code?: string | null,
  ): Promise<{ partnerId: number; code: string; isPublic: boolean } | null> {
    const partnerId = await this.resolvePartnerForCoupon(code);
    if (!partnerId || !code) return null;
    let isPublic = false;
    try {
      const coupon = await this.couponRepository.findOne({
        where: { code: code.trim().toUpperCase() },
      });
      isPublic = Boolean(coupon?.isPublic);
    } catch {
      // Unknown counts as the partner's own code — the rule from before #022.
    }
    return { partnerId, code: code.trim().toUpperCase(), isPublic };
  }

  /**
   * This device's confirmed clicks in the window (doitac-3010 #022), written
   * into the order's trace so an admin can see every click that was there —
   * not only the one that won. Best effort: the trace never blocks an order.
   */
  private async addDeviceClicks(
    params: { ipHash?: string | null; userAgent?: string | null },
    candidates: AttributionCandidate[],
  ): Promise<void> {
    const deviceHash = partnerDeviceFingerprint(
      params.ipHash,
      params.userAgent,
    );
    if (!deviceHash) return;
    try {
      const clicks = await this.linkClickRepository.find({
        where: {
          deviceHash,
          confirmedAt: Not(IsNull()),
          clickedAt: MoreThan(new Date(Date.now() - 30 * 86_400_000)),
        },
        order: { clickedAt: 'DESC' },
        take: 10,
      });
      if (!clicks?.length) return;
      const links = await this.linkRepository.find({
        where: { id: In([...new Set(clicks.map((c) => c.linkId))]) },
        withDeleted: true,
      });
      const linkById = new Map(links.map((l) => [l.id, l]));
      const seen = new Set(
        candidates.map((c) => c.clickId).filter(Boolean) as string[],
      );
      for (const click of clicks) {
        if (click.clickId && seen.has(click.clickId)) continue;
        const link = linkById.get(click.linkId);
        candidates.push({
          source: 'device_click',
          partnerId: link?.partnerId ?? null,
          linkId: click.linkId,
          code: link?.code ?? null,
          clickId: click.clickId ?? null,
          clickedAt: click.clickedAt
            ? new Date(click.clickedAt).toISOString()
            : null,
          confirmed: true,
          botScore: Number(click.botScore ?? 0),
          outcome: 'considered',
        });
      }
    } catch (err) {
      this.logger?.error(
        `Attribution trace: device clicks not read: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Everything but the typed code: the signed click, the cookie's code, the
   * account's bound link, the device (#033–#039, doitac-1410 #026). Each signal
   * looked at is written to `candidates`.
   */
  private async resolveLinkAttribution(
    params: {
      linkCode?: string | null;
      clickedAt?: string | null;
      clickId?: string | null;
      buyerUserId?: number | null;
      ipHash?: string | null;
      userAgent?: string | null;
    },
    candidates: AttributionCandidate[],
  ): Promise<{
    partnerLinkCode: string | null;
    attributedPartnerId: number | null;
    linkId: number | null;
    source: 'click' | 'cookie_code' | 'account' | 'device' | null;
    clickedAt: Date | null;
  }> {
    const none = {
      partnerLinkCode: null,
      attributedPartnerId: null,
      linkId: null,
      source: null,
      clickedAt: null,
    };

    const fromAccount = async () => {
      const bound = await this.resolveMemberAttribution(params.buyerUserId);
      if (bound) {
        candidates.push({
          source: 'account',
          partnerId: bound.partnerId,
          linkId: bound.linkId,
          outcome: 'won',
        });
        return {
          ...none,
          attributedPartnerId: bound.partnerId,
          linkId: bound.linkId,
          source: 'account' as const,
        };
      }

      // Last resort: the device the click came from (#039).
      const fromDevice = await this.resolveDeviceForAttribution(
        params.ipHash,
        params.userAgent,
      );
      if (!fromDevice) return none;
      candidates.push({
        source: 'device',
        partnerId: fromDevice.partnerId,
        linkId: fromDevice.linkId,
        outcome: 'won',
      });
      return {
        ...none,
        attributedPartnerId: fromDevice.partnerId,
        linkId: fromDevice.linkId,
        source: 'device' as const,
      };
    };

    // The server-minted click id outranks the cookie: same click, but this one
    // did not have to survive in the browser (#039).
    const fromClick = await this.checkClickForAttribution(params.clickId);
    if (fromClick.ok) {
      // The click id carries the link, so the account can be bound even when
      // the cookie that used to carry the code is long gone (#034, #039).
      if (params.buyerUserId) {
        void this.saveMemberAttribution(
          params.buyerUserId,
          fromClick.partnerId,
          fromClick.linkId,
        ).catch(() => undefined);
      }
      candidates.push({
        source: 'click',
        partnerId: fromClick.partnerId,
        linkId: fromClick.linkId,
        code: fromClick.linkCode,
        clickId: fromClick.clickId ?? null,
        clickedAt: fromClick.clickedAt
          ? new Date(fromClick.clickedAt).toISOString()
          : null,
        confirmed: fromClick.confirmed,
        botScore: fromClick.botScore,
        outcome: 'won',
      });
      return {
        // The code of the link the click was really on, not the one the
        // browser named (doitac-3010 #017).
        partnerLinkCode: fromClick.linkCode,
        attributedPartnerId: fromClick.partnerId,
        linkId: fromClick.linkId,
        source: 'click',
        clickedAt: fromClick.clickedAt ? new Date(fromClick.clickedAt) : null,
      };
    }
    if (fromClick.reason) {
      candidates.push({
        source: 'click',
        partnerId: fromClick.partnerId ?? null,
        linkId: fromClick.linkId ?? null,
        outcome: 'rejected',
        note: fromClick.reason,
      });
      await this.logAttributionRejection({
        reason: fromClick.reason,
        clickValue: params.clickId,
        linkCode: params.linkCode,
        linkId: fromClick.linkId,
        partnerId: fromClick.partnerId,
        buyerUserId: params.buyerUserId,
        ipHash: params.ipHash,
      });
    }

    if (!params.linkCode) return fromAccount();

    const parsed = params.clickedAt ? new Date(params.clickedAt) : null;
    const resolved = await this.resolveLinkForAttribution(
      params.linkCode,
      parsed && !Number.isNaN(parsed.getTime()) ? parsed : null,
    );
    if (!resolved) {
      candidates.push({
        source: 'cookie_code',
        partnerId: null,
        linkId: null,
        code: params.linkCode,
        outcome: 'rejected',
        note: 'code_not_attributable',
      });
      await this.logAttributionRejection({
        reason: 'code_not_attributable',
        linkCode: params.linkCode,
        buyerUserId: params.buyerUserId,
        ipHash: params.ipHash,
      });
      return fromAccount();
    }

    // A bare code and time are whatever the browser says (doitac-1410 #026):
    // they count only when this device really clicked that link.
    const partnerForWindow = await this.partnerRepository.findOne({
      where: { id: resolved.partnerId },
    });
    const since = this.attributionWindowStart(
      new Date(),
      partnerForWindow ? await this.attributionDaysFor(partnerForWindow) : 30,
    );
    if (
      !(await this.linkClickedFromDevice(
        resolved.linkId,
        params.ipHash,
        params.userAgent,
        since,
      ))
    ) {
      candidates.push({
        source: 'cookie_code',
        partnerId: resolved.partnerId,
        linkId: resolved.linkId,
        code: params.linkCode,
        outcome: 'rejected',
        note: 'no_click_from_device',
      });
      await this.logAttributionRejection({
        reason: 'no_click_from_device',
        linkCode: params.linkCode,
        linkId: resolved.linkId,
        partnerId: resolved.partnerId,
        buyerUserId: params.buyerUserId,
        ipHash: params.ipHash,
      });
      return fromAccount();
    }

    // Buying while signed in also binds the attribution to the account, so the
    // customer's next order from any device still finds it (#034).
    if (params.buyerUserId) {
      // Already checked against this device's own click above (#026).
      void this.saveMemberAttribution(
        params.buyerUserId,
        resolved.partnerId,
        resolved.linkId,
      ).catch(() => undefined);
    }

    candidates.push({
      source: 'cookie_code',
      partnerId: resolved.partnerId,
      linkId: resolved.linkId,
      code: params.linkCode,
      outcome: 'won',
    });
    return {
      partnerLinkCode: params.linkCode,
      attributedPartnerId: resolved.partnerId,
      linkId: resolved.linkId,
      source: 'cookie_code',
      clickedAt: null,
    };
  }

  /** Keep how an order's partner was chosen (doitac-3010 #022). Never blocks the order. */
  async saveAttributionTrace(
    orderId: number,
    trace?: AttributionTrace | null,
  ): Promise<void> {
    if (!trace) return;
    try {
      await this.dataSource.query(
        `INSERT INTO "order_attribution_trace" ("orderId", "rule", "candidates")
         VALUES ($1, $2, $3::jsonb)
         ON CONFLICT ("orderId") DO NOTHING`,
        [orderId, trace.rule, JSON.stringify(trace.candidates)],
      );
    } catch (err) {
      this.logger?.error(
        `Order ${orderId} attribution trace not stored: ${(err as Error).message}`,
      );
    }
  }

  /** The trace of {@link saveAttributionTrace}, or null for older orders. */
  async findAttributionTrace(
    orderId: number,
  ): Promise<AttributionTrace | null> {
    const [row] = (await this.dataSource.query(
      `SELECT "rule", "candidates" FROM "order_attribution_trace" WHERE "orderId" = $1`,
      [orderId],
    )) as { rule: AttributionRule; candidates: AttributionCandidate[] }[];
    return row ? { rule: row.rule, candidates: row.candidates ?? [] } : null;
  }

  /**
   * Remember which partner a signed-in customer arrived through (#034).
   *
   * A cookie only covers the device it was set on. Binding the attribution to
   * the account means somebody who opens the link on a laptop while signed in
   * and buys on their phone still earns the partner their commission. The
   * newest link wins, which is the rule #038 asks for.
   */
  async bindLinkToMember(
    userId: number,
    code: string,
    clickToken?: string | null,
  ): Promise<{ partnerId: number; linkId: number } | null> {
    // A link code is public — printed on every post — so binding by the code
    // alone let anyone pin any partner to an account. The click token from the
    // visitor's own signed cookie is required, and must be for this link
    // (doitac-1410 #026).
    if (!clickToken || !isClickToken(clickToken)) return null;
    const fromClick = await this.resolveClickForAttribution(clickToken);
    if (!fromClick) return null;
    const link = await this.linkRepository.findOne({
      where: { id: fromClick.linkId },
    });
    if (link?.code !== code) return null;
    await this.saveMemberAttribution(
      userId,
      fromClick.partnerId,
      fromClick.linkId,
    );
    return fromClick;
  }

  /**
   * One row per account, so writing it replaces whatever was there before —
   * that is both "the later link wins" (#038) and the fresh-click restart of
   * the window (#037).
   */
  private async saveMemberAttribution(
    userId: number,
    partnerId: number,
    linkId: number | null,
  ): Promise<void> {
    await this.memberAttributionRepository.save({
      userId,
      partnerId,
      linkId,
      attributedAt: new Date(),
    });
  }

  /**
   * The partner this customer's account is attributed to, if the visit is
   * still inside the attribution window (#034).
   */
  async resolveMemberAttribution(
    userId?: number | null,
  ): Promise<{ partnerId: number; linkId: number | null } | null> {
    if (!userId) return null;

    const row = await this.memberAttributionRepository.findOne({
      where: { userId },
    });
    if (!row) return null;

    // The partner may have been suspended since the click.
    const partner = await this.partnerRepository.findOne({
      where: { id: row.partnerId, status: PartnerStatusEnum.ACTIVE },
    });
    if (!partner || partner.partnerType !== PartnerTypeEnum.KOL) return null;

    const windowStart = this.attributionWindowStart(
      new Date(),
      await this.attributionDaysFor(partner),
    );
    if (new Date(row.attributedAt) < windowStart) return null;

    return { partnerId: row.partnerId, linkId: row.linkId };
  }

  /**
   * The partner behind a discount code the buyer typed in (#033).
   *
   * A code beats a link: the customer may have opened partner A's link days
   * ago, but typing partner B's code at checkout is a deliberate act, and the
   * brief gives the order to B. Only a code that belongs to a partner counts —
   * the house's own codes leave attribution alone.
   */
  async resolvePartnerForCoupon(code?: string | null): Promise<number | null> {
    if (!code?.trim()) return null;

    const coupon = await this.couponRepository.findOne({
      where: { code: code.trim().toUpperCase() },
    });

    if (!coupon?.partnerId) return null;
    if (coupon.isActive === false) return null;
    if (coupon.suspendedAt) return null;

    return coupon.partnerId;
  }

  async resolveLinkForAttribution(
    code: string,
    clickedAt?: Date | null,
  ): Promise<{ partnerId: number; linkId: number } | null> {
    const link = await this.linkRepository.findOne({
      where: { code: sameLinkCode(code), status: PartnerLinkStatusEnum.ACTIVE },
    });
    if (!link) return null;

    const partner = await this.partnerRepository.findOne({
      where: { id: link.partnerId, status: PartnerStatusEnum.ACTIVE },
    });
    if (!partner || partner.partnerType !== PartnerTypeEnum.KOL) return null;

    // The window belongs to the partner's tier, and every fresh click restarts
    // it — `visitedAt` below is the newest click we know of (#037).
    const windowStart = this.attributionWindowStart(
      new Date(),
      await this.attributionDaysFor(partner),
    );

    // A stamp from the future is a broken clock (or a hand-edited cookie), not
    // a fresh visit — treat it as no stamp at all and check the click log.
    const visitedAt =
      clickedAt && clickedAt.getTime() <= Date.now() ? clickedAt : null;

    if (visitedAt) {
      if (visitedAt < windowStart) return null;
    } else {
      const lastClick = await this.linkClickRepository.findOne({
        where: { linkId: link.id },
        order: { clickedAt: 'DESC' },
      });
      if (!lastClick || lastClick.clickedAt < windowStart) return null;
    }

    return { partnerId: partner.id, linkId: link.id };
  }

  /**
   * The partner behind a click id the checkout sent back (#039).
   *
   * This is the sturdiest of the three signals: the id was minted by the server
   * at the moment of the click, so the click's own timestamp is read from the
   * log rather than taken from the browser. Nothing here trusts a cookie, which
   * is the whole point — Safari and iOS throw the cookie away long before the
   * window is up.
   */
  async resolveClickForAttribution(
    clickId?: string | null,
  ): Promise<{ partnerId: number; linkId: number } | null> {
    const checked = await this.checkClickForAttribution(clickId);
    return checked.ok
      ? { partnerId: checked.partnerId, linkId: checked.linkId }
      : null;
  }

  /**
   * {@link resolveClickForAttribution}, saying why a click was turned down
   * (doitac-3010 #017, rule 1). Everything is read from the server's own
   * records: the HMAC is computed again, the click id looked up in the click
   * table, and the link, the partner and the click's time are the ones stored
   * there — whatever else the browser sent is ignored.
   */
  async checkClickForAttribution(clickId?: string | null): Promise<
    | {
        ok: true;
        partnerId: number;
        linkId: number;
        linkCode: string;
        clickId?: string;
        clickedAt?: Date;
        confirmed?: boolean;
        botScore?: number;
      }
    | {
        ok: false;
        reason: AttributionRejectReason | null;
        linkId?: number;
        partnerId?: number;
      }
  > {
    const raw = clickId?.trim();
    // Nothing sent is not a rejection — most orders come without a click.
    if (!raw) return { ok: false, reason: null };
    // Signed token, or a bare id from before tokens existed (doitac-1410 #026).
    const token = isClickToken(raw);
    const id = this.clickIdOf(raw);
    if (!id) {
      return {
        ok: false,
        reason: token ? 'forged_signature' : 'malformed_click',
      };
    }

    const click = await this.linkClickRepository.findOne({
      where: { clickId: id },
    });
    if (!click) return { ok: false, reason: 'unknown_click' };
    // A click handed out as a token can only be claimed with that token.
    if (click.signed && !token) {
      return { ok: false, reason: 'unsigned_claim', linkId: click.linkId };
    }

    const link = await this.linkRepository.findOne({
      where: { id: click.linkId, status: PartnerLinkStatusEnum.ACTIVE },
    });
    if (!link) {
      return { ok: false, reason: 'link_inactive', linkId: click.linkId };
    }

    const partner = await this.partnerRepository.findOne({
      where: { id: link.partnerId, status: PartnerStatusEnum.ACTIVE },
    });
    if (!partner || partner.partnerType !== PartnerTypeEnum.KOL) {
      return {
        ok: false,
        reason: 'partner_inactive',
        linkId: link.id,
        partnerId: link.partnerId,
      };
    }

    const windowStart = this.attributionWindowStart(
      new Date(),
      await this.attributionDaysFor(partner),
    );
    if (click.clickedAt < windowStart) {
      return {
        ok: false,
        reason: 'window_expired',
        linkId: link.id,
        partnerId: partner.id,
      };
    }

    return {
      ok: true,
      partnerId: partner.id,
      linkId: link.id,
      linkCode: link.code,
      clickId: id,
      clickedAt: click.clickedAt,
      confirmed: Boolean(click.confirmedAt),
      botScore: Number(click.botScore ?? 0),
    };
  }

  /**
   * Write down a turned-down attribution (doitac-3010 #017, rule 1). The order
   * still goes through, so the log line and this row are all that is left of
   * the attempt. Never at the cost of the order.
   */
  private async logAttributionRejection(row: {
    reason: AttributionRejectReason;
    clickValue?: string | null;
    linkCode?: string | null;
    linkId?: number | null;
    partnerId?: number | null;
    buyerUserId?: number | null;
    ipHash?: string | null;
  }): Promise<void> {
    const detail = ATTRIBUTION_REJECT_REASONS[row.reason];
    this.logger?.warn(
      `Partner attribution rejected (${row.reason}): ${detail}` +
        (row.linkId ? ` link=${row.linkId}` : '') +
        (row.linkCode ? ` code=${row.linkCode}` : ''),
    );
    try {
      await this.dataSource.query(
        `INSERT INTO "partner_attribution_rejection"
           ("reason", "detail", "clickValue", "linkCode", "linkId", "partnerId",
            "buyerUserId", "ipHash")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          row.reason,
          detail,
          row.clickValue?.trim().slice(0, 160) || null,
          row.linkCode?.trim().slice(0, 100) || null,
          row.linkId ?? null,
          row.partnerId ?? null,
          row.buyerUserId ?? null,
          row.ipHash?.trim().slice(0, 64) || null,
        ],
      );
    } catch (err) {
      this.logger?.error(
        `Attribution rejection not stored: ${(err as Error).message}`,
      );
    }
  }

  // ───────────────────────── Session journey (#040) ─────────────────────────

  /**
   * What a plausible buying session looks like (#040).
   *
   * A person compares a handful of plans before paying; they do not read twenty
   * of them in ten seconds, and they rarely pay for one they never opened. Both
   * numbers are deliberately generous — the point is to mark the obvious cases
   * for review, not to guess at borderline ones.
   */
  private static readonly SESSION_INHUMAN_PLAN_VIEWS = 12;
  private static readonly SESSION_INHUMAN_WINDOW_MS = 10_000;
  /** A visitor cannot file more than this in a day; past it, the rest is noise. */
  private static readonly SESSION_EVENTS_DAILY_CAP = 600;

  /**
   * Record the steps the tracking snippet reported (#040).
   *
   * Anonymous and unauthenticated by nature — it runs before anyone signs in —
   * so it takes only what it can use: a known step name, a visitor id, the
   * click the session came from, and a plan slug for a plan view. Anything else
   * in the payload is dropped rather than stored.
   */
  async recordSessionEvents(payload: {
    visitorId?: string | null;
    clickId?: string | null;
    ipHash?: string | null;
    events: { type?: string | null; ref?: string | null }[];
  }): Promise<{ recorded: number }> {
    const visitorId = payload.visitorId?.trim().slice(0, 64) || null;
    const clickId = this.clickIdOf(payload.clickId)?.slice(0, 64) || null;
    // Without one of these the rows could never be read back for a session.
    if (!visitorId && !clickId) return { recorded: 0 };

    const known = new Set<string>(Object.values(SessionEventTypeEnum));
    const events = (payload.events ?? [])
      .slice(0, 20)
      .filter((event): event is { type: string; ref?: string | null } =>
        Boolean(event?.type && known.has(event.type)),
      );
    if (!events.length) return { recorded: 0 };

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const alreadyToday = await this.sessionEventRepository.count({
      where: visitorId
        ? { visitorId, occurredAt: MoreThan(since) }
        : { clickId: clickId as string, occurredAt: MoreThan(since) },
    });
    const room = PartnersService.SESSION_EVENTS_DAILY_CAP - alreadyToday;
    if (room <= 0) return { recorded: 0 };

    const rows = events.slice(0, room).map((event) =>
      this.sessionEventRepository.create({
        visitorId,
        clickId,
        eventType: event.type as SessionEventTypeEnum,
        ref: event.ref?.trim().slice(0, 160) || null,
        ipHash: payload.ipHash?.trim().slice(0, 64) || null,
      }),
    );
    await this.sessionEventRepository.save(rows);

    return { recorded: rows.length };
  }

  /**
   * What this session's steps say about it (#040).
   *
   * Returns `null` when there is nothing to judge — no visitor id and no click
   * id, which is every order placed before the snippet had a chance to run.
   * A verdict is a mark for an admin, never a refusal.
   */
  async evaluateSessionShape(params: {
    visitorId?: string | null;
    clickId?: string | null;
  }): Promise<SessionShapeEnum | null> {
    const visitorId = params.visitorId?.trim() || null;
    const clickId = this.clickIdOf(params.clickId);
    if (!visitorId && !clickId) return null;

    // The session, not the lifetime: a day is far longer than any checkout.
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const events = await this.sessionEventRepository.find({
      where: visitorId
        ? { visitorId, occurredAt: MoreThan(since) }
        : { clickId: clickId as string, occurredAt: MoreThan(since) },
      order: { occurredAt: 'ASC' },
      take: 500,
    });

    // Nothing at all: either a scripted order, or a browser that blocked the
    // snippet. Both are worth a look and neither is worth refusing.
    if (!events.length) return SessionShapeEnum.NO_BROWSING;

    const planViews = events.filter(
      (event) => event.eventType === SessionEventTypeEnum.PLAN_VIEW,
    );
    for (
      let i = PartnersService.SESSION_INHUMAN_PLAN_VIEWS - 1;
      i < planViews.length;
      i += 1
    ) {
      const span =
        planViews[i].occurredAt.getTime() -
        planViews[
          i - (PartnersService.SESSION_INHUMAN_PLAN_VIEWS - 1)
        ].occurredAt.getTime();
      if (span <= PartnersService.SESSION_INHUMAN_WINDOW_MS) {
        return SessionShapeEnum.INHUMAN_SPEED;
      }
    }

    const looked = events.some(
      (event) =>
        event.eventType === SessionEventTypeEnum.PLAN_VIEW ||
        event.eventType === SessionEventTypeEnum.PLAN_LIST,
    );
    return looked ? SessionShapeEnum.NATURAL : SessionShapeEnum.NO_BROWSING;
  }

  /**
   * The partner behind the last click from this device (#039).
   *
   * The weakest of the signals and the last one consulted: it says only that
   * somebody on this network, in this browser, opened the partner's link inside
   * the window. That is still a great deal better than losing the attribution
   * because an in-app browser stripped the query string and iOS had already
   * dropped the cookie — and an order that reaches this path is marked as
   * coming from a shared origin anyway (#036).
   */
  async resolveDeviceForAttribution(
    ipHash?: string | null,
    userAgent?: string | null,
  ): Promise<{ partnerId: number; linkId: number } | null> {
    const deviceHash = partnerDeviceFingerprint(ipHash, userAgent);
    if (!deviceHash) return null;

    const click = await this.linkClickRepository.findOne({
      where: { deviceHash },
      order: { clickedAt: 'DESC' },
    });
    if (!click) return null;

    const link = await this.linkRepository.findOne({
      where: { id: click.linkId, status: PartnerLinkStatusEnum.ACTIVE },
    });
    if (!link) return null;

    const partner = await this.partnerRepository.findOne({
      where: { id: link.partnerId, status: PartnerStatusEnum.ACTIVE },
    });
    if (!partner || partner.partnerType !== PartnerTypeEnum.KOL) return null;

    const windowStart = this.attributionWindowStart(
      new Date(),
      await this.attributionDaysFor(partner),
    );
    if (click.clickedAt < windowStart) return null;

    return { partnerId: partner.id, linkId: link.id };
  }

  /**
   * Create a PENDING commission snapshot at order-creation time, mirroring
   * OrderReferralEntity's lifecycle. Called from OrdersService when an order
   * carries `attributedPartnerId`.
   *
   * A partner buying through their own link earns nothing (#095): the brief
   * asks for exactly this — "tránh trường hợp tạo xong link giới thiệu rồi tự
   * đặt hàng kiếm hoa hồng". Nothing stopped it before, so a partner could
   * discount every one of their own orders by their own commission rate.
   *
   * The order keeps its attribution: hiding it would make the partner's own
   * order list disagree with what they actually did. It is simply marked as
   * earning nothing, with the reason shown.
   */
  /**
   * Whether this order is the partner referring themselves (#041).
   *
   * Setting up a link and then buying through it is the oldest way to turn a
   * commission into a discount, and changing the email on the order is the
   * oldest way around a check on the account alone. So every detail the partner
   * registered with is compared: the account, the contact email and phone, the
   * tax code on the order's invoice, and — for somebody running a second
   * partner account — the bank account the commission would be paid into.
   *
   * Returns the detail that matched, or null. Never throws: a lookup that fails
   * must not stop an order, and the caller treats "no match" as "pay them".
   */
  async detectSelfReferral(
    partner: PartnerEntity,
    order: {
      orderId: number;
      buyerUserId?: number | null;
      /** Email and phone typed at checkout (doitac-1410 #027). */
      contactEmail?: string | null;
      contactPhone?: string | null;
    },
  ): Promise<CommissionRejectionReasonEnum | null> {
    if (partner.userId && partner.userId === order.buyerUserId) {
      return CommissionRejectionReasonEnum.SELF_ACCOUNT;
    }

    // doitac-1410 #027: the rule is EITHER the email OR the phone the partner
    // registered with — on the buyer's account or typed at checkout. Tax code
    // and bank account are no longer compared: in practice they matched
    // nothing a self-referral actually changes.
    try {
      const partnerUser = partner.userId
        ? await this.userRepository.findOne({ where: { id: partner.userId } })
        : null;
      const partnerEmails = [partner.contactEmail, partnerUser?.email];
      const partnerPhones = [partner.contactPhone, partnerUser?.phoneNumber];

      const buyer = order.buyerUserId
        ? await this.userRepository.findOne({
            where: { id: order.buyerUserId },
          })
        : null;
      const buyerEmails = [order.contactEmail, buyer?.email];
      const buyerPhones = [order.contactPhone, buyer?.phoneNumber];

      if (buyerEmails.some((b) => partnerEmails.some((p) => sameEmail(b, p)))) {
        return CommissionRejectionReasonEnum.SELF_EMAIL;
      }
      if (buyerPhones.some((b) => partnerPhones.some((p) => samePhone(b, p)))) {
        return CommissionRejectionReasonEnum.SELF_PHONE;
      }

      // A partner buying through a second partner account of their own.
      if (order.buyerUserId) {
        const buyerPartner = await this.partnerRepository.findOne({
          where: { userId: order.buyerUserId },
        });
        if (buyerPartner && buyerPartner.id !== partner.id) {
          if (
            partnerEmails.some((p) => sameEmail(buyerPartner.contactEmail, p))
          ) {
            return CommissionRejectionReasonEnum.SELF_EMAIL;
          }
          if (
            partnerPhones.some((p) => samePhone(buyerPartner.contactPhone, p))
          ) {
            return CommissionRejectionReasonEnum.SELF_PHONE;
          }
        }
      }
    } catch (error) {
      // Never at the cost of the order: an unreadable lookup means we simply
      // do not know, and not knowing is not a reason to withhold a commission.
      this.logger.warn(
        `Order ${order.orderId}: self-referral check failed — ${String(error)}`,
      );
    }

    return null;
  }

  /**
   * The discount an order took through the given partner's OWN code (#060), or
   * 0 when the code is the site's or another partner's.
   */
  private async ownCouponDiscount(
    partnerId: number,
    couponCode: string | null | undefined,
    discountVnd: number | null | undefined,
  ): Promise<number> {
    const code = couponCode?.trim();
    if (!code || !discountVnd || discountVnd <= 0) return 0;
    const coupon = await this.couponRepository.findOne({
      where: { code: code.toUpperCase() },
      withDeleted: true,
    });
    const sameCode =
      coupon ??
      (await this.couponRepository.findOne({
        where: { code },
        withDeleted: true,
      }));
    return sameCode && Number(sameCode.partnerId) === Number(partnerId)
      ? Number(discountVnd)
      : 0;
  }

  /**
   * The eSIM email a distribution partner's customer receives, built from the
   * stock template with sample eSIM details and the brand being edited
   * (doitac-3010 #004). The QR code carries the partner's logo the way the
   * real one does.
   */
  async brandEmailPreview(
    info: Record<string, unknown>,
  ): Promise<{ subject: string; html: string }> {
    const brand = readPartnerBrand(info);
    const logo = await fetchPartnerLogo(brand.logoUrl, {
      backendDomain: this.configService.get('app.backendDomain', {
        infer: true,
      }),
      s3Bucket: this.configService.get('file.awsDefaultS3Bucket', {
        infer: true,
      }),
      s3Region: this.configService.get('file.awsS3Region', { infer: true }),
    });
    const qr = await renderEsimQrCode(
      'LPA:1$smdp.example.com$K2-1ABCD-EFGH2IJ',
      undefined,
      logo,
    );
    return this.mailService.previewEsimPurchase(
      brand,
      `data:image/png;base64,${qr.toString('base64')}`,
    );
  }

  async createPendingCommissionForOrder(params: {
    orderId: number;
    partnerId: number;
    linkId: number | null;
    orderValueVnd: number;
    /** The account that placed the order, when there is one. */
    buyerUserId?: number | null;
    /** `TOPUP` orders earn no commission (#025). */
    orderType?: string | null;
    /** The discount code used on the order and what it took off (#060). */
    couponCode?: string | null;
    couponDiscountVnd?: number | null;
    /** Email and phone typed at checkout (doitac-1410 #027). */
    contactEmail?: string | null;
    contactPhone?: string | null;
    /**
     * Whether the order is already paid. An unpaid order's share is stored
     * UNPAID and counts nowhere until the payment lands (doitac-3010 #002).
     */
    paid?: boolean;
  }): Promise<OrderPartnerCommissionEntity | null> {
    const partner = await this.partnerRepository.findOne({
      where: { id: params.partnerId },
    });
    if (!partner) return null;

    // Topping up an existing eSIM earns nothing (#025): the partner brought
    // the customer once, and every later top-up of that same eSIM is not a new
    // referral.
    if (params.orderType === TOPUP_ORDER_TYPE) return null;

    // A partner buying through their own link, under any of the details they
    // registered with (#041, #095). Recorded rather than dropped, so the reason
    // is there when they ask why.
    const selfReferral = await this.detectSelfReferral(partner, {
      orderId: params.orderId,
      buyerUserId: params.buyerUserId,
      contactEmail: params.contactEmail ?? null,
      contactPhone: params.contactPhone ?? null,
    });
    if (selfReferral) {
      this.logger.warn(
        `Order ${params.orderId}: no commission for partner ${partner.id} — self-referral (${selfReferral}).`,
      );
      return this.commissionRepository.save(
        this.commissionRepository.create({
          orderId: params.orderId,
          partnerId: params.partnerId,
          linkId: params.linkId,
          commissionVnd: 0,
          tierSnapshot: partner.tierCode ?? null,
          // Unpaid: the verdict waits for the payment, so a self-referral
          // that never paid is not an order of the partner's either.
          status: params.paid
            ? OrderPartnerCommissionStatusEnum.REJECTED
            : OrderPartnerCommissionStatusEnum.UNPAID,
          rejectionReason: selfReferral,
        }),
      );
    }

    const tier = partner.tierCode
      ? await this.tierRepository.findOne({
          where: {
            partnerType: partner.partnerType,
            tierCode: partner.tierCode,
          },
        })
      : null;
    const commissionPercent = Number(tier?.commissionPercent ?? 0);
    if (commissionPercent <= 0) {
      // Approving a partner does not assign a tier, and the rate lives on the
      // tier — so an approved-but-untiered partner earns zero on every order
      // with nothing anywhere to say why (#095). At least leave a trace.
      this.logger.warn(
        `Order ${params.orderId}: partner ${partner.id} earns no commission ` +
          `(tier: ${partner.tierCode ?? 'none'}, rate: ${commissionPercent}%).`,
      );
      return null;
    }

    // The partner's OWN code is paid out of their commission (#060, test round
    // 4): only then does the discount come out of the budget.
    const ownCouponDiscountVnd = await this.ownCouponDiscount(
      params.partnerId,
      params.couponCode,
      params.couponDiscountVnd,
    );
    const { commissionVnd, effectivePercent } = partnerCommissionAmount({
      orderValueVnd: params.orderValueVnd,
      commissionPercent,
      ownCouponDiscountVnd,
    });
    if (commissionVnd <= 0) return null;

    return this.commissionRepository.save(
      this.commissionRepository.create({
        orderId: params.orderId,
        partnerId: params.partnerId,
        linkId: params.linkId,
        commissionVnd,
        tierSnapshot: partner.tierCode ?? null,
        // The rate as it stood when the order was placed (#042). Worked out
        // here and stored, so a later tier change — or an edit to the tier's
        // own percentage — cannot reach back and alter this order. With the
        // partner's own code it is the share they kept (#060).
        commissionPercentSnapshot: effectivePercent,
        status: params.paid
          ? OrderPartnerCommissionStatusEnum.PENDING
          : OrderPartnerCommissionStatusEnum.UNPAID,
      }),
    );
  }

  /**
   * Credit a PENDING commission to the partner's wallet (#019).
   *
   * Not at the moment of payment: an affiliate order stays "Chờ xác nhận" for
   * 24 hours from when it was placed, because that is the window in which a
   * customer cancels or asks for a refund. Crediting straight away meant a
   * partner could see the money, request a withdrawal, and only then have the
   * order fall over.
   *
   * Called both from the payment hook — which credits immediately when the
   * order is already older than the hold, e.g. a bank transfer that landed two
   * days later — and from the hourly sweep for everything else.
   */
  async creditCommissionForOrder(orderId: number): Promise<void> {
    const commission = await this.commissionRepository.findOne({
      where: { orderId },
    });
    if (!commission) return;

    const [order] = await this.dataSource.query(
      `SELECT "createdAt", status FROM "order" WHERE id = $1`,
      [orderId],
    );

    // The payment landed (doitac-3010 #002): the share starts to count — as
    // the 24h queue, or as the self-referral it was found to be.
    if (
      commission.status === OrderPartnerCommissionStatusEnum.UNPAID &&
      SETTLED_ORDER_STATUSES.has(String(order?.status ?? ''))
    ) {
      commission.status = commission.rejectionReason
        ? OrderPartnerCommissionStatusEnum.REJECTED
        : OrderPartnerCommissionStatusEnum.PENDING;
      await this.commissionRepository.save(commission);
    }
    if (commission.status !== OrderPartnerCommissionStatusEnum.PENDING) {
      return;
    }

    const placedAt = order?.createdAt ? new Date(order.createdAt) : null;
    if (
      placedAt &&
      Date.now() - placedAt.getTime() < COMMISSION_HOLD_HOURS * 3600_000
    ) {
      // Still inside the 24h window; the sweep will pick it up.
      return;
    }

    const transaction = await this.createWalletTransaction(
      commission.partnerId,
      PartnerWalletTransactionTypeEnum.COMMISSION_EARNED,
      Number(commission.commissionVnd),
      {
        orderId,
        sourceType: 'order_partner_commission',
        sourceId: String(commission.id),
        idempotencyKey: `partner_commission:${orderId}`,
        reason: 'Hoa hồng đơn hàng qua link tiếp thị',
      },
    );

    commission.status = OrderPartnerCommissionStatusEnum.CREDITED;
    commission.rewardTransactionId = transaction.id;
    await this.commissionRepository.save(commission);

    if (commission.linkId) {
      await this.linkRepository.increment(
        { id: commission.linkId },
        'conversionCount',
        1,
      );
      await this.linkRepository.increment(
        { id: commission.linkId },
        'totalCommissionVnd',
        Number(commission.commissionVnd),
      );
    }
  }

  /**
   * "Duyệt hoa hồng" (vande-1411 #048): credit a commission stuck at "chờ
   * duyệt" now, past the 24h hold and whatever kept the sweep from it.
   *
   * The row is claimed with one conditional UPDATE, so a second click (or a
   * second admin) finds nothing to claim; the wallet line is keyed on the
   * order too, as the sweep's is. If the wallet write fails the claim is
   * undone and nothing has moved.
   */
  async adminCreditCommission(
    commissionId: number,
    adminId: number,
  ): Promise<{ id: number; status: string; commissionVnd: number }> {
    const claimed: { id: number }[] = await this.dataSource.query(
      `UPDATE order_partner_commission
          SET status = $3, "decidedByAdminId" = $2, "decidedAt" = now()
        WHERE id = $1 AND status = $4
        RETURNING id`,
      [
        commissionId,
        adminId,
        OrderPartnerCommissionStatusEnum.CREDITED,
        OrderPartnerCommissionStatusEnum.PENDING,
      ],
    );
    const rows = Array.isArray(claimed?.[0]) ? claimed[0] : claimed;
    if (!rows?.length) {
      throw new BadRequestException(
        'Hoa hồng này không còn ở trạng thái chờ duyệt.',
      );
    }
    const commission = await this.commissionRepository.findOneOrFail({
      where: { id: commissionId },
    });
    try {
      const transaction = await this.createWalletTransaction(
        commission.partnerId,
        PartnerWalletTransactionTypeEnum.COMMISSION_EARNED,
        Number(commission.commissionVnd),
        {
          orderId: commission.orderId,
          sourceType: 'order_partner_commission',
          sourceId: String(commission.id),
          idempotencyKey: `partner_commission:${commission.orderId}`,
          reason: 'Hoa hồng đơn hàng qua link tiếp thị (admin duyệt)',
        },
      );
      commission.rewardTransactionId = transaction.id;
      await this.commissionRepository.save(commission);
    } catch (err) {
      await this.dataSource.query(
        `UPDATE order_partner_commission
            SET status = $2, "decidedByAdminId" = NULL, "decidedAt" = NULL
          WHERE id = $1`,
        [commissionId, OrderPartnerCommissionStatusEnum.PENDING],
      );
      throw err;
    }
    if (commission.linkId) {
      await this.linkRepository.increment(
        { id: commission.linkId },
        'conversionCount',
        1,
      );
      await this.linkRepository.increment(
        { id: commission.linkId },
        'totalCommissionVnd',
        Number(commission.commissionVnd),
      );
    }
    this.logger.log(
      `Admin ${adminId} credited commission ${commissionId} (order ${commission.orderId}, ${commission.commissionVnd}đ).`,
    );
    return {
      id: commission.id,
      status: OrderPartnerCommissionStatusEnum.CREDITED,
      commissionVnd: Number(commission.commissionVnd),
    };
  }

  /**
   * "Xoá hoa hồng" (vande-1411 #048): the order earns nothing — 0đ, "Bị loại
   * hoa hồng", and the partner reads "Admin từ chối chi trả hoa hồng". Only
   * one not yet in the wallet; what it was worth is kept for the record.
   */
  async adminRejectCommission(
    commissionId: number,
    adminId: number,
  ): Promise<{ id: number; status: string; commissionVnd: number }> {
    const claimed: { id: number; removed: string }[] =
      await this.dataSource.query(
        `UPDATE order_partner_commission
            SET "removedCommissionVnd" = "commissionVnd", "commissionVnd" = 0,
                status = $3, "rejectionReason" = $4,
                "decidedByAdminId" = $2, "decidedAt" = now()
          WHERE id = $1 AND status IN ($5, $6)
          RETURNING id, "removedCommissionVnd" AS removed`,
        [
          commissionId,
          adminId,
          OrderPartnerCommissionStatusEnum.REJECTED,
          CommissionRejectionReasonEnum.ADMIN_REJECTED,
          OrderPartnerCommissionStatusEnum.PENDING,
          OrderPartnerCommissionStatusEnum.UNPAID,
        ],
      );
    const rows = Array.isArray(claimed?.[0]) ? claimed[0] : claimed;
    if (!rows?.length) {
      throw new BadRequestException(
        'Chỉ xoá được hoa hồng chưa cộng vào ví (đang chờ duyệt).',
      );
    }
    this.logger.log(
      `Admin ${adminId} removed commission ${commissionId} (was ${rows[0].removed}đ).`,
    );
    return {
      id: commissionId,
      status: OrderPartnerCommissionStatusEnum.REJECTED,
      commissionVnd: 0,
    };
  }

  /**
   * Take a commission back when its order dies (#007).
   *
   * PENDING commission → REVERSED, nothing moved yet. A commission already
   * CREDITED, on a fully refunded or cancelled order, is clawed back with a
   * negative wallet transaction — and the wallet is allowed to go below zero
   * on purpose: if the partner has already withdrawn the money, the debt has
   * to sit there and be netted off the next period's commission, which is
   * exactly what the brief asks for. Withdrawals are blocked meanwhile because
   * the available balance floors at zero.
   *
   * Partial refunds are left CREDITED for manual review — proportional
   * reversal is #018; log instead of silently mis-crediting.
   */
  async reverseCommissionForOrder(
    orderId: number,
    opts: { fullRefund?: boolean; cancelled?: boolean } = {},
  ): Promise<void> {
    const commission = await this.commissionRepository.findOne({
      where: { orderId },
    });
    if (!commission) return;

    if (commission.status === OrderPartnerCommissionStatusEnum.PENDING) {
      commission.status = OrderPartnerCommissionStatusEnum.REVERSED;
      await this.commissionRepository.save(commission);
      return;
    }

    if (
      commission.status === OrderPartnerCommissionStatusEnum.CREDITED &&
      (opts.fullRefund || opts.cancelled)
    ) {
      const transaction = await this.createWalletTransaction(
        commission.partnerId,
        PartnerWalletTransactionTypeEnum.COMMISSION_REVERSED,
        -Number(commission.commissionVnd),
        {
          orderId,
          sourceType: 'order_partner_commission_reversal',
          sourceId: String(commission.id),
          idempotencyKey: `partner_commission_reversal:${orderId}`,
          reason: opts.cancelled
            ? 'Hoàn hoa hồng do đơn hàng bị hủy'
            : 'Hoàn hoa hồng do đơn hàng được hoàn tiền toàn phần',
        },
      );
      commission.status = OrderPartnerCommissionStatusEnum.REVERSED;
      commission.reversedTransactionId = transaction.id;
      await this.commissionRepository.save(commission);

      // The link's running totals were raised when this commission was
      // credited; leaving them alone would show a partner commission on a link
      // that no longer earned it (#016).
      if (commission.linkId) {
        await this.linkRepository.decrement(
          { id: commission.linkId },
          'conversionCount',
          1,
        );
        await this.linkRepository.decrement(
          { id: commission.linkId },
          'totalCommissionVnd',
          Number(commission.commissionVnd),
        );
      }
    } else if (
      commission.status === OrderPartnerCommissionStatusEnum.CREDITED
    ) {
      this.logger.warn(
        `reverseCommissionForOrder: partial refund on order ${orderId} reached the full-reversal path — commission ${commission.id} left CREDITED. Use adjustCommissionForPartialRefund.`,
      );
    }
  }

  /**
   * Take back the share of a commission that belongs to refunded products
   * (#018).
   *
   * An affiliate order carries several eSIMs; refunding one of them used to
   * leave the whole commission standing, so the partner kept earning on a
   * product the customer no longer has. The share is proportional to the money
   * actually refunded, and `reversedCommissionVnd` records what has already
   * been taken so a second refund on the same order charges only the
   * difference rather than the whole share again.
   *
   * `commissionVnd` itself is reduced, which is what keeps every total that
   * sums it — the dashboard, the link's running totals, the payout ledger —
   * correct without each of them having to know about refunds.
   */
  async adjustCommissionForPartialRefund(params: {
    orderId: number;
    refundedAmountVnd: number;
    orderValueVnd: number;
  }): Promise<void> {
    const { orderId, refundedAmountVnd, orderValueVnd } = params;
    if (orderValueVnd <= 0 || refundedAmountVnd <= 0) return;

    const commission = await this.commissionRepository.findOne({
      where: { orderId },
    });
    if (
      !commission ||
      commission.status === OrderPartnerCommissionStatusEnum.REVERSED
    ) {
      return;
    }

    const alreadyReversed = Number(commission.reversedCommissionVnd ?? 0);
    const earned = Number(commission.commissionVnd) + alreadyReversed;
    const target = Math.min(
      earned,
      Math.round((earned * refundedAmountVnd) / orderValueVnd),
    );
    const delta = target - alreadyReversed;
    if (delta <= 0) return;

    if (commission.status === OrderPartnerCommissionStatusEnum.CREDITED) {
      // The money is in the partner's wallet, so it has to come back out —
      // into a negative balance if they have already withdrawn it (#007).
      await this.createWalletTransaction(
        commission.partnerId,
        PartnerWalletTransactionTypeEnum.COMMISSION_REVERSED,
        -delta,
        {
          orderId,
          sourceType: 'order_partner_commission_partial_reversal',
          sourceId: String(commission.id),
          idempotencyKey: `partner_commission_partial_reversal:${orderId}:${target}`,
          reason: 'Điều chỉnh hoa hồng do hoàn tiền một phần đơn hàng',
        },
      );

      if (commission.linkId) {
        await this.linkRepository.decrement(
          { id: commission.linkId },
          'totalCommissionVnd',
          delta,
        );
      }
    }

    commission.commissionVnd = earned - target;
    commission.reversedCommissionVnd = target;
    if (commission.commissionVnd <= 0) {
      commission.status = OrderPartnerCommissionStatusEnum.REVERSED;
      // A fully refunded order stops counting as a conversion for the link.
      if (
        commission.linkId &&
        commission.status === OrderPartnerCommissionStatusEnum.REVERSED
      ) {
        await this.linkRepository.decrement(
          { id: commission.linkId },
          'conversionCount',
          1,
        );
      }
    }
    await this.commissionRepository.save(commission);
  }

  // ───────────────────────── Internal helpers ─────────────────────────

  private async getOrCreateWallet(
    partnerId: number,
  ): Promise<PartnerWalletEntity> {
    return this.dataSource.transaction((manager) =>
      this.getOrCreateWalletWithManager(partnerId, manager),
    );
  }

  private async getOrCreateWalletWithManager(
    partnerId: number,
    manager: EntityManager,
  ): Promise<PartnerWalletEntity> {
    const walletRepo = manager.getRepository(PartnerWalletEntity);
    let wallet = await walletRepo.findOne({ where: { partnerId } });
    if (!wallet) {
      wallet = await walletRepo.save(
        walletRepo.create({
          partnerId,
          balanceVnd: 0,
          status: PartnerWalletStatusEnum.ACTIVE,
        }),
      );
    }
    return wallet;
  }

  private async createWalletTransaction(
    partnerId: number,
    type: PartnerWalletTransactionTypeEnum,
    amountVnd: number,
    input: WalletTransactionInput,
  ): Promise<PartnerWalletTransactionEntity> {
    return this.dataSource.transaction((manager) =>
      this.createWalletTransactionWithManager(
        partnerId,
        type,
        amountVnd,
        input,
        manager,
      ),
    );
  }

  private async createWalletTransactionWithManager(
    partnerId: number,
    type: PartnerWalletTransactionTypeEnum,
    amountVnd: number,
    input: WalletTransactionInput,
    manager: EntityManager,
  ): Promise<PartnerWalletTransactionEntity> {
    const amount = Math.round(Number(amountVnd));
    if (amount === 0) {
      throw new BadRequestException(
        'Partner wallet transaction amount cannot be 0',
      );
    }

    const transactionRepo = manager.getRepository(
      PartnerWalletTransactionEntity,
    );
    if (input.idempotencyKey) {
      const existing = await transactionRepo.findOne({
        where: { idempotencyKey: input.idempotencyKey },
      });
      if (existing) return existing;
    }

    const wallet = await this.getOrCreateWalletWithManager(partnerId, manager);
    const balanceAfterVnd = Number(wallet.balanceVnd) + amount;
    wallet.balanceVnd = balanceAfterVnd;
    await manager.getRepository(PartnerWalletEntity).save(wallet);

    return transactionRepo.save(
      transactionRepo.create({
        walletId: wallet.id,
        partnerId,
        type,
        amountVnd: amount,
        balanceAfterVnd,
        sourceType: input.sourceType ?? null,
        sourceId: input.sourceId ?? null,
        orderId: input.orderId ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        reason: input.reason ?? null,
        metadata: input.metadata ?? null,
        createdByAdminId: input.createdByAdminId ?? null,
      }),
    );
  }

  private generateLinkCode(): string {
    return Math.random().toString(36).slice(2, 10).toUpperCase();
  }
}

/** The partner type an application runs as (#053, test round 4). */
export function partnerTypeFor(dto: PartnerApplyDto): PartnerTypeEnum {
  if (dto.requestedType === 'kol') return PartnerTypeEnum.KOL;
  if (dto.requestedType === 'distribution' || dto.requestedType === 'api') {
    return PartnerTypeEnum.DISTRIBUTION;
  }
  return dto.partnerType;
}
