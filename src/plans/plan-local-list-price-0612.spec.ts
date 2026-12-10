import { PlansService } from './plans.service';

/**
 * vande-0612 #019 — a plan imported by file keeps the file's "Sell Price" as
 * its retail price, struck through on the storefront. A new plan had it
 * replaced by our own sale price, so it showed no saving until the file was
 * imported again.
 */
describe('Local plan list price (vande-0612 #019)', () => {
  const makeService = (saleVnd: number | null) => {
    const created: Record<string, unknown>[] = [];
    const service = new PlansService(
      {
        findBySlug: jest.fn().mockResolvedValue(null),
        refreshStandardNames: jest.fn().mockResolvedValue(new Map()),
        create: jest.fn((data: Record<string, unknown>) => {
          created.push(data);
          return Promise.resolve({ id: created.length, ...data });
        }),
      } as never,
      { findByCountryCode: jest.fn() } as never,
      {} as never,
      {
        calculateRetailVndFromLocalCost: jest.fn().mockResolvedValue(saleVnd),
      } as never,
      { getUsdToVndRate: jest.fn().mockResolvedValue(25000) } as never,
      {
        capabilityMap: jest.fn().mockResolvedValue(new Map()),
        judgePlan: jest.fn().mockReturnValue({
          tiktokIos: false,
          tiktokAndroid: false,
          tiktokAllDevices: false,
          chatGpt: false,
        }),
      } as never,
    );
    return { service, created };
  };

  const DATA_1T = {
    name: 'Vietnamobile Data1t - Daily 7 GB/day - 30 days',
    slug: 'vnm-noidia-data_1t',
    provider: 'vnm-noidia',
    providerPlanId: 'DATA_1T',
    durationDays: 30,
    dataMb: 7168,
    costPrice: 170000,
    price: 170000,
    retailPrice: 470000,
    currency: 'VND',
    isLocalInventory: true,
    isDomesticEsim: true,
  };

  it('should sell at the margin price and keep the file Sell Price as retail', async () => {
    const { service, created } = makeService(289000);

    await service.create(DATA_1T as never);

    expect(created[0]).toMatchObject({ price: 289000, retailPrice: 470000 });
  });

  it('should fall back on the sale price when the file has no Sell Price', async () => {
    const { service, created } = makeService(289000);

    await service.create({ ...DATA_1T, retailPrice: 0 } as never);

    expect(created[0]).toMatchObject({ price: 289000, retailPrice: 289000 });
  });
});
