import { Module } from '@nestjs/common';
import { PushModule } from '../push/push.module';
import { MailModule } from '../mail/mail.module';
import { EnquiriesController } from './enquiries.controller';
import { EnquiriesService } from './enquiries.service';

@Module({
  imports: [PushModule, MailModule],
  controllers: [EnquiriesController],
  providers: [EnquiriesService],
  exports: [EnquiriesService],
})
export class EnquiriesModule {}
