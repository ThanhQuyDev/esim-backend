import {
  BadRequestException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { AllConfigType } from '../config/config.type';
import { esimLifecycleSql } from '../esims/esim-lifecycle';
import { EsimsService } from '../esims/esims.service';
import { PartnerPurchaseService } from '../partner-purchase/partner-purchase.service';
import { PartnerWalletTransactionTypeEnum } from '../partners/partners.enum';
import { PartnersService } from '../partners/partners.service';
import { planNameWithDaysSql } from '../plans/standard-plan-name';
import { PartnerApiError } from './partner-api-error';
import { PartnerApiEventsService } from './partner-api-events.service';
import {
  apiPlan,
  decodeCursor,
  encodeCursor,
  installLinks,
  isUnlimitedType,
  lpaOf,
  pageLimit,
  standardPlanNames,
  parseDate,
  parseDateEnd,
} from './partner-api.mappers';
import { PartnerApiCaller, apiOrderStatus } from './partner-api.types';

const PURCHASE = PartnerWalletTransactionTypeEnum.ORDER_PURCHASE;
const REVERSAL = PartnerWalletTransactionTypeEnum.ORDER_PURCHASE_REVERSAL;

export type OrderInput = {
  items: { planId: number; quantity: number; days?: number }[];
  recipientEmail?: string;
  externalRef?: string;
};

export type ListQuery = Record<string, string | undefined>;

/**
 * The partner API's live side: the same wallet, prices and orders as the
 * partner portal, through the portal's own services wherever money moves, so
 * a price or a refusal can never differ between the two.
 */
@Injectable()
export class PartnerApiService {
  private readonly logger = new Logger(PartnerApiService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly partnersService: PartnersService,
    private readonly purchaseService: PartnerPurchaseService,
    private readonly esimsService: EsimsService,
    private readonly events: PartnerApiEventsService,
    private readonly config: ConfigService<AllConfigType>,
  ) {}

  // ---------------------------------------------------------------- account

  async balance(caller: PartnerApiCaller) {
    const w = await this.partnersService.getWalletSummaryForPartner(
      caller.partnerId,
    );
    const [wallet] = await this.dataSource.query(
      `SELECT status FROM partner_wallet WHERE "partnerId" = $1`,
      [caller.partnerId],
    );
    return {
      currency: 'VND',
      balanceVnd: Number(w.balanceVnd),
      availableVnd: Number(w.availableBalanceVnd),
      locked: wallet ? wallet.status !== 'active' : false,
      creditLimit: w.creditLimit ?? null,
      mode: caller.mode,
    };
  }

  async account(caller: PartnerApiCaller) {
    const [p] = await this.dataSource.query(
      `SELECT id, "partnerType", status, "tierCode", "contactEmail",
              COALESCE(NULLIF("companyName", ''), "contactName") AS name
         FROM partner WHERE id = $1`,
      [caller.partnerId],
    );
    return {
      partnerId: Number(p.id),
      name: p.name,
      email: p.contactEmail,
      status: p.status,
      tier: p.tierCode ?? null,
      mode: caller.mode,
      apiKeyId: caller.keyId,
      wallet: await this.balance(caller),
    };
  }

  async walletTransactions(caller: PartnerApiCaller, q: ListQuery) {
    const limit = pageLimit(q.limit, 200, 50);
    const before = decodeCursor(q.cursor);
    const from = parseDate(q.from, 'from');
    const to = parseDateEnd(q.to, 'to');
    const rows = await this.dataSource.query(
      `SELECT t.id, t.type, t."amountVnd", t."balanceAfterVnd", t.reason,
              t."createdAt", o."orderNumber"
         FROM partner_wallet_transaction t
         LEFT JOIN "order" o ON o.id = t."orderId"
        WHERE t."partnerId" = $1
          AND ($2::bigint IS NULL OR t.id < $2)
          AND ($3::timestamptz IS NULL OR t."createdAt" >= $3)
          AND ($4::timestamptz IS NULL OR t."createdAt" < $4)
          AND ($5::text IS NULL OR t.type = $5)
        ORDER BY t.id DESC
        LIMIT $6`,
      [caller.partnerId, before, from, to, q.type || null, limit + 1],
    );
    return this.page(rows, limit, (r) => ({
      id: Number(r.id),
      type: r.type,
      amountVnd: Number(r.amountVnd),
      balanceAfterVnd: Number(r.balanceAfterVnd),
      description: r.reason ?? null,
      orderNumber: r.orderNumber ?? null,
      createdAt: r.createdAt,
    }));
  }

  // ---------------------------------------------------------------- catalogue

  async destinations() {
    const list = await this.partnersService.getCatalogueLocations();
    return {
      data: list.map((l) => ({
        id: l.value,
        type: l.value.startsWith('r:') ? 'region' : 'country',
        name: l.label.replace(/^Khu vực:\s*/, ''),
        keywords: l.keywords,
      })),
    };
  }

  async listPlans(caller: PartnerApiCaller, q: ListQuery) {
    const flag = (v?: string) =>
      v === 'true' ? true : v === 'false' ? false : undefined;
    const num = (v?: string) => (v && Number(v) > 0 ? Number(v) : undefined);
    const limit = pageLimit(q.limit, 500, 100);
    const page = num(q.page) ?? 1;
    const result = await this.partnersService.getPurchaseCatalogue(
      caller.partnerId,
      {
        search: q.search,
        location: q.destination,
        duration: num(q.days),
        data: q.data,
        type: q.planType,
        topUp: flag(q.supportsTopup),
        hasCallSms: flag(q.hasCallSms),
        tiktokAi: flag(q.tiktokAndAi),
        page,
        limit,
      },
    );
    return {
      data: result.plans.map(apiPlan),
      pagination: {
        page,
        limit,
        total: result.totalCount,
        hasMore: page * limit < result.totalCount,
      },
    };
  }

  async getPlan(caller: PartnerApiCaller, idOrCode: string) {
    const byId = /^\d+$/.test(idOrCode);
    const [row] = await this.dataSource.query(
      `SELECT id, slug FROM plan
        WHERE ${byId ? 'id = $1::int' : 'slug = $1'}
          AND "isActive" AND "deletedAt" IS NULL
          AND NOT COALESCE("isDomesticEsim", false)`,
      [byId ? Number(idOrCode) : idOrCode],
    );
    if (!row)
      throw this.notFound(
        'plan_not_found',
        'Không tìm thấy gói này hoặc gói đã ngừng bán.',
      );
    const result = await this.partnersService.getPurchaseCatalogue(
      caller.partnerId,
      { search: row.slug, limit: 50 },
    );
    const plan = result.plans.find((p) => p.id === Number(row.id));
    if (!plan)
      throw this.notFound(
        'plan_not_found',
        'Không tìm thấy gói này hoặc gói đã ngừng bán.',
      );
    return apiPlan(plan);
  }

  async quote(caller: PartnerApiCaller, items: OrderInput['items']) {
    const q = await this.partnersService.quoteCart(
      caller.partnerId,
      items.map((i) => ({
        planId: i.planId,
        quantity: i.quantity,
        periodNum: i.days ?? null,
      })),
    );
    const names = await standardPlanNames(
      this.dataSource,
      q.lines.map((l) => l.planId),
    );
    return {
      currency: 'VND',
      items: q.lines.map((l) => ({
        planId: l.planId,
        planName: names.get(l.planId) ?? l.name,
        days: l.periodNum,
        quantity: l.quantity,
        unitPriceVnd: l.unitPriceVnd,
        totalVnd: l.totalVnd,
        error: l.rejection,
      })),
      esimCount: q.esimCount,
      totalVnd: q.totalVnd,
      balanceVnd: q.balanceVnd,
      canOrder: !q.rejection,
      error: q.rejection,
    };
  }

  // ---------------------------------------------------------------- orders

  async createOrder(caller: PartnerApiCaller, input: OrderInput) {
    await this.assertExternalRefFree(caller, input.externalRef);
    const quote = await this.partnersService.quoteCart(
      caller.partnerId,
      input.items.map((i) => ({
        planId: i.planId,
        quantity: i.quantity,
        periodNum: i.days ?? null,
      })),
    );
    if (quote.totalVnd > 0 && quote.totalVnd > quote.balanceVnd) {
      throw new PartnerApiError(
        HttpStatus.PAYMENT_REQUIRED,
        'insufficient_balance',
        'Số dư ví không đủ để thanh toán đơn này. Hãy nạp thêm tiền vào ví ký quỹ.',
        { requiredVnd: quote.totalVnd, balanceVnd: quote.balanceVnd },
      );
    }
    if (quote.rejection) {
      throw new PartnerApiError(
        HttpStatus.BAD_REQUEST,
        'order_rejected',
        quote.rejection,
        {
          items: quote.lines
            .filter((l) => l.rejection)
            .map((l) => ({ planId: l.planId, error: l.rejection })),
        },
      );
    }

    const result = await this.purchaseService.purchaseCart(caller.partnerId, {
      items: input.items.map((i) => ({
        planId: i.planId,
        quantity: i.quantity,
        periodNum: i.days ?? null,
      })),
      recipientEmail: input.recipientEmail ?? null,
    });
    await this.recordApiOrder(caller, result.orderNumber, input.externalRef);
    const order = await this.getOrder(caller, result.orderNumber);
    await this.events.emitLive(
      caller.partnerId,
      'order.created',
      `order.created:${order.orderNumber}`,
      { order },
    );
    return order;
  }

  private async assertExternalRefFree(caller: PartnerApiCaller, ref?: string) {
    if (!ref) return;
    const [hit] = await this.dataSource.query(
      `SELECT o."orderNumber" FROM partner_api_order a
         JOIN "order" o ON o.id = a."orderId"
        WHERE a."partnerId" = $1 AND a."externalRef" = $2
        LIMIT 1`,
      [caller.partnerId, ref],
    );
    if (hit) {
      throw new PartnerApiError(
        HttpStatus.CONFLICT,
        'duplicate_external_ref',
        `externalRef "${ref}" đã dùng cho đơn ${hit.orderNumber}.`,
        { orderNumber: hit.orderNumber },
      );
    }
  }

  private async recordApiOrder(
    caller: PartnerApiCaller,
    orderNumber: string,
    externalRef?: string,
  ) {
    try {
      await this.dataSource.query(
        `INSERT INTO partner_api_order ("partnerId", "orderId", "apiKeyId", "externalRef")
         SELECT $1, o.id, $3, $4 FROM "order" o
          WHERE o."orderNumber" = $2 AND o."userId" = $5
         ON CONFLICT ("orderId") DO NOTHING`,
        [
          caller.partnerId,
          orderNumber,
          caller.keyId,
          externalRef ?? null,
          caller.userId,
        ],
      );
    } catch (err) {
      // The order is paid and placed: a missing reference is not worth an error.
      this.logger.error(
        `recordApiOrder ${orderNumber}: ${(err as Error).message}`,
      );
    }
  }

  /** The SQL every order read shares; `$1` is the partner's user id. */
  private orderSql(where: string) {
    return `
      SELECT * FROM (
        SELECT o.id, o."orderNumber", o."orderType", o.status, o."createdAt",
               o."updatedAt", o."deliveryEmail", o."targetIccid",
               o."topupPackageName", o."topupDataText", o."topupDurationDays",
               o."topupIsUnlimited",
               a."externalRef", (a.id IS NOT NULL) AS "viaApi",
               (SELECT COALESCE(-SUM(t."amountVnd"), 0)::bigint FROM partner_wallet_transaction t
                 WHERE t."orderId" = o.id AND t.type = '${PURCHASE}') AS "paidVnd",
               (SELECT COALESCE(SUM(t."amountVnd"), 0)::bigint FROM partner_wallet_transaction t
                 WHERE t."orderId" = o.id AND t.type = '${REVERSAL}') AS "refundedVnd",
               (SELECT COALESCE(SUM(oi.quantity), 0)::int FROM order_item oi
                 WHERE oi."orderId" = o.id) AS quantity,
               (SELECT count(*)::int FROM esim e JOIN order_item oi ON oi.id = e."orderItemId"
                 WHERE oi."orderId" = o.id AND e."deletedAt" IS NULL) AS "esimCount"
          FROM "order" o
          LEFT JOIN partner_api_order a ON a."orderId" = o.id
         WHERE o."userId" = $1 AND o."deletedAt" IS NULL
           AND o."paymentMethod" = 'partner_wallet'
      ) x
      WHERE ${where}`;
  }

  private orderView(r: Record<string, any>) {
    const isTopup = r.orderType === 'TOPUP';
    const quantity = isTopup ? 1 : Number(r.quantity ?? 0);
    const esimCount = Number(r.esimCount ?? 0);
    return {
      orderNumber: r.orderNumber as string,
      externalRef: (r.externalRef as string) ?? null,
      type: isTopup ? 'topup' : 'esim',
      status: apiOrderStatus({
        status: r.status,
        orderType: r.orderType,
        quantity,
        esimCount,
      }),
      source: r.viaApi ? 'api' : 'portal',
      currency: 'VND',
      totalVnd: Number(r.paidVnd ?? 0),
      refundedVnd: Number(r.refundedVnd ?? 0),
      quantity,
      esimCount: isTopup ? 0 : esimCount,
      recipientEmail: (r.deliveryEmail as string) ?? null,
      topup: isTopup
        ? {
            iccid: r.targetIccid ?? null,
            packageName: r.topupPackageName ?? null,
            dataText: r.topupDataText ?? null,
            durationDays:
              r.topupDurationDays == null ? null : Number(r.topupDurationDays),
            isUnlimited: Boolean(r.topupIsUnlimited),
          }
        : null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  /** The derived status, in SQL, so `?status=` filters before paging. */
  private static readonly STATUS_SQL = `(CASE
      WHEN lower(x.status) IN ('cancelled', 'canceled') THEN 'cancelled'
      WHEN lower(x.status) = 'refunded' THEN 'refunded'
      WHEN x."orderType" = 'TOPUP' AND lower(x.status) = 'completed' THEN 'completed'
      WHEN x."orderType" = 'TOPUP' AND lower(x.status) IN ('failed', 'manual_intervention') THEN 'failed'
      WHEN x."orderType" = 'TOPUP' THEN 'processing'
      WHEN x.quantity > 0 AND x."esimCount" >= x.quantity THEN 'completed'
      WHEN lower(x.status) = 'failed' THEN 'failed'
      WHEN lower(x.status) = 'completed' THEN 'completed'
      ELSE 'processing' END)`;

  async listOrders(caller: PartnerApiCaller, q: ListQuery) {
    const limit = pageLimit(q.limit, 200, 50);
    const before = decodeCursor(q.cursor);
    const type =
      q.type === 'topup' ? 'TOPUP' : q.type === 'esim' ? 'BUY_NEW' : null;
    const rows = await this.dataSource.query(
      `${this.orderSql(`
          ($2::int IS NULL OR x.id < $2)
          AND ($3::text IS NULL OR ${PartnerApiService.STATUS_SQL} = $3)
          AND ($4::text IS NULL OR x."externalRef" = $4)
          AND ($5::timestamptz IS NULL OR x."createdAt" >= $5)
          AND ($6::timestamptz IS NULL OR x."createdAt" < $6)
          AND ($7::text IS NULL OR x."orderType" = $7)
          AND ($8::text IS NULL OR x."targetIccid" = $8 OR EXISTS (
                SELECT 1 FROM esim e JOIN order_item oi ON oi.id = e."orderItemId"
                 WHERE oi."orderId" = x.id AND e.iccid = $8))
          AND ($9::boolean IS NULL OR x."viaApi" = $9)`)}
        ORDER BY x.id DESC
        LIMIT $10`,
      [
        caller.userId,
        before,
        q.status || null,
        q.externalRef || null,
        parseDate(q.from, 'from'),
        parseDateEnd(q.to, 'to'),
        type,
        q.iccid || null,
        q.source === 'api' ? true : q.source === 'portal' ? false : null,
        limit + 1,
      ],
    );
    return this.page(rows, limit, (r) => this.orderView(r));
  }

  async getOrder(caller: PartnerApiCaller, orderNumber: string) {
    const [row] = await this.dataSource.query(
      this.orderSql(`x."orderNumber" = $2`),
      [caller.userId, orderNumber],
    );
    if (!row) {
      throw this.notFound(
        'order_not_found',
        `Không tìm thấy đơn ${orderNumber}.`,
      );
    }
    const order = this.orderView(row);
    if (order.type === 'topup') return { ...order, items: [], esims: [] };

    const items = await this.dataSource.query(
      `SELECT oi.id, oi."planId", oi.quantity, oi."vndPrice", oi."periodNum",
              p.slug AS "planCode", ${planNameWithDaysSql()} AS "planName",
              (SELECT count(*)::int FROM esim e WHERE e."orderItemId" = oi.id AND e."deletedAt" IS NULL) AS "esimCount"
         FROM order_item oi
         LEFT JOIN plan p ON p.id = oi."planId"
        WHERE oi."orderId" = $1
        ORDER BY oi.id`,
      [row.id],
    );
    const esims = await this.esimRows(`oi."orderId" = $2`, [
      caller.userId,
      row.id,
    ]);
    return {
      ...order,
      items: items.map((i: Record<string, any>) => ({
        itemId: Number(i.id),
        planId: Number(i.planId),
        planCode: i.planCode ?? null,
        planName: i.planName ?? null,
        days: i.periodNum == null ? null : Number(i.periodNum),
        quantity: Number(i.quantity),
        unitPriceVnd: Number(i.vndPrice ?? 0),
        totalVnd: Number(i.vndPrice ?? 0) * Number(i.quantity),
        esimCount: Number(i.esimCount),
      })),
      esims: esims.map((e) => this.esimView(e)),
    };
  }

  async cancelOrder(caller: PartnerApiCaller, orderNumber: string) {
    await this.getOrder(caller, orderNumber);
    let r: { refundedVnd: number };
    try {
      r = await this.purchaseService.cancelPurchase(
        caller.partnerId,
        orderNumber,
      );
    } catch (err) {
      // The portal's refusal ("đã cấp eSIM", "nhà cung cấp đã nhận đơn"…)
      // with a code a program can branch on.
      if (err instanceof BadRequestException) {
        throw new PartnerApiError(
          HttpStatus.BAD_REQUEST,
          'order_not_cancellable',
          err.message,
        );
      }
      throw err;
    }
    return {
      ...(await this.getOrder(caller, orderNumber)),
      refundedNowVnd: r.refundedVnd,
    };
  }

  async retryOrder(
    caller: PartnerApiCaller,
    orderNumber: string,
    itemIds?: number[],
  ) {
    await this.getOrder(caller, orderNumber);
    const r = await this.purchaseService.retryPurchase(
      caller.partnerId,
      orderNumber,
      itemIds,
    );
    return { orderNumber, retriedItems: r.retried, message: r.message ?? null };
  }

  async resendOrderEmail(caller: PartnerApiCaller, orderNumber: string) {
    await this.getOrder(caller, orderNumber);
    const r = await this.purchaseService.resendPurchaseEmail(
      caller.partnerId,
      orderNumber,
    );
    return { orderNumber, sent: r.sent };
  }

  // ---------------------------------------------------------------- eSIMs

  /** eSIM rows of the partner's own wallet orders; `$1` is the user id. */
  private esimRows(
    where: string,
    params: unknown[],
    tail = 'ORDER BY e.id DESC',
  ) {
    return this.dataSource.query(
      `SELECT e.id, e.iccid, ${esimLifecycleSql('e')} AS status, e."smdpAddress",
              e."activationCode", e.lpa, e."directAppleInstallationUrl",
              e."qrAccessToken", e."apnValue", e."dataUsed", e."dataTotal",
              e."activatedAt", e."expiresAt", e."createdAt",
              o."orderNumber", a."externalRef", oi."planId", oi."periodNum",
              p.name AS "planName", p."standardName", p.type AS "planType",
              p."dataMb", p."durationDays", COALESCE(p."topUp", false) AS "topUp"
         FROM esim e
         JOIN order_item oi ON oi.id = e."orderItemId"
         JOIN "order" o ON o.id = oi."orderId"
         LEFT JOIN partner_api_order a ON a."orderId" = o.id
         LEFT JOIN plan p ON p.id = oi."planId"
        WHERE o."userId" = $1 AND o."deletedAt" IS NULL AND e."deletedAt" IS NULL
          AND o."paymentMethod" = 'partner_wallet'
          AND ${where}
        ${tail}`,
      params,
    ) as Promise<Record<string, any>[]>;
  }

  private esimView(e: Record<string, any>) {
    const lpa = lpaOf(e.smdpAddress, e.activationCode, e.lpa);
    const backend = this.config.get('app.backendDomain', { infer: true }) ?? '';
    return {
      iccid: e.iccid as string,
      status: e.status as string,
      orderNumber: e.orderNumber as string,
      externalRef: e.externalRef ?? null,
      plan: {
        id: e.planId == null ? null : Number(e.planId),
        name: e.standardName || e.planName || null,
        dataMb: e.dataMb == null ? null : Number(e.dataMb),
        isUnlimited: isUnlimitedType(e.planType),
        durationDays:
          e.periodNum != null
            ? Number(e.periodNum)
            : e.durationDays == null
              ? null
              : Number(e.durationDays),
        supportsTopup: Boolean(e.topUp),
      },
      install: {
        smdpAddress: e.smdpAddress ?? null,
        activationCode: e.activationCode ?? null,
        lpa,
        qrCodeUrl:
          e.qrAccessToken && lpa
            ? `${backend}/api/v1/esims/${e.id}/qrcode?token=${e.qrAccessToken}`
            : null,
        ...installLinks(lpa, e.directAppleInstallationUrl),
        apn: e.apnValue ?? null,
      },
      usage: {
        usedMb: e.dataUsed == null ? null : Number(e.dataUsed),
        totalMb: e.dataTotal == null ? null : Number(e.dataTotal),
      },
      createdAt: e.createdAt,
      activatedAt: e.activatedAt ?? null,
      expiresAt: e.expiresAt ?? null,
    };
  }

  async listEsims(caller: PartnerApiCaller, q: ListQuery) {
    const limit = pageLimit(q.limit, 200, 50);
    const before = decodeCursor(q.cursor);
    const rows = await this.esimRows(
      `($2::int IS NULL OR e.id < $2)
        AND ($3::text IS NULL OR ${esimLifecycleSql('e')} = $3)
        AND ($4::text IS NULL OR o."orderNumber" = $4)
        AND ($5::text IS NULL OR a."externalRef" = $5)
        AND ($6::timestamptz IS NULL OR e."createdAt" >= $6)
        AND ($7::timestamptz IS NULL OR e."createdAt" < $7)`,
      [
        caller.userId,
        before,
        q.status || null,
        q.orderNumber || null,
        q.externalRef || null,
        parseDate(q.from, 'from'),
        parseDateEnd(q.to, 'to'),
      ],
      `ORDER BY e.id DESC LIMIT ${limit + 1}`,
    );
    return this.page(rows, limit, (r) => this.esimView(r));
  }

  async getEsim(caller: PartnerApiCaller, iccid: string) {
    const [row] = await this.esimRows(
      `e.iccid = $2`,
      [caller.userId, iccid],
      'LIMIT 1',
    );
    if (!row)
      throw this.notFound(
        'esim_not_found',
        `Không tìm thấy eSIM ${iccid} trong tài khoản.`,
      );
    const topups = await this.dataSource.query(
      `SELECT o."orderNumber" FROM "order" o
        WHERE o."orderType" = 'TOPUP' AND o."targetIccid" = $1
          AND o."userId" = $2 AND o."deletedAt" IS NULL
        ORDER BY o.id DESC`,
      [iccid, caller.userId],
    );
    return {
      ...this.esimView(row),
      topupOrders: topups.map((t: { orderNumber: string }) => t.orderNumber),
    };
  }

  async esimUsage(caller: PartnerApiCaller, iccid: string) {
    await this.getEsim(caller, iccid);
    const esim = await this.esimsService.findByIccid(iccid);
    if (!esim)
      throw this.notFound('esim_not_found', `Không tìm thấy eSIM ${iccid}.`);
    const u = await this.esimsService.getDataUsage(esim);
    const num = (v: unknown) =>
      v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
    return {
      iccid,
      isUnlimited: Boolean(u.isUnlimited),
      usedMb: num(u.dataUsed),
      remainingMb: num(u.remaining),
      totalMb: num(u.total),
      voice:
        u.voiceTotal != null
          ? {
              totalMinutes: u.voiceTotal,
              remainingMinutes: u.voiceRemaining ?? null,
            }
          : null,
      sms:
        u.smsTotal != null
          ? { total: u.smsTotal, remaining: u.smsRemaining ?? null }
          : null,
      status: u.status ?? null,
      activatedAt: u.activatedAt ?? null,
      expiresAt: u.expiredAt ?? null,
      checkedAt: new Date().toISOString(),
    };
  }

  async topupPackages(caller: PartnerApiCaller, iccid: string) {
    await this.getEsim(caller, iccid);
    const list = await this.purchaseService.listTopupPackages(
      caller.partnerId,
      iccid,
    );
    return {
      data: list.map((p) => ({
        packageId: p.packageId,
        name: p.name,
        dataText: p.dataText,
        durationDays: p.durationDays,
        isUnlimited: p.isUnlimited,
        price: { agentVnd: p.agentPriceVnd, listVnd: p.retailPriceVnd },
        purchasable: p.purchasable,
      })),
    };
  }

  async createTopup(
    caller: PartnerApiCaller,
    iccid: string,
    input: { packageId: string; externalRef?: string },
  ) {
    await this.getEsim(caller, iccid);
    await this.assertExternalRefFree(caller, input.externalRef);
    const r = await this.purchaseService.topupEsim(
      caller.partnerId,
      iccid,
      input.packageId,
    );
    await this.recordApiOrder(caller, r.orderNumber, input.externalRef);
    const order = await this.getOrder(caller, r.orderNumber);
    await this.events.emitLive(
      caller.partnerId,
      'order.created',
      `order.created:${order.orderNumber}`,
      { order },
    );
    return order;
  }

  async resendEsimEmail(caller: PartnerApiCaller, iccid: string) {
    await this.getEsim(caller, iccid);
    const r = await this.purchaseService.resendEsimEmail(
      caller.partnerId,
      iccid,
    );
    return { iccid, sent: r.sent };
  }

  async reportEsim(
    caller: PartnerApiCaller,
    iccid: string,
    input: { kind: 'fault' | 'refund'; reason: string },
  ) {
    const esim = await this.getEsim(caller, iccid);
    const report = await this.partnersService.reportFaultyEsim(
      caller.partnerId,
      {
        orderNumber: esim.orderNumber,
        iccid,
        reason: input.reason,
        kind: input.kind,
      },
    );
    return {
      reportId: Number(report.id),
      iccid,
      kind: input.kind,
      status: report.status,
      createdAt: report.createdAt,
    };
  }

  // ---------------------------------------------------------------- helpers

  private page<T>(
    rows: Record<string, any>[],
    limit: number,
    map: (r: Record<string, any>) => T,
  ) {
    const hasMore = rows.length > limit;
    const slice = rows.slice(0, limit);
    return {
      data: slice.map(map),
      hasMore,
      nextCursor: hasMore ? encodeCursor(slice[slice.length - 1].id) : null,
    };
  }

  private notFound(code: string, message: string) {
    return new PartnerApiError(HttpStatus.NOT_FOUND, code, message);
  }
}
