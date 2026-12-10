import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ký quỹ in USD or VND (vande-0612 #023): the amounts as typed, their
 * currency and the rate a dollar entry was turned into VND at. Existing
 * entries were all typed in VND, so they keep reading the same.
 */
export class ProviderDepositCurrency1807900000000 implements MigrationInterface {
  name = 'ProviderDepositCurrency1807900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "provider_deposit_entry"
        ADD COLUMN IF NOT EXISTS "currency" varchar(3) NOT NULL DEFAULT 'VND',
        ADD COLUMN IF NOT EXISTS "amount" decimal(16,2),
        ADD COLUMN IF NOT EXISTS "reportedBalance" decimal(16,2),
        ADD COLUMN IF NOT EXISTS "exchangeRate" decimal(12,2)
    `);
    await queryRunner.query(`
      UPDATE "provider_deposit_entry"
         SET "amount" = "amountVnd", "reportedBalance" = "reportedBalanceVnd"
       WHERE "amount" IS NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "provider_deposit_entry"
        DROP COLUMN IF EXISTS "exchangeRate",
        DROP COLUMN IF EXISTS "reportedBalance",
        DROP COLUMN IF EXISTS "amount",
        DROP COLUMN IF EXISTS "currency"
    `);
  }
}
