import { Workbook } from 'exceljs';
import { EsimsImportService } from './esims-import.service';

/**
 * vande-0612 #017 — the "Provider" column (after "eSIM Type") names each
 * row's supplier by its system name in "Danh sách Nhà cung cấp". The import
 * never makes a supplier up: an unknown one is an error on its row and
 * nothing is created for it.
 */

const TRAVEL_HEADERS = [
  'Country',
  'Country Code',
  'eSIM Type',
  'Provider',
  'Plan ID',
  'Name',
  'Data',
  'Days',
  'Bundle Type',
  'Expried Time',
  'Carrier',
  'Network',
  'Infrastructure',
  'Roaming',
  'IP',
  'Throttled Speed',
  'APN',
  'Topup',
  'eKYC',
  'Hot-Spot',
  'Hot-Spot Allow',
  'Support Phone Number',
  'Call',
  'SMS',
  'ICCID',
  'Phone Number',
  'LPA',
  'Cost Price',
  'Sell Price',
];

type Row = Partial<Record<(typeof TRAVEL_HEADERS)[number], unknown>>;

async function buildTravelFile(rows: Row[]): Promise<Buffer> {
  const workbook = new Workbook();
  const sheet = workbook.addWorksheet('Sheet1');
  sheet.addRow(TRAVEL_HEADERS);
  for (const r of rows) {
    sheet.addRow(TRAVEL_HEADERS.map((h) => r[h] ?? null));
  }
  return (await workbook.xlsx.writeBuffer()) as unknown as Buffer;
}

const VIETTEL_ROW: Row = {
  Country: 'Vietnam',
  'Country Code': 'VN',
  'eSIM Type': 'Travel',
  Provider: 'viettel',
  'Plan ID': '150M',
  Name: 'Viettel - Daily 5 GB/day - 30 days',
  Data: '5 GB',
  Days: 30,
  'Bundle Type': 'Daily',
  'Expried Time': '25/12/2026',
  Carrier: 'Viettel',
  Network: '5G',
  Infrastructure: 'Viettel',
  Roaming: 'Không',
  IP: 'VN',
  'Throttled Speed': 'Terminate',
  APN: 'v-internet',
  Topup: 'Không',
  eKYC: 'Không',
  'Hot-Spot': 'Có',
  'Hot-Spot Allow': '5GB',
  ICCID: '8984048000978915837',
  LPA: 'LPA:1$smdp.example$CODE',
  'Cost Price': 195000,
  'Sell Price': 440000,
};

function makeService(opts: {
  registered?: string[];
  existingPlan?: Record<string, unknown> | null;
  existingEsim?: Record<string, unknown> | null;
  stockLeft?: unknown[];
  oldPlan?: Record<string, unknown> | null;
}) {
  const planCreates: Record<string, unknown>[] = [];
  const planUpdates: { id: unknown; patch: Record<string, unknown> }[] = [];
  const esimUpdates: { id: unknown; patch: Record<string, unknown> }[] = [];
  const esimCreates: Record<string, unknown>[] = [];

  const service = new EsimsImportService(
    {
      markStockUploaded: jest.fn().mockResolvedValue(undefined),
      findByIccidWithDeleted: jest
        .fn()
        .mockResolvedValue(opts.existingEsim ?? null),
      create: jest.fn((payload: Record<string, unknown>) => {
        esimCreates.push(payload);
        return Promise.resolve({ id: 1 });
      }),
      restore: jest.fn().mockResolvedValue(undefined),
      update: jest.fn((id: unknown, patch: Record<string, unknown>) => {
        esimUpdates.push({ id, patch });
        return Promise.resolve({ id });
      }),
      findAvailableByPlanId: jest.fn().mockResolvedValue(opts.stockLeft ?? []),
    } as never,
    {
      create: jest.fn((payload: Record<string, unknown>) => {
        planCreates.push(payload);
        return Promise.resolve({ id: 99 });
      }),
      update: jest.fn((id: unknown, patch: Record<string, unknown>) => {
        planUpdates.push({ id, patch });
        return Promise.resolve(patch);
      }),
      localRetailVnd: jest.fn((cost: number) => Promise.resolve(cost + 20000)),
    } as never,
    {
      findBySlug: jest.fn().mockResolvedValue(opts.existingPlan ?? null),
      slugOwner: jest.fn().mockResolvedValue(null),
      findById: jest.fn().mockResolvedValue(opts.oldPlan ?? null),
      update: jest.fn(),
    } as never,
    {
      findByCountryCode: jest.fn().mockResolvedValue({ id: 5 }),
      findByName: jest.fn().mockResolvedValue(null),
    } as never,
    {
      query: jest
        .fn()
        .mockResolvedValue(
          (opts.registered ?? ['viettel']).map((provider) => ({ provider })),
        ),
    } as never,
  );

  return { service, planCreates, planUpdates, esimUpdates, esimCreates };
}

describe('Import by the Provider column (vande-0612 #017)', () => {
  it('should file a Local row under the supplier the file names, as named', async () => {
    const { service, planCreates } = makeService({
      registered: ['vnm-noidia'],
    });

    const res = await service.importFromExcel(
      await buildTravelFile([
        {
          ...VIETTEL_ROW,
          'eSIM Type': 'Local',
          Provider: 'VNM-noidia',
          Carrier: 'Vietnamobile',
          'Plan ID': 'DATA_1T',
        },
      ]),
      undefined,
      undefined,
      undefined,
      'travel',
    );

    expect(res.errors).toEqual([]);
    expect(planCreates).toHaveLength(1);
    // Not "vietnamobile-noidia" made up from the Carrier column.
    expect(planCreates[0].provider).toBe('vnm-noidia');
    expect(planCreates[0].isDomesticEsim).toBe(true);
    // The carrier's name, as the file writes it.
    expect(planCreates[0].operatorName).toBe('Vietnamobile');
  });

  it('should file a Travel row of a supplier created by hand, without a suffix', async () => {
    const { service, planCreates } = makeService({ registered: ['vinaphone'] });

    await service.importFromExcel(
      await buildTravelFile([
        { ...VIETTEL_ROW, Provider: 'vinaphone', Carrier: 'Vinaphone' },
      ]),
      undefined,
      undefined,
      undefined,
      'domestic',
    );

    expect(planCreates[0].provider).toBe('vinaphone');
    expect(planCreates[0].isDomesticEsim).toBe(false);
  });

  it('should refuse a row whose supplier was not created, and create nothing', async () => {
    const { service, planCreates, esimCreates } = makeService({
      registered: ['viettel'],
    });

    const res = await service.importFromExcel(
      await buildTravelFile([
        {
          ...VIETTEL_ROW,
          'eSIM Type': 'Local',
          Provider: 'vietnamobile-noidia',
        },
      ]),
    );

    expect(planCreates).toHaveLength(0);
    expect(esimCreates).toHaveLength(0);
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0].row).toBe(2);
    expect(res.errors[0].error).toContain('vietnamobile-noidia');
    expect(res.errors[0].error).toContain('Danh sách Nhà cung cấp');
  });

  it('should refuse a blank Provider cell', async () => {
    const { service, planCreates } = makeService({});

    const res = await service.importFromExcel(
      await buildTravelFile([{ ...VIETTEL_ROW, Provider: null }]),
    );

    expect(planCreates).toHaveLength(0);
    expect(res.errors[0].error).toBe('Provider is empty');
  });

  it('should not make a supplier up from an old file without the column either', async () => {
    const { service, planCreates } = makeService({ registered: ['viettel'] });

    const res = await service.importFromExcel(
      await buildTravelFile([
        { ...VIETTEL_ROW, Provider: undefined, Carrier: 'Vietnamobile' },
      ]).then(async () => {
        // Same file, Provider column dropped.
        const wb = new Workbook();
        const sheet = wb.addWorksheet('Sheet1');
        const headers = TRAVEL_HEADERS.filter((h) => h !== 'Provider');
        sheet.addRow(headers);
        sheet.addRow(
          headers.map((h) =>
            h === 'Carrier'
              ? 'Vietnamobile'
              : ((VIETTEL_ROW as Row)[h] ?? null),
          ),
        );
        return (await wb.xlsx.writeBuffer()) as unknown as Buffer;
      }),
    );

    expect(planCreates).toHaveLength(0);
    expect(res.errors[0].error).toContain('vietnamobile');
  });

  // vande-0612 #019: "Infrastructure" (after "Network") is kept on the plan,
  // as written, for "Nhà mạng hỗ trợ": "iTEL 4G/5G – Hạ tầng VinaPhone".
  it('should keep the Infrastructure column on the plan, as written', async () => {
    const { service, planCreates } = makeService({
      registered: ['itel-noidia'],
    });

    await service.importFromExcel(
      await buildTravelFile([
        {
          ...VIETTEL_ROW,
          'eSIM Type': 'Local',
          Provider: 'itel-noidia',
          Carrier: 'iTEL',
          Network: '4G/5G',
          Infrastructure: 'VinaPhone',
        },
      ]),
    );

    expect(planCreates[0]).toMatchObject({
      operatorName: 'iTEL',
      speed: '4G/5G',
      infrastructure: 'VinaPhone',
    });
  });
});
