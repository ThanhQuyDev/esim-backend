import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * vande-0612 #008 — failed orders now stay in the list for three months; the
 * daily 3:00 AM sweep used to hide them after one week. Bring back the ones
 * that sweep hid while they are still under three months old, so the list
 * shows the last three months from the start.
 *
 * Only what the sweep did: status `failed`, hidden at 03:00-03:10 (the cron),
 * and nothing money or an eSIM is tied to — an admin's own delete is not
 * undone. `down` hides the same rows again.
 */
export class RestoreRecentFailedOrders1807400000000 implements MigrationInterface {
  name = 'RestoreRecentFailedOrders1807400000000';

  private readonly where = `
    status = 'failed'
    AND "deletedAt" IS NOT NULL
    AND "deletedAt"::time BETWEEN '03:00' AND '03:10'
    AND "createdAt" > now() - interval '90 days'
    AND "paymentId" IS NULL
    AND COALESCE("refundedAmountVnd", 0) = 0
    AND NOT EXISTS (
      SELECT 1 FROM order_item oi JOIN esim e ON e."orderItemId" = oi.id
       WHERE oi."orderId" = "order".id
    )`;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS failed_order_restore_0612 (id int PRIMARY KEY, "deletedAt" timestamp NOT NULL)`,
    );
    await queryRunner.query(
      `INSERT INTO failed_order_restore_0612 (id, "deletedAt")
       SELECT id, "deletedAt" FROM "order" WHERE ${this.where}
       ON CONFLICT (id) DO NOTHING`,
    );
    await queryRunner.query(
      `UPDATE "order" o SET "deletedAt" = NULL
         FROM failed_order_restore_0612 r WHERE r.id = o.id`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "order" o SET "deletedAt" = r."deletedAt"
         FROM failed_order_restore_0612 r WHERE r.id = o.id`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS failed_order_restore_0612`);
  }
}
