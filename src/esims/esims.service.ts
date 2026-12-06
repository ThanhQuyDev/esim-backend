import { buildEsimPackages, type EsimPackage } from './esim-packages';
import { DataSource } from 'typeorm';
import { lpaOf } from './lpa';
import { PlansService } from '../plans/plans.service';
import { derivedExpiry } from './daily-cycle';
import {
  HttpStatus,
  Inject,
  Optional,
  Injectable,
  Logger,
  UnprocessableEntityException,
  forwardRef,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { CreateEsimDto } from './dto/create-esim.dto';
import { UpdateEsimDto } from './dto/update-esim.dto';
import { NullableType } from '../utils/types/nullable.type';
import { FilterEsimDto, SortEsimDto } from './dto/query-esim.dto';
import { EsimRepository } from './infrastructure/persistence/esim.repository';
import { Esim, EsimOwnerPartner } from './domain/esim';
import { IPaginationOptions } from '../utils/types/pagination-options';
import { AiraloService } from '../esim-providers/airalo/airalo.service';
import { EsimAccessService } from '../esim-providers/esimaccess/esimaccess.service';
import {
  GadgetKoreaService,
  parseGadgetKoreaUsageMb,
  parseGadgetKoreaUtc,
  gadgetKoreaDeviceFacts,
} from '../esim-providers/gadgetkorea/gadgetkorea.service';
import { MicroEsimService } from '../esim-providers/microesim/microesim.service';
import { BillionService } from '../esim-providers/billion/billion.service';
import { billionUsageResult } from './billion-usage';
import {
  billionTimeline,
  esimAccessTimeline,
  microEsimTimeline,
  zonelessUtcToIso,
  sizeToMb,
  utc8ToIso,
} from './provider-timeline';

/** Airalo's voice / text counters, when its usage reply carries them (#015). */
function minutesAndTexts(usage: {
  total_voice?: number | null;
  remaining_voice?: number | null;
  total_text?: number | null;
  remaining_text?: number | null;
}): Partial<DataUsageResult> {
  const num = (v: unknown) =>
    v === null || v === undefined || !Number.isFinite(Number(v))
      ? null
      : Number(v);
  return {
    voiceTotal: num(usage.total_voice),
    voiceRemaining: num(usage.remaining_voice),
    smsTotal: num(usage.total_text),
    smsRemaining: num(usage.remaining_text),
  };
}

export interface DataUsageResult {
  /**
   * Call minutes / SMS the provider reports for the eSIM (#015, test round 4),
   * where it does — Airalo is the only supplier selling voice + SMS plans and
   * its usage API gives total and remaining for both. Absent elsewhere.
   */
  voiceTotal?: number | null;
  voiceRemaining?: number | null;
  smsTotal?: number | null;
  smsRemaining?: number | null;
  remaining: number | null;
  total: number;
  dataUsed: number;
  expiredAt: string | null;
  isUnlimited: boolean;
  status: string;
  lastUpdateTime: string | null;
  /**
   * When the eSIM first connected to a network. Null until it has been
   * activated — which is exactly what the profile page needs to say "chưa kích
   * hoạt" instead of showing a countdown that has not started (#062).
   */
  activatedAt?: string | null;
  /**
   * `activatedAt` is worked out from the supplier's own figures, not the
   * moment a poll first saw the eSIM in use, so it corrects a stored one
   * (vande-0612 #010).
   */
  activatedAtExact?: boolean;
  /** Added to a phone (downloaded / installed) at (vande #011). */
  installedAt?: string | null;
  /** The phone's EID and model, once the supplier reports them (vande #011). */
  eid?: string | null;
  deviceModel?: string | null;
  /** Plan length in days, so the page can draw a time bar like the data bar. */
  durationDays?: number | null;
  /**
   * How the plan's days are counted (vande #075): 24 hours from the first
   * connection, or the supplier's calendar day in `dailyResetUtcOffset`.
   * Null when the supplier has not said.
   */
  dailyResetPolicy?: string | null;
  dailyResetUtcOffset?: number | null;
  /** "fixed" / "daily"…: whether there is a daily allowance to reset. */
  planType?: string | null;
  /**
   * False when nothing real is known about consumption — the provider has no
   * usage API (Viettel and other local inventory) or the eSIM lacks the ids
   * needed to ask. The page then says so instead of drawing a full bar (#027).
   */
  usageAvailable?: boolean;
}

/** "5 GB" / "500 MB" — a top-up's data as the order stores it — in MB. */
export function topupDataMb(text: string | null | undefined): number {
  const m = String(text ?? '')
    .replace(',', '.')
    .match(/([0-9]+(?:\.[0-9]+)?)\s*(GB|MB)/i);
  if (!m) return 0;
  const n = Number(m[1]);
  return m[2].toUpperCase() === 'GB' ? Math.round(n * 1024) : Math.round(n);
}

/** The later of two dates, as an ISO string; null when neither is known. */
export function laterExpiry(
  a: string | Date | null | undefined,
  b: string | Date | null | undefined,
): string | null {
  const times = [a, b]
    .filter(Boolean)
    .map((value) => new Date(value as string | Date).getTime())
    .filter((time) => !Number.isNaN(time));
  return times.length ? new Date(Math.max(...times)).toISOString() : null;
}

@Injectable()
export class EsimsService {
  private readonly logger = new Logger(EsimsService.name);

  constructor(
    private readonly esimsRepository: EsimRepository,
    private readonly airaloService: AiraloService,
    private readonly esimAccessService: EsimAccessService,
    private readonly gadgetKoreaService: GadgetKoreaService,
    @Inject(forwardRef(() => MicroEsimService))
    private readonly microEsimService: MicroEsimService,
    @Inject(forwardRef(() => BillionService))
    private readonly billionService: BillionService,
    @Optional() private readonly plansService?: PlansService,
    // The plan and the top-ups behind an eSIM's total (doitac-3010 #006).
    @Optional() private readonly dataSource?: DataSource,
  ) {}

  /**
   * An eSIM attached to an order item was created BECAUSE a customer bought it,
   * so it must read as `sold` — never `available`.
   *
   * Only Viettel / local inventory is uploaded ahead of time and genuinely sits
   * `available` until someone buys it. Every API provider (esimaccess, airalo,
   * gadgetkorea, billion, microesim) provisions on purchase,
   * and each of those integrations passed `status: 'available'` — so the CMS
   * listed sold eSIMs as unsold stock. Applying the rule here instead of at the
   * dozen call sites means the next provider integration cannot get it wrong.
   *
   * `refunded` is never overwritten: a late provider callback must not
   * resurrect an eSIM that has already been refunded.
   */
  private resolveDeliveredStatus(
    status: string | null | undefined,
    orderItemId: number | null | undefined,
    currentStatus?: string | null,
  ): string | undefined {
    if (currentStatus === 'refunded') return undefined;
    if (status === undefined || status === null) return status ?? undefined;
    if (status === 'available' && orderItemId != null) return 'sold';
    return status;
  }

  async create(createEsimDto: CreateEsimDto): Promise<Esim> {
    const existingByIccid = await this.esimsRepository.findByIccid(
      createEsimDto.iccid,
    );
    if (existingByIccid) {
      throw new UnprocessableEntityException({
        status: HttpStatus.UNPROCESSABLE_ENTITY,
        errors: { iccid: 'iccidAlreadyExists' },
      });
    }

    return this.esimsRepository.create({
      orderItemId: createEsimDto.orderItemId ?? null,
      userId: createEsimDto.userId ?? null,
      planId: createEsimDto.planId ?? null,
      iccid: createEsimDto.iccid,
      smdpAddress: createEsimDto.smdpAddress ?? null,
      activationCode: createEsimDto.activationCode ?? null,
      lpa: createEsimDto.lpa ?? null,
      matchId: createEsimDto.matchId ?? null,
      qrcode: createEsimDto.qrcode ?? null,
      qrAccessToken: crypto.randomUUID(),
      directAppleInstallationUrl:
        createEsimDto.directAppleInstallationUrl ?? null,
      apnValue: createEsimDto.apnValue ?? null,
      isRoaming: createEsimDto.isRoaming ?? null,
      status:
        this.resolveDeliveredStatus(
          createEsimDto.status ?? 'available',
          createEsimDto.orderItemId,
        ) ?? 'available',
      dataUsed: createEsimDto.dataUsed ?? null,
      dataTotal: createEsimDto.dataTotal ?? null,
      expiresAt: createEsimDto.expiresAt ?? null,
      activatedAt: createEsimDto.activatedAt ?? null,
      esimTranNo: createEsimDto.esimTranNo ?? null,
      provider: createEsimDto.provider ?? null,
      phoneNumber: createEsimDto.phoneNumber ?? null,
    });
  }

  async findManyWithPagination({
    filterOptions,
    sortOptions,
    paginationOptions,
  }: {
    filterOptions?: FilterEsimDto | null;
    sortOptions?: SortEsimDto[] | null;
    paginationOptions: IPaginationOptions;
  }): Promise<[Esim[], number]> {
    const [esims, count] = await this.esimsRepository.findManyWithPagination({
      filterOptions,
      sortOptions,
      paginationOptions,
    });
    return [await this.attachTopupInfo(esims), count];
  }

  /**
   * Mark which eSIMs have been topped up (#025).
   *
   * One extra query for the page, not one per row, and keyed on ICCID because
   * that is what a topup order records.
   */
  async attachTopupInfo(esims: Esim[]): Promise<Esim[]> {
    const iccids = esims.map((esim) => esim.iccid).filter(Boolean);
    if (iccids.length === 0) return esims;

    const topups = await this.esimsRepository.countTopupsByIccids(iccids);
    // The purchase order, shown above the ICCID so the customer can quote it
    // for support or warranty (#025, test round 4).
    const orderNumbers =
      await this.esimsRepository.findOrderNumbersByOrderItemIds(
        esims
          .map((esim) => Number(esim.orderItemId))
          .filter((id) => Number.isInteger(id) && id > 0),
      );

    // A day pass sold for 5 days: the plan itself says 1 (vande-0411 #035).
    const chosenDays = await this.esimsRepository.findChosenDaysByIds(
      esims.map((esim) => esim.id),
    );

    return esims.map((esim) => {
      const info = topups.get(esim.iccid);
      return {
        ...esim,
        chosenDays: chosenDays.get(Number(esim.id)) ?? null,
        orderNumber:
          esim.orderItemId != null
            ? (orderNumbers.get(Number(esim.orderItemId)) ?? null)
            : null,
        topupCount: info?.count ?? 0,
        lastTopupAt: info?.lastAt ?? null,
        // The package names come from the same rolled-up query, so the customer's
        // profile can name what was topped up without a second round trip (#031).
        topupPackageNames: info?.packageNames ?? null,
        addedDays: info?.addedDays ?? 0,
        addedDataMb: (info?.dataTexts ?? []).reduce(
          (sum, text) => sum + topupDataMb(text),
          0,
        ),
      };
    });
  }

  /**
   * The topups applied to each of a customer's eSIMs, for the "Thông tin nạp
   * thêm" block of their profile (#030, test round 4). Only what the customer
   * bought — package, data, days, date — never our cost.
   */
  async attachCustomerTopups(esims: Esim[]): Promise<Esim[]> {
    return Promise.all(
      esims.map(async (esim) => {
        if (!esim.topupCount || !esim.iccid) return esim;
        const rows = await this.esimsRepository.findTopupsByIccid(esim.iccid);
        const line = await this.esimsRepository.findBaseOrderLine(esim.id);
        const chosenDays = await this.esimsRepository.findChosenDays(esim.id);
        return {
          ...esim,
          packages: buildEsimPackages({
            ...esim,
            chosenDays,
            baseLine: line,
            topups: rows,
          }),
          topups: rows.map((row) => ({
            orderId: row.orderId,
            orderNumber: row.orderNumber,
            packageId: row.packageId,
            packageName: row.packageName,
            dataText: row.dataText,
            durationDays: row.durationDays,
            isUnlimited: row.isUnlimited,
            createdAt: row.createdAt,
          })) as Esim['topups'],
        };
      }),
    );
  }

  /**
   * The packages for the public lookup page, where anyone holding the ICCID
   * reads them: no order references, and no price on what a distribution
   * partner bought, since that is their wholesale price and the reader their
   * customer (vande-0411 #020).
   */
  async publicPackagesOf(esim: Esim): Promise<{
    packages: Omit<EsimPackage, 'orderId' | 'orderNumber'>[];
    topupCount: number;
  }> {
    const line = await this.esimsRepository.findBaseOrderLine(esim.id);
    return {
      topupCount: esim.topupCount ?? 0,
      packages: (esim.topupCount ? (esim.packages ?? []) : []).map((pkg) => {
        const { orderId, orderNumber, ...shown } = pkg;
        void orderId;
        void orderNumber;
        return {
          ...shown,
          vndPrice: line?.soldToDistributor ? null : pkg.vndPrice,
        };
      }),
    };
  }

  /** The topups and add-ons bought for this eSIM that went through. */
  findTopupsByIccid(iccid: string) {
    return this.esimsRepository.findTopupsByIccid(iccid);
  }

  findById(id: Esim['id']): Promise<NullableType<Esim>> {
    return this.esimsRepository.findById(id);
  }

  /** Refund requests sent to the supplier for this eSIM (vande-0411 #009). */
  private async supplierRefundsOf(iccid: string | null | undefined) {
    if (!this.dataSource || !iccid) return [];
    try {
      const rows: {
        supplier: string;
        requestId: string;
        status: string;
        note: string | null;
        createdAt: Date;
        updatedAt: Date;
      }[] = await this.dataSource.query(
        `SELECT 'Airalo' AS supplier, "refundId" AS "requestId", status,
                "statusText" AS note, "createdAt", "updatedAt"
           FROM airalo_refund_request
          WHERE $1 = ANY(string_to_array(iccids, ', '))
         UNION ALL
         SELECT 'Billion', "afterSaleId", status, opinion, "createdAt", "updatedAt"
           FROM billion_after_sale
          WHERE $1 = ANY(string_to_array(iccids, ', '))
          ORDER BY "createdAt" DESC`,
        [iccid],
      );
      return rows;
    } catch {
      return [];
    }
  }

  async findByIdWithRelations(id: Esim['id']): Promise<NullableType<Esim>> {
    const esim = await this.esimsRepository.findByIdWithRelations(id);
    if (!esim) return null;
    const [withTopup] = await this.attachTopupInfo([esim]);
    // The detail also lists WHICH packages were applied and at what price (#026);
    // the list view only needs the count.
    const topups = await this.esimsRepository.findTopupsByIccid(esim.iccid);
    // A day pass sold for N days: the plan says 1 day (vande #006).
    const chosenDays = await this.esimsRepository.findChosenDays(esim.id);
    // TikTok & AI support of its plan, as the plan list judges it (vande #022).
    const plan =
      withTopup.plan && this.plansService
        ? ((await this.plansService.withAppSupport([withTopup.plan]))[0] ??
          withTopup.plan)
        : withTopup.plan;
    const supplierRefunds = await this.supplierRefundsOf(esim.iccid);
    const ownerPartner = await this.ownerPartnerOf(
      Number(esim.user?.id) || null,
    );
    const baseLine = await this.esimsRepository.findBaseOrderLine(esim.id);
    const packages = buildEsimPackages({
      ...withTopup,
      plan,
      chosenDays,
      baseLine,
      topups,
    });
    return {
      ...withTopup,
      plan,
      topups,
      chosenDays,
      supplierRefunds,
      packages,
      ownerPartner,
    };
  }

  /**
   * The distribution / API partner an account belongs to (vande-2011 #027),
   * or null for a customer. A marketing partner buys as a customer would.
   */
  private async ownerPartnerOf(
    userId: number | null | undefined,
  ): Promise<EsimOwnerPartner | null> {
    if (!this.dataSource || !userId) return null;
    try {
      const [row]: {
        id: number;
        legalType: string | null;
        companyName: string | null;
        contactName: string | null;
        contactEmail: string | null;
        contactPhone: string | null;
        requestedType: string | null;
        status: string;
      }[] = await this.dataSource.query(
        `SELECT id, "legalType", "companyName", "contactName", "contactEmail",
                "contactPhone", "requestedType", status
           FROM partner
          WHERE "userId" = $1 AND "partnerType" = 'distribution'
            AND "deletedAt" IS NULL
          LIMIT 1`,
        [userId],
      );
      if (!row) return null;
      const company = row.companyName?.trim();
      const name =
        (row.legalType === 'company' && company) ||
        row.contactName?.trim() ||
        company ||
        `Đối tác #${row.id}`;
      return {
        id: row.id,
        name,
        email: row.contactEmail ?? null,
        phone: row.contactPhone ?? null,
        type: row.requestedType === 'api' ? 'api' : 'distribution',
        status: row.status,
      };
    } catch {
      return null;
    }
  }

  /**
   * The supplier's order reference on the eSIM's order line — Billion's F040
   * `orderId`, MicroEsim's `topup_id` (vande #081).
   */
  findOrderRequestId(id: Esim['id']): Promise<string | null> {
    return this.esimsRepository.findOrderRequestId(id);
  }

  findByIccid(iccid: Esim['iccid']): Promise<NullableType<Esim>> {
    return this.esimsRepository.findByIccid(iccid);
  }

  findByOrderItemIds(orderItemIds: number[]): Promise<Esim[]> {
    return this.esimsRepository.findByOrderItemIds(orderItemIds);
  }

  findAvailableByPlanId(planId: number, limit: number): Promise<Esim[]> {
    return this.esimsRepository.findAvailableByPlanId(planId, limit);
  }

  async update(
    id: Esim['id'],
    updateEsimDto: UpdateEsimDto,
  ): Promise<Esim | null> {
    if (updateEsimDto.iccid) {
      const existingByIccid = await this.esimsRepository.findByIccid(
        updateEsimDto.iccid,
      );
      if (existingByIccid && existingByIccid.id !== Number(id)) {
        throw new UnprocessableEntityException({
          status: HttpStatus.UNPROCESSABLE_ENTITY,
          errors: { iccid: 'iccidAlreadyExists' },
        });
      }
    }

    // Provider callbacks re-send `status: 'available'` when they refresh an
    // eSIM's QR data, which would knock an already-sold eSIM back to unsold.
    // Only look the row up when a status is actually being written.
    let status = updateEsimDto.status;
    if (status !== undefined) {
      const current = await this.esimsRepository.findById(id);
      status = this.resolveDeliveredStatus(
        status,
        updateEsimDto.orderItemId ?? current?.orderItemId,
        current?.status,
      );
    }

    return this.esimsRepository.update(id, {
      orderItemId: updateEsimDto.orderItemId,
      userId: updateEsimDto.userId,
      planId: updateEsimDto.planId,
      iccid: updateEsimDto.iccid,
      smdpAddress: updateEsimDto.smdpAddress,
      activationCode: updateEsimDto.activationCode,
      status,
      dataUsed: updateEsimDto.dataUsed,
      dataTotal: updateEsimDto.dataTotal,
      expiresAt: updateEsimDto.expiresAt,
      activatedAt: updateEsimDto.activatedAt,
      esimTranNo: updateEsimDto.esimTranNo,
      provider: updateEsimDto.provider,
      phoneNumber: updateEsimDto.phoneNumber,
    });
  }

  /** The dates of a local eSIM once sold (vande-0411 #046). */
  stampLocalSale(
    id: Esim['id'],
    dates: {
      createdAt: Date;
      installedAt: Date;
      activatedAt: Date;
      expiresAt?: Date;
    },
  ): Promise<void> {
    return this.esimsRepository.stampLocalSale(id, dates);
  }

  async remove(id: Esim['id']): Promise<void> {
    await this.esimsRepository.remove(id);
  }

  removeMany(ids: Esim['id'][]): Promise<number> {
    return this.esimsRepository.removeMany(ids);
  }

  /**
   * Bulk-mark every eSIM tied to the given order's items as `refunded`.
   * Returns the number of rows updated.
   */
  markRefundedByOrderId(orderId: number): Promise<number> {
    return this.esimsRepository.markRefundedByOrderId(orderId);
  }

  /**
   * Data usage plus the activation timeline the profile page needs (#062).
   *
   * Providers report data, but most report nothing about WHEN the eSIM started
   * — so the page had no way to show time remaining and always printed "—".
   * The activation moment and the expiry are filled in here from what the cron
   * has recorded, and derived from the plan length when the provider gives no
   * expiry of its own.
   */
  async getDataUsage(esim: Esim): Promise<DataUsageResult> {
    const usage = await this.fetchProviderUsage(esim);
    return this.withTimeline(esim, usage);
  }

  private async fetchProviderUsage(esim: Esim): Promise<DataUsageResult> {
    if (esim.provider === 'airalo') {
      // Airalo answered 429 a moment ago: show what we have rather than ask
      // again and keep the limit hit for the orders (vande-2011 #003).
      if (this.airaloService?.isRateLimited?.())
        return this.fallbackFromDb(esim);
      try {
        const usage = await this.airaloService.getDataUsage(esim.iccid);
        const airaloTotal = Number(usage.total) || 0;
        const airaloRemaining = Number(usage.remaining);
        const result: DataUsageResult = {
          remaining:
            usage.is_unlimited || !Number.isFinite(airaloRemaining)
              ? null
              : Math.max(0, airaloRemaining),
          total: airaloTotal,
          // An unlimited plan reports no meaningful remaining figure; subtracting
          // it produced NaN or a negative "used" (#027).
          dataUsed:
            Number.isFinite(airaloRemaining) && airaloTotal > 0
              ? Math.max(0, airaloTotal - airaloRemaining)
              : 0,
          expiredAt: zonelessUtcToIso(usage.expired_at),
          isUnlimited: usage.is_unlimited,
          status: usage.status,
          lastUpdateTime: null,
          ...minutesAndTexts(usage),
        };
        const activatedAt = await this.airaloActivation(esim, result);
        if (activatedAt) {
          result.activatedAt = activatedAt;
          result.activatedAtExact = true;
        }
        await this.persistUsageSnapshot(esim, result);
        return result;
      } catch (err) {
        // A 429 here was invisible: the page just kept its old figures
        // (vande-0411 #037).
        this.logger?.warn(
          `Airalo usage for eSIM ${esim.id}: ${(err as Error).message}`,
        );
        return this.fallbackFromDb(esim);
      }
    }

    if (esim.provider === 'esimaccess') {
      if (!esim.esimTranNo) {
        // Without the id the provider cannot be asked; show what we stored
        // rather than an error panel (#027).
        return this.fallbackFromDb(esim);
      }
      try {
        const usage = await this.esimAccessService.getDataUsage(
          esim.esimTranNo,
        );
        const bytesToMb = (bytes: number) =>
          Math.round((bytes / (1024 * 1024)) * 100) / 100;
        // No usage yet (installed, not activated): what we stored, and the
        // install time and EID are still asked for below (vande-0612 #007).
        const result: DataUsageResult = usage
          ? {
              remaining: bytesToMb(usage.totalData - usage.dataUsage),
              total: bytesToMb(usage.totalData),
              dataUsed: bytesToMb(usage.dataUsage),
              expiredAt: null,
              isUnlimited: false,
              // eSIM Access's usage endpoint reports no status, and hardcoding
              // ACTIVE meant `persistUsageSnapshot` stamped an activation date
              // the first time we merely POLLED — starting the customer's
              // countdown before they had used the eSIM. Data actually
              // consumed is the proof it connected; an eSIM already marked
              // active stays active.
              status:
                usage.dataUsage > 0 || esim.activatedAt
                  ? 'ACTIVE'
                  : 'NOT_ACTIVE',
              lastUpdateTime: usage.lastUpdateTime,
            }
          : this.fallbackFromDb(esim);
        // Install / activation / expiry and the EID come from /esim/query,
        // asked only while one of them is still missing (vande #011).
        if (this.needsTimeline(esim)) {
          try {
            const orderNo = await this.esimsRepository.findOrderRequestId(
              esim.id,
            );
            if (orderNo) {
              const items = await this.esimAccessService.queryEsims(orderNo);
              const facts = esimAccessTimeline(
                items.find((i) => i.iccid === esim.iccid) ??
                  items.find((i) => i.esimTranNo === esim.esimTranNo),
              );
              Object.assign(result, {
                installedAt: facts.installedAt,
                activatedAt: facts.activatedAt,
                expiredAt: facts.expiredAt ?? result.expiredAt,
                eid: facts.eid,
              });
              if (facts.activatedAt) result.status = 'ACTIVE';
            }
          } catch (err) {
            this.logger.warn(
              `eSIM Access timeline for eSIM ${esim.id}: ${(err as Error).message}`,
            );
          }
        }
        await this.persistUsageSnapshot(esim, result);
        return result;
      } catch {
        return this.fallbackFromDb(esim);
      }
    }

    if (esim.provider === 'gadgetkorea') {
      // For gadgetkorea, the topupId is stored as orderRequestId in order-item
      // We need to find the order-item associated with this esim
      const esimWithRelations =
        await this.esimsRepository.findByIdWithRelations(esim.id);
      // The webhook now also records the topupId on the eSIM itself, so an eSIM
      // whose order item link is missing can still be looked up (#028).
      const orderRequestId =
        (await this.esimsRepository.findOrderRequestId(esim.id)) ??
        esim.esimTranNo ??
        null;
      if (!orderRequestId) {
        return this.fallbackFromDb(esim);
      }
      try {
        const usage =
          await this.gadgetKoreaService.getDataUsage(orderRequestId);
        const dataUsedMb = parseGadgetKoreaUsageMb(usage.usage);
        // Gadget Korea reports what has been USED but never the package size, so
        // `total: 0` left the customer's page with an empty bar and "0 GB" — the
        // plan is the only place that knows how big the package is (#065).
        const totalMb = Number(esimWithRelations?.plan?.dataMb ?? 0) || 0;
        const activeTime = parseGadgetKoreaUtc(usage.activeTime);
        const result: DataUsageResult = {
          remaining: totalMb > 0 ? Math.max(0, totalMb - dataUsedMb) : null,
          total: totalMb,
          dataUsed: dataUsedMb,
          expiredAt: parseGadgetKoreaUtc(usage.expireTime),
          isUnlimited: false,
          // `NOT_ACTIVE` is the wording every other provider uses, and what the
          // profile page knows how to translate.
          status: activeTime ? 'ACTIVE' : 'NOT_ACTIVE',
          // Gadget Korea is the one provider that reports the real activation
          // moment; keep it instead of guessing "now" on the first poll.
          activatedAt: activeTime,
          lastUpdateTime: null,
        };
        // The phone it reached, asked until known (vande-0411 #036). Never at
        // the cost of the usage figures just read.
        if (!esim.eid || !esim.installedAt || !esim.deviceModel) {
          try {
            Object.assign(
              result,
              gadgetKoreaDeviceFacts(
                await this.gadgetKoreaService.getDeviceInfo(esim.iccid),
              ),
            );
          } catch (err) {
            this.logger.warn(
              `Gadget Korea device for eSIM ${esim.id}: ${(err as Error).message}`,
            );
          }
        }
        await this.persistUsageSnapshot(esim, result);
        return result;
      } catch {
        return this.fallbackFromDb(esim);
      }
    }

    if (esim.provider === 'microesim') {
      // MicroEsim needs both topup_id (order-item.orderRequestId) and
      // device_id (stored on esim.esimTranNo) to query device detail.
      const topupId = await this.esimsRepository.findOrderRequestId(esim.id);
      const deviceId = esim.esimTranNo;
      if (!topupId || !deviceId) {
        return this.fallbackFromDb(esim);
      }
      try {
        const detail = await this.microEsimService.getDeviceDetail(
          topupId,
          deviceId,
        );
        const dataUsedMb = sizeToMb(detail.data_usage);
        // MicroEsim never sends the package size; the plan knows it, like
        // Gadget Korea (#065). Its times are UTC+8 (vande #011).
        const stored = await this.esimsRepository.findByIdWithRelations(
          esim.id,
        );
        const totalMb = Number(stored?.plan?.dataMb ?? 0) || 0;
        const activatedAt = utc8ToIso(detail.active_time);
        const result: DataUsageResult = {
          remaining: totalMb > 0 ? Math.max(0, totalMb - dataUsedMb) : null,
          total: totalMb,
          dataUsed: dataUsedMb,
          expiredAt: utc8ToIso(detail.expire_time),
          isUnlimited: false,
          // A local profile never reports active_time (MicroEsim support):
          // data used is the proof it is running.
          status: activatedAt || dataUsedMb > 0 ? 'ACTIVE' : 'NOT_ACTIVE',
          activatedAt,
          lastUpdateTime: null,
        };
        if (!esim.eid || !esim.installedAt) {
          try {
            Object.assign(
              result,
              microEsimTimeline(
                await this.microEsimService.getEventDetail(topupId, deviceId),
              ),
            );
          } catch (err) {
            this.logger.warn(
              `MicroEsim events for eSIM ${esim.id}: ${(err as Error).message}`,
            );
          }
        }
        await this.persistUsageSnapshot(esim, result);
        return result;
      } catch {
        return this.fallbackFromDb(esim);
      }
    }

    if (esim.provider === 'billion') {
      // BILLION F046 needs the main orderId (order-item.orderRequestId) and the
      // iccid. Usage is reported per sub-order: usageInfoList[].usageAmt in KB,
      // total quota in totalTraffic KB ('-1' = unlimited).
      // The relation loader never fetched `orderItem`, so this id was always
      // empty and Billion was never asked: usage, activation and expiry stayed
      // at their purchase-time values (vande #004, same for MicroEsim and
      // Gadget Korea).
      const orderId = await this.esimsRepository.findOrderRequestId(esim.id);
      const iccid = esim.iccid;
      if (!orderId || !iccid) {
        return this.fallbackFromDb(esim);
      }
      try {
        const detail = await this.billionService.getUsage(orderId, iccid);
        const result: DataUsageResult = billionUsageResult(
          detail.subOrderList?.[0],
        );
        // F042: when the eSIM reached the phone, and the phone's EID (#011).
        if (!esim.eid || !esim.installedAt) {
          try {
            Object.assign(
              result,
              billionTimeline(
                await this.billionService.getProfileStatus(iccid),
              ),
            );
          } catch (err) {
            this.logger.warn(
              `Billion F042 for eSIM ${esim.id}: ${(err as Error).message}`,
            );
          }
        }
        await this.persistUsageSnapshot(esim, result);
        return result;
      } catch {
        return this.fallbackFromDb(esim);
      }
    }

    // Viettel and other local inventory have no usage API at all. Answering 404
    // left the customer's tab reading "Không thể tải dữ liệu sử dụng" (#027).
    return this.fallbackFromDb(esim, false);
  }

  /**
   * What we last stored, for when the provider cannot be asked right now.
   *
   * `usageAvailable` defaults to whether a usage figure was ever recorded: an
   * eSIM the cron has polled before still has real numbers, one it never could
   * poll does not.
   */
  private fallbackFromDb(
    esim: Esim,
    usageAvailable: boolean = esim.dataUsed !== null &&
      esim.dataUsed !== undefined &&
      esim.dataUsed !== '',
  ): DataUsageResult {
    const total = esim.dataTotal ? parseFloat(esim.dataTotal) || 0 : 0;
    const dataUsed = esim.dataUsed ? parseFloat(esim.dataUsed) || 0 : 0;
    return {
      // Unknown, not zero, when the package size is unknown.
      remaining: total > 0 ? Math.max(0, total - dataUsed) : null,
      total,
      dataUsed,
      // The stored expiry is the last thing the cron learned from the provider;
      // returning null here threw it away and left the page with no dates at all.
      expiredAt: esim.expiresAt ? esim.expiresAt.toISOString() : null,
      isUnlimited: false,
      // The order status ("sold") is not a usage status; the page printed it raw.
      status: esim.activatedAt ? 'ACTIVE' : 'NOT_ACTIVE',
      lastUpdateTime: null,
      usageAvailable,
    };
  }

  /**
   * Fill in when the eSIM started and when it runs out (#062).
   *
   * Most providers report data but not time. What we do know is the moment the
   * eSIM first showed as in use — recorded by the usage cron — and how long the
   * plan lasts, and the plan's clock starts at that first connection. So an
   * expiry the provider does not give is derived from those two, and the page
   * can finally draw a time bar instead of printing "—".
   */
  private async withTimeline(
    esim: Esim,
    usage: DataUsageResult,
  ): Promise<DataUsageResult> {
    // Re-read: `persistUsageSnapshot` may have just stamped the activation, and
    // the plan (for its duration) is not on the object the caller passed in.
    const stored = await this.esimsRepository.findByIdWithRelations(esim.id);
    const activatedAt = stored?.activatedAt ?? esim.activatedAt ?? null;
    // The days bought, then what the finished top-ups added: 7 + 15 is a
    // 22-day eSIM, on its progress bar too (vande-0411 #019).
    const [chosenDays, topups] = await Promise.all([
      this.esimsRepository.findChosenDays(esim.id),
      this.esimsRepository.countTopupsByIccids([esim.iccid]),
    ]);
    const addedDays = topups.get(esim.iccid)?.addedDays ?? 0;
    const durationDays =
      (chosenDays ?? (Number(stored?.plan?.durationDays ?? 0) || 0)) +
        addedDays || null;

    // A supplier reports the package running now, so after a top-up its date
    // can be earlier than the eSIM's own.
    let expiredAt =
      usage.expiredAt ??
      (stored?.expiresAt ? stored.expiresAt.toISOString() : null);
    if (addedDays > 0) {
      expiredAt = laterExpiry(expiredAt, stored?.expiresAt);
    }

    // Counted the way the plan counts its days (vande #075): a calendar-day
    // plan ends at midnight in its own timezone, not 24-hour blocks later.
    const policy = stored?.plan?.dailyResetPolicy ?? null;
    const utcOffset =
      stored?.plan?.dailyResetUtcOffset != null
        ? Number(stored.plan.dailyResetUtcOffset)
        : null;
    if (!expiredAt) {
      expiredAt =
        derivedExpiry(
          activatedAt,
          durationDays,
          policy,
          utcOffset,
        )?.toISOString() ?? null;
    }

    return {
      ...usage,
      expiredAt,
      activatedAt: activatedAt ? new Date(activatedAt).toISOString() : null,
      durationDays,
      dailyResetPolicy: policy,
      dailyResetUtcOffset: utcOffset,
      planType: stored?.plan?.type ?? null,
    };
  }

  /**
   * Providers that expose a usage/status API. Viettel and other local
   * inventory is uploaded from a spreadsheet and has nothing to poll.
   */
  private static readonly USAGE_REFRESH_PROVIDERS = [
    'airalo',
    'esimaccess',
    'gadgetkorea',
    'billion',
    'microesim',
  ];

  /** Cap per run so one sweep cannot hammer the provider APIs. */
  private static readonly USAGE_REFRESH_BATCH = 100;

  /**
   * Airalo calls per sweep (vande-2011 #003). Beta and production share one
   * Airalo account and both swept every eSIM every 5 minutes; the 429s that
   * followed refused the orders placed in between. The rest wait for the next
   * sweep (least recently checked first, so each still gets its turn).
   */
  private static readonly AIRALO_USAGE_PER_RUN = 25;

  /**
   * Refresh data usage, activation time and expiry for live eSIMs.
   *
   * Until now these numbers were only fetched when somebody opened an eSIM,
   * so the order screen showed whatever was written at purchase time — usually
   * 0 used and no activation date. Polling on a schedule is what makes the
   * order detail actually reflect reality.
   *
   * Errors are swallowed per eSIM: one provider being down must not stop the
   * rest of the sweep.
   */
  // Every 5 minutes (vande #011): the customer — and the admin answering them
  // — should see the eSIM installed, started and draining within minutes, as
  // they do on the supplier's own portal. Each run takes the 100 eSIMs least
  // recently refreshed; the extra timeline calls stop once the moments and the
  // EID are known.
  @Cron(CronExpression.EVERY_5_MINUTES)
  async refreshActiveEsimUsage(): Promise<void> {
    const esims = await this.esimsRepository.findDueForUsageRefresh(
      EsimsService.USAGE_REFRESH_PROVIDERS,
      EsimsService.USAGE_REFRESH_BATCH,
    );

    if (!esims.length) return;

    let refreshed = 0;
    let airaloCalls = 0;
    for (const esim of esims) {
      if (esim.provider === 'airalo') {
        // Over the share, or Airalo said 429: leave it for the next sweep
        // without marking it checked, so it stays first in line.
        if (
          airaloCalls >= EsimsService.AIRALO_USAGE_PER_RUN ||
          this.airaloService?.isRateLimited?.()
        ) {
          continue;
        }
        airaloCalls++;
      }
      try {
        await this.getDataUsage(esim);
        refreshed++;
      } catch (error) {
        this.logger.warn(
          `Usage refresh failed for eSIM ${esim.id} (${esim.provider}): ${(error as Error).message}`,
        );
      }
      // Whatever the answer, its turn is over.
      await this.esimsRepository.markUsageChecked(esim.id).catch(() => {});
    }

    this.logger.log(
      `Usage refresh: ${refreshed}/${esims.length} eSIMs updated`,
    );
  }

  /**
   * Fill in the LPA (and so the QR) of eSIMs that have none (vande-2011 #004).
   *
   * - The LPA is rebuilt from the SM-DP+ address and activation code when both
   *   are stored, and an HTML or padded LPA is cleaned.
   * - A MicroEsim eSIM with nothing at all is asked for again (`topupDetail`,
   *   a read): its first answers can come before the LPA is ready.
   *
   * Only eSIMs of the last 7 days that someone bought; returns how many got
   * an LPA.
   */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async repairMissingLpa(onlyEsimId?: number): Promise<number> {
    if (!this.dataSource) return 0;
    const rows: {
      id: number;
      provider: string | null;
      lpa: string | null;
      smdpAddress: string | null;
      activationCode: string | null;
      topupId: string | null;
    }[] = await this.dataSource.query(
      `SELECT e.id, e.provider, e.lpa, e."smdpAddress", e."activationCode",
              oi."orderRequestId" AS "topupId"
         FROM esim e
         LEFT JOIN order_item oi ON oi.id = e."orderItemId"
        WHERE e."deletedAt" IS NULL
          AND e."orderItemId" IS NOT NULL
          AND (e.lpa IS NULL OR e.lpa !~ $2)
          AND ($1::int IS NOT NULL OR e."createdAt" > now() - interval '7 days')
          AND ($1::int IS NULL OR e.id = $1)
        ORDER BY e.id
        LIMIT 200`,
      // A clean LPA: "LPA:1$<address>$<code>", no HTML, no spaces.
      [onlyEsimId ?? null, '^LPA:1[$][^$<> ]+[$][^$<> ]+$'],
    );
    let fixed = 0;
    const asked = new Set<string>();
    for (const row of rows) {
      let lpa = lpaOf(row);
      if (!lpa && row.provider === 'microesim' && row.topupId) {
        if (!asked.has(row.topupId)) {
          asked.add(row.topupId);
          try {
            await this.microEsimService.provisionFromTopupDetail(row.topupId);
          } catch (err) {
            this.logger.warn(
              `LPA repair: MicroEsim ${row.topupId}: ${(err as Error).message}`,
            );
          }
        }
        const [again] = await this.dataSource.query(
          `SELECT lpa, "smdpAddress", "activationCode" FROM esim WHERE id = $1`,
          [row.id],
        );
        lpa = again ? lpaOf(again) : null;
      }
      if (!lpa || lpa === row.lpa) continue;
      const [, smdp, code] = lpa.split('$');
      await this.dataSource.query(
        `UPDATE esim
            SET lpa = $2,
                "smdpAddress" = COALESCE(NULLIF("smdpAddress", ''), $3),
                "activationCode" = COALESCE(NULLIF("activationCode", ''), $4)
          WHERE id = $1`,
        [row.id, lpa, smdp, code],
      );
      fixed++;
    }
    if (fixed) this.logger.log(`LPA repair: ${fixed} eSIM(s) got their LPA`);
    return fixed;
  }

  /**
   * The partner reports still open on these eSIMs (vande-2011 #010), newest
   * first: a report is open while its ticket is not resolved or closed (or,
   * with no ticket, while it is pending) — the rule the partner portal uses.
   */
  async openPartnerReports(
    iccids: string[],
  ): Promise<Map<string, 'fault' | 'refund'>> {
    const map = new Map<string, 'fault' | 'refund'>();
    const list = iccids.filter(Boolean);
    if (!list.length || !this.dataSource) return map;
    const rows: { iccid: string; kind: string }[] = await this.dataSource.query(
      `SELECT DISTINCT ON (fr.iccid) fr.iccid, fr.kind
         FROM partner_esim_fault_report fr
         LEFT JOIN ticket ft ON ft.id = fr."ticketId"
        WHERE fr.iccid = ANY($1::text[])
          AND (CASE WHEN fr."ticketId" IS NOT NULL AND ft.id IS NOT NULL
                    THEN ft.status NOT IN ('resolved', 'closed')
                    ELSE fr.status = 'pending' END)
        ORDER BY fr.iccid, fr.id DESC`,
      [list],
    );
    for (const row of rows) {
      map.set(row.iccid, row.kind === 'refund' ? 'refund' : 'fault');
    }
    return map;
  }

  /**
   * "Lấy lại thông tin eSIM" (vande-2011 #004): the admin's button for one
   * eSIM. Reads from the supplier only; never buys or changes anything there.
   */
  async refetchEsimInfo(id: number): Promise<{ lpa: string | null }> {
    await this.repairMissingLpa(Number(id));
    const [row] = this.dataSource
      ? await this.dataSource.query(
          `SELECT lpa, "smdpAddress", "activationCode" FROM esim WHERE id = $1`,
          [Number(id)],
        )
      : [];
    return { lpa: row ? lpaOf(row) : null };
  }

  /**
   * Persist whatever the provider told us about the lifecycle of an eSIM.
   *
   * `getDataUsage` used to store only the data counters, so the activation and
   * expiry dates on the order screen stayed empty even after the provider
   * started reporting them.
   */
  /**
   * What a fixed-data eSIM holds in all: its plan plus every top-up that went
   * through (doitac-3010 #006). Null when that is not a fixed amount (a day
   * pass, unlimited) or cannot be read.
   */
  async allowanceMb(
    esim: Pick<Esim, 'iccid' | 'planId'>,
  ): Promise<{ planMb: number; totalMb: number } | null> {
    if (!this.dataSource || !esim.planId) return null;
    try {
      const [plan] = await this.dataSource.query(
        `SELECT type, "dataMb" FROM plan WHERE id = $1`,
        [esim.planId],
      );
      const planMb = Number(plan?.dataMb ?? 0);
      if (!plan || plan.type !== 'fixed' || !(planMb > 0)) return null;
      const topups: { topupDataText: string | null }[] =
        await this.dataSource.query(
          `SELECT "topupDataText" FROM "order"
            WHERE "targetIccid" = $1 AND "orderType" = 'TOPUP'
              AND status = 'completed' AND "deletedAt" IS NULL
              AND COALESCE("topupIsUnlimited", false) = false`,
          [esim.iccid],
        );
      const added = topups.reduce(
        (sum, t) => sum + topupDataMb(t.topupDataText),
        0,
      );
      return { planMb, totalMb: planMb + added };
    } catch {
      return null;
    }
  }

  /**
   * A supplier reports the package running now, not the eSIM's whole
   * allowance: a 20 GB eSIM topped up with 5 GB read "100 MB / 5 GB" (doitac-3010
   * #006). The total is never below the plan plus its top-ups. While the
   * supplier still reports the plan's own package its "used" stands; once it
   * reports a smaller one (a top-up), what is used is the whole allowance less
   * what that package has left.
   */
  private async applyAllowanceFloor(
    esim: Esim,
    result: DataUsageResult,
  ): Promise<void> {
    if (result.isUnlimited) return;
    const allowance = await this.allowanceMb(esim);
    if (!allowance || result.total >= allowance.totalMb) return;
    const remaining =
      result.remaining ?? Math.max(0, result.total - result.dataUsed);
    const used =
      result.total >= allowance.planMb
        ? result.dataUsed
        : Math.max(0, allowance.totalMb - remaining);
    result.total = allowance.totalMb;
    result.dataUsed = Math.round(used * 100) / 100;
    result.remaining = Math.max(0, allowance.totalMb - result.dataUsed);
  }

  /**
   * A top-up went through (doitac-3010 #006): its data joins the eSIM's total
   * and its days follow what is left: bought 1/11 for 7 days, ending 8/11, then
   * 15 days more ends 23/11 (vande-0411 #019). An eSIM already over starts
   * again from now.
   */
  async applyCompletedTopup(
    iccid: string,
    topup: { durationDays?: number | null },
    now: Date = new Date(),
  ): Promise<void> {
    const esim = await this.findByIccid(iccid);
    if (!esim) return;
    const patch: Record<string, unknown> = {};
    const allowance = await this.allowanceMb(esim);
    const stored = Number(esim.dataTotal);
    if (allowance && !(stored >= allowance.totalMb)) {
      patch.dataTotal = String(allowance.totalMb);
    }
    const days = Number(topup.durationDays ?? 0);
    // An eSIM not switched on yet has no clock to extend.
    if (days > 0 && (esim.expiresAt || esim.activatedAt)) {
      const current =
        esim.expiresAt ?? (await this.expiryBeforeTopup(esim, days));
      const from = Math.max(current?.getTime() ?? 0, now.getTime());
      patch.expiresAt = new Date(from + days * 86_400_000);
    }
    if (Object.keys(patch).length) {
      await this.esimsRepository.update(esim.id, patch as never);
    }
  }

  /** When this eSIM ends as things stand; null before it is switched on. */
  async currentExpiry(esim: Esim): Promise<Date | null> {
    if (esim.expiresAt) return esim.expiresAt;
    return esim.activatedAt ? this.expiryBeforeTopup(esim, 0) : null;
  }

  /**
   * When an eSIM with no stored date would have ended before this top-up: some
   * suppliers report none, and the days left would be lost otherwise. The order
   * is already completed here, so its own days come off the total.
   */
  private async expiryBeforeTopup(
    esim: Esim,
    days: number,
  ): Promise<Date | null> {
    const [stored, chosenDays, topups] = await Promise.all([
      this.esimsRepository.findByIdWithRelations(esim.id),
      this.esimsRepository.findChosenDays(esim.id),
      this.esimsRepository.countTopupsByIccids([esim.iccid]),
    ]);
    const planDays = chosenDays ?? (Number(stored?.plan?.durationDays) || 0);
    const addedBefore = (topups.get(esim.iccid)?.addedDays ?? 0) - days;
    return derivedExpiry(
      esim.activatedAt ?? null,
      planDays + Math.max(0, addedBefore),
      stored?.plan?.dailyResetPolicy ?? null,
      stored?.plan?.dailyResetUtcOffset != null
        ? Number(stored.plan.dailyResetUtcOffset)
        : null,
    );
  }

  private async hasAddedDays(iccid: string): Promise<boolean> {
    const topups = await this.esimsRepository.countTopupsByIccids([iccid]);
    return (topups.get(iccid)?.addedDays ?? 0) > 0;
  }

  private async persistUsageSnapshot(
    esim: Esim,
    result: DataUsageResult,
  ): Promise<void> {
    await this.applyAllowanceFloor(esim, result);
    const patch: Record<string, unknown> = {
      dataUsed: String(result.dataUsed),
    };

    // Some providers do not report a package size; writing their 0 would wipe
    // the total we already know from the plan.
    if (result.total > 0) {
      patch.dataTotal = String(result.total);
    }

    if (result.expiredAt) {
      const reported = new Date(result.expiredAt);
      // Only the package running now: not to cut short what a top-up added
      // (vande-0411 #019).
      const stored = esim.expiresAt?.getTime() ?? 0;
      if (
        reported.getTime() >= stored ||
        !(await this.hasAddedDays(esim.iccid))
      ) {
        patch.expiresAt = reported;
      }
    }

    // A provider that reports the activation moment itself is always right;
    // otherwise the first poll that shows the eSIM in use is the best estimate
    // we have (#065).
    const reported = result.activatedAt ? new Date(result.activatedAt) : null;
    const isActive = (result.status ?? '').toUpperCase() === 'ACTIVE';
    if (reported && !Number.isNaN(reported.getTime())) {
      const stored = esim.activatedAt
        ? new Date(esim.activatedAt).getTime()
        : null;
      if (
        stored === null ||
        (result.activatedAtExact &&
          Math.abs(stored - reported.getTime()) > 60_000)
      ) {
        patch.activatedAt = reported;
      }
    } else if (isActive && !esim.activatedAt) {
      patch.activatedAt = new Date();
    }

    // Install moment, EID and phone model (vande #011): kept once known, never
    // wiped by a poll that did not ask for them.
    const installed = result.installedAt ? new Date(result.installedAt) : null;
    if (installed && !Number.isNaN(installed.getTime()) && !esim.installedAt) {
      patch.installedAt = installed;
    }
    if (result.eid && result.eid !== esim.eid) patch.eid = result.eid;
    if (result.deviceModel && result.deviceModel !== esim.deviceModel) {
      patch.deviceModel = result.deviceModel;
    }

    await this.esimsRepository.update(esim.id, patch);
  }

  /**
   * When an Airalo eSIM was activated (vande-0612 #010). Airalo reports no
   * activation time, only the expiry, and its plan runs the bought days from
   * activation — so activation is the expiry less those days. It used to be
   * the moment our poll first saw the eSIM in use: hours late, and weeks late
   * when it was not polled for a while. Not after a top-up (the expiry is then
   * the new package's) or before activation.
   */
  private async airaloActivation(
    esim: Esim,
    usage: DataUsageResult,
  ): Promise<string | null> {
    if (!usage.expiredAt) return null;
    if ((usage.status ?? '').toUpperCase() === 'NOT_ACTIVE') return null;
    const expiry = new Date(usage.expiredAt).getTime();
    if (Number.isNaN(expiry)) return null;
    const [stored, topups] = await Promise.all([
      this.esimsRepository.findByIdWithRelations(esim.id),
      this.esimsRepository.countTopupsByIccids([esim.iccid]),
    ]);
    if (topups.get(esim.iccid)?.count) return null;
    const days = Number(stored?.plan?.durationDays ?? 0);
    if (!(days > 0)) return null;
    return new Date(expiry - days * 86_400_000).toISOString();
  }

  /**
   * Whether the supplier still has something to tell us beyond usage: the
   * install moment, the EID, activation or expiry (vande #011). The extra
   * calls are only made while this is true.
   */
  private needsTimeline(esim: Esim): boolean {
    return (
      !esim.installedAt || !esim.eid || !esim.activatedAt || !esim.expiresAt
    );
  }

  /**
   * Soft-delete sold/refunded eSIMs older than 6 months to free resources.
   * Runs daily at 2:00 AM.
   */
  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async cleanupSoldEsims(): Promise<void> {
    // ~6 months; the exact boundary of a retention sweep is immaterial.
    const SIX_MONTHS_IN_DAYS = 180;

    const deletedSold = await this.esimsRepository.softDeleteByStatusOlderThan(
      'sold',
      SIX_MONTHS_IN_DAYS,
    );

    const deletedRefunded =
      await this.esimsRepository.softDeleteByStatusOlderThan(
        'refunded',
        SIX_MONTHS_IN_DAYS,
      );

    const total = deletedSold + deletedRefunded;
    if (total > 0) {
      this.logger.log(
        `Cleaned up ${deletedSold} sold + ${deletedRefunded} refunded eSIMs older than 6 months`,
      );
    }
  }
}
