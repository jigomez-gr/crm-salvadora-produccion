import { Injectable, Logger, Inject, forwardRef, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AppSettings } from '../common/entities/app-settings.entity';
import { AgentConfig } from '../common/entities/agent-config.entity';
import { EmailService } from '../email/email.service';
import { ZadarmaSmsService } from '../sms/zadarma-sms.service';
import { VapiService } from '../vapi/vapi.service';
import { WhatsappGatewayService } from '../whatsapp/whatsapp-gateway.service';
import { normalizePhoneLoose } from '../common/phone';

export interface HumanNoticePayload {
  channel: 'landing' | 'whatsapp' | 'vapi' | 'email';
  customerName?: string | null;
  customerPhone?: string | null;
  customerEmail?: string | null;
  reason?: string | null;
  threadId?: string | null;
  extraNotes?: string | null;
  isUrgent?: boolean;
}

export interface ChannelNoticeDetail {
  attempted: boolean;
  success: boolean;
  recipients: string[];
  sentCount: number;
  totalCount: number;
  errors: string[];
}

export interface HumanNoticeResult {
  ok?: boolean;
  whatsappSent: boolean;
  emailSent: boolean;
  smsSent: boolean;
  vapiSent: boolean;
  errors: string[];
  results?: {
    whatsapp: ChannelNoticeDetail;
    email: ChannelNoticeDetail;
    sms: ChannelNoticeDetail;
    vapi: ChannelNoticeDetail;
  };
}

/**
 * Split and parse a list of recipient emails separated by semicolon, comma, or newline.
 */
export function parseRecipientEmails(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const list = raw
    .split(/[;,\n]+/)
    .map((e) => e.trim())
    .filter((e) => e.length > 0 && e.includes('@'));
  return Array.from(new Set(list));
}

/**
 * Split and parse a list of recipient phone numbers separated by semicolon, comma, or newline.
 * Automatically normalizes phones to standard format without whitespace.
 */
export function parseRecipientPhones(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const list = raw
    .split(/[;,\n]+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p) => {
      try {
        const norm = normalizePhoneLoose(p);
        return norm || p.replace(/\s+/g, '');
      } catch {
        return p.replace(/\s+/g, '');
      }
    });
  return Array.from(new Set(list));
}

@Injectable()
export class HumanHandoffNotificationService {
  private readonly logger = new Logger(HumanHandoffNotificationService.name);
  private readonly emailAlertLastSent = new Map<string, number>();

  constructor(
    @InjectRepository(AppSettings)
    private readonly settingsRepo: Repository<AppSettings>,
    @Optional()
    @InjectRepository(AgentConfig)
    private readonly agentConfigRepo: Repository<AgentConfig>,
    private readonly emailService: EmailService,
    private readonly zadarmaSmsService: ZadarmaSmsService,
    @Inject(forwardRef(() => VapiService))
    private readonly vapiService: VapiService,
    @Optional()
    @Inject(forwardRef(() => WhatsappGatewayService))
    private readonly whatsappGateway?: WhatsappGatewayService,
  ) {}

  @OnEvent('human_handoff.requested')
  async handleHandoffRequested(payload: HumanNoticePayload): Promise<void> {
    await this.notifyHumanRequest(payload).catch((err) =>
      this.logger.error(`Error processing human_handoff.requested event: ${err}`),
    );
  }

  /**
   * Notify admin via WhatsApp (+34649453996) and Email (jigomez@hotmail.com)
   * when an SMTP or IMAP failure is detected (with 60-minute cooldown per protocol).
   */
  @OnEvent('email.service_alert')
  async handleEmailServiceAlert(payload: {
    protocol: 'SMTP' | 'IMAP';
    operation: string;
    error: string;
    isAuthError: boolean;
    timestamp: string;
  }): Promise<void> {
    const cooldownMs = 60 * 60 * 1000;
    const key = `${payload.protocol}:${payload.isAuthError ? 'auth' : 'conn'}`;
    const lastSent = this.emailAlertLastSent.get(key) || 0;
    if (Date.now() - lastSent < cooldownMs) {
      return;
    }
    this.emailAlertLastSent.set(key, Date.now());

    const alertPhone = '+34649453996';
    const alertEmail = 'jigomez@hotmail.com';
    const nowFormatted = new Date().toLocaleString('es-ES', {
      timeZone: 'Europe/Madrid',
      dateStyle: 'full',
      timeStyle: 'medium',
    });

    const whatsappMsg = `🚨 *ALERTA SERVICIO DE CORREO CRM*
━━━━━━━━━━━━━━━━━━
🔌 *Protocolo:* ${payload.protocol}
⚙️ *Operación:* ${payload.operation}
⏰ *Fecha y hora:* ${nowFormatted}
❌ *Error detectado:*
${payload.error}
━━━━━━━━━━━━━━━━━━
👉 _Revisa Ajustes → Correo electrónico o el panel de Dinahosting. Los reintentos IMAP se han pausado temporalmente si aplica._`;

    try {
      if (this.whatsappGateway) {
        const agentConfig =
          (await this.whatsappGateway.resolveAgentConfig('booking')) ||
          (this.agentConfigRepo ? await this.agentConfigRepo.findOne({ where: {} }) : null);
        const fromNumber =
          agentConfig?.whatsappNumber ||
          (agentConfig?.whatsappProvider === 'evolution'
            ? agentConfig?.evolutionInstanceName
            : undefined) ||
          process.env.YCLOUD_WHATSAPP_NUMBER ||
          process.env.YCLOUD_FROM_PHONE ||
          'booking';

        const waRes = await this.whatsappGateway.sendManualTextMessage({
          config: agentConfig || undefined,
          from: fromNumber,
          to: alertPhone,
          body: whatsappMsg,
          apiKeyOverride: agentConfig?.ycloudApiKey,
        });
        if (waRes.ok) {
          this.logger.log(`✅ Alerta de fallo de correo (${payload.protocol}) enviada por WhatsApp a ${alertPhone}`);
        } else {
          this.logger.warn(`No se pudo enviar alerta WhatsApp de correo a ${alertPhone}: ${waRes.error}`);
        }
      }
    } catch (waErr) {
      this.logger.warn(`Error enviando alerta WhatsApp de correo: ${waErr}`);
    }

    // Best-effort email alert (skipped from re-triggering email.service_alert if SMTP itself is down)
    try {
      const subject = `🚨 Alerta CRM Salvadora: fallo en servicio de correo (${payload.protocol})`;
      const html = `
        <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; border: 1px solid #fecaca; border-radius: 10px; padding: 20px; background: #fff;">
          <h2 style="color: #dc2626; margin-top: 0;">🚨 Fallo detectado en el servicio de correo (${payload.protocol})</h2>
          <p><strong>Operación:</strong> ${payload.operation}</p>
          <p><strong>Fecha y hora:</strong> ${nowFormatted}</p>
          <p><strong>Detalle del error:</strong></p>
          <pre style="background: #fef2f2; color: #991b1b; padding: 12px; border-radius: 6px; white-space: pre-wrap;">${payload.error}</pre>
          <p style="font-size: 13px; color: #4b5563;">Revisa la configuración en Ajustes → Correo electrónico y el estado de la cuenta en Dinahosting.</p>
        </div>
      `;
      await this.emailService.sendNotification(
        alertEmail,
        'Administrador CRM',
        subject,
        html,
        undefined,
        undefined,
        undefined,
        true,
      );
    } catch {
      /* ignore if SMTP itself is down */
    }
  }

  private async getSettings(): Promise<AppSettings | null> {
    const [existing] = await this.settingsRepo.find({
      order: { createdAt: 'ASC' },
      take: 1,
    });
    return existing || null;
  }

  /**
   * Dispatch notifications across enabled channels.
   * Priority channel: WhatsApp (dispatched first), followed by Email, SMS, and VAPI call.
   */
  async notifyHumanRequest(payload: HumanNoticePayload): Promise<HumanNoticeResult> {
    const settings = await this.getSettings();
    const recipientEmails = parseRecipientEmails(settings?.humanNoticeEmail);
    const recipientPhones = parseRecipientPhones(settings?.humanNoticePhone);

    const whatsappDetail: ChannelNoticeDetail = {
      attempted: false,
      success: false,
      recipients: recipientPhones,
      sentCount: 0,
      totalCount: recipientPhones.length,
      errors: [],
    };

    const emailDetail: ChannelNoticeDetail = {
      attempted: false,
      success: false,
      recipients: recipientEmails,
      sentCount: 0,
      totalCount: recipientEmails.length,
      errors: [],
    };

    const smsDetail: ChannelNoticeDetail = {
      attempted: false,
      success: false,
      recipients: recipientPhones,
      sentCount: 0,
      totalCount: recipientPhones.length,
      errors: [],
    };

    const vapiDetail: ChannelNoticeDetail = {
      attempted: false,
      success: false,
      recipients: recipientPhones,
      sentCount: 0,
      totalCount: recipientPhones.length,
      errors: [],
    };

    const result: HumanNoticeResult = {
      ok: true,
      whatsappSent: false,
      emailSent: false,
      smsSent: false,
      vapiSent: false,
      errors: [],
      results: {
        whatsapp: whatsappDetail,
        email: emailDetail,
        sms: smsDetail,
        vapi: vapiDetail,
      },
    };

    if (!settings) {
      this.logger.warn('No se encontraron ajustes de la aplicación. Omitiendo avisos.');
      result.ok = false;
      return result;
    }

    const channelMap: Record<string, string> = {
      landing: 'Chat Web (Landing Page)',
      whatsapp: 'WhatsApp',
      vapi: 'Llamada de Voz (VAPI)',
      email: 'Correo Electrónico (Email)',
    };
    const channelLabel = channelMap[payload.channel] || payload.channel;
    const clientName = payload.customerName?.trim() || 'Cliente interesado';
    const clientPhone = payload.customerPhone?.trim() || 'No facilitado';
    const clientEmail = payload.customerEmail?.trim() || 'No facilitado';
    const reasonText = payload.reason?.trim() || 'Desea atención directa por una persona del equipo';
    const isUrgent =
      Boolean(payload.isUrgent) ||
      /urgente|emergencia|dolor severo|crisis|accidente/i.test(payload.reason || '') ||
      /urgente|emergencia/i.test(payload.extraNotes || '');

    const nowFormatted = new Date().toLocaleString('es-ES', {
      timeZone: 'Europe/Madrid',
      dateStyle: 'full',
      timeStyle: 'medium',
    });

    this.logger.log(
      `🔔 Disparando aviso de atención humana desde [${channelLabel}] para ${clientName} (${clientPhone}) - Urgente: ${isUrgent}`,
    );

    // 1. Envío PRIORITARIO por WhatsApp a todos los teléfonos móviles configurados
    if (settings.humanNoticeWhatsappEnabled && recipientPhones.length > 0) {
      whatsappDetail.attempted = true;
      const urgencyHeader = isUrgent
        ? '🚨 *AVISO URGENTE CRM - ATENCIÓN REQUERIDA*'
        : '📋 *AVISO CRM - SOLICITUD DE ATENCIÓN HUMANA*';

      const whatsappText = `${urgencyHeader}
━━━━━━━━━━━━━━━━━━
👤 *Cliente:* ${clientName}
📱 *Teléfono:* ${clientPhone}
📧 *Email:* ${clientEmail}
📍 *Canal de origen:* ${channelLabel}
⏰ *Fecha y hora:* ${nowFormatted}

📝 *Motivo / Solicitud:*
${reasonText}
━━━━━━━━━━━━━━━━━━
👉 _Por favor, atiende al cliente o revisa el CRM lo antes posible._`;

      let agentConfig: AgentConfig | null = null;
      if (this.whatsappGateway) {
        agentConfig =
          (await this.whatsappGateway.resolveAgentConfig('booking')) ||
          (this.agentConfigRepo
            ? (await this.agentConfigRepo.findOne({ where: {} }))
            : null);
      }

      const fromNumber =
        agentConfig?.whatsappNumber ||
        (agentConfig?.whatsappProvider === 'evolution'
          ? agentConfig?.evolutionInstanceName
          : undefined) ||
        process.env.YCLOUD_WHATSAPP_NUMBER ||
        process.env.YCLOUD_FROM_PHONE ||
        'booking';

      for (const targetPhone of recipientPhones) {
        try {
          if (this.whatsappGateway) {
            const sendRes = await this.whatsappGateway.sendManualTextMessage({
              config: agentConfig || undefined,
              from: fromNumber,
              to: targetPhone,
              body: whatsappText,
              apiKeyOverride: agentConfig?.ycloudApiKey,
            });
            if (sendRes.ok) {
              whatsappDetail.sentCount++;
              this.logger.log(`✅ WhatsApp de aviso de escalado enviado a ${targetPhone}`);
            } else {
              const err = `WhatsApp error (${targetPhone}): ${sendRes.error}`;
              whatsappDetail.errors.push(err);
              result.errors.push(err);
            }
          } else {
            const err = `WhatsApp Gateway no está disponible para notificar a ${targetPhone}`;
            whatsappDetail.errors.push(err);
            result.errors.push(err);
          }
        } catch (err: any) {
          const errLog = `Error enviando WhatsApp de aviso a ${targetPhone}: ${err.message}`;
          this.logger.error(errLog);
          whatsappDetail.errors.push(errLog);
          result.errors.push(errLog);
        }
      }
      if (whatsappDetail.sentCount > 0) {
        whatsappDetail.success = true;
        result.whatsappSent = true;
      }
    }

    // 2. Envío por Correo Electrónico (Email) a todos los destinatarios configurados
    if (settings.humanNoticeEmailEnabled && recipientEmails.length > 0) {
      emailDetail.attempted = true;
      try {
        const subject = isUrgent
          ? `🚨 Solicitud de atención humana URGENTE (${channelLabel}) - ${clientName}`
          : `📋 Solicitud de atención humana (${channelLabel}) - ${clientName}`;
        const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; color: #1e293b; margin: 0; padding: 20px; }
    .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 12px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); }
    .header { background: #4f46e5; color: #ffffff; padding: 24px 28px; text-align: left; }
    .badge { display: inline-block; background: ${isUrgent ? '#ef4444' : '#4f46e5'}; color: #ffffff; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; padding: 4px 8px; border-radius: 4px; margin-bottom: 8px; }
    .title { margin: 0; font-size: 20px; font-weight: 700; color: #ffffff; }
    .body-content { padding: 28px; }
    .info-card { background: #f1f5f9; border-radius: 8px; padding: 18px; margin: 18px 0; border-left: 4px solid #4f46e5; }
    .info-row { margin-bottom: 10px; font-size: 14px; line-height: 1.5; }
    .info-row:last-child { margin-bottom: 0; }
    .label { font-weight: 600; color: #475569; width: 140px; display: inline-block; }
    .value { color: #0f172a; font-weight: 500; }
    .reason-box { background: #fffbeb; border: 1px solid #fef3c7; border-left: 4px solid #f59e0b; padding: 14px 18px; border-radius: 6px; font-size: 14px; color: #92400e; margin-top: 16px; }
    .footer { padding: 18px 28px; background: #f8fafc; font-size: 12px; color: #64748b; text-align: center; border-top: 1px solid #e2e8f0; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="badge">${isUrgent ? 'Urgencia Requerida' : 'Atención Requerida'}</div>
      <h1 class="title">${isUrgent ? 'Solicitud de Atención Humana URGENTE' : 'Solicitud de Atención Humana'}</h1>
    </div>
    <div class="body-content">
      <p style="margin-top: 0; font-size: 15px;">
        Un usuario ha solicitado hablar con una persona del centro:
      </p>

      <div class="info-card">
        <div class="info-row"><span class="label">Canal de origen:</span> <span class="value">${channelLabel}</span></div>
        <div class="info-row"><span class="label">Nombre del cliente:</span> <span class="value"><strong>${clientName}</strong></span></div>
        <div class="info-row"><span class="label">Teléfono móvil:</span> <span class="value"><a href="tel:${clientPhone}" style="color: #4f46e5; text-decoration: none; font-weight: 600;">${clientPhone}</a></span></div>
        <div class="info-row"><span class="label">Correo electrónico:</span> <span class="value">${clientEmail}</span></div>
        <div class="info-row"><span class="label">Fecha y hora:</span> <span class="value">${nowFormatted}</span></div>
      </div>

      <div class="reason-box">
        <strong>Motivo indicado por el cliente:</strong><br />
        ${reasonText}
      </div>

      <p style="font-size: 13px; color: #64748b; margin-top: 20px;">
        Por favor, contacta con el cliente a la mayor brevedad posible para resolver sus dudas o formalizar su gestión.
      </p>
    </div>
    <div class="footer">
      Centro de Yoga Salvadora Conesa &bull; Sistema de Avisos CRM
    </div>
  </div>
</body>
</html>
`;
        for (const targetEmail of recipientEmails) {
          try {
            const emailRes = await this.emailService.sendNotification(
              targetEmail,
              'Equipo Salvadora Conesa',
              subject,
              html,
            );
            if (emailRes.ok) {
              emailDetail.sentCount++;
              this.logger.log(`✅ Correo de aviso de escalado enviado a ${targetEmail}`);
            } else {
              const err = `Email error (${targetEmail}): ${emailRes.error}`;
              emailDetail.errors.push(err);
              result.errors.push(err);
            }
          } catch (e: any) {
            const err = `Email exception (${targetEmail}): ${e.message}`;
            this.logger.error(err);
            emailDetail.errors.push(err);
            result.errors.push(err);
          }
        }
        if (emailDetail.sentCount > 0) {
          emailDetail.success = true;
          result.emailSent = true;
        }
      } catch (err: any) {
        this.logger.error(`Error preparando emails de aviso: ${err.message}`);
        result.errors.push(`Email exception: ${err.message}`);
      }
    }

    // 3. Envío por SMS (Zadarma) a todos los teléfonos móviles configurados
    // NUNCA enviar SMS salvo que el aviso requiera atención urgente (política del centro para no interrumpir al responsable)
    if (settings.humanNoticeSmsEnabled && recipientPhones.length > 0) {
      if (!isUrgent) {
        this.logger.log(
          `ℹ️ SMS de escalado omitido para ${clientName} (${payload.channel}): la solicitud no requiere atención urgente.`,
        );
      } else {
        smsDetail.attempted = true;
        const smsText = `[CRM Salvadora] AVISO URGENTE: El cliente ${clientName} (${clientPhone}) solicita hablar con un humano por ${channelLabel}. Motivo: ${reasonText.slice(0, 75)}`;

        for (const targetPhone of recipientPhones) {
          try {
            const smsRes = await this.zadarmaSmsService.sendSms({
              number: targetPhone,
              message: smsText,
            });
            if (smsRes.success) {
              smsDetail.sentCount++;
              this.logger.log(`✅ SMS de aviso de escalado enviado a ${targetPhone}`);
            } else {
              const err = `SMS error (${targetPhone}): ${smsRes.error || smsRes.status}`;
              smsDetail.errors.push(err);
              result.errors.push(err);
            }
          } catch (err: any) {
            const errLog = `Error enviando SMS de aviso a ${targetPhone}: ${err.message}`;
            this.logger.error(errLog);
            smsDetail.errors.push(errLog);
            result.errors.push(errLog);
          }
        }
        if (smsDetail.sentCount > 0) {
          smsDetail.success = true;
          result.smsSent = true;
        }
      }
    }

    // 4. Llamada de Voz Saliente (VAPI Outbound) a todos los teléfonos configurados
    // NUNCA llamar por teléfono salvo que la solicitud requiera atención urgente
    if (settings.humanNoticeVapiEnabled && recipientPhones.length > 0) {
      if (!isUrgent) {
        this.logger.log(
          `ℹ️ Llamada saliente VAPI omitida para ${clientName} (${payload.channel}): la solicitud no requiere atención urgente.`,
        );
      } else {
        vapiDetail.attempted = true;
        const voiceMsg = `Hola, te llamamos del Centro Salvadora Conesa para avisarte de una solicitud URGENTE de atención humana a través de ${channelLabel}. El cliente es ${clientName}${payload.customerPhone ? `, con teléfono ${payload.customerPhone}` : ''}. Motivo de su solicitud: ${reasonText}. Por favor revisa el CRM lo antes posible. Gracias.`;

        for (const targetPhone of recipientPhones) {
          try {
            const callRes = await this.vapiService.startOutboundCall(
              targetPhone,
              undefined,
              voiceMsg,
            );
            if (callRes.ok) {
              vapiDetail.sentCount++;
              this.logger.log(
                `✅ Llamada saliente VAPI de aviso iniciada a ${targetPhone} (Call ID: ${callRes.callId})`,
              );
            } else {
              const err = `VAPI call error (${targetPhone}): ${callRes.error}`;
              vapiDetail.errors.push(err);
              result.errors.push(err);
            }
          } catch (err: any) {
            const errLog = `Error iniciando llamada VAPI de aviso a ${targetPhone}: ${err.message}`;
            this.logger.error(errLog);
            vapiDetail.errors.push(errLog);
            result.errors.push(errLog);
          }
        }
        if (vapiDetail.sentCount > 0) {
          vapiDetail.success = true;
          result.vapiSent = true;
        }
      }
    }

    result.ok =
      result.errors.length === 0 ||
      result.whatsappSent ||
      result.emailSent ||
      result.smsSent ||
      result.vapiSent;
    return result;
  }

  /**
   * Test sending a sample alert to the configured phone and email across all enabled channels
   */
  async testNotice(): Promise<HumanNoticeResult> {
    return this.notifyHumanRequest({
      channel: 'landing',
      customerName: 'Cliente de Prueba',
      customerPhone: '+34600123456',
      customerEmail: 'prueba@ejemplo.com',
      reason: 'Esta es una prueba de verificación del sistema de avisos de atención humana desde el panel de Ajustes.',
      isUrgent: true,
    });
  }
}
