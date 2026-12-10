import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The city page an order line was bought on ("Hà Nội" under Vietnam), so the
 * city's "Lượt bán" counts its own sales while it sells the country's plans
 * (vande-0612 #022).
 */
export class OrderItemSourceDestination1807800000000 implements MigrationInterface {
  name = 'OrderItemSourceDestination1807800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "order_item" ADD COLUMN IF NOT EXISTS "sourceDestinationId" integer`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_order_item_source_destination" ON "order_item" ("sourceDestinationId") WHERE "sourceDestinationId" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_order_item_source_destination"`,
    );
    await queryRunner.query(
      `ALTER TABLE "order_item" DROP COLUMN IF EXISTS "sourceDestinationId"`,
    );
  }
}
