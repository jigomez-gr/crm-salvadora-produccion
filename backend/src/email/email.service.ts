import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as nodemailer from 'nodemailer';
import { EmailAccount } from '../common/entities/email-account.entity';
import {
  EmailMessage,
  EmailMessageStatus,
} from '../common/entities/email-message.entity';
import { Contact } from '../common/entities/contact.entity';
import { UpdateEmailConfigDto } from './dto/email.dto';

// Fail fast instead of hanging on a wrong host/port.
const SMTP_TIMEOUT_MS = 15_000;

export interface EmailConfigView {
  fromName: string | null;
  fromAddress: string | null;
  smtpHost: string | null;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string | null;
  hasSmtpPassword: boolean;
  imapHost: string | null;
  imapPort: number;
  imapSecure: boolean;
  imapUser: string | null;
  hasImapPassword: boolean;
  imapEnabled: boolean;
  lastImapCheckAt: Date | null;
}

@Injectable()
export class EmailService implements OnModuleInit {
  private readonly logger = new Logger(EmailService.name);

  constructor(
    @InjectRepository(EmailAccount)
    private readonly accountRepo: Repository<EmailAccount>,
    @InjectRepository(EmailMessage)
    private readonly messageRepo: Repository<EmailMessage>,
    @InjectRepository(Contact)
    private readonly contactsRepo: Repository<Contact>,
    @Optional()
    private readonly events?: EventEmitter2,
  ) {}

  private emitServiceAlert(protocol: 'SMTP' | 'IMAP', operation: string, error: string): void {
    const isAuthError = /535|authentication failed|invalid login|AUTH/i.test(error);
    this.events?.emit('email.service_alert', {
      protocol,
      operation,
      error,
      isAuthError,
      timestamp: new Date().toISOString(),
    });
  }

  async onModuleInit() {
    try {
      await this.accountRepo.query(`
        ALTER TABLE email_account ADD COLUMN IF NOT EXISTS "imapHost" character varying;
        ALTER TABLE email_account ADD COLUMN IF NOT EXISTS "imapPort" integer NOT NULL DEFAULT 993;
        ALTER TABLE email_account ADD COLUMN IF NOT EXISTS "imapSecure" boolean NOT NULL DEFAULT true;
        ALTER TABLE email_account ADD COLUMN IF NOT EXISTS "imapUser" character varying;
        ALTER TABLE email_account ADD COLUMN IF NOT EXISTS "imapPassword" character varying;
        ALTER TABLE email_account ADD COLUMN IF NOT EXISTS "imapEnabled" boolean NOT NULL DEFAULT true;
        ALTER TABLE email_account ADD COLUMN IF NOT EXISTS "lastImapUid" integer;
        ALTER TABLE email_account ADD COLUMN IF NOT EXISTS "lastImapCheckAt" timestamp with time zone;
      `);
    } catch (err) {
      this.logger.warn(`Could not verify email_account IMAP columns: ${err}`);
    }
  }

  /** The single email-account row, get-or-created on first access. */
  async getAccount(): Promise<EmailAccount> {
    let [existing] = await this.accountRepo.find({
      order: { createdAt: 'ASC' },
      take: 1,
    });
    if (!existing) {
      existing = this.accountRepo.create({});
    }

    const envHost = process.env.SMTP_HOST || null;
    const envPort = process.env.SMTP_PORT ? Number(process.env.SMTP_PORT) : 465;
    const envUser = process.env.SMTP_USER || null;
    const envPass = process.env.SMTP_PASS || null;
    const envFrom = process.env.SMTP_FROM_EMAIL || null;
    const envFromName = process.env.SMTP_FROM_NAME || null;

    let needsSave = false;
    if (!existing.smtpHost && envHost) {
      existing.smtpHost = envHost;
      needsSave = true;
    }
    if (!existing.smtpPort) {
      existing.smtpPort = envPort;
      needsSave = true;
    }
    if (!existing.smtpUser && envUser) {
      existing.smtpUser = envUser;
      needsSave = true;
    }
    if (!existing.smtpPassword && envPass) {
      existing.smtpPassword = envPass;
      needsSave = true;
    }
    if (!existing.fromAddress && envFrom) {
      existing.fromAddress = envFrom;
      needsSave = true;
    }
    if (!existing.fromName && envFromName) {
      existing.fromName = envFromName;
      needsSave = true;
    }
    if (!existing.imapHost && (existing.smtpHost || envHost)) {
      existing.imapHost = existing.smtpHost || envHost;
      needsSave = true;
    }
    if (!existing.imapPort) {
      existing.imapPort = 993;
      needsSave = true;
    }
    if (existing.imapSecure === undefined || existing.imapSecure === null) {
      existing.imapSecure = true;
      needsSave = true;
    }
    if (!existing.imapUser && (existing.smtpUser || envUser)) {
      existing.imapUser = existing.smtpUser || envUser;
      needsSave = true;
    }
    if (!existing.imapPassword && (existing.smtpPassword || envPass)) {
      existing.imapPassword = existing.smtpPassword || envPass;
      needsSave = true;
    }
    if (existing.imapEnabled === undefined || existing.imapEnabled === null) {
      existing.imapEnabled = true;
      needsSave = true;
    }
    if (needsSave) {
      existing = await this.accountRepo.save(existing);
    }
    return existing;
  }

  /** Strip the secret; expose only whether a password is stored. */
  sanitize(acc: EmailAccount): EmailConfigView {
    return {
      fromName: acc.fromName,
      fromAddress: acc.fromAddress,
      smtpHost: acc.smtpHost,
      smtpPort: acc.smtpPort,
      smtpSecure: acc.smtpSecure,
      smtpUser: acc.smtpUser,
      hasSmtpPassword: !!acc.smtpPassword,
      imapHost: acc.imapHost,
      imapPort: acc.imapPort ?? 993,
      imapSecure: acc.imapSecure ?? true,
      imapUser: acc.imapUser,
      hasImapPassword: !!acc.imapPassword,
      imapEnabled: acc.imapEnabled ?? true,
      lastImapCheckAt: acc.lastImapCheckAt ?? null,
    };
  }

  private isConfigured(acc: EmailAccount): boolean {
    return Boolean(
      acc.smtpHost && acc.smtpUser && acc.smtpPassword && acc.fromAddress,
    );
  }

  async status(): Promise<{ configured: boolean; fromAddress: string | null }> {
    const acc = await this.getAccount();
    return {
      configured: this.isConfigured(acc),
      fromAddress: acc.fromAddress,
    };
  }

  async getConfigView(): Promise<EmailConfigView> {
    return this.sanitize(await this.getAccount());
  }

  async updateConfig(dto: UpdateEmailConfigDto): Promise<EmailConfigView> {
    const acc = await this.getAccount();
    const prevSmtpHost = acc.smtpHost;
    const prevSmtpUser = acc.smtpUser;

    if (dto.fromName !== undefined) acc.fromName = dto.fromName || null;
    if (dto.fromAddress !== undefined) acc.fromAddress = dto.fromAddress || null;
    if (dto.smtpHost !== undefined) acc.smtpHost = dto.smtpHost || null;
    if (dto.smtpPort !== undefined) acc.smtpPort = dto.smtpPort;
    if (dto.smtpSecure !== undefined) acc.smtpSecure = dto.smtpSecure;
    if (dto.smtpUser !== undefined) acc.smtpUser = dto.smtpUser || null;
    // An empty password means "keep the stored one" (the API never returns it).
    if (dto.smtpPassword !== undefined && dto.smtpPassword !== '') {
      acc.smtpPassword = dto.smtpPassword;
      // Keep IMAP password synchronized when Settings updates SMTP password without an explicit IMAP override.
      if (dto.imapPassword === undefined || dto.imapPassword === '') {
        acc.imapPassword = dto.smtpPassword;
      }
    }
    if (dto.imapHost !== undefined) {
      acc.imapHost = dto.imapHost || null;
    } else if (dto.smtpHost !== undefined && (!acc.imapHost || acc.imapHost === prevSmtpHost)) {
      acc.imapHost = dto.smtpHost || null;
    }
    if (dto.imapPort !== undefined) acc.imapPort = dto.imapPort;
    if (dto.imapSecure !== undefined) acc.imapSecure = dto.imapSecure;
    if (dto.imapUser !== undefined) {
      acc.imapUser = dto.imapUser || null;
    } else if (dto.smtpUser !== undefined && (!acc.imapUser || acc.imapUser === prevSmtpUser)) {
      acc.imapUser = dto.smtpUser || null;
    }
    if (dto.imapPassword !== undefined && dto.imapPassword !== '') {
      acc.imapPassword = dto.imapPassword;
    }
    if (dto.imapEnabled !== undefined) acc.imapEnabled = dto.imapEnabled;

    const saved = await this.accountRepo.save(acc);
    return this.sanitize(saved);
  }

  private buildTransport(acc: EmailAccount): nodemailer.Transporter {
    return nodemailer.createTransport({
      host: acc.smtpHost as string,
      port: acc.smtpPort,
      secure: acc.smtpSecure, // 465 → true (implicit TLS), 587 → false (STARTTLS)
      requireTLS: !acc.smtpSecure, // force STARTTLS when not implicit
      auth: { user: acc.smtpUser as string, pass: acc.smtpPassword as string },
      connectionTimeout: SMTP_TIMEOUT_MS,
      greetingTimeout: SMTP_TIMEOUT_MS,
      socketTimeout: SMTP_TIMEOUT_MS,
    });
  }

  private fromHeader(acc: EmailAccount): string {
    return acc.fromName
      ? `"${acc.fromName.replace(/"/g, '')}" <${acc.fromAddress}>`
      : (acc.fromAddress as string);
  }

  /** Trim a provider/SMTP error to a short, safe, user-facing message. */
  private friendlyError(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    return raw.replace(/\s+/g, ' ').slice(0, 300);
  }

  /**
   * Send a test email (defaults to the configured from-address) so the operator
   * can verify the SMTP settings before using them. Throws a friendly 400 on any
   * failure so the UI can show what went wrong.
   */
  async sendTest(to?: string): Promise<{ ok: true; to: string }> {
    const acc = await this.getAccount();
    if (!this.isConfigured(acc)) {
      throw new BadRequestException(
        'Faltan datos de la cuenta de correo (servidor, usuario, contraseña y remitente).',
      );
    }
    const recipient = to || (acc.fromAddress as string);
    try {
      await this.buildTransport(acc).sendMail({
        from: this.fromHeader(acc),
        to: recipient,
        subject: '✅ Correo de prueba exitoso — Centro de Yoga Salvadora Conesa',
        text: 'Esto es un correo de prueba desde tu CRM. Si lo recibes, la configuración SMTP funciona perfectamente. ✅',
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 10px; padding: 24px; background: #ffffff;">
            <div style="text-align: center; border-bottom: 1px solid #f3f4f6; padding-bottom: 16px; margin-bottom: 20px;">
              <h2 style="color: #16a34a; margin: 0; font-size: 20px;">✅ Configuración SMTP Correcta</h2>
              <p style="margin: 4px 0 0 0; color: #6b7280; font-size: 13px;">Centro de Yoga Salvadora Conesa & Club Social Parque Granada</p>
            </div>
            <p style="font-size: 14px; color: #374151;">¡Hola!</p>
            <p style="font-size: 14px; color: #374151;">Este es un mensaje de prueba enviado desde tu CRM para verificar la conectividad de correo.</p>
            <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px; padding: 14px; margin: 16px 0; font-size: 13px; color: #166534;">
              <p style="margin: 3px 0;">✉️ <strong>Destinatario de prueba:</strong> ${recipient}</p>
              <p style="margin: 3px 0;">📤 <strong>Remitente configurado:</strong> ${acc.fromAddress}</p>
              <p style="margin: 3px 0;">🌐 <strong>Servidor SMTP:</strong> ${acc.smtpHost}:${acc.smtpPort}</p>
            </div>
            <p style="font-size: 13px; color: #4b5563;">Tu cuenta está lista para enviar confirmaciones de cita, recordatorios y avisos a tus alumnos.</p>
          </div>
        `,
      });
      return { ok: true, to: recipient };
    } catch (err) {
      const message = this.friendlyError(err);
      this.logger.warn(`Email test failed: ${message}`);
      this.emitServiceAlert('SMTP', 'sendTest', message);
      throw new BadRequestException(
        `No se pudo enviar el correo de prueba: ${message}`,
      );
    }
  }

  /**
   * Send an email to a contact and record it in the contact's history (sent or
   * failed). Returns the persisted message. Throws a friendly 400 if the account
   * isn't configured, the contact has no email, or the send fails.
   */
  async send(
    contactId: string,
    subject: string,
    body: string,
    sentByEmail: string | null,
  ): Promise<EmailMessage> {
    const acc = await this.getAccount();
    if (!this.isConfigured(acc)) {
      throw new BadRequestException(
        'Configura primero una cuenta de correo en Ajustes → Correo electrónico.',
      );
    }
    const contact = await this.contactsRepo.findOne({ where: { id: contactId } });
    if (!contact) throw new NotFoundException('Contacto no encontrado.');
    if (!contact.email) {
      throw new BadRequestException(
        'Este contacto no tiene una dirección de correo.',
      );
    }

    const record = this.messageRepo.create({
      contactId,
      toAddress: contact.email,
      subject,
      body,
      sentByEmail,
      status: EmailMessageStatus.SENT,
    });

    try {
      const info = await this.buildTransport(acc).sendMail({
        from: this.fromHeader(acc),
        to: contact.email,
        subject,
        text: body,
      });
      record.providerMessageId = info.messageId ?? null;
      record.status = EmailMessageStatus.SENT;
      return await this.messageRepo.save(record);
    } catch (err) {
      const message = this.friendlyError(err);
      this.logger.warn(`Email send failed to contact ${contactId}: ${message}`);
      this.emitServiceAlert('SMTP', 'send', message);
      record.status = EmailMessageStatus.FAILED;
      record.error = message;
      await this.messageRepo.save(record);
      throw new BadRequestException(`No se pudo enviar el correo: ${message}`);
    }
  }

  /** A contact's sent-email history, newest first. */
  async historyFor(contactId: string): Promise<EmailMessage[]> {
    return this.messageRepo.find({
      where: { contactId },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Send a rich HTML notification email to a doctor/operator with an optional attachment.
   */
  async sendNotification(
    toAddress: string,
    toName: string | null,
    subject: string,
    html: string,
    text?: string,
    attachment?:
      | { filename: string; content: Buffer; contentType: string; cid?: string }
      | Array<{ filename: string; content: Buffer; contentType: string; cid?: string }>,
    contactId?: string,
    skipAlert = false,
  ): Promise<{ ok: boolean; messageId?: string; error?: string }> {
    const acc = await this.getAccount();
    if (!this.isConfigured(acc)) {
      this.logger.warn(
        'EmailAccount is not configured in Settings. Skipping doctor notification email.',
      );
      return { ok: false, error: 'SMTP no configurado en Ajustes -> Correo' };
    }

    const recipient = toName ? `"${toName.replace(/"/g, '')}" <${toAddress}>` : toAddress;

    try {
      const attachmentList = Array.isArray(attachment)
        ? attachment
        : attachment
          ? [attachment]
          : [];
      const attachments = attachmentList.map((a) => ({
        filename: a.filename,
        content: a.content,
        contentType: a.contentType,
        cid: a.cid,
      }));

      const info = await this.buildTransport(acc).sendMail({
        from: this.fromHeader(acc),
        to: recipient,
        subject,
        text: text || html.replace(/<[^>]+>/g, ' '),
        html,
        attachments,
      });

      this.logger.log(`Notification email sent to ${toAddress} (messageId: ${info.messageId})`);

      if (contactId) {
        try {
          const record = this.messageRepo.create({
            contactId,
            toAddress,
            subject,
            body: text || html.replace(/<[^>]+>/g, ' ').trim(),
            sentByEmail: acc.fromAddress,
            status: EmailMessageStatus.SENT,
            providerMessageId: info.messageId ?? null,
          });
          await this.messageRepo.save(record);
        } catch (dbErr) {
          this.logger.warn(`Could not log sent EmailMessage: ${dbErr}`);
        }
      }

      return { ok: true, messageId: info.messageId };
    } catch (err) {
      const errorMsg = this.friendlyError(err);
      this.logger.warn(`Notification email failed to ${toAddress}: ${errorMsg}`);
      if (!skipAlert) {
        this.emitServiceAlert('SMTP', 'sendNotification', errorMsg);
      }

      if (contactId) {
        try {
          const record = this.messageRepo.create({
            contactId,
            toAddress,
            subject,
            body: text || html.replace(/<[^>]+>/g, ' ').trim(),
            sentByEmail: acc.fromAddress,
            status: EmailMessageStatus.FAILED,
            error: errorMsg,
          });
          await this.messageRepo.save(record);
        } catch {
          /* ignore */
        }
      }

      return { ok: false, error: errorMsg };
    }
  }
}
