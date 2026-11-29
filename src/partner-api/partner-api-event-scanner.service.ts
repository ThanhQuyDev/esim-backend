import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { PartnerWalletTransactionTypeEnum } from '../partners/partners.enum';
import { PartnerApiEventsService } from './partner-api-events.service';
import { PartnerApiService } from './partner-api.service';
import type { PartnerApiCaller } from './partner-api.types';

const REVERSAL = PartnerWalletTransactionTypeEnum.ORDER_PURCHASE_REVERSAL;

/**
 * Turns what happened to a partner's orders into events, once a minute.
 *
 * Orders change in many places — the supplier's webhook, the provisioning
 * retry, an admin's refund — and none of them knows about the partner API.
 * Rather than touch each, this looks at the result: an order that has become
 * complete, an eSIM that has its QR code, a refund on the wallet. The event's
 * dedupe key makes each one happen once however often it is seen.
 *
 * Only partners with the API switched on, only orders since it was switched
 * on, only what changed in the last three days.
 */
@Injectable()
export class PartnerApiEventScannerService {
  private readonly logger = new Logger(PartnerApiEventScannerService.name);
  private running = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly api: PartnerApiService,
    private readonly events: PartnerApiEventsService,
  ) {}

  @Interval(60_000)
  async scan(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const partners: { id: number; userId: number; since: Date }[] =
        await this.dataSource.query(
          `SELECT id, "userId", COALESCE("apiEnabledAt", now()) AS since
             FROM partner
            WHERE "apiEnabled" AND "deletedAt" IS NULL`,
        );
      for (const p of partners) {
        try {
          await this.scanPartner(p);
        } catch (err) {
          this.logger.error(`scan partner ${p.id}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  async scanPartner(p: { id: number; userId: number; since: Date }) {
    const caller: PartnerApiCaller = {
      partnerId: Number(p.id),
      userId: Number(p.userId),
      keyId: 0,
      mode: 'live',
      partnerName: '',
    };

    const orders: {
      orderNumber: string;
      orderType: string;
      status: string;
      quantity: number;
      esimCount: number;
      refundedVnd: string;
    }[] = await this.dataSource.query(
      `SELECT o."orderNumber", o."orderType", o.status,
              (SELECT COALESCE(SUM(oi.quantity), 0)::int FROM order_item oi WHERE oi."orderId" = o.id) AS quantity,
              (SELECT count(*)::int FROM esim e JOIN order_item oi ON oi.id = e."orderItemId"
                WHERE oi."orderId" = o.id AND e."deletedAt" IS NULL) AS "esimCount",
              (SELECT COALESCE(SUM(t."amountVnd"), 0) FROM partner_wallet_transaction t
                WHERE t."orderId" = o.id AND t.type = '${REVERSAL}') AS "refundedVnd"
         FROM "order" o
        WHERE o."userId" = $1 AND o."deletedAt" IS NULL
          AND o."paymentMethod" = 'partner_wallet'
          AND o."createdAt" >= $2
          AND (o."updatedAt" > now() - interval '3 days'
               OR o."createdAt" > now() - interval '3 days'
               OR EXISTS (SELECT 1 FROM partner_wallet_transaction t
                           WHERE t."orderId" = o.id AND t."createdAt" > now() - interval '3 days'))`,
      [p.userId, p.since],
    );

    type Wanted = {
      key: string;
      type: string;
      orderNumber?: string;
      iccid?: string;
    };
    const wanted: Wanted[] = [];
    for (const o of orders) {
      const topup = o.orderType === 'TOPUP';
      const s = String(o.status ?? '').toLowerCase();
      const done = topup
        ? s === 'completed'
        : (o.quantity > 0 && o.esimCount >= o.quantity) || s === 'completed';
      const failed = s === 'failed' || s === 'manual_intervention';
      const n = o.orderNumber;
      if (s === 'cancelled' || s === 'canceled') {
        wanted.push({
          key: `order.cancelled:${n}`,
          type: 'order.cancelled',
          orderNumber: n,
        });
      } else if (done) {
        wanted.push(
          topup
            ? {
                key: `topup.completed:${n}`,
                type: 'topup.completed',
                orderNumber: n,
              }
            : {
                key: `order.completed:${n}`,
                type: 'order.completed',
                orderNumber: n,
              },
        );
      } else if (failed) {
        wanted.push(
          topup
            ? { key: `topup.failed:${n}`, type: 'topup.failed', orderNumber: n }
            : {
                key: `order.failed:${n}`,
                type: 'order.failed',
                orderNumber: n,
              },
        );
      }
      // Each new refunded total is its own event: one eSIM refunded, then
      // another, are two.
      const refunded = Number(o.refundedVnd ?? 0);
      if (refunded > 0) {
        wanted.push({
          key: `order.refunded:${n}:${refunded}`,
          type: 'order.refunded',
          orderNumber: n,
        });
      }
    }

    const esims: {
      iccid: string;
      orderNumber: string;
      ready: boolean;
      activated: boolean;
    }[] = await this.dataSource.query(
      `SELECT e.iccid, o."orderNumber",
                (e.lpa IS NOT NULL OR e."activationCode" IS NOT NULL) AS ready,
                (e."activatedAt" IS NOT NULL) AS activated
           FROM esim e
           JOIN order_item oi ON oi.id = e."orderItemId"
           JOIN "order" o ON o.id = oi."orderId"
          WHERE o."userId" = $1 AND o."deletedAt" IS NULL AND e."deletedAt" IS NULL
            AND o."paymentMethod" = 'partner_wallet'
            AND o."createdAt" >= $2
            AND (e."createdAt" > now() - interval '3 days'
                 OR e."updatedAt" > now() - interval '3 days')`,
      [p.userId, p.since],
    );
    for (const e of esims) {
      if (e.ready)
        wanted.push({
          key: `esim.ready:${e.iccid}`,
          type: 'esim.ready',
          iccid: e.iccid,
        });
      if (e.activated)
        wanted.push({
          key: `esim.activated:${e.iccid}`,
          type: 'esim.activated',
          iccid: e.iccid,
        });
    }

    const seen = await this.events.existing(
      caller.partnerId,
      'live',
      wanted.map((w) => w.key),
    );
    const todo = wanted.filter((w) => !seen.has(w.key));
    // eSIM events first: "order.completed" after its eSIMs is the order a
    // partner's code expects.
    todo.sort((a, b) => Number(!!b.iccid) - Number(!!a.iccid));
    for (const w of todo.slice(0, 500)) {
      try {
        const data = w.iccid
          ? { esim: await this.api.getEsim(caller, w.iccid) }
          : { order: await this.api.getOrder(caller, w.orderNumber!) };
        await this.events.emit(caller.partnerId, 'live', w.type, w.key, data);
      } catch (err) {
        this.logger.warn(`event ${w.key}: ${(err as Error).message}`);
      }
    }
  }
}
