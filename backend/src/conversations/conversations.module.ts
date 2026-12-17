import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Message } from '../common/entities/message.entity';
import { Conversation } from '../common/entities/conversation.entity';
import { Call } from '../common/entities/call.entity';
import { ZadarmaSmsLog } from '../sms/zadarma-sms-log.entity';
import { Contact } from '../common/entities/contact.entity';
import { MessagesService } from './messages.service';
import { ConversationsController } from './conversations.controller';
import { UnreadDailyReportService } from './unread-daily-report.service';
import { UnreadDailyEmailReportService } from './unread-daily-email-report.service';
import { TelegramHeartbeatService } from './telegram-heartbeat.service';
import { OpenRouterService } from '../agents/openrouter.service';
import { AuthModule } from '../auth/auth.module';
import { YCloudModule } from '../whatsapp/ycloud.module';
import { AgentsConfigModule } from '../agents/agents-config.module';
import { EmailModule } from '../email/email.module';
import { ContactsModule } from '../contacts/contacts.module';
import { AppointmentsModule } from '../appointments/appointments.module';
import { WhatsappAdminSendService } from '../whatsapp/whatsapp-admin-send.service';
import { TelegramCoreModule } from '../telegram/telegram-core.module';
import { VapiModule } from '../vapi/vapi.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Message, Conversation, Call, ZadarmaSmsLog, Contact]),
    AuthModule,
    // For the inbox manual-send endpoint (operator replies by hand): the YCloud
    // client to send + the agent config for credentials/number. Both are
    // dependency-free of ConversationsModule, so no import cycle.
    YCloudModule,
    AgentsConfigModule,
    forwardRef(() => EmailModule),
    forwardRef(() => ContactsModule),
    forwardRef(() => AppointmentsModule),
    forwardRef(() => TelegramCoreModule),
    forwardRef(() => VapiModule),
  ],
  providers: [
    MessagesService,
    WhatsappAdminSendService,
    OpenRouterService,
    UnreadDailyReportService,
    UnreadDailyEmailReportService,
    TelegramHeartbeatService,
  ],
  controllers: [ConversationsController],
  exports: [
    MessagesService,
    WhatsappAdminSendService,
    UnreadDailyReportService,
    UnreadDailyEmailReportService,
    TelegramHeartbeatService,
  ],
})
export class ConversationsModule {}
