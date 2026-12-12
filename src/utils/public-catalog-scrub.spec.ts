import { JwtService } from '@nestjs/jwt';
import { lastValueFrom, of } from 'rxjs';
import {
  PublicCatalogScrubInterceptor,
  scrubBusinessData,
} from './public-catalog-scrub';
import { multidayRetailVnd } from '../plans/multiday-price';

/**
 * vande-2011 #041 — "lộ bí mật kinh doanh": cost, supplier and sales figures
 * were in every public plan response and in the HTML built from it.
 */
describe('Dữ liệu kinh doanh không ra ngoài (vande-2011 #041)', () => {
  const TIERS = [
    { minVnd: 0, maxVnd: 99999, percentage: 0, fixedAmountVnd: 50000 },
    { minVnd: 100000, maxVnd: 1e9, percentage: 70, fixedAmountVnd: 0 },
  ];
  const plan = (over: Record<string, unknown> = {}) => ({
    id: 1,
    provider: 'esimaccess',
    providerPlanId: 'CKH484',
    name: 'Europe 1GB 7Days',
    price: '5.72',
    retailPrice: '5.22',
    usdRetailPrice: 5.22,
    vndRetailPrice: 134000,
    costPrice: '2.61',
    usdCostPrice: 2.61,
    vndCostPrice: 67000,
    vndCostExact: 67154.57,
    vndPrice: 147000,
    supplierActiveType: 2,
    supplierActivationPolicy: 'First Network Connection',
    soldCount: 59,
    apn: 'drei.at',
    ipExport: 'UK/NO',
    lastSyncedAt: '2026-11-20T12:03:16.644Z',
    refundableOverride: null,
    isAbleMultidate: false,
    isLocalInventory: false,
    isDomesticEsim: false,
    isRefundable: true,
    region: {
      id: 12,
      slug: 'esim-chau-au',
      externalCode: 'esimaccess-eu-42',
      providers: 'esimaccess',
      soldCount: 0,
    },
    ...over,
  });

  it('should drop cost, supplier and sales fields from a plan and its region', () => {
    const out = scrubBusinessData({ dataPlans: [plan()] }, TIERS) as {
      dataPlans: Record<string, unknown>[];
    };
    const p = out.dataPlans[0];
    const json = JSON.stringify(out);
    for (const word of [
      'costPrice',
      'vndCost',
      'usdCost',
      'providerPlanId',
      'CKH484',
      'esimaccess',
      'soldCount',
      'supplierActive',
      'drei.at',
      'lastSyncedAt',
      'externalCode',
      'RetailPrice',
    ]) {
      expect(json).not.toContain(word);
    }
    expect(p.provider).toBeNull();
    // What the page shows stays.
    expect(p).toMatchObject({
      id: 1,
      price: '5.72',
      vndPrice: 147000,
      isRefundable: true,
    });
    // Supplier retail below our price is not given away.
    expect(p.retailPrice).toBe('5.72');
  });

  it('should keep a struck-out price that is really higher', () => {
    const out = scrubBusinessData(
      plan({ retailPrice: '9.00' }),
      TIERS,
    ) as Record<string, unknown>;
    expect(out.retailPrice).toBe('9.00');
  });

  it("should keep a domestic carrier's name and package code", () => {
    const out = scrubBusinessData(
      plan({
        provider: 'viettel',
        providerPlanId: '5G150N',
        isLocalInventory: true,
      }),
      TIERS,
    ) as Record<string, unknown>;
    expect(out.provider).toBe('viettel');
    expect(out.providerPlanId).toBe('5G150N');
    expect(out.costPrice).toBeUndefined();
  });

  it('should give a day pass its prices for 1–365 days, the same as checkout', () => {
    const p = plan({
      isAbleMultidate: true,
      vndPrice: 30000,
      vndCostExact: 12345,
      vndCostPrice: 12000,
    });
    const out = scrubBusinessData(p, TIERS) as { multidayK: number[] };
    expect(out.multidayK).toHaveLength(365);
    for (const d of [1, 2, 7, 30, 365]) {
      expect(out.multidayK[d - 1] * 1000).toBe(multidayRetailVnd(p, d, TIERS));
    }
  });

  it('should not change what it was given', () => {
    const p = plan();
    scrubBusinessData([p], TIERS);
    expect(p.costPrice).toBe('2.61');
    expect(p.region.providers).toBe('esimaccess');
  });

  describe('interceptor', () => {
    const SECRET = 's3cret';
    const jwt = new JwtService();
    const ctx = (authorization?: string) =>
      ({
        getType: () => 'http',
        switchToHttp: () => ({
          getRequest: () => ({ headers: { authorization } }),
        }),
      }) as never;
    const run = (authorization?: string) =>
      lastValueFrom(
        new PublicCatalogScrubInterceptor(SECRET, () =>
          Promise.resolve(TIERS),
        ).intercept(ctx(authorization), {
          handle: () => of({ dataPlans: [plan()] }),
        }),
      ) as Promise<{ dataPlans: Record<string, unknown>[] }>;

    it('should scrub for a visitor, a customer and a partner', async () => {
      expect((await run()).dataPlans[0].costPrice).toBeUndefined();
      for (const role of [2, 3, 4]) {
        const t = jwt.sign({ id: 9, role: { id: role } }, { secret: SECRET });
        expect(
          (await run(`Bearer ${t}`)).dataPlans[0].costPrice,
        ).toBeUndefined();
      }
    });

    it('should leave everything for an admin, and nothing for a forged admin token', async () => {
      const admin = jwt.sign({ id: 1, role: { id: 1 } }, { secret: SECRET });
      expect((await run(`Bearer ${admin}`)).dataPlans[0].costPrice).toBe(
        '2.61',
      );
      const forged = jwt.sign({ id: 1, role: { id: 1 } }, { secret: 'other' });
      expect(
        (await run(`Bearer ${forged}`)).dataPlans[0].costPrice,
      ).toBeUndefined();
    });
  });

  describe("a customer's own eSIMs and topups (vande-2011 #042)", () => {
    const esim = {
      id: 7,
      iccid: '8988',
      provider: 'billion',
      canTopUp: true,
      topups: [{ topupProvider: 'BILLION', providerPackageId: 'SKU-1' }],
      plan: { ...plan(), provider: 'billion' },
    };

    it('should not name an international supplier to a customer', () => {
      const out = scrubBusinessData({ data: [esim] }, TIERS, 0, {
        hideSupplier: true,
      });
      const json = JSON.stringify(out);
      expect(json).not.toMatch(/billion|SKU-1/i);
      expect(json).toContain('"canTopUp":true');
    });

    it("should keep a domestic carrier's name for a customer", () => {
      const out = scrubBusinessData(
        { provider: 'viettel-noidia', topupProvider: 'viettel' },
        TIERS,
        0,
        { hideSupplier: true },
      );
      expect(out).toEqual({
        provider: 'viettel-noidia',
        topupProvider: 'viettel',
      });
    });

    it('should still name the supplier to a partner', async () => {
      const SECRET = 'k';
      const jwt = new JwtService();
      const run = (role: number) =>
        lastValueFrom(
          new PublicCatalogScrubInterceptor(SECRET, () =>
            Promise.resolve(TIERS),
          ).intercept(
            {
              getType: () => 'http',
              switchToHttp: () => ({
                getRequest: () => ({
                  headers: {
                    authorization: `Bearer ${jwt.sign({ id: 3, role: { id: role } }, { secret: SECRET })}`,
                  },
                }),
              }),
            } as never,
            { handle: () => of({ provider: 'esimaccess' }) },
          ),
        ) as Promise<{ provider: string | null }>;
      expect((await run(4)).provider).toBe('esimaccess');
      expect((await run(2)).provider).toBeNull();
    });
  });

  describe('struck-out price on plans without a discount (vande-2011 #012)', () => {
    const on = { autoStrikePercent: 50 };

    it('should double the price so the badge reads -50%', () => {
      const out = scrubBusinessData(
        plan({ price: '2.24', retailPrice: '2.24', discount: '0.00' }),
        TIERS,
        0,
        on,
      ) as Record<string, unknown>;
      expect(out.retailPrice).toBe('4.48');
      expect(out.price).toBe('2.24');
    });

    it('should leave a real discount, and a supplier retail price above ours, alone', () => {
      const discounted = scrubBusinessData(
        plan({ retailPrice: '9.00', discount: 16 }),
        TIERS,
        0,
        on,
      ) as Record<string, unknown>;
      expect(discounted.retailPrice).toBe('9.00');
      const higher = scrubBusinessData(
        plan({ retailPrice: '12.00', discount: 0 }),
        TIERS,
        0,
        on,
      ) as Record<string, unknown>;
      expect(higher.retailPrice).toBe('12.00');
      // The supplier's retail price wins whenever it is above ours, even by a
      // little (23/11); only a plan without one reads -50%.
      const slightly = scrubBusinessData(
        plan({ retailPrice: '6.00', discount: 0 }),
        TIERS,
        0,
        on,
      ) as Record<string, unknown>;
      expect(slightly.retailPrice).toBe('6.00');
    });

    it('should fall back to the setting for a supplier with no retail price (MicroEsim, vande-0612 #002)', () => {
      const out = scrubBusinessData(
        plan({
          provider: 'microesim',
          price: '3.49',
          retailPrice: '0.00',
          discount: '0.00',
        }),
        TIERS,
        0,
        { ...on, hideSupplier: true },
      ) as Record<string, unknown>;
      expect(out.listPriceVnd).toBe(294000);
    });

    it('should do nothing when the setting is 0', () => {
      const out = scrubBusinessData(plan({ discount: 0 }), TIERS, 0, {
        autoStrikePercent: 0,
      }) as Record<string, unknown>;
      expect(out.retailPrice).toBe('5.72');
    });

    it('should not touch what an admin sees', async () => {
      const SECRET = 'k2';
      const admin = new JwtService().sign(
        { id: 1, role: { id: 1 } },
        { secret: SECRET },
      );
      const out = (await lastValueFrom(
        new PublicCatalogScrubInterceptor(
          SECRET,
          () => Promise.resolve(TIERS),
          () => Promise.resolve(50),
        ).intercept(
          {
            getType: () => 'http',
            switchToHttp: () => ({
              getRequest: () => ({
                headers: { authorization: `Bearer ${admin}` },
              }),
            }),
          } as never,
          { handle: () => of(plan({ discount: 0 })) },
        ),
      )) as Record<string, unknown>;
      expect(out.retailPrice).toBe('5.22');
    });
  });

  it("should swap a supplier's flag for the storefront's own", () => {
    const out = scrubBusinessData(
      {
        destination: {
          countryCode: 'cn',
          flagUrl: 'https://cdn-revamp.airalo.com/images/301616a0.png',
          avatarUrl: 'https://cdn-revamp.airalo.com/images/x.png',
          iconUrl: 'https://res.cloudinary.com/deqfcfcwf/image/upload/a.png',
        },
      },
      TIERS,
    ) as { destination: Record<string, unknown> };
    expect(out.destination).toMatchObject({
      flagUrl: '/flags/CN.svg',
      avatarUrl: null,
      iconUrl: 'https://res.cloudinary.com/deqfcfcwf/image/upload/a.png',
    });
  });
});

/**
 * vande-0612 #001 (row 18, "GẤP"): visitors and customers only get what the
 * storefront shows — timestamps, keywords, the supplier's plan name and coupon
 * usage stayed in the public API and the page source.
 */
describe('Chỉ trả dữ liệu trang hiển thị (vande-0612 #001)', () => {
  const visitor = { hideSupplier: true };
  const plan = {
    id: 7,
    provider: 'airalo',
    providerPlanId: 'china-7days-100mb',
    isAbleMultidate: false,
    name: 'China 100MB 7Days',
    standardName: 'China (Trung Quốc) - Total 100 MB - 7 days',
    price: '2.22',
    retailPrice: '4.44',
    vndPrice: 58000,
    durationDays: 7,
    dataMb: 100,
    createdAt: '2026-06-21T09:59:45.704Z',
    updatedAt: '2026-12-06T12:04:31.700Z',
    deletedAt: null,
    keySearch: 'trung quoc china',
    localProvider: null,
    mobileHomeRank: 3,
    isCheapest: true,
    accelerationSupport: 2,
    activationValidityDays: 180,
    refundableByRule: true,
    isLocalInventory: false,
  };

  it('should keep only the shown fields of a plan, under our own name', () => {
    const out = scrubBusinessData(plan, null, 0, visitor) as Record<
      string,
      unknown
    >;
    for (const k of [
      'createdAt',
      'updatedAt',
      'deletedAt',
      'keySearch',
      'localProvider',
      'mobileHomeRank',
      'isCheapest',
      'accelerationSupport',
      'activationValidityDays',
      'refundableByRule',
      'providerPlanId',
    ]) {
      expect(out).not.toHaveProperty(k);
    }
    expect(out.name).toBe('China (Trung Quốc) - Total 100 MB - 7 days');
    expect(JSON.stringify(out)).not.toContain('China 100MB 7Days');
    expect(out).toMatchObject({ id: 7, vndPrice: 58000, durationDays: 7 });
    expect(out).not.toHaveProperty('provider');
  });

  it('should show a package code only on a domestic carrier plan', () => {
    const viettel = scrubBusinessData(
      {
        ...plan,
        provider: 'viettel',
        providerPlanId: '60MN',
        isLocalInventory: true,
      },
      null,
      0,
      visitor,
    ) as Record<string, unknown>;
    expect(viettel).not.toHaveProperty('provider');
    expect(viettel).not.toHaveProperty('providerPlanId');
    const itel = scrubBusinessData(
      {
        ...plan,
        provider: 'itel-noidia',
        providerPlanId: 'MAY35S',
        isLocalInventory: true,
        isDomesticEsim: true,
      },
      null,
      0,
      visitor,
    ) as Record<string, unknown>;
    expect(itel.providerPlanId).toBe('MAY35S');
  });

  it('should drop internal fields of a destination sent with the plans', () => {
    const out = scrubBusinessData(
      {
        destination: {
          id: 44,
          slugVi: 'esim-trung-quoc',
          esimType: 'travel',
          keySearch: 'tq china',
          localProvider: null,
          createdAt: '2026-01-01',
          deletedAt: null,
          updatedAt: '2026-12-01',
        },
      },
      null,
      0,
      visitor,
    ) as { destination: Record<string, unknown> };
    expect(out.destination).toEqual({
      id: 44,
      slugVi: 'esim-trung-quoc',
      esimType: 'travel',
    });
  });

  it("should leave a partner's view of a plan as it was", () => {
    const out = scrubBusinessData(plan, null, 0, {
      hideSupplier: false,
    }) as Record<string, unknown>;
    expect(out.createdAt).toBe(plan.createdAt);
    expect(out.name).toBe('China 100MB 7Days');
  });

  it('should hide how often a coupon was used, and say when it ran out', () => {
    const coupon = {
      id: 3,
      code: 'HELLOESIM',
      discountType: 'percent',
      discountPercent: 10,
      discountAmount: 0,
      maxDiscountAmount: 50000,
      maxUsage: 100,
      maxUsagePerUser: 1,
      usageCount: 25,
      minOrderAmount: 0,
      expiresAt: null,
      isActive: true,
      suspendedAt: null,
      isPopular: true,
      isPublic: true,
      partnerId: null,
      partnerName: 'KOL A',
      createdAt: '2026-11-01T00:00:00Z',
      updatedAt: '2026-11-02T00:00:00Z',
      deletedAt: null,
    };
    const out = scrubBusinessData(
      { data: [coupon, { ...coupon, id: 4, usageCount: 100 }] },
      null,
      0,
      visitor,
    ) as { data: Record<string, unknown>[] };
    for (const k of [
      'usageCount',
      'maxUsage',
      'partnerName',
      'suspendedAt',
      'createdAt',
      'updatedAt',
    ]) {
      expect(out.data[0]).not.toHaveProperty(k);
    }
    expect(out.data[0]).toMatchObject({
      code: 'HELLOESIM',
      discountPercent: 10,
    });
    expect(out.data[0]).not.toHaveProperty('usedUp');
    expect(out.data[0]).not.toHaveProperty('maxUsagePerUser');
    expect(out.data[0]).not.toHaveProperty('partnerId');
    expect(out.data[1].usedUp).toBe(true);
    // A partner's portal still sees its codes' usage.
    const partner = scrubBusinessData(coupon, null, 0, {
      hideSupplier: false,
    }) as Record<string, unknown>;
    expect(partner.usageCount).toBe(25);
  });

  /** Second report, 13/12/2026: what the page does not print is not sent. */
  it("should send the printed struck-out price, not the supplier's", () => {
    const out = scrubBusinessData(
      { ...plan, slug: 'cn-100mb-7days-fixed-es', currency: 'USD' },
      null,
      0,
      visitor,
    ) as Record<string, unknown>;
    expect(out.listPriceVnd).toBe(116000);
    for (const k of ['retailPrice', 'standardName', 'slug', 'currency']) {
      expect(out).not.toHaveProperty(k);
    }
    const none = scrubBusinessData(
      { ...plan, retailPrice: '1.00' },
      null,
      0,
      visitor,
    );
    expect(none).not.toHaveProperty('listPriceVnd');
  });

  it('should keep our name of a domestic plan beside its own', () => {
    const out = scrubBusinessData(
      { ...plan, isLocalInventory: true, isDomesticEsim: true },
      null,
      0,
      visitor,
    ) as Record<string, unknown>;
    expect(out.name).toBe('China 100MB 7Days');
    expect(out.displayName).toBe(plan.standardName);
  });

  it('should trim the place inside a plan to what a plan shows of it', () => {
    const out = scrubBusinessData(
      {
        ...plan,
        destination: {
          id: 3,
          name: 'China',
          slugVi: 'esim-trung-quoc',
          esimType: 'travel',
          descriptionVi: 'x',
          isPopular: true,
          updatedAt: '2026-12-01',
        },
      },
      null,
      0,
      visitor,
    ) as { destination: unknown };
    expect(out.destination).toEqual({
      id: 3,
      name: 'China',
      slugVi: 'esim-trung-quoc',
      esimType: 'travel',
    });
  });

  it('should drop dates on CMS lists, and keep them on articles', () => {
    const banner = { id: 1, createdAt: 'a', updatedAt: 'b', deletedAt: null };
    expect(
      scrubBusinessData({ data: [banner] }, null, 0, {
        ...visitor,
        dropDates: true,
      }),
    ).toEqual({ data: [{ id: 1 }] });
    expect(
      scrubBusinessData({ ...banner, miniTag: banner }, null, 0, visitor),
    ).toEqual({ ...banner, miniTag: { id: 1 } });
  });

  it("should keep updatedAt for the sitemap's lastmod only", () => {
    const place = {
      id: 3,
      slugVi: 'a',
      esimType: 'travel',
      createdAt: 'a',
      updatedAt: 'b',
    };
    expect(
      scrubBusinessData(place, null, 0, {
        ...visitor,
        dropDates: true,
        keepUpdatedAt: true,
      }),
    ).toEqual({ id: 3, slugVi: 'a', esimType: 'travel', updatedAt: 'b' });
  });
});
