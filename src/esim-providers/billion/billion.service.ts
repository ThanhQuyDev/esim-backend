import { webhookMayUpdateEsim } from '../../webhooks/webhook-esim-guard';
import { planPurchaseKind } from '../../plans/plan-purchase-kind';
import { Inject, Injectable, Logger, forwardRef } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { firstValueFrom } from 'rxjs';
import * as crypto from 'crypto';
import { AllConfigType } from '../../config/config.type';
import { PlansService } from '../../plans/plans.service';
import { ExchangeRateService } from '../../plans/exchange-rate.service';
import { billionDailyReset } from '../../plans/plan-daily-reset';
import { DestinationsService } from '../../destinations/destinations.service';
import { RegionsService } from '../../regions/regions.service';
import { ProviderSyncLogsService } from '../../provider-sync-logs/provider-sync-logs.service';
import { OrderItemsService } from '../../order-items/order-items.service';
import { EsimsService } from '../../esims/esims.service';
import { MailService } from '../../mail/mail.service';
import { UsersService } from '../../users/users.service';
import { OrdersService } from '../../orders/orders.service';
import {
  BillionAfterSaleInfo,
  BillionAccelerationDayType,
  BillionAccelerationInfo,
  BillionAccelerationSku,
  BillionApiResponse,
  BillionCreateOrderResult,
  BillionPrice,
  BillionProduct,
  BillionProfileStatus,
  BillionQrNotification,
  BillionRechargeSeries,
  BillionUsageResult,
} from './billion-api.types';
import {
  BillionPlanVariant,
  billionPlanVariants,
  billionRechargeVariants,
  billionRegionName,
  isRawBillionRegionName,
  billionActivationUntil,
  billionApnTakesVas,
  isBillionRechargeableEsim,
  parseBillionPlanId,
} from './billion-catalogue';
import {
  exitIpFromName,
  networkSpeed,
  slugify,
  uniqueOperators,
} from '../catalogue-naming';

const PROVIDER = 'billion';

/**
 * BILLION product `type` codes that represent an eSIM (the only kinds we sync).
 * 230 = eSIM, 3105 = eSIM + self-selected plan, 3106 = eSIM + fixed plan.
 */
const ESIM_TYPES = new Set(['230', '3105', '3106']);

/**
 * A recharge ("gói cước để topup") product: not one of the eSIM types and no
 * "eSIM" in its name (doitac-1410 #064). It cannot be bought on its own — it
 * only adds data to an eSIM that F052 says may take it.
 */
export function isBillionRechargeProduct(product: {
  type: string;
  name: string;
}): boolean {
  return !ESIM_TYPES.has(product.type) && !/esim/i.test(product.name ?? '');
}

/** One topup an eSIM may take, priced in USD (doitac-1410 #064). */
export interface BillionTopupOffer extends BillionPlanVariant {
  costUsd: number;
}

/** The recharge catalogue changes rarely; one fetch serves an hour. */
const RECHARGE_CATALOGUE_TTL_MS = 60 * 60 * 1000;

/**
 * BILLION quotes in Hong Kong dollars (HKD).
 *
 * F003 carries no currency field at all — `{skuId, price:[{copies, days,
 * settlementPrice, retailPrice}]}` — so the currency cannot be read from the
 * API. It was assumed to be USD, then (2026-10-03) guessed to be yuan from a
 * price comparison with other suppliers. The account owner, who sees the
 * prices in the Billion portal, confirmed HKD in test round 4 (#002), and HKD
 * fits that comparison just as well (Korea 1GB/day, 1 day: 4.00 HKD ≈ 0.51 USD,
 * esimaccess 0.83 USD).
 *
 * Converted with the live rate; HKD is pegged, so the fallback barely matters.
 */
const BILLION_PRICE_CURRENCY = 'HKD';

/**
 * BILLION recharge (topup) tradeType. Per API docs §3.7 "创建充值订单 / Create
 * recharge order" — F007 adds a data plan to one or more existing eSIM ICCIDs.
 * Confirmed against the official spec PDF (2026-08): request keys on an
 * `iccid[]` + `skuId`, not on the original F040 orderId.
 */
const BILLION_TOPUP_TRADE_TYPE = 'F007';

/**
 * BILLION query-recharge-commodities tradeType. Per API docs §3.28
 * "查询eSIM充值商品 / Query eSIM recharge commodities" — F052 returns the skuIds
 * that a given ICCID is eligible to recharge with.
 */
const BILLION_RECHARGE_COMMODITIES_TRADE_TYPE = 'F052';

/** Query / create an acceleration package (加速包) order (vande #081). */
const BILLION_ACCELERATION_QUERY_TRADE_TYPE = 'F015';
const BILLION_ACCELERATION_ORDER_TRADE_TYPE = 'F016';

/** F017 after-sale reasons: 20 = no reason given, 29 = eSIM not downloaded. */
export type BillionAfterSaleReason = '20' | '29';

/**
 * The eSIM's number from N009, the only Billion notice or query that carries
 * one. Billion can send it empty: that says nothing, so it neither wipes a
 * number already known nor reads as one (vande-0411 #033).
 */
export function billionPhoneNumber(
  msisdn: string | null | undefined,
  known?: string | null,
): string | null {
  return msisdn?.trim() || known?.trim() || null;
}

/**
 * The topup and add-on twins of a Billion plan read the same, which is hard to
 * follow in one list (vande-0411 #040). "Addon" goes on the one that really
 * takes add-ons; a plan outside Billion's APN list takes neither and stays as
 * it is.
 */
export function billionPlanName(
  name: string,
  plan: {
    topUp: boolean;
    accelerationSupport: number | null;
    apn: string | null;
  },
): string {
  return planPurchaseKind({ provider: PROVIDER, ...plan }) === 'addon'
    ? `${name} Addon`
    : name;
}

@Injectable()
export class BillionService {
  private readonly logger = new Logger(BillionService.name);

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService<AllConfigType>,
    private readonly plansService: PlansService,
    private readonly destinationsService: DestinationsService,
    private readonly regionsService: RegionsService,
    private readonly providerSyncLogsService: ProviderSyncLogsService,
    private readonly orderItemsService: OrderItemsService,
    @Inject(forwardRef(() => EsimsService))
    private readonly esimsService: EsimsService,
    private readonly mailService: MailService,
    private readonly usersService: UsersService,
    @Inject(forwardRef(() => OrdersService))
    private readonly ordersService: OrdersService,
    /** HKD→USD for the catalogue — Billion quotes Hong Kong dollars. */
    private readonly exchangeRateService: ExchangeRateService,
  ) {}

  private rechargeCatalogue: {
    at: number;
    bySku: Map<string, { product: BillionProduct; price?: BillionPrice }>;
  } | null = null;

  // ─── Auth / transport ──────────────────────────────────────────────────────

  private get channelId(): string {
    return this.configService.getOrThrow('billion.channelId', { infer: true });
  }

  private get appSecret(): string {
    return this.configService.getOrThrow('billion.appSecret', { infer: true });
  }

  private get baseUrl(): string {
    return this.configService.getOrThrow('billion.baseUrl', { infer: true });
  }

  /** The address put on F040 orders — our mailbox, not the customer's. */
  get orderEmail(): string {
    return this.configService.getOrThrow('billion.orderEmail', { infer: true });
  }

  /**
   * Communication timestamp in the format BILLION expects: `YYYY-MM-DD hh:mm:ss`
   * in UTC+8 (docs §2.1.2 — time is standardised to UTC/GMT+08:00).
   */
  private tradeTime(): string {
    const utc8 = new Date(Date.now() + 8 * 60 * 60 * 1000);
    return utc8.toISOString().replace('T', ' ').slice(0, 19);
  }

  /**
   * Single-endpoint call. Builds the `{ tradeType, tradeTime, tradeData }`
   * envelope, signs it, POSTs it, and returns `tradeData`.
   *
   * Signature (docs §2.1.1): `x-sign-value = md5(appSecret + <exact json body>)`.
   * The body string must be signed and sent verbatim — we serialise once and
   * reuse the same string for both, so a re-serialisation can't change the sign.
   *
   * Throws when `tradeCode !== '1000'`.
   */
  private async invoke<T>(tradeType: string, tradeData: unknown): Promise<T> {
    const bodyString = JSON.stringify({
      tradeType,
      tradeTime: this.tradeTime(),
      tradeData,
    });

    const signValue = crypto
      .createHash('md5')
      .update(this.appSecret + bodyString)
      .digest('hex');

    const { data } = await firstValueFrom(
      this.httpService.post<BillionApiResponse<T>>(this.baseUrl, bodyString, {
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          'x-channel-id': this.channelId,
          'x-sign-method': 'md5',
          'x-sign-value': signValue,
        },
      }),
    );

    if (data.tradeCode !== '1000') {
      throw new Error(
        `BILLION ${tradeType} error: ${data.tradeCode} - ${data.tradeMsg}`,
      );
    }
    return data.tradeData as T;
  }

  // ─── Catalogue sync ──────────────────────────────────────────────────────

  async syncPlans(): Promise<void> {
    this.logger.log('Starting billion plan sync...');
    const syncStartedAt = new Date();

    const syncLog = await this.providerSyncLogsService.create({
      provider: PROVIDER,
      syncType: 'plans',
      status: 'started',
      startedAt: new Date(),
    });

    try {
      // F002 has products but no prices; F003 has prices keyed by skuId. Fetch
      // both and merge — a product without a price row is skipped.
      const [products, prices, carrierFees] = await Promise.all([
        this.invoke<BillionProduct[]>('F002', {
          salesMethod: '1',
          language: '2',
        }),
        this.invoke<BillionPrice[]>('F003', { salesMethod: '1' }),
        this.getCarrierFees(),
      ]);

      const priceBySku = new Map<string, BillionPrice>();
      for (const p of prices ?? []) priceBySku.set(p.skuId, p);

      // Rechargeable eSIMs too (vande #004): ~9,600 plans the catalogue sold
      // apart from the 3105/3106 ones, often cheaper for the same allowance.
      const esimProducts = (products ?? []).filter(
        (p) => ESIM_TYPES.has(p.type) || isBillionRechargeableEsim(p),
      );

      let itemsSynced = 0;
      for (const product of esimProducts) {
        try {
          let carrierFee: number | undefined;
          if (isBillionRechargeableEsim(product)) {
            carrierFee = carrierFees.get(
              String(product.rechargeableProductSeriesId ?? ''),
            );
            if (carrierFee == null) {
              // Without its carrier price the eSIM would be sold at a loss.
              this.logger.warn(
                `Skipping billion sku ${product.skuId} (${product.name}): no carrier fee for series ${product.rechargeableProductSeriesId}`,
              );
              continue;
            }
          }
          const variants = billionPlanVariants(
            product,
            priceBySku.get(product.skuId),
            carrierFee,
          );
          if (variants.length === 0) {
            this.logger.warn(
              `Skipping billion sku ${product.skuId} (${product.name}): no price`,
            );
            continue;
          }
          await this.processPlan(product, variants);
          itemsSynced += variants.length;
        } catch (error: any) {
          this.logger.error(
            `Failed to process billion plan ${product.skuId} (${product.name}): ${error.message}`,
            error.stack,
          );
          await this.providerSyncLogsService.update(syncLog.id, {
            status: 'failed',
            itemsSynced,
            errorMessage: `Plan ${product.skuId}: ${error.message}`,
            completedAt: new Date(),
          });
          throw error;
        }
      }

      await this.providerSyncLogsService.update(syncLog.id, {
        status: 'completed',
        itemsSynced,
        completedAt: new Date(),
      });

      await this.plansService.deactivateStaleProviderPlans(
        PROVIDER,
        syncStartedAt,
      );
      // The first syncs stored each "+eSIM Carrier" sku as ONE 1-day row with
      // the raw name, the wrong type and the raw price. The per-duration rows
      // replaced them, but the old ones lingered (inactive) in the CMS list
      // and read as a second, broken kind of product (#002, test round 4).
      const removed = await this.plansService.softDeleteSupersededProviderPlans(
        PROVIDER,
        syncStartedAt,
      );
      if (removed > 0) {
        this.logger.log(`Removed ${removed} superseded billion plan rows`);
      }

      this.logger.log(
        `Billion plan sync completed. ${itemsSynced} plans synced from ${esimProducts.length} eSIM products.`,
      );
    } catch (error: any) {
      await this.providerSyncLogsService.update(syncLog.id, {
        status: 'failed',
        errorMessage: error.message,
        completedAt: new Date(),
      });
      this.logger.error(`Billion plan sync failed: ${error.message}`);
    }
  }

  private async processPlan(
    product: BillionProduct,
    variants: BillionPlanVariant[],
  ): Promise<void> {
    const codes = (product.country ?? [])
      .map((c) => (c.mcc ?? '').trim())
      .filter(Boolean);
    let destinationId: number | null = null;
    let region: { id: number; slug: string } | null = null;

    if (codes.length > 1) {
      region = await this.resolveRegion(product, codes);
    } else if (codes[0]) {
      destinationId = (await this.resolveDestinationByCode(codes[0])).id;
    } else {
      // A global product carries no country list. Resolving that empty string
      // used to create one nameless destination that every such plan hung off;
      // leave them unattached instead until the CMS gives them a home.
      this.logger.warn(
        `Billion product ${product.skuId} (${product.name}) has no country code — plan left without a destination`,
      );
    }

    // Lấy tỷ giá MỘT lần cho cả lượt đồng bộ: service có cache 1 giờ, nhưng
    // đọc một lần ở đây làm rõ rằng mọi gói trong cùng lượt dùng chung một tỷ
    // giá — không có chuyện nửa danh mục quy đổi theo tỷ giá khác nửa còn lại.
    const hkdToUsd = await this.exchangeRateService.getHkdToUsdRate();
    this.logger.debug(
      `Billion pricing: 1 ${BILLION_PRICE_CURRENCY} = ${hkdToUsd.toFixed(5)} USD`,
    );

    for (const variant of variants) {
      await this.upsertPlan(product, variant, destinationId, region, hkdToUsd);
    }
  }

  private async resolveDestinationByCode(code: string) {
    const existing = await this.destinationsService.findByCountryCode(code);
    if (existing) return existing;

    const displayName = code;
    const byName = await this.destinationsService.findByName(displayName);
    if (byName) return byName;

    const slug = this.toSlug(displayName);
    try {
      return await this.destinationsService.create({
        name: displayName,
        slug,
        countryCode: code,
        isActive: true,
      });
    } catch {
      const bySlug = await this.destinationsService.findBySlug(slug);
      if (bySlug) return bySlug;
      throw new Error(`Failed to resolve destination for code ${code}`);
    }
  }

  private async resolveRegion(product: BillionProduct, codes: string[]) {
    // Stable identity key so the CMS can rename without detaching plans.
    const externalCode = `billion-${codes
      .map((c) => c.toLowerCase())
      .join('-')}`;
    const existing = await this.regionsService.findByExternalCode(externalCode);

    const name = billionRegionName(product);
    let region: { id: number; slug: string };
    if (existing) {
      region = existing;
      // Regions the first syncs created were named after whichever product
      // came first ("Global 67-3GB/day,128kbps-eSIM Carrier of 90 days") and
      // slugged after every country code (#003). Fix those; a name or slug the
      // CMS set is left alone.
      const patch: { name?: string; slug?: string } = {};
      if (name && isRawBillionRegionName(existing.name)) patch.name = name;
      if (existing.slug === externalCode) {
        patch.slug = await this.uniqueRegionSlug(
          slugify(patch.name ?? existing.name),
          existing.id,
        );
      }
      if (patch.name || patch.slug) {
        await this.regionsService.update(existing.id, patch);
        region = { id: existing.id, slug: patch.slug ?? existing.slug };
      }
    } else {
      try {
        region = await this.regionsService.create({
          name,
          slug: await this.uniqueRegionSlug(slugify(name), null),
          externalCode,
          isActive: true,
        });
      } catch {
        const retry =
          await this.regionsService.findByExternalCode(externalCode);
        if (retry) {
          region = retry;
        } else {
          throw new Error(`Failed to create or find region ${externalCode}`);
        }
      }
    }

    for (const code of codes) {
      const dest = await this.resolveDestinationByCode(code);
      await this.destinationsService.addRegion(dest.id, region.id);
    }

    return region;
  }

  /** A region slug no other region holds: `base`, `base-bl`, `base-bl-2`… */
  private async uniqueRegionSlug(
    base: string,
    regionId: number | null,
  ): Promise<string> {
    const root = base || 'region';
    for (let i = 0; i < 50; i++) {
      const slug = i === 0 ? root : i === 1 ? `${root}-bl` : `${root}-bl-${i}`;
      const owner = await this.regionsService.findBySlug(slug);
      if (!owner || owner.id === regionId) return slug;
    }
    return `${root}-bl-${Date.now().toString(36)}`;
  }

  private async upsertPlan(
    product: BillionProduct,
    variant: BillionPlanVariant,
    destinationId: number | null,
    region: { id: number; slug: string } | null,
    /** Bao nhiêu USD cho một HKD, lấy một lần cho cả lượt đồng bộ. */
    hkdToUsd: number,
  ) {
    const { type, dataMb, durationDays: days } = variant;

    const codes = (product.country ?? [])
      .map((c) => (c.mcc ?? '').trim())
      .filter(Boolean);
    // A global product carries no country list, so the slug falls back to the
    // skuId. `plan.countryCode` cannot: it is varchar(10), and writing the
    // 16-char skuId there aborted the whole catalogue sync partway through.
    const locationCode = codes[0] || product.skuId;
    const mccCode = codes[0] && codes[0].length <= 10 ? codes[0] : null;
    const regionId = region?.id ?? null;
    const throttleKbps = parseFloat(product.limitFlowSpeed ?? '') || 0;
    // A regional plan is slugged after its region, not after every country
    // code it covers (#003).
    const baseSlug = this.buildPlanSlug(
      region ? region.slug : locationCode,
      dataMb,
      days,
      type,
      throttleKbps,
    );
    // Matched by the supplier's plan id, so a slug format change renames the
    // row instead of creating a duplicate next to it.
    // The slug only finds this same sku: a rechargeable eSIM shares its slug
    // with the ordinary plan of the same allowance, and taking that row
    // overwrote the ordinary plan (vande #004).
    const bySlug = await this.plansService.findBySlug(baseSlug);
    const sameSku = (id: string | null | undefined) => {
      if (!id) return false;
      const a = parseBillionPlanId(id);
      const b = parseBillionPlanId(variant.providerPlanId);
      return a.skuId === b.skuId && a.rechargeable === b.rechargeable;
    };
    const existing =
      (await this.plansService.findByProviderPlanId(
        PROVIDER,
        variant.providerPlanId,
      )) ??
      (bySlug?.provider === PROVIDER && sameSku(bySlug.providerPlanId)
        ? bySlug
        : null);
    const slug = await this.plansService.uniqueSyncedPlanSlug(
      baseSlug,
      PROVIDER,
      variant.providerPlanId,
    );

    // `variant.cost` là settlementPrice của F003, tính bằng HKD — xem
    // BILLION_PRICE_CURRENCY. Làm tròn tới cent để không lưu một cái đuôi thập
    // phân vô nghĩa sinh ra từ tỷ giá.
    const costPrice = Math.round(variant.cost * hkdToUsd * 100) / 100;
    // BILLION's own retail price, same currency, for the struck-out price
    // (vande-2011 #012, 23/11); none (0) when F003 gives none (vande-0612 #002).
    const retailPrice =
      variant.retail != null
        ? Math.round(variant.retail * hkdToUsd * 100) / 100
        : 0;

    const apn = product.apn || product.country?.[0]?.apn || null;
    // Carriers sit in each country's `operatorInfo`, not in `operator` —
    // reading the latter left every Billion plan without carriers (#003).
    const carriers = (product.country ?? []).flatMap((c) => [
      c.operator,
      ...(c.operatorInfo ?? []).map((o) => o.operator),
    ]);
    const generations = (product.country ?? []).flatMap((c) =>
      (c.operatorInfo ?? []).map((o) => o.network),
    );

    const accelerationSupport = /^[0-3]$/.test(
      String(product.accelerationSupport ?? ''),
    )
      ? Number(product.accelerationSupport)
      : null;
    // A rechargeable eSIM takes topups later (F052 + F007, vande #004), on the
    // APNs Billion lists for them (Bundle Add-on Instructions, 04/11).
    const topUp = isBillionRechargeableEsim(product) && billionApnTakesVas(apn);

    const planData = {
      provider: PROVIDER,
      providerPlanId: variant.providerPlanId,
      name: billionPlanName(variant.name, {
        topUp,
        accelerationSupport,
        apn,
      }),
      countryCode: destinationId ? mccCode : null,
      destinationId,
      regionId,
      durationDays: days,
      dataMb,
      costPrice,
      price: costPrice,
      retailPrice,
      currency: 'USD',
      sms: null,
      call: null,
      type,
      topUp,
      // Whether data can be bought on top later (F015/F016, vande #081).
      accelerationSupport,
      slug,
      speed: networkSpeed(generations),
      operatorName: uniqueOperators(carriers),
      fupSpeed: variant.fupSpeed,
      isAbleMultidate: false,
      isKyc: false,
      apn,
      // Billion states the exit IP in the name only ("China-SGIP-1GB", #081).
      ipExport: exitIpFromName(variant.name),
      // The product's own "activate before" date, when it states one (#047).
      activationValidUntil: billionActivationUntil(
        product.validityPeriod,
        product.timeZone,
      ),
      // "Natural Day" plans reset at midnight in `timeZone`, others every 24h
      // (vande #033).
      ...billionDailyReset(product),
      hotSpot: product.hotspotSupport === '1',
      hotSpotAllow: this.formatHotSpotAllow(type, dataMb),
      lastSyncedAt: new Date(),
      isActive: true,
    };

    // Priced as it is written, never left at cost mid-sync (vande #078).
    return this.plansService.saveSyncedPlan(existing?.id, planData);
  }

  private formatHotSpotAllow(type: string, dataMb: number): string | null {
    if (type === 'unlimited' || type === 'unlimited-reduce') return null;
    if (!dataMb || dataMb <= 0) return null;
    if (dataMb < 1024) return `${dataMb}MB`;
    const gb = dataMb / 1024;
    if (Number.isInteger(gb)) return `${gb}GB`;
    return `${Math.round(gb * 10) / 10}GB`;
  }

  private buildPlanSlug(
    locationCode: string,
    dataMb: number,
    days: number,
    type: string,
    throttleKbps = 0,
  ): string {
    const code = locationCode.toLowerCase().replace(/[^a-z0-9-]/g, '');
    const size = (mb: number) => (mb >= 1024 ? `${mb / 1024}gb` : `${mb}mb`);
    const perDay = type === 'fixed' ? '' : 'day';
    const dataLabel = dataMb > 0 ? `-${size(dataMb)}${perDay}` : '';
    // Daily skus of one country differ by their after-quota speed too.
    const throttleLabel =
      type !== 'fixed' && throttleKbps > 0 ? `-${throttleKbps}kbps` : '';
    return `${code}${dataLabel}${throttleLabel}-${days}days-${type}-bl`;
  }

  private toSlug(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .trim();
  }

  // ─── Orders / provisioning ───────────────────────────────────────────────

  /**
   * Create an eSIM order (F040). Returns the BILLION main `orderId`, which the
   * caller stores as the order-item `orderRequestId` for later lookup /
   * cancellation and to match incoming N009 webhooks.
   */

  async submitOrder(params: {
    channelOrderId: string;
    email: string;
    totalAmount?: number;
    subOrderList: Array<{
      channelSubOrderId: string;
      deviceSkuId: string;
      planSkuCopies?: number;
      number: number;
      /** A rechargeable-eSIM plan (vande #004). */
      rechargeable?: boolean;
    }>;
  }): Promise<BillionCreateOrderResult> {
    this.logger.log(
      `Submitting BILLION order: channelOrderId=${params.channelOrderId}, items=${params.subOrderList.length}`,
    );

    const result = await this.invoke<BillionCreateOrderResult>('F040', {
      channelOrderId: params.channelOrderId,
      email: params.email,
      totalAmount:
        params.totalAmount != null ? String(params.totalAmount) : undefined,
      orderCreateTime: this.tradeTime(),
      subOrderList: params.subOrderList.map((s) => ({
        channelSubOrderId: s.channelSubOrderId,
        deviceSkuId: s.deviceSkuId,
        planSkuCopies: String(s.planSkuCopies ?? 1),
        number: String(s.number),
        // "复充eSIM": Billion puts the plan on its series' eSIM carrier.
        ...(s.rechargeable ? { rechargeableESIM: '1' } : {}),
      })),
    });

    this.logger.log(`BILLION order created: orderId=${result.orderId}`);
    return result;
  }

  /** Query ESIM profile status (F042) for one iccid. */
  async getProfileStatus(iccid: string): Promise<BillionProfileStatus[]> {
    return this.invoke<BillionProfileStatus[]>('F042', { iccid });
  }

  /** Query data-plan usage (F046) by orderId (+ iccid required by the API). */
  async getUsage(orderId: string, iccid: string): Promise<BillionUsageResult> {
    return this.invoke<BillionUsageResult>('F046', {
      orderId,
      iccid,
      language: '2',
    });
  }

  /**
   * Cancel an order (F008). Throws BILLION's reason when it refuses, so a refund
   * can tell the admin the supplier did not cancel (v3 #002) — it used to be
   * swallowed and the refund always looked complete on our side.
   *
   * Only for an order Billion has not shipped: once the eSIMs are out it
   * answers "1018 - The order has been shipped" and the refund is an
   * after-sale request instead (F017, vande #004).
   */
  async cancelOrder(orderId: string): Promise<void> {
    try {
      await this.invoke('F008', { orderId });
      this.logger.log(`BILLION order cancelled: orderId=${orderId}`);
    } catch (err) {
      this.logger.error(
        `BILLION cancel failed (orderId=${orderId}): ${(err as Error).message}`,
      );
      throw err;
    }
  }

  // ─── After-sale (refund of delivered eSIMs, vande #004) ───────────────────

  /**
   * Ask Billion to take eSIMs back and refund them (F017 售后申请). Billion
   * reviews the request (N004) and then refunds (N005); F020 reads where it
   * stands. One request per sub-order, i.e. per order line.
   *
   * eSIM orders must say: flow given back (`unSubscribeFlow` 1), received
   * (`receivingState` 1), no card to return (`returnCardOrNot` 0). The refund
   * is automatic (`refundType` 0), so no amount is sent.
   *
   * @returns Billion's after-sale number.
   */
  async requestAfterSale(params: {
    channelOrderId: string;
    channelSubOrderId: string;
    iccids: string[];
    /** 20 = no reason given, 29 = eSIM never downloaded. */
    reason: BillionAfterSaleReason;
    comment?: string;
  }): Promise<string> {
    const result = await this.invoke<{ afterSaleId: string }>('F017', {
      channelOrderId: params.channelOrderId,
      channelSubOrderId: params.channelSubOrderId,
      reason: params.reason,
      iccid: params.iccids,
      unSubscribeFlow: '1',
      receivingState: '1',
      returnCardOrNot: '0',
      refundType: '0',
      ...(params.comment ? { comment: params.comment.slice(0, 200) } : {}),
    });
    if (!result?.afterSaleId) {
      throw new Error('BILLION F017 returned no afterSaleId');
    }
    this.logger.log(
      `BILLION after-sale ${result.afterSaleId} requested for ${params.iccids.join(', ')}`,
    );
    return result.afterSaleId;
  }

  /** Where an after-sale request stands (F020). */
  async getAfterSale(afterSaleId: string): Promise<BillionAfterSaleInfo> {
    return this.invoke<BillionAfterSaleInfo>('F020', { afterSaleId });
  }

  /**
   * The after-sale reason for an eSIM: 29 ("eSIM not downloaded") while F042
   * has never seen it downloaded, else 20 ("no reason"). 20 when F042 cannot
   * be read — it fits every case, 29 only tells Billion more.
   */
  async afterSaleReason(iccid: string): Promise<BillionAfterSaleReason> {
    try {
      const history = await this.getProfileStatus(iccid);
      const downloaded = (history ?? []).some((h) => Number(h.status) >= 1);
      return downloaded ? '20' : '29';
    } catch (err) {
      this.logger.warn(
        `BILLION F042 for ${iccid} failed, after-sale reason 20: ${(err as Error).message}`,
      );
      return '20';
    }
  }

  // ─── Topup / recharge an existing eSIM ─────────────────────────────────────

  /**
   * Carrier fee of each recharge series (F060), keyed by series id. Empty
   * when F060 fails: rechargeable eSIMs are then left out of that sync rather
   * than priced without their carrier.
   */
  private async getCarrierFees(): Promise<Map<string, number>> {
    try {
      const series = await this.invoke<BillionRechargeSeries[]>('F060', {});
      const fees = new Map<string, number>();
      for (const s of series ?? []) {
        const fee = Number(s.carrierFee);
        if (Number.isFinite(fee)) fees.set(String(s.rechargeSeriesId), fee);
      }
      return fees;
    } catch (err) {
      this.logger.error(
        `BILLION F060 failed, rechargeable eSIMs skipped: ${(err as Error).message}`,
      );
      return new Map();
    }
  }

  /**
   * List the recharge products (skuIds) an existing eSIM is eligible for
   * (F052 — Query eSIM recharge commodities, docs §3.28). Returns the raw
   * skuId list; the caller matches these against our `plan` catalogue.
   */
  async listRechargeSkuIds(iccid: string): Promise<string[]> {
    const result = await this.invoke<
      { skuId: string[] }[] | { skuId: string[] }
    >(BILLION_RECHARGE_COMMODITIES_TRADE_TYPE, { iccid });

    // Docs show two response shapes for tradeData: an object `{ skuId: [...] }`
    // and an array `[{ skuId: [...] }]`. Normalise both to a flat string[].
    if (Array.isArray(result)) {
      return result.flatMap((r) => r?.skuId ?? []);
    }
    return result?.skuId ?? [];
  }

  /**
   * The recharge products of the catalogue — F002 + F003 like the eSIM sync,
   * keeping only what is not an eSIM (doitac-1410 #064). Cached for an hour.
   */
  private async getRechargeCatalogue(): Promise<
    Map<string, { product: BillionProduct; price?: BillionPrice }>
  > {
    const cached = this.rechargeCatalogue;
    if (cached && Date.now() - cached.at < RECHARGE_CATALOGUE_TTL_MS) {
      return cached.bySku;
    }
    const [products, prices] = await Promise.all([
      this.invoke<BillionProduct[]>('F002', {
        salesMethod: '1',
        language: '2',
      }),
      this.invoke<BillionPrice[]>('F003', { salesMethod: '1' }),
    ]);
    const priceBySku = new Map<string, BillionPrice>();
    for (const p of prices ?? []) priceBySku.set(p.skuId, p);
    const bySku = new Map<
      string,
      { product: BillionProduct; price?: BillionPrice }
    >();
    for (const product of products ?? []) {
      if (!isBillionRechargeProduct(product)) continue;
      bySku.set(product.skuId, {
        product,
        price: priceBySku.get(product.skuId),
      });
    }
    this.rechargeCatalogue = { at: Date.now(), bySku };
    return bySku;
  }

  /**
   * The topups this eSIM can actually take (doitac-1410 #064).
   *
   * Not every Billion eSIM can be recharged, and the ones that can only take
   * their own recharge products: F052 names those skuIds for the ICCID, and
   * the recharge catalogue gives each its data, days and price. An eSIM F052
   * names nothing for gets no topup at all — never an eSIM product, which
   * would be a new eSIM, not more data.
   */
  async listTopupOffers(iccid: string): Promise<BillionTopupOffer[]> {
    const skuIds = await this.listRechargeSkuIds(iccid);
    if (skuIds.length === 0) return [];
    const catalogue = await this.getRechargeCatalogue();
    const hkdToUsd = await this.exchangeRateService.getHkdToUsdRate();
    const offers: BillionTopupOffer[] = [];
    for (const skuId of new Set(skuIds)) {
      const entry = catalogue.get(skuId);
      if (!entry) {
        this.logger.warn(
          `Billion recharge sku ${skuId} for ${iccid} is not in the recharge catalogue`,
        );
        continue;
      }
      for (const variant of billionRechargeVariants(
        entry.product,
        entry.price,
      )) {
        offers.push({
          ...variant,
          costUsd: Math.round(variant.cost * hkdToUsd * 10000) / 10000,
        });
      }
    }
    return offers;
  }

  /**
   * Recharge an existing BILLION eSIM with a new data plan (topup).
   *
   * Uses F007 (创建充值订单 / Create recharge order, docs §3.7). A recharge is
   * keyed directly on the ICCID(s) being topped up plus the plan `skuId` — it
   * does NOT reference the original F040 order. Goes through the same signed
   * `invoke()` envelope as every other operation.
   *
   * @param params.channelOrderId  Our unique main-order reference for this recharge.
   * @param params.channelSubOrderId  Our unique sub-order reference.
   * @param params.iccid    ICCID of the SIM to recharge.
   * @param params.skuId    providerPlanId (skuId) of the topup plan.
   * @param params.copies   Number of plan copies (defaults to 1).
   * @param params.totalAmount  Optional order total (informational).
   */
  async submitTopup(params: {
    channelOrderId: string;
    channelSubOrderId: string;
    iccid: string;
    skuId: string;
    copies?: number;
    totalAmount?: number;
  }): Promise<BillionCreateOrderResult> {
    this.logger.log(
      `Submitting BILLION topup (F007): channelOrderId=${params.channelOrderId}, iccid=${params.iccid}, skuId=${params.skuId}`,
    );

    const result = await this.invoke<BillionCreateOrderResult>(
      BILLION_TOPUP_TRADE_TYPE,
      {
        channelOrderId: params.channelOrderId,
        totalAmount:
          params.totalAmount != null ? String(params.totalAmount) : undefined,
        orderCreateTime: this.tradeTime(),
        subOrderList: [
          {
            channelSubOrderId: params.channelSubOrderId,
            iccid: [params.iccid],
            skuId: params.skuId,
            copies: String(params.copies ?? 1),
          },
        ],
      },
    );

    this.logger.log(`BILLION topup submitted: orderId=${result.orderId}`);
    return result;
  }

  /**
   * Acceleration packages this eSIM can buy on top (F015, vande #081) — read
   * only. `orderId` is Billion's F040 order the eSIM came from. Billion only
   * answers once the eSIM is activated.
   */
  /** HKD to USD, the currency Billion quotes in (vande #081). */
  hkdToUsdRate(): Promise<number> {
    return this.exchangeRateService.getHkdToUsdRate();
  }

  async listAccelerationOffers(params: {
    orderId: string;
    iccid: string;
    dayType: BillionAccelerationDayType;
  }): Promise<BillionAccelerationSku[]> {
    const result = await this.invoke<
      BillionAccelerationInfo[] | BillionAccelerationInfo
    >(BILLION_ACCELERATION_QUERY_TRADE_TYPE, [
      {
        orderId: params.orderId,
        iccid: params.iccid,
        dayType: params.dayType,
        language: '2',
      },
    ]);
    const rows = Array.isArray(result) ? result : result ? [result] : [];
    return rows.flatMap((row) => row.accelerationSkuList ?? []);
  }

  /**
   * Buy an acceleration package for an activated eSIM (F016, vande #081).
   * `copies`: 1 for a one-day boost (dayType 0); for an upgrade (1) or extra
   * data (2), the days left on the original plan — "original days − days used
   * + 1" in Billion's words.
   */
  async submitAcceleration(params: {
    originalOrderId: string;
    originalSkuId: string;
    channelOrderId: string;
    channelSubOrderId: string;
    iccid: string;
    skuId: string;
    copies: number;
    settlementPrice: string;
    dayType: BillionAccelerationDayType;
  }): Promise<BillionCreateOrderResult> {
    this.logger.log(
      `Submitting BILLION acceleration (F016): channelOrderId=${params.channelOrderId}, iccid=${params.iccid}, skuId=${params.skuId}, dayType=${params.dayType}, copies=${params.copies}`,
    );
    const result = await this.invoke<BillionCreateOrderResult>(
      BILLION_ACCELERATION_ORDER_TRADE_TYPE,
      {
        originalOrderId: params.originalOrderId,
        originalSaleGoodsId: params.originalSkuId,
        channelOrderId: params.channelOrderId,
        orderCreateTime: this.tradeTime(),
        comment: '',
        dayType: params.dayType,
        subOrderList: [
          {
            channelSubOrderId: params.channelSubOrderId,
            iccid: params.iccid,
            skuId: params.skuId,
            copies: String(params.copies),
            settlementPrice: params.settlementPrice,
          },
        ],
      },
    );
    this.logger.log(
      `BILLION acceleration submitted: orderId=${result.orderId}`,
    );
    return result;
  }

  // ─── Provisioning (async webhook N009 + status poll fallback) ──────────────

  /**
   * Log a reminder that we're awaiting N009 webhooks for these orderIds.
   *
   * NOTE: unlike MicroEsim, BILLION exposes no query that returns the eSIM
   * QR/LPA — F042 only returns profile status and F046 only usage, and both
   * require an iccid we don't have until N009 arrives (docs FAQ §8–9). So the
   * eSIM can only be provisioned from the N009 webhook. BILLION retries N009 up
   * to 3 times; if all fail the eSIM must be retrieved from their sales
   * platform manually. This method only records the wait.
   */
  scheduleCallbackAfterSubmit(orderIds: string[]): void {
    const ids = orderIds.filter(Boolean);
    if (ids.length === 0) return;
    this.logger.log(
      `[Billion] Awaiting N009 QR webhook for orderId(s): ${ids.join(', ')}`,
    );
  }

  /**
   * Cron visibility: surface BILLION order items still pending an N009 webhook
   * so a lost notification is noticeable in logs. We cannot self-provision (see
   * scheduleCallbackAfterSubmit), so this only warns.
   */
  @Cron('0 */5 * * * *')
  async pollPendingCallbacks(): Promise<void> {
    try {
      const pendingItems =
        await this.orderItemsService.findPendingByProvider(PROVIDER);
      const orderIds = [
        ...new Set(
          pendingItems
            .map((item) => item.orderRequestId)
            .filter((id): id is string => id != null),
        ),
      ];
      if (orderIds.length === 0) return;
      this.logger.warn(
        `[Billion Poll] ${orderIds.length} order(s) still awaiting N009 QR webhook: ${orderIds.join(', ')}`,
      );
    } catch (err) {
      this.logger.error(
        `[Billion Poll] pollPendingCallbacks failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Handle an N009 (ESIM QR Code) webhook. Provisions every eSIM in the
   * notification. Idempotent on iccid — safe to run on BILLION's retries.
   */
  async handleCallback(payload: BillionQrNotification): Promise<void> {
    const orderId = payload?.orderId;
    const subOrders = payload?.subOrderList ?? [];
    if (!orderId || subOrders.length === 0) {
      this.logger.warn('[Billion] N009 callback missing orderId/subOrderList');
      return;
    }

    const orderItems =
      await this.orderItemsService.findByOrderRequestId(orderId);
    if (orderItems.length === 0) {
      this.logger.warn(`[Billion] No order item found for orderId=${orderId}`);
      return;
    }

    // All order items sharing a BILLION orderId belong to the same order.
    const orderItem = orderItems[0];
    const order = await this.ordersService.findById(orderItem.orderId);
    const userId = order?.userId ?? null;
    const plan = await this.plansService.findById(orderItem.planId);

    let anyCreated = false;
    for (const sub of subOrders) {
      if (!sub.iccid) continue;

      const lpa = sub.qrCodeContent ?? null;
      const smdpAddress = lpa ? this.extractSmdpFromLpa(lpa) : null;
      const activationCode = lpa
        ? this.extractActivationCodeFromLpa(lpa)
        : null;
      const apn = sub.apn ?? plan?.apn ?? null;

      let dataTotal: string | null = null;
      if (plan?.dataMb != null && plan.dataMb > 0) {
        dataTotal =
          plan.dataMb >= 1024 ? `${plan.dataMb / 1024}GB` : `${plan.dataMb}MB`;
      }

      const existing = await this.esimsService.findByIccid(sub.iccid);
      if (
        existing &&
        !webhookMayUpdateEsim(
          existing,
          orderItems.map((item) => Number(item.id)),
          PROVIDER,
        )
      ) {
        this.logger.warn(
          `[Billion] N009 iccid=${sub.iccid} belongs to another order, ignored (orderId=${orderId})`,
        );
        continue;
      }
      if (existing) {
        await this.esimsService.update(existing.id, {
          smdpAddress: smdpAddress ?? existing.smdpAddress ?? undefined,
          activationCode:
            activationCode ?? existing.activationCode ?? undefined,
          lpa: lpa ?? existing.lpa ?? undefined,
          apnValue: apn ?? existing.apnValue ?? undefined,
          phoneNumber:
            billionPhoneNumber(sub.msisdn, existing.phoneNumber) ?? undefined,
          status: 'available',
          userId: userId ?? existing.userId ?? undefined,
          orderItemId: orderItem.id,
          planId: orderItem.planId,
          esimTranNo: sub.iccid,
          provider: PROVIDER,
          dataTotal: dataTotal ?? existing.dataTotal ?? undefined,
        });
        continue;
      }

      await this.esimsService.create({
        iccid: sub.iccid,
        smdpAddress,
        activationCode,
        lpa,
        qrcode: null,
        apnValue: apn,
        phoneNumber: billionPhoneNumber(sub.msisdn),
        status: 'available',
        userId,
        orderItemId: orderItem.id,
        planId: orderItem.planId,
        esimTranNo: sub.iccid,
        provider: PROVIDER,
        dataUsed: '0',
        dataTotal,
      });
      anyCreated = true;
      this.logger.log(
        `[Billion] eSIM created: iccid=${sub.iccid}, orderId=${orderId}`,
      );
    }

    for (const item of orderItems) {
      await this.orderItemsService.update(item.id, {
        status: 'completed',
        providerOrderId: orderId,
        providerOrderCode: orderId,
      });
    }

    if (anyCreated) {
      // The customer knows the order by our number; BILLION's orderId in the
      // email read as an unrelated order (v3 #002).
      await this.sendPurchaseEmails(
        userId,
        orderItems.map((i) => i.id),
        order?.orderNumber ?? orderId,
      );
    }
  }

  /** Send the eSIM purchase email for the given order items. Best-effort. */
  private async sendPurchaseEmails(
    userId: number | null,
    orderItemIds: number[],
    orderNumber: string,
  ): Promise<void> {
    if (!userId || orderItemIds.length === 0) return;
    try {
      const user = await this.usersService.findById(userId);
      if (!user?.email) return;

      for (const orderItemId of orderItemIds) {
        const esims = await this.esimsService.findByOrderItemIds([orderItemId]);
        for (const esim of esims) {
          const plan = esim.planId
            ? await this.plansService.findById(esim.planId)
            : null;
          await this.mailService.sendEsimPurchase({
            to: user.email,
            esimId: esim.id,
            qrAccessToken: esim.qrAccessToken ?? null,
            iccid: esim.iccid,
            activationCode: esim.activationCode ?? '',
            lpa: esim.lpa ?? '',
            smdpAddress: esim.smdpAddress ?? '',
            apn: plan?.apn ?? '',
            phoneNumber: esim.phoneNumber ?? null,
            planName: plan?.standardName || plan?.name || '',
            callMinutes: plan?.call ?? null,
            smsCount: plan?.sms ?? null,
            planData: plan ?? null,
            orderNumber,
          });
        }
      }
    } catch (err) {
      this.logger.error(
        `[Billion] Failed to send purchase email: ${(err as Error).message}`,
      );
    }
  }

  /** LPA format: `LPA:1$<smdpAddress>$<activationCode>`. */
  private extractSmdpFromLpa(lpa: string): string | null {
    const parts = lpa.split('$');
    return parts.length >= 2 && parts[1] ? parts[1] : null;
  }

  private extractActivationCodeFromLpa(lpa: string): string | null {
    const idx = lpa.lastIndexOf('$');
    return idx >= 0 && idx < lpa.length - 1 ? lpa.substring(idx + 1) : null;
  }
}
