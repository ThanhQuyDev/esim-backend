import { DestinationsService } from './destinations.service';
import { DestinationsRelationalRepository } from './infrastructure/persistence/relational/repositories/destination.repository';
import { PlansService } from '../plans/plans.service';
import { OrdersService } from '../orders/orders.service';

/**
 * vande-0612 #022 — a city under a country ("Hà Nội" under Vietnam) sells the
 * country's plans, names the country, and keeps its own sales count.
 */
describe('City under a country (vande-0612 #022)', () => {
  const HANOI = { id: 228, parentId: 188, slug: 'hanoi-esim' };
  const VIETNAM = {
    id: 188,
    parentId: null,
    name: 'Vietnam (Việt Nam)',
    title: 'Vietnam',
    titleVi: 'Việt Nam',
    slug: 'vietnam-esim',
    slugVi: 'esim-viet-nam',
    flagUrl: null,
  };

  it("should sell the country's plans on the city page", async () => {
    const findManyWithPagination = jest.fn().mockResolvedValue([[], 0]);
    const service = Object.create(PlansService.prototype) as PlansService;
    Object.assign(service, {
      plansRepository: { findManyWithPagination },
      attachStorefrontFacts: jest.fn().mockResolvedValue([]),
      destinationsService: {
        findBySlug: jest.fn().mockResolvedValue(HANOI),
      },
    });

    await service.findPlansByDestination('esim-ha-noi');

    expect(
      findManyWithPagination.mock.calls[0][0].filterOptions.destinationId,
    ).toBe(188);
  });

  it('should name the country on the city page', async () => {
    const repo = {
      findBySlug: jest.fn().mockResolvedValue({ ...HANOI }),
      findById: jest.fn().mockResolvedValue(VIETNAM),
    };
    const service = new DestinationsService(repo as never);

    const found = await service.findBySlugOrFormer('esim-ha-noi');

    expect(repo.findById).toHaveBeenCalledWith(188);
    expect(found?.parent).toMatchObject({
      id: 188,
      slugVi: 'esim-viet-nam',
      titleVi: 'Việt Nam',
    });
  });

  it('should keep a value that a save leaves out', async () => {
    const saved: Record<string, unknown>[] = [];
    const typeorm = {
      findOne: jest.fn().mockResolvedValue({
        id: 228,
        name: 'Hà Nội',
        slug: 'hanoi-esim',
        slugVi: 'esim-ha-noi',
        countryCode: 'VN',
        parentId: 188,
      }),
      create: jest.fn((x: Record<string, unknown>) => x),
      save: jest.fn((x: Record<string, unknown>) => {
        saved.push(x);
        return Promise.resolve(x);
      }),
    };
    const repo = new DestinationsRelationalRepository(typeorm as never);

    // What the service hands on for a save that only sends `isPopular`.
    await repo.update(228, { isPopular: true, slugVi: undefined } as never);

    expect(saved[0]).toMatchObject({ slugVi: 'esim-ha-noi', isPopular: true });
  });

  describe('the page a line was bought on', () => {
    const citySoldOn = (rows: unknown[]) => {
      const query = jest.fn().mockResolvedValue(rows);
      const service = Object.create(OrdersService.prototype) as OrdersService;
      Object.assign(service, { dataSource: { query } });
      const run = (sourceDestinationId: unknown) =>
        (
          service as unknown as {
            citySoldOn: (item: unknown) => Promise<number | null>;
          }
        ).citySoldOn({
          planId: 1,
          quantity: 1,
          sourceDestinationId,
          plan: { destinationId: 188 },
        });
      return { run, query };
    };

    it('should keep a city under the plan country', async () => {
      const { run, query } = citySoldOn([{ '?column?': 1 }]);

      await expect(run(228)).resolves.toBe(228);
      expect(query.mock.calls[0][1]).toEqual([228, 188]);
    });

    it('should drop a page that is not a city of that country', async () => {
      const { run } = citySoldOn([]);

      await expect(run(88)).resolves.toBeNull();
    });

    it('should not look anything up without a page', async () => {
      const { run, query } = citySoldOn([]);

      await expect(run(undefined)).resolves.toBeNull();
      expect(query).not.toHaveBeenCalled();
    });
  });
});
