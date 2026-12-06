import { EsimsService } from './esims.service';

/**
 * vande-0612 #007 — an eSIM Access eSIM installed but not yet activated has no
 * usage to report (the usage API answers an empty list). That used to throw,
 * and the install time and EID — which /esim/query already knew — were never
 * fetched until the customer activated it, a day or more later.
 */
describe('eSIM Access: install time and EID before any usage (vande-0612 #007)', () => {
  function makeService(usage: unknown) {
    const updates: Record<string, unknown>[] = [];
    const service = Object.create(EsimsService.prototype) as EsimsService;
    const i = service as unknown as Record<string, unknown>;
    i.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    i.esimAccessService = {
      getDataUsage: jest.fn().mockResolvedValue(usage),
      queryEsims: jest.fn().mockResolvedValue([
        {
          iccid: '8910300000071838225',
          esimTranNo: '26112917010020',
          installationTime: '2026-11-29T17:14:55+0000',
          activateTime: null,
          eid: '89049032007008882600098386657797',
        },
      ]),
    };
    i.esimsRepository = {
      findOrderRequestId: jest.fn().mockResolvedValue('B26112917010018'),
      findByIdWithRelations: jest.fn().mockResolvedValue(null),
      update: jest.fn((_id: unknown, patch: Record<string, unknown>) => {
        updates.push(patch);
        return Promise.resolve(patch);
      }),
    };
    i.applyAllowanceFloor = jest.fn().mockResolvedValue(undefined);
    i.hasAddedDays = jest.fn().mockResolvedValue(false);
    // The time bar drawn afterwards is not what this test is about.
    i.withTimeline = jest.fn((_e: unknown, u: unknown) => Promise.resolve(u));
    return { service, updates, i };
  }

  const esim = {
    id: 802,
    provider: 'esimaccess',
    iccid: '8910300000071838225',
    esimTranNo: '26112917010020',
    dataUsed: '0',
    dataTotal: '2048',
    installedAt: null,
    activatedAt: null,
    expiresAt: null,
    eid: null,
  } as never;

  it('should store the install time and EID while there is no usage yet', async () => {
    const { service, updates } = makeService(null);
    const result = await service.getDataUsage(esim);

    expect(updates).toHaveLength(1);
    expect(updates[0].installedAt).toEqual(new Date('2026-11-29T17:14:55Z'));
    expect(updates[0].eid).toBe('89049032007008882600098386657797');
    // Not activated: no activation date is made up, the stored figures stay.
    expect(updates[0]).not.toHaveProperty('activatedAt');
    expect(updates[0].dataUsed).toBe('0');
    expect(result.status).toBe('NOT_ACTIVE');
  });

  it('should still read usage when there is some', async () => {
    const { service, updates } = makeService({
      totalData: 2 * 1024 * 1024 * 1024,
      dataUsage: 350 * 1024 * 1024,
      lastUpdateTime: '2026-12-01T10:40:00+0000',
    });
    const result = await service.getDataUsage(esim);

    expect(result.dataUsed).toBe(350);
    expect(result.status).toBe('ACTIVE');
    expect(updates[0].eid).toBe('89049032007008882600098386657797');
  });
});
