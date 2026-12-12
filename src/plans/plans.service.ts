import { Destination } from '../destinations/domain/destination';
import { carrierOf, domesticProviderOf } from './domestic-provider';
import { MarginTier } from './multiday-price';
import {
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  NotFoundException,
  UnprocessableEntityException,
  forwardRef,
} from '@nestjs/common';
import { CreatePlanDto } from './dto/create-plan.dto';
import { UpdatePlanDto } from './dto/update-plan.dto';
import { NullableType } from '../utils/types/nullable.type';
import { FilterPlanDto, SortPlanDto } from './dto/query-plan.dto';
import { PlanRepository } from './infrastructure/persistence/plan.repository';
import { Plan } from './domain/plan';
import { IPaginationOptions } from '../utils/types/pagination-options';
import { DestinationsService } from '../destinations/destinations.service';
import { RegionsService } from '../regions/regions.service';
import { ProfitMarginsService } from '../profit-margins/profit-margins.service';
import { ExchangeRateService, convertAmount } from './exchange-rate.service';
import { defaultDailyReset } from './plan-daily-reset';
import { ApnSupportService } from '../apn-support/apn-support.service';
import {
  activationDeadlineFromDays,
  earliestActivationDeadline,
  activationDeadlineFromExpiry,
} from './plan-activation';

/**
 * What a local destination gives its domestic carrier's page and button
 * (vande-1411 #025).
 */
export interface LocalCarrierPage {
  id: number;
  name: string;
  title: string | null;
  titleVi: string | null;
  description: string | null;
  descriptionVi: string | null;
  avatarUrl: string | null;
  flagUrl: string | null;
  /**
   * The page's address as the admin set it, "esim-vietnamobile" (vi) and
   * "vnm-esim" (en): the carrier page lives there, not at a made-up
   * "/esim-vnm" (vande-0612 #018).
   */
  slug: string | null;
  slugVi: string | null;
  parentId: number | null;
  /**
   * The destination it belongs to, "Việt Nam": the search suggests it along
   * with the carrier (vande-1411 #026).
   */
  parent?: LocalCarrierParent | null;
}

export interface LocalCarrierParent {
  id: number;
  name: string;
  title: string | null;
  titleVi: string | null;
  slug: string;
  slugVi: string | null;
  countryCode: string | null;
  flagUrl: string | null;
}

type PlanGroups = {
  dataPlans: Plan[];
  slowUnlimited: Plan[];
  fastUnlimited: Plan[];
  dailyUnlimited: Plan[];
  localEsim: Plan[];
  SmsCallEsim: Plan[];
  /**
   * Fixed-data plans that work with TikTok but lost the price de-duplication
   * (#067, rendered by #068).
   *
   * `markCheapestPlans` keeps one plan per destination + type + data + duration,
   * and the TikTok-capable variant is usually the dearer of the two — so it never
   * reached the storefront at all, and the "works with TikTok" filter could not
   * show it however it was written. They are returned in their own list rather
   * than mixed into `dataPlans`, so the default view stays exactly as it is today
   * and nothing else that reads `dataPlans` starts seeing extra plans.
   */
  tiktokHiddenByPrice: Plan[];
};

function hasPositivePlanValue(value: number | null | undefined): boolean {
  return Number(value ?? 0) > 0;
}

function isSmsCallEsimPlan(plan: Plan): boolean {
  return hasPositivePlanValue(plan.sms) || hasPositivePlanValue(plan.call);
}

/**
 * Chia gói thành các nhóm mà trang bán hàng hiển thị.
 *
 * Mốc phân chia là `isDomesticEsim`, **không phải** `isLocalInventory`. Hai cờ
 * này từng bị dùng lẫn nhau và hậu quả là 3 gói eSIM du lịch của Viettel bị
 * đẩy vào tab "eSIM nội địa", trong khi chúng phải nằm ở Quốc gia → Việt Nam
 * cùng mọi gói du lịch khác.
 *
 * - `isLocalInventory` = hàng mình giữ, giá niêm yết VND. Cả hai loại đều có.
 * - `isDomesticEsim`   = SIM data dùng trong nước, thuộc tab eSIM nội địa.
 *
 * Gói eSIM du lịch của nhà mạng Việt Nam (Viettel: `isLocalInventory = true`,
 * `isDomesticEsim = false`) có nhóm riêng `localEsim`, hiện trên đầu trang Việt
 * Nam, trên nhóm gói cố định (vande #015). Để trong `standardPlans` thì gói
 * 5GB/ngày 7–15–30 ngày lẫn vào "Gói theo ngày"; chọn số ngày khác trên lịch
 * làm phần chọn gói nháy liên tục vì nhóm đó coi chúng là gói mua theo ngày.
 * Trên trang /esim-noi-dia/[carrier], `localEsim` là các gói nội địa như cũ.
 */
/** Works with TikTok on every device and with ChatGPT — what the filter shows. */
function worksWithTiktokAndChatGpt(plan: Plan): boolean {
  return (
    plan.appSupport?.tiktokAllDevices === true &&
    plan.appSupport.chatGpt === true
  );
}

/** After-quota speed in kbps ("384kbps", "5Mbps"), 0 when not stated. */
export function fupSpeedKbps(plan: Pick<Plan, 'fupSpeed'>): number {
  const text = plan.fupSpeed ?? '';
  const mbps = text.match(/(\d+(?:\.\d+)?)\s*mbps/i);
  if (mbps) return parseFloat(mbps[1]) * 1024;
  const kbps = text.match(/(\d+(?:\.\d+)?)\s*kbps/i);
  return kbps ? parseFloat(kbps[1]) : 0;
}

/** Cost in đồng, the figure `markCheapestPlans` compares on — unrounded (vande #064). */
function planCostVnd(plan: Plan): number {
  const exact = Number(plan.vndCostExact ?? 0);
  if (exact > 0) return exact;
  const vnd = Number(plan.vndCostPrice ?? 0);
  return vnd > 0 ? vnd : Number(plan.costPrice ?? 0) * 26000;
}

/**
 * For the "works with TikTok & ChatGPT" filter: per duplicate group (same place,
 * tab, days and data — the grouping `markCheapestPlans` uses), the CHEAPEST plan
 * that works, when the plan shown by default does not (#045, test round 4).
 *
 * This used to hand back every capable plan of every group, and the storefront
 * sorted them by selling price — so China 1GB/7 days showed Billion and Airalo
 * next to the esimaccess "nonhkip" plan that costs us less.
 */
export function tiktokReplacements(plans: Plan[]): Plan[] {
  const groups = new Map<string, Plan[]>();
  for (const plan of plans) {
    if (!plan.destinationId && !plan.regionId) continue;
    const key = [
      plan.destinationId ? `d${plan.destinationId}` : `r${plan.regionId}`,
      plan.type,
      plan.durationDays,
      plan.dataMb,
    ].join('|');
    const list = groups.get(key) ?? [];
    list.push(plan);
    groups.set(key, list);
  }

  const picked: Plan[] = [];
  for (const group of groups.values()) {
    const shown = group.find((p) => p.isCheapest);
    if (shown && worksWithTiktokAndChatGpt(shown)) continue;
    const best = group
      .filter((p) => !p.isCheapest && worksWithTiktokAndChatGpt(p))
      // Cheapest first; at the same cost the faster after-quota speed, as
      // `markCheapestPlans` does (#046, test round 4: 384kbps over 128kbps).
      .sort(
        (a, b) =>
          planCostVnd(a) - planCostVnd(b) ||
          fupSpeedKbps(b) - fupSpeedKbps(a) ||
          Number(a.id) - Number(b.id),
      )[0];
    if (best) picked.push(best);
  }
  return picked;
}

/**
 * The destination as a plan on a product page needs it (vande-2011 #011).
 * Every plan carried the whole destination — descriptions, notices, search
 * keys, its supplier list — so China's page was 2.4 MB on beta, over the
 * 2 MB that Next.js/Vercel keeps in its fetch cache: the new answer was never
 * stored and the page kept showing an old one, without Gadget Korea's 4 GB/day
 * for 12-30 days. The fields a product page reads are kept.
 */
const DESTINATION_ON_PLAN = [
  'id',
  'name',
  'slug',
  'slugVi',
  'countryCode',
  'parentId',
  'flagUrl',
  'avatarUrl',
  'esimType',
  'title',
  'titleVi',
  'isActive',
] as const;

export function slimPlanDestination<T extends { destination?: unknown }>(
  plan: T,
): T {
  const dest = plan.destination as Record<string, unknown> | null | undefined;
  if (!dest || typeof dest !== 'object') return plan;
  const slim: Record<string, unknown> = {};
  for (const key of DESTINATION_ON_PLAN) {
    if (key in dest) slim[key] = dest[key];
  }
  // Same class, so what the serializer hides on a Plan stays hidden.
  const copy = Object.assign(
    Object.create(Object.getPrototypeOf(plan) as object) as T,
    plan,
  );
  (copy as { destination?: unknown }).destination = slim;
  return copy;
}

function groupPlansBySimType(rawPlans: Plan[]): PlanGroups {
  const plans = rawPlans.map((p) => slimPlanDestination(p));
  // Our own stock: domestic eSIMs, and the travel eSIMs of a Vietnamese
  // carrier (vande #015) — shown as their own block, never mixed in.
  const isOwnStock = (p: Plan) => !!p.isDomesticEsim || !!p.isLocalInventory;
  const standardPlans = plans.filter(
    (p) => !isOwnStock(p) && !isSmsCallEsimPlan(p),
  );

  return {
    // Every travel tab shows one plan per duplicate group (#004, test round
    // 4) — the unlimited tabs used to list every supplier's copy of a plan.
    dataPlans: standardPlans.filter((p) => p.type === 'fixed' && p.isCheapest),
    slowUnlimited: standardPlans.filter(
      (p) => p.type === 'daily' && p.isCheapest,
    ),
    fastUnlimited: standardPlans.filter(
      (p) => p.type === 'unlimited-reduce' && p.isCheapest,
    ),
    dailyUnlimited: standardPlans.filter(
      (p) => p.type === 'unlimited' && p.isCheapest,
    ),
    localEsim: plans.filter(isOwnStock),
    SmsCallEsim: plans.filter((p) => !isOwnStock(p) && isSmsCallEsimPlan(p)),
    // Any de-duplicated group can hide a TikTok-capable plan behind a cheaper
    // one; the cheapest capable plan of such a group is handed back for the
    // TikTok filter (#045, test round 4).
    tiktokHiddenByPrice: tiktokReplacements(standardPlans),
  };
}

/**
 * Plans read for one destination or region page (vande-1411 #017). It was
 * 1,000, cheapest first: since Billion and MicroEsim, China has 1,666 plans on
 * sale and Japan 2,064, so the dearer ones — Gadget Korea's 4 GB/day for
 * 12-30 days among them — never reached the page.
 */
export const STOREFRONT_PLAN_LIMIT = 10_000;

/** Synced plans priced together (vande #078). */
export const SYNC_REPRICE_BATCH = 200;
/** How long a part-filled batch waits before it is priced anyway. */
export const SYNC_REPRICE_DELAY_MS = 2000;

@Injectable()
export class PlansService implements OnApplicationBootstrap {
  private readonly logger = new Logger(PlansService.name);

  constructor(
    private readonly plansRepository: PlanRepository,
    private readonly destinationsService: DestinationsService,
    private readonly regionsService: RegionsService,
    @Inject(forwardRef(() => ProfitMarginsService))
    private readonly profitMarginsService: ProfitMarginsService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly apnSupportService: ApnSupportService,
  ) {}

  /**
   * Plans written before the standard name existed (vande #020) get one on
   * start; in the background, so it never holds up the boot.
   */
  onApplicationBootstrap(): void {
    void this.refreshStandardNames({ onlyMissing: true })
      .then((changed) => {
        if (changed.size) {
          this.logger.log(
            `Standard plan names filled for ${changed.size} plans`,
          );
        }
      })
      .catch((err: Error) =>
        this.logger.warn(`Standard plan names not filled: ${err.message}`),
      );
  }

  /** Recompute standard names (vande #020); every plan when no ids are given. */
  refreshStandardNames(
    opts: { ids?: Plan['id'][]; onlyMissing?: boolean } = {},
  ): Promise<Map<number, string>> {
    return this.plansRepository.refreshStandardNames(opts);
  }

  /** The standard name follows the plan's data, days and location (vande #020). */
  private async withStandardName<T extends Plan | null>(plan: T): Promise<T> {
    if (!plan) return plan;
    const changed = await this.refreshStandardNames({ ids: [plan.id] });
    const name = changed.get(Number(plan.id));
    return name ? { ...plan, standardName: name } : plan;
  }

  /**
   * Cost / price / retail in BOTH currencies for one plan (#009).
   *
   * A supplier quotes in one currency only — dollars over its API, or đồng in
   * the Viettel and domestic-eSIM Excel upload — but the web has to compare and
   * total them together, so every plan stores both.
   */
  private async convertPlanMoney(input: {
    currency?: string | null;
    isLocalInventory?: boolean;
    costPrice?: number | null;
    price?: number | null;
    retailPrice?: number | null;
  }): Promise<{
    rate: number;
    costPrice: { vnd: number; usd: number };
    price: { vnd: number; usd: number };
    retailPrice: { vnd: number; usd: number };
  }> {
    const rate = await this.exchangeRateService.getUsdToVndRate();
    // Local inventory is quoted in đồng whatever the `currency` column says —
    // the Excel upload does not set it.
    const currency = input.isLocalInventory ? 'VND' : (input.currency ?? 'USD');
    return {
      rate,
      costPrice: convertAmount(input.costPrice, currency, rate),
      price: convertAmount(input.price, currency, rate),
      retailPrice: convertAmount(input.retailPrice, currency, rate),
    };
  }

  async create(createPlanDto: CreatePlanDto): Promise<Plan> {
    const existingBySlug = await this.plansRepository.findBySlug(
      createPlanDto.slug,
    );
    if (existingBySlug) {
      throw new UnprocessableEntityException({
        status: HttpStatus.UNPROCESSABLE_ENTITY,
        errors: { slug: 'slugAlreadyExists' },
      });
    }

    const isLocalInventory = createPlanDto.isLocalInventory ?? false;
    // Mặc định false: một gói chỉ là "eSIM nội địa" khi người nhập nói vậy.
    // Suy ra từ `isLocalInventory` sẽ lặp lại đúng cái lỗi đã gộp eSIM du lịch
    // của Viettel vào tab nội địa.
    const isDomesticEsim = createPlanDto.isDomesticEsim ?? false;
    const supplierDailyReset = defaultDailyReset(
      createPlanDto.provider,
      isLocalInventory,
    );
    // Local/Viettel costs and prices are VND. Apply existing Margin Tiers at
    // creation time; previously tiers only recalculated plans that already
    // existed when the tier was saved.
    const localRetailVnd = isLocalInventory
      ? await this.profitMarginsService.calculateRetailVndFromLocalCost(
          createPlanDto.costPrice,
        )
      : null;

    // The file's "Sell Price" is the carrier's retail price, struck through on
    // the storefront (vande-0612 #019). It was replaced by our own sale price
    // when the plan was created, so a new plan showed no saving until the file
    // was imported a second time (a re-upload already kept it).
    const localListVnd =
      localRetailVnd !== null
        ? Number(createPlanDto.retailPrice) > 0
          ? Number(createPlanDto.retailPrice)
          : localRetailVnd
        : null;

    // Both currencies, computed here rather than left to the hourly pass (#009).
    // A Viettel plan used to be stored with `usdPrice = 0` until that pass ran,
    // and `getPlanUsdPrice` then recorded 0 as the order total.
    const money = await this.convertPlanMoney({
      currency: createPlanDto.currency,
      isLocalInventory,
      costPrice: createPlanDto.costPrice,
      price: localRetailVnd ?? createPlanDto.price,
      retailPrice: localListVnd ?? createPlanDto.retailPrice,
    });

    const created = await this.plansRepository.create({
      provider: createPlanDto.provider,
      providerPlanId: createPlanDto.providerPlanId,
      name: createPlanDto.name,
      slug: createPlanDto.slug,
      countryCode: createPlanDto.countryCode ?? null,
      destinationId: createPlanDto.destinationId ?? null,
      regionId: createPlanDto.regionId ?? null,
      durationDays: createPlanDto.durationDays,
      dataMb: createPlanDto.dataMb,
      costPrice: createPlanDto.costPrice,
      price: localRetailVnd ?? createPlanDto.price,
      retailPrice: localListVnd ?? createPlanDto.retailPrice,
      currency: createPlanDto.currency,
      type: createPlanDto.type ?? 'data-in-total',
      topUp: createPlanDto.topUp ?? false,
      isAddOn: createPlanDto.isAddOn ?? false,
      accelerationSupport: createPlanDto.accelerationSupport ?? null,
      speed: createPlanDto.speed ?? null,
      operatorName: createPlanDto.operatorName ?? null,
      fupSpeed: createPlanDto.fupSpeed ?? null,
      isAbleMultidate: createPlanDto.isAbleMultidate ?? false,
      isCheapest: false,
      discount: createPlanDto.discount ?? 0,
      vndPrice: localRetailVnd ?? createPlanDto.vndPrice ?? money.price.vnd,
      usdPrice: money.price.usd,
      usdCostPrice: money.costPrice.usd,
      usdRetailPrice: money.retailPrice.usd,
      vndCostPrice: money.costPrice.vnd,
      vndRetailPrice: money.retailPrice.vnd,
      isNonHkIp: createPlanDto.isNonHkIp ?? false,
      ipExport: createPlanDto.ipExport ?? null,
      infrastructure: createPlanDto.infrastructure ?? null,
      activationValidUntil: createPlanDto.activationValidUntil ?? null,
      isKyc: createPlanDto.isKyc ?? false,
      isLocalInventory,
      isDomesticEsim,
      tags: createPlanDto.tags ?? null,
      apn: createPlanDto.apn ?? null,
      activationValidityDays: createPlanDto.activationValidityDays ?? null,
      supplierActiveType: createPlanDto.supplierActiveType ?? null,
      supplierActivationPolicy: createPlanDto.supplierActivationPolicy ?? null,
      // What the supplier resets by, unless the caller stated it outright
      // (#063). Falling back to the supplier default means a plan typed in by
      // hand is as informative as a synced one.
      dailyResetPolicy:
        createPlanDto.dailyResetPolicy ??
        supplierDailyReset?.dailyResetPolicy ??
        null,
      dailyResetUtcOffset:
        createPlanDto.dailyResetUtcOffset ??
        supplierDailyReset?.dailyResetUtcOffset ??
        null,
      hotSpot: createPlanDto.hotSpot ?? false,
      hotSpotAllow: createPlanDto.hotSpotAllow ?? null,
      domesticOffer: createPlanDto.domesticOffer ?? null,
      lastSyncedAt: createPlanDto.lastSyncedAt ?? null,
      isActive: createPlanDto.isActive ?? true,
      sms: createPlanDto.sms ?? null,
      call: createPlanDto.call ?? null,
    });
    return this.withStandardName(created);
  }

  /**
   * Retail VND for a local-inventory plan at this cost, with the current margin
   * tier applied — the same price {@link create} gives a brand-new plan. Used
   * when an eSIM re-upload changes the cost of a plan that already exists.
   */
  /** The margin tiers, for pricing day passes on their whole cost (#014). */
  async marginTiers(): Promise<MarginTier[]> {
    const tiers = await this.profitMarginsService.findAllTiers();
    return tiers.map((t) => ({
      minVnd: Number(t.minVnd),
      maxVnd: Number(t.maxVnd),
      percentage: Number(t.percentage),
      fixedAmountVnd: Number(t.fixedAmountVnd) || 0,
    }));
  }

  localRetailVnd(costVnd: number): Promise<number> {
    return this.profitMarginsService.calculateRetailVndFromLocalCost(costVnd);
  }

  async findManyWithPagination({
    filterOptions,
    sortOptions,
    paginationOptions,
  }: {
    filterOptions?: FilterPlanDto | null;
    sortOptions?: SortPlanDto[] | null;
    paginationOptions: IPaginationOptions;
  }): Promise<[Plan[], number]> {
    // The "TikTok & ChatGPT" filter counts APN-capable plans too (#045).
    if (filterOptions?.isNonHkIp !== undefined) {
      filterOptions = {
        ...filterOptions,
        tiktokApns: await this.tiktokCapableApns(),
        tiktokRefusedApns: await this.tiktokRefusedApns(),
      };
    }

    const [plans, count] = await this.plansRepository.findManyWithPagination({
      filterOptions,
      sortOptions,
      paginationOptions,
    });

    await this.enrichPlansWithRegionDestinations(plans);
    await this.withLocalStock(plans);
    return [await this.withAppSupport(plans), count];
  }

  /**
   * "Số lượng hàng tồn" on the CMS plan list (vande-1411 #014): the unsold
   * eSIMs of a Viettel / domestic plan that can still be sold, and those past
   * their expiry beside them. Plans of an API supplier carry neither.
   */
  private async withLocalStock(plans: Plan[]): Promise<void> {
    const ids = plans
      .filter((plan) => plan.isLocalInventory)
      .map((plan) => Number(plan.id));
    if (!ids.length) return;
    const [sellable, expired] = await Promise.all([
      this.plansRepository.countAvailableEsimsByPlanIds(ids),
      this.plansRepository.countExpiredUnsoldEsimsByPlanIds(ids),
    ]);
    for (const plan of plans) {
      if (!plan.isLocalInventory) continue;
      plan.availableStock = sellable[Number(plan.id)]?.count ?? 0;
      plan.expiredStock = expired[Number(plan.id)] ?? 0;
    }
  }

  private async tiktokRefusedApns(): Promise<string[]> {
    if (!this.apnSupportService?.tiktokRefusedPlanApns) return [];
    try {
      return await this.apnSupportService.tiktokRefusedPlanApns();
    } catch {
      return [];
    }
  }

  /** APNs that run TikTok on every device and ChatGPT, from the APN table. */
  private async tiktokCapableApns(): Promise<string[]> {
    if (!this.apnSupportService?.tiktokCapablePlanApns) return [];
    try {
      // Several APNs in one value count through the best one (doitac-3010
      // #046), the same as the product page's verdict.
      return await this.apnSupportService.tiktokCapablePlanApns();
    } catch {
      return [];
    }
  }

  /**
   * TikTok / ChatGPT support for the CMS list too (#045, test round 4) — judged
   * the same way as on the storefront: the esimaccess exit IP, else the APN
   * table. Before, the CMS only showed the esimaccess switch, so a plan whose APN
   * works with TikTok still read "Không" there.
   */
  async withAppSupport(plans: Plan[]): Promise<Plan[]> {
    if (!plans.length || !this.apnSupportService?.capabilityMap) return plans;
    try {
      const capabilities = await this.apnSupportService.capabilityMap();
      return plans.map((plan) => ({
        ...plan,
        appSupport: this.apnSupportService.judgePlan(plan, capabilities),
      }));
    } catch (err) {
      this.logger.warn(
        `Could not judge TikTok/ChatGPT support — ${(err as Error).message}`,
      );
      return plans;
    }
  }

  private async enrichPlansWithRegionDestinations(
    plans: Plan[],
  ): Promise<void> {
    const regionIds = [
      ...new Set(
        plans.filter((p) => p.regionId).map((p) => p.regionId as number),
      ),
    ];
    if (!regionIds.length) return;

    const regionMap = new Map<number, any>();
    for (const regionId of regionIds) {
      const region = await this.regionsService.findById(regionId);
      if (region) {
        // Where its page sits under, for the CMS (vande-0411 #042).
        const parent = region.parentId
          ? await this.regionsService.findById(region.parentId)
          : null;
        regionMap.set(
          regionId,
          parent ? { ...region, parentName: parent.name } : region,
        );
      }
    }

    for (const plan of plans) {
      if (plan.regionId && regionMap.has(plan.regionId)) {
        plan.region = regionMap.get(plan.regionId);
      }
    }
  }

  findById(id: Plan['id']): Promise<NullableType<Plan>> {
    return this.plansRepository.findById(id);
  }

  findBySlug(slug: Plan['slug']): Promise<NullableType<Plan>> {
    return this.plansRepository.findBySlug(slug);
  }

  /**
   * The plan an order file names: by slug, or by the supplier's code, which is
   * what the admin copies from the plan list (vande-0411 #010). `ambiguous` when
   * two suppliers use that code, rather than ordering from the wrong one.
   */
  async findByOrderCode(
    code: string,
  ): Promise<{ plan: NullableType<Plan>; ambiguous: boolean }> {
    const bySlug = await this.plansRepository.findBySlug(code);
    if (bySlug) return { plan: bySlug, ambiguous: false };
    const matches = await this.plansRepository.findAllByProviderPlanId(code);
    const active = matches.filter((plan) => plan.isActive);
    const pool = active.length ? active : matches;
    return pool.length === 1
      ? { plan: pool[0], ambiguous: false }
      : { plan: null, ambiguous: pool.length > 1 };
  }

  /** The live row a supplier sync last wrote for this provider plan id. */
  findByProviderPlanId(
    provider: string,
    providerPlanId: string,
  ): Promise<NullableType<Plan>> {
    return this.plansRepository.findByProviderPlanId(provider, providerPlanId);
  }

  /**
   * A slug for a synced plan that no OTHER provider plan holds — soft-deleted
   * rows included, since the unique index covers them too. Tries `base`, then
   * `base-<last 6 of the id>`, then `base-<id>`.
   */
  async uniqueSyncedPlanSlug(
    base: string,
    provider: string,
    providerPlanId: string,
  ): Promise<string> {
    const tail = providerPlanId.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    for (const suffix of ['', `-${tail.slice(-6)}`, `-${tail}`]) {
      const slug = `${base}${suffix}`;
      const owner = await this.plansRepository.slugOwner(slug);
      if (
        !owner ||
        (owner.provider === provider &&
          owner.providerPlanId === providerPlanId &&
          !owner.deletedAt)
      ) {
        return slug;
      }
    }
    return `${base}-${tail}-${Date.now().toString(36)}`;
  }

  async update(
    id: Plan['id'],
    updatePlanDto: UpdatePlanDto,
  ): Promise<Plan | null> {
    if (updatePlanDto.slug) {
      const existingBySlug = await this.plansRepository.findBySlug(
        updatePlanDto.slug,
      );
      if (existingBySlug && existingBySlug.id !== Number(id)) {
        throw new UnprocessableEntityException({
          status: HttpStatus.UNPROCESSABLE_ENTITY,
          errors: { slug: 'slugAlreadyExists' },
        });
      }
    }

    // An admin editing a price must not leave the converted columns behind
    // (#009). The current row supplies whatever the payload leaves out, since a
    // partial edit still has to convert a complete set of three amounts.
    const current = await this.plansRepository.findById(id);
    const touchesMoney =
      updatePlanDto.costPrice !== undefined ||
      updatePlanDto.price !== undefined ||
      updatePlanDto.retailPrice !== undefined ||
      updatePlanDto.currency !== undefined ||
      updatePlanDto.isLocalInventory !== undefined;
    const money = touchesMoney
      ? await this.convertPlanMoney({
          currency: updatePlanDto.currency ?? current?.currency,
          isLocalInventory:
            updatePlanDto.isLocalInventory ??
            current?.isLocalInventory ??
            false,
          costPrice: updatePlanDto.costPrice ?? current?.costPrice,
          price: updatePlanDto.price ?? current?.price,
          retailPrice: updatePlanDto.retailPrice ?? current?.retailPrice,
        })
      : null;

    const updated = await this.plansRepository.update(id, {
      provider: updatePlanDto.provider,
      providerPlanId: updatePlanDto.providerPlanId,
      name: updatePlanDto.name,
      slug: updatePlanDto.slug,
      countryCode: updatePlanDto.countryCode,
      destinationId: updatePlanDto.destinationId,
      regionId: updatePlanDto.regionId,
      durationDays: updatePlanDto.durationDays,
      dataMb: updatePlanDto.dataMb,
      costPrice: updatePlanDto.costPrice,
      price: updatePlanDto.price,
      retailPrice: updatePlanDto.retailPrice,
      currency: updatePlanDto.currency,
      type: updatePlanDto.type,
      topUp: updatePlanDto.topUp,
      isAddOn: updatePlanDto.isAddOn,
      accelerationSupport: updatePlanDto.accelerationSupport,
      speed: updatePlanDto.speed,
      operatorName: updatePlanDto.operatorName,
      fupSpeed: updatePlanDto.fupSpeed,
      isAbleMultidate: updatePlanDto.isAbleMultidate,
      discount: updatePlanDto.discount,
      isKyc: updatePlanDto.isKyc,
      isLocalInventory: updatePlanDto.isLocalInventory,
      isDomesticEsim: updatePlanDto.isDomesticEsim,
      refundableOverride: updatePlanDto.refundableOverride,
      apn: updatePlanDto.apn,
      lastSyncedAt: updatePlanDto.lastSyncedAt,
      isActive: updatePlanDto.isActive,
      sms: updatePlanDto.sms,
      call: updatePlanDto.call,
      // Bug fix — tags / vndPrice were missing from the update payload, so
      // edits from the admin grid silently dropped the new tag list and the
      // VND override. They're inherited from `PartialType(CreatePlanDto)` on
      // the DTO side, just need to be forwarded to the repository.
      tags: updatePlanDto.tags,
      vndPrice: updatePlanDto.vndPrice ?? money?.price.vnd,
      hotSpot: updatePlanDto.hotSpot,
      hotSpotAllow: updatePlanDto.hotSpotAllow,
      domesticOffer: updatePlanDto.domesticOffer,
      // Missing from this list, so a supplier re-sync or an admin edit never
      // saved them: no esimaccess "(nonhkip)" plan ever got its TikTok/ChatGPT
      // flag, and "Giờ làm mới" was lost (#043, test round 4). A spec now checks
      // every create field is forwarded here.
      isNonHkIp: updatePlanDto.isNonHkIp,
      ipExport: updatePlanDto.ipExport,
      infrastructure: updatePlanDto.infrastructure,
      activationValidUntil: updatePlanDto.activationValidUntil,
      activationValidityDays: updatePlanDto.activationValidityDays,
      supplierActiveType: updatePlanDto.supplierActiveType,
      supplierActivationPolicy: updatePlanDto.supplierActivationPolicy,
      dailyResetPolicy: updatePlanDto.dailyResetPolicy,
      dailyResetUtcOffset: updatePlanDto.dailyResetUtcOffset,
      ...(money
        ? {
            usdPrice: money.price.usd,
            usdCostPrice: money.costPrice.usd,
            usdRetailPrice: money.retailPrice.usd,
            vndCostPrice: money.costPrice.vnd,
            vndRetailPrice: money.retailPrice.vnd,
          }
        : {}),
    });
    return this.withStandardName(updated);
  }

  /** Distinct APN values, for the CMS filter's select box (#010). */
  getDistinctApns(): Promise<string[]> {
    return this.plansRepository.getDistinctApns();
  }

  /** Recount units sold per plan, destination and region (#053). */
  async recalculateSoldCounts(): Promise<void> {
    await this.plansRepository.recalculateSoldCounts();
  }

  applyEsimAccessFile(
    rows: { code: string; apn: string | null; billingStarts: string | null }[],
  ) {
    return this.plansRepository.applyEsimAccessFile(rows);
  }

  async markCheapestPlans(): Promise<void> {
    await this.plansRepository.markCheapestPlans();
  }

  /**
   * Take every plan of one supplier off sale (#005), remembering which rows this
   * did so switching the supplier back on can restore exactly them.
   *
   * @returns how many plans were deactivated
   */
  async deactivatePlansForProvider(provider: string): Promise<number> {
    return this.plansRepository.deactivatePlansForProvider(provider);
  }

  /** Put back only the plans {@link deactivatePlansForProvider} took down. */
  async reactivatePlansDisabledByProvider(provider: string): Promise<number> {
    return this.plansRepository.reactivatePlansDisabledByProvider(provider);
  }

  async recalculatePricesWithTiers(
    tiers: Array<{
      minVnd: number;
      maxVnd: number;
      percentage: number;
      fixedAmountVnd?: number;
    }>,
  ): Promise<void> {
    const rate = await this.exchangeRateService.getUsdToVndRate();

    // Step 1: Recalculate price from costPrice using tiers
    await this.plansRepository.recalculatePricesByTiers(tiers, rate);

    // Step 2: Update vndPrice from the new price (excludes isLocalInventory)
    await this.plansRepository.updateAllVndPrices(rate);

    // Step 3: Mark cheapest plans
    await this.plansRepository.markCheapestPlans();
  }

  /**
   * Sale price (margin tier) and the converted columns of these plans, from
   * their current cost — the full-catalogue pass narrowed to a few rows.
   */
  async repricePlans(ids: Plan['id'][]): Promise<void> {
    if (!ids.length) return;
    const [tiers, rate] = await Promise.all([
      this.marginTiers(),
      this.exchangeRateService.getUsdToVndRate(),
    ]);
    await this.plansRepository.recalculatePricesByTiers(
      tiers.map((t) => ({ ...t, fixedAmountVnd: t.fixedAmountVnd ?? 0 })),
      rate,
      ids,
    );
    await this.plansRepository.updateAllVndPrices(rate, ids);
  }

  /**
   * Write one plan a supplier sync or price import read, already priced
   * (vande #078).
   *
   * The syncs used to store `price = costPrice` and leave the margin to a pass
   * at the very end of the 6-hourly run — so for the whole run the shop showed,
   * and customers bought, plans at cost. Now:
   * - an existing plan keeps its current sale price while the new cost is
   *   written, and is repriced from that cost moments later;
   * - a new plan is created off sale and only goes on sale once it is priced.
   *
   * Repricing goes in batches of {@link SYNC_REPRICE_BATCH} (or after a short
   * pause, for the last few): one plan at a time made a Billion sync of 26,000
   * plans take three times as long.
   */
  async saveSyncedPlan(
    existingId: Plan['id'] | null | undefined,
    data: CreatePlanDto,
  ): Promise<Plan | null> {
    // The sync's `price` is only the cost; the reprice sets the sale price.
    const withoutPrice = { ...data, price: undefined };
    let saved: Plan | null;
    if (existingId) {
      saved = await this.update(existingId, withoutPrice);
      this.pendingReprice.add(Number(existingId));
    } else {
      saved = await this.create({ ...data, isActive: false });
      this.pendingReprice.add(Number(saved.id));
      if (data.isActive ?? true) this.pendingActivation.add(Number(saved.id));
    }
    if (this.pendingReprice.size >= SYNC_REPRICE_BATCH) {
      await this.flushSyncedPlans();
    } else {
      this.scheduleFlush();
    }
    return saved;
  }

  private readonly pendingReprice = new Set<number>();
  private readonly pendingActivation = new Set<number>();
  private flushTimer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> = Promise.resolve();

  /** Price, then put on sale, every plan {@link saveSyncedPlan} has queued. */
  async flushSyncedPlans(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const ids = [...this.pendingReprice];
    const activate = ids.filter((id) => this.pendingActivation.has(id));
    this.pendingReprice.clear();
    for (const id of activate) this.pendingActivation.delete(id);
    if (!ids.length) return this.flushing;
    this.flushing = this.flushing
      .catch(() => undefined)
      .then(async () => {
        try {
          await this.repricePlans(ids);
          if (activate.length)
            await this.plansRepository.setActive(activate, true);
        } catch (err) {
          // Not forgotten: a plan the supplier sells would otherwise stay off
          // sale until something else switches it on (vande-0411 #034).
          for (const id of activate) this.pendingActivation.add(id);
          for (const id of ids) this.pendingReprice.add(id);
          throw err;
        }
      });
    return this.flushing;
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushSyncedPlans().catch((err: Error) =>
        this.logger.error(`Could not price synced plans: ${err.message}`),
      );
    }, SYNC_REPRICE_DELAY_MS);
    this.flushTimer.unref?.();
  }

  /**
   * A plan as an order may charge it: a supplier plan whose sale price is not
   * above its cost is repriced first (vande #078). With no margin tier
   * matching, the reprice leaves the price at cost — that is the tier setup,
   * not a half-finished sync.
   */
  async findForSale(id: Plan['id']): Promise<NullableType<Plan>> {
    const plan = await this.findById(id);
    if (!plan || plan.isLocalInventory) return plan;
    const price = Number(plan.price ?? 0);
    const cost = Number(plan.costPrice ?? 0);
    if (cost > 0 && price <= cost) {
      this.logger.warn(
        `Plan ${id} priced at cost (${price}) when ordered; repricing`,
      );
      await this.repricePlans([id]);
      return this.findById(id);
    }
    return plan;
  }

  async updateVndPrices(): Promise<void> {
    try {
      const rate = await this.exchangeRateService.getUsdToVndRate();
      await this.plansRepository.updateAllVndPrices(rate);
      this.logger.log(
        `Converted cost/price/retail for all plans (1 USD = ${rate} VND)`,
      );
    } catch (err) {
      this.logger.error('Failed to convert plan prices', err);
    }
  }

  /**
   * The "Kích hoạt trước ngày" date of each plan, by plan id, for a list that
   * did not go through {@link attachStorefrontFacts} — the partner API's
   * price list (#070, the same rule as the product page).
   */
  async activationDeadlinesFor(
    plans: Pick<
      Plan,
      | 'id'
      | 'isLocalInventory'
      | 'activationValidityDays'
      | 'activationValidUntil'
    >[],
  ): Promise<Map<number, string | null>> {
    const now = new Date();
    const localIds = plans
      .filter((plan) => plan.isLocalInventory)
      .map((plan) => Number(plan.id));
    const stock = localIds.length
      ? await this.plansRepository.countAvailableEsimsByPlanIds(localIds)
      : {};
    const out = new Map<number, string | null>();
    for (const plan of plans) {
      const id = Number(plan.id);
      out.set(
        id,
        plan.isLocalInventory
          ? activationDeadlineFromExpiry(stock[id]?.earliestExpiresAt, now)
          : earliestActivationDeadline(
              activationDeadlineFromDays(plan.activationValidityDays, now),
              plan.activationValidUntil,
              now,
            ),
      );
    }
    return out;
  }

  /**
   * Tag plans with the two facts the storefront cannot work out for itself: how
   * many unsold eSIMs a local-inventory plan has left (#040), and the date the
   * eSIM has to be activated by (#070).
   *
   * Only local inventory can run out: every other provider mints an eSIM on
   * demand, so their plans are left without a stock figure rather than being
   * reported as "0 left" and dimmed by mistake.
   *
   * The deadline is counted from now because the ticket counts it from the moment
   * the customer looks at the product, which is this request.
   */
  private async attachStorefrontFacts(plans: Plan[]): Promise<Plan[]> {
    const now = new Date();
    const localPlanIds = plans
      .filter((plan) => plan.isLocalInventory)
      .map((plan) => Number(plan.id));

    const [stock, apnCapabilities] = await Promise.all([
      localPlanIds.length
        ? this.plansRepository.countAvailableEsimsByPlanIds(localPlanIds)
        : Promise.resolve({}),
      // One read of the APN table for the whole page, not one per plan (#067).
      this.apnSupportService.capabilityMap(),
    ]);

    return plans.map((plan) => {
      // Whether TikTok and ChatGPT work: the esimaccess "nonhkip" marker, or the
      // uploaded APN table for everybody else (#065, #067).
      const appSupport = this.apnSupportService.judgePlan(
        plan,
        apnCapabilities,
      );

      if (!plan.isLocalInventory) {
        return {
          ...plan,
          appSupport,
          // The rolling window from today, or the supplier's fixed date when it
          // comes first (#047, test round 4).
          activationDeadline: earliestActivationDeadline(
            activationDeadlineFromDays(plan.activationValidityDays, now),
            plan.activationValidUntil,
            now,
          ),
        };
      }

      const summary = stock[Number(plan.id)];
      return {
        ...plan,
        appSupport,
        availableStock: summary?.count ?? 0,
        // Local stock is already printed with its expiry, so the deadline is that
        // date rather than a count from today.
        activationDeadline: activationDeadlineFromExpiry(
          summary?.earliestExpiresAt,
          now,
        ),
      };
    });
  }

  /**
   * eSIMs left of each plan (vande-1411 #008): a number for local stock
   * (Viettel, the domestic carriers), null for a supplier that issues eSIMs
   * on demand. For the cart and checkout, which must not take more than
   * there is.
   */
  async stockByPlanIds(ids: number[]): Promise<Record<number, number | null>> {
    const unique = [...new Set(ids.map(Number).filter((n) => n > 0))].slice(
      0,
      100,
    );
    const result: Record<number, number | null> = {};
    if (!unique.length) return result;
    const plans = await Promise.all(
      unique.map((id) => this.plansRepository.findById(id)),
    );
    const local = plans
      .filter((p): p is Plan => !!p && !!p.isLocalInventory)
      .map((p) => Number(p.id));
    const counts = local.length
      ? await this.plansRepository.countAvailableEsimsByPlanIds(local)
      : {};
    for (const p of plans) {
      if (!p) continue;
      result[Number(p.id)] = p.isLocalInventory
        ? Number(counts[Number(p.id)]?.count ?? 0)
        : null;
    }
    return result;
  }

  async findPlansByDestination(slug: string): Promise<PlanGroups> {
    const destination = await this.destinationsService.findBySlug(slug);
    if (!destination) {
      throw new NotFoundException('Destination not found');
    }

    const [all] = await this.plansRepository.findManyWithPagination({
      // Travel eSIMs only: a "Local" plan (eSIM nội địa) belongs on its
      // carrier's own page, never among Vietnam's travel eSIMs (doitac-1410 #072).
      filterOptions: {
        // A city under a country ("Hà Nội" under Vietnam) sells all of the
        // country's plans (vande-0612 #022); its own id holds none.
        destinationId: destination.parentId ?? destination.id,
        isActive: true,
        isDomesticEsim: false,
      },
      sortOptions: [{ orderBy: 'vndPrice', order: 'ASC' }],
      paginationOptions: { page: 1, limit: STOREFRONT_PLAN_LIMIT },
    });

    return groupPlansBySimType(await this.attachStorefrontFacts(all));
  }

  async findPlansByRegion(slug: string): Promise<PlanGroups> {
    const region = await this.regionsService.findBySlug(slug);
    if (!region) {
      throw new NotFoundException('Region not found');
    }

    const [all] = await this.plansRepository.findManyWithPagination({
      // Travel eSIMs only: a "Local" plan (eSIM nội địa) belongs on its
      // carrier's own page, never among Vietnam's travel eSIMs (doitac-1410 #072).
      filterOptions: {
        regionId: region.id,
        isActive: true,
        isDomesticEsim: false,
      },
      sortOptions: [{ orderBy: 'vndPrice', order: 'ASC' }],
      paginationOptions: { page: 1, limit: STOREFRONT_PLAN_LIMIT },
    });

    return groupPlansBySimType(await this.attachStorefrontFacts(all));
  }

  /**
   * Các nhà mạng cho tab "eSIM nội địa".
   *
   * Gom theo `provider` từ các gói `isDomesticEsim` đang bán, nên thêm nhà mạng
   * mới không cần sửa code. `fromVndPrice` là giá thấp nhất của nhà mạng đó,
   * dùng cho nhãn "Từ {n}đ".
   *
   * Lọc theo `isDomesticEsim` chứ không phải `isLocalInventory`: nếu lọc theo
   * cờ sau thì Viettel — nhà mạng chỉ bán eSIM du lịch — sẽ hiện thành một thẻ
   * nhà mạng nội địa.
   */
  async listLocalCarriers(): Promise<
    {
      provider: string;
      carrier: string;
      fromVndPrice: number;
      planCount: number;
      destination: LocalCarrierPage | null;
    }[]
  > {
    // `carrier` is the bare carrier ("itel") the storefront puts in the
    // /esim-noi-dia/[carrier] URL; `provider` is the supplier ("itel-noidia").
    const rows = await this.plansRepository.getLocalCarriers();
    const pages = await this.localCarrierPages();
    const list = rows.map((row) => ({
      ...row,
      carrier: carrierOf(row.provider),
      destination: pages.get(row.provider.toLowerCase()) ?? null,
    }));
    // A local destination makes its carrier's button even before its eSIMs
    // are imported (vande-1411 #025).
    for (const [provider, page] of pages) {
      if (list.some((row) => row.provider.toLowerCase() === provider)) continue;
      list.push({
        provider,
        carrier: carrierOf(provider),
        fromVndPrice: 0,
        planCount: 0,
        destination: page,
      });
    }
    return list;
  }

  /**
   * The local destinations by supplier (vande-1411 #025): what a domestic
   * carrier's page and button show — its title, picture, icon, description.
   */
  private async localCarrierPages(): Promise<Map<string, LocalCarrierPage>> {
    const [rows] = (await this.destinationsService
      ?.findManyWithPagination({
        filterOptions: { esimType: 'local', isActive: true },
        sortOptions: null,
        paginationOptions: { page: 1, limit: 500 },
      })
      .catch(() => [[]])) ?? [[]];
    const pages = new Map<string, LocalCarrierPage>();
    const parents = new Map<number, LocalCarrierParent | null>();
    const parentOf = async (id: number | null | undefined) => {
      if (!id) return null;
      if (!parents.has(id)) {
        const p = (await this.destinationsService
          .findById(id)
          .catch(() => null)) as Destination | null;
        parents.set(
          id,
          p
            ? {
                id: Number(p.id),
                name: p.name,
                title: p.title ?? null,
                titleVi: p.titleVi ?? null,
                slug: p.slug,
                slugVi: p.slugVi ?? null,
                countryCode: p.countryCode ?? null,
                flagUrl: p.flagUrl ?? null,
              }
            : null,
        );
      }
      return parents.get(id) ?? null;
    };
    for (const d of (rows ?? []) as Destination[]) {
      if (!d.localProvider) continue;
      const provider = d.localProvider.toLowerCase();
      if (pages.has(provider)) continue;
      pages.set(provider, {
        id: Number(d.id),
        name: d.name,
        title: d.title ?? null,
        titleVi: d.titleVi ?? null,
        description: d.description ?? null,
        descriptionVi: d.descriptionVi ?? null,
        avatarUrl: d.avatarUrl ?? null,
        flagUrl: d.flagUrl ?? null,
        slug: d.slug ?? null,
        slugVi: d.slugVi ?? null,
        parentId: d.parentId ?? null,
        parent: await parentOf(d.parentId),
      });
    }
    return pages;
  }

  /**
   * Toàn bộ gói eSIM nội địa đang bán của một nhà mạng, cho trang
   * /esim-noi-dia/[carrier]. Ném NotFound khi nhà mạng đó không có gói nội địa
   * nào — kể cả khi họ có gói du lịch, vì trang này không nói về gói du lịch.
   */
  async findLocalPlansByCarrier(carrier: string): Promise<PlanGroups> {
    // The URL names the carrier ("itel"); its domestic plans belong to the
    // supplier "itel-noidia" (vande #001). Either spelling is accepted, and a
    // supplier created by hand under any name ("vnm") is its own (vande-0612
    // #017).
    const bare = carrierOf(carrier);
    const provider = domesticProviderOf(bare);
    const [all] = await this.plansRepository.findManyWithPagination({
      filterOptions: {
        provider: Array.from(
          new Set([provider, bare, carrier.trim().toLowerCase()]),
        ),
        isDomesticEsim: true,
        isActive: true,
      },
      sortOptions: [{ orderBy: 'vndPrice', order: 'ASC' }],
      paginationOptions: { page: 1, limit: 1000 },
    });

    if (all.length === 0) {
      // A local destination's page stands before its eSIMs are imported
      // (vande-1411 #025), empty; any other carrier has no page.
      if ((await this.localCarrierPages()).has(provider)) {
        return groupPlansBySimType([]);
      }
      throw new NotFoundException(
        `No domestic eSIM plans found for carrier '${provider}'`,
      );
    }

    return groupPlansBySimType(await this.attachStorefrontFacts(all));
  }

  async batchUpdateDiscount(ids: number[], discount: number): Promise<void> {
    await this.plansRepository.batchUpdateDiscount(ids, discount);
  }

  async remove(id: Plan['id']): Promise<void> {
    await this.plansRepository.remove(id);
  }

  /** Several plans at once, from the CMS list (vande #019). Soft delete. */
  async removeMany(ids: Plan['id'][]): Promise<number> {
    return this.plansRepository.removeMany(ids);
  }

  async deactivateStaleProviderPlans(
    provider: string,
    syncStartedAt: Date,
  ): Promise<void> {
    await this.plansRepository.deactivateStaleProviderPlans(
      provider,
      syncStartedAt,
    );
  }

  /**
   * Soft-delete the rows an older catalogue mapping left behind, once this
   * sync has written their provider plan id onto a fresh row. Returns how
   * many went.
   */
  async softDeleteSupersededProviderPlans(
    provider: string,
    syncStartedAt: Date,
  ): Promise<number> {
    return this.plansRepository.softDeleteSupersededProviderPlans(
      provider,
      syncStartedAt,
    );
  }

  /** A region with Turkey in it must be installed before arriving (vande-0411 #025). */
  markGadgetTurkeyPlansPreArrival(): Promise<void> {
    return this.plansRepository.markGadgetTurkeyPlansPreArrival();
  }

  async deactivateAllProviderPlans(
    provider: string,
    keepSlugs: string[] = [],
  ): Promise<void> {
    await this.plansRepository.deactivateAllProviderPlans(provider, keepSlugs);
  }

  async refreshProviders(): Promise<void> {
    // Collect all distinct destination IDs and region IDs from active plans
    const [plans] = await this.plansRepository.findManyWithPagination({
      filterOptions: { isActive: true },
      paginationOptions: { page: 1, limit: 100000 },
    });

    const destinationIds = [
      ...new Set(plans.map((p) => p.destinationId).filter(Boolean)),
    ] as number[];
    const regionIds = [
      ...new Set(plans.map((p) => p.regionId).filter(Boolean)),
    ] as number[];

    // Update providers for each destination
    for (const destId of destinationIds) {
      const providers =
        await this.plansRepository.getDistinctProvidersByDestinationId(destId);
      await this.destinationsService.updateProviders(
        destId,
        providers.length > 0 ? providers.join(',') : null,
      );
    }

    // Update providers for each region
    for (const regionId of regionIds) {
      const providers =
        await this.plansRepository.getDistinctProvidersByRegionId(regionId);
      await this.regionsService.updateProviders(
        regionId,
        providers.length > 0 ? providers.join(',') : null,
      );
    }

    this.logger.log(
      `Refreshed providers for ${destinationIds.length} destinations and ${regionIds.length} regions`,
    );
  }
}
