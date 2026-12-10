import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The network a Vietnamese carrier rides on, from the import file's
 * "Infrastructure" column (vande-0612 #019): "Nhà mạng hỗ trợ" reads
 * "iTEL 4G/5G – Hạ tầng VinaPhone". Filled by the next import of each file.
 */
export class PlanInfrastructure1807700000000 implements MigrationInterface {
  name = 'PlanInfrastructure1807700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "plan" ADD COLUMN IF NOT EXISTS "infrastructure" varchar(120)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "plan" DROP COLUMN IF EXISTS "infrastructure"`,
    );
  }
}
