import * as ExcelJS from 'exceljs';
import { PlansExportService } from './plans-export.service';
import { EsimsExportService } from '../esims/esims-export.service';

/**
 * vande-0612 #048: exports name a plan under the naming rule ("Japan - Daily
 * 1 GB/day - 7 days"), and the admin's plan list adds the supplier's own name.
 */
async function sheetOf(buffer: unknown, name: string) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as never);
  const sheet = workbook.getWorksheet(name)!;
  const header = (sheet.getRow(1).values as unknown[]).slice(1).map(String);
  const row = (sheet.getRow(2).values as unknown[]).slice(1);
  return { header, cell: (h: string) => row[header.indexOf(h)] };
}

describe('Plan names in the exports', () => {
  it('should name an admin plan list row by the rule and add "Tên gói của NCC"', async () => {
    const plan = {
      id: 1,
      name: 'JP 1GB/Day 7D (supplier)',
      standardName: 'Japan - Daily 1 GB/day - 7 days',
      slug: 'jp-1gb',
      provider: 'airalo',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const service = new PlansExportService(
      { findAllForExport: jest.fn().mockResolvedValue([plan]) } as never,
      { findById: jest.fn() } as never,
    );
    const { header, cell } = await sheetOf(
      await service.exportToExcel(),
      'Plans',
    );
    expect(header.slice(1, 3)).toEqual(['Tên gói', 'Tên gói của NCC']);
    expect(cell('Tên gói')).toBe('Japan - Daily 1 GB/day - 7 days');
    expect(cell('Tên gói của NCC')).toBe('JP 1GB/Day 7D (supplier)');
  });

  it('should name an admin eSIM row by the rule with the days chosen', async () => {
    const service = new EsimsExportService({
      findAllForExport: jest.fn().mockResolvedValue([
        {
          id: 3,
          iccid: '89',
          createdAt: new Date(),
          plan: {
            id: 7,
            name: 'Supplier day pass',
            standardName: 'Japan - Daily 1 GB/day - 1 day',
            durationDays: 1,
            type: 'daily',
          },
        },
      ]),
      findOrderNumbersByOrderItemIds: jest.fn().mockResolvedValue(new Map()),
      findChosenDaysByIds: jest.fn().mockResolvedValue(new Map([[3, 5]])),
      countTopupsByIccids: jest.fn().mockResolvedValue(new Map()),
    } as never);
    const { cell } = await sheetOf(await service.exportToExcel(), 'eSIM Data');
    expect(cell('Tên gói')).toBe('Japan - Daily 1 GB/day - 5 days');
  });

  it('should keep the supplier name for a plan without a standard name', async () => {
    const service = new PlansExportService(
      {
        findAllForExport: jest.fn().mockResolvedValue([
          {
            id: 2,
            name: 'Old plan',
            slug: 'old',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ]),
      } as never,
      { findById: jest.fn() } as never,
    );
    const { cell } = await sheetOf(await service.exportToExcel(), 'Plans');
    expect(cell('Tên gói')).toBe('Old plan');
  });
});
