import { Module } from '@nestjs/common';
import { EsimsModule } from '../esims/esims.module';
import { PartnerPurchaseModule } from '../partner-purchase/partner-purchase.module';
import { PartnersModule } from '../partners/partners.module';
import { PartnerApiController } from './partner-api.controller';
import { PartnerApiService } from './partner-api.service';
import { PartnerApiEventScannerService } from './partner-api-event-scanner.service';
import { PartnerApiEventsService } from './partner-api-events.service';
import { PartnerApiExceptionFilter } from './partner-api-error';
import { PartnerApiIdempotencyService } from './partner-api-idempotency.service';
import { PartnerApiKeyGuard } from './partner-api-key.guard';
import { PartnerApiKeysService } from './partner-api-keys.service';
import { PartnerApiLogInterceptor } from './partner-api-log.interceptor';
import {
  AdminPartnerApiController,
  PartnerApiPortalController,
} from './partner-api-portal.controller';
import { PartnerApiRequestLogService } from './partner-api-request-log.service';
import { PartnerApiSandboxService } from './partner-api-sandbox.service';
import { PartnerWebhooksService } from './partner-webhooks.service';

/**
 * Partner API (29/11/2026): a distribution partner's website buys through
 * esim.vn with an API key. A leaf like `PartnerPurchaseModule`: it imports
 * the modules it buys through, and nothing imports it.
 */
@Module({
  imports: [PartnersModule, PartnerPurchaseModule, EsimsModule],
  controllers: [
    PartnerApiController,
    PartnerApiPortalController,
    AdminPartnerApiController,
  ],
  providers: [
    PartnerApiService,
    PartnerApiSandboxService,
    PartnerApiKeysService,
    PartnerApiKeyGuard,
    PartnerApiIdempotencyService,
    PartnerApiEventsService,
    PartnerApiEventScannerService,
    PartnerWebhooksService,
    PartnerApiRequestLogService,
    PartnerApiExceptionFilter,
    PartnerApiLogInterceptor,
  ],
})
export class PartnerApiModule {}
