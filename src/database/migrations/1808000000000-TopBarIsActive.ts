import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Top bars can be switched off instead of deleted (vande-0612 #024). Every
 * existing bar is on the site today, so it starts switched on.
 */
export class TopBarIsActive1808000000000 implements MigrationInterface {
  name = 'TopBarIsActive1808000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "top_bar" ADD COLUMN IF NOT EXISTS "isActive" boolean NOT NULL DEFAULT true`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "top_bar" DROP COLUMN IF EXISTS "isActive"`,
    );
  }
}
