import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, MoreThan, LessThanOrEqual, In, Between, ILike } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Contact, ContactStatus } from '../common/entities/contact.entity';
import { Appointment, AppointmentStatus } from '../common/entities/appointment.entity';
import { Service } from '../common/entities/service.entity';
import { Call, CallDirection, CallStatus } from '../common/entities/call.entity';
import { AgentConfig, WorkingHourSlot } from '../common/entities/agent-config.entity';
import { AppSettings } from '../common/entities/app-settings.entity';
import { VapiAccount } from '../common/entities/vapi-account.entity';
import { AppointmentsService } from '../appointments/appointments.service';
import { ContactsService } from '../contacts/contacts.service';
import { ZadarmaSmsService } from '../sms/zadarma-sms.service';
import { HumanHandoffNotificationService } from '../notifications/human-handoff-notification.service';
import { normalizePhoneLoose } from '../common/phone';
import {
  VapiWebhookMessage,
  VapiToolCallItem,
  VapiToolResponseResult,
  VapiWebhookResponse,
} from './vapi.types';
import { MAINTENANCE_MESSAGE, BLOCKED_USER_MESSAGE } from '../common/system-messages';
import { format, parseISO, isValid, addDays, startOfWeek, endOfWeek } from 'date-fns';
import { es } from 'date-fns/locale';
import { TZDate } from '@date-fns/tz';

export interface ToolExecutionContext {
  callerNumber: string | null;
  vapiCallId: string | null;
  direction: 'inbound' | 'outbound';
  timezone: string;
}

export interface OfficialServiceConfig {
  id: string;
  name: string;
  aliases: RegExp;
  category: 'recurring_schedule' | 'fixed_event' | 'individual_flexible';
  scheduleSummary: string;
  timetable?: Record<number, string[]>; // 1=Mon, 2=Tue, 3=Wed, 4=Thu, 5=Fri, 6=Sat, 0=Sun -> HH:mm[]
  eventDate?: Date;
  eventDateIso?: string;
  eventSpokenDate?: string;
  durationMinutes: number;
  maxCapacity: number;
  requiresApproval?: boolean;
  priceInfo: string;
  sinfechadefinitiva?: string;
  textosinfechadefinitiva?: string;
  sinpreciodefinitivo?: string;
  textosinpreciodefinitivo?: string;
}

export const OFFICIAL_SERVICES: OfficialServiceConfig[] = [
  {
    id: 'hatha-yoga',
    name: 'Hatha Yoga Terapéutico',
    aliases: /hatha|yoga/i,
    category: 'recurring_schedule',
    scheduleSummary: 'martes (9:45, 11:15, 17:00, 18:30 y 20:00), miércoles (20:15) y jueves (9:45, 11:15, 16:00, 17:30 y 19:00)',
    timetable: {
      2: ['09:45', '11:15', '17:00', '18:30', '20:00'], // Martes
      3: ['20:15'],                                     // Miércoles
      4: ['09:45', '11:15', '16:00', '17:30', '19:00'], // Jueves
    },
    durationMinutes: 90,
    maxCapacity: 20,
    priceInfo: '1 clase semanal (25€/mes) o 2 clases semanales (42€/mes). ¡1ª clase de prueba gratis de regalo! Clases sueltas esporádicas: 10€.',
  },
  {
    id: 'meditacion',
    name: 'Meditaciones Guiadas',
    aliases: /guiada|^meditaci[oó]n(es)?$|meditaci.*guiada/i,
    category: 'recurring_schedule',
    scheduleSummary: 'martes y jueves de 09:15 a 09:45',
    timetable: {
      2: ['09:15'],
      4: ['09:15'],
    },
    durationMinutes: 30,
    maxCapacity: 28,
    priceInfo: '15€/mes o 3€ meditación suelta (Gratuito para alumnos de Yoga)',
  },
  {
    id: 'gestalt',
    name: 'Terapia Gestalt (Sesión Individual)',
    aliases: /gestalt/i,
    category: 'individual_flexible',
    scheduleSummary: 'lunes y algún miércoles de 10:00 a 20:00 según disponibilidad (requiere aprobación obligatoria de Salvadora Conesa Martinez)',
    durationMinutes: 60,
    maxCapacity: 1,
    requiresApproval: true,
    priceInfo: '35€ por sesión de 1 hora. Se realiza los lunes y algún miércoles, requiere aprobación obligatoria de la terapeuta Salvadora Conesa Martinez',
  },
  {
    id: 'bienestar-experience',
    name: 'Bienestar Experience (Sesión Individual)',
    aliases: /bienestar|longevidad/i,
    category: 'individual_flexible',
    scheduleSummary: 'Se comunicará la fecha en Octubre (Auditorio de Madrid)',
    durationMinutes: 60,
    maxCapacity: 1,
    requiresApproval: false,
    priceInfo: '19.99€ por plaza/sesión.',
  },
  {
    id: 'constelaciones',
    name: 'Constelaciones Familiares',
    aliases: /constelaci/i,
    category: 'fixed_event',
    scheduleSummary: 'domingo 27 de septiembre de 2026 de 10:00 a 14:00',
    eventDate: new Date('2026-09-27T08:00:00.000Z'),
    eventDateIso: '2026-09-27T08:00:00.000Z',
    eventSpokenDate: 'domingo 27 de septiembre de 2026 de 10:00 a 14:00',
    durationMinutes: 240,
    maxCapacity: 20,
    priceInfo: 'Constelar asunto propio (60€) o Participar como representante (20€)',
  },
  {
    id: 'bano-gong',
    name: 'Baño de Gong y Meditación Sonora',
    aliases: /baño.*gong|gong|meditaci.*sonor|sonora/i,
    category: 'fixed_event',
    scheduleSummary: 'sábado 12 de diciembre de 2026 de 18:00 a 20:00 (Especial Cierre del Año · Sistema Inmunitario)',
    eventDate: new Date('2026-12-12T17:00:00.000Z'),
    eventDateIso: '2026-12-12T17:00:00.000Z',
    eventSpokenDate: 'sábado 12 de diciembre de 2026 de 18:00 a 20:00',
    durationMinutes: 120,
    maxCapacity: 30,
    priceInfo: '16€ por persona (14€ si eres alumno o vienes acompañado/a). Especial Cierre del Año · Especial Sistema Inmunitario',
  },
  {
    id: 'puja-gong',
    name: 'Puja de Gongs (Noche Sagrada de Sonido - 11h)',
    aliases: /puja/i,
    category: 'fixed_event',
    scheduleSummary: 'dos encuentros  la primera puja es proximamente y la segunda en marzo 2027',
    eventDate: new Date('2099-12-31T20:00:00.000Z'),
    eventDateIso: '2099-12-31T20:00:00.000Z',
    eventSpokenDate: 'dos encuentros  la primera puja es proximamente y la segunda en marzo 2027',
    durationMinutes: 660,
    maxCapacity: 30,
    sinfechadefinitiva: 'S',
    textosinfechadefinitiva: 'dos encuentros  la primera puja es proximamente y la segunda en marzo 2027',
    sinpreciodefinitivo: 'S',
    textosinpreciodefinitivo: 'El precio se determinará en función de las características del viaje y alojamiento.',
    priceInfo: 'El precio se determinará en función de las características del viaje y alojamiento.',
  },
  {
    id: 'retiro',
    name: 'Retiro de Ayuno Terapéutico y Senderismo Consciente',
    aliases: /retiro|ayuno/i,
    category: 'fixed_event',
    scheduleSummary: 'puente de octubre, del 9 al 12 de octubre de 2026',
    eventDate: new Date('2026-10-09T08:00:00.000Z'),
    eventDateIso: '2026-10-09T08:00:00.000Z',
    eventSpokenDate: 'puente de octubre, del 9 al 12 de octubre de 2026',
    durationMinutes: 4320,
    maxCapacity: 15,
    priceInfo: '250€ (230€ reservando con antelación o descuento con acompañante)',
  },
  {
    id: 'encuentro-mujeres',
    name: 'Encuentro de Mujeres (Primavera)',
    aliases: /encuentro.*mujer/i,
    category: 'fixed_event',
    scheduleSummary: 'fecha por confirmar',
    eventDate: new Date('2099-12-31T08:00:00.000Z'),
    eventDateIso: '2099-12-31T08:00:00.000Z',
    eventSpokenDate: 'fecha por confirmar',
    durationMinutes: 360,
    maxCapacity: 25,
    sinfechadefinitiva: 'S',
    textosinfechadefinitiva: 'fecha por confirmar',
    sinpreciodefinitivo: 'S',
    textosinpreciodefinitivo: 'fecha por confirmar',
    priceInfo: 'fecha por confirmar',
  },
];

export function findOfficialService(query?: string): OfficialServiceConfig | null {
  if (!query) return null;
  const q = query.trim();
  if (/gong|sonor/i.test(q)) {
    const puja = OFFICIAL_SERVICES.find((s) => s.id === 'puja-gong');
    if (puja && /puja/i.test(q)) return puja;
    const banoGong = OFFICIAL_SERVICES.find((s) => s.id === 'bano-gong');
    if (banoGong) return banoGong;
  }
  return OFFICIAL_SERVICES.find((s) => s.aliases.test(q) || s.name.toLowerCase().includes(q.toLowerCase())) || null;
}

export function normalizeSpokenEmail(input: string): string {
  if (!input) return '';
  let s = input.trim().toLowerCase();

  // Replace common spoken terms for punctuation and symbols
  s = s
    .replace(/\s+arroba\s+/gi, '@')
    .replace(/\barroba\b/gi, '@')
    .replace(/\s+at\s+/gi, '@')
    .replace(/\s+punto\s+/gi, '.')
    .replace(/\bpunto\b/gi, '.')
    .replace(/\s+dot\s+/gi, '.')
    .replace(/\s+gui[oó]n\s+medio\s+/gi, '-')
    .replace(/\s+gui[oó]n\s+bajo\s+/gi, '_')
    .replace(/\s+gui[oó]n\s+/gi, '-')
    .replace(/\s+barra\s+baja\s+/gi, '_')
    .replace(/\s+guion\s+/gi, '-');

  // Map phonetic letter names in Spanish (e.g. "jota" -> "j", "ele" -> "l")
  const spanishLetterMap: Record<string, string> = {
    'uve doble': 'w',
    'doble uve': 'w',
    'i griega': 'y',
    'i latina': 'i',
    'jota': 'j',
    'ge': 'g',
    'uve': 'v',
    'zeta': 'z',
    'ceta': 'z',
    'hache': 'h',
    'equis': 'x',
    'ka': 'k',
    'cu': 'q',
    'ere': 'r',
    'erre': 'r',
    'ese': 's',
    'te': 't',
    'pe': 'p',
    'be': 'b',
    'de': 'd',
    'efe': 'f',
    'ele': 'l',
    'eme': 'm',
    'ene': 'n',
    'ce': 'c',
  };

  for (const [spoken, letter] of Object.entries(spanishLetterMap)) {
    const regex = new RegExp(`\\b${spoken}\\b`, 'gi');
    s = s.replace(regex, letter);
  }

  // Remove spaces and punctuation within the username part before @
  if (s.includes('@')) {
    const atIdx = s.indexOf('@');
    const localPart = s.slice(0, atIdx).replace(/[\s\-_]/g, '');
    const domainPart = s.slice(atIdx + 1).replace(/\s+/g, '');
    s = `${localPart}@${domainPart}`;
  } else {
    s = s.replace(/\s+/g, '');
  }

  // Match the actual email address
  const match = s.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  return match ? match[0].toLowerCase() : s;
}

export function isValidEmail(email?: string | null): boolean {
  if (!email) return false;
  const trimmed = email.trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}

@Injectable()
export class VapiWebhookService {
  private readonly logger = new Logger(VapiWebhookService.name);

  constructor(
    @InjectRepository(Call)
    private readonly callsRepo: Repository<Call>,
    @InjectRepository(Contact)
    private readonly contactsRepo: Repository<Contact>,
    @InjectRepository(Appointment)
    private readonly appointmentsRepo: Repository<Appointment>,
    @InjectRepository(Service)
    private readonly servicesRepo: Repository<Service>,
    @InjectRepository(AgentConfig)
    private readonly agentConfigRepo: Repository<AgentConfig>,
    @InjectRepository(AppSettings)
    private readonly settingsRepo: Repository<AppSettings>,
    @InjectRepository(VapiAccount)
    private readonly vapiAccountRepo: Repository<VapiAccount>,
    private readonly appointmentsService: AppointmentsService,
    private readonly contactsService: ContactsService,
    private readonly eventEmitter: EventEmitter2,
    @Optional()
    private readonly zadarmaSms?: ZadarmaSmsService,
    @Optional()
    private readonly humanNoticeService?: HumanHandoffNotificationService,
  ) {}

  /**
   * Main Webhook Event Dispatcher
   */
  async handleWebhook(body: VapiWebhookMessage): Promise<VapiWebhookResponse> {
    const rawMessage = (body as any).message || body;
    const eventType =
      body.type ||
      (body.message as any)?.type ||
      (rawMessage as any)?.type ||
      ((body as any).toolCalls || (body as any).toolCallList || (body as any).message?.toolCalls || (body as any).message?.toolCallList ? 'tool-calls' : 'unknown');

    const vapiCallId =
      body.call?.id ||
      (body.message as any)?.call?.id ||
      (rawMessage as any)?.call?.id ||
      (body as any).callId ||
      null;

    const rawCallerNumber =
      body.call?.customer?.number ||
      (body.message as any)?.call?.customer?.number ||
      (rawMessage as any)?.call?.customer?.number ||
      body.customer?.number ||
      (rawMessage as any)?.customer?.number ||
      null;

    const callerNumber = rawCallerNumber ? normalizePhoneLoose(rawCallerNumber) : null;
    const callType = body.call?.type || (body.message as any)?.call?.type || (rawMessage as any)?.call?.type;
    const direction = callType === 'outboundPhoneCall' ? ('outbound' as const) : ('inbound' as const);

    const [agent] = await this.agentConfigRepo.find({ take: 1 });
    const timezone = agent?.timezone || 'Europe/Madrid';

    const ctx: ToolExecutionContext = {
      callerNumber,
      vapiCallId,
      direction,
      timezone,
    };

    // Ensure Call row exists
    if (vapiCallId) {
      await this.ensureCallRow(vapiCallId, direction, callerNumber);
    }

    if (eventType === 'tool-calls' || eventType === 'tool-call') {
      const toolCalls =
        (body as any).toolCalls ||
        (body as any).toolCallList ||
        (body as any).message?.toolCalls ||
        (body as any).message?.toolCallList ||
        (rawMessage as any).toolCalls ||
        (rawMessage as any).toolCallList ||
        [];

      const results: VapiToolResponseResult[] = [];

      for (const tc of toolCalls) {
        const tcId = tc.id || (tc as any).toolCallId || (tc as any).callId || 'unknown_tool_call';
        const resultText = await this.executeToolCall(tc, ctx);
        results.push({
          toolCallId: tcId,
          result: typeof resultText === 'string' ? resultText : JSON.stringify(resultText),
        });
      }

      this.logger.log(`Returning ${results.length} tool call results for VAPI call ${vapiCallId || 'n/a'}`);
      return { results };
    }

    if (eventType === 'end-of-call-report') {
      await this.handleEndOfCallReport(rawMessage);
      return {};
    }

    if (eventType === 'status-update') {
      await this.handleStatusUpdate(rawMessage);
      return {};
    }

    return {};
  }

  private async ensureCallRow(vapiCallId: string, direction: 'inbound' | 'outbound', fromNumber: string | null): Promise<Call | null> {
    try {
      let call = await this.callsRepo.findOne({ where: { vapiCallId } });
      if (!call) {
        let contactId: string | null = null;
        if (fromNumber) {
          const contact = await this.contactsRepo.findOne({ where: { phone: fromNumber } });
          if (contact) contactId = contact.id;
        }
        call = this.callsRepo.create({
          vapiCallId,
          direction: direction === 'outbound' ? CallDirection.OUTBOUND : CallDirection.INBOUND,
          fromNumber,
          status: CallStatus.IN_PROGRESS,
          contactId,
          startedAt: new Date(),
        });
        return await this.callsRepo.save(call);
      }
      return call;
    } catch (err: any) {
      this.logger.warn(`Could not ensure Call row for ${vapiCallId}: ${err?.message || err}`);
      return null;
    }
  }

  private async executeToolCall(tc: any, ctx: ToolExecutionContext): Promise<string> {
    const name =
      tc?.function?.name ||
      tc?.name ||
      tc?.functionName ||
      tc?.tool?.name ||
      '';

    let params: Record<string, any> = {};

    try {
      const rawArgs = tc?.function?.arguments !== undefined ? tc.function.arguments : tc?.arguments;
      if (typeof rawArgs === 'string') {
        params = JSON.parse(rawArgs);
      } else if (rawArgs && typeof rawArgs === 'object') {
        params = rawArgs;
      }
    } catch {
      params = {};
    }

    this.logger.log(`Executing VAPI Tool: [${name}] with params: ${JSON.stringify(params)} for caller: ${ctx.callerNumber}`);

    // 1. Maintenance Mode Check
    const [settings] = await this.settingsRepo.find({ take: 1 }).catch(() => []);
    if (settings?.serviciosEnMantenimiento === 'S') {
      this.logger.log(`VAPI Tool [${name}] blocked due to active maintenance mode ('S')`);
      return MAINTENANCE_MESSAGE;
    }

    // 2. Blocked Caller Check
    if (ctx.callerNumber) {
      const contact = await this.findContactByPhoneOrEmail(ctx.callerNumber).catch(() => null);
      if (contact?.bloqueado === 'S') {
        this.logger.log(`VAPI Tool [${name}] blocked: Caller ${ctx.callerNumber} is blocked ('S')`);
        return BLOCKED_USER_MESSAGE;
      }
    }

    try {
      switch (name) {
        case 'identificar_llamante':
          return await this.toolIdentificarLlamante(ctx);
        case 'consultar_huecos':
          return await this.toolConsultarHuecos(params, ctx);
        case 'reservar_cita':
          return await this.toolReservarCita(params, ctx);
        case 'reprogramar_cita':
          return await this.toolReprogramarCita(params, ctx);
        case 'anular_cita':
          return await this.toolAnularCita(params, ctx);
        case 'anular_suscripcion_yoga':
          return await this.toolAnularSuscripcionYoga(params, ctx);
        case 'cambiar_suscripcion_yoga':
          return await this.toolCambiarSuscripcionYoga(params, ctx);
        case 'datos_del_negocio':
          return await this.toolDatosDelNegocio(params, ctx);
        case 'registrar_handoff':
          return await this.toolRegistrarHandoff(params, ctx);
        case 'guardar_datos_contacto':
          return await this.toolGuardarDatosContacto(params, ctx);
        default:
          this.logger.warn(`Unknown VAPI Tool: ${name}`);
          return `Herramienta «${name}» procesada correctamente.`;
      }
    } catch (err: any) {
      this.logger.error(`Error en herramienta ${name}: ${err?.message || err}`, err?.stack);
      if (name === 'registrar_handoff') {
        return 'He anotado tu solicitud para que un compañero del equipo te llame lo antes posible.';
      }
      return 'He consultado la agenda y en este momento no puedo confirmar el hueco exacto. ¿Prefieres que te llamemos nosotros o consultar otra hora?';
    }
  }

  private async findContactByPhoneOrEmail(
    phone?: string | null,
    email?: string | null,
  ): Promise<Contact | null> {
    if (!phone && !email) return null;

    if (typeof this.contactsRepo?.createQueryBuilder === 'function') {
      try {
        const qb = this.contactsRepo.createQueryBuilder('c');
        const conditions: string[] = [];
        const params: Record<string, any> = {};

        if (phone) {
          const digits = phone.replace(/\D/g, '');
          const last9 = digits.slice(-9);
          if (last9.length === 9) {
            conditions.push('(c.phone = :rawPhone OR c.phone LIKE :p9)');
            params.rawPhone = phone;
            params.p9 = `%${last9}`;
          } else {
            conditions.push('c.phone = :rawPhone');
            params.rawPhone = phone;
          }
        }

        if (email) {
          const cleanEmail = email.toLowerCase().trim();
          if (cleanEmail) {
            conditions.push('LOWER(c.email) = :cleanEmail');
            params.cleanEmail = cleanEmail;
          }
        }

        if (conditions.length > 0) {
          const result = await qb
            .where(conditions.join(' OR '), params)
            .orderBy('c.updatedAt', 'DESC')
            .getOne();
          if (result) return result;
        }
      } catch {
        // Fall back to findOne
      }
    }

    // Direct findOne fallback
    if (phone) {
      const byPhone = await this.contactsRepo.findOne({ where: { phone } }).catch(() => null);
      if (byPhone) return byPhone;
      const digits = phone.replace(/\D/g, '');
      const last9 = digits.slice(-9);
      if (last9.length === 9 && last9 !== phone) {
        const by9 = await this.contactsRepo.findOne({ where: { phone: last9 } }).catch(() => null);
        if (by9) return by9;
      }
    }
    if (email) {
      const byEmail = await this.contactsRepo.findOne({ where: { email } }).catch(() => null);
      if (byEmail) return byEmail;
    }
    return null;
  }

  private formatSpokenDate(
    d: Date | string,
    timezone: string,
    pattern = "EEEE d 'de' MMMM 'a las' HH:mm",
  ): string {
    const rawDate = d instanceof Date ? d : parseISO(d as string);
    const zoned = new TZDate(rawDate.getTime(), timezone);
    return format(zoned, pattern, { locale: es });
  }

  // ─── 1. IDENTIFICAR LLAMANTE ───
  private async toolIdentificarLlamante(ctx: ToolExecutionContext): Promise<string> {
    if (!ctx.callerNumber) {
      return 'El cliente no tiene ficha previa (llamada nueva). Trátalo con calidez como cliente nuevo y pídele su nombre cuando vaya a reservar.';
    }

    const contact = await this.findContactByPhoneOrEmail(ctx.callerNumber);
    if (!contact) {
      return 'Este número no consta en la base de datos. Es un cliente nuevo: pregúntale su nombre amablemente cuando vaya a reservar.';
    }

    const firstName = contact.name.split(' ')[0] || contact.name;
    const parts = [`El cliente registrado es ${contact.name}. Salúdale cordialmente por su nombre (${firstName}).`];
    const hasValidEmail = Boolean(contact.email && isValidEmail(contact.email) && contact.emailerroneo !== 'S');
    if (hasValidEmail) {
      parts.push(`El cliente ya tiene registrado y validado su correo electrónico (${contact.email}). NUNCA le preguntes ni le pidas el email durante la llamada: el sistema lo usará automáticamente para todas las gestiones y confirmaciones.`);
    } else if (contact.emailerroneo === 'S') {
      parts.push(`El correo registrado en su ficha constaba con incidencias. Al finalizar la reserva, deberás solicitarle amablemente su correo actual deletreado.`);
    } else {
      parts.push(`El cliente no dispone de correo electrónico registrado. Al finalizar la reserva, podrás solicitarle amablemente su correo deletreado si desea confirmación.`);
    }

    // Check next upcoming scheduled appointment
    const nextAppt = await this.appointmentsRepo.findOne({
      where: {
        contactId: contact.id,
        status: AppointmentStatus.SCHEDULED,
        startsAt: MoreThan(new Date()),
      },
      order: { startsAt: 'ASC' },
    });

    if (nextAppt) {
      const official = findOfficialService(nextAppt.service);
      let isValidAppt = true;
      if (official?.category === 'recurring_schedule' && official.timetable) {
        const zoned = new TZDate(new Date(nextAppt.startsAt).getTime(), ctx.timezone);
        isValidAppt = official.timetable[zoned.getDay()]?.includes(format(zoned, 'HH:mm')) ?? false;
      }
      if (isValidAppt) {
        const formattedDate = this.formatSpokenDate(nextAppt.startsAt, ctx.timezone);
        parts.push(`Tiene una cita de «${nextAppt.service}» programada para el ${formattedDate}.`);
      } else {
        parts.push('No tiene citas oficiales próximas programadas.');
      }
    } else {
      parts.push('No tiene citas próximas programadas.');
    }

    return parts.join(' ');
  }

  // ─── 2. CONSULTAR HUECOS ───
  private async toolConsultarHuecos(params: any, ctx: ToolExecutionContext): Promise<string> {
    const [agent] = await this.agentConfigRepo.find({ take: 1 });
    const workingHours: WorkingHourSlot[] =
      agent?.workingHours && agent.workingHours.length > 0
        ? agent.workingHours
        : [
            { day: 1, open: '07:00', close: '22:30' },
            { day: 2, open: '07:00', close: '22:30' },
            { day: 3, open: '07:00', close: '22:30' },
            { day: 4, open: '07:00', close: '22:30' },
            { day: 5, open: '07:00', close: '22:30' },
            { day: 6, open: '09:00', close: '20:00' },
            { day: 0, open: '10:00', close: '14:00' },
          ];

    const requestedService = (params?.servicio || params?.service || params?.clase || 'Hatha Yoga Terapéutico').toString().trim();
    const cleanRequestedService = requestedService.toLowerCase();
    const services = await this.servicesRepo.find({ where: { isActive: true } });
    const serviceEntity =
      services.find((s) => s.name.toLowerCase().includes(cleanRequestedService) || cleanRequestedService.includes(s.name.toLowerCase())) ||
      null;
    const officialSvc = findOfficialService(cleanRequestedService || serviceEntity?.name);
    const requiresApproval =
      serviceEntity?.requiresApproval !== undefined && serviceEntity?.requiresApproval !== null
        ? Boolean(serviceEntity.requiresApproval)
        : Boolean(officialSvc?.requiresApproval);

    const rawFecha = (params?.fechaPreferida || params?.fecha || params?.date || '').toString().toLowerCase().trim();
    const rawHora = (params?.horaPreferida || params?.hora || params?.time || '').toString().toLowerCase().trim();

    // 1. TALLERES Y EVENTOS CON FECHA FIJA (Constelaciones, Gong, Puja, Retiro, Encuentro)
    if (officialSvc?.category === 'fixed_event') {
      const isSinFecha = officialSvc.sinfechadefinitiva === 'S' || serviceEntity?.sinfechadefinitiva === 'S';
      if (isSinFecha) {
        const spoken =
          serviceEntity?.textosinfechadefinitiva ||
          officialSvc.textosinfechadefinitiva ||
          serviceEntity?.eventDatesText ||
          officialSvc.scheduleSummary;
        const dateIso = serviceEntity?.eventStartDate
          ? new Date(serviceEntity.eventStartDate).toISOString()
          : officialSvc.eventDateIso;
        return `Para «${officialSvc.name}», la fecha actual es: ${spoken} [${dateIso}]. Precio: ${officialSvc.priceInfo}. Hay plazas disponibles y lista de reserva abierta. Ofréceselo al cliente para registrar sus datos y plaza.`;
      }

      const nowMs = Date.now();
      const dbEventDate = serviceEntity?.eventStartDate ? new Date(serviceEntity.eventStartDate) : null;
      const dbDateIsFuture = Boolean(
        dbEventDate && !Number.isNaN(dbEventDate.getTime()) && dbEventDate.getTime() >= nowMs - 3600_000,
      );
      const officialIsFuture = Boolean(
        officialSvc.eventDate && officialSvc.eventDate.getTime() >= nowMs - 3600_000,
      );
      const useOfficialFuture = Boolean(dbEventDate && !dbDateIsFuture && officialIsFuture);

      const activeEventDate = useOfficialFuture
        ? officialSvc.eventDate
        : dbEventDate || officialSvc.eventDate;
      const activeSpokenDate = useOfficialFuture
        ? officialSvc.eventSpokenDate
        : serviceEntity?.eventDatesText || officialSvc.eventSpokenDate;
      const activeDateIso = activeEventDate ? activeEventDate.toISOString() : officialSvc.eventDateIso;

      // Check if user is asking for a day that genuinely conflicts with the event
      let isDifferentDate = false;
      if (rawFecha && activeEventDate) {
        const eventZoned = new TZDate(activeEventDate.getTime(), ctx.timezone);
        const eventDayOfWeek = eventZoned.getDay(); // 6 for Sat, 0 for Sun
        const dayNames: Record<number, string[]> = {
          0: ['domingo'],
          1: ['lunes'],
          2: ['martes'],
          3: ['miercoles', 'miércoles'],
          4: ['jueves'],
          5: ['viernes'],
          6: ['sabado', 'sábado'],
        };
        const eventDayNames = dayNames[eventDayOfWeek] || [];
        const matchesEventWeekday = eventDayNames.some((d) => rawFecha.includes(d));
        const matchesEventDayNumber = rawFecha.includes(eventZoned.getDate().toString());

        if (!matchesEventWeekday && !matchesEventDayNumber) {
          const conflictsWithWeekday = Object.entries(dayNames).some(
            ([dStr, names]) => Number(dStr) !== eventDayOfWeek && names.some((n) => rawFecha.includes(n))
          );
          const conflictsWithRelative = rawFecha.includes('hoy') || rawFecha.includes('mañana') || rawFecha.includes('manana');
          if (conflictsWithWeekday || conflictsWithRelative) {
            isDifferentDate = true;
          }
        }
      }

      if (isDifferentDate) {
        return `En el calendario oficial no hay sesiones de «${officialSvc.name}» para esa fecha. Es un evento exclusivo con fecha fijada en el calendario: se celebra el ${activeSpokenDate} [${activeDateIso}]. ${officialSvc.priceInfo}. Explícaselo al cliente y ofrécele reservar su plaza para ese día.`;
      }

      return `El calendario oficial para «${officialSvc.name}» es el ${activeSpokenDate} [${activeDateIso}]. Hay disponibilidad de plazas. ${officialSvc.priceInfo}. Ofrece la fecha oficial al cliente para formalizar su plaza.`;
    }

    // 2. SESIONES INDIVIDUALES (Gestalt, Bienestar)
    if (officialSvc?.category === 'individual_flexible') {
      const isGestaltRequested = /gestalt/i.test(officialSvc.name);
      const weekdayMap: Record<string, number> = {
        domingo: 0, lunes: 1, martes: 2, miercoles: 3, miércoles: 3, jueves: 4, viernes: 5, sabado: 6, sábado: 6,
      };

      let targetHourNorm: string | null = null;
      if (rawHora) {
        const match = rawHora.match(/(\d{1,2})(?::(\d{2}))?/);
        if (match) {
          let h = parseInt(match[1], 10);
          const m = match[2] ? match[2] : '00';
          const isTarde = rawHora.includes('tarde') || rawHora.includes('pm');
          if (isTarde && h < 12) h += 12;
          targetHourNorm = `${h.toString().padStart(2, '0')}:${m}`;

          if (isGestaltRequested) {
            if (h < 9 || (h >= 14 && h < 16) || h >= 21 || (h === 20 && parseInt(m, 10) > 0)) {
              return `Las sesiones de «Terapia Gestalt» se realizan los lunes y los miércoles (sin asegurar) de 09:00 a 14:00 y de 16:00 a 21:00. Las ${rawHora} queda fuera del horario. ${officialSvc.priceInfo}. ¿Te vendría bien un lunes o un miércoles dentro de esas franjas?`;
            }
          } else if (h < 9 || h > 19 || (h === 19 && parseInt(m, 10) > 0) || h >= 20) {
            return `El horario oficial para «${officialSvc.name}» es de lunes a viernes entre las 09:00 y las 20:00. Las ${rawHora} queda fuera del horario de atención. ${officialSvc.priceInfo}. ¿Te vendría bien dentro de la franja de 09:00 a 20:00?`;
          }
        }
      }

      if (isGestaltRequested && rawFecha) {
        const nonGestaltDays = ['martes', 'jueves', 'viernes', 'sabado', 'sábado', 'domingo'];
        if (nonGestaltDays.some((d) => rawFecha.includes(d))) {
          return `Las sesiones de «Terapia Gestalt» se realizan los lunes (de 9:00 a 14:00 y de 16:00 a 21:00) y los miércoles (de 9:00 a 14:00 y de 16:00 a 21:00, horario provisional / sin asegurar). No se ofrecen los demás días. ${officialSvc.priceInfo}. ¿Te vendría bien un lunes o un miércoles?`;
        }
      }

      const isWeekendRequested =
        rawFecha.includes('sabado') ||
        rawFecha.includes('sábado') ||
        rawFecha.includes('domingo');

      const now = new Date();
      let startDate = now;

      if (rawFecha) {
        if (rawFecha.includes('hoy') || rawFecha.includes('esta tarde') || rawFecha.includes('esta mañana')) {
          startDate = now;
        } else if (rawFecha.includes('pasado mañana') || rawFecha.includes('pasado manana')) {
          startDate = addDays(now, 2);
        } else if (rawFecha.includes('mañana') || rawFecha.includes('manana')) {
          startDate = addDays(now, 1);
        } else {
          const matchedDay = Object.keys(weekdayMap).find((w) => rawFecha.includes(w));
          if (matchedDay !== undefined) {
            const targetDayNum = weekdayMap[matchedDay];
            const currentDayNum = now.getDay();
            let daysAhead = targetDayNum - currentDayNum;
            if (daysAhead < 0) {
              daysAhead += 7;
            } else if (daysAhead === 0) {
              if (targetHourNorm) {
                const [thH, thM] = targetHourNorm.split(':').map(Number);
                const zonedNow = new TZDate(now.getTime(), ctx.timezone);
                const slotToday = new TZDate(
                  zonedNow.getFullYear(),
                  zonedNow.getMonth(),
                  zonedNow.getDate(),
                  thH,
                  thM,
                  ctx.timezone,
                );
                if (slotToday.getTime() <= now.getTime()) {
                  daysAhead = 7;
                } else {
                  daysAhead = 0;
                }
              } else {
                daysAhead = 0;
              }
            }
            startDate = addDays(now, daysAhead);
          } else {
            try {
              const parsed = parseISO(rawFecha);
              if (isValid(parsed)) startDate = parsed;
            } catch {
              startDate = now;
            }
          }
        }
      }

      let weekendNotice = '';
      const startDay = startDate.getDay();
      if (startDay === 0) {
        startDate = addDays(startDate, 1);
        if (isWeekendRequested) {
          weekendNotice = `Las sesiones de «${officialSvc.name}» se atienden de lunes a viernes de 09:00 a 20:00 (no hay servicio en fines de semana). `;
        }
      } else if (startDay === 6) {
        startDate = addDays(startDate, 2);
        if (isWeekendRequested) {
          weekendNotice = `Las sesiones de «${officialSvc.name}» se atienden de lunes a viernes de 09:00 a 20:00 (no hay servicio en fines de semana). `;
        }
      }

      const flexibleWorkingHours: WorkingHourSlot[] = isGestaltRequested
        ? [
            { day: 1, open: '09:00', close: '14:00' },
            { day: 1, open: '16:00', close: '21:00' },
            { day: 3, open: '09:00', close: '14:00' },
            { day: 3, open: '16:00', close: '21:00' },
          ]
        : [
            { day: 1, open: '09:00', close: '20:00' },
            { day: 2, open: '09:00', close: '20:00' },
            { day: 3, open: '09:00', close: '20:00' },
            { day: 4, open: '09:00', close: '20:00' },
            { day: 5, open: '09:00', close: '20:00' },
          ];

      const durationMinutes = officialSvc.durationMinutes || 60;
      const candidateSlots: Array<{ startsAt: Date; endsAt: Date }> = [];
      const diasABuscar = Math.min(Math.max(params?.diasVista || 7, 1), 14);

      for (let dayOffset = 0; dayOffset < diasABuscar && candidateSlots.length < 4; dayOffset++) {
        const targetDate = addDays(startDate, dayOffset);
        const dayOfWeek = targetDate.getDay();
        if (dayOfWeek === 0 || dayOfWeek === 6) continue;
        if (isGestaltRequested && dayOfWeek !== 1 && dayOfWeek !== 3) continue;

        const daySlots = await this.appointmentsService.getAvailableSlots(
          targetDate,
          durationMinutes,
          flexibleWorkingHours,
          ctx.timezone,
          now,
          'default',
          undefined,
          officialSvc.name,
        );

        if (targetHourNorm) {
          const matched = daySlots.find((s) => {
            const slotDate = s.startsAt instanceof Date ? s.startsAt : parseISO(s.startsAt as any);
            const zonedSlot = new TZDate(slotDate.getTime(), ctx.timezone);
            return format(zonedSlot, 'HH:mm') === targetHourNorm;
          });
          if (matched) {
            const slotDate = matched.startsAt instanceof Date ? matched.startsAt : parseISO(matched.startsAt as any);
            const zonedSlot = new TZDate(slotDate.getTime(), ctx.timezone);
            const iso = slotDate.toISOString();
            const spoken = format(zonedSlot, "EEEE d 'de' MMMM 'a las' HH:mm", { locale: es });
            const approvalQuestion = requiresApproval
              ? ' Esta cita queda registrada pendiente de aprobación de la terapeuta Salvadora Conesa Martinez. ¿Deseas solicitar esta cita?'
              : ' Esta cita queda confirmada de inmediato. ¿Deseas reservar esta cita?';
            return `${weekendNotice}Sí, para «${officialSvc.name}» tenemos disponible el ${spoken} [${iso}]. ${officialSvc.priceInfo}.${approvalQuestion}`;
          }
        }

        const preferredSlots = daySlots.filter((s) => {
          const slotDate = s.startsAt instanceof Date ? s.startsAt : parseISO(s.startsAt as any);
          const zonedSlot = new TZDate(slotDate.getTime(), ctx.timezone);
          return zonedSlot.getMinutes() === 0;
        });

        const pool = preferredSlots.length > 0 ? preferredSlots : daySlots;
        for (const slot of pool) {
          candidateSlots.push(slot);
          if (candidateSlots.length >= 4) break;
        }
      }

      if (candidateSlots.length === 0) {
        return `${weekendNotice}El calendario para «${officialSvc.name}» es de lunes a viernes de 09:00 a 20:00. Para esas fechas no quedan huecos libres. ¿Deseas que consultemos para la próxima semana?`;
      }

      const optionsFormatted = candidateSlots
        .slice(0, 3)
        .map((s) => {
          const d = s.startsAt instanceof Date ? s.startsAt : parseISO(s.startsAt as any);
          const zoned = new TZDate(d.getTime(), ctx.timezone);
          const iso = d.toISOString();
          const spoken = format(zoned, "EEEE d 'de' MMMM 'a las' HH:mm", { locale: es });
          return `${spoken} [${iso}]`;
        })
        .join('; ');

      const hourMissedNotice = targetHourNorm ? `A las ${targetHourNorm} no está disponible. ` : '';
      const approvalNote = requiresApproval
        ? 'Al solicitarla queda registrada pendiente de aprobación de Salvadora Conesa Martinez.'
        : 'Al solicitarla queda confirmada de inmediato.';

      return `${weekendNotice}${hourMissedNotice}Para «${officialSvc.name}» (lunes a viernes de 09:00 a 20:00, ${officialSvc.priceInfo}), los próximos huecos disponibles son: ${optionsFormatted}. ${approvalNote} Ofrece estas opciones y usa el código ISO entre corchetes para reservar cuando elija. Nunca leas el código entre corchetes en voz alta.`;
    }

    // 3. CLASES RECURRENTES CON HORARIOS OFICIALES ESTRICTOS (Hatha Yoga, Meditaciones)
    const timetable = officialSvc?.timetable || {
      2: ['09:45', '11:15', '17:00', '18:30', '20:00'],
      3: ['20:15'],
      4: ['09:45', '11:15', '16:00', '17:30', '19:00'],
    };
    const svcName = officialSvc?.name || requestedService;
    const scheduleSummary = officialSvc?.scheduleSummary || 'martes (9:45, 11:15, 17:00, 18:30 y 20:00), miércoles (20:15) y jueves (9:45, 11:15, 16:00, 17:30 y 19:00)';
    const durationMinutes = officialSvc?.durationMinutes || 90;

    const weekdayMap: Record<string, number> = {
      domingo: 0, lunes: 1, martes: 2, miercoles: 3, miércoles: 3, jueves: 4, viernes: 5, sabado: 6, sábado: 6
    };

    // Si el cliente pide un día que no existe en el calendario oficial de esa clase
    for (const [wName, wDay] of Object.entries(weekdayMap)) {
      if (rawFecha.includes(wName) && (!timetable[wDay] || timetable[wDay].length === 0)) {
        return `En el calendario oficial no hay clases de «${svcName}» los ${wName}s. Los únicos horarios oficiales del calendario son: ${scheduleSummary}. Indícale amablemente este calendario al cliente y pregúntale cuál de estos turnos prefiere.`;
      }
    }

    // Si el cliente pide una hora concreta
    let targetHourNorm: string | null = null;
    if (rawHora) {
      const match = rawHora.match(/(\d{1,2})(?::(\d{2}))?/);
      if (match) {
        const h = parseInt(match[1], 10);
        const m = match[2] ? match[2] : '00';
        const isTarde = rawHora.includes('tarde') || rawHora.includes('pm');
        const finalH = isTarde && h < 12 ? h + 12 : h;
        targetHourNorm = `${finalH.toString().padStart(2, '0')}:${m}`;

        const allOfficialHours = Object.values(timetable).flat();
        if (!allOfficialHours.includes(targetHourNorm)) {
          return `Ese horario de las ${rawHora} no existe en el calendario oficial de «${svcName}». Los turnos oficiales del calendario son: ${scheduleSummary}. Por favor, indica estos turnos oficiales al cliente para que elija uno.`;
        }
      }
    }

    const now = new Date();
    let startDate = now;

    if (rawFecha) {
      if (rawFecha.includes('hoy') || rawFecha.includes('esta tarde') || rawFecha.includes('esta mañana')) {
        startDate = now;
      } else if (rawFecha.includes('pasado mañana') || rawFecha.includes('pasado manana')) {
        startDate = addDays(now, 2);
      } else if (rawFecha.includes('mañana') || rawFecha.includes('manana')) {
        startDate = addDays(now, 1);
      } else {
        const matchedDay = Object.keys(weekdayMap).find((w) => rawFecha.includes(w));
        if (matchedDay !== undefined) {
          const targetDayNum = weekdayMap[matchedDay];
          const currentDayNum = now.getDay();
          let daysAhead = targetDayNum - currentDayNum;
          if (daysAhead < 0) {
            daysAhead += 7;
          } else if (daysAhead === 0) {
            // Hoy es el día solicitado (ej. miércoles)
            if (targetHourNorm) {
              const [thH, thM] = targetHourNorm.split(':').map(Number);
              const zonedNow = new TZDate(now.getTime(), ctx.timezone);
              const slotToday = new TZDate(
                zonedNow.getFullYear(),
                zonedNow.getMonth(),
                zonedNow.getDate(),
                thH,
                thM,
                ctx.timezone,
              );
              if (slotToday.getTime() <= now.getTime()) {
                daysAhead = 7;
              } else {
                daysAhead = 0;
              }
            } else {
              daysAhead = 0;
            }
          }
          startDate = addDays(now, daysAhead);
        } else {
          try {
            const parsed = parseISO(rawFecha);
            if (isValid(parsed)) startDate = parsed;
          } catch {
            startDate = now;
          }
        }
      }
    }

    const candidateSlots: Array<{ startsAt: Date; endsAt: Date }> = [];
    const diasABuscar = Math.min(Math.max(params?.diasVista || 7, 1), 14);

    for (let dayOffset = 0; dayOffset < diasABuscar && candidateSlots.length < 4; dayOffset++) {
      const targetDate = addDays(startDate, dayOffset);
      const targetDayOfWeek = targetDate.getDay();

      if (!timetable[targetDayOfWeek] || timetable[targetDayOfWeek].length === 0) {
        continue;
      }

      let daySlots = await this.appointmentsService.getAvailableSlots(
        targetDate,
        durationMinutes,
        workingHours,
        ctx.timezone,
        now,
        'default',
        undefined,
        svcName,
      );

      const allowed = timetable[targetDayOfWeek];
      daySlots = daySlots.filter((s) => {
        const slotDate = s.startsAt instanceof Date ? s.startsAt : parseISO(s.startsAt as any);
        const zonedSlot = new TZDate(slotDate.getTime(), ctx.timezone);
        return allowed.includes(format(zonedSlot, 'HH:mm'));
      });

      if (targetHourNorm) {
        const matched = daySlots.find((s) => {
          const slotDate = s.startsAt instanceof Date ? s.startsAt : parseISO(s.startsAt as any);
          const zonedSlot = new TZDate(slotDate.getTime(), ctx.timezone);
          return format(zonedSlot, 'HH:mm') === targetHourNorm;
        });
        if (matched) {
          const slotDate = matched.startsAt instanceof Date ? matched.startsAt : parseISO(matched.startsAt as any);
          const zonedSlot = new TZDate(slotDate.getTime(), ctx.timezone);
          const iso = slotDate.toISOString();
          const spoken = format(zonedSlot, "EEEE d 'de' MMMM 'a las' HH:mm", { locale: es });
          return `Sí, el ${spoken} está disponible en el calendario oficial [${iso}]. Ofréceselo al cliente para confirmar.`;
        }
      }

      for (const slot of daySlots) {
        candidateSlots.push(slot);
        if (candidateSlots.length >= 4) break;
      }
    }

    if (candidateSlots.length === 0) {
      return `El calendario oficial de «${svcName}» es: ${scheduleSummary}. Para esas fechas no quedan plazas libres. Pregunta al cliente si le vendría bien mirar la próxima semana.`;
    }

    const optionsFormatted = candidateSlots
      .map((s) => {
        const d = s.startsAt instanceof Date ? s.startsAt : parseISO(s.startsAt as any);
        const zoned = new TZDate(d.getTime(), ctx.timezone);
        const iso = d.toISOString();
        const spoken = format(zoned, "EEEE d 'de' MMMM 'a las' HH:mm", { locale: es });
        return `${spoken} [${iso}]`;
      })
      .join('; ');

    return `El calendario oficial de «${svcName}» es: ${scheduleSummary}. Próximos turnos con plazas libres: ${optionsFormatted}. Explica amablemente el calendario oficial, ofrece hasta dos opciones y usa el código ISO entre corchetes para reservar cuando elija. Nunca leas el código entre corchetes en voz alta.`;
  }

  // ─── 3. RESERVAR CITA ───
  private async toolReservarCita(params: any, ctx: ToolExecutionContext): Promise<string> {
    const rawIso =
      params?.inicioIso ||
      params?.inicio_iso ||
      params?.startsAt ||
      params?.starts_at ||
      params?.fechaHoraIso ||
      params?.fecha_hora_iso ||
      params?.iso ||
      params?.fecha ||
      params?.slot;

    const serviceName = params?.servicio || params?.service || params?.clase || 'Hatha Yoga Terapéutico';
    const cleanServiceName = serviceName.toString().toLowerCase().trim();
    const services = await this.servicesRepo.find({ where: { isActive: true } });
    const serviceEntity =
      services.find((s) => s.name.toLowerCase().includes(cleanServiceName) || cleanServiceName.includes(s.name.toLowerCase())) ||
      null;
    const officialSvc = findOfficialService(cleanServiceName || serviceEntity?.name);

    let startsAt: Date;
    if (officialSvc?.category === 'fixed_event') {
      if (officialSvc.sinfechadefinitiva === 'S' || serviceEntity?.sinfechadefinitiva === 'S') {
        startsAt = new Date('2099-12-31T20:00:00.000Z');
      } else if (officialSvc.eventDate) {
        startsAt = officialSvc.eventDate;
      } else {
        startsAt = rawIso ? new Date(rawIso) : new Date();
      }
    } else {
      if (!rawIso) {
        return 'Falta la fecha de inicio. Consulta primero los huecos disponibles con consultar_huecos.';
      }
      startsAt = parseISO(rawIso);
      if (!isValid(startsAt)) {
        startsAt = new Date(rawIso);
        if (!isValid(startsAt)) {
          return 'La fecha y hora facilitadas no son válidas. Por favor, consulta de nuevo la agenda con consultar_huecos.';
        }
      }
    }

    const customerName = params?.nombre || params?.name || params?.cliente || 'Alumno';

    const effectivePhone =
      params?.telefono ||
      params?.phone ||
      ctx.callerNumber ||
      `+34600${Math.floor(100000 + Math.random() * 900000)}`;

    const providedEmail = normalizeSpokenEmail(params?.email || params?.correo || '');

    // 1. Find or create Contact
    let contact = await this.findContactByPhoneOrEmail(effectivePhone, providedEmail);
    if (contact?.bloqueado === 'S') {
      return BLOCKED_USER_MESSAGE;
    }
    if (contact?.emailerroneo === 'S') {
      if (providedEmail && isValidEmail(providedEmail)) {
        contact.email = providedEmail;
        contact.emailerroneo = 'N';
        if (contact.tags && contact.tags.includes('emailerroneo')) {
          contact.tags = contact.tags.filter((t) => t !== 'emailerroneo');
        }
        await this.contactsRepo.save(contact);
      }
    }

    if (contact) {
      // Check contradiction: existing contact with different email or conflicting name
      let contradictionReason = '';
      if (
        providedEmail &&
        isValidEmail(providedEmail) &&
        contact.email &&
        contact.emailerroneo !== 'S' &&
        contact.email.trim().toLowerCase() !== providedEmail.trim().toLowerCase()
      ) {
        contradictionReason = `el correo facilitado (${providedEmail}) no coincide con el registrado (${contact.email})`;
      } else if (
        customerName &&
        customerName !== 'Alumno' &&
        contact.name &&
        contact.name !== 'Cliente Telefónico' &&
        contact.name !== 'Alumno'
      ) {
        const normExisting = contact.name.trim().toLowerCase();
        const normGiven = customerName.trim().toLowerCase();
        if (
          !normExisting.includes(normGiven) &&
          !normGiven.includes(normExisting) &&
          normExisting.split(' ')[0] !== normGiven.split(' ')[0]
        ) {
          contradictionReason = `el nombre facilitado (${customerName}) no coincide con el titular registrado (${contact.name})`;
        }
      }

      if (contradictionReason) {
        return `Por seguridad no puedo formalizar la reserva automáticamente porque ${contradictionReason}. He dejado nota registrada para que el equipo revise tus datos y te contacte.`;
      }
    }

    if (!contact) {
      contact = this.contactsRepo.create({
        name: customerName,
        phone: effectivePhone,
        email: (providedEmail && isValidEmail(providedEmail)) ? providedEmail : undefined,
        source: 'agente_voz',
        status: ContactStatus.ACTIVE,
        emailerroneo: 'N',
      });
      contact = await this.contactsRepo.save(contact);
    } else {
      let contactNeedsSave = false;
      if (customerName && customerName !== 'Alumno' && (!contact.name || contact.name === 'Cliente Telefónico')) {
        contact.name = customerName;
        contactNeedsSave = true;
      }
      if (providedEmail && isValidEmail(providedEmail) && (!contact.email || contact.emailerroneo === 'S')) {
        contact.email = providedEmail;
        contact.emailerroneo = 'N';
        contactNeedsSave = true;
      }
      if (effectivePhone && (!contact.phone || contact.phone.startsWith('+34600'))) {
        contact.phone = effectivePhone;
        contactNeedsSave = true;
      }
      if (contactNeedsSave) {
        await this.contactsRepo.save(contact);
      }
    }

    // 2. Duration and endsAt
    const durationMinutes = officialSvc?.durationMinutes || serviceEntity?.durationMinutes || 45;
    const endsAt = new Date(startsAt.getTime() + durationMinutes * 60000);

    // 2b. Strict validation against official service calendars
    if (officialSvc) {
      if (
        officialSvc.category === 'fixed_event' &&
        officialSvc.eventDate &&
        officialSvc.sinfechadefinitiva !== 'S' &&
        serviceEntity?.sinfechadefinitiva !== 'S'
      ) {
        const zoned = new TZDate(startsAt.getTime(), ctx.timezone);
        const targetEventDate = new TZDate(officialSvc.eventDate.getTime(), ctx.timezone);
        const isSameDay =
          zoned.getFullYear() === targetEventDate.getFullYear() &&
          zoned.getMonth() === targetEventDate.getMonth() &&
          zoned.getDate() === targetEventDate.getDate();
        if (!isSameDay) {
          return `No se puede reservar: «${officialSvc.name}» se celebra exclusivamente el ${officialSvc.eventSpokenDate}. No existen otras fechas en el calendario oficial. Explícaselo al cliente y pregúntale si desea plaza para ese día.`;
        }
      }

      if (officialSvc.category === 'recurring_schedule' && officialSvc.timetable) {
        const zoned = new TZDate(startsAt.getTime(), ctx.timezone);
        const dayOfWeek = zoned.getDay();
        const timeStr = format(zoned, 'HH:mm');
        const allowedTimes = officialSvc.timetable[dayOfWeek] || [];
        if (!allowedTimes.includes(timeStr)) {
          return `Ese horario no corresponde al calendario oficial de «${officialSvc.name}». Los turnos oficiales del calendario son: ${officialSvc.scheduleSummary}. Indícale amablemente estos turnos oficiales al cliente para que elija uno.`;
        }
      }
    }

    // 2c. Weekly quota check for Hatha Yoga (1 clase semanal vs 2 clases semanales)
    const isHathaYoga = officialSvc?.id === 'hatha-yoga' || /hatha.*yoga|yoga.*terap/i.test(cleanServiceName);
    if (isHathaYoga && contact?.id) {
      const isTwoClasses = /2\s*clases|dos\s*clases/i.test(cleanServiceName || params?.modalidad || '');
      const maxAllowedPerWeek = isTwoClasses ? 2 : 1;

      const weekStart = startOfWeek(startsAt, { weekStartsOn: 1 });
      const weekEnd = endOfWeek(startsAt, { weekStartsOn: 1 });

      const existingThisWeek = await this.appointmentsRepo.find({
        where: {
          contactId: contact.id,
          status: In([AppointmentStatus.SCHEDULED, AppointmentStatus.PENDING_APPROVAL]),
          startsAt: Between(weekStart, weekEnd),
        },
        order: { startsAt: 'ASC' },
      });

      const HATHA_YOGA_TIMETABLE: Record<number, string[]> = {
        2: ['09:45', '11:15', '17:00', '18:30', '20:00'],
        3: ['20:15'],
        4: ['09:45', '11:15', '16:00', '17:30', '19:00'],
      };

      const hathaExisting = existingThisWeek.filter((a) => {
        if (!/yoga/i.test(a.service)) return false;
        const zoned = new TZDate(new Date(a.startsAt).getTime(), ctx.timezone);
        const day = zoned.getDay();
        const time = format(zoned, 'HH:mm');
        return HATHA_YOGA_TIMETABLE[day]?.includes(time);
      });

      if (hathaExisting.length >= maxAllowedPerWeek) {
        if (maxAllowedPerWeek === 1) {
          const bookedDate = this.formatSpokenDate(hathaExisting[0].startsAt, ctx.timezone);
          return `Ya tienes una clase de Hatha Yoga agendada para esa semana (el ${bookedDate}). En la modalidad de 1 clase semanal solo puedes tener una clase por semana. Si deseas cambiar de horario, dímelo y te la reprogramo a este nuevo turno, o si prefieres asistir 2 veces por semana podemos cambiarte a la modalidad de 2 clases semanales (42€/mes).`;
        } else {
          const bookedDates = hathaExisting
            .map((a) => this.formatSpokenDate(a.startsAt, ctx.timezone))
            .join(' y el ');
          return `Ya tienes tus 2 clases de Hatha Yoga agendadas para esa semana (el ${bookedDates}). Con la modalidad de 2 clases semanales tienes el cupo semanal completo. ¿Deseas que te cambie alguno de esos dos turnos?`;
        }
      }
    }

    // 3. Create appointment with conflict handling
    try {
      const isGestalt = /gestalt/i.test(officialSvc?.name || serviceEntity?.name || serviceName);
      if (isGestalt) {
        const zoned = new TZDate(startsAt.getTime(), ctx.timezone);
        const dayOfWeek = zoned.getDay();
        if (dayOfWeek !== 1 && dayOfWeek !== 3) {
          return `Las sesiones de «Terapia Gestalt» se realizan los lunes (de 9:00 a 14:00 y de 16:00 a 21:00) y los miércoles (de 9:00 a 14:00 y de 16:00 a 21:00, sin asegurar). No se pueden agendar en otros días. ¿Te vendría bien un lunes o un miércoles?`;
        }
      }

      const requiresApproval =
        isGestalt ||
        (serviceEntity?.requiresApproval !== undefined && serviceEntity?.requiresApproval !== null
          ? Boolean(serviceEntity.requiresApproval)
          : Boolean(officialSvc?.requiresApproval));
      const isVirtual =
        params?.modalidad === 'virtual' ||
        params?.modality === 'virtual' ||
        params?.modalidad === 'online' ||
        params?.modality === 'online' ||
        /online|virtual|videollamada/i.test(params?.modalidad || '') ||
        /online|virtual|videollamada/i.test(params?.modality || '') ||
        /online|virtual|videollamada/i.test(params?.notas || '') ||
        /online|virtual|videollamada/i.test(params?.notes || '') ||
        /online|virtual|videollamada/i.test(params?.motivo || '') ||
        /online|virtual|videollamada/i.test(officialSvc?.name || '') ||
        /online|virtual|videollamada/i.test(serviceEntity?.name || '') ||
        /online|virtual|videollamada/i.test(serviceName || '');
      const appt = await this.appointmentsService.create({
        contactId: contact.id,
        service: officialSvc?.name || serviceEntity?.name || serviceName,
        serviceId: serviceEntity?.id,
        calendarId: serviceEntity?.calendarId || 'default',
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
        status: requiresApproval ? AppointmentStatus.PENDING_APPROVAL : AppointmentStatus.SCHEDULED,
        modality: isVirtual ? 'virtual' : 'in_person',
        notes: params?.notas || params?.notes || params?.motivo || `Cita reservada por el asistente de voz VAPI.`,
      });

      // 4. Link call row to contact
      if (ctx.vapiCallId) {
        await this.callsRepo.update({ vapiCallId: ctx.vapiCallId }, { contactId: contact.id });
      }

      const isSinFecha = serviceEntity?.sinfechadefinitiva === 'S' || officialSvc?.sinfechadefinitiva === 'S';
      const spokenDate = isSinFecha
        ? (serviceEntity?.textosinfechadefinitiva || officialSvc?.textosinfechadefinitiva || 'fecha por confirmar')
        : this.formatSpokenDate(startsAt, ctx.timezone);

      // 5. Trigger Zadarma SMS confirmation asynchronously
      const customerPhone = contact.phone || effectivePhone;
      if (customerPhone && this.zadarmaSms) {
        const defaultMsg = requiresApproval
          ? `Centro Salvadora: Solicitud recibida para ${appt.service} el ${spokenDate}. Pendiente de confirmacion de la terapeuta Salvadora Conesa Martinez. Te avisaremos en cuanto se confirme.`
          : `Centro Salvadora: Confirmamos tu cita de ${appt.service} para el ${spokenDate}. Si deseas recibir los detalles por correo, respóndenos a este SMS con tu email. ¡Te esperamos!`;

        this.vapiAccountRepo.findOne({ where: {} }).then((vapiAcc) => {
          if (vapiAcc?.zadarmaSmsEnabled === false) return;
          const template = vapiAcc?.smsConfirmationTemplate;
          const smsText = (template && !requiresApproval)
            ? template.replace('{servicio}', appt.service).replace('{fecha}', spokenDate)
            : defaultMsg;

          const callLookup = ctx.vapiCallId
            ? this.callsRepo.findOne({ where: { vapiCallId: ctx.vapiCallId } })
            : Promise.resolve(null);

          callLookup.then((callRow) => {
            this.zadarmaSms?.sendSms({
              number: customerPhone,
              message: smsText,
              sender: vapiAcc?.zadarmaSenderId || undefined,
              contactId: contact.id,
              callId: callRow?.id,
              appointmentId: appt.id,
            }).catch((smsErr) => {
              this.logger.error(`Error sending Zadarma SMS post-reservation: ${smsErr?.message || smsErr}`);
            });
          }).catch((err) => {
            this.logger.debug(`Could not resolve call for SMS log: ${err?.message || err}`);
          });
        }).catch((err) => {
          this.logger.debug(`Could not read Zadarma SMS settings: ${err?.message || err}`);
        });
      }

      const isExistingEmailValid = Boolean(
        contact.email &&
        isValidEmail(contact.email) &&
        contact.emailerroneo !== 'S',
      );
      const effectiveEmail = (providedEmail && isValidEmail(providedEmail))
        ? providedEmail
        : (isExistingEmailValid ? contact.email : null);
      const hasEmail = Boolean(effectiveEmail);

      if (requiresApproval) {
        if (hasEmail) {
          try {
            await this.appointmentsService.sendAppointmentConfirmationNotification(
              appt.id,
              { email: true, whatsapp: false, sms: true },
              false,
            );
          } catch (mailErr: any) {
            this.logger.error(`[VAPI] Error enviando email de solicitud de cita: ${mailErr?.message || mailErr}`);
          }
          return `¡Solicitud registrada con éxito! Tu cita para ${appt.service} el ${spokenDate} a nombre de ${customerName} ha quedado registrada pendiente de aprobación de la terapeuta Salvadora Conesa Martinez. Confírmaselo amablemente e infórmale de que le hemos enviado un correo a su dirección registrada (${effectiveEmail}) con el resumen de la solicitud, y que le avisaremos en cuanto se confirme. NUNCA le pidas su email ya que se ha tomado automáticamente de su ficha. Despídete con calidez.`;
        }
        return `¡Solicitud registrada con éxito! Tu cita para ${appt.service} el ${spokenDate} a nombre de ${customerName} ha quedado registrada pendiente de aprobación de la terapeuta Salvadora Conesa Martinez. Confírmaselo y pregúntale: "Si quieres que te envíe un resumen con los datos de acceso, ¿me dices tu correo electrónico? Por favor, dímelo letra por letra, por ejemplo: jota, i, g, o, m, e, z, arroba gmail punto com". Si prefiere no darlo o duda al deletrear, dile "No te preocupes, te lo dejo todo registrado con tu número de teléfono" y despídete.`;
      }

      if (hasEmail) {
        try {
          await this.appointmentsService.sendAppointmentConfirmationNotification(
            appt.id,
            { email: true, whatsapp: false, sms: true },
            false,
          );
        } catch (mailErr: any) {
          this.logger.error(`[VAPI] Error enviando email de reserva: ${mailErr?.message || mailErr}`);
        }
        return `¡Cita confirmada con éxito! Queda agendada para ${appt.service} el ${spokenDate} a nombre de ${customerName}. Confírmaselo amablemente al cliente e indícale que le hemos enviado todos los detalles y datos de acceso a su correo registrado (${effectiveEmail}). NUNCA le pidas su email ya que se ha tomado automáticamente de su ficha. Despídete con calidez.`;
      }
      return `¡Cita confirmada con éxito! Queda agendada para ${appt.service} el ${spokenDate} a nombre de ${customerName}. Confírmaselo amablemente al cliente y dile exactamente: "Tu plaza ya está reservada. Si quieres que te envíe un resumen con la ubicación y datos de acceso, ¿me dices tu correo electrónico? Por favor, dímelo letra por letra, por ejemplo: jota, i, g, o, m, e, z, arroba gmail punto com". Si el cliente no desea darlo o duda al deletrear, dile con amabilidad "No te preocupes, te lo dejo todo registrado con tu número de teléfono" y despídete con calidez.`;
    } catch (err: any) {
      if (err?.message?.includes('ya tiene una reserva') || err?.status === 409 || err?.name === 'ConflictException') {
        return `Ya consta una reserva activa a nombre de ${customerName} en ese mismo horario. No es necesario volver a reservarla. Si deseas modificarla o cambiar de horario, dímelo y te la reprogramo.`;
      }
      throw err;
    }
  }

  // ─── 4. REPROGRAMAR CITA ───
  private async toolReprogramarCita(params: any, ctx: ToolExecutionContext): Promise<string> {
    if (!ctx.callerNumber) {
      return 'No puedo localizar tu cita sin el número de teléfono. Anota el aviso para que el equipo te llame.';
    }

    const contact = await this.findContactByPhoneOrEmail(ctx.callerNumber, params?.email || params?.correo);
    if (!contact) {
      return 'No encuentro ningún cliente registrado con este número. ¿Deseas agendar una nueva cita?';
    }

    // Buscar la cita a reprogramar (priorizando citaId o filtrado por servicio)
    let appt: Appointment | null = null;
    if (params?.citaId) {
      appt = await this.appointmentsRepo.findOne({
        where: { id: params.citaId, contactId: contact.id },
      });
    }

    if (!appt && (params?.servicio || params?.service)) {
      appt = await this.appointmentsRepo.findOne({
        where: {
          contactId: contact.id,
          status: AppointmentStatus.SCHEDULED,
          service: ILike(`%${(params.servicio || params.service).trim()}%`),
        },
        order: { startsAt: 'ASC' },
      });
    }

    if (!appt) {
      appt = await this.appointmentsRepo.findOne({
        where: {
          contactId: contact.id,
          status: AppointmentStatus.SCHEDULED,
        },
        order: { startsAt: 'ASC' },
      });
    }

    if (!appt) {
      appt = await this.appointmentsRepo.findOne({
        where: {
          contactId: contact.id,
          status: AppointmentStatus.PENDING_APPROVAL,
        },
        order: { startsAt: 'ASC' },
      });
    }

    if (!appt) {
      return 'No encuentro ninguna cita próxima activa para este número. ¿Quieres agendar una nueva?';
    }

    const rawNewIso =
      params?.nuevoInicioIso ||
      params?.nuevo_inicio_iso ||
      params?.inicioIso ||
      params?.startsAt ||
      params?.fechaHoraIso ||
      params?.iso;

    if (!rawNewIso) {
      return 'Falta la nueva fecha y hora. Consulta primero los huecos disponibles con consultar_huecos.';
    }

    let newStartsAt = parseISO(rawNewIso);
    if (!isValid(newStartsAt)) {
      newStartsAt = new Date(rawNewIso);
      if (!isValid(newStartsAt)) {
        return 'La nueva fecha facilitada no es válida. Consulta de nuevo los huecos libres con consultar_huecos.';
      }
    }

    // Validación y corrección de zona horaria para servicios oficiales (ej. Yoga, Meditación)
    const officialSvc = findOfficialService(appt.service);
    if (officialSvc?.category === 'recurring_schedule' && officialSvc.timetable) {
      let zoned = new TZDate(newStartsAt.getTime(), ctx.timezone);
      let dayOfWeek = zoned.getDay();
      let timeStr = format(zoned, 'HH:mm');
      let allowed = officialSvc.timetable[dayOfWeek] || [];
      if (!allowed.includes(timeStr)) {
        const rawTimeMatch = rawNewIso.match(/[T ](\d{1,2}:\d{2})/);
        if (rawTimeMatch) {
          const rawHm = rawTimeMatch[1].padStart(5, '0');
          if (allowed.includes(rawHm)) {
            const [rh, rm] = rawHm.split(':').map(Number);
            const correctedZoned = new TZDate(
              zoned.getFullYear(),
              zoned.getMonth(),
              zoned.getDate(),
              rh,
              rm,
              ctx.timezone,
            );
            newStartsAt = new Date(correctedZoned.getTime());
            zoned = correctedZoned;
            dayOfWeek = zoned.getDay();
            timeStr = format(zoned, 'HH:mm');
            allowed = officialSvc.timetable[dayOfWeek] || [];
          }
        }
      }
      if (!allowed.includes(timeStr)) {
        return `Ese horario no corresponde al calendario oficial de «${officialSvc.name}». Los turnos oficiales son: ${officialSvc.scheduleSummary}. Indícale amablemente estos turnos oficiales al cliente para que elija uno.`;
      }
    }

    if (officialSvc?.category === 'fixed_event' && officialSvc.eventDate) {
      return `«${officialSvc.name}» es un evento que se celebra exclusivamente el ${officialSvc.eventSpokenDate}. No se puede reprogramar a otra fecha.`;
    }

    // Control de cupo si se reprograma para otra semana (para modalidad de 1 clase vs 2 clases semanales)
    const isYoga = /yoga/i.test(appt.service);
    if (isYoga && contact.id) {
      const isTwoClasses = /2\s*clases|dos\s*clases/i.test(appt.service || contact.studentModality || '');
      const maxAllowedPerWeek = isTwoClasses ? 2 : 1;

      const destWeekStart = startOfWeek(newStartsAt, { weekStartsOn: 1 });
      const destWeekEnd = endOfWeek(newStartsAt, { weekStartsOn: 1 });

      const existingInDestWeek = await this.appointmentsRepo.find({
        where: {
          contactId: contact.id,
          status: In([AppointmentStatus.SCHEDULED, AppointmentStatus.PENDING_APPROVAL]),
          startsAt: Between(destWeekStart, destWeekEnd),
        },
      });

      const otherYogaInDestWeek = existingInDestWeek.filter(
        (a) => a.id !== appt!.id && /yoga/i.test(a.service),
      );

      if (otherYogaInDestWeek.length >= maxAllowedPerWeek) {
        return `En esa semana ya tienes ${otherYogaInDestWeek.length} clase(s) agendada(s). En tu modalidad no puedes tener más de ${maxAllowedPerWeek} clase(s) por semana.`;
      }
    }

    const durationMinutes = officialSvc?.durationMinutes || (appt.endsAt && appt.startsAt ? Math.round((appt.endsAt.getTime() - appt.startsAt.getTime()) / 60000) : 90) || 90;
    const newEndsAt = new Date(newStartsAt.getTime() + durationMinutes * 60000);

    const oldDateSpoken = this.formatSpokenDate(appt.startsAt, ctx.timezone);
    const spokenNew = this.formatSpokenDate(newStartsAt, ctx.timezone);

    try {
      await this.appointmentsService.update(appt.id, {
        startsAt: newStartsAt.toISOString(),
        endsAt: newEndsAt.toISOString(),
        notes: appt.notes ? `${appt.notes}\nReprogramada por voz de ${oldDateSpoken} a ${spokenNew}.` : `Reprogramada por voz de ${oldDateSpoken} a ${spokenNew}.`,
      });
    } catch (err: any) {
      const msg = err?.message || 'Error al reprogramar la cita en el sistema.';
      return `No se pudo completar la reprogramación: ${msg}`;
    }

    const providedEmail = normalizeSpokenEmail(params?.email || params?.correo || '');
    const latestContact = await this.contactsRepo.findOne({ where: { id: appt.contactId } });
    if (providedEmail && isValidEmail(providedEmail) && latestContact && (!latestContact.email || latestContact.emailerroneo === 'S')) {
      latestContact.email = providedEmail;
      latestContact.emailerroneo = 'N';
      if (latestContact.tags && latestContact.tags.includes('emailerroneo')) {
        latestContact.tags = latestContact.tags.filter((t) => t !== 'emailerroneo');
      }
      await this.contactsRepo.save(latestContact);
    }

    const isContactEmailValid = Boolean(
      latestContact?.email &&
      isValidEmail(latestContact.email) &&
      latestContact.emailerroneo !== 'S',
    );
    const targetEmail = (providedEmail && isValidEmail(providedEmail))
      ? providedEmail
      : (isContactEmailValid ? latestContact!.email : null);

    // Trigger Zadarma SMS confirmation for reschedule
    const customerPhone = contact.phone || ctx.callerNumber;
    if (customerPhone && this.zadarmaSms) {
      const reschedSmsMsg = `Centro Salvadora: Confirmamos el cambio de tu cita de ${appt.service}. Tu nuevo horario es el ${spokenNew}. ¡Te esperamos!`;
      this.vapiAccountRepo.findOne({ where: {} }).then((vapiAcc) => {
        if (vapiAcc?.zadarmaSmsEnabled === false) return;
        const callLookup = ctx.vapiCallId
          ? this.callsRepo.findOne({ where: { vapiCallId: ctx.vapiCallId } })
          : Promise.resolve(null);

        callLookup.then((callRow) => {
          this.zadarmaSms?.sendSms({
            number: customerPhone,
            message: reschedSmsMsg,
            sender: vapiAcc?.zadarmaSenderId || undefined,
            contactId: contact.id,
            callId: callRow?.id,
            appointmentId: appt.id,
          }).catch((smsErr) => {
            this.logger.error(`Error sending Zadarma SMS post-reschedule: ${smsErr?.message || smsErr}`);
          });
        }).catch((err) => {
          this.logger.debug(`Could not resolve call for SMS log: ${err?.message || err}`);
        });
      }).catch((err) => {
        this.logger.debug(`Could not read Zadarma SMS settings: ${err?.message || err}`);
      });
    }

    if (targetEmail) {
      try {
        await this.appointmentsService.sendAppointmentConfirmationNotification(
          appt.id,
          { email: true, whatsapp: false, sms: true },
          true,
        );
        this.logger.log(`[VAPI] Enviado email de reprogramación a ${targetEmail} para la cita ${appt.id}`);
      } catch (notifyErr: any) {
        this.logger.error(`[VAPI] Error enviando email de reprogramación: ${notifyErr?.message || notifyErr}`);
      }

      return `Cita cambiada: tu cita de ${appt.service} ha sido movida al ${spokenNew}. Cita reprogramada con éxito. El hueco anterior ha quedado liberado y el nuevo confirmado. Confírmaselo amablemente al cliente e indícale que le hemos enviado la confirmación actualizada a su correo (${targetEmail}) y por SMS. NUNCA le pidas su email ya que se ha tomado automáticamente de su ficha. Despídete con calidez.`;
    }

    return `Cita cambiada: tu cita de ${appt.service} ha sido movida al ${spokenNew}. Cita reprogramada con éxito. El hueco anterior ha quedado liberado y el nuevo confirmado. Te hemos enviado un SMS de confirmación. Como aún no tenemos registrado tu correo electrónico para enviarte también la confirmación por email, pregúntale amablemente al cliente: "¿Me dices tu correo electrónico para enviarte la confirmación? Por favor, dímelo letra por letra, por ejemplo: jota, i, g, o, m, e, z, arroba gmail punto com".`;
  }

  // ─── 5. ANULAR CITA ───
  private async toolAnularCita(params: any, ctx: ToolExecutionContext): Promise<string> {
    if (!ctx.callerNumber) {
      return 'No puedo localizar la cita sin el número de teléfono.';
    }

    const contact = await this.findContactByPhoneOrEmail(ctx.callerNumber);
    if (!contact) {
      return 'No consta ningún cliente con este número de teléfono.';
    }

    let appt: Appointment | null = null;
    if (params?.citaId) {
      appt = await this.appointmentsRepo.findOne({
        where: { id: params.citaId, contactId: contact.id },
      });
    }

    if (!appt && (params?.servicio || params?.service)) {
      appt = await this.appointmentsRepo.findOne({
        where: {
          contactId: contact.id,
          status: AppointmentStatus.SCHEDULED,
          service: ILike(`%${(params.servicio || params.service).trim()}%`),
        },
        order: { startsAt: 'ASC' },
      });
    }

    if (!appt) {
      appt = await this.appointmentsRepo.findOne({
        where: {
          contactId: contact.id,
          status: AppointmentStatus.SCHEDULED,
        },
        order: { startsAt: 'ASC' },
      });
    }

    if (!appt) {
      appt = await this.appointmentsRepo.findOne({
        where: {
          contactId: contact.id,
          status: AppointmentStatus.PENDING_APPROVAL,
        },
        order: { startsAt: 'ASC' },
      });
    }

    if (!appt) {
      return 'No tienes ninguna cita próxima pendiente de realizar.';
    }

    const rawMotivo = params?.motivo || params?.reason || params?.notas;
    const motivo = rawMotivo ? `Cancelada por teléfono: ${rawMotivo}` : 'Cancelada por el cliente por teléfono';
    await this.appointmentsService.cancel(appt.id, 'agent', motivo);

    const spokenDate = this.formatSpokenDate(appt.startsAt, ctx.timezone);
    const isYoga = /yoga/i.test(appt.service);
    const recoveryNotice = isYoga && contact.isStudent
      ? ' Como eres alumno del centro, recuerda que dispones de 3 meses para recuperar esta clase a partir de la próxima semana avisándonos con antelación.'
      : isYoga
      ? ' Si deseas reprogramarla para otro día u horario oficial, dímelo y te la agendo ahora mismo.'
      : '';

    // Trigger Zadarma SMS confirmation for cancellation
    const customerPhone = contact.phone || ctx.callerNumber;
    if (customerPhone && this.zadarmaSms) {
      const cancelSmsMsg = `Centro Salvadora: Confirmamos la cancelación de tu cita de ${appt.service} del ${spokenDate}.${recoveryNotice ? ' Recuerda que dispones de 3 meses para recuperar tu clase avisándonos con antelación.' : ''}`;
      this.vapiAccountRepo.findOne({ where: {} }).then((vapiAcc) => {
        if (vapiAcc?.zadarmaSmsEnabled === false) return;
        const callLookup = ctx.vapiCallId
          ? this.callsRepo.findOne({ where: { vapiCallId: ctx.vapiCallId } })
          : Promise.resolve(null);

        callLookup.then((callRow) => {
          this.zadarmaSms?.sendSms({
            number: customerPhone,
            message: cancelSmsMsg,
            sender: vapiAcc?.zadarmaSenderId || undefined,
            contactId: contact.id,
            callId: callRow?.id,
            appointmentId: appt.id,
          }).catch((smsErr) => {
            this.logger.error(`Error sending Zadarma SMS post-cancellation: ${smsErr?.message || smsErr}`);
          });
        }).catch((err) => {
          this.logger.debug(`Could not resolve call for SMS log: ${err?.message || err}`);
        });
      }).catch((err) => {
        this.logger.debug(`Could not read Zadarma SMS settings: ${err?.message || err}`);
      });
    }

    return `Tu cita de ${appt.service} del ${spokenDate} ha sido cancelada correctamente. El hueco queda liberado.${recoveryNotice} Confírmaselo amablemente al cliente y despídete con calidez.`;
  }

  // ─── ANULAR SUSCRIPCIÓN YOGA ───
  private async toolAnularSuscripcionYoga(params: any, ctx: ToolExecutionContext): Promise<string> {
    const contact = await this.findContactByPhoneOrEmail(ctx.callerNumber);
    if (!contact) {
      return 'Para anular tu suscripción de yoga necesito localizar tu ficha. ¿Podrías confirmarme tu nombre y apellidos o tu número de teléfono móvil?';
    }

    const rawMotivo = params?.motivo || params?.reason || 'Solicitud de baja de yoga por teléfono Vapi';
    try {
      await this.appointmentsService.cancelYogaSubscription(contact.id, rawMotivo, 'vapi_voice_agent');
      return `He tramitado la baja de tu suscripción de yoga terapéutico y cancelado tus próximas citas. Se te ha asignado la condición de exalumno en nuestro sistema, por lo que si en el futuro deseas reincorporarte, estaremos encantados de darte la bienvenida. ¿Hay alguna otra consulta en la que pueda ayudarte?`;
    } catch (err: any) {
      this.logger.error(`Error en toolAnularSuscripcionYoga: ${err?.message || err}`);
      return 'No he podido completar la anulación de la suscripción en este momento. He tomado nota de tu solicitud para que nuestro equipo se ponga en contacto contigo.';
    }
  }

  // ─── CAMBIAR SUSCRIPCIÓN YOGA ───
  private async toolCambiarSuscripcionYoga(params: any, ctx: ToolExecutionContext): Promise<string> {
    const contact = await this.findContactByPhoneOrEmail(ctx.callerNumber);
    if (!contact) {
      return 'Para cambiar tu suscripción de yoga necesito localizar tu ficha. ¿Podrías confirmarme tu nombre y apellidos o tu número de teléfono móvil?';
    }

    let rawSlots: Array<{ day: any; time: string }> = [];
    if (Array.isArray(params.slots) && params.slots.length > 0) {
      rawSlots = params.slots;
    } else {
      if (params.dia1 || params.hora1) {
        rawSlots.push({ day: params.dia1 || params.day1, time: params.hora1 || params.time1 });
      }
      if (params.dia2 || params.hora2) {
        rawSlots.push({ day: params.dia2 || params.day2, time: params.hora2 || params.time2 });
      }
    }

    if (rawSlots.length === 0) {
      return 'Para cambiar tu suscripción de yoga, indícame qué turnos prefieres. Los horarios oficiales son Martes a las 9:45, 11:15, 17:00, 18:30 y 20:00; Miércoles a las 20:15; y Jueves a las 9:45, 11:15, 16:00, 17:30 y 19:00. ¿Prefieres 1 clase o 2 clases a la semana?';
    }

    try {
      const res = await this.appointmentsService.changeYogaSubscription(
        contact.id,
        {
          schedule: rawSlots,
          modality: params.modalidad || params.modality,
          reason: params.motivo || 'Cambio de suscripción de yoga solicitado por teléfono Vapi',
        },
        'vapi_voice_agent',
      );
      const modDesc = res.modality === '2_clases_semanales' ? '2 clases semanales por 42 euros al mes' : '1 clase semanal por 25 euros al mes';
      return `He actualizado tu suscripción de yoga terapéutico a ${modDesc}. Tus próximas clases han quedado ajustadas a partir de hoy y recibirás la confirmación oficial. ¿Deseas consultar alguna otra cosa?`;
    } catch (err: any) {
      this.logger.error(`Error en toolCambiarSuscripcionYoga: ${err?.message || err}`);
      return `No he podido realizar el cambio de suscripción: ${err?.message || 'verifica los días y horas indicados'}. ¿Quieres que revise otro horario?`;
    }
  }

  // ─── 6. DATOS DEL NEGOCIO ───
  private async toolDatosDelNegocio(params: any, ctx: ToolExecutionContext): Promise<string> {
    const [settings] = await this.settingsRepo.find({ take: 1 });
    const [agent] = await this.agentConfigRepo.find({ take: 1 });
    const today = new Date().toISOString().slice(0, 10);
    const allServices = await this.servicesRepo.find({ where: { isActive: true } });
    const services = allServices.filter((s) => {
      if (s.fechaDesde && s.fechaDesde > today) return false;
      if (s.fechaHasta && s.fechaHasta < today) return false;
      return true;
    });

    const tema = (params.tema || '').toLowerCase();

    if (tema.includes('direc') || tema.includes('donde') || tema.includes('dónde') || tema.includes('ubicac')) {
      return `La dirección del centro es la informada en nuestros canales oficiales. Atendemos con cita previa.`;
    }

    if (tema.includes('horari') || tema.includes('abier') || tema.includes('cuándo') || tema.includes('cuando')) {
      return `Nuestro horario habitual es de lunes a viernes de 09:00 a 20:00 y sábados de 10:00 a 14:00.`;
    }

    if (tema.includes('precio') || tema.includes('tarifa') || tema.includes('cuesta') || tema.includes('servicio')) {
      const list = services.map((s) => `${s.name} (${s.price ? `${s.price}€` : 'consultar'})`).join(', ');
      return `Ofrecemos: ${list}. ¿Sobre cuál te gustaría reservar cita o recibir más detalles?`;
    }

    const businessName = settings?.businessName || agent?.businessName || 'Centro de Bienestar';
    return `${businessName}. Ofrecemos sesiones personalizadas, clases y consultas profesionales.`;
  }

  // ─── 7. REGISTRAR HANDOFF ───
  private async toolRegistrarHandoff(params: any, ctx: ToolExecutionContext): Promise<string> {
    const motivo = params.motivo || 'Solicitud de atención por una persona';
    const acc = await this.vapiAccountRepo.findOne({ where: {}, order: { createdAt: 'ASC' } });

    if (ctx.vapiCallId) {
      await this.callsRepo.update({ vapiCallId: ctx.vapiCallId }, { needsReview: true, notes: `Handoff: ${motivo}` });
    }

    let contactName: string | undefined;
    const contactPhone = ctx.callerNumber || undefined;
    let contactEmail: string | undefined;
    if (ctx.callerNumber) {
      const contact = await this.contactsRepo.findOne({ where: { phone: ctx.callerNumber } });
      if (contact) {
        contactName = contact.name;
        contactEmail = contact.email || undefined;
      }
    }

    if (this.humanNoticeService) {
      this.humanNoticeService
        .notifyHumanRequest({
          channel: 'vapi',
          customerName: contactName,
          customerPhone: contactPhone,
          customerEmail: contactEmail,
          reason: motivo,
        })
        .catch((err) =>
          this.logger.error(`Error notifying human request from VAPI: ${err.message}`),
        );
    }

    if (acc?.handoffNumber) {
      return `Anotado: «${motivo}». Avisa al cliente de que le vas a transferir la llamada con un compañero y transfiérele.`;
    }

    return `He anotado tu solicitud con el motivo: «${motivo}». En este momento los compañeros están ocupados, pero te devolverán la llamada lo antes posible hoy mismo.`;
  }

  // ─── 8. GUARDAR DATOS CONTACTO (EMAIL) ───
  private async toolGuardarDatosContacto(params: any, ctx: ToolExecutionContext): Promise<string> {
    const rawEmail = normalizeSpokenEmail(params?.email || params?.correo || '');
    if (!rawEmail) {
      return 'No se ha indicado ningún correo electrónico.';
    }

    const effectivePhone = ctx.callerNumber;
    let contact = await this.findContactByPhoneOrEmail(effectivePhone, rawEmail);

    if (!contact && ctx.vapiCallId) {
      const call = await this.callsRepo.findOne({ where: { vapiCallId: ctx.vapiCallId } });
      if (call?.contactId) {
        contact = await this.contactsRepo.findOne({ where: { id: call.contactId } });
      }
    }

    if (!contact) {
      contact = this.contactsRepo.create({
        name: params?.nombre || 'Alumno',
        phone: effectivePhone || `+34600${Math.floor(100000 + Math.random() * 900000)}`,
        email: rawEmail,
        source: 'agente_voz',
        status: ContactStatus.ACTIVE,
        emailerroneo: 'N',
      });
    } else {
      contact.email = rawEmail;
      contact.emailerroneo = 'N';
      if (contact.tags && contact.tags.includes('emailerroneo')) {
        contact.tags = contact.tags.filter((t) => t !== 'emailerroneo');
      }
      if (params?.nombre && (!contact.name || contact.name === 'Alumno' || contact.name === 'Cliente Telefónico')) {
        contact.name = params.nombre;
      }
    }

    await this.contactsRepo.save(contact);
    if (ctx.vapiCallId) {
      await this.callsRepo.update({ vapiCallId: ctx.vapiCallId }, { contactId: contact.id });
    }

    this.logger.log(`Saved email «${rawEmail}» for contact ${contact.id} (${contact.name}) via toolGuardarDatosContacto`);

    // Disparar inmediatamente el correo de confirmación para la cita recién creada o próxima
    let apptFoundForEmail: Appointment | null = null;
    try {
      apptFoundForEmail = await this.appointmentsRepo.findOne({
        where: [
          { contactId: contact.id, status: AppointmentStatus.SCHEDULED },
          { contactId: contact.id, status: AppointmentStatus.PENDING_APPROVAL },
        ],
        order: { createdAt: 'DESC' },
      });

      if (apptFoundForEmail) {
        await this.appointmentsService.sendAppointmentConfirmationNotification(apptFoundForEmail.id, {
          email: true,
          whatsapp: false,
        });
        this.logger.log(`[VAPI] Enviado email de confirmación a ${rawEmail} para la cita ${apptFoundForEmail.id} (${apptFoundForEmail.service}) tras guardar_datos_contacto`);
      }
    } catch (notifyErr: any) {
      this.logger.error(`[VAPI] Error enviando email de confirmación tras guardar datos contacto: ${notifyErr?.message || notifyErr}`);
    }

    if (apptFoundForEmail) {
      return `El correo «${rawEmail}» ha quedado registrado con éxito y se ha enviado la confirmación de la cita con los datos de acceso y la ubicación a su correo. Confírmaselo con amabilidad al cliente ("Te acabo de enviar un correo a tu dirección con todos los datos y la ubicación del centro") y despídete con calidez.`;
    }

    return `El correo «${rawEmail}» ha quedado registrado con éxito en tu ficha. Si el cliente estaba en proceso de reservar una cita o clase, procede a agendarla con 'reservar_cita'. En caso contrario, confírmaselo amablemente y pregúntale en qué más puedes ayudarle.`;
  }

  // ─── EVENT: END OF CALL REPORT ───
  private async handleEndOfCallReport(body: VapiWebhookMessage): Promise<void> {
    const raw = (body as any).message || body;
    const vapiCallId = raw.call?.id || raw.callId || (body as any).call?.id;
    if (!vapiCallId) return;

    const recordingUrl =
      raw.artifact?.recordingUrl ||
      raw.recordingUrl ||
      raw.call?.recordingUrl ||
      (typeof raw.artifact?.recording === 'string'
        ? raw.artifact?.recording
        : (raw.artifact?.recording as any)?.url) ||
      null;

    const summary =
      raw.analysis?.summary ||
      raw.summary ||
      raw.artifact?.summary ||
      raw.call?.analysis?.summary ||
      null;

    let transcript =
      raw.artifact?.transcript ||
      raw.transcript ||
      raw.call?.transcript ||
      null;

    const messages =
      raw.artifact?.messages ||
      raw.messages ||
      raw.call?.messages ||
      null;

    if (!transcript && Array.isArray(messages) && messages.length > 0) {
      transcript = messages
        .filter((m: any) => m.message || m.content)
        .map((m: any) => {
          const role =
            m.role === 'assistant' || m.role === 'bot'
              ? 'Asistente'
              : m.role === 'user' || m.role === 'customer'
              ? 'Cliente'
              : 'Herramienta';
          return `${role}: ${m.message || m.content}`;
        })
        .join('\n');
    }

    const rawCost =
      typeof raw.cost === 'number'
        ? raw.cost
        : typeof raw.call?.cost === 'number'
        ? raw.call?.cost
        : null;
    const costCents = rawCost !== null ? Math.round(rawCost * 100) : null;
    const endedReason = raw.endedReason || raw.call?.endedReason || null;

    const startedAt = raw.startedAt
      ? new Date(raw.startedAt)
      : raw.call?.startedAt
      ? new Date(raw.call.startedAt)
      : undefined;
    const endedAt = raw.endedAt
      ? new Date(raw.endedAt)
      : raw.call?.endedAt
      ? new Date(raw.call.endedAt)
      : new Date();

    let durationSeconds: number | null = null;
    if (typeof raw.durationSeconds === 'number') {
      durationSeconds = raw.durationSeconds;
    } else if (typeof raw.call?.duration === 'number') {
      durationSeconds = Math.round(raw.call.duration);
    } else if (startedAt && endedAt) {
      durationSeconds = Math.max(0, Math.round((endedAt.getTime() - startedAt.getTime()) / 1000));
    }

    let call = await this.callsRepo.findOne({ where: { vapiCallId } });
    if (!call) {
      const rawCustomer =
        raw.call?.customer?.number ||
        (body.message as any)?.call?.customer?.number;
      const fromNumber = rawCustomer ? normalizePhoneLoose(rawCustomer) : null;
      let contactId: string | null = null;
      if (fromNumber) {
        const contact = await this.findContactByPhoneOrEmail(fromNumber);
        if (contact) contactId = contact.id;
      }

      call = this.callsRepo.create({
        vapiCallId,
        direction: raw.call?.type === 'outboundPhoneCall' ? CallDirection.OUTBOUND : CallDirection.INBOUND,
        fromNumber,
        contactId,
        status: CallStatus.ENDED,
        startedAt: startedAt || new Date(),
        endedAt,
        durationSeconds,
        endedReason,
        summary,
        transcript,
        messages,
        recordingUrl,
        costCents,
      });
    } else {
      call.status = CallStatus.ENDED;
      if (startedAt) call.startedAt = startedAt;
      call.endedAt = endedAt;
      if (durationSeconds !== null) call.durationSeconds = durationSeconds;
      if (endedReason) call.endedReason = endedReason;
      if (summary) call.summary = summary;
      if (transcript) call.transcript = transcript;
      if (messages) call.messages = messages;
      if (recordingUrl) call.recordingUrl = recordingUrl;
      if (costCents !== null) call.costCents = costCents;
    }

    const saved = await this.callsRepo.save(call);

    // Backup safety net: Extract email from transcript or summary if contact has none
    if (saved.contactId) {
      try {
        const contact = await this.contactsRepo.findOne({ where: { id: saved.contactId } });
        if (contact && !contact.email) {
          const fullText = `${transcript || ''} ${summary || ''}`;
          const emailMatch = fullText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
          if (emailMatch) {
            contact.email = emailMatch[0].toLowerCase();
            await this.contactsRepo.save(contact);
            this.logger.log(`Auto-saved email ${contact.email} from transcript for contact ${contact.id}`);

            // Disparar confirmación si hay cita reciente (últimos 30 minutos)
            const recentAppt = await this.appointmentsRepo.findOne({
              where: [
                { contactId: contact.id, status: AppointmentStatus.SCHEDULED },
                { contactId: contact.id, status: AppointmentStatus.PENDING_APPROVAL },
              ],
              order: { createdAt: 'DESC' },
            });
            if (
              recentAppt &&
              recentAppt.createdAt &&
              Date.now() - new Date(recentAppt.createdAt).getTime() < 30 * 60 * 1000
            ) {
              await this.appointmentsService
                .sendAppointmentConfirmationNotification(recentAppt.id, {
                  email: true,
                  whatsapp: false,
                })
                .catch((err: any) => {
                  this.logger.error(`Error sending email confirmation from end-of-call report: ${err}`);
                });
            }
          }
        }
      } catch (err: any) {
        this.logger.debug(`Could not auto-extract email from transcript: ${err?.message || err}`);
      }
    }

    this.eventEmitter.emit('call.ended', saved);
    this.logger.log(`Call report saved for vapiCallId: ${vapiCallId}, duration: ${durationSeconds}s, cost: ${costCents}¢`);
  }

  // ─── EVENT: STATUS UPDATE ───
  private async handleStatusUpdate(body: VapiWebhookMessage): Promise<void> {
    const vapiCallId = body.call?.id || (body.message as any)?.call?.id;
    if (!vapiCallId) return;

    const status = body.status || (body.message as any)?.status;
    if (!status) return;

    let mappedStatus = CallStatus.IN_PROGRESS;
    if (status === 'queued') mappedStatus = CallStatus.QUEUED;
    else if (status === 'ringing') mappedStatus = CallStatus.RINGING;
    else if (status === 'in-progress') mappedStatus = CallStatus.IN_PROGRESS;
    else if (status === 'ended') mappedStatus = CallStatus.ENDED;
    else if (status === 'failed') mappedStatus = CallStatus.FAILED;

    await this.callsRepo.update({ vapiCallId }, { status: mappedStatus });
  }
}
