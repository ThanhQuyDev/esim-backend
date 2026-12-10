import {
  Injectable,
  BadRequestException,
  Logger,
  Optional,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Row, Workbook } from 'exceljs';
import {
  DomesticOffer,
  offerCount,
  parseBundleType,
  cycleDaysFromCell,
  parseDataPeriod,
  parseOfferDataMb,
} from '../plans/domestic-offer';
import { EsimRepository } from './infrastructure/persistence/esim.repository';
import { PlansService } from '../plans/plans.service';
import { PlanRepository } from '../plans/infrastructure/persistence/plan.repository';
import { DestinationsService } from '../destinations/destinations.service';
import {
  domesticProviderOf,
  esimKindFromType,
} from '../plans/domestic-provider';

/** From midnight UTC of a day to 23:59:59.999 of that day in Vietnam (+07). */
const END_OF_VN_DAY_OFFSET_MS = (24 - 7) * 60 * 60 * 1000 - 1;

export interface EsimImportResult {
  total: number;
  created: number;
  skipped: number;
  planCreated: number;
  /** Existing plans whose prices were refreshed from the file. */
  planUpdated: number;
  /**
   * eSIMs already in stock (not yet sold) that a re-upload moved to another
   * plan — e.g. a domestic file first imported with the travel button.
   */
  esimMoved: number;
  errors: Array<{ row: number; iccid: string; error: string }>;
}

@Injectable()
export class EsimsImportService {
  private readonly logger = new Logger(EsimsImportService.name);

  constructor(
    private readonly esimRepository: EsimRepository,
    private readonly plansService: PlansService,
    private readonly planRepository: PlanRepository,
    private readonly destinationsService: DestinationsService,
    // The supplier list ("Danh sách Nhà cung cấp"): an import only files
    // plans under a supplier created there (vande-0612 #017).
    @Optional() private readonly dataSource?: DataSource,
  ) {}

  /**
   * System names of the suppliers created in "Danh sách Nhà cung cấp". Null
   * when there is no database to ask (unit tests): nothing is refused then.
   */
  private async registeredProviders(): Promise<Set<string> | null> {
    if (!this.dataSource) return null;
    const rows: { provider: string }[] = await this.dataSource.query(
      `SELECT LOWER("provider") AS "provider" FROM "provider_sales_status"`,
    );
    return new Set(rows.map((r) => r.provider));
  }

  /**
   * Nhập eSIM nội địa hoặc eSIM du lịch của nhà mạng trong nước từ file Excel.
   *
   * `esimKind` là thứ duy nhất phân biệt hai loại, và nó phải đến từ nút người
   * dùng bấm chứ không suy ra từ tên nhà mạng: Viettel hôm nay chỉ bán eSIM du
   * lịch, nhưng không có gì bảo đảm mai họ không bán cả gói nội địa.
   *
   * Cả hai loại đều đặt `isLocalInventory = true` — đó là hàng mình giữ và giá
   * niêm yết bằng VND. Chỉ `isDomesticEsim` khác nhau.
   */
  async importFromExcel(
    fileBuffer: Buffer,
    provider?: string,
    countryCode?: string,
    sheetIdentifier?: string,
    esimKind: 'domestic' | 'travel' = 'travel',
  ): Promise<EsimImportResult> {
    const workbook = new Workbook();
    await workbook.xlsx.load(fileBuffer as any);

    const worksheet = sheetIdentifier
      ? (workbook.getWorksheet(sheetIdentifier) ??
        workbook.worksheets[Number(sheetIdentifier)] ??
        workbook.worksheets[0])
      : workbook.worksheets[0];

    if (!worksheet) {
      throw new BadRequestException('Worksheet not found');
    }

    // The header is the row that names the ICCID column. The domestic
    // template (#066) has a Vietnamese title row above the English one, so the
    // header is row 2 there — reading row 1 imported the English titles as an
    // eSIM ("ICCID" as an ICCID). Titles in any row above count as aliases.
    let headerRowNum = 1;
    for (let r = 1; r <= Math.min(3, worksheet.rowCount); r++) {
      let hasIccid = false;
      worksheet.getRow(r).eachCell({ includeEmpty: false }, (cell) => {
        if (this.cellStr(cell.value)?.trim().toLowerCase() === 'iccid')
          hasIccid = true;
      });
      // The LAST titled row wins: the Vietnamese row names "ICCID" too.
      if (hasIccid) headerRowNum = r;
    }
    const headerMap = new Map<string, number>();
    for (let r = headerRowNum; r >= 1; r--) {
      worksheet
        .getRow(r)
        .eachCell({ includeEmpty: false }, (cell, colNumber) => {
          const val = this.cellStr(cell.value)?.trim().toLowerCase();
          if (val && !headerMap.has(val)) headerMap.set(val, colNumber);
        });
    }

    // The domestic template (#066): no "Days"/"Type" columns — a plan runs for
    // a number of monthly cycles and carries minutes, first-cycle data, etc.
    //
    // The 2026-10 travel template (vande #001) also has "Bundle Type", but no
    // cycle columns: reading it as domestic gave Viettel travel plans a
    // domestic offer. The cycle columns are what make a file domestic.
    const isDomesticTemplate =
      headerMap.has('1st cycle data') ||
      headerMap.has('recurring data') ||
      headerMap.has('no. of cycles');
    // Both 2026-10 templates insert "eSIM Type" as the 3rd column, which
    // shifts every fixed position of the old travel template by one — the
    // old "Type" position now holds "Days". Positions only apply to files
    // that still use the old layout.
    const isNamedTemplate =
      isDomesticTemplate ||
      headerMap.has('esim type') ||
      headerMap.has('bundle type');
    const col = (name: string, legacyIndex?: number) =>
      headerMap.get(name.toLowerCase()) ??
      (isNamedTemplate ? undefined : legacyIndex);
    const cellAt = (row: Row, name: string, legacyIndex?: number) => {
      const c = col(name, legacyIndex);
      return c ? row.getCell(c).value : null;
    };

    // "Provider" (after "eSIM Type") names the supplier each row belongs to,
    // by its system name in "Danh sách Nhà cung cấp" (vande-0612 #017). The
    // supplier is never made up from the file any more: one it does not know
    // is an error on that row, and nothing is created for it.
    const hasProviderColumn = headerMap.has('provider');
    const registered = await this.registeredProviders();

    const result: EsimImportResult = {
      total: 0,
      created: 0,
      skipped: 0,
      planCreated: 0,
      planUpdated: 0,
      esimMoved: 0,
      errors: [],
    };

    // Cache plans created/found during this import to avoid repeated DB calls
    const planCache = new Map<string, number>();
    // Cache destinationId lookups by country code to avoid repeated DB calls
    const destinationCache = new Map<string, number | null>();
    // Plans that eSIMs were moved away from (see `esimMoved`).
    const movedFromPlans = new Set<number>();

    for (
      let rowNum = headerRowNum + 1;
      rowNum <= worksheet.rowCount;
      rowNum++
    ) {
      const row = worksheet.getRow(rowNum);

      let isEmpty = true;
      row.eachCell({ includeEmpty: false }, () => {
        isEmpty = false;
      });
      if (isEmpty) continue;

      result.total++;

      const iccid = this.cellStr(cellAt(row, 'iccid', 20)) ?? '';
      if (!iccid) {
        result.skipped++;
        result.errors.push({ row: rowNum, iccid: '', error: 'ICCID is empty' });
        continue;
      }

      try {
        // Check duplicate iccid (including soft-deleted records)
        const existing =
          await this.esimRepository.findByIccidWithDeleted(iccid);
        // An eSIM already in stock is not added again — but its row still
        // updates the plan below. Re-uploading a file to change a plan's price
        // or perks (#066) skipped every such row before reaching the plan, so
        // plans whose eSIMs were imported earlier never changed.
        const alreadyInStock = !!existing && !existing.deletedAt;
        // Stock uploaded again reads as uploaded now: it showed the date of its
        // first upload weeks before (vande-0411 #045).
        if (alreadyInStock && existing.status === 'available') {
          await this.esimRepository.markStockUploaded(existing.id);
        }

        // If a soft-deleted record exists, restore it and update with new data
        const shouldRestore = !!existing && !!existing.deletedAt;

        // Extract plan fields from new column structure
        // 1:Country, 2:Country Code, 3:Plan ID, 4:Name, 5:Data, 6:Days, 7:Type,
        // 8:Expried Time, 9:Carrier, 10:Network, 11:Throttled Speed, 12:APN,
        // 13:Topup, 14:eKYC, 15:Hot-Spot, 16:Hot-Spot Allow, 17:Support Phone Number,
        // 18:Call, 19:SMS, 20:ICCID, 21:Phone Number, 22:LPA,
        // 23:SMDP Address, 24:Activation code, 25:Cost Price, 26:Sell Price

        // Resolve country code (Country Code column overrides DTO override)
        const rowCountryCode =
          this.cellStr(cellAt(row, 'country code', 2)) ?? countryCode ?? '';
        if (!rowCountryCode) {
          result.skipped++;
          result.errors.push({
            row: rowNum,
            iccid,
            error: 'Country Code is empty',
          });
          continue;
        }

        // The carrier chosen in the import dialog wins over the file's Carrier
        // column. Admins reuse the Viettel template for other local carriers,
        // and that column still reads "Viettel", so the column used to win and
        // every row landed on the wrong provider. The column is only a fallback.
        //
        // The domestic template (#066) is the exception: one file lists iTel,
        // Wintel and VNSKY plans together, so each row's Carrier is the truth
        // and the dialog's choice only fills a blank cell.
        const dialogCarrier = provider?.trim() || null;
        const carrier = this.cellStr(cellAt(row, 'carrier', 9));
        const chosenCarrier =
          isDomesticTemplate && carrier ? carrier : dialogCarrier;
        // The "eSIM Type" column (Local / Travel) of the new templates names
        // the kind per row and wins over the button: one domestic file mixes
        // Viettel's domestic plans with other carriers', and an admin pressing
        // the wrong button no longer files them as travel plans (vande #001).
        const rowKind =
          esimKindFromType(this.cellStr(cellAt(row, 'esim type'))) ?? esimKind;
        const rowCarrier = this.normalizeProvider(
          chosenCarrier ?? carrier ?? '',
        );
        // A domestic plan belongs to "<carrier> nội địa", a supplier of its
        // own, so Viettel's domestic and travel plans filter apart.
        const fileProvider = hasProviderColumn
          ? (this.cellStr(cellAt(row, 'provider')) ?? '').trim().toLowerCase()
          : '';
        const rowProvider = hasProviderColumn
          ? fileProvider
          : rowCarrier && rowKind === 'domestic'
            ? domesticProviderOf(rowCarrier)
            : rowCarrier;
        if (!rowProvider) {
          result.skipped++;
          result.errors.push({
            row: rowNum,
            iccid,
            error: hasProviderColumn ? 'Provider is empty' : 'Carrier is empty',
          });
          continue;
        }
        if (registered && !registered.has(rowProvider)) {
          result.skipped++;
          result.errors.push({
            row: rowNum,
            iccid,
            error: `Nhà cung cấp "${rowProvider}" chưa có trong Danh sách Nhà cung cấp — hãy tạo trước rồi import lại`,
          });
          continue;
        }

        // Resolve destinationId from per-row country code (with cache)
        // Also try Country name (column 1) as fallback for destination lookup
        const rowCountryName = this.cellStr(cellAt(row, 'country', 1)) ?? '';
        const cacheKey = rowCountryCode || rowCountryName;

        let destinationId: number | null;
        if (destinationCache.has(cacheKey)) {
          destinationId = destinationCache.get(cacheKey) ?? null;
        } else {
          // Try by country code first (normalize to uppercase for DB match)
          let destination = rowCountryCode
            ? await this.destinationsService.findByCountryCode(
                rowCountryCode.toUpperCase(),
              )
            : null;

          // Fallback: try by country name if code lookup failed
          if (!destination && rowCountryName) {
            destination =
              await this.destinationsService.findByName(rowCountryName);
          }

          destinationId = destination?.id ?? null;
          destinationCache.set(cacheKey, destinationId);

          if (!destinationId) {
            this.logger.warn(
              `Row ${rowNum}: Could not resolve destination for countryCode="${rowCountryCode}", countryName="${rowCountryName}"`,
            );
          }
        }

        const providerPlanId = this.cellStr(cellAt(row, 'plan id', 3)) ?? '';
        const planName = this.cellStr(cellAt(row, 'name', 4)) ?? '';
        const dataRaw =
          this.cellStr(cellAt(row, 'data', 5)) ??
          this.cellStr(cellAt(row, '1st cycle data')) ??
          '';
        const dataMb = this.parseDataToMb(dataRaw);
        const domesticOffer = isDomesticTemplate
          ? this.readDomesticOffer(row, cellAt)
          : undefined;
        // A domestic plan runs for its cycle, in days (vande-0411 #045).
        const durationDays =
          this.cellNum(cellAt(row, 'days', 6)) ??
          (domesticOffer ? (domesticOffer.cycleDays ?? 30) : 0);
        const bundleType = this.cellStr(cellAt(row, 'bundle type'));
        // A monthly total is a fixed plan: read as anything else it was labelled
        // "500 GB/ngày" (vande-0411 #044). The offer keeps its period.
        const rawType =
          this.cellStr(cellAt(row, 'type', 7)) ??
          domesticOffer?.bundleType ??
          this.travelPlanType(bundleType) ??
          'daily';
        const type = rawType.toLowerCase() === 'month' ? 'fixed' : rawType;

        // Expired time
        const expiredTimeRaw = cellAt(row, 'expried time', 8);
        const expiresAt = this.parseDate(expiredTimeRaw);

        // Keep the carrier's display name as typed ("Wintel"), not its slug.
        // With a Provider column the file's Carrier is the carrier's name.
        const operatorName = hasProviderColumn
          ? (carrier ?? dialogCarrier)
          : (chosenCarrier ?? carrier);
        const speed = this.cellStr(cellAt(row, 'network', 10));
        const fupSpeed = this.cellStr(cellAt(row, 'throttled speed', 11));
        const apnValue = this.cellStr(cellAt(row, 'apn', 12));
        const ipExport = this.cellStr(cellAt(row, 'ip'));
        // "Infrastructure", after "Network" (vande-0612 #019): "VinaPhone".
        const infrastructure = this.cellStr(cellAt(row, 'infrastructure'));
        const topUpRaw = this.cellStr(cellAt(row, 'topup', 13));
        const topUp = this.parseVietnameseBoolean(topUpRaw);
        const isKycRaw = this.cellStr(cellAt(row, 'ekyc', 14));
        const isKyc = this.parseVietnameseBoolean(isKycRaw);

        // Hot-Spot fields
        const hotSpotRaw = this.cellStr(cellAt(row, 'hot-spot', 15));
        const hotSpot = this.parseVietnameseBoolean(hotSpotRaw);
        const hotSpotAllow =
          this.cellStr(cellAt(row, 'hot-spot allow', 16)) ?? null;

        // Support Phone Number, Call, SMS. The domestic template has no
        // yes/no Call/SMS columns: any minutes or SMS in the offer mean yes.
        // How many, not yes/no: stored as 1, plans read "1 phút gọi" (vande-0411
        // #044). The other templates only say whether it has any.
        const callRaw = this.cellStr(cellAt(row, 'call', 18));
        const offerMinutes = domesticOffer
          ? domesticOffer.offNetMinutes +
            domesticOffer.onNetMinutes +
            domesticOffer.domesticMinutes
          : 0;
        const call =
          offerMinutes > 0
            ? offerMinutes
            : !domesticOffer && this.parseVietnameseBoolean(callRaw)
              ? 1
              : null;
        const smsRaw = this.cellStr(cellAt(row, 'sms', 19));
        const offerSms = domesticOffer
          ? domesticOffer.offNetSms + domesticOffer.onNetSms
          : 0;
        const sms =
          offerSms > 0
            ? offerSms
            : !domesticOffer && this.parseVietnameseBoolean(smsRaw)
              ? 1
              : null;

        const costPrice = this.cellNum(cellAt(row, 'cost price', 25)) ?? 0;
        const sellPrice = this.cellNum(cellAt(row, 'sell price', 26)) ?? 0;
        // Base price is the cost. The margin tier is applied on top for local
        // plans: by PlansService.create for a new plan, and below when a
        // re-upload changes the cost of an existing one.
        const price = costPrice;

        // Find or create plan
        const planSlug = `${rowProvider}-${providerPlanId}`
          .toLowerCase()
          .replace(/[^a-z0-9-]/g, '-');
        let planId: number | null = null;

        if (providerPlanId) {
          if (planCache.has(planSlug)) {
            planId = planCache.get(planSlug)!;
          } else {
            let existingPlan = await this.planRepository.findBySlug(planSlug);
            // A plan deleted in the CMS still owns its slug, so creating it
            // again failed every row with "UQ_plan_slug" and nothing could be
            // imported for it any more. Bring the deleted plan back instead.
            let restoredPlan = false;
            if (!existingPlan) {
              const owner = await this.planRepository.slugOwner(planSlug);
              if (owner?.deletedAt) {
                await this.planRepository.restore(owner.id);
                existingPlan = await this.planRepository.findBySlug(planSlug);
                restoredPlan = !!existingPlan;
                this.logger.log(
                  `Restored deleted plan "${planSlug}" (id=${owner.id}) for re-import`,
                );
              }
            }
            if (existingPlan) {
              planId = existingPlan.id;
              planCache.set(planSlug, planId);

              const planPatch: Record<string, unknown> = {};
              // Re-imported after a delete: it is on sale again.
              if (restoredPlan && existingPlan.isActive === false) {
                planPatch.isActive = true;
              }

              // Backfill destinationId on existing plan if it was NULL
              if (!existingPlan.destinationId && destinationId) {
                planPatch.destinationId = destinationId;
                planPatch.countryCode = rowCountryCode.toUpperCase();
              }

              // Re-upload with new prices must actually change the plan.
              // Previously only the destination was backfilled, so a price
              // change in the file was silently ignored after the first upload
              // and the plan kept selling at the old cost.
              //
              // A blank/zero cell means "not supplied", never "free": leaving
              // the column out must not wipe a price that is already set.
              if (
                costPrice > 0 &&
                Number(existingPlan.costPrice) !== costPrice
              ) {
                planPatch.costPrice = costPrice;
                // Priced with the current margin tier, exactly like a newly
                // created plan. Storing the bare cost here left a re-priced
                // plan selling at cost — no profit — until the next full sync
                // happened to recalculate it (#010).
                const retailVnd =
                  existingPlan.isLocalInventory === false
                    ? price
                    : await this.plansService.localRetailVnd(costPrice);
                planPatch.price = retailVnd;
                planPatch.vndPrice = retailVnd;
              }

              if (
                sellPrice > 0 &&
                Number(existingPlan.retailPrice) !== sellPrice
              ) {
                planPatch.retailPrice = sellPrice;
              }

              // Nhập lại bằng nút còn lại là cách sửa một gói đã bị phân loại
              // sai. Không chép cờ ở đây thì gói đó mắc kẹt ở tab sai và người
              // dùng không có đường nào tự sửa ngoài vào database.
              const wantDomestic = rowKind === 'domestic';
              // So sánh qua `=== true` để `undefined` đọc là false. Thiếu bước
              // này thì mọi lần nhập loại 'travel' đều sinh ra một patch dù
              // chẳng có gì đổi, và "nhập lại không thay đổi" hoá ra vẫn ghi.
              if ((existingPlan.isDomesticEsim === true) !== wantDomestic) {
                planPatch.isDomesticEsim = wantDomestic;
              }

              // A re-upload of the domestic template refreshes the plan's
              // perks (#066) — minutes, cycle data, renewal fee.
              if (
                domesticOffer &&
                JSON.stringify(existingPlan.domesticOffer ?? null) !==
                  JSON.stringify(domesticOffer)
              ) {
                planPatch.domesticOffer = domesticOffer;
              }
              if (ipExport && existingPlan.ipExport !== ipExport) {
                planPatch.ipExport = ipExport;
              }
              if (
                infrastructure &&
                existingPlan.infrastructure !== infrastructure
              ) {
                planPatch.infrastructure = infrastructure;
              }
              // The file describes the plan, so a re-upload refreshes what it
              // says. Only the prices and perks were refreshed before: an iTel
              // plan first imported with a Viettel row kept the name "Viettel
              // 5GB / Day" for good, and that name went on to the storefront,
              // the cart and the order (vande #001). A blank cell keeps the
              // stored value — leaving a column out must not wipe it.
              const describe: Record<string, unknown> = {
                name: planName || undefined,
                operatorName: operatorName ?? undefined,
                speed: speed ?? undefined,
                fupSpeed: fupSpeed ?? undefined,
                apn: apnValue ?? undefined,
                hotSpotAllow: hotSpotAllow ?? undefined,
              };
              for (const [key, value] of Object.entries(describe)) {
                if (
                  value !== undefined &&
                  (existingPlan as unknown as Record<string, unknown>)[key] !==
                    value
                ) {
                  planPatch[key] = value;
                }
              }
              // Yes/no columns: only when the column is in the file.
              const flags: [string, string | null, boolean][] = [
                ['topUp', topUpRaw, topUp],
                ['isKyc', isKycRaw, isKyc],
                ['hotSpot', hotSpotRaw, hotSpot],
              ];
              for (const [key, raw, value] of flags) {
                if (
                  raw !== null &&
                  (existingPlan as unknown as Record<string, unknown>)[key] !==
                    value
                ) {
                  planPatch[key] = value;
                }
              }
              // The domestic template also defines the plan's shape: a plan
              // first imported with the old template stayed "daily / 30 days"
              // even when the file said Month or 12 cycles.
              // The travel template's Days / Data / Type columns define the
              // plan the same way.
              const fileHasShape =
                !!domesticOffer || col('days', 6) !== undefined;
              if (fileHasShape) {
                if (existingPlan.type !== type.toLowerCase())
                  planPatch.type = type.toLowerCase();
                if (durationDays && existingPlan.durationDays !== durationDays)
                  planPatch.durationDays = durationDays;
                if (dataMb && existingPlan.dataMb !== dataMb)
                  planPatch.dataMb = dataMb;
              }
              // A re-upload also corrects what the plan says about calls.
              if (domesticOffer) {
                if ((existingPlan.call ?? null) !== call) planPatch.call = call;
                if ((existingPlan.sms ?? null) !== sms) planPatch.sms = sms;
              }

              if (Object.keys(planPatch).length > 0) {
                // Through the service, not the repository: it is what converts
                // the new đồng prices into the USD columns (#009). Straight to
                // the repository, a re-upload left `usdPrice` at its old value
                // and orders for this plan kept totalling the stale figure.
                await this.plansService.update(existingPlan.id, planPatch);
                if (planPatch.costPrice || planPatch.retailPrice) {
                  result.planUpdated++;
                  this.logger.log(
                    `Updated prices on plan "${planSlug}" (id=${existingPlan.id}): ` +
                      `cost ${existingPlan.costPrice} → ${planPatch.costPrice ?? existingPlan.costPrice}, ` +
                      `sell ${existingPlan.retailPrice} → ${planPatch.retailPrice ?? existingPlan.retailPrice}`,
                  );
                } else {
                  this.logger.log(
                    `Backfilled destinationId=${destinationId} on plan "${planSlug}" (id=${existingPlan.id})`,
                  );
                }
              }
            } else {
              const newPlan = await this.plansService.create({
                provider: rowProvider,
                providerPlanId,
                name: planName,
                slug: planSlug,
                countryCode: rowCountryCode.toUpperCase(),
                destinationId,
                durationDays,
                dataMb,
                costPrice,
                price,
                retailPrice: sellPrice,
                currency: 'VND',
                type: type.toLowerCase(),
                operatorName: operatorName ?? undefined,
                speed: speed ?? undefined,
                fupSpeed: fupSpeed ?? undefined,
                apn: apnValue ?? undefined,
                topUp,
                isKyc,
                hotSpot,
                hotSpotAllow,
                sms,
                call,
                ipExport: ipExport ?? undefined,
                infrastructure: infrastructure ?? undefined,
                domesticOffer: domesticOffer ?? null,
                isActive: true,
                isLocalInventory: true,
                isDomesticEsim: rowKind === 'domestic',
                vndPrice: price,
              });
              planId = newPlan.id;
              planCache.set(planSlug, planId);
              result.planCreated++;
            }
          }
        }

        // An unsold eSIM filed under another plan follows its row. That is how
        // a domestic file first imported as travel (or with the old provider
        // "itel" instead of "itel-noidia") is put right by importing it again:
        // before, the row stopped at "ICCID already exists" and the eSIM stayed
        // on the wrong page with the wrong name (vande #001).
        if (
          alreadyInStock &&
          planId &&
          existing.planId !== planId &&
          existing.status === 'available' &&
          !existing.orderItemId
        ) {
          await this.esimRepository.update(existing.id, {
            planId,
            provider: rowProvider,
            dataTotal: dataMb ? String(dataMb) : existing.dataTotal,
            expiresAt: expiresAt ?? existing.expiresAt,
          });
          if (existing.planId) movedFromPlans.add(existing.planId);
          result.esimMoved++;
          continue;
        }

        if (alreadyInStock) {
          result.skipped++;
          result.errors.push({
            row: rowNum,
            iccid,
            error: 'ICCID already exists',
          });
          continue;
        }

        // Extract esim fields
        const phoneNumber = this.cellStr(cellAt(row, 'phone number', 21));
        const lpa = this.cellStr(cellAt(row, 'lpa', 22));

        // Auto-extract SMDP Address and Activation Code from LPA
        // LPA format: LPA:1$<smdpAddress>$<activationCode>
        // SMDP Address = value between the first $ and second $ in LPA
        // Activation Code = value after the last $ in LPA
        let smdpAddress: string | null = null;
        let activationCode: string | null = null;

        if (lpa) {
          smdpAddress = this.extractSmdpFromLpa(lpa);
          activationCode = this.extractActivationCodeFromLpa(lpa);
        }

        if (shouldRestore) {
          // Restore the soft-deleted record and update with new import data
          await this.esimRepository.restore(existing.id);
          await this.esimRepository.update(existing.id, {
            phoneNumber: phoneNumber ?? null,
            lpa: lpa ?? null,
            smdpAddress,
            activationCode,
            provider: rowProvider,
            planId: planId ?? null,
            orderItemId: null,
            userId: null,
            matchId: null,
            qrcode: null,
            directAppleInstallationUrl: null,
            apnValue: apnValue ?? null,
            isRoaming: null,
            status: 'available',
            dataUsed: null,
            dataTotal: dataMb ? String(dataMb) : null,
            expiresAt: expiresAt,
            activatedAt: null,
            esimTranNo: null,
          });
        } else {
          await this.esimRepository.create({
            iccid,
            phoneNumber: phoneNumber ?? null,
            lpa: lpa ?? null,
            smdpAddress,
            activationCode,
            provider: rowProvider,
            planId: planId ?? null,
            orderItemId: null,
            userId: null,
            matchId: null,
            qrcode: null,
            qrAccessToken: crypto.randomUUID(),
            directAppleInstallationUrl: null,
            apnValue: apnValue ?? null,
            isRoaming: null,
            status: 'available',
            dataUsed: null,
            dataTotal: dataMb ? String(dataMb) : null,
            expiresAt: expiresAt,
            activatedAt: null,
            esimTranNo: null,
          });
        }

        result.created++;
      } catch (error: any) {
        result.skipped++;
        result.errors.push({
          row: rowNum,
          iccid,
          error: error?.message ?? 'Unknown error',
        });
        this.logger.warn(`Row ${rowNum} (${iccid}) failed: ${error?.message}`);
      }
    }

    // A local plan whose every eSIM moved to its replacement has nothing left
    // to sell: take it off sale rather than leave an empty card on the wrong
    // page. Plans still holding stock are left alone.
    for (const oldPlanId of movedFromPlans) {
      if ([...planCache.values()].includes(oldPlanId)) continue;
      const left = await this.esimRepository.findAvailableByPlanId(
        oldPlanId,
        1,
      );
      if (left.length > 0) continue;
      const oldPlan = await this.planRepository.findById(oldPlanId);
      if (oldPlan?.isLocalInventory && oldPlan.isActive) {
        await this.plansService.update(oldPlanId, { isActive: false });
        this.logger.log(
          `Plan ${oldPlanId} (${oldPlan.slug}) taken off sale: its eSIMs moved to another plan`,
        );
      }
    }

    return result;
  }

  /**
   * Extract SMDP Address from LPA code.
   * LPA format: LPA:1$<smdpAddress>$<activationCode>
   * Returns the value between the first $_$ (i.e. between first and second $).
   */
  private extractSmdpFromLpa(lpa: string): string | null {
    const parts = lpa.split('$');
    // parts[0] = "LPA:1", parts[1] = smdpAddress, parts[2] = activationCode
    if (parts.length >= 2 && parts[1]) {
      return parts[1];
    }
    return null;
  }

  /**
   * Extract Activation Code from LPA code.
   * Returns the value after the last $ in the LPA string.
   */
  private extractActivationCodeFromLpa(lpa: string): string | null {
    const lastDollarIndex = lpa.lastIndexOf('$');
    if (lastDollarIndex >= 0 && lastDollarIndex < lpa.length - 1) {
      return lpa.substring(lastDollarIndex + 1);
    }
    return null;
  }

  /**
   * Parse Vietnamese boolean values: "Có" = true, "Không" = false, "O" = true, "X" = false
   */
  private parseVietnameseBoolean(value: string | null): boolean {
    if (!value) return false;
    const lower = value.trim().toLowerCase();
    return (
      lower === 'có' ||
      lower === 'co' ||
      lower === 'yes' ||
      lower === 'true' ||
      lower === '1' ||
      lower === 'o'
    );
  }

  private cellStr(value: any): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'object' && 'text' in value) return value.text;
    if (typeof value === 'object' && 'result' in value)
      return String(value.result);
    return String(value).trim() || null;
  }

  private cellNum(value: any): number | null {
    if (value === null || value === undefined) return null;
    // A formula cell ("=O3+100000" in the domestic template's prices, #066)
    // arrives as { formula, result }: Number() of that object is NaN, so the
    // price read as missing.
    if (typeof value === 'object' && 'result' in value)
      return this.cellNum(value.result);
    if (typeof value === 'string' && !value.trim()) return null;
    const n = Number(value);
    return isNaN(n) ? null : n;
  }

  /**
   * "Bundle Type" of the 2026-10 travel template, as a plan type: Daily,
   * Fixed, Unlimited or Unlimited Reduce. Anything else is null.
   */
  private travelPlanType(raw: string | null): string | null {
    const value = (raw ?? '')
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, '-');
    return ['daily', 'fixed', 'unlimited', 'unlimited-reduce'].includes(value)
      ? value
      : null;
  }

  /** The perk columns of the domestic template (#066), as one offer. */
  private readDomesticOffer(
    row: Row,
    cellAt: (row: Row, name: string) => unknown,
  ): DomesticOffer {
    const text = (name: string) => this.cellStr(cellAt(row, name));
    const count = (name: string) => offerCount(this.cellNum(cellAt(row, name)));
    const dataPeriod = parseDataPeriod(text('data period'));
    const firstCycleDataMb = parseOfferDataMb(text('1st cycle data'));
    const recurringRaw = text('recurring data');
    return {
      firstCycleDataMb,
      // Blank means "same as the first cycle", not unlimited.
      recurringDataMb: recurringRaw
        ? parseOfferDataMb(recurringRaw)
        : firstCycleDataMb,
      dataPeriod,
      bundleType: parseBundleType(text('bundle type'), dataPeriod),
      offNetMinutes: count('off-net minutes'),
      onNetMinutes: count('on-net minutes'),
      domesticMinutes: count('domestic minutes'),
      offNetSms: count('off-net sms'),
      onNetSms: count('on-net sms'),
      zeroRatedSocial: this.parseVietnameseBoolean(
        text('zero-rated social data'),
      ),
      cycleFeeVnd: this.cellNum(cellAt(row, 'cycle fee')),
      cycleDays: cycleDaysFromCell(this.cellNum(cellAt(row, 'no. of cycles'))),
      supportPhone: text('support phone number'),
    };
  }

  private parseDataToMb(raw: string): number {
    if (!raw) return 0;
    const lower = raw.toLowerCase();
    const match = lower.match(/([\d.]+)\s*(gb|mb)/);
    if (!match) return 0;
    const num = parseFloat(match[1]);
    return match[2] === 'gb' ? Math.round(num * 1024) : Math.round(num);
  }

  /**
   * The "Expried Time" cell as the END of that day in Vietnam (vande #002):
   * "31/12/2026" means the eSIM still works on 31/12, so it expires at
   * 23:59:59 +07:00. Read as midnight UTC it showed as "07:00 31/12" and
   * would have ended the eSIM 17 hours early. A cell carrying a real time of
   * day keeps it.
   */
  private parseDate(value: any): Date | null {
    const date = this.parseDateCell(value);
    if (!date) return null;
    const isBareDay =
      date.getUTCHours() === 0 &&
      date.getUTCMinutes() === 0 &&
      date.getUTCSeconds() === 0 &&
      date.getUTCMilliseconds() === 0;
    return isBareDay
      ? new Date(date.getTime() + END_OF_VN_DAY_OFFSET_MS)
      : date;
  }

  private parseDateCell(value: any): Date | null {
    if (value === null || value === undefined) return null;
    // ExcelJS may return a Date object directly
    if (value instanceof Date) return value;
    // Handle Excel serial number (days since 1899-12-30)
    if (typeof value === 'number') {
      // Convert Excel serial date to JS Date
      // Excel epoch is 1899-12-30, Unix epoch is 1970-01-01 = 25569 days difference
      const msPerDay = 86400 * 1000;
      return new Date((value - 25569) * msPerDay);
    }
    // Handle string dates
    const str = (
      typeof value === 'object' && 'text' in value ? value.text : String(value)
    ).trim();
    if (!str) return null;

    // Handle dd/mm/yyyy (or dd-mm-yyyy) — the format used in the import Excel.
    // new Date() would misread this as mm/dd/yyyy, so parse it explicitly.
    const dmy = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    if (dmy) {
      const day = Number(dmy[1]);
      const month = Number(dmy[2]);
      const year = Number(dmy[3]);
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        // Use UTC to avoid timezone shifting the date across day boundaries
        const parsed = new Date(Date.UTC(year, month - 1, day));
        return isNaN(parsed.getTime()) ? null : parsed;
      }
    }

    // Fallback: ISO-like strings such as "2026-11-06"
    const parsed = new Date(str);
    return isNaN(parsed.getTime()) ? null : parsed;
  }

  /**
   * Normalize carrier name to a slug-friendly provider string.
   * e.g. "Viettel" → "viettel", "eSIMvn" → "esimvn"
   */
  private normalizeProvider(carrier: string): string {
    return carrier
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
  }
}
