import { WalletsService } from './wallets.service';
import { OrderReferralStatusEnum } from './wallets.enum';

/**
 * vande-0612 #006 — an order an admin places for a customer ("Đặt đơn hộ",
 * "Đặt eSIM hàng loạt") earns the customer no eXU, while its spend still
 * counts towards the membership tier.
 */
describe('Admin-placed orders earn no eXU (vande-0612 #006)', () => {
  function makeWallets() {
    const transactions: unknown[][] = [];
    const service = Object.create(WalletsService.prototype) as WalletsService;
    const internals = service as unknown as Record<string, unknown>;
    internals.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    internals.createTransaction = jest.fn((...args: unknown[]) => {
      transactions.push(args);
      return Promise.resolve({ id: 'tx-1' });
    });
    internals.orderRepository = { update: jest.fn() };
    internals.captureHoldForOrder = jest.fn();
    internals.recordPurchaseSpend = jest.fn().mockResolvedValue(undefined);
    internals.orderReferralRepository = {
      findOne: jest.fn().mockResolvedValue({
        id: 1,
        status: OrderReferralStatusEnum.PENDING,
        referrerUserId: 3,
        refereeUserId: 7,
        rewardVnd: 10000,
      }),
      save: jest.fn(),
    };
    return { service, internals, transactions };
  }

  const order = (paymentMethod: string, cashbackAmountVnd = 4960) =>
    ({
      id: 12,
      userId: 7,
      paymentMethod,
      orderType: 'ESIM',
      cashbackAmountVnd,
      cashbackPercentSnapshot: 2,
      cashbackTransactionId: null,
      walletSpentVndAmount: 0,
      eligibleSpendVnd: 248000,
    }) as never;

  it('should credit no eXU and no referral reward, but still record the spend for the tier', async () => {
    const { service, internals, transactions } = makeWallets();
    await service.completePaidOrderBenefits(order('admin_manual'));

    expect(transactions).toHaveLength(0);
    expect(internals.recordPurchaseSpend).toHaveBeenCalledTimes(1);
  });

  it('should keep crediting eXU on an order the customer paid for', async () => {
    const { service, transactions } = makeWallets();
    await service.completePaidOrderBenefits(order('ONEPAY'));

    expect(transactions.length).toBeGreaterThan(0);
  });
});
