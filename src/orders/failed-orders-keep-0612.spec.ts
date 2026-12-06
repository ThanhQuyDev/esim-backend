import { FAILED_ORDER_KEEP_DAYS, OrdersService } from './orders.service';

/** vande-0612 #008 — failed orders stay in the list for three months (was one week). */
describe('Failed orders are kept three months (vande-0612 #008)', () => {
  it('should hide failed orders only once they are 90 days old', async () => {
    const service = Object.create(OrdersService.prototype) as OrdersService;
    const i = service as unknown as Record<string, unknown>;
    const softDeleteByStatusOlderThan = jest.fn().mockResolvedValue(2);
    i.orderRepository = { softDeleteByStatusOlderThan };
    i.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

    await service.cleanupFailedOrders();

    expect(FAILED_ORDER_KEEP_DAYS).toBe(90);
    expect(softDeleteByStatusOlderThan).toHaveBeenCalledWith('failed', 90);
  });
});
