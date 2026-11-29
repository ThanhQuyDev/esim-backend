import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Partner API (29/11/2026): a distribution partner's own website buys eSIMs
 * from its deposit wallet with an API key, and hears back through webhooks.
 *
 * - `partner."apiEnabled"`: esim.vn switches the API on per partner; until it
 *   does, the portal will not issue a key. `apiEnabledAt` bounds the events:
 *   orders from before the switch never turn into webhooks.
 * - `partner_api_key`: only the SHA-256 of a key is kept, never the key.
 * - `partner_api_idempotency`: the answer to a request sent with an
 *   `Idempotency-Key`, replayed when the same key comes again.
 * - `partner_api_order`: which orders came through the API, by which key,
 *   with the partner's own reference.
 * - `partner_api_event` / `partner_webhook_endpoint` /
 *   `partner_webhook_delivery`: what happened, where to send it, and each
 *   attempt to send it.
 * - `partner_api_sandbox_order` / `partner_api_sandbox_esim`: test-key orders,
 *   which never reach a supplier or the wallet.
 * - `partner_api_request_log`: the last 30 days of calls, for the portal's
 *   "Nhật ký gọi API".
 *
 * Only new tables and two new columns: the code before it reads none of them.
 */
export class PartnerApi1807300000000 implements MigrationInterface {
  name = 'PartnerApi1807300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "partner" ADD COLUMN IF NOT EXISTS "apiEnabled" boolean NOT NULL DEFAULT false`,
    );
    await queryRunner.query(
      `ALTER TABLE "partner" ADD COLUMN IF NOT EXISTS "apiEnabledAt" TIMESTAMP WITH TIME ZONE NULL`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "partner_api_key" (
        "id" SERIAL PRIMARY KEY,
        "partnerId" integer NOT NULL REFERENCES "partner"("id") ON DELETE CASCADE,
        "name" varchar(100) NOT NULL,
        "mode" varchar(8) NOT NULL,
        "prefix" varchar(24) NOT NULL,
        "keyHash" char(64) NOT NULL UNIQUE,
        "lastFour" varchar(4) NOT NULL,
        "ipAllowlist" text[] NOT NULL DEFAULT '{}',
        "lastUsedAt" TIMESTAMP WITH TIME ZONE NULL,
        "lastUsedIp" varchar(64) NULL,
        "revokedAt" TIMESTAMP WITH TIME ZONE NULL,
        "createdByUserId" integer NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_partner_api_key_partner" ON "partner_api_key" ("partnerId")`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "partner_api_idempotency" (
        "id" SERIAL PRIMARY KEY,
        "partnerId" integer NOT NULL REFERENCES "partner"("id") ON DELETE CASCADE,
        "mode" varchar(8) NOT NULL,
        "key" varchar(255) NOT NULL,
        "endpoint" varchar(200) NOT NULL,
        "requestHash" char(64) NOT NULL,
        "statusCode" integer NULL,
        "responseBody" jsonb NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "UQ_partner_api_idempotency" UNIQUE ("partnerId", "mode", "key")
      )`);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "partner_api_order" (
        "id" SERIAL PRIMARY KEY,
        "partnerId" integer NOT NULL REFERENCES "partner"("id") ON DELETE CASCADE,
        "orderId" integer NOT NULL UNIQUE REFERENCES "order"("id") ON DELETE CASCADE,
        "apiKeyId" integer NULL REFERENCES "partner_api_key"("id") ON DELETE SET NULL,
        "externalRef" varchar(100) NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_partner_api_order_ref" ON "partner_api_order" ("partnerId", "externalRef")`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "partner_webhook_endpoint" (
        "id" SERIAL PRIMARY KEY,
        "partnerId" integer NOT NULL REFERENCES "partner"("id") ON DELETE CASCADE,
        "mode" varchar(8) NOT NULL,
        "url" varchar(500) NOT NULL,
        "secret" varchar(80) NOT NULL,
        "events" text[] NOT NULL DEFAULT '{}',
        "description" varchar(200) NULL,
        "isActive" boolean NOT NULL DEFAULT true,
        "failureStreak" integer NOT NULL DEFAULT 0,
        "disabledReason" varchar(300) NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_partner_webhook_endpoint_partner" ON "partner_webhook_endpoint" ("partnerId", "mode")`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "partner_api_event" (
        "id" BIGSERIAL PRIMARY KEY,
        "publicId" varchar(40) NOT NULL UNIQUE,
        "partnerId" integer NOT NULL REFERENCES "partner"("id") ON DELETE CASCADE,
        "mode" varchar(8) NOT NULL,
        "type" varchar(60) NOT NULL,
        "dedupeKey" varchar(200) NOT NULL,
        "data" jsonb NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "UQ_partner_api_event_dedupe" UNIQUE ("partnerId", "mode", "dedupeKey")
      )`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_partner_api_event_list" ON "partner_api_event" ("partnerId", "mode", "id")`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "partner_webhook_delivery" (
        "id" BIGSERIAL PRIMARY KEY,
        "eventId" bigint NOT NULL REFERENCES "partner_api_event"("id") ON DELETE CASCADE,
        "endpointId" integer NOT NULL REFERENCES "partner_webhook_endpoint"("id") ON DELETE CASCADE,
        "status" varchar(16) NOT NULL DEFAULT 'pending',
        "attempts" integer NOT NULL DEFAULT 0,
        "nextAttemptAt" TIMESTAMP WITH TIME ZONE NULL DEFAULT now(),
        "lastStatusCode" integer NULL,
        "lastError" varchar(500) NULL,
        "lastResponseBody" varchar(1000) NULL,
        "lastAttemptAt" TIMESTAMP WITH TIME ZONE NULL,
        "deliveredAt" TIMESTAMP WITH TIME ZONE NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_partner_webhook_delivery_due" ON "partner_webhook_delivery" ("status", "nextAttemptAt")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_partner_webhook_delivery_endpoint" ON "partner_webhook_delivery" ("endpointId", "id")`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "partner_api_sandbox_order" (
        "id" SERIAL PRIMARY KEY,
        "partnerId" integer NOT NULL REFERENCES "partner"("id") ON DELETE CASCADE,
        "orderNumber" varchar(60) NOT NULL UNIQUE,
        "orderType" varchar(20) NOT NULL DEFAULT 'BUY_NEW',
        "status" varchar(20) NOT NULL,
        "externalRef" varchar(100) NULL,
        "recipientEmail" varchar(255) NULL,
        "targetIccid" varchar(32) NULL,
        "items" jsonb NOT NULL DEFAULT '[]',
        "totalVnd" bigint NOT NULL DEFAULT 0,
        "completeAfter" TIMESTAMP WITH TIME ZONE NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_partner_api_sandbox_order_partner" ON "partner_api_sandbox_order" ("partnerId", "id")`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "partner_api_sandbox_esim" (
        "id" SERIAL PRIMARY KEY,
        "partnerId" integer NOT NULL REFERENCES "partner"("id") ON DELETE CASCADE,
        "sandboxOrderId" integer NOT NULL REFERENCES "partner_api_sandbox_order"("id") ON DELETE CASCADE,
        "iccid" varchar(32) NOT NULL UNIQUE,
        "planId" integer NOT NULL,
        "lineIndex" integer NOT NULL DEFAULT 0,
        "status" varchar(20) NOT NULL DEFAULT 'sold',
        "smdpAddress" varchar(120) NOT NULL,
        "activationCode" varchar(120) NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
      )`);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "partner_api_request_log" (
        "id" BIGSERIAL PRIMARY KEY,
        "partnerId" integer NOT NULL REFERENCES "partner"("id") ON DELETE CASCADE,
        "apiKeyId" integer NULL REFERENCES "partner_api_key"("id") ON DELETE SET NULL,
        "mode" varchar(8) NOT NULL,
        "method" varchar(8) NOT NULL,
        "path" varchar(300) NOT NULL,
        "statusCode" integer NOT NULL,
        "errorCode" varchar(60) NULL,
        "durationMs" integer NOT NULL,
        "ip" varchar(64) NULL,
        "requestId" varchar(40) NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_partner_api_request_log_partner" ON "partner_api_request_log" ("partnerId", "id")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of [
      'partner_api_request_log',
      'partner_api_sandbox_esim',
      'partner_api_sandbox_order',
      'partner_webhook_delivery',
      'partner_api_event',
      'partner_webhook_endpoint',
      'partner_api_order',
      'partner_api_idempotency',
      'partner_api_key',
    ]) {
      await queryRunner.query(`DROP TABLE IF EXISTS "${table}"`);
    }
    await queryRunner.query(
      `ALTER TABLE "partner" DROP COLUMN IF EXISTS "apiEnabledAt"`,
    );
    await queryRunner.query(
      `ALTER TABLE "partner" DROP COLUMN IF EXISTS "apiEnabled"`,
    );
  }
}
