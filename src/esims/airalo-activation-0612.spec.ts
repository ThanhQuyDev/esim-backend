import { EsimsService } from './esims.service';

/**
 * vande-0612 #010 — Airalo reports no activation time, only the expiry, and
 * its plan runs the bought days from activation. "Kích hoạt gói" was the
 * moment our poll first saw the eSIM in use (16 days late on one eSIM); it is
 * now the expiry less the plan's days, and corrects a stored value.
 */
describe('Airalo activation time from the expiry (vande-0612 #010)', () => {
  function makeService(usage: Record<string, unknown>, topups = 0) {
    const updates: Record<string, unknown>[] = [];
    const service = Object.create(EsimsService.prototype) as EsimsService;
    const i = service as unknown as Record<string, unknown>;
    i.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    i.airaloService = {
      isRateLimited: () => false,
      getDataUsage: jest.fn().mockResolvedValue(usage),
    };
    i.esimsRepository = {
      findByIdWithRelations: jest
        .fn()
        .mockResolvedValue({ plan: { durationDays: 30 } }),
      countTopupsByIccids: jest
        .fn()
        .mockResolvedValue(
          new Map(topups ? [['8901', { count: topups, lastAt: null }]] : []),
        ),
      update: jest.fn((_id: unknown, patch: Record<string, unknown>) => {
        updates.push(patch);
        return Promise.resolve(patch);
      }),
    };
    i.applyAllowanceFloor = jest.fn().mockResolvedValue(undefined);
    i.hasAddedDays = jest.fn().mockResolvedValue(false);
    // The time bar drawn afterwards is not what this test is about.
    i.withTimeline = jest.fn((_e: unknown, u: unknown) => Promise.resolve(u));
    return { service, updates };
  }

  const esim = {
    id: 676,
    provider: 'airalo',
    iccid: '8901',
    // Stamped by a poll on 21/11; the plan really started on 05/11.
    activatedAt: new Date('2026-11-21T14:45:33Z'),
    expiresAt: new Date('2026-12-05T05:37:30Z'),
  } as never;

  const active = {
    total: 10240,
    remaining: 5000,
    is_unlimited: false,
    status: 'ACTIVE',
    expired_at: '2026-12-05 05:37:30',
  };

  it('should take the activation as the expiry less the plan days, over a stored poll time', async () => {
    const { service, updates } = makeService(active);
    const result = await service.getDataUsage(esim);

    expect(result.activatedAt).toBe('2026-11-05T05:37:30.000Z');
    expect(updates[0].activatedAt).toEqual(new Date('2026-11-05T05:37:30Z'));
  });

  it('should leave it alone after a top-up, whose package sets the expiry', async () => {
    const { service, updates } = makeService(active, 1);
    await service.getDataUsage(esim);

    expect(updates[0]).not.toHaveProperty('activatedAt');
  });

  it('should not make one up before the eSIM is activated', async () => {
    const { service, updates } = makeService({
      ...active,
      status: 'NOT_ACTIVE',
    });
    await service.getDataUsage({
      ...(esim as object),
      activatedAt: null,
    } as never);

    expect(updates[0]).not.toHaveProperty('activatedAt');
  });
});
