import { ProviderDepositsService } from './provider-deposits.service';
import { ProviderDepositEntryType } from './infrastructure/persistence/relational/entities/provider-deposit-entry.entity';

/**
 * The point of this screen is spotting drift: what we think is left on deposit
 * with a supplier vs what the supplier says is left. These tests pin that
 * arithmetic down, including the cases that are easy to get wrong (a
 * reconciliation must not move money; a supplier with spend but no deposit
 * entry must still be listed).
 */

function entry(overrides: Record<string, unknown>) {
  return {
    id: 1,
    provider: 'esimaccess',
    type: ProviderDepositEntryType.Deposit,
    amountVnd: 0,
    reportedBalanceVnd: null,
    note: null,
    occurredAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeService(entries: unknown[], spendRows: unknown[]) {
  const entriesRepository = {
    find: jest.fn().mockResolvedValue(entries),
  };

  const qb: Record<string, jest.Mock> = {};
  const chain = () => () => qb;
  qb.innerJoin = jest.fn(chain());
  qb.where = jest.fn(chain());
  qb.andWhere = jest.fn(chain());
  qb.select = jest.fn(chain());
  qb.addSelect = jest.fn(chain());
  qb.groupBy = jest.fn(chain());
  qb.getRawMany = jest.fn().mockResolvedValue(spendRows);

  const orderItemsRepository = { createQueryBuilder: () => qb };

  return new ProviderDepositsService(
    entriesRepository as never,
    orderItemsRepository as never,
  );
}

describe('ProviderDepositsService.getSummary', () => {
  it('should report the balance left and how far the supplier disagrees', async () => {
    const service = makeService(
      [
        entry({ id: 1, amountVnd: 100_000_000 }),
        entry({
          id: 2,
          type: ProviderDepositEntryType.Reconciliation,
          amountVnd: 0,
          reportedBalanceVnd: 41_500_000,
          occurredAt: new Date('2026-02-01T00:00:00.000Z'),
        }),
      ],
      [{ provider: 'esimaccess', spent: '58000000' }],
    );

    const [row] = await service.getSummary();

    expect(row.provider).toBe('esimaccess');
    expect(row.totalDepositedVnd).toBe(100_000_000);
    expect(row.totalSpentVnd).toBe(58_000_000);
    expect(row.expectedBalanceVnd).toBe(42_000_000);
    expect(row.reportedBalanceVnd).toBe(41_500_000);
    // Supplier says 500k less than our books — that is the drift to chase.
    expect(row.differenceVnd).toBe(-500_000);
    expect(row.reportedAt).toBe('2026-02-01T00:00:00.000Z');
  });

  it('should not let a reconciliation entry change the deposited total', async () => {
    const service = makeService(
      [
        entry({ id: 1, amountVnd: 10_000_000 }),
        entry({
          id: 2,
          type: ProviderDepositEntryType.Reconciliation,
          // A stray amount on a reconciliation row must be ignored, otherwise
          // simply recording what the supplier said would inflate the deposit.
          amountVnd: 999_999,
          reportedBalanceVnd: 10_000_000,
        }),
      ],
      [],
    );

    const [row] = await service.getSummary();
    expect(row.totalDepositedVnd).toBe(10_000_000);
  });

  it('should keep the latest reported balance, not the first one', async () => {
    const service = makeService(
      [
        entry({ id: 1, reportedBalanceVnd: 1_000_000 }),
        entry({
          id: 2,
          reportedBalanceVnd: 2_000_000,
          occurredAt: new Date('2026-03-01T00:00:00.000Z'),
        }),
      ],
      [],
    );

    const [row] = await service.getSummary();
    expect(row.reportedBalanceVnd).toBe(2_000_000);
  });

  it('should list a supplier that has spend but no deposit entry yet', async () => {
    const service = makeService([], [{ provider: 'airalo', spent: '250000' }]);

    const [row] = await service.getSummary();
    expect(row.provider).toBe('airalo');
    expect(row.totalDepositedVnd).toBe(0);
    expect(row.expectedBalanceVnd).toBe(-250_000);
    // Never reported ⇒ no drift can be computed yet.
    expect(row.differenceVnd).toBeNull();
  });
});

describe('ProviderDepositsService entries in USD or VND (vande-0612 #023)', () => {
  function makeWriter(rate: number | null = 26_000) {
    const saved: Record<string, unknown>[] = [];
    const entriesRepository = {
      create: jest.fn((x: Record<string, unknown>) => x),
      save: jest.fn((x: Record<string, unknown>) => {
        saved.push({ ...x });
        return Promise.resolve(x);
      }),
      findOne: jest.fn(),
    };
    const service = new ProviderDepositsService(
      entriesRepository as never,
      {} as never,
      { getUsdToVndRate: jest.fn().mockResolvedValue(rate) } as never,
    );
    return { service, saved, entriesRepository };
  }

  it('should keep a dollar deposit as typed and count it in VND at the rate', async () => {
    const { service, saved } = makeWriter();

    await service.createEntry({
      provider: 'Airalo',
      currency: 'USD',
      amount: 2000,
      reportedBalance: 1650.5,
    });

    expect(saved[0]).toMatchObject({
      provider: 'airalo',
      currency: 'USD',
      amount: 2000,
      reportedBalance: 1650.5,
      exchangeRate: 26_000,
      amountVnd: 52_000_000,
      reportedBalanceVnd: 42_913_000,
    });
  });

  it('should use the rate the admin typed over the current one', async () => {
    const { service, saved } = makeWriter();

    await service.createEntry({
      provider: 'airalo',
      currency: 'USD',
      amount: 100,
      exchangeRate: 25_500,
    });

    expect(saved[0]).toMatchObject({
      exchangeRate: 25_500,
      amountVnd: 2_550_000,
    });
  });

  it('should read an entry from an older screen as VND, as before', async () => {
    const { service, saved } = makeWriter();

    await service.createEntry({
      provider: 'esimaccess',
      amountVnd: 78_330_000,
      reportedBalanceVnd: 1_000_000,
    });

    expect(saved[0]).toMatchObject({
      currency: 'VND',
      amount: 78_330_000,
      amountVnd: 78_330_000,
      reportedBalanceVnd: 1_000_000,
      exchangeRate: null,
    });
  });

  it('should refuse a dollar entry when no rate is known', async () => {
    const { service } = makeWriter(null);

    await expect(
      service.createEntry({ provider: 'airalo', currency: 'USD', amount: 10 }),
    ).rejects.toThrow('tỷ giá');
  });

  it('should keep the rate of an entry when only its amount is corrected', async () => {
    const { service, saved, entriesRepository } = makeWriter(30_000);
    entriesRepository.findOne.mockResolvedValue({
      id: 7,
      currency: 'USD',
      amount: '100.00',
      reportedBalance: null,
      exchangeRate: '25000.00',
      amountVnd: '2500000',
      reportedBalanceVnd: null,
    });

    await service.updateEntry(7, { amount: 120 });

    expect(saved[0]).toMatchObject({
      amount: 120,
      exchangeRate: 25_000,
      amountVnd: 3_000_000,
    });
  });

  it('should say which currency each supplier keeps its deposit in', async () => {
    const service = makeService(
      [
        entry({
          id: 1,
          provider: 'airalo',
          amountVnd: 52_000_000,
          currency: 'USD',
        }),
        entry({ id: 2, provider: 'esimaccess', amountVnd: 1_000_000 }),
      ],
      [],
    );

    const rows = await service.getSummary();

    expect(rows.map((r) => [r.provider, r.currency])).toEqual([
      ['airalo', 'USD'],
      ['esimaccess', 'VND'],
    ]);
  });
});

describe('ProviderDepositsService dollar view (vande-0612 #023)', () => {
  it('should keep dollars typed as typed and convert only VND figures', async () => {
    const qb: Record<string, jest.Mock> = {};
    const chain = () => () => qb;
    for (const k of [
      'innerJoin',
      'where',
      'andWhere',
      'select',
      'addSelect',
      'groupBy',
    ]) {
      qb[k] = jest.fn(chain());
    }
    qb.getRawMany = jest
      .fn()
      .mockResolvedValue([{ provider: 'airalo', spent: '26000000' }]);
    const service = new ProviderDepositsService(
      {
        find: jest.fn().mockResolvedValue([
          entry({
            provider: 'airalo',
            currency: 'USD',
            amount: '2000.50',
            amountVnd: 52_013_000,
            reportedBalance: '1650.00',
            reportedBalanceVnd: 42_900_000,
            exchangeRate: '26000.00',
          }),
        ]),
      } as never,
      { createQueryBuilder: () => qb } as never,
      { getUsdToVndRate: jest.fn().mockResolvedValue(26_000) } as never,
    );

    const [row] = await service.getSummary();

    expect(row.usd).toEqual({
      deposited: 2000.5,
      spent: 1000,
      expected: 1000.5,
      reported: 1650,
      difference: 649.5,
    });
  });
});
