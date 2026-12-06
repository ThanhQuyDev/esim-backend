import { BrandEmailPreviewDto } from './dto/brand-email-preview.dto';
import { downloadFilename } from '../utils/download-filename';
import { Logger } from '@nestjs/common';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Request,
  Res,
  Headers,
  UploadedFiles,
  UseInterceptors,
  UseGuards,
} from '@nestjs/common';
import { SalesPasswordGuard } from '../sales-password/sales-password.guard';
import { AuthGuard } from '@nestjs/passport';
import { FilesInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import {
  PARTNER_DOCUMENT_MAX_BYTES,
  PARTNER_DOCUMENT_MAX_FILES,
} from './partner-documents';
import { Response } from 'express';
import { ApiBearerAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Roles } from '../roles/roles.decorator';
import { RoleEnum } from '../roles/roles.enum';
import { RolesGuard } from '../roles/roles.guard';
import { PartnersService } from './partners.service';
import { PartnerTypeEnum } from './partners.enum';
import { PartnerApplyDto } from './dto/partner-apply.dto';
import { UpdatePartnerProfileDto } from './dto/update-partner-profile.dto';
import {
  ConfirmBankAccountChangeDto,
  RequestBankAccountChangeDto,
} from './dto/partner-bank-account.dto';
import { QueryPartnerCommissionDto } from './dto/query-partner.dto';
import { CreatePartnerCouponDto } from './dto/partner-coupon.dto';
import {
  CreateDepositRequestDto,
  CreateManualDepositRequestDto,
  CreatePartnerPayoutDto,
} from './dto/admin-partner.dto';
import {
  CreatePartnerLinkDto,
  UpdatePartnerLinkDto,
  QueryMyLinksDto,
  AppealLinkDto,
  RequestLinkRestoreDto,
} from './dto/partner-link.dto';
import { PartnerOrderRowDto } from './dto/partner-order-row.dto';
import {
  PurchaseRequestDto,
  ReportFaultyEsimDto,
} from './dto/partner-esim-fault.dto';
import { hashIpForFraudWatch } from '../orders/order-fraud-signals';
import { clientIp } from '../tickets/ticket-spam-guard';

@ApiTags('Partners')
@Controller({ path: 'partners', version: '1' })
export class PartnersController {
  constructor(private readonly partnersService: PartnersService) {}

  @Post('apply')
  @HttpCode(HttpStatus.CREATED)
  async apply(
    @Body() dto: PartnerApplyDto,
    @Request() req: Parameters<typeof clientIp>[0],
    // The portal's register page posts from its own server (vande-0411 #006).
    @Headers('x-esim-client-ip') forwardedIp?: string,
  ) {
    const result = await this.partnersService.apply(
      dto,
      forwardedIp?.trim() || clientIp(req),
    );
    return {
      ...result,
      // Opens the document upload for this application only, for an hour
      // (doitac-1410 #013).
      documentUploadToken: this.partnersService.documentUploadTokenFor(
        result.partnerId,
      ),
    };
  }

  /**
   * Attach documents to an application just sent (doitac-1410 #013). No
   * session — the applicant has no account yet — so the token from `apply`
   * is the key. Held in memory and checked before anything is written.
   */
  @Post('apply/documents')
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(
    FilesInterceptor('files', PARTNER_DOCUMENT_MAX_FILES, {
      storage: memoryStorage(),
      limits: {
        fileSize: PARTNER_DOCUMENT_MAX_BYTES,
        files: PARTNER_DOCUMENT_MAX_FILES,
      },
    }),
  )
  attachApplicationDocuments(
    @Headers('x-application-token') token: string | undefined,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    return this.partnersService.attachApplicationDocuments(token, files);
  }

  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me')
  @HttpCode(HttpStatus.OK)
  async getMe(
    @Request()
    req: { user: { id: number; role?: { id?: number | string } } } & Parameters<
      typeof clientIp
    >[0],
    @Headers('user-agent') userAgent?: string,
    @Headers('x-esim-client-ip') forwardedIp?: string,
    @Headers('x-esim-client-ua') forwardedUa?: string,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    // The portal reads this on every page, which makes it the place to see
    // where the partner works from (doitac-1410 #025). The portal's server
    // passes the partner's own address and browser on, since it is the one
    // calling here.
    if (Number(req.user.role?.id) !== RoleEnum.admin) {
      void this.partnersService.recordPartnerOrigin(
        partner.id,
        hashIpForFraudWatch(forwardedIp?.trim() || clientIp(req)),
        forwardedUa?.trim() || userAgent || null,
      );
    }
    return partner;
  }

  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Patch('me')
  @HttpCode(HttpStatus.OK)
  async updateMe(
    @Request() req: { user: { id: number } },
    @Body() dto: UpdatePartnerProfileDto,
  ) {
    return this.partnersService.updateMyProfile(req.user.id, dto);
  }

  /**
   * The real eSIM email, in the brand the partner is editing (doitac-3010
   * #004): what "Cấu hình thương hiệu" shows on the right, before saving.
   */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Post('me/brand/email-preview')
  @HttpCode(HttpStatus.OK)
  async previewBrandEmail(
    @Request() req: { user: { id: number } },
    @Body() dto: BrandEmailPreviewDto,
  ) {
    await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.brandEmailPreview(dto.brandInfo ?? {});
  }

  /** Ask for the code that releases a bank account change (#005). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Post('me/bank-account/otp')
  @HttpCode(HttpStatus.OK)
  async requestBankAccountChange(
    @Request() req: { user: { id: number } },
    @Body() dto: RequestBankAccountChangeDto,
  ) {
    return this.partnersService.requestBankAccountChange(req.user.id, dto);
  }

  /** Apply the requested bank account once the code checks out (#005). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Post('me/bank-account/confirm')
  @HttpCode(HttpStatus.OK)
  async confirmBankAccountChange(
    @Request() req: { user: { id: number } },
    @Body() dto: ConfirmBankAccountChangeDto,
  ) {
    return this.partnersService.confirmBankAccountChange(req.user.id, dto.otp);
  }

  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/wallet')
  @HttpCode(HttpStatus.OK)
  async getMyWallet(@Request() req: { user: { id: number } }) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getWalletSummaryForPartner(partner.id);
  }

  /** "Lịch sử giao dịch" with filters (doitac-1410 #031). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/wallet/ledger')
  @HttpCode(HttpStatus.OK)
  async getMyLedger(
    @Request() req: { user: { id: number } },
    @Query('code') code?: string,
    @Query('kind') kind?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    // The whole history, paged in the portal (doitac-3010 #024).
    return this.partnersService.getMyLedger(partner.id, {
      code,
      kind,
      from,
      to,
      limit: 5000,
    });
  }

  /** The ledger, deposits and withdrawals in one file (doitac-1410 #031). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/wallet/ledger/export')
  @HttpCode(HttpStatus.OK)
  async exportMyLedger(
    @Request() req: { user: { id: number } },
    @Res() res: Response,
    @Query('code') code?: string,
    @Query('kind') kind?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<void> {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    const buffer = await this.partnersService.exportMyLedgerToExcel(
      partner.id,
      { code, kind, from, to },
    );
    res.set({
      'Content-Type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      // Lich-su-giao-dich_13-10-2026_01-18-29.xlsx, as the brief names it.
      'Content-Disposition': `attachment; filename="${downloadFilename('Lich-su-giao-dich')}"`,
      'Content-Length': buffer.length.toString(),
    });
    res.end(buffer);
  }

  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/wallet/transactions')
  @HttpCode(HttpStatus.OK)
  async getMyWalletTransactions(
    @Request() req: { user: { id: number } },
    @Query('limit') limit?: number,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getWalletTransactions(
      partner.id,
      Number(limit) || 50,
    );
  }

  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Post('me/wallet/deposit-requests')
  @HttpCode(HttpStatus.CREATED)
  async createDepositRequest(
    @Request() req: { user: { id: number } },
    @Body() dto: CreateDepositRequestDto,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.createDepositRequest(partner.id, dto);
  }

  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/wallet/deposit-requests')
  @HttpCode(HttpStatus.OK)
  async getMyDepositRequests(@Request() req: { user: { id: number } }) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    // The whole history, paged in the portal (doitac-3010 #024).
    return this.partnersService.getMyDepositRequests(partner.id, 1000);
  }

  /**
   * "Gửi yêu cầu ký quỹ" with the transfer details and the proof, for a
   * partner on manual top-ups (vande #069).
   */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Post('me/wallet/deposit-requests/manual')
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(
    FilesInterceptor('files', PARTNER_DOCUMENT_MAX_FILES, {
      storage: memoryStorage(),
      limits: {
        fileSize: PARTNER_DOCUMENT_MAX_BYTES,
        files: PARTNER_DOCUMENT_MAX_FILES,
      },
    }),
  )
  async createManualDepositRequest(
    @Request() req: { user: { id: number } },
    @Body() dto: CreateManualDepositRequestDto,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.createManualDepositRequest(
      partner.id,
      dto,
      files,
    );
  }

  /** The proof the partner sent with a manual top-up, to look at again. */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/wallet/deposit-requests/:id/proofs/:fileId')
  async getMyDepositProof(
    @Request() req: { user: { id: number } },
    @Param('id') id: number,
    @Param('fileId') fileId: string,
    @Res() res: Response,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    const { document, content } = await this.partnersService.readDepositProof(
      Number(id),
      fileId,
      partner.id,
    );
    res.setHeader('Content-Type', document.mimeType);
    res.setHeader(
      'Content-Disposition',
      `inline; filename*=UTF-8''${encodeURIComponent(document.name)}`,
    );
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(content);
  }

  /**
   * Dashboard figures for a distribution partner (#043).
   *
   * Separate from `me/summary` because it answers a different question: what
   * this partner bought and how much of it has been activated, not what they
   * earned in commission.
   */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/distribution-summary')
  @HttpCode(HttpStatus.OK)
  async getMyDistributionSummary(
    @Request() req: { user: { id: number } },
    @Query() query: { from?: string; to?: string },
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyDistributionSummary(partner.id, {
      from: query.from,
      to: query.to,
    });
  }

  /** Announcements this partner can see, for the bell (#079). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/notifications')
  @HttpCode(HttpStatus.OK)
  async getMyNotifications(
    @Request() req: { user: { id: number } },
    @Query('limit') limit?: number,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyNotifications(
      partner.id,
      Number(limit) || 20,
    );
  }

  /** Mark one announcement read (#079). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Post('me/notifications/read-all')
  @HttpCode(HttpStatus.OK)
  async markAllNotificationsRead(@Request() req: { user: { id: number } }) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.markAllNotificationsRead(partner.id);
  }

  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Post('me/notifications/:id/read')
  @HttpCode(HttpStatus.OK)
  async markNotificationRead(
    @Request() req: { user: { id: number } },
    @Param('id') id: string,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.markNotificationRead(partner.id, Number(id));
  }

  /** Dashboard read model: performance over the chosen period (#010). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/summary')
  @HttpCode(HttpStatus.OK)
  async getMySummary(
    @Request() req: { user: { id: number } },
    @Query() query: { from?: string; to?: string },
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMySummary(partner.id, {
      from: query.from,
      to: query.to,
    });
  }

  /** Destinations this partner's buyers bought most, for the dashboard (#012). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/top-destinations')
  @HttpCode(HttpStatus.OK)
  async getMyTopDestinations(
    @Request() req: { user: { id: number } },
    @Query() query: { from?: string; to?: string; limit?: string },
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyTopDestinations(
      partner.id,
      { from: query.from, to: query.to },
      query.limit ? Number(query.limit) : undefined,
      // A distribution partner's destinations are the ones they bought, not the
      // ones an audience bought through them (#045).
      partner.partnerType === PartnerTypeEnum.DISTRIBUTION
        ? 'own'
        : 'attributed',
    );
  }

  /** The eSIMs a distribution partner has taken delivery of (#046). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/esims')
  @HttpCode(HttpStatus.OK)
  async getMyEsims(
    @Request() req: { user: { id: number } },
    @Query() query: Record<string, string | undefined>,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyEsims(partner.id, {
      search: query.search,
      status: query.status,
      limit: query.limit ? Number(query.limit) : undefined,
      // doitac-1410 #037
      planType: query.planType,
      topUp:
        query.topUp === 'true'
          ? true
          : query.topUp === 'false'
            ? false
            : undefined,
      from: query.from,
      to: query.to,
    });
  }

  /**
   * This month against last month on Quản lý eSIM (doitac-3010 #028).
   * Declared before `me/esims/:iccid` so "summary" is not read as an ICCID.
   */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/esims/summary')
  @HttpCode(HttpStatus.OK)
  async getMyEsimSummary(@Request() req: { user: { id: number } }) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyEsimSummary(partner.id);
  }

  /**
   * "Xuất file" on Quản lý eSIM (doitac-1410 #040), with the list's filters.
   * Declared before `me/esims/:iccid` so "export" is not read as an ICCID.
   */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/esims/export')
  @HttpCode(HttpStatus.OK)
  async exportMyEsims(
    @Request() req: { user: { id: number } },
    @Res() res: Response,
    @Query() query: Record<string, string | undefined>,
  ): Promise<void> {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    const buffer = await this.partnersService.exportMyEsimsToExcel(partner.id, {
      search: query.search,
      status: query.status,
      planType: query.planType,
      topUp:
        query.topUp === 'true'
          ? true
          : query.topUp === 'false'
            ? false
            : undefined,
      from: query.from,
      to: query.to,
    });
    res.set({
      'Content-Type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      // Danh-sach-eSIM_13-10-2026_01-18-29.xlsx, as the brief names it.
      'Content-Disposition': `attachment; filename="${downloadFilename('Danh-sach-eSIM')}"`,
      'Content-Length': buffer.length.toString(),
    });
    res.end(buffer);
  }

  /** "Chi tiết eSIM" of one eSIM the partner bought (doitac-1410 #039). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/esims/:iccid')
  @HttpCode(HttpStatus.OK)
  async getMyEsimDetail(
    @Request() req: { user: { id: number } },
    @Param('iccid') iccid: string,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyEsimDetail(partner.id, iccid);
  }

  /** This month against last month on Đơn hàng (doitac-3010 #029). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/purchases/summary')
  @HttpCode(HttpStatus.OK)
  async getMyPurchaseSummary(@Request() req: { user: { id: number } }) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyPurchaseSummary(partner.id);
  }

  /** The orders a distribution partner placed themselves (#046). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/purchases')
  @HttpCode(HttpStatus.OK)
  async getMyPurchases(
    @Request() req: { user: { id: number } },
    @Query() query: Record<string, string | undefined>,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyPurchases(partner.id, {
      search: query.search,
      status: query.status,
      limit: query.limit ? Number(query.limit) : undefined,
      // doitac-1410 #041
      orderNumber: query.orderNumber,
      planName: query.planName,
      iccid: query.iccid,
      email: query.email,
      orderType: query.orderType,
      from: query.from,
      to: query.to,
    });
  }

  /**
   * Bảng giá đối tác cho trang "Sản phẩm & bảng giá" (#046).
   *
   * Mọi gói đang bán đều mua được; gói chưa có giá vốn trả về
   * `purchasable: false` để nút mua mờ đi thay vì biến mất khỏi danh sách.
   */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/catalogue')
  @HttpCode(HttpStatus.OK)
  async getMyCatalogue(
    @Request() req: { user: { id: number } },
    @Query()
    query: Record<string, string | undefined>,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    // "true"/"false" from the query string; anything else means "any".
    const flag = (value?: string) =>
      value === 'true' ? true : value === 'false' ? false : undefined;
    const num = (value?: string) =>
      value && Number(value) > 0 ? Number(value) : undefined;
    return this.partnersService.getPurchaseCatalogue(partner.id, {
      search: query.search,
      location: query.location,
      destinationId: num(query.destinationId),
      duration: num(query.duration),
      data: query.data,
      type: query.type,
      topUp: flag(query.topUp),
      hasCallSms: flag(query.hasCallSms),
      tiktokAi: flag(query.tiktokAi),
      isCheapest: flag(query.isCheapest),
      page: num(query.page),
      limit: num(query.limit),
    });
  }

  /** The price list as a spreadsheet, with the current filters (#035). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/catalogue/export')
  @HttpCode(HttpStatus.OK)
  async exportMyCatalogue(
    @Request() req: { user: { id: number } },
    @Res() res: Response,
    @Query() query: Record<string, string | undefined>,
  ): Promise<void> {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    const flag = (value?: string) =>
      value === 'true' ? true : value === 'false' ? false : undefined;
    const num = (value?: string) =>
      value && Number(value) > 0 ? Number(value) : undefined;
    res.set({
      'Content-Type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      // Danh-sach-san-pham_13-10-2026_01-18-29.xlsx, as the brief names it.
      'Content-Disposition': `attachment; filename="${downloadFilename('Danh-sach-san-pham')}"`,
    });
    // Streamed as it is read: the download starts at once, so a long price
    // list no longer runs past the proxy's timeout (vande-0612 #012).
    try {
      await this.partnersService.writeCatalogueExcel(
        partner.id,
        {
          search: query.search,
          location: query.location,
          duration: num(query.duration),
          data: query.data,
          type: query.type,
          topUp: flag(query.topUp),
          hasCallSms: flag(query.hasCallSms),
          tiktokAi: flag(query.tiktokAi),
          isCheapest: flag(query.isCheapest),
        },
        res,
      );
      res.end();
    } catch (err) {
      // Headers are gone by now; cut the download so it shows as failed.
      new Logger(PartnersController.name).error(
        `Catalogue export failed for partner ${partner.id}: ${(err as Error).message}`,
      );
      res.destroy(err as Error);
    }
  }

  /** The "Điểm đến" options of the price list (doitac-1410 #033). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/catalogue/locations')
  @HttpCode(HttpStatus.OK)
  getMyCatalogueLocations() {
    return this.partnersService.getCatalogueLocations();
  }

  /** Số tiền sẽ bị trừ, tính trước khi đối tác bấm mua (#046). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/purchases/quote')
  @HttpCode(HttpStatus.OK)
  async quoteMyPurchase(
    @Request() req: { user: { id: number } },
    @Query() query: { planId: string; quantity: string; periodNum?: string },
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.quotePurchase(
      partner.id,
      Number(query.planId),
      Number(query.quantity),
      // Days of a day pass (vande-0411 #002).
      query.periodNum ? Number(query.periodNum) : null,
    );
  }

  /**
   * "Xuất file" on Đơn hàng (doitac-1410 #043), with the list's filters.
   * Declared before `me/purchases/:orderNumber` so "export" is not an order code.
   */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/purchases/export')
  @HttpCode(HttpStatus.OK)
  async exportMyPurchases(
    @Request() req: { user: { id: number } },
    @Res() res: Response,
    @Query() query: Record<string, string | undefined>,
  ): Promise<void> {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    const buffer = await this.partnersService.exportMyPurchasesToExcel(
      partner.id,
      {
        status: query.status,
        // The one search box of the list (doitac-3010 #029).
        search: query.search,
        orderNumber: query.orderNumber,
        planName: query.planName,
        iccid: query.iccid,
        email: query.email,
        orderType: query.orderType,
        from: query.from,
        to: query.to,
      },
    );
    res.set({
      'Content-Type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      // Danh-sach-don-hang_13-10-2026_01-18-29.xlsx, as the brief names it.
      'Content-Disposition': `attachment; filename="${downloadFilename('Danh-sach-don-hang')}"`,
      'Content-Length': buffer.length.toString(),
    });
    res.end(buffer);
  }

  /** "Chi tiết đơn hàng" of one of the partner's own orders (doitac-1410 #042). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/purchases/:orderNumber')
  @HttpCode(HttpStatus.OK)
  async getMyPurchaseDetail(
    @Request() req: { user: { id: number } },
    @Param('orderNumber') orderNumber: string,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyPurchaseDetail(partner.id, orderNumber);
  }

  /** "Báo lỗi" / "Yêu cầu hoàn tiền" for a whole order (doitac-1410 #042). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Post('me/purchases/:orderNumber/requests')
  @HttpCode(HttpStatus.CREATED)
  async requestForMyPurchase(
    @Request() req: { user: { id: number } },
    @Param('orderNumber') orderNumber: string,
    @Body() dto: PurchaseRequestDto,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.requestForMyPurchase(partner.id, orderNumber, {
      kind: dto.kind,
      reason: dto.reason,
      attachments: dto.attachments,
    });
  }

  /**
   * Tải file Excel chứa eSIM của một đơn đối tác tự mua (#046).
   *
   * Đây là cách giao hàng duy nhất của luồng này — chốt 02/10/2026.
   */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/purchases/:orderNumber/esims')
  @HttpCode(HttpStatus.OK)
  async downloadPurchasedEsims(
    @Request() req: { user: { id: number } },
    @Param('orderNumber') orderNumber: string,
    @Res() res: Response,
  ): Promise<void> {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    const file = await this.partnersService.buildPurchaseDelivery(
      partner.id,
      orderNumber,
    );

    res.set({
      'Content-Type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${file.filename}"`,
      'Content-Length': file.content.length.toString(),
    });
    res.end(file.content);
  }

  /**
   * Đối tác báo một eSIM đã mua bị lỗi (#046).
   *
   * Chỉ tạo phiếu — tiền chỉ về ví sau khi esim.vn duyệt (quyết định A4).
   */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Post('me/esim-faults')
  @HttpCode(HttpStatus.CREATED)
  async reportFaultyEsim(
    @Request() req: { user: { id: number } },
    @Body() dto: ReportFaultyEsimDto,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.reportFaultyEsim(partner.id, {
      orderNumber: dto.orderNumber,
      iccid: dto.iccid,
      reason: dto.reason,
      kind: dto.kind ?? 'fault',
      attachments: dto.attachments ?? [],
    });
  }

  /** Các phiếu báo lỗi của chính đối tác này và tình trạng xử lý (#046). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/esim-faults')
  @HttpCode(HttpStatus.OK)
  async getMyEsimFaults(
    @Request() req: { user: { id: number } },
    @Query() query: { status?: string; limit?: string },
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getEsimFaultReports(partner.id, {
      status: query.status,
      limit: query.limit ? Number(query.limit) : undefined,
    });
  }

  /**
   * Orders bought and eSIMs activated over time, for the distribution
   * partner's chart (#045).
   */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/distribution-series')
  @HttpCode(HttpStatus.OK)
  async getMyDistributionSeries(
    @Request() req: { user: { id: number } },
    @Query()
    query: {
      from?: string;
      to?: string;
      groupBy?: 'day' | 'week' | 'month' | 'year';
    },
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyDistributionSeries(
      partner.id,
      { from: query.from, to: query.to },
      query.groupBy,
    );
  }

  /** Orders attributed to this partner through their marketing links. */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/orders')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: [PartnerOrderRowDto] })
  async getMyOrders(
    @Request() req: { user: { id: number } },
    @Query('limit') limit?: string,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    const parsed = Number(limit);
    return this.partnersService.getMyOrders(
      partner.id,
      Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 200) : 50,
    );
  }

  /** Tier review history for this partner — one row per month (vande #053). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/tier-evaluations')
  @HttpCode(HttpStatus.OK)
  async getMyTierEvaluations(@Request() req: { user: { id: number } }) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyTierEvaluations(partner.id);
  }

  /** Discount codes owned by this partner. */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/coupons')
  @HttpCode(HttpStatus.OK)
  async getMyCoupons(@Request() req: { user: { id: number } }) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyCoupons(partner.id);
  }

  /** Every tier this partner's type can reach, for the benefits comparison. */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/tiers')
  @HttpCode(HttpStatus.OK)
  async getMyTiers(@Request() req: { user: { id: number } }) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyTiers(partner.id);
  }

  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/links')
  @HttpCode(HttpStatus.OK)
  async getMyLinks(
    @Request() req: { user: { id: number } },
    @Query() query: QueryMyLinksDto,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyLinks(partner.id, query);
  }

  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Post('me/links')
  @HttpCode(HttpStatus.CREATED)
  async createLink(
    @Request() req: { user: { id: number } },
    @Body() dto: CreatePartnerLinkDto,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.createLink(partner.id, dto);
  }

  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  /**
   * Bind a marketing link to the signed-in customer's account (#034).
   *
   * Called by the storefront once the visitor is known: from then on the
   * attribution follows the account rather than the cookie, so buying on
   * another device still credits the partner.
   */
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  @Post('links/:code/bind')
  @HttpCode(HttpStatus.OK)
  async bindLinkToMember(
    @Request() req: { user: { id: number } },
    @Param('code') code: string,
    @Body() body: { clickToken?: string } = {},
  ) {
    const bound = await this.partnersService.bindLinkToMember(
      req.user.id,
      code,
      body?.clickToken ?? null,
    );
    return { bound: Boolean(bound) };
  }

  /**
   * Bind the visitor's own signed click to their account (doitac-1410 #026).
   * The storefront reads the token from its HttpOnly cookie on the server and
   * passes it on; a bare link code no longer binds anything.
   */
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  @Post('links/bind-click')
  @HttpCode(HttpStatus.OK)
  async bindClickToMember(
    @Request() req: { user: { id: number } },
    @Body() body: { clickToken?: string } = {},
  ) {
    const bound = body?.clickToken
      ? await this.partnersService.bindClickToMember(
          req.user.id,
          body.clickToken,
        )
      : null;
    return { bound: Boolean(bound) };
  }

  /** Create a discount code funded by this partner's own commission (#028). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Post('me/coupons')
  @HttpCode(HttpStatus.CREATED)
  async createMyCoupon(
    @Request() req: { user: { id: number } },
    @Body() dto: CreatePartnerCouponDto,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.createMyCoupon(partner.id, dto);
  }

  /** Turn one of the partner's own codes on or off (#028). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Patch('me/coupons/:id')
  @HttpCode(HttpStatus.OK)
  async setMyCouponActive(
    @Request() req: { user: { id: number } },
    @Param('id') id: number,
    @Body() body: { isActive: boolean },
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.setMyCouponActive(
      partner.id,
      Number(id),
      Boolean(body.isActive),
    );
  }

  /** The partner's orders as a spreadsheet (#027). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/orders/export')
  @HttpCode(HttpStatus.OK)
  async exportMyOrders(
    @Request() req: { user: { id: number } },
    @Res() res: Response,
  ): Promise<void> {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    const buffer = await this.partnersService.exportMyOrdersToExcel(partner.id);

    res.set({
      'Content-Type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${downloadFilename(
        // Named as the tester asked (#059, test round 4):
        // Don-hang-doi-tac-tiep-thi_06-10-2026_00-41-52.xlsx.
        partner.partnerType === PartnerTypeEnum.DISTRIBUTION
          ? 'Don-hang-doi-tac-phan-phoi'
          : 'Don-hang-doi-tac-tiep-thi',
      )}"`,
      'Content-Length': buffer.length.toString(),
    });
    res.end(buffer);
  }

  /** One attributed order with its attribution timeline (#026). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/orders/:orderNumber')
  @HttpCode(HttpStatus.OK)
  async getMyOrderDetail(
    @Request() req: { user: { id: number } },
    @Param('orderNumber') orderNumber: string,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyOrderDetail(partner.id, orderNumber);
  }

  /** The partner's links as a spreadsheet (#017). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/links/export')
  @HttpCode(HttpStatus.OK)
  async exportMyLinks(
    @Request() req: { user: { id: number } },
    @Res() res: Response,
  ): Promise<void> {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    const buffer = await this.partnersService.exportMyLinksToExcel(partner.id);

    res.set({
      'Content-Type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${downloadFilename('Danh-sach-link-tiep-thi')}"`,
      'Content-Length': buffer.length.toString(),
    });
    res.end(buffer);
  }

  /** One link, its timeline and history, for the detail popup (doitac-1410 #018). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/links/:id/detail')
  @HttpCode(HttpStatus.OK)
  async getMyLinkDetail(
    @Request() req: { user: { id: number } },
    @Param('id') id: number,
    @Query() query: { from?: string; to?: string },
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyLinkDetail(partner.id, Number(id), {
      from: query.from,
      to: query.to,
    });
  }

  /** Bring back a link deleted within 30 days (doitac-1410 #018). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Post('me/links/:id/restore')
  @HttpCode(HttpStatus.OK)
  async restoreMyLink(
    @Request() req: { user: { id: number } },
    @Param('id') id: number,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.restoreMyLink(partner.id, Number(id));
  }

  /** Per-channel performance for the link page (doitac-1410 #019). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/links-channels')
  @HttpCode(HttpStatus.OK)
  async getMyChannelPerformance(
    @Request() req: { user: { id: number } },
    @Query() query: { from?: string; to?: string },
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyChannelPerformance(partner.id, {
      from: query.from,
      to: query.to,
    });
  }

  /** Ask esim.vn to restore a deleted link (doitac-1410 #019). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Post('me/links/:id/restore-request')
  @HttpCode(HttpStatus.OK)
  async requestMyLinkRestore(
    @Request() req: { user: { id: number } },
    @Param('id') id: number,
    @Body() dto: RequestLinkRestoreDto,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.requestMyLinkRestore(
      partner.id,
      Number(id),
      dto.reason,
    );
  }

  /** Record the appeal of a link esim.vn suspended (doitac-1410 #018). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Post('me/links/:id/appeal')
  @HttpCode(HttpStatus.OK)
  async appealMyLink(
    @Request() req: { user: { id: number } },
    @Param('id') id: number,
    @Body() dto: AppealLinkDto,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.appealMyLink(
      partner.id,
      Number(id),
      dto.ticketId,
    );
  }

  /** Remove a link from the partner's list (#016). */
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Delete('me/links/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteMyLink(
    @Request() req: { user: { id: number } },
    @Param('id') id: number,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    await this.partnersService.deleteLink(partner.id, Number(id));
  }

  // The guards were missing here, so `req.user` was undefined and the portal's
  // Tắt / Mở button always failed with "Internal server error" (#054, test
  // round 4).
  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Patch('me/links/:id')
  @HttpCode(HttpStatus.OK)
  async updateLink(
    @Request() req: { user: { id: number } },
    @Param('id') id: number,
    @Body() dto: UpdatePartnerLinkDto,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.updateLink(partner.id, Number(id), dto);
  }

  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/commissions')
  @HttpCode(HttpStatus.OK)
  async getMyCommissions(
    @Request() req: { user: { id: number } },
    @Query() query: QueryPartnerCommissionDto,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.getMyCommissions(partner.id, query);
  }

  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  // Money moves: the sales password too (vande-1411 #004).
  @UseGuards(AuthGuard('jwt'), RolesGuard, SalesPasswordGuard)
  @Post('me/payouts')
  @HttpCode(HttpStatus.CREATED)
  async createPayoutRequest(
    @Request() req: { user: { id: number } },
    @Body() dto: CreatePartnerPayoutDto,
  ) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    return this.partnersService.createPayoutRequest(partner.id, dto);
  }

  @ApiBearerAuth()
  @Roles(RoleEnum.partner, RoleEnum.admin)
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Get('me/payouts')
  @HttpCode(HttpStatus.OK)
  async getMyPayouts(@Request() req: { user: { id: number } }) {
    const partner = await this.partnersService.getPartnerByUserId(req.user.id);
    // The whole history, paged in the portal (doitac-3010 #024).
    return this.partnersService.getMyPayouts(partner.id, 1000);
  }
}
