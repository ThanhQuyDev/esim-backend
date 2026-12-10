import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A Local destination is a domestic carrier's page, not a country
 * (vande-0612 #018). Sharing Vietnam's code "VN", "Vietnamobile" was picked
 * by every supplier sync and import that looked a country up by its code: on
 * beta it held 390 of Vietnam's plans, 17 "sales", and sat in Asia 35's list
 * of countries. Its plans and region links go back to the country with the
 * same code; its sales count is recounted.
 *
 * What moved is kept in `local_destination_fix_0612`, so `down` puts it back.
 */
export class LocalDestinationsHoldNoCountry1807600000000 implements MigrationInterface {
  name = 'LocalDestinationsHoldNoCountry1807600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "local_destination_fix_0612" (
         "kind" varchar(16) NOT NULL,
         "planId" integer,
         "regionId" integer,
         "fromDestinationId" integer NOT NULL,
         "toDestinationId" integer,
         "soldCount" integer
       )`,
    );

    // Each local destination's country: the oldest travel one with its code.
    await queryRunner.query(
      `CREATE TEMP TABLE "local_country_0612" AS
       SELECT l.id AS "localId",
              (SELECT t.id FROM "destination" t
                WHERE t."countryCode" = l."countryCode"
                  AND t."esimType" <> 'local'
                  AND t."deletedAt" IS NULL
                ORDER BY t.id LIMIT 1) AS "countryId"
         FROM "destination" l
        WHERE l."esimType" = 'local'`,
    );

    // Plans.
    await queryRunner.query(
      `INSERT INTO "local_destination_fix_0612"
         ("kind", "planId", "fromDestinationId", "toDestinationId")
       SELECT 'plan', p.id, c."localId", c."countryId"
         FROM "plan" p
         JOIN "local_country_0612" c ON c."localId" = p."destinationId"
        WHERE c."countryId" IS NOT NULL`,
    );
    await queryRunner.query(
      `UPDATE "plan" p SET "destinationId" = f."toDestinationId"
         FROM "local_destination_fix_0612" f
        WHERE f."kind" = 'plan' AND f."planId" = p.id`,
    );

    // Region links: the country takes the link (if it has none yet), the
    // carrier page loses it.
    await queryRunner.query(
      `INSERT INTO "local_destination_fix_0612"
         ("kind", "regionId", "fromDestinationId", "toDestinationId")
       SELECT CASE WHEN EXISTS (
                SELECT 1 FROM "destination_region" x
                 WHERE x."regionId" = dr."regionId"
                   AND x."destinationId" = c."countryId")
              THEN 'region' ELSE 'region+' END,
              dr."regionId", c."localId", c."countryId"
         FROM "destination_region" dr
         JOIN "local_country_0612" c ON c."localId" = dr."destinationId"`,
    );
    await queryRunner.query(
      `INSERT INTO "destination_region" ("destinationId", "regionId")
       SELECT "toDestinationId", "regionId" FROM "local_destination_fix_0612"
        WHERE "kind" = 'region+' AND "toDestinationId" IS NOT NULL
       ON CONFLICT DO NOTHING`,
    );
    await queryRunner.query(
      `DELETE FROM "destination_region" dr
        USING "local_country_0612" c
        WHERE dr."destinationId" = c."localId"`,
    );

    // Sales counts of the carrier pages and of the countries that got plans.
    await queryRunner.query(
      `INSERT INTO "local_destination_fix_0612"
         ("kind", "fromDestinationId", "soldCount")
       SELECT 'sold', d.id, d."soldCount" FROM "destination" d
        WHERE d.id IN (SELECT "localId" FROM "local_country_0612")
           OR d.id IN (SELECT "countryId" FROM "local_country_0612")`,
    );
    await queryRunner.query(
      `UPDATE "destination" d SET "soldCount" = COALESCE((
         SELECT SUM(p."soldCount")::int FROM "plan" p
          WHERE p."destinationId" = d.id), 0)
        WHERE d.id IN (SELECT "fromDestinationId" FROM "local_destination_fix_0612"
                        WHERE "kind" = 'sold')`,
    );
    await queryRunner.query(`DROP TABLE "local_country_0612"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "plan" p SET "destinationId" = f."fromDestinationId"
         FROM "local_destination_fix_0612" f
        WHERE f."kind" = 'plan' AND f."planId" = p.id`,
    );
    await queryRunner.query(
      `INSERT INTO "destination_region" ("destinationId", "regionId")
       SELECT "fromDestinationId", "regionId" FROM "local_destination_fix_0612"
        WHERE "kind" IN ('region', 'region+')
       ON CONFLICT DO NOTHING`,
    );
    await queryRunner.query(
      `DELETE FROM "destination_region" dr
        USING "local_destination_fix_0612" f
        WHERE f."kind" = 'region+'
          AND dr."destinationId" = f."toDestinationId"
          AND dr."regionId" = f."regionId"`,
    );
    await queryRunner.query(
      `UPDATE "destination" d SET "soldCount" = f."soldCount"
         FROM "local_destination_fix_0612" f
        WHERE f."kind" = 'sold' AND f."fromDestinationId" = d.id`,
    );
    await queryRunner.query(
      `DROP TABLE IF EXISTS "local_destination_fix_0612"`,
    );
  }
}
