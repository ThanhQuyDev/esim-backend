import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { randomInt } from 'crypto';
import { DataSource } from 'typeorm';
import { PartnersService } from '../partners/partners.service';
import { PartnerApiError } from './partner-api-error';
import { PartnerApiEventsService } from './partner-api-events.service';
import { partnerSuggestedRetailVnd } from '../partners/partner-purchase';
import {
  ESIM_PLAN_COLUMNS,
  ESIM_PLAN_JOINS,
  decodeCursor,
  encodeCursor,
  esimPlanView,
  installLinks,
  isUnlimitedType,
  lpaOf,
  pageLimit,
  queryReturning,
  standardPlanNames,
  parseDate,
  parseDateEnd,
} from './partner-api.mappers';
import type { ListQuery, OrderInput } from './partner-api.service';
import type { PartnerApiCaller } from './partner-api.types';

/** What a test key starts with, and gets back after `POST /sandbox/reset`. */
export const SANDBOX_BALANCE_VND = 100_000_000;
export const SANDBOX_SMDP = 'sandbox.esim.vn';
/** How long a `slow@…` order stays "processing". */
const SLOW_SECONDS = 30;

const SANDBOX_TOPUPS = [
  {
    packageId: 'SANDBOX-1GB-7D',
    name: '1 GB - 7 ngày',
    dataText: '1 GB',
    durationDays: 7,
    isUnlimited: false,
    agentVnd: 50_000,
    listVnd: 80_000,
  },
  {
    packageId: 'SANDBOX-3GB-15D',
    name: '3 GB - 15 ngày',
    dataText: '3 GB',
    durationDays: 15,
    isUnlimited: false,
    agentVnd: 120_000,
    listVnd: 190_000,
  },
  {
    packageId: 'SANDBOX-UNL-5D',
    name: 'Không giới hạn - 5 ngày',
    dataText: 'Không giới hạn',
    durationDays: 5,
    isUnlimited: true,
    agentVnd: 150_000,
    listVnd: 240_000,
  },
];

type SandboxItem = {
  itemId: number;
  planId: number;
  planCode: string | null;
  planName: string | null;
  days: number | null;
  quantity: number;
  unitPriceVnd: number;
  totalVnd: number;
  dataMb: number | null;
  durationDays: number | null;
  planType: string | null;
  supportsTopup: boolean;
};

/**
 * Test keys (`esk_test_…`). Real plans and real prices, but the order is made
 * up here: no supplier is called, no wallet is touched, no email is sent. The
 * events and webhooks are real, so a partner can build the whole flow before
 * spending anything.
 *
 * The recipient email chooses the outcome:
 * - `fail@…` — the order fails, no eSIM.
 * - `slow@…` — "processing" for 30 seconds, then completes.
 * - anything else — completes at once.
 */
@Injectable()
export class PartnerApiSandboxService {
  private readonly logger = new Logger(PartnerApiSandboxService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly partnersService: PartnersService,
    private readonly events: PartnerApiEventsService,
  ) {}

  async balance(caller: PartnerApiCaller) {
    const [{ spent }] = await this.dataSource.query(
      `SELECT COALESCE(SUM("totalVnd"), 0)::bigint AS spent
         FROM partner_api_sandbox_order
        WHERE "partnerId" = $1 AND status NOT IN ('cancelled', 'refunded')`,
      [caller.partnerId],
    );
    const balanceVnd = SANDBOX_BALANCE_VND - Number(spent);
    return {
      currency: 'VND',
      balanceVnd,
      availableVnd: Math.max(0, balanceVnd),
      locked: false,
      creditLimit: null,
      mode: caller.mode,
    };
  }

  async walletTransactions(caller: PartnerApiCaller, q: ListQuery) {
    const limit = pageLimit(q.limit, 200, 50);
    const before = decodeCursor(q.cursor);
    const rows = await this.dataSource.query(
      `SELECT id, "orderNumber", "orderType", status, "totalVnd", "createdAt"
         FROM partner_api_sandbox_order
        WHERE "partnerId" = $1 AND ($2::int IS NULL OR id < $2)
        ORDER BY id DESC LIMIT $3`,
      [caller.partnerId, before, limit + 1],
    );
    const hasMore = rows.length > limit;
    const slice = rows.slice(0, limit);
    return {
      data: slice.map((r: Record<string, any>) => ({
        id: Number(r.id),
        type: 'order_purchase',
        amountVnd: -Number(r.totalVnd),
        balanceAfterVnd: null,
        description: `[Sandbox] ${r.orderType === 'TOPUP' ? 'Topup' : 'Mua eSIM'} — đơn ${r.orderNumber}${r.status === 'cancelled' ? ' (đã huỷ, hoàn tiền)' : ''}`,
        orderNumber: r.orderNumber,
        createdAt: r.createdAt,
      })),
      hasMore,
      nextCursor: hasMore ? encodeCursor(slice[slice.length - 1].id) : null,
    };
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
    const { balanceVnd } = await this.balance(caller);
    const names = await standardPlanNames(
      this.dataSource,
      q.lines.map((l) => l.planId),
    );
    const lineError = q.lines.find((l) => l.rejection)?.rejection ?? null;
    const error =
      lineError ??
      (q.totalVnd > balanceVnd
        ? 'Số dư ví sandbox không đủ. Gọi POST /sandbox/reset để nạp lại.'
        : null);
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
      balanceVnd,
      canOrder: !error,
      error,
    };
  }

  async createOrder(caller: PartnerApiCaller, input: OrderInput) {
    await this.assertExternalRefFree(caller, input.externalRef);
    const quote = await this.quote(caller, input.items);
    if (quote.totalVnd > quote.balanceVnd) {
      throw new PartnerApiError(
        HttpStatus.PAYMENT_REQUIRED,
        'insufficient_balance',
        'Số dư ví sandbox không đủ. Gọi POST /sandbox/reset để nạp lại.',
        { requiredVnd: quote.totalVnd, balanceVnd: quote.balanceVnd },
      );
    }
    if (quote.error) {
      throw new PartnerApiError(
        HttpStatus.BAD_REQUEST,
        'order_rejected',
        quote.error,
        {
          items: quote.items
            .filter((i) => i.error)
            .map((i) => ({ planId: i.planId, error: i.error })),
        },
      );
    }

    const plans: Record<string, any>[] = await this.dataSource.query(
      `SELECT id, slug, "dataMb", "durationDays", type, COALESCE("topUp", false) AS "topUp"
         FROM plan WHERE id = ANY($1::int[])`,
      [quote.items.map((i) => i.planId)],
    );
    const byId = new Map(plans.map((p) => [Number(p.id), p]));
    const items: SandboxItem[] = quote.items.map((l, i) => {
      const p = byId.get(l.planId);
      return {
        itemId: i + 1,
        planId: l.planId,
        planCode: p?.slug ?? null,
        // "… - 1 day" bought for 3 days reads "… - 3 days", as live orders do.
        planName:
          l.days && l.days > 1 && l.planName
            ? l.planName.replace(/ - 1 day$/, ` - ${l.days} days`)
            : l.planName,
        days: l.days,
        quantity: l.quantity,
        unitPriceVnd: l.unitPriceVnd,
        totalVnd: l.totalVnd,
        dataMb: p?.dataMb == null ? null : Number(p.dataMb),
        durationDays:
          l.days ?? (p?.durationDays == null ? null : Number(p.durationDays)),
        planType: p?.type ?? null,
        supportsTopup: Boolean(p?.topUp),
      };
    });

    const local = (input.recipientEmail ?? '').split('@')[0].toLowerCase();
    const outcome =
      local === 'fail' ? 'failed' : local === 'slow' ? 'slow' : 'completed';
    const orderNumber = `TEST-${this.stamp()}-${this.code(6)}`;
    const [order] = await this.dataSource.query(
      `INSERT INTO partner_api_sandbox_order
         ("partnerId", "orderNumber", "orderType", status, "externalRef", "recipientEmail",
          items, "totalVnd", "completeAfter")
       VALUES ($1, $2, 'BUY_NEW', $3, $4, $5, $6, $7,
               CASE WHEN $8 THEN now() + ($9::int * interval '1 second') ELSE NULL END)
       RETURNING id`,
      [
        caller.partnerId,
        orderNumber,
        outcome === 'slow' ? 'processing' : outcome,
        input.externalRef ?? null,
        input.recipientEmail ?? null,
        JSON.stringify(items),
        quote.totalVnd,
        outcome === 'slow',
        SLOW_SECONDS,
      ],
    );
    if (outcome === 'completed')
      await this.issueEsims(caller.partnerId, Number(order.id), items);

    const view = await this.getOrder(caller, orderNumber);
    await this.emit(
      caller.partnerId,
      'order.created',
      `order.created:${orderNumber}`,
      { order: view },
    );
    await this.afterStateChange(caller, orderNumber);
    return view;
  }

  private async issueEsims(
    partnerId: number,
    sandboxOrderId: number,
    items: SandboxItem[],
  ) {
    for (const item of items) {
      for (let n = 0; n < item.quantity; n++) {
        await this.dataSource.query(
          `INSERT INTO partner_api_sandbox_esim
             ("partnerId", "sandboxOrderId", iccid, "planId", "lineIndex", "smdpAddress", "activationCode")
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            partnerId,
            sandboxOrderId,
            this.iccid(),
            item.planId,
            item.itemId,
            SANDBOX_SMDP,
            `TEST-${this.code(16)}`,
          ],
        );
      }
    }
  }

  /** The events a sandbox order's current state calls for. */
  private async afterStateChange(
    caller: PartnerApiCaller,
    orderNumber: string,
  ) {
    const order = await this.getOrder(caller, orderNumber);
    for (const esim of order.esims) {
      await this.emit(
        caller.partnerId,
        'esim.ready',
        `esim.ready:${esim.iccid}`,
        {
          esim: await this.getEsim(caller, esim.iccid),
        },
      );
    }
    const topup = order.type === 'topup';
    if (order.status === 'completed') {
      const type = topup ? 'topup.completed' : 'order.completed';
      await this.emit(caller.partnerId, type, `${type}:${orderNumber}`, {
        order,
      });
    } else if (order.status === 'failed') {
      const type = topup ? 'topup.failed' : 'order.failed';
      await this.emit(caller.partnerId, type, `${type}:${orderNumber}`, {
        order,
      });
    } else if (order.status === 'cancelled') {
      await this.emit(
        caller.partnerId,
        'order.cancelled',
        `order.cancelled:${orderNumber}`,
        { order },
      );
      if (order.refundedVnd > 0) {
        await this.emit(
          caller.partnerId,
          'order.refunded',
          `order.refunded:${orderNumber}:${order.refundedVnd}`,
          { order },
        );
      }
    }
  }

  private emit(
    partnerId: number,
    type: string,
    key: string,
    data: Record<string, unknown>,
  ) {
    return this.events.emit(partnerId, 'test', type, key, data);
  }

  /** `slow@…` orders, done once their 30 seconds are up. */
  @Interval(10_000)
  async completeSlowOrders(): Promise<void> {
    try {
      const due: {
        id: number;
        partnerId: number;
        orderNumber: string;
        items: SandboxItem[];
      }[] = await queryReturning(
        this.dataSource,
        `UPDATE partner_api_sandbox_order
              SET status = 'completed', "completeAfter" = NULL, "updatedAt" = now()
            WHERE status = 'processing' AND "completeAfter" <= now()
            RETURNING id, "partnerId", "orderNumber", items`,
      );
      for (const o of due) {
        try {
          await this.issueEsims(Number(o.partnerId), Number(o.id), o.items);
          await this.afterStateChange(
            this.callerFor(Number(o.partnerId)),
            o.orderNumber,
          );
        } catch (err) {
          // Not "completed" with no eSIM: back to processing, tried again
          // on a later tick.
          await this.dataSource.query(
            `UPDATE partner_api_sandbox_order
                SET status = 'processing', "completeAfter" = now() + interval '30 seconds'
              WHERE id = $1
                AND NOT EXISTS (SELECT 1 FROM partner_api_sandbox_esim e WHERE e."sandboxOrderId" = $1)`,
            [o.id],
          );
          this.logger.error(
            `completeSlowOrders ${o.orderNumber}: ${(err as Error).message}`,
          );
        }
      }
    } catch (err) {
      this.logger.error(`completeSlowOrders: ${(err as Error).message}`);
    }
  }

  private callerFor(partnerId: number): PartnerApiCaller {
    return { partnerId, userId: 0, keyId: 0, mode: 'test', partnerName: '' };
  }

  private async assertExternalRefFree(caller: PartnerApiCaller, ref?: string) {
    if (!ref) return;
    const [hit] = await this.dataSource.query(
      `SELECT "orderNumber" FROM partner_api_sandbox_order WHERE "partnerId" = $1 AND "externalRef" = $2 LIMIT 1`,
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

  // ---------------------------------------------------------------- reads

  private orderView(r: Record<string, any>, esimCount: number) {
    const isTopup = r.orderType === 'TOPUP';
    const items: SandboxItem[] = r.items ?? [];
    const quantity = isTopup
      ? 1
      : items.reduce((s, i) => s + Number(i.quantity), 0);
    const total = Number(r.totalVnd);
    return {
      orderNumber: r.orderNumber as string,
      externalRef: r.externalRef ?? null,
      type: isTopup ? 'topup' : 'esim',
      status: r.status as string,
      source: 'api',
      currency: 'VND',
      totalVnd: total,
      refundedVnd: r.status === 'cancelled' ? total : 0,
      quantity,
      esimCount: isTopup ? 0 : esimCount,
      recipientEmail: r.recipientEmail ?? null,
      topup: isTopup
        ? {
            iccid: r.targetIccid,
            packageName: items[0]?.planName ?? null,
            dataText:
              (items[0] as unknown as { dataText?: string })?.dataText ?? null,
            durationDays: items[0]?.durationDays ?? null,
            isUnlimited: isUnlimitedType(items[0]?.planType),
          }
        : null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  async listOrders(caller: PartnerApiCaller, q: ListQuery) {
    const limit = pageLimit(q.limit, 200, 50);
    const before = decodeCursor(q.cursor);
    const type =
      q.type === 'topup' ? 'TOPUP' : q.type === 'esim' ? 'BUY_NEW' : null;
    const rows = await this.dataSource.query(
      `SELECT o.*, (SELECT count(*)::int FROM partner_api_sandbox_esim e WHERE e."sandboxOrderId" = o.id) AS "esimCount"
         FROM partner_api_sandbox_order o
        WHERE o."partnerId" = $1
          AND ($2::int IS NULL OR o.id < $2)
          AND ($3::text IS NULL OR o.status = $3)
          AND ($4::text IS NULL OR o."externalRef" = $4)
          AND ($5::timestamptz IS NULL OR o."createdAt" >= $5)
          AND ($6::timestamptz IS NULL OR o."createdAt" < $6)
          AND ($7::text IS NULL OR o."orderType" = $7)
          AND ($8::text IS NULL OR o."targetIccid" = $8 OR EXISTS (
                SELECT 1 FROM partner_api_sandbox_esim e WHERE e."sandboxOrderId" = o.id AND e.iccid = $8))
        ORDER BY o.id DESC LIMIT $9`,
      [
        caller.partnerId,
        before,
        q.status || null,
        q.externalRef || null,
        parseDate(q.from, 'from'),
        parseDateEnd(q.to, 'to'),
        type,
        q.iccid || null,
        limit + 1,
      ],
    );
    const hasMore = rows.length > limit;
    const slice = rows.slice(0, limit);
    return {
      data: slice.map((r: Record<string, any>) =>
        this.orderView(r, Number(r.esimCount)),
      ),
      hasMore,
      nextCursor: hasMore ? encodeCursor(slice[slice.length - 1].id) : null,
    };
  }

  async getOrder(caller: PartnerApiCaller, orderNumber: string) {
    const [row] = await this.dataSource.query(
      `SELECT * FROM partner_api_sandbox_order WHERE "partnerId" = $1 AND "orderNumber" = $2`,
      [caller.partnerId, orderNumber],
    );
    if (!row) {
      throw new PartnerApiError(
        HttpStatus.NOT_FOUND,
        'order_not_found',
        `Không tìm thấy đơn ${orderNumber}.`,
      );
    }
    const esims = await this.esimRows(`e."sandboxOrderId" = $2`, [
      caller.partnerId,
      row.id,
    ]);
    const order = this.orderView(row, esims.length);
    // A cancelled sandbox order gives everything back at once.
    const refunds =
      order.refundedVnd > 0
        ? [
            {
              amountVnd: order.refundedVnd,
              reason: '[Sandbox] Huỷ đơn',
              at: order.updatedAt,
            },
          ]
        : [];
    if (order.type === 'topup') {
      return {
        ...order,
        suggestedRetailTotalVnd: 0,
        refunds,
        provisioning: null,
        items: [],
        esims: [],
      };
    }
    const items: SandboxItem[] = row.items ?? [];
    const plans: Record<string, any>[] = items.length
      ? await this.dataSource.query(
          `SELECT p.id AS "planId", ${ESIM_PLAN_COLUMNS}
             FROM plan p
             ${ESIM_PLAN_JOINS}
            WHERE p.id = ANY($1::int[])`,
          [items.map((i) => i.planId)],
        )
      : [];
    const planById = new Map(plans.map((p) => [Number(p.planId), p]));
    const lines = items.map((i) => {
      const issued = esims.filter(
        (e) => Number(e.lineIndex) === i.itemId,
      ).length;
      const missing =
        order.status === 'cancelled' ? 0 : Math.max(0, i.quantity - issued);
      return {
        itemId: i.itemId,
        planId: i.planId,
        planCode: i.planCode,
        planName: i.planName,
        days: i.days,
        quantity: i.quantity,
        unitPriceVnd: i.unitPriceVnd,
        totalVnd: i.totalVnd,
        suggestedRetailUnitVnd: partnerSuggestedRetailVnd(i.unitPriceVnd),
        suggestedRetailTotalVnd:
          partnerSuggestedRetailVnd(i.unitPriceVnd) * i.quantity,
        esimCount: issued,
        plan: esimPlanView({
          ...(planById.get(i.planId) ?? {}),
          planId: i.planId,
          periodNum: i.days,
        }),
        provisioning: missing
          ? {
              missingEsims: missing,
              supplierAccepted: order.status === 'processing',
              canRetry: order.status === 'failed',
              attempts: 1,
              lastAttemptAt: order.createdAt,
              nextRetryAt: null,
              settled: false,
            }
          : null,
      };
    });
    return {
      ...order,
      suggestedRetailTotalVnd: lines.reduce(
        (sum, l) => sum + l.suggestedRetailTotalVnd,
        0,
      ),
      refunds,
      provisioning: null,
      items: lines,
      esims: esims.map((e) => this.esimView(e)),
    };
  }

  async cancelOrder(caller: PartnerApiCaller, orderNumber: string) {
    const order = await this.getOrder(caller, orderNumber);
    if (order.esimCount > 0 || order.status === 'completed') {
      throw new PartnerApiError(
        HttpStatus.BAD_REQUEST,
        'order_not_cancellable',
        `Đơn ${orderNumber} đã cấp ${order.esimCount} eSIM nên không tự huỷ được. Nếu eSIM lỗi, hãy gửi báo lỗi.`,
      );
    }
    if (order.status === 'cancelled') {
      throw new PartnerApiError(
        HttpStatus.BAD_REQUEST,
        'order_not_cancellable',
        `Đơn ${orderNumber} đã huỷ rồi.`,
      );
    }
    await this.dataSource.query(
      `UPDATE partner_api_sandbox_order SET status = 'cancelled', "completeAfter" = NULL, "updatedAt" = now()
        WHERE "partnerId" = $1 AND "orderNumber" = $2`,
      [caller.partnerId, orderNumber],
    );
    await this.afterStateChange(caller, orderNumber);
    const view = await this.getOrder(caller, orderNumber);
    return { ...view, refundedNowVnd: view.totalVnd };
  }

  async retryOrder(caller: PartnerApiCaller, orderNumber: string) {
    const order = await this.getOrder(caller, orderNumber);
    if (order.status !== 'failed') {
      throw new PartnerApiError(
        HttpStatus.BAD_REQUEST,
        'retry_not_available',
        'Chưa thể gọi lại cho đơn này: chỉ đơn ở trạng thái "failed" mới gọi lại được.',
      );
    }
    const [row] = await queryReturning(
      this.dataSource,
      `UPDATE partner_api_sandbox_order SET status = 'completed', "updatedAt" = now()
        WHERE "partnerId" = $1 AND "orderNumber" = $2 RETURNING id, items`,
      [caller.partnerId, orderNumber],
    );
    await this.issueEsims(caller.partnerId, Number(row.id), row.items);
    await this.afterStateChange(caller, orderNumber);
    return {
      orderNumber,
      retriedItems: (row.items as SandboxItem[]).length,
      message: '[Sandbox] Đã cấp eSIM.',
    };
  }

  async resendOrderEmail(caller: PartnerApiCaller, orderNumber: string) {
    const order = await this.getOrder(caller, orderNumber);
    if (!order.esimCount) {
      throw new PartnerApiError(
        HttpStatus.BAD_REQUEST,
        'bad_request',
        'Chưa gửi được email: đơn chưa có eSIM nào được cấp.',
      );
    }
    // Sandbox mails nobody: the answer says what would have been sent.
    return { orderNumber, sent: order.esimCount };
  }

  private esimRows(
    where: string,
    params: unknown[],
    tail = 'ORDER BY e.id DESC',
  ) {
    return this.dataSource.query(
      `SELECT e.*, o."orderNumber", o."externalRef", o."recipientEmail", o.items,
              ${ESIM_PLAN_COLUMNS}
         FROM partner_api_sandbox_esim e
         JOIN partner_api_sandbox_order o ON o.id = e."sandboxOrderId"
         LEFT JOIN plan p ON p.id = e."planId"
         ${ESIM_PLAN_JOINS}
        WHERE e."partnerId" = $1 AND ${where}
        ${tail}`,
      params,
    ) as Promise<Record<string, any>[]>;
  }

  private esimView(e: Record<string, any>) {
    const item = ((e.items ?? []) as SandboxItem[]).find(
      (i) => i.itemId === Number(e.lineIndex),
    );
    const lpa = lpaOf(e.smdpAddress, e.activationCode);
    const active = e.status === 'active';
    const plan = esimPlanView({
      ...e,
      planId: e.planId,
      periodNum: item?.days ?? null,
    });
    const agentVnd = Number(item?.unitPriceVnd ?? 0);
    return {
      iccid: e.iccid as string,
      status: e.status as string,
      orderNumber: e.orderNumber as string,
      externalRef: e.externalRef ?? null,
      recipientEmail: (e.recipientEmail as string) ?? null,
      plan: {
        ...plan,
        name: item?.planName ?? plan.name,
        dataMb: item?.dataMb ?? plan.dataMb,
        isUnlimited: isUnlimitedType(item?.planType ?? plan.planType),
        durationDays: item?.durationDays ?? plan.durationDays,
        supportsTopup: item?.supportsTopup ?? plan.supportsTopup,
      },
      price: {
        agentVnd,
        suggestedRetailVnd: partnerSuggestedRetailVnd(agentVnd),
      },
      install: {
        smdpAddress: e.smdpAddress,
        activationCode: e.activationCode,
        lpa,
        qrCodeUrl: null,
        ...installLinks(lpa),
        apn: null,
      },
      usage: {
        usedMb: active ? 0 : null,
        totalMb: item?.dataMb ?? null,
        updatedAt: e.updatedAt ?? e.createdAt,
      },
      device: { eid: null, model: null },
      phoneNumber: null,
      roaming: null,
      openReport: null,
      createdAt: e.createdAt,
      activatedAt: active ? (e.updatedAt ?? e.createdAt) : null,
      expiresAt: null,
    };
  }

  async listEsims(caller: PartnerApiCaller, q: ListQuery) {
    const limit = pageLimit(q.limit, 200, 50);
    const before = decodeCursor(q.cursor);
    const rows = await this.esimRows(
      `($2::int IS NULL OR e.id < $2)
        AND ($3::text IS NULL OR e.status = $3)
        AND ($4::text IS NULL OR o."orderNumber" = $4)
        AND ($5::text IS NULL OR o."externalRef" = $5)
        AND ($6::timestamptz IS NULL OR e."createdAt" >= $6)
        AND ($7::timestamptz IS NULL OR e."createdAt" < $7)`,
      [
        caller.partnerId,
        before,
        q.status || null,
        q.orderNumber || null,
        q.externalRef || null,
        parseDate(q.from, 'from'),
        parseDateEnd(q.to, 'to'),
      ],
      `ORDER BY e.id DESC LIMIT ${limit + 1}`,
    );
    const hasMore = rows.length > limit;
    const slice = rows.slice(0, limit);
    return {
      data: slice.map((r) => this.esimView(r)),
      hasMore,
      nextCursor: hasMore ? encodeCursor(slice[slice.length - 1].id) : null,
    };
  }

  async getEsim(caller: PartnerApiCaller, iccid: string) {
    const [row] = await this.esimRows(
      `e.iccid = $2`,
      [caller.partnerId, iccid],
      'LIMIT 1',
    );
    if (!row) {
      throw new PartnerApiError(
        HttpStatus.NOT_FOUND,
        'esim_not_found',
        `Không tìm thấy eSIM ${iccid} trong tài khoản.`,
      );
    }
    const topups: Record<string, any>[] = await this.dataSource.query(
      `SELECT * FROM partner_api_sandbox_order
        WHERE "partnerId" = $1 AND "orderType" = 'TOPUP' AND "targetIccid" = $2 ORDER BY id DESC`,
      [caller.partnerId, iccid],
    );
    const views = topups.map((t) => this.orderView(t, 0));
    return {
      ...this.esimView(row),
      topupOrders: views.map((t) => t.orderNumber),
      topups: views.map((t) => ({
        orderNumber: t.orderNumber,
        status: t.status,
        packageName: t.topup?.packageName ?? null,
        dataText: t.topup?.dataText ?? null,
        durationDays: t.topup?.durationDays ?? null,
        isUnlimited: t.topup?.isUnlimited ?? false,
        totalVnd: t.totalVnd,
        refundedVnd: t.refundedVnd,
        createdAt: t.createdAt,
      })),
    };
  }

  async esimUsage(caller: PartnerApiCaller, iccid: string) {
    const esim = await this.getEsim(caller, iccid);
    const active = esim.status === 'active';
    return {
      iccid,
      isUnlimited: esim.plan.isUnlimited,
      usedMb: active ? 0 : null,
      remainingMb: esim.plan.isUnlimited ? null : esim.plan.dataMb,
      totalMb: esim.plan.dataMb,
      voice: null,
      sms: null,
      status: active ? 'ACTIVE' : 'NOT_ACTIVE',
      activatedAt: esim.activatedAt,
      expiresAt: null,
      checkedAt: new Date().toISOString(),
    };
  }

  /** `POST /sandbox/esims/{iccid}/activate`: what a customer's phone would do. */
  async activate(caller: PartnerApiCaller, iccid: string) {
    await this.getEsim(caller, iccid);
    await this.dataSource.query(
      `UPDATE partner_api_sandbox_esim SET status = 'active' WHERE "partnerId" = $1 AND iccid = $2`,
      [caller.partnerId, iccid],
    );
    const esim = await this.getEsim(caller, iccid);
    await this.emit(
      caller.partnerId,
      'esim.activated',
      `esim.activated:${iccid}`,
      { esim },
    );
    return esim;
  }

  async topupPackages(caller: PartnerApiCaller, iccid: string) {
    await this.getEsim(caller, iccid);
    return {
      data: SANDBOX_TOPUPS.map((p) => ({
        packageId: p.packageId,
        name: p.name,
        dataText: p.dataText,
        durationDays: p.durationDays,
        isUnlimited: p.isUnlimited,
        price: { agentVnd: p.agentVnd, listVnd: p.listVnd },
        purchasable: true,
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
    const pkg = SANDBOX_TOPUPS.find((p) => p.packageId === input.packageId);
    if (!pkg) {
      throw new PartnerApiError(
        HttpStatus.BAD_REQUEST,
        'topup_package_not_found',
        'Gói topup không có cho eSIM này.',
      );
    }
    const { balanceVnd } = await this.balance(caller);
    if (pkg.agentVnd > balanceVnd) {
      throw new PartnerApiError(
        HttpStatus.PAYMENT_REQUIRED,
        'insufficient_balance',
        'Số dư ví sandbox không đủ.',
        {
          requiredVnd: pkg.agentVnd,
          balanceVnd,
        },
      );
    }
    const orderNumber = `TEST-TOPUP-${this.stamp()}-${this.code(6)}`;
    await this.dataSource.query(
      `INSERT INTO partner_api_sandbox_order
         ("partnerId", "orderNumber", "orderType", status, "externalRef", "targetIccid", items, "totalVnd")
       VALUES ($1, $2, 'TOPUP', 'completed', $3, $4, $5, $6)`,
      [
        caller.partnerId,
        orderNumber,
        input.externalRef ?? null,
        iccid,
        JSON.stringify([
          {
            itemId: 1,
            planId: 0,
            planCode: pkg.packageId,
            planName: pkg.name,
            dataText: pkg.dataText,
            days: null,
            quantity: 1,
            unitPriceVnd: pkg.agentVnd,
            totalVnd: pkg.agentVnd,
            dataMb: null,
            durationDays: pkg.durationDays,
            planType: pkg.isUnlimited ? 'unlimited' : 'fixed',
            supportsTopup: true,
          },
        ]),
        pkg.agentVnd,
      ],
    );
    const order = await this.getOrder(caller, orderNumber);
    await this.emit(
      caller.partnerId,
      'order.created',
      `order.created:${orderNumber}`,
      { order },
    );
    await this.afterStateChange(caller, orderNumber);
    return order;
  }

  async resendEsimEmail(caller: PartnerApiCaller, iccid: string) {
    await this.getEsim(caller, iccid);
    return { iccid, sent: 1 };
  }

  async reportEsim(
    caller: PartnerApiCaller,
    iccid: string,
    input: { kind: 'fault' | 'refund'; reason: string },
  ) {
    await this.getEsim(caller, iccid);
    return {
      reportId: 0,
      iccid,
      kind: input.kind,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
  }

  /** Everything a test key made, gone; the balance back to 100,000,000 đ. */
  async reset(caller: PartnerApiCaller) {
    const [{ n }] = await this.dataSource.query(
      `WITH d AS (DELETE FROM partner_api_sandbox_order WHERE "partnerId" = $1 RETURNING 1)
       SELECT count(*)::int AS n FROM d`,
      [caller.partnerId],
    );
    await this.dataSource.query(
      `DELETE FROM partner_api_event WHERE "partnerId" = $1 AND mode = 'test'`,
      [caller.partnerId],
    );
    await this.dataSource.query(
      `DELETE FROM partner_api_idempotency WHERE "partnerId" = $1 AND mode = 'test'`,
      [caller.partnerId],
    );
    return { deletedOrders: Number(n), balanceVnd: SANDBOX_BALANCE_VND };
  }

  // ---------------------------------------------------------------- ids

  private stamp(): string {
    const d = new Date(Date.now() + 7 * 3600_000);
    return d
      .toISOString()
      .replace(/[-:TZ.]/g, '')
      .slice(2, 17);
  }

  private code(length: number): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let out = '';
    for (let i = 0; i < length; i++) out += chars[randomInt(chars.length)];
    return out;
  }

  /** 19 digits starting 8999 — a range no real operator uses. */
  private iccid(): string {
    let out = '8999';
    for (let i = 0; i < 15; i++) out += String(randomInt(10));
    return out;
  }
}
