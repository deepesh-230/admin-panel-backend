import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { BecomeModule } from './become/become.module';
import { BulkImportModule } from './bulk-import/bulk-import.module';
import { CategoriesModule } from './categories/categories.module';
import { CmsModule } from './cms/cms.module';
import { AllExceptionsFilter } from './common/filters/http-exception.filter';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { PermissionsGuard } from './common/guards/permissions.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { TimingInterceptor } from './common/interceptors/timing.interceptor';
import { DashboardModule } from './dashboard/dashboard.module';
import { EnquiriesModule } from './enquiries/enquiries.module';
import { KeywordsModule } from './keywords/keywords.module';
import { ListingsModule } from './listings/listings.module';
import { MailModule } from './mail/mail.module';
import { MarketplaceModule } from './marketplace/marketplace.module';
import { PaymentsModule } from './payments/payments.module';
import { PermissionsModule } from './permissions/permissions.module';
import { PlacesModule } from './places/places.module';
import { PrismaModule } from './prisma/prisma.module';
import { ProfileModule } from './profile/profile.module';
import { PublicModule } from './public/public.module';
import { ReviewsModule } from './reviews/reviews.module';
import { ServiceProvidersModule } from './service-providers/service-providers.module';
import { ShareLinkModule } from './share-links/share-link.module';
import { StateAdminsModule } from './state-admins/state-admins.module';
import { StatesModule } from './states/states.module';
import { SubcategoriesModule } from './subcategories/subcategories.module';
import { SystemSettingsModule } from './system-settings/system-settings.module';
import { UploadsModule } from './uploads/uploads.module';
import { VolunteerAdminsModule } from './volunteer-admins/volunteer-admins.module';
import { UsersModule } from './users/users.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ThrottlerModule.forRoot([
      {
        name: 'default',
        ttl: 60_000,
        limit: 120,
      },
    ]),
    PrismaModule,
    MailModule,
    AuthModule,
    BecomeModule,
    BulkImportModule,
    DashboardModule,
    EnquiriesModule,
    ListingsModule,
    StatesModule,
    StateAdminsModule,
    CategoriesModule,
    CmsModule,
    SubcategoriesModule,
    KeywordsModule,
    UsersModule,
    ServiceProvidersModule,
    ShareLinkModule,
    VolunteerAdminsModule,
    UploadsModule,
    PublicModule,
    ProfileModule,
    MarketplaceModule,
    ReviewsModule,
    PaymentsModule,
    PermissionsModule,
    PlacesModule,
    SystemSettingsModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
    { provide: APP_INTERCEPTOR, useClass: TimingInterceptor },
    { provide: APP_INTERCEPTOR, useClass: TransformInterceptor },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule {}
