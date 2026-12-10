import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A question can show on several pages (vande-0612 #040): `urls` lists them.
 * Each existing question keeps its one page; `url` stays, holding the first,
 * for anything that still reads it.
 */
export class FaqUrls1808100000000 implements MigrationInterface {
  name = 'FaqUrls1808100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "faq" ADD COLUMN IF NOT EXISTS "urls" text[] NOT NULL DEFAULT '{}'`,
    );
    await queryRunner.query(
      `UPDATE "faq" SET "urls" = ARRAY[btrim("url")]
        WHERE "url" IS NOT NULL AND btrim("url") <> '' AND "urls" = '{}'`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_faq_urls" ON "faq" USING GIN ("urls")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_faq_urls"`);
    await queryRunner.query(`ALTER TABLE "faq" DROP COLUMN IF EXISTS "urls"`);
  }
}
