import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { EmailService } from '../email/email.service';
import {
  PriorityThreadTranscript,
  UnreadDailyReportService,
} from './unread-daily-report.service';

const EMAIL_REPORT_RECIPIENTS = [
  'jigomez@hotmail.com',
  'salvadoraconesa@gmail.com',
];
const MIME_XLSX =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MIME_PDF = 'application/pdf';

function escapeHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatWhatsappMarkdownToHtml(text: string): string {
  const escaped = escapeHtml(text);
  const withBold = escaped.replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>');
  return withBold.replace(/\n/g, '<br/>');
}

@Injectable()
export class UnreadDailyEmailReportService {
  private readonly logger = new Logger(UnreadDailyEmailReportService.name);

  constructor(
    private readonly unreadDailyReportService: UnreadDailyReportService,
    private readonly emailService: EmailService,
  ) {}

  /**
   * Proceso totalmente independiente (22:00 hora de Madrid):
   * envía por correo electrónico el informe diario de conversaciones sin leer
   * (últimos 7 días) con adjuntos .xlsx y .pdf, análisis IA y los últimos 10
   * mensajes de las conversaciones prioritarias.
   */
  @Cron('0 22 * * *', { timeZone: 'Europe/Madrid' })
  async handleDailyUnreadEmailCron(): Promise<void> {
    this.logger.log(
      'Ejecutando cron diario de EMAIL (22:00 Madrid): enviando conversaciones sin leer de los últimos 7 días...',
    );
    await this.sendDailyUnreadEmailReport();
  }

  async sendDailyUnreadEmailReport(): Promise<{
    totalUnread: number;
    sent: string[];
    failed: Array<{ to: string; error: string }>;
  }> {
    const payload =
      await this.unreadDailyReportService.buildDailyUnreadReportPayload();
    const {
      threads,
      dateStamp,
      xlsxFilename,
      pdfFilename,
      xlsxBuf,
      pdfBuf,
      aiAnalysis,
      priorityTranscripts,
    } = payload;

    const formattedDate = `${dateStamp.slice(6, 8)}/${dateStamp.slice(4, 6)}/${dateStamp.slice(0, 4)}`;
    const subject = `Informe diario CRM — ${threads.length} conversaciones sin leer (últimos 7 días) · ${formattedDate}`;

    const html = this.buildHtmlBody(
      threads.length,
      aiAnalysis,
      priorityTranscripts,
    );
    const text = this.buildTextBody(
      threads.length,
      aiAnalysis,
      priorityTranscripts,
    );

    const attachments = [
      {
        filename: xlsxFilename,
        content: xlsxBuf,
        contentType: MIME_XLSX,
      },
      {
        filename: pdfFilename,
        content: pdfBuf,
        contentType: MIME_PDF,
      },
    ];

    const sent: string[] = [];
    const failed: Array<{ to: string; error: string }> = [];

    for (const to of EMAIL_REPORT_RECIPIENTS) {
      try {
        const res = await this.emailService.sendNotification(
          to,
          null,
          subject,
          html,
          text,
          attachments,
          undefined,
          true,
        );
        if (res.ok) {
          sent.push(to);
          this.logger.log(
            `Informe diario de sin leer enviado correctamente por EMAIL a ${to}`,
          );
        } else {
          const errMsg = res.error || 'Error enviando correo electrónico';
          failed.push({ to, error: errMsg });
          this.logger.error(
            `Error enviando informe diario por EMAIL a ${to}: ${errMsg}`,
          );
        }
      } catch (err: any) {
        const msg = err?.message || String(err);
        failed.push({ to, error: msg });
        this.logger.error(
          `Error enviando informe diario por EMAIL a ${to}: ${msg}`,
        );
      }
    }

    return { totalUnread: threads.length, sent, failed };
  }

  private buildHtmlBody(
    totalUnread: number,
    aiAnalysis: string,
    priorityTranscripts: PriorityThreadTranscript[],
  ): string {
    const priorityHtml = priorityTranscripts
      .filter((p) => p.messages.length > 0)
      .map((p) => {
        const rows = p.messages
          .map(
            (m, i) => `
            <div style="margin-bottom: 8px; padding: 8px 10px; border-radius: 6px; background: ${m.direction === 'outbound' ? '#eef2ff' : '#f9fafb'}; border-left: 3px solid ${m.direction === 'outbound' ? '#4f46e5' : '#10b981'};">
              <div style="font-size: 11px; color: #6b7280; margin-bottom: 2px;">
                <strong>${i + 1}. ${escapeHtml(m.senderLabel)}</strong> · ${escapeHtml(m.createdAt)}
              </div>
              <div style="font-size: 13px; color: #111827; white-space: pre-wrap;">${escapeHtml(m.body)}</div>
            </div>`,
          )
          .join('');

        return `
          <div style="margin-top: 18px; border: 1px solid #e5e7eb; border-radius: 8px; padding: 14px;">
            <h3 style="margin: 0 0 10px 0; font-size: 14px; color: #312e81;">
              Últimos ${p.messages.length} mensajes (Prioritaria) — ${escapeHtml(p.label)}
            </h3>
            ${rows}
          </div>`;
      })
      .join('');

    return `
      <div style="font-family: Arial, sans-serif; color: #1f2937; max-width: 720px; margin: 0 auto; line-height: 1.55;">
        <h2 style="color: #4f46e5; border-bottom: 2px solid #e5e7eb; padding-bottom: 8px;">
          Conversaciones del CRM sin leer (últimos 7 días)
        </h2>
        <p style="margin: 8px 0;">
          <strong>Total sin leer (últimos 7 días):</strong> ${totalUnread}<br/>
          <strong>Adjuntos:</strong> Excel (.xlsx) y PDF (.pdf)
        </p>
        <div style="background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 14px; margin-top: 14px;">
          <h3 style="margin: 0 0 8px 0; font-size: 14px; color: #111827;">
            Análisis IA — Conversaciones de especial importancia
          </h3>
          <div style="font-size: 13px; color: #374151;">
            ${formatWhatsappMarkdownToHtml(aiAnalysis || '')}
          </div>
        </div>
        ${priorityHtml}
        <p style="font-size: 12px; color: #9ca3af; margin-top: 24px;">
          Centro de Yoga Salvadora Conesa · Informe automático diario
        </p>
      </div>
    `;
  }

  private buildTextBody(
    totalUnread: number,
    aiAnalysis: string,
    priorityTranscripts: PriorityThreadTranscript[],
  ): string {
    const lines = [
      'Te envío las conversaciones del CRM sin leer de los últimos 7 días.',
      '',
      `Total sin leer (últimos 7 días): ${totalUnread}`,
      'Adjuntos: Excel (.xlsx) y PDF (.pdf)',
      '',
      'Análisis IA — Conversaciones de especial importancia:',
      aiAnalysis || '',
    ];

    for (const p of priorityTranscripts) {
      if (p.messages.length === 0) continue;
      lines.push(
        '',
        `=== Últimos ${p.messages.length} mensajes (Prioritaria) — ${p.label} ===`,
      );
      p.messages.forEach((m, i) => {
        lines.push(`${i + 1}. [${m.createdAt}] ${m.senderLabel}: ${m.body}`);
      });
    }

    return lines.join('\n');
  }
}
