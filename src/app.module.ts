import { Module } from '@nestjs/common';
import { SalesPasswordModule } from './sales-password/sales-password.module';
import { UsersModule } from './users/users.module';
import { FilesModule } from './files/files.module';
import { AuthModule } from './auth/auth.module';
import { EmailChangeModule } from './email-change/email-change.module';
import databaseConfig from './database/config/database.config';
import authConfig from './auth/config/auth.config';
import appConfig from './config/app.config';
import mailConfig from './mail/config/mail.config';
import fileConfig from './files/config/file.config';
import googleConfig from './auth-google/config/google.config';
import esimAccessConfig from './esim-providers/config/esimaccess.config';
import airaloConfig from './esim-providers/config/airalo.config';
import gadgetKoreaConfig from './esim-providers/config/gadgetkorea.config';
import microEsimConfig from './esim-providers/config/microesim.config';
import billionConfig from './esim-providers/config/billion.config';
import onepayConfig from './payment/config/onepay.config';
import sepayConfig from './payment/config/sepay.config';
import path from 'path';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthGoogleModule } from './auth-google/auth-google.module';
import { HeaderResolver, I18nModule } from 'nestjs-i18n';
import { TypeOrmConfigService } from './database/typeorm-config.service';
import { MailModule } from './mail/mail.module';
import { CustomerAnnouncementsModule } from './customer-announcements/customer-announcements.module';
import { HomeModule } from './home/home.module';
import { DataSource, DataSourceOptions } from 'typeorm';
import { AllConfigType } from './config/config.type';
import { SessionModule } from './session/session.module';
import { MailerModule } from './mailer/mailer.module';
import { DestinationsModule } from './destinations/destinations.module';
import { RegionsModule } from './regions/regions.module';
import { PlansModule } from './plans/plans.module';
import { PlanPricesModule } from './plan-prices/plan-prices.module';
import { OrdersModule } from './orders/orders.module';
import { OrderItemsModule } from './order-items/order-items.module';
import { EsimsModule } from './esims/esims.module';
import { ProviderSyncLogsModule } from './provider-sync-logs/provider-sync-logs.module';
import { EsimProvidersModule } from './esim-providers/esim-providers.module';
import { ProfitMarginsModule } from './profit-margins/profit-margins.module';
import { ProviderDepositsModule } from './provider-deposits/provider-deposits.module';
import { ProviderSurchargesModule } from './provider-surcharges/provider-surcharges.module';
import { ProvidersModule } from './providers/providers.module';
import { AuthPagesModule } from './auth-pages/auth-pages.module';
import { PartnersModule } from './partners/partners.module';
import { PartnerPurchaseModule } from './partner-purchase/partner-purchase.module';
import { PartnerApiModule } from './partner-api/partner-api.module';

const infrastructureDatabaseModule = TypeOrmModule.forRootAsync({
  useClass: TypeOrmConfigService,
  dataSourceFactory: async (options: DataSourceOptions) => {
    return new DataSource(options).initialize();
  },
});

import { FaqsModule } from './faqs/faqs.module';

import { WhyChooseUsModule } from './why-choose-us/why-choose-us.module';

import { BlogsModule } from './blogs/blogs.module';
import { HelpCenterModule } from './help-center/help-center.module';

import { WebhooksModule } from './webhooks/webhooks.module';
import { CouponsModule } from './coupons/coupons.module';
import { PaymentModule } from './payment/payment.module';
import { WalletsModule } from './wallets/wallets.module';
import { ScheduleModule } from '@nestjs/schedule';
import { CartsModule } from './carts/carts.module';
import { SupportedDevicesModule } from './supported-devices/supported-devices.module';
import { EmailTemplatesModule } from './email-templates/email-templates.module';
import { SeoConfigsModule } from './seo-configs/seo-configs.module';
import { MiniTagsModule } from './mini-tags/mini-tags.module';
import { ChatModule } from './chat/chat.module';
import { TicketsModule } from './tickets/tickets.module';

import { HeroBannersModule } from './hero-banners/hero-banners.module';

import { FootersModule } from './footers/footers.module';

import { TopBarsModule } from './top-bars/top-bars.module';
import { MenuSlidesModule } from './menu-slides/menu-slides.module';
import { SiteScriptsModule } from './site-scripts/site-scripts.module';
import { ManufacturerNotesModule } from './manufacturer-notes/manufacturer-notes.module';
import { DeviceCheckModule } from './device-check/device-check.module';
import { ApnSupportModule } from './apn-support/apn-support.module';
import { OverviewModule } from './overview/overview.module';

import { InvoicesModule } from './invoices/invoices.module';

import { CustomPaymentLinksModule } from './custom-payment-links/custom-payment-links.module';

import { TopupModule } from './topup/topup.module';

import { ChatAutomationsModule } from './chat-automations/chat-automations.module';
import { CloudinaryModule } from './cloudinary/cloudinary.module';

@Module({
  imports: [
    // vande-1411 #004: the second password of money transactions.
    SalesPasswordModule,
    TopupModule,
    CustomPaymentLinksModule,
    InvoicesModule,
    TopBarsModule,
    MenuSlidesModule,
    SiteScriptsModule,
    ManufacturerNotesModule,
    DeviceCheckModule,
    ApnSupportModule,
    FootersModule,
    HeroBannersModule,
    ScheduleModule.forRoot(),
    BlogsModule,
    HelpCenterModule,
    WhyChooseUsModule,
    FaqsModule,
    WebhooksModule,
    ConfigModule.forRoot({
      isGlobal: true,
      load: [
        databaseConfig,
        authConfig,
        appConfig,
        mailConfig,
        fileConfig,
        googleConfig,
        esimAccessConfig,
        airaloConfig,
        gadgetKoreaConfig,
        microEsimConfig,
        billionConfig,
        onepayConfig,
        sepayConfig,
      ],
      envFilePath: ['.env'],
    }),
    infrastructureDatabaseModule,
    I18nModule.forRootAsync({
      useFactory: (configService: ConfigService<AllConfigType>) => ({
        fallbackLanguage: configService.getOrThrow('app.fallbackLanguage', {
          infer: true,
        }),
        loaderOptions: { path: path.join(__dirname, '/i18n/'), watch: true },
      }),
      resolvers: [
        {
          use: HeaderResolver,
          useFactory: (configService: ConfigService<AllConfigType>) => {
            return [
              configService.get('app.headerLanguage', {
                infer: true,
              }),
            ];
          },
          inject: [ConfigService],
        },
      ],
      imports: [ConfigModule],
      inject: [ConfigService],
    }),
    UsersModule,
    FilesModule,
    CloudinaryModule,
    AuthModule,
    EmailChangeModule,
    AuthGoogleModule,
    SessionModule,
    MailModule,
    // Email announcements to storefront customers (vande #072).
    CustomerAnnouncementsModule,
    MailerModule,
    HomeModule,
    DestinationsModule,
    RegionsModule,
    PlansModule,
    PlanPricesModule,
    OrdersModule,
    OrderItemsModule,
    EsimsModule,
    ProviderSyncLogsModule,
    EsimProvidersModule,
    ProfitMarginsModule,
    ProviderDepositsModule,
    ProviderSurchargesModule,
    ProvidersModule,
    AuthPagesModule,
    CouponsModule,
    PaymentModule,
    WalletsModule,
    CartsModule,
    SupportedDevicesModule,
    EmailTemplatesModule,
    SeoConfigsModule,
    MiniTagsModule,
    ChatModule,
    ChatAutomationsModule,
    OverviewModule,
    TicketsModule,
    PartnersModule,
    // Đối tác phân phối tự đặt mua hàng (#046) — module lá, import cả
    // PartnersModule lẫn OrdersModule nên phải đứng sau cả hai.
    PartnerPurchaseModule,
    PartnerApiModule,
  ],
})
export class AppModule {}
