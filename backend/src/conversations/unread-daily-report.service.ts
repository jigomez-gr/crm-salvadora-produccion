import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { AgentsConfigService } from '../agents/agents-config.service';
import { OpenRouterService } from '../agents/openrouter.service';
import { WhatsappAdminSendService } from '../whatsapp/whatsapp-admin-send.service';
import { MessagesService, ThreadSummary } from './messages.service';
import {
  formatChannelName,
  formatDateMadrid,
  generateConversationListPdf,
  generateConversationListXlsx,
} from './conversation-export.generator';
import { Message, MessageDirection } from '../common/entities/message.entity';

const DAILY_REPORT_RECIPIENTS = ['+34649453996', '+34695172625'];
const MIME_XLSX =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MIME_PDF = 'application/pdf';
const PRIORITY_HISTORY_LIMIT = 10;
const WHATSAPP_SAFE_CHUNK_LEN = 3500;

export interface PriorityThreadTranscript {
  thread: ThreadSummary;
  label: string;
  messages: Array<{
    createdAt: string;
    senderLabel: string;
    direction: string;
    body: string;
  }>;
}

export interface DailyUnreadReportPayload {
  threads: ThreadSummary[];
  dateStamp: string;
  xlsxFilename: string;
  pdfFilename: string;
  xlsxBuf: Buffer;
  pdfBuf: Buffer;
  aiAnalysis: string;
  priorityTranscripts: PriorityThreadTranscript[];
}

@Injectable()
export class UnreadDailyReportService {
  private readonly logger = new Logger(UnreadDailyReportService.name);

  constructor(
    private readonly messagesService: MessagesService,
    private readonly agentsConfigService: AgentsConfigService,
    private readonly openRouterService: OpenRouterService,
    private readonly whatsappAdminSendService: WhatsappAdminSendService,
  ) {}

  /**
   * Cron diario a las 22:00 (hora de Madrid):
   * envía por WhatsApp a los números autorizados las conversaciones sin leer
   * de los últimos 7 días con anexos .xlsx y .pdf + análisis IA de importancia
   * y los últimos 10 mensajes de cada conversación prioritaria.
   */
  @Cron('0 22 * * *', { timeZone: 'Europe/Madrid' })
  async handleDailyUnreadReportCron(): Promise<void> {
    this.logger.log(
      'Ejecutando cron diario (22:00 Madrid): enviando conversaciones sin leer de los últimos 7 días por WhatsApp...',
    );
    await this.sendDailyUnreadReport();
  }

  /**
   * Construye el paquete completo del informe diario (listado, Excel, PDF,
   * análisis IA y últimos 10 mensajes de las conversaciones prioritarias).
   * Reutilizable de forma independiente por los procesos de WhatsApp y Email.
   */
  async buildDailyUnreadReportPayload(): Promise<DailyUnreadReportPayload> {
    const page = await this.messagesService.listThreads({
      limit: 10000,
      offset: 0,
      days: '7',
      readStatus: 'unread',
    });

    const threads = page.items || [];
    const filterDesc = 'Periodo: últimos 7 días | Estado: Sin leer';
    const dateStamp = new Date()
      .toISOString()
      .slice(0, 10)
      .replace(/-/g, '');
    const xlsxFilename = `Conversaciones_SinLeer_7dias_${dateStamp}.xlsx`;
    const pdfFilename = `Conversaciones_SinLeer_7dias_${dateStamp}.pdf`;

    const [xlsxBuf, pdfBuf] = await Promise.all([
      generateConversationListXlsx(threads, filterDesc),
      generateConversationListPdf(threads, filterDesc),
    ]);

    const { analysisText, priorityThreads } =
      await this.buildAiImportanceAnalysis(threads);

    const priorityTranscripts =
      await this.loadPriorityTranscripts(priorityThreads);

    return {
      threads,
      dateStamp,
      xlsxFilename,
      pdfFilename,
      xlsxBuf,
      pdfBuf,
      aiAnalysis: analysisText,
      priorityTranscripts,
    };
  }

  async sendDailyUnreadReport(): Promise<{
    totalUnread: number;
    sent: string[];
    failed: Array<{ to: string; error: string }>;
  }> {
    const payload = await this.buildDailyUnreadReportPayload();
    const {
      threads,
      xlsxFilename,
      pdfFilename,
      xlsxBuf,
      pdfBuf,
      aiAnalysis,
      priorityTranscripts,
    } = payload;

    const headerLines = [
      `te envió las conversaciones del crm sin leer de los ultimos 7 dias`,
      '',
      `📊 *Total sin leer (últimos 7 días):* ${threads.length}`,
      `📎 *Adjuntos:* Excel (.xlsx) y PDF (.pdf)`,
    ];

    if (aiAnalysis) {
      headerLines.push(
        '',
        '🤖 *Análisis IA — Conversaciones de especial importancia:*',
        aiAnalysis,
      );
    }

    const messageText = headerLines.join('\n');
    const priorityBlocks = this.formatPriorityTranscriptsForWhatsapp(priorityTranscripts);
    const actor = { id: null, email: 'cron@crm-salvadora.local' };
    const sent: string[] = [];
    const failed: Array<{ to: string; error: string }> = [];

    for (const to of DAILY_REPORT_RECIPIENTS) {
      try {
        // 1. Texto principal + análisis IA + archivo .xlsx
        await this.whatsappAdminSendService.sendManual({
          agentKey: 'booking',
          to,
          message: messageText,
          file: {
            originalname: xlsxFilename,
            mimetype: MIME_XLSX,
            size: xlsxBuf.length,
            buffer: xlsxBuf,
          },
          actor,
          source: 'cli',
        });

        // 2. Archivo .pdf
        await this.whatsappAdminSendService.sendManual({
          agentKey: 'booking',
          to,
          message: `📄 Exportación en PDF (${threads.length} sin leer · últimos 7 días)`,
          file: {
            originalname: pdfFilename,
            mimetype: MIME_PDF,
            size: pdfBuf.length,
            buffer: pdfBuf,
          },
          actor,
          source: 'cli',
        });

        // 3. Últimos 10 mensajes de cada conversación marcada como prioritaria
        for (const block of priorityBlocks) {
          await this.whatsappAdminSendService.sendManual({
            agentKey: 'booking',
            to,
            message: block,
            actor,
            source: 'cli',
          });
        }

        sent.push(to);
        this.logger.log(`Informe diario de sin leer enviado correctamente a ${to}`);
      } catch (err: any) {
        const msg = err?.message || String(err);
        failed.push({ to, error: msg });
        this.logger.error(`Error enviando informe diario a ${to}: ${msg}`);
      }
    }

    return { totalUnread: threads.length, sent, failed };
  }

  private async loadPriorityTranscripts(
    priorityThreads: ThreadSummary[],
  ): Promise<PriorityThreadTranscript[]> {
    const results: PriorityThreadTranscript[] = [];

    for (const thread of priorityThreads) {
      try {
        const allMessages: Message[] = await this.messagesService
          .getThreadMessages(thread.threadId)
          .catch(() => []);
        const lastTen = allMessages.slice(-PRIORITY_HISTORY_LIMIT);
        const contactName = thread.contact?.name || 'Sin nombre';
        const phone = thread.contact?.phone ? ` (${thread.contact.phone})` : '';
        const channel = formatChannelName(thread.channel, thread.threadId);
        const label = `${contactName}${phone} · ${channel}`;

        results.push({
          thread,
          label,
          messages: lastTen.map((m) => ({
            createdAt: formatDateMadrid(m.createdAt),
            senderLabel:
              m.direction === MessageDirection.OUTBOUND ? 'Centro/IA' : 'Cliente',
            direction: m.direction,
            body: (m.body || '').trim() || '(sin texto)',
          })),
        });
      } catch (err: any) {
        this.logger.warn(
          `No se pudieron cargar los últimos 10 mensajes de ${thread.threadId}: ${err?.message || err}`,
        );
      }
    }

    return results;
  }

  private formatPriorityTranscriptsForWhatsapp(
    transcripts: PriorityThreadTranscript[],
  ): string[] {
    const chunks: string[] = [];

    for (const item of transcripts) {
      if (item.messages.length === 0) continue;
      const header = `💬 *Últimos ${item.messages.length} mensajes (Prioritaria) — ${item.label}:*\n`;
      const lines = item.messages.map(
        (m, i) => `${i + 1}. [${m.createdAt}] *${m.senderLabel}:* ${m.body}`,
      );

      let current = header;
      for (const line of lines) {
        const candidate = current === header ? `${current}\n${line}` : `${current}\n\n${line}`;
        if (candidate.length > WHATSAPP_SAFE_CHUNK_LEN && current !== header) {
          chunks.push(current);
          current = `💬 *(continuación) — ${item.label}:*\n\n${line}`;
        } else {
          current = candidate;
        }
      }
      if (current.trim()) {
        chunks.push(current);
      }
    }

    return chunks;
  }

  private extractPriorityIndicesFromResponse(
    raw: string,
    analyzedThreads: ThreadSummary[],
  ): { cleanText: string; priorityThreads: ThreadSummary[] } {
    const markerRegex = /PRIORITARIAS_INDICES\s*:\s*([^\n]*)/i;
    const match = raw.match(markerRegex);
    const cleanText = raw.replace(/\n?\s*PRIORITARIAS_INDICES\s*:[^\n]*/gi, '').trim();

    const selectedIndexes = new Set<number>();
    if (match && match[1]) {
      const nums = match[1].match(/\d+/g) || [];
      for (const nStr of nums) {
        const idx = Number(nStr) - 1;
        if (idx >= 0 && idx < analyzedThreads.length) {
          selectedIndexes.add(idx);
        }
      }
    }

    // Fallback: si el modelo no incluyó la línea de índices pero mencionó
    // explícitamente teléfonos o nombres de conversaciones prioritarias y dijo que hay > 0.
    if (selectedIndexes.size === 0 && !/prioritaria\s*:\s*0\b/i.test(cleanText)) {
      const lowerText = cleanText.toLowerCase();
      analyzedThreads.forEach((t, idx) => {
        const phone = (t.contact?.phone || '').replace(/\s+/g, '');
        const name = (t.contact?.name || '').trim().toLowerCase();
        if (
          (phone.length >= 9 && lowerText.includes(phone.slice(-9))) ||
          (name.length >= 5 && lowerText.includes(name))
        ) {
          selectedIndexes.add(idx);
        }
      });
    }

    const priorityThreads = Array.from(selectedIndexes)
      .sort((a, b) => a - b)
      .map((i) => analyzedThreads[i]);

    return { cleanText, priorityThreads };
  }

  private async buildAiImportanceAnalysis(
    threads: ThreadSummary[],
  ): Promise<{ analysisText: string; priorityThreads: ThreadSummary[] }> {
    if (threads.length === 0) {
      return {
        analysisText:
          'No hay conversaciones sin leer en los últimos 7 días. WhatsApp está operativo y al día ✅',
        priorityThreads: [],
      };
    }

    const analyzedThreads = threads.slice(0, 60);

    try {
      const config = await this.agentsConfigService.findByKey('booking');
      const apiKey =
        config.openrouterApiKey || process.env.OPENROUTER_API_KEY || '';
      if (!apiKey) {
        this.logger.warn(
          'No hay OPENROUTER_API_KEY configurada; se envía el informe sin análisis IA.',
        );
        return {
          analysisText: 'Análisis IA no disponible (falta la clave de OpenRouter).',
          priorityThreads: [],
        };
      }

      const summaryList = analyzedThreads.map((t, idx) => {
        const name = t.contact?.name || 'Sin nombre';
        const phone = t.contact?.phone || '-';
        const channel = t.channel || '-';
        const unread = t.unreadCount || 0;
        const lastMsg = (t.lastMessage?.body || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 300);
        const dateStr = t.lastMessage?.createdAt
          ? new Date(t.lastMessage.createdAt).toLocaleString('es-ES', {
              timeZone: 'Europe/Madrid',
            })
          : '-';
        return `${idx + 1}. [${channel}] ${name} (${phone}) | ${unread} sin leer | ${dateStr}\n   Último mensaje: "${lastMsg}"`;
      });

      const systemPrompt = [
        'Eres el asistente de dirección de la Escuela de Yoga Salvadora Conesa.',
        'Analiza la lista de conversaciones sin leer de los últimos 7 días del CRM.',
        'Tu tarea es detectar las conversaciones que tienen PARTICULAR IMPORTANCIA (por ejemplo: quejas o enfado, urgencias, cancelaciones o cambios de cita pendientes, reservas sin confirmar, pagos o facturación, dudas serias, solicitudes de baja o clientes esperando respuesta hace días).',
        'Responde en español, con formato limpio para WhatsApp (negritas con un solo asterisco *texto*, sin markdown de tablas ni #).',
        'Resalta las importantes UNA A UNA indicando:',
        '- Nombre (y teléfono si está disponible) + canal',
        '- *Motivo de importancia:* explicación breve y clara de por qué requiere atención.',
        'Si alguna no es relevante (saludos sueltos, spam o pruebas), no la incluyas en las destacadas; al final indica en una línea cuántas requieren atención prioritaria.',
        'Si ninguna es especialmente importante, dilo claramente.',
        'OBLIGATORIO: En la última línea de tu respuesta escribe EXACTAMENTE: PRIORITARIAS_INDICES: seguido de los números de lista separados por coma de las conversaciones prioritarias (por ejemplo: PRIORITARIAS_INDICES: 2, 5) o PRIORITARIAS_INDICES: ninguna si no hay ninguna.',
      ].join('\n');

      const userPrompt = `Total de conversaciones sin leer en los últimos 7 días: ${threads.length}.\n\nListado (máximo 60):\n${summaryList.join('\n\n')}`;

      const raw = await this.openRouterService.createChatCompletion(
        apiKey,
        config.model || 'openai/gpt-4.1-mini',
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        { temperature: 0.2 },
      );

      const { cleanText, priorityThreads } =
        this.extractPriorityIndicesFromResponse(raw || '', analyzedThreads);

      return {
        analysisText:
          cleanText || 'No se pudo generar el análisis IA en este momento.',
        priorityThreads,
      };
    } catch (err: any) {
      this.logger.error(
        `Error generando análisis IA de conversaciones sin leer: ${err?.message || err}`,
      );
      return {
        analysisText:
          'No se pudo generar el análisis IA en este momento (revisa los archivos adjuntos).',
        priorityThreads: [],
      };
    }
  }
}
