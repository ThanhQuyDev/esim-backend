import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PartnersService } from '../partners/partners.service';
import { Roles } from '../roles/roles.decorator';
import { RoleEnum } from '../roles/roles.enum';
import { RolesGuard } from '../roles/roles.guard';
import { SalesPasswordGuard } from '../sales-password/sales-password.guard';
import {
  ApiWebhookUpdateDto,
  CreateApiKeyDto,
  PortalWebhookCreateDto,
  SetApiAccessDto,
  UpdateApiKeyDto,
} from './dto/partner-api.dto';
import type { PartnerApiMode } from './partner-api-key';
import { PartnerApiKeysService } from './partner-api-keys.service';
import { PartnerApiRequestLogService } from './partner-api-request-log.service';
import { RATE_LIMITS } from './partner-api-rate-limit';
import { PARTNER_API_EVENT_TYPES } from './partner-api.types';
import { PartnerWebhooksService } from './partner-webhooks.service';

type Req = { user: { id: number } };

/**
 * "Kết nối API" in the partner portal: keys, webhooks and the call log, for a
 * signed-in partner. The API itself (`/partner-api/*`) takes only keys.
 */
@ApiTags('Partners')
@ApiBearerAuth()
@Controller({ path: 'partners/me/api', version: '1' })
@Roles(RoleEnum.partner, RoleEnum.admin)
@UseGuards(AuthGuard('jwt'), RolesGuard)
export class PartnerApiPortalController {
  constructor(
    private readonly partners: PartnersService,
    private readonly keys: PartnerApiKeysService,
    private readonly webhooks: PartnerWebhooksService,
    private readonly requestLog: PartnerApiRequestLogService,
  ) {}

  private async partnerId(req: Req) {
    return (await this.partners.getPartnerByUserId(req.user.id)).id;
  }

  /** Everything the page opens with. */
  @Get()
  @HttpCode(HttpStatus.OK)
  async overview(@Request() req: Req) {
    const id = await this.partnerId(req);
    const [access, keys, webhooks] = await Promise.all([
      this.keys.access(id),
      this.keys.list(id),
      this.webhooks.list(id),
    ]);
    return {
      access,
      keys,
      webhooks,
      eventTypes: PARTNER_API_EVENT_TYPES,
      rateLimits: RATE_LIMITS,
    };
  }

  @Get('keys')
  @HttpCode(HttpStatus.OK)
  async listKeys(@Request() req: Req) {
    return this.keys.list(await this.partnerId(req));
  }

  /** A key can spend the wallet: the sales password, like a purchase. */
  @Post('keys')
  @UseGuards(SalesPasswordGuard)
  @HttpCode(HttpStatus.CREATED)
  async createKey(@Request() req: Req, @Body() dto: CreateApiKeyDto) {
    return this.keys.create(await this.partnerId(req), req.user.id, dto);
  }

  @Patch('keys/:id')
  @HttpCode(HttpStatus.OK)
  async updateKey(
    @Request() req: Req,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateApiKeyDto,
  ) {
    return this.keys.update(await this.partnerId(req), id, dto);
  }

  @Post('keys/:id/revoke')
  @HttpCode(HttpStatus.OK)
  async revokeKey(@Request() req: Req, @Param('id', ParseIntPipe) id: number) {
    return this.keys.revoke(await this.partnerId(req), id);
  }

  @Get('webhooks')
  @HttpCode(HttpStatus.OK)
  async listWebhooks(
    @Request() req: Req,
    @Query('mode') mode?: PartnerApiMode,
  ) {
    return this.webhooks.list(
      await this.partnerId(req),
      mode === 'live' || mode === 'test' ? mode : undefined,
    );
  }

  @Post('webhooks')
  @HttpCode(HttpStatus.CREATED)
  async createWebhook(
    @Request() req: Req,
    @Body() dto: PortalWebhookCreateDto,
  ) {
    return this.webhooks.create(await this.partnerId(req), dto.mode, dto);
  }

  @Patch('webhooks/:id')
  @HttpCode(HttpStatus.OK)
  async updateWebhook(
    @Request() req: Req,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ApiWebhookUpdateDto,
  ) {
    return this.webhooks.update(await this.partnerId(req), id, dto);
  }

  @Delete('webhooks/:id')
  @HttpCode(HttpStatus.OK)
  async deleteWebhook(
    @Request() req: Req,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.webhooks.remove(await this.partnerId(req), id);
  }

  @Get('webhooks/:id/secret')
  @HttpCode(HttpStatus.OK)
  async revealSecret(
    @Request() req: Req,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.webhooks.revealSecret(await this.partnerId(req), id);
  }

  @Post('webhooks/:id/rotate-secret')
  @HttpCode(HttpStatus.OK)
  async rotateSecret(
    @Request() req: Req,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.webhooks.rotateSecret(await this.partnerId(req), id);
  }

  @Post('webhooks/:id/test')
  @HttpCode(HttpStatus.OK)
  async testWebhook(
    @Request() req: Req,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.webhooks.sendTest(await this.partnerId(req), id);
  }

  @Get('webhooks/:id/deliveries')
  @HttpCode(HttpStatus.OK)
  async deliveries(
    @Request() req: Req,
    @Param('id', ParseIntPipe) id: number,
    @Query('status') status?: string,
  ) {
    return this.webhooks.deliveries(await this.partnerId(req), id, { status });
  }

  @Post('webhooks/:id/deliveries/:deliveryId/redeliver')
  @HttpCode(HttpStatus.OK)
  async redeliver(
    @Request() req: Req,
    @Param('id', ParseIntPipe) id: number,
    @Param('deliveryId', ParseIntPipe) deliveryId: number,
  ) {
    return this.webhooks.redeliver(await this.partnerId(req), id, deliveryId);
  }

  @Get('logs')
  @HttpCode(HttpStatus.OK)
  async logs(
    @Request() req: Req,
    @Query('onlyErrors') onlyErrors?: string,
    @Query('limit') limit?: string,
  ) {
    return this.requestLog.list(await this.partnerId(req), {
      onlyErrors: onlyErrors === 'true',
      limit: Number(limit) || undefined,
    });
  }
}

/** The admin's switch: whether a partner may use the API at all. */
@ApiTags('Admin Partners')
@ApiBearerAuth()
@Controller({ path: 'admin/partners', version: '1' })
@Roles(RoleEnum.admin)
@UseGuards(AuthGuard('jwt'), RolesGuard)
export class AdminPartnerApiController {
  constructor(private readonly keys: PartnerApiKeysService) {}

  @Get(':id/api-access')
  @HttpCode(HttpStatus.OK)
  async get(@Param('id', ParseIntPipe) id: number) {
    return {
      ...(await this.keys.access(id)),
      keys: await this.keys.list(id),
    };
  }

  @Patch(':id/api-access')
  @HttpCode(HttpStatus.OK)
  set(@Param('id', ParseIntPipe) id: number, @Body() dto: SetApiAccessDto) {
    return this.keys.setEnabled(id, dto.enabled);
  }

  @Post(':id/api-keys/:keyId/revoke')
  @HttpCode(HttpStatus.OK)
  revoke(
    @Param('id', ParseIntPipe) id: number,
    @Param('keyId', ParseIntPipe) keyId: number,
  ) {
    return this.keys.revoke(id, keyId);
  }
}
