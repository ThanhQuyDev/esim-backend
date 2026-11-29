import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Res,
  UseFilters,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import * as QRCode from 'qrcode';
import {
  ApiCreateOrderDto,
  ApiCreateTopupDto,
  ApiEsimReportDto,
  ApiQuoteDto,
  ApiRetryDto,
  ApiWebhookCreateDto,
  ApiWebhookUpdateDto,
} from './dto/partner-api.dto';
import {
  PartnerApiError,
  PartnerApiExceptionFilter,
} from './partner-api-error';
import { PartnerApiEventsService } from './partner-api-events.service';
import { PartnerApiIdempotencyService } from './partner-api-idempotency.service';
import {
  PartnerApiCallerParam,
  PartnerApiKeyGuard,
  PartnerApiRate,
} from './partner-api-key.guard';
import { PartnerApiLogInterceptor } from './partner-api-log.interceptor';
import { RATE_LIMITS } from './partner-api-rate-limit';
import { PartnerApiSandboxService } from './partner-api-sandbox.service';
import { ListQuery, PartnerApiService } from './partner-api.service';
import { PARTNER_API_EVENT_TYPES, PartnerApiCaller } from './partner-api.types';
import { PartnerWebhooksService } from './partner-webhooks.service';

/**
 * The partner API: `https://api.esim.vn/api/v1/partner-api/...`, signed with
 * an API key from the partner portal. A live key (`esk_live_…`) buys from the
 * deposit wallet; a test key (`esk_test_…`) runs the same calls against the
 * sandbox. The documentation is `docs/partner-api/` in this repository and the
 * "Tài liệu API" page of the portal.
 */
@ApiTags('Partner API')
@ApiBearerAuth()
@Controller({ path: 'partner-api', version: '1' })
@UseGuards(PartnerApiKeyGuard)
@UseFilters(PartnerApiExceptionFilter)
@UseInterceptors(PartnerApiLogInterceptor)
export class PartnerApiController {
  constructor(
    private readonly live: PartnerApiService,
    private readonly sandbox: PartnerApiSandboxService,
    private readonly events: PartnerApiEventsService,
    private readonly webhooks: PartnerWebhooksService,
    private readonly idempotency: PartnerApiIdempotencyService,
  ) {}

  private side(caller: PartnerApiCaller) {
    return caller.mode === 'test' ? this.sandbox : this.live;
  }

  // ---------------------------------------------------------------- account

  @Get('ping')
  @HttpCode(HttpStatus.OK)
  ping(@PartnerApiCallerParam() caller: PartnerApiCaller) {
    return {
      ok: true,
      mode: caller.mode,
      partnerId: caller.partnerId,
      partnerName: caller.partnerName,
      serverTime: new Date().toISOString(),
      rateLimits: RATE_LIMITS,
    };
  }

  @Get('account')
  @HttpCode(HttpStatus.OK)
  async account(@PartnerApiCallerParam() caller: PartnerApiCaller) {
    const base = await this.live.account(caller);
    return caller.mode === 'test'
      ? { ...base, wallet: await this.sandbox.balance(caller) }
      : base;
  }

  @Get('balance')
  @HttpCode(HttpStatus.OK)
  balance(@PartnerApiCallerParam() caller: PartnerApiCaller) {
    return this.side(caller).balance(caller);
  }

  @Get('wallet/transactions')
  @HttpCode(HttpStatus.OK)
  walletTransactions(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Query() q: ListQuery,
  ) {
    return this.side(caller).walletTransactions(caller, q);
  }

  // ---------------------------------------------------------------- catalogue

  @Get('destinations')
  @HttpCode(HttpStatus.OK)
  destinations() {
    return this.live.destinations();
  }

  @Get('plans')
  @HttpCode(HttpStatus.OK)
  plans(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Query() q: ListQuery,
  ) {
    return this.live.listPlans(caller, q);
  }

  @Get('plans/:idOrCode')
  @HttpCode(HttpStatus.OK)
  plan(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('idOrCode') idOrCode: string,
  ) {
    return this.live.getPlan(caller, idOrCode);
  }

  @Post('quotes')
  @HttpCode(HttpStatus.OK)
  quote(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Body() dto: ApiQuoteDto,
  ) {
    return this.side(caller).quote(caller, dto.items);
  }

  // ---------------------------------------------------------------- orders

  @Post('orders')
  @PartnerApiRate('write')
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  async createOrder(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Body() dto: ApiCreateOrderDto,
    @Headers('idempotency-key') idemKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const r = await this.idempotency.run<unknown>(
      caller,
      idemKey,
      '/orders',
      dto,
      201,
      () => this.side(caller).createOrder(caller, dto),
    );
    res.status(r.status);
    if (r.replayed) res.setHeader('Idempotent-Replayed', 'true');
    return r.body;
  }

  @Get('orders')
  @HttpCode(HttpStatus.OK)
  orders(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Query() q: ListQuery,
  ) {
    return this.side(caller).listOrders(caller, q);
  }

  @Get('orders/:orderNumber')
  @HttpCode(HttpStatus.OK)
  order(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('orderNumber') orderNumber: string,
  ) {
    return this.side(caller).getOrder(caller, orderNumber);
  }

  @Post('orders/:orderNumber/cancel')
  @PartnerApiRate('write')
  @HttpCode(HttpStatus.OK)
  cancel(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('orderNumber') orderNumber: string,
  ) {
    return this.side(caller).cancelOrder(caller, orderNumber);
  }

  @Post('orders/:orderNumber/retry')
  @PartnerApiRate('write')
  @HttpCode(HttpStatus.OK)
  retry(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('orderNumber') orderNumber: string,
    @Body() dto: ApiRetryDto,
  ) {
    return caller.mode === 'test'
      ? this.sandbox.retryOrder(caller, orderNumber)
      : this.live.retryOrder(caller, orderNumber, dto?.itemIds);
  }

  @Post('orders/:orderNumber/resend-email')
  @PartnerApiRate('write')
  @HttpCode(HttpStatus.OK)
  resendOrderEmail(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('orderNumber') orderNumber: string,
  ) {
    return this.side(caller).resendOrderEmail(caller, orderNumber);
  }

  // ---------------------------------------------------------------- eSIMs

  @Get('esims')
  @HttpCode(HttpStatus.OK)
  esims(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Query() q: ListQuery,
  ) {
    return this.side(caller).listEsims(caller, q);
  }

  @Get('esims/:iccid')
  @HttpCode(HttpStatus.OK)
  esim(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('iccid') iccid: string,
  ) {
    return this.side(caller).getEsim(caller, iccid);
  }

  /** The QR code as a PNG, for a partner who shows it on their own page. */
  @Get('esims/:iccid/qrcode')
  async qrcode(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('iccid') iccid: string,
    @Query('size') size: string | undefined,
    @Res() res: Response,
  ) {
    const esim = await this.side(caller).getEsim(caller, iccid);
    if (!esim.install.lpa) {
      throw new PartnerApiError(
        HttpStatus.CONFLICT,
        'esim_not_ready',
        'eSIM chưa có mã kích hoạt nên chưa có QR.',
      );
    }
    const width = Math.min(Math.max(Number(size) || 512, 128), 1024);
    const png = await QRCode.toBuffer(esim.install.lpa, { width, margin: 2 });
    res.set({
      'Content-Type': 'image/png',
      'Content-Length': String(png.length),
      'Cache-Control': 'private, max-age=300',
    });
    res.end(png);
  }

  @Get('esims/:iccid/usage')
  @PartnerApiRate('supplier')
  @HttpCode(HttpStatus.OK)
  usage(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('iccid') iccid: string,
  ) {
    return this.side(caller).esimUsage(caller, iccid);
  }

  @Get('esims/:iccid/topup-packages')
  @PartnerApiRate('supplier')
  @HttpCode(HttpStatus.OK)
  topupPackages(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('iccid') iccid: string,
  ) {
    return this.side(caller).topupPackages(caller, iccid);
  }

  @Post('esims/:iccid/topups')
  @PartnerApiRate('write')
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  async topup(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('iccid') iccid: string,
    @Body() dto: ApiCreateTopupDto,
    @Headers('idempotency-key') idemKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const r = await this.idempotency.run<unknown>(
      caller,
      idemKey,
      `/esims/${iccid}/topups`,
      dto,
      201,
      () => this.side(caller).createTopup(caller, iccid, dto),
    );
    res.status(r.status);
    if (r.replayed) res.setHeader('Idempotent-Replayed', 'true');
    return r.body;
  }

  @Post('esims/:iccid/resend-email')
  @PartnerApiRate('write')
  @HttpCode(HttpStatus.OK)
  resendEsimEmail(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('iccid') iccid: string,
  ) {
    return this.side(caller).resendEsimEmail(caller, iccid);
  }

  @Post('esims/:iccid/reports')
  @PartnerApiRate('write')
  @HttpCode(HttpStatus.CREATED)
  report(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('iccid') iccid: string,
    @Body() dto: ApiEsimReportDto,
  ) {
    return this.side(caller).reportEsim(caller, iccid, dto);
  }

  // ---------------------------------------------------------------- events

  @Get('event-types')
  @HttpCode(HttpStatus.OK)
  eventTypes() {
    return { data: PARTNER_API_EVENT_TYPES };
  }

  @Get('events')
  @HttpCode(HttpStatus.OK)
  listEvents(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Query() q: ListQuery,
  ) {
    return this.events.list(caller, q);
  }

  @Get('events/:eventId')
  @HttpCode(HttpStatus.OK)
  getEvent(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('eventId') eventId: string,
  ) {
    return this.events.get(caller, eventId);
  }

  // ---------------------------------------------------------------- webhooks
  // A key manages the webhooks of its own mode only.

  @Get('webhooks')
  @HttpCode(HttpStatus.OK)
  async listWebhooks(@PartnerApiCallerParam() caller: PartnerApiCaller) {
    return { data: await this.webhooks.list(caller.partnerId, caller.mode) };
  }

  @Post('webhooks')
  @HttpCode(HttpStatus.CREATED)
  createWebhook(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Body() dto: ApiWebhookCreateDto,
  ) {
    return this.webhooks.create(caller.partnerId, caller.mode, dto);
  }

  @Get('webhooks/:id')
  @HttpCode(HttpStatus.OK)
  getWebhook(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.webhooks.get(caller.partnerId, id, caller.mode);
  }

  @Patch('webhooks/:id')
  @HttpCode(HttpStatus.OK)
  updateWebhook(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ApiWebhookUpdateDto,
  ) {
    return this.webhooks.update(caller.partnerId, id, dto, caller.mode);
  }

  @Delete('webhooks/:id')
  @HttpCode(HttpStatus.OK)
  deleteWebhook(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.webhooks.remove(caller.partnerId, id, caller.mode);
  }

  @Post('webhooks/:id/rotate-secret')
  @HttpCode(HttpStatus.OK)
  rotateSecret(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.webhooks.rotateSecret(caller.partnerId, id, caller.mode);
  }

  @Post('webhooks/:id/test')
  @HttpCode(HttpStatus.OK)
  testWebhook(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.webhooks.sendTest(caller.partnerId, id, caller.mode);
  }

  @Get('webhooks/:id/deliveries')
  @HttpCode(HttpStatus.OK)
  deliveries(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('id', ParseIntPipe) id: number,
    @Query() q: ListQuery,
  ) {
    return this.webhooks.deliveries(
      caller.partnerId,
      id,
      { limit: Number(q.limit) || undefined, status: q.status },
      caller.mode,
    );
  }

  @Post('webhooks/:id/deliveries/:deliveryId/redeliver')
  @HttpCode(HttpStatus.OK)
  redeliver(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('id', ParseIntPipe) id: number,
    @Param('deliveryId', ParseIntPipe) deliveryId: number,
  ) {
    return this.webhooks.redeliver(
      caller.partnerId,
      id,
      deliveryId,
      caller.mode,
    );
  }

  // ---------------------------------------------------------------- sandbox

  private testOnly(caller: PartnerApiCaller) {
    if (caller.mode !== 'test') {
      throw new PartnerApiError(
        HttpStatus.FORBIDDEN,
        'sandbox_only',
        'Lệnh này chỉ dùng với key thử nghiệm (esk_test_…).',
      );
    }
  }

  @Post('sandbox/reset')
  @HttpCode(HttpStatus.OK)
  reset(@PartnerApiCallerParam() caller: PartnerApiCaller) {
    this.testOnly(caller);
    return this.sandbox.reset(caller);
  }

  @Post('sandbox/esims/:iccid/activate')
  @HttpCode(HttpStatus.OK)
  activate(
    @PartnerApiCallerParam() caller: PartnerApiCaller,
    @Param('iccid') iccid: string,
  ) {
    this.testOnly(caller);
    return this.sandbox.activate(caller, iccid);
  }
}
