import { BadRequestException } from '@nestjs/common';
import { OrdersService } from './orders.service';
import { CouponsService } from '../coupons/coupons.service';

/**
 * vande-0612 #004 — "Đặt đơn hộ" and "Đặt eSIM hàng loạt" take a voucher, so
 * a customer the shop orders for gets the price they saw on the website, and
 * the order's revenue is what was really charged.
 */
describe('Voucher on orders placed by an admin (vande-0612 #004)', () => {
  const PLAN = {
    id: 3,
    slug: 'ID_1_7',
    providerPlanId: 'JC056',
    currency: 'USD',
  };
  const DTO = {
    email: 'khach@example.com',
    packageCode: 'JC056',
    slug: 'ID_1_7',
    quantity: 1,
  };

  function makeService(
    paid: Record<string, unknown> = { id: 11, couponCode: 'ESIMVN2026' },
  ) {
    const service = Object.create(OrdersService.prototype) as OrdersService;
    const internals = service as unknown as Record<string, unknown>;
    const coupons = {
      assertUsableForAdminOrders: jest.fn((code: string) =>
        Promise.resolve(code.toUpperCase()),
      ),
      applyCoupon: jest.fn().mockResolvedValue(undefined),
    };
    const usersService = {
      findByEmail: jest.fn().mockResolvedValue({ id: 42 }),
      create: jest.fn(),
      findById: jest
        .fn()
        .mockResolvedValue({ id: 5, email: 'admin@example.com' }),
    };
    internals.couponsService = coupons;
    internals.usersService = usersService;
    internals.plansService = { findBySlug: jest.fn().mockResolvedValue(PLAN) };
    internals.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    internals.createPendingOrder = jest
      .fn()
      .mockResolvedValue({ id: 11, orderNumber: 'MAN-1' });
    internals.exchangeRateService = {
      getUsdToVndRate: jest.fn().mockResolvedValue(25000),
    };
    internals.finalizePaidOrder = jest.fn().mockResolvedValue(paid);
    internals.submitProviders = jest.fn().mockResolvedValue(undefined);
    internals.orderRepository = {
      findById: jest.fn().mockResolvedValue({ id: 11, orderNumber: 'MAN-1' }),
    };
    return { service, internals, coupons, usersService };
  }

  it('should price the order with the voucher, exactly as at checkout', async () => {
    const { service, internals, coupons } = makeService();
    await service.submitManualOrder(5, { ...DTO, couponCode: ' esimvn2026 ' });

    expect(coupons.assertUsableForAdminOrders).toHaveBeenCalledWith(
      'esimvn2026',
    );
    const submitDto = (internals.createPendingOrder as jest.Mock).mock
      .calls[0][1];
    expect(submitDto.couponCode).toBe('ESIMVN2026');
  });

  it('should count one use of the voucher once the order is paid', async () => {
    const { service, coupons } = makeService();
    await service.submitManualOrder(5, { ...DTO, couponCode: 'ESIMVN2026' });
    expect(coupons.applyCoupon).toHaveBeenCalledWith('ESIMVN2026');
  });

  it('should leave an order without a voucher as before', async () => {
    const { service, internals, coupons } = makeService({
      id: 11,
      couponCode: null,
    });
    await service.submitManualOrder(5, DTO);

    const submitDto = (internals.createPendingOrder as jest.Mock).mock
      .calls[0][1];
    expect(submitDto.couponCode).toBeUndefined();
    expect(coupons.applyCoupon).not.toHaveBeenCalled();
  });

  it('should refuse a bad voucher before making an account or an order', async () => {
    const { service, internals, coupons, usersService } = makeService();
    usersService.findByEmail.mockResolvedValue(null);
    coupons.assertUsableForAdminOrders.mockRejectedValue(
      new BadRequestException('Voucher X đã hết hạn.'),
    );

    await expect(
      service.submitManualOrder(5, { ...DTO, couponCode: 'X' }),
    ).rejects.toThrow(/hết hạn/);
    expect(usersService.create).not.toHaveBeenCalled();
    expect(internals.createPendingOrder).not.toHaveBeenCalled();
  });

  it('should check a bulk upload has uses left for all its orders, before the first', async () => {
    const { service, internals, coupons } = makeService();
    const submit = jest
      .spyOn(service, 'submitManualOrder')
      .mockResolvedValue({ id: 1, orderNumber: 'MAN-1' } as never);
    (internals.plansService as Record<string, unknown>).findByOrderCode = jest
      .fn()
      .mockResolvedValue({
        plan: { ...PLAN, isActive: true, isAbleMultidate: false },
      });

    await service.submitBulkOrders(5, {
      mode: 'email',
      couponCode: 'esimvn2026',
      rows: [
        { slug: 'ID_1_7', quantity: 1, email: 'a@example.com' },
        { slug: 'ID_1_7', quantity: 1, email: 'b@example.com' },
      ],
    });

    expect(coupons.assertUsableForAdminOrders).toHaveBeenCalledWith(
      'esimvn2026',
      2,
    );
    expect(submit).toHaveBeenCalledTimes(2);
    for (const call of submit.mock.calls) {
      expect((call[1] as { couponCode?: string }).couponCode).toBe(
        'ESIMVN2026',
      );
    }
  });

  describe('CouponsService.assertUsableForAdminOrders', () => {
    function coupons(coupon: Record<string, unknown> | null, pending = 0) {
      const svc = Object.create(CouponsService.prototype) as CouponsService;
      const i = svc as unknown as Record<string, unknown>;
      i.couponRepository = { findByCode: jest.fn().mockResolvedValue(coupon) };
      i.orderRepo = { count: jest.fn().mockResolvedValue(pending) };
      return svc;
    }
    const OK = {
      code: 'ESIMVN2026',
      isActive: true,
      suspendedAt: null,
      expiresAt: null,
      maxUsage: 10,
      usageCount: 7,
    };

    it('should give back the code when it can be used', async () => {
      await expect(
        coupons(OK).assertUsableForAdminOrders('esimvn2026'),
      ).resolves.toBe('ESIMVN2026');
    });

    it('should refuse an unknown, switched off or expired code', async () => {
      await expect(
        coupons(null).assertUsableForAdminOrders('NOPE'),
      ).rejects.toThrow(/Không tìm thấy/);
      await expect(
        coupons({ ...OK, isActive: false }).assertUsableForAdminOrders('X'),
      ).rejects.toThrow(/đang tắt/);
      await expect(
        coupons({ ...OK, expiresAt: '2020-01-01' }).assertUsableForAdminOrders(
          'X',
        ),
      ).rejects.toThrow(/hết hạn/);
    });

    it('should refuse when fewer uses are left than orders to place, counting pending ones', async () => {
      // 10 uses, 7 taken, 1 waiting for payment: 2 left.
      await expect(
        coupons(OK, 1).assertUsableForAdminOrders('X', 2),
      ).resolves.toBe('ESIMVN2026');
      await expect(
        coupons(OK, 1).assertUsableForAdminOrders('X', 3),
      ).rejects.toThrow(/chỉ còn 2 lượt/);
    });
  });
});
