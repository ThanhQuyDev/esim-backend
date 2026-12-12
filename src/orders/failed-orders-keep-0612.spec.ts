import { FAILED_ORDER_KEEP_DAYS, OrdersService } from './orders.service';
import { OrdersRelationalRepository } from './infrastructure/persistence/relational/repositories/order.repository';

/** vande-0612 #008 — failed orders are kept three months, then deleted. */
describe('Failed orders are kept three months (vande-0612 #008)', () => {
  it('should delete first, then hide what must not be deleted, at 90 days', async () => {
    const service = Object.create(OrdersService.prototype) as OrdersService;
    const i = service as unknown as Record<string, unknown>;
    const calls: unknown[][] = [];
    i.orderRepository = {
      purgeFailedOlderThan: (...a: unknown[]) => {
        calls.push(['purge', ...a]);
        return Promise.resolve(3);
      },
      softDeleteByStatusOlderThan: (...a: unknown[]) => {
        calls.push(['hide', ...a]);
        return Promise.resolve(1);
      },
    };
    i.logger = { log: jest.fn() };

    await service.cleanupFailedOrders();

    expect(FAILED_ORDER_KEEP_DAYS).toBe(90);
    expect(calls).toEqual([
      ['purge', 90],
      ['hide', 'failed', 90],
    ]);
  });

  const purgeWith = async (rows: { id: number }[]) => {
    const query = jest.fn().mockResolvedValueOnce(rows).mockResolvedValue([]);
    const repo = new OrdersRelationalRepository({
      manager: {
        transaction: (run: (m: unknown) => unknown) => run({ query }),
      },
    } as never);
    const count = await repo.purgeFailedOlderThan(90);
    return { count, calls: query.mock.calls as [string, unknown[]][] };
  };

  it('should delete nothing when no order qualifies', async () => {
    const { count, calls } = await purgeWith([]);
    expect(count).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it('should only delete the orders it selected, the order last', async () => {
    const { count, calls } = await purgeWith([{ id: 7 }, { id: 9 }]);
    expect(count).toBe(2);
    const deletes = calls.slice(1);
    expect(deletes.every(([, params]) => String(params[0]) === '7,9')).toBe(
      true,
    );
    expect(deletes[deletes.length - 1][0]).toContain('DELETE FROM "order"');
  });

  it('should skip orders tied to money or an esim', async () => {
    const [[sql]] = (await purgeWith([])).calls;
    expect(sql).toContain(`o.status = 'failed'`);
    for (const guard of [
      'paymentId',
      'refundedAmountVnd',
      'JOIN esim',
      'FROM invoice',
      'FROM wallet_transaction',
      'FROM partner_wallet_transaction',
      'FROM order_refund',
      'FROM order_partner_commission',
      'FROM ticket',
    ])
      expect(sql).toContain(guard);
  });
});
