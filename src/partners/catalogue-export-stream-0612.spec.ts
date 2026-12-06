import * as ExcelJS from 'exceljs';
import { PassThrough } from 'stream';
import { CATALOGUE_EXPORT_PAGE, PartnersService } from './partners.service';

/**
 * vande-0612 #012 — the price list export built the whole file first, in
 * pages of 500; on beta's ~50,000 plans it ran past the proxy's 60 s and the
 * partner got "Không xuất được bảng giá". It is now written out as it is
 * read, in big pages.
 */
describe('Partner price list export (vande-0612 #012)', () => {
  const plan = (id: number) => ({
    id,
    slug: `plan-${id}`,
    name: `Plan ${id}`,
    destinationName: 'Nhật Bản',
    dataMb: 1024,
    durationDays: 7,
    throttleSpeed: null,
    hasCallSms: false,
    call: null,
    sms: null,
    type: 'fixed',
    purchaseKind: 'none',
    topUp: false,
    tiktokAi: true,
    refundable: true,
    isCheapest: false,
    purchasable: true,
    unitPriceVnd: 100_000,
    suggestedRetailVnd: 150_000,
    unitPriceUsd: 4,
    suggestedRetailUsd: 6,
  });

  function makeService(total: number) {
    const service = Object.create(PartnersService.prototype) as PartnersService;
    const calls: { page?: number; limit?: number }[] = [];
    (service as unknown as Record<string, unknown>).getPurchaseCatalogue =
      jest.fn((_id: number, f: { page?: number; limit?: number }) => {
        calls.push(f);
        const from = ((f.page ?? 1) - 1) * (f.limit ?? 0);
        const n = Math.max(0, Math.min(f.limit ?? 0, total - from));
        return Promise.resolve({
          plans: Array.from({ length: n }, (_, i) => plan(from + i + 1)),
          totalCount: total,
        });
      });
    return { service, calls };
  }

  it('should stream every plan, in pages of the export size', async () => {
    const total = CATALOGUE_EXPORT_PAGE + 3;
    const { service, calls } = makeService(total);
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    let firstChunkBeforeEnd = false;
    out.on('data', (c: Buffer) => {
      if (!chunks.length && calls.length < 2) firstChunkBeforeEnd = true;
      chunks.push(c);
    });

    await service.writeCatalogueExcel(1, { search: 'nhat' }, out);

    expect(calls.map((c) => c.limit)).toEqual([
      CATALOGUE_EXPORT_PAGE,
      CATALOGUE_EXPORT_PAGE,
    ]);
    expect(calls[0]).toMatchObject({ search: 'nhat', page: 1 });
    // Bytes leave before the last page is read.
    expect(firstChunkBeforeEnd).toBe(true);

    const book = new ExcelJS.Workbook();
    await book.xlsx.load(Buffer.concat(chunks) as never);
    const sheet = book.getWorksheet('Danh sách sản phẩm')!;
    expect(sheet.rowCount).toBe(total + 1);
    expect(sheet.getRow(1).getCell(1).value).toBe('Mã gói cước');
    expect(sheet.getRow(2).getCell(1).value).toBe('plan-1');
    expect(sheet.getRow(total + 1).getCell(1).value).toBe(`plan-${total}`);
  });

  it('should still give a whole file as a buffer', async () => {
    const { service } = makeService(2);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load((await service.exportCatalogueToExcel(1)) as never);
    expect(book.getWorksheet('Danh sách sản phẩm')!.rowCount).toBe(3);
  });
});
