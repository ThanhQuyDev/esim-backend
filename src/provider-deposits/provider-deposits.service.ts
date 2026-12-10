import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { OrderItemEntity } from '../order-items/infrastructure/persistence/relational/entities/order-item.entity';
import {
  COMPLETED_ORDER_ITEM_STATUSES,
  COMPLETED_ORDER_STATUSES,
} from '../overview/dto/overview.dto';
import {
  CreateProviderDepositEntryDto,
  ProviderDepositSummaryDto,
  UpdateProviderDepositEntryDto,
} from './dto/provider-deposit.dto';
import {
  ProviderDepositCurrency,
  ProviderDepositEntryEntity,
  ProviderDepositEntryType,
} from './infrastructure/persistence/relational/entities/provider-deposit-entry.entity';
import { ExchangeRateService } from '../plans/exchange-rate.service';

/** What an entry's money fields become, given what the admin typed. */
type Money = {
  currency: ProviderDepositCurrency;
  amount: number | null;
  reportedBalance: number | null;
  exchangeRate: number | null;
  amountVnd: number;
  reportedBalanceVnd: number | null;
};

type RawValue = string | number | null | undefined;

/**
 * Tracks the deposit ("ký quỹ") esim.vn holds with each eSIM supplier.
 *
 * Only the money the admin puts IN is stored. What has been spent is summed
 * live from completed order items, exactly the way the Overview page computes
 * cost — so the two screens can never disagree, and the balance cannot rot if
 * an order is edited later.
 */
@Injectable()
export class ProviderDepositsService {
  constructor(
    @InjectRepository(ProviderDepositEntryEntity)
    private readonly entriesRepository: Repository<ProviderDepositEntryEntity>,
    @InjectRepository(OrderItemEntity)
    private readonly orderItemsRepository: Repository<OrderItemEntity>,
    @Optional()
    private readonly exchangeRates?: ExchangeRateService,
  ) {}

  /** VND for one dollar now; the table's USD view and a USD entry use it. */
  async usdToVndRate(): Promise<number | null> {
    return (await this.exchangeRates?.getUsdToVndRate()) ?? null;
  }

  /**
   * The amounts in the currency the admin chose, and in VND for the balance
   * (vande-0612 #023). A dollar entry is kept as typed with the rate it was
   * turned into VND at, so it reads back exactly as entered.
   */
  private async money(
    dto: {
      currency?: ProviderDepositCurrency;
      amount?: number;
      reportedBalance?: number | null;
      exchangeRate?: number;
      amountVnd?: number;
      reportedBalanceVnd?: number | null;
    },
    current?: ProviderDepositEntryEntity,
  ): Promise<Money> {
    const currency = dto.currency ?? current?.currency ?? 'VND';
    const typedAmount =
      dto.amount ??
      (dto.amountVnd !== undefined && currency === 'VND'
        ? dto.amountVnd
        : undefined) ??
      (current ? this.toNumber(current.amount ?? current.amountVnd) : 0);
    const typedBalance =
      dto.reportedBalance !== undefined
        ? dto.reportedBalance
        : dto.reportedBalanceVnd !== undefined && currency === 'VND'
          ? dto.reportedBalanceVnd
          : current
            ? (current.reportedBalance ?? current.reportedBalanceVnd)
            : null;
    const balance =
      typedBalance === null || typedBalance === undefined
        ? null
        : this.toNumber(typedBalance);

    if (currency === 'VND') {
      return {
        currency,
        amount: Math.round(this.toNumber(typedAmount)),
        reportedBalance: balance === null ? null : Math.round(balance),
        exchangeRate: null,
        amountVnd: Math.round(this.toNumber(typedAmount)),
        reportedBalanceVnd: balance === null ? null : Math.round(balance),
      };
    }

    const rate =
      dto.exchangeRate ??
      (current?.exchangeRate ? this.toNumber(current.exchangeRate) : null) ??
      (await this.usdToVndRate());
    if (!rate || !(rate > 0)) {
      throw new BadRequestException(
        'Chưa có tỷ giá USD/VNĐ: hãy nhập tỷ giá cho khoản tiền USD.',
      );
    }
    const usd = Math.round(this.toNumber(typedAmount) * 100) / 100;
    const usdBalance =
      balance === null ? null : Math.round(balance * 100) / 100;
    return {
      currency,
      amount: usd,
      reportedBalance: usdBalance,
      exchangeRate: rate,
      amountVnd: Math.round(usd * rate),
      reportedBalanceVnd:
        usdBalance === null ? null : Math.round(usdBalance * rate),
    };
  }

  private toNumber(value: RawValue): number {
    const parsed = Number(value ?? 0);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  async createEntry(
    dto: CreateProviderDepositEntryDto,
  ): Promise<ProviderDepositEntryEntity> {
    const entity = this.entriesRepository.create({
      provider: dto.provider.trim().toLowerCase(),
      type: dto.type ?? ProviderDepositEntryType.Deposit,
      ...(await this.money(dto)),
      note: dto.note ?? null,
      occurredAt: dto.occurredAt ? new Date(dto.occurredAt) : new Date(),
    });

    return this.entriesRepository.save(entity);
  }

  async updateEntry(
    id: number,
    dto: UpdateProviderDepositEntryDto,
  ): Promise<ProviderDepositEntryEntity> {
    const entity = await this.entriesRepository.findOne({ where: { id } });
    if (!entity) {
      throw new NotFoundException(`Provider deposit entry ${id} not found`);
    }

    if (dto.type !== undefined) entity.type = dto.type;
    if (
      dto.currency !== undefined ||
      dto.amount !== undefined ||
      dto.reportedBalance !== undefined ||
      dto.exchangeRate !== undefined ||
      dto.amountVnd !== undefined ||
      dto.reportedBalanceVnd !== undefined
    ) {
      Object.assign(entity, await this.money(dto, entity));
    }
    if (dto.note !== undefined) entity.note = dto.note;
    if (dto.occurredAt !== undefined) {
      entity.occurredAt = new Date(dto.occurredAt);
    }

    return this.entriesRepository.save(entity);
  }

  async removeEntry(id: number): Promise<void> {
    await this.entriesRepository.softDelete(id);
  }

  async findEntries(options: {
    provider?: string;
    page: number;
    limit: number;
  }): Promise<[ProviderDepositEntryEntity[], number]> {
    return this.entriesRepository.findAndCount({
      where: {
        deletedAt: IsNull(),
        ...(options.provider
          ? { provider: options.provider.trim().toLowerCase() }
          : {}),
      },
      order: { occurredAt: 'DESC', id: 'DESC' },
      skip: (options.page - 1) * options.limit,
      take: options.limit,
    });
  }

  /** Total deposited (and the latest reported balance) per supplier. */
  private async loadDepositTotals(): Promise<
    Map<
      string,
      {
        totalDepositedVnd: number;
        entryCount: number;
        reportedBalanceVnd: number | null;
        reportedAt: Date | null;
        currency: ProviderDepositCurrency;
        /** Dollars as typed, and VND typed as VND (vande-0612 #023). */
        depositedUsdTyped: number;
        depositedVndTyped: number;
        reportedBalanceUsd: number | null;
      }
    >
  > {
    const entries = await this.entriesRepository.find({
      where: { deletedAt: IsNull() },
      order: { occurredAt: 'ASC', id: 'ASC' },
    });

    const totals = new Map<
      string,
      {
        totalDepositedVnd: number;
        entryCount: number;
        reportedBalanceVnd: number | null;
        reportedAt: Date | null;
        currency: ProviderDepositCurrency;
        /** Dollars as typed, and VND typed as VND (vande-0612 #023). */
        depositedUsdTyped: number;
        depositedVndTyped: number;
        reportedBalanceUsd: number | null;
      }
    >();

    for (const entry of entries) {
      const key = entry.provider;
      const current = totals.get(key) ?? {
        totalDepositedVnd: 0,
        entryCount: 0,
        reportedBalanceVnd: null,
        reportedAt: null,
        currency: 'VND' as ProviderDepositCurrency,
        depositedUsdTyped: 0,
        depositedVndTyped: 0,
        reportedBalanceUsd: null as number | null,
      };

      // A pure reconciliation only reports a balance; it moves no money.
      if (entry.type !== ProviderDepositEntryType.Reconciliation) {
        current.totalDepositedVnd += this.toNumber(entry.amountVnd);
        if (entry.currency === 'USD') {
          current.depositedUsdTyped += this.toNumber(entry.amount);
        } else {
          current.depositedVndTyped += this.toNumber(entry.amountVnd);
        }
      }
      current.entryCount += 1;
      // The supplier's deposit is kept in the currency it was last paid in.
      if (entry.currency) current.currency = entry.currency;

      // Entries are walked oldest-first, so the last one wins — the most
      // recent reported balance is the one worth comparing against.
      if (entry.reportedBalanceVnd !== null) {
        current.reportedBalanceVnd = this.toNumber(entry.reportedBalanceVnd);
        current.reportedBalanceUsd =
          entry.currency === 'USD'
            ? this.toNumber(entry.reportedBalance)
            : null;
        current.reportedAt = entry.occurredAt;
      }

      totals.set(key, current);
    }

    return totals;
  }

  /** Cost of everything actually delivered, per supplier, in VND. */
  private async loadSpendByProvider(): Promise<Map<string, number>> {
    const rows = await this.orderItemsRepository
      .createQueryBuilder('order_item')
      .innerJoin('order_item.order', 'order')
      .innerJoin('order_item.plan', 'plan')
      .where('order.status IN (:...completedOrderStatuses)', {
        completedOrderStatuses: [...COMPLETED_ORDER_STATUSES],
      })
      .andWhere('order_item.status IN (:...completedOrderItemStatuses)', {
        completedOrderItemStatuses: [...COMPLETED_ORDER_ITEM_STATUSES],
      })
      .select('plan.provider', 'provider')
      .addSelect('COALESCE(SUM(order_item."vndCostPrice"), 0)', 'spent')
      .groupBy('plan.provider')
      .getRawMany<{ provider: string; spent: RawValue }>();

    return new Map(
      rows
        .filter((row) => !!row.provider)
        .map((row) => [row.provider.toLowerCase(), this.toNumber(row.spent)]),
    );
  }

  /**
   * One row per supplier that has either a deposit entry or any spend, so a
   * supplier shows up as soon as it is worth watching.
   */
  async getSummary(): Promise<ProviderDepositSummaryDto[]> {
    const [deposits, spend, rate] = await Promise.all([
      this.loadDepositTotals(),
      this.loadSpendByProvider(),
      this.usdToVndRate(),
    ]);
    const usd = (vnd: number) =>
      Math.round((vnd / (rate as number)) * 100) / 100;

    const providers = new Set<string>([...deposits.keys(), ...spend.keys()]);

    return Array.from(providers)
      .map((provider) => {
        const deposit = deposits.get(provider);
        const totalDepositedVnd = deposit?.totalDepositedVnd ?? 0;
        const totalSpentVnd = spend.get(provider) ?? 0;
        const expectedBalanceVnd = totalDepositedVnd - totalSpentVnd;
        const reportedBalanceVnd = deposit?.reportedBalanceVnd ?? null;

        return {
          provider,
          totalDepositedVnd,
          totalSpentVnd,
          expectedBalanceVnd,
          reportedBalanceVnd,
          reportedAt: deposit?.reportedAt?.toISOString() ?? null,
          differenceVnd:
            reportedBalanceVnd === null
              ? null
              : reportedBalanceVnd - expectedBalanceVnd,
          entryCount: deposit?.entryCount ?? 0,
          currency: deposit?.currency ?? 'VND',
          // In dollars (vande-0612 #023): what was paid in dollars stays the
          // dollars typed; VND amounts and the spend, known only in VND, are
          // turned into dollars at today's rate.
          usd: rate
            ? (() => {
                const deposited =
                  Math.round(
                    ((deposit?.depositedUsdTyped ?? 0) +
                      usd(deposit?.depositedVndTyped ?? 0)) *
                      100,
                  ) / 100;
                const spent = usd(totalSpentVnd);
                const expected = Math.round((deposited - spent) * 100) / 100;
                const reported =
                  reportedBalanceVnd === null
                    ? null
                    : (deposit?.reportedBalanceUsd ?? usd(reportedBalanceVnd));
                return {
                  deposited,
                  spent,
                  expected,
                  reported,
                  difference:
                    reported === null
                      ? null
                      : Math.round((reported - expected) * 100) / 100,
                };
              })()
            : null,
        };
      })
      .sort((a, b) => a.provider.localeCompare(b.provider));
  }
}
