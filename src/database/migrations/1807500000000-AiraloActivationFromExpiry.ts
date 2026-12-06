import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * vande-0612 #010 — an Airalo eSIM's "Kích hoạt gói" was the moment our poll
 * first saw it in use: hours late, weeks late when it went unpolled. Airalo's
 * expiry is right and runs the bought days from activation, so activation is
 * the expiry less those days. Fixes the stored ones, expired ones included
 * (they are no longer polled); not after a top-up, where the expiry is the
 * new package's. The old values are kept in a table so `down` puts them back.
 */
export class AiraloActivationFromExpiry1807500000000 implements MigrationInterface {
  name = 'AiraloActivationFromExpiry1807500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS airalo_activation_fix_0612 (id int PRIMARY KEY, "activatedAt" timestamp NOT NULL)`,
    );
    await queryRunner.query(
      `INSERT INTO airalo_activation_fix_0612 (id, "activatedAt")
       SELECT e.id, e."activatedAt"
         FROM esim e JOIN plan p ON p.id = e."planId"
        WHERE e.provider = 'airalo'
          AND e."activatedAt" IS NOT NULL
          AND e."expiresAt" IS NOT NULL
          AND p."durationDays" > 0
          AND abs(extract(epoch FROM (e."activatedAt" - (e."expiresAt" - p."durationDays" * interval '1 day')))) > 60
          AND NOT EXISTS (
            SELECT 1 FROM "order" o
             WHERE o."targetIccid" = e.iccid AND o."orderType" = 'TOPUP'
               AND o.status IN ('paid', 'completed') AND o."deletedAt" IS NULL
          )
       ON CONFLICT (id) DO NOTHING`,
    );
    await queryRunner.query(
      `UPDATE esim e SET "activatedAt" = e."expiresAt" - p."durationDays" * interval '1 day'
         FROM airalo_activation_fix_0612 f, plan p
        WHERE f.id = e.id AND p.id = e."planId"`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE esim e SET "activatedAt" = f."activatedAt"
         FROM airalo_activation_fix_0612 f WHERE f.id = e.id`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS airalo_activation_fix_0612`);
  }
}
