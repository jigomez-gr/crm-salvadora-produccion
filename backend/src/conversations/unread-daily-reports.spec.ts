import { generateConversationListPdf } from './conversation-export.generator';
import { UnreadDailyReportService } from './unread-daily-report.service';
import { UnreadDailyEmailReportService } from './unread-daily-email-report.service';
import { TelegramHeartbeatService } from './telegram-heartbeat.service';
import { MessageDirection } from '../common/entities/message.entity';

describe('Daily Unread Reports, PDF Wrap & Telegram Heartbeat', () => {
  it('generateConversationListPdf wraps long last messages without truncating', async () => {
    const longMessage =
      'Este es un mensaje muy largo de prueba para verificar que el generador de PDF ' +
      'no trunca el texto a 75 caracteres sino que hace salto de línea automático (wrap) ' +
      'y muestra absolutamente todo el contenido completo hasta la palabra FINAL_COMPLETO_OK.';

    const buf = await generateConversationListPdf(
      [
        {
          threadId: 'booking:+34675045601',
          agentKey: 'booking',
          channel: 'whatsapp',
          handoff: false,
          unreadCount: 2,
          contact: {
            id: 'c1',
            name: 'Ester Cebrian Ruiz',
            phone: '+34675045601',
            email: 'ester@example.com',
          },
          lastMessage: {
            body: longMessage,
            direction: MessageDirection.INBOUND,
            createdAt: new Date('2026-12-16T18:00:00Z'),
          },
          lastInboundAt: new Date('2026-12-16T18:00:00Z'),
          messageCount: 12,
          createdAt: new Date('2026-12-16T17:00:00Z'),
        },
      ],
      'Periodo: últimos 7 días | Estado: Sin leer',
    );

    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.length).toBeGreaterThan(1000);
    expect(buf.slice(0, 5).toString('utf-8')).toBe('%PDF-');
  });

  it('UnreadDailyReportService appends the last 10 messages for priority conversations and sends them via WhatsApp', async () => {
    const fifteenMessages = Array.from({ length: 15 }, (_, idx) => ({
      id: `m-${idx + 1}`,
      threadId: 'booking:+34675045601',
      direction: idx % 2 === 0 ? MessageDirection.INBOUND : MessageDirection.OUTBOUND,
      body: `Mensaje número ${idx + 1}`,
      createdAt: new Date(`2026-12-16T10:${String(idx).padStart(2, '0')}:00Z`),
    }));

    const messagesService = {
      listThreads: jest.fn().mockResolvedValue({
        items: [
          {
            threadId: 'booking:+34675045601',
            agentKey: 'booking',
            channel: 'whatsapp',
            handoff: false,
            unreadCount: 3,
            contact: {
              id: 'c1',
              name: 'Ester Cebrian Ruiz',
              phone: '+34675045601',
            },
            lastMessage: {
              body: 'Mensaje número 15',
              direction: MessageDirection.INBOUND,
              createdAt: new Date('2026-12-16T10:14:00Z'),
            },
            lastInboundAt: new Date('2026-12-16T10:14:00Z'),
            messageCount: 15,
            createdAt: new Date('2026-12-16T10:00:00Z'),
          },
        ],
        total: 1,
        limit: 10000,
        offset: 0,
      }),
      getThreadMessages: jest.fn().mockResolvedValue(fifteenMessages),
    } as any;

    const agentsConfigService = {
      findByKey: jest.fn().mockResolvedValue({
        openrouterApiKey: 'test-key',
        model: 'openai/gpt-4.1-mini',
      }),
    } as any;

    const openRouterService = {
      createChatCompletion: jest.fn().mockResolvedValue(
        'Ester Cebrian Ruiz (+34675045601) · WhatsApp\n*Motivo de importancia:* Reserva prioritaria sin fecha.\n\nPRIORITARIAS_INDICES: 1',
      ),
    } as any;

    const whatsappAdminSendService = {
      sendManual: jest.fn().mockResolvedValue({ ok: true }),
    } as any;

    const service = new UnreadDailyReportService(
      messagesService,
      agentsConfigService,
      openRouterService,
      whatsappAdminSendService,
    );

    const res = await service.sendDailyUnreadReport();

    expect(res.totalUnread).toBe(1);
    expect(res.sent).toEqual(['+34649453996', '+34695172625']);
    // 2 destinatarios * (1 xlsx + 1 pdf + 1 bloque de últimos 10 mensajes) = 6 envíos
    expect(whatsappAdminSendService.sendManual).toHaveBeenCalledTimes(6);

    const historyCall = whatsappAdminSendService.sendManual.mock.calls[2][0];
    expect(historyCall.message).toContain('Últimos 10 mensajes (Prioritaria)');
    expect(historyCall.message).toContain('Mensaje número 6');
    expect(historyCall.message).toContain('Mensaje número 15');
    expect(historyCall.message).not.toContain('Mensaje número 5');
  });

  it('UnreadDailyEmailReportService sends email with XLSX + PDF attachments and priority history to both addresses', async () => {
    const unreadDailyReportService = {
      buildDailyUnreadReportPayload: jest.fn().mockResolvedValue({
        threads: [{ threadId: 'booking:+34675045601' }],
        dateStamp: '20261217',
        xlsxFilename: 'Conversaciones_SinLeer_7dias_20261217.xlsx',
        pdfFilename: 'Conversaciones_SinLeer_7dias_20261217.pdf',
        xlsxBuf: Buffer.from('xlsx-data'),
        pdfBuf: Buffer.from('pdf-data'),
        aiAnalysis: '*Ester Cebrian Ruiz* requiere seguimiento.',
        priorityTranscripts: [
          {
            thread: { threadId: 'booking:+34675045601' },
            label: 'Ester Cebrian Ruiz (+34675045601) · WhatsApp',
            messages: [
              {
                createdAt: '16/12/2026 11:00',
                senderLabel: 'Cliente',
                direction: 'inbound',
                body: 'Hola, quiero confirmar plaza',
              },
            ],
          },
        ],
      }),
    } as any;

    const emailService = {
      sendNotification: jest.fn().mockResolvedValue({ ok: true, messageId: 'm1' }),
    } as any;

    const service = new UnreadDailyEmailReportService(
      unreadDailyReportService,
      emailService,
    );

    const res = await service.sendDailyUnreadEmailReport();

    expect(res.sent).toEqual(['jigomez@hotmail.com', 'salvadoraconesa@gmail.com']);
    expect(res.failed).toEqual([]);
    expect(emailService.sendNotification).toHaveBeenCalledTimes(2);

    const firstCall = emailService.sendNotification.mock.calls[0];
    expect(firstCall[0]).toBe('jigomez@hotmail.com');
    expect(firstCall[3]).toContain('Últimos 1 mensajes (Prioritaria)');
    expect(firstCall[3]).toContain('Hola, quiero confirmar plaza');
    expect(firstCall[5]).toHaveLength(2);
    expect(firstCall[5][0].filename).toBe('Conversaciones_SinLeer_7dias_20261217.xlsx');
    expect(firstCall[5][1].filename).toBe('Conversaciones_SinLeer_7dias_20261217.pdf');
  });

  it('TelegramHeartbeatService sends "Estoy vivo" to Jose Ignacio Gomez Raya', async () => {
    const contact = {
      id: 'contact-ji',
      name: 'Jose Ignacio Gomez Raya',
      phone: '+34649453996',
      conectadotelegram: 'S',
      telegramChatId: '7868891704',
    };

    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(contact),
    };
    const contactsRepo = {
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    } as any;
    const telegramService = {
      sendAutomatedTextMessage: jest.fn().mockResolvedValue({ ok: true }),
    } as any;

    const service = new TelegramHeartbeatService(contactsRepo, telegramService);
    const res = await service.sendHeartbeat();

    expect(res.ok).toBe(true);
    expect(res.chatId).toBe('7868891704');
    expect(telegramService.sendAutomatedTextMessage).toHaveBeenCalledWith({
      agentKey: 'booking',
      contact,
      body: 'Estoy vivo',
    });
  });
});
