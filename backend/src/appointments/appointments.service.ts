import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Between, ILike, In, Not, MoreThanOrEqual } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Contact, ContactStatus } from '../common/entities/contact.entity';
import {
  Appointment,
  AppointmentStatus,
  PaymentStatus,
} from '../common/entities/appointment.entity';
import { Service } from '../common/entities/service.entity';
import { EventEdition, EventEditionStatus } from '../common/entities/event-edition.entity';
import { VapiAccount } from '../common/entities/vapi-account.entity';
import { AppSettings } from '../common/entities/app-settings.entity';
import { MAINTENANCE_MESSAGE, BLOCKED_USER_MESSAGE } from '../common/system-messages';
import { CalcomService } from '../calcom/calcom.service';
import { ZadarmaSmsService } from '../sms/zadarma-sms.service';
import { parseWeeklyScheduleFromText } from '../services/schedule-parser';
import { TZDate } from '@date-fns/tz';
import {
  format,
  startOfWeek,
  endOfWeek,
  subMonths,
  addDays,
  startOfMonth,
  endOfMonth,
  subWeeks,
  addWeeks,
  startOfDay,
  endOfDay,
} from 'date-fns';
import { Cron } from '@nestjs/schedule';
import { businessDayWindow } from './business-day';
import { computeFreeSlots, TimeSlot } from './availability';
import { parseFlexibleStartsAt } from '../common/time';
import { normalizePhoneLoose } from '../common/phone';
import { WorkingHourSlot } from '../common/entities/agent-config.entity';
import {
  CreateAppointmentDto,
  UpdateAppointmentDto,
  RunAiAnalysisDto,
  RejectAppointmentDto,
  UpdateAppointmentPaymentDto,
  QueryAppointmentPaymentsDto,
  QueryAppointmentsExportDto,
} from './dto/appointment.dto';
import {
  generateAppointmentsCsv,
  generateAppointmentsXlsx,
  generateAppointmentsPdf,
  generateAppointmentsZip,
  cleanSafeFilename,
  formatDateMadrid,
  formatAppointmentStatus,
  formatModality,
  formatPaymentStatus,
  formatPaymentMethod,
} from './appointments-export.generator';

import { generateDoctorReportPdfBuffer } from './pdf-report.generator';
import { AnalizaIaService, AiAnalysisResponse } from './analiza-ia.service';
import { EmailService } from '../email/email.service';
import { YCloudClient } from '../whatsapp/ycloud-client.service';
import { WhatsappGatewayService } from '../whatsapp/whatsapp-gateway.service';
import { TelegramService } from '../telegram/telegram.service';
import { AgentsConfigService } from '../agents/agents-config.service';
import { MessagesService } from '../conversations/messages.service';
import { Conversation } from '../common/entities/conversation.entity';
import {
  MessageChannel,
  MessageDirection,
  MessageStatus,
} from '../common/entities/message.entity';
import * as crypto from 'crypto';

/**
 * Returns an anonymized virtual meeting URL suitable for SMS and privacy.
 * Strips out sensitive diagnosis/service names and parentheses.
 */
export function getAnonymizedMeetingUrl(rawUrl?: string | null): string {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    const uid = crypto.randomBytes(6).toString('hex');
    return `https://app.cal.com/video/v-${uid}`;
  }
  let trimmed = rawUrl.trim();
  if (trimmed.includes('meet.jit.si')) {
    const parts = trimmed.split('/');
    const last = parts[parts.length - 1];
    return `https://app.cal.com/video/${last}`;
  }
  if (/\(|\)/.test(trimmed)) {
    trimmed = trimmed.replace(/[()]/g, '');
  }
  return trimmed;
}

export const OFFICIAL_YOGA_SLOTS_MAP: Record<number, string[]> = {
  2: ['09:45', '11:15', '17:00', '18:30', '20:00'], // Martes
  3: ['20:15'],                                     // Miércoles
  4: ['09:45', '11:15', '16:00', '16:30', '17:30', '19:00'], // Jueves
};

export function getSpanishDayName(day: number): string {
  switch (day) {
    case 1:
      return 'Lunes';
    case 2:
      return 'Martes';
    case 3:
      return 'Miércoles';
    case 4:
      return 'Jueves';
    case 5:
      return 'Viernes';
    case 6:
      return 'Sábado';
    case 0:
      return 'Domingo';
    default:
      return `Día ${day}`;
  }
}

// Advisory-lock key that serializes all booking writes (single bookable
// resource). Arbitrary constant; when multi-resource lands, key it per resource.
const BOOKING_LOCK_KEY = 528_491;

export const HATHA_YOGA_TIMETABLE: Record<number, string[]> = {
  2: ['09:45', '11:15', '17:00', '18:30', '20:00'],
  3: ['20:15'],
  4: ['09:45', '11:15', '16:00', '17:30', '19:00'],
};

export const MEDITACION_TIMETABLE: Record<number, string[]> = {
  2: ['09:15'],
  4: ['09:15'],
};

@Injectable()
export class AppointmentsService implements OnModuleInit {
  private readonly logger = new Logger(AppointmentsService.name);
  private readonly recentDispatches = new Map<string, number>();
  constructor(
    @InjectRepository(Appointment)
    private readonly appointmentsRepo: Repository<Appointment>,
    @InjectRepository(Service)
    private readonly servicesRepo: Repository<Service>,
    @InjectRepository(Contact)
    private readonly contactsRepo: Repository<Contact>,
    @InjectRepository(Conversation)
    private readonly conversationsRepo: Repository<Conversation>,
    private readonly calcomService: CalcomService,
    private readonly eventEmitter: EventEmitter2,
    private readonly analizaIaService: AnalizaIaService,
    private readonly emailService: EmailService,
    private readonly ycloudClient: YCloudClient,
    private readonly agentsConfigService: AgentsConfigService,
    private readonly messagesService: MessagesService,
    @InjectRepository(AppSettings)
    private readonly settingsRepo: Repository<AppSettings>,
    private readonly zadarmaSms: ZadarmaSmsService,
    @Optional()
    @InjectRepository(EventEdition)
    private readonly eventEditionsRepo?: Repository<EventEdition>,
    @Optional()
    private readonly whatsappGateway?: WhatsappGatewayService,
    @Optional()
    private readonly telegramService?: TelegramService,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.appointmentsRepo.query(`
        ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "paymentMethod" character varying;
        ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "paidAmount" numeric(10,2);
        ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "paymentNotes" text;
        ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "paymentRecordedBy" character varying;
        ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "paidAt" timestamptz;
        ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "isFirstClass" boolean DEFAULT false;
        ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "isRecovery" boolean DEFAULT false;
        ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "recoveredFromAppointmentId" character varying;
        ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "editionId" uuid;
        ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "isProvisional" boolean DEFAULT false;
      `);
      this.logger.log('Payment schema, isFirstClass, and isRecovery columns verified on appointments table.');
    } catch (err) {
      this.logger.warn(`Could not run payment schema migration on appointments table: ${err}`);
    }
  }

  async findAll(
    from?: string,
    to?: string,
    filters?: {
      serviceId?: string;
      calendarId?: string;
      status?: AppointmentStatus;
      managerId?: string;
    },
  ): Promise<Appointment[]> {
    const qb = this.appointmentsRepo
      .createQueryBuilder('a')
      .leftJoinAndSelect('a.contact', 'contact')
      .orderBy('a.startsAt', 'ASC');

    if (from && to) {
      qb.andWhere('a.startsAt BETWEEN :from AND :to', {
        from: new Date(from),
        to: new Date(to),
      });
    }

    if (filters?.serviceId) {
      qb.andWhere('a.serviceId = :serviceId', { serviceId: filters.serviceId });
    }

    if (filters?.calendarId) {
      qb.andWhere('a.calendarId = :calendarId', { calendarId: filters.calendarId });
    }

    if (filters?.status) {
      qb.andWhere('a.status = :status', { status: filters.status });
    }

    if (filters?.managerId) {
      const managedServices = await this.servicesRepo.find({
        where: { managerId: filters.managerId },
      });
      const managedServiceIds = managedServices.map((s) => s.id);
      const managedCalendarIds = managedServices.map((s) => s.calendarId);
      const managedNames = managedServices.map((s) => s.name);

      if (managedServiceIds.length > 0) {
        qb.andWhere(
          '(a.serviceId IN (:...managedServiceIds) OR a.calendarId IN (:...managedCalendarIds) OR a.service IN (:...managedNames))',
          { managedServiceIds, managedCalendarIds, managedNames },
        );
      } else {
        qb.andWhere('1 = 0');
      }
    }

    return qb.getMany();
  }

  async findOne(id: string): Promise<Appointment> {
    const appt = await this.appointmentsRepo.findOne({
      where: { id },
      relations: ['contact'],
    });
    if (!appt) throw new NotFoundException(`Appointment ${id} not found`);
    return appt;
  }

  async create(
    dto: CreateAppointmentDto,
    options?: { skipWhatsappNotification?: boolean },
  ): Promise<Appointment> {
    // 0. Maintenance Mode Check
    const [settings] = await this.settingsRepo.find({ take: 1 }).catch(() => []);
    if (settings?.serviciosEnMantenimiento === 'S') {
      throw new BadRequestException(MAINTENANCE_MESSAGE);
    }

    // 0.1 Blocked Contact Check
    if (dto.contactId) {
      const contact = await this.contactsRepo.findOne({ where: { id: dto.contactId } });
      if (contact?.bloqueado === 'S') {
        throw new BadRequestException(BLOCKED_USER_MESSAGE);
      }
      if (contact?.emailerroneo === 'S') {
        if (contact.email === 'cargainicial' || !contact.email || !contact.email.includes('@')) {
          contact.emailerroneo = 'N';
          if (contact.tags && contact.tags.includes('emailerroneo')) {
            contact.tags = contact.tags.filter((t) => t !== 'emailerroneo');
          }
          await this.contactsRepo.save(contact).catch(() => {});
        } else {
          throw new BadRequestException(
            'El contacto tiene una incidencia registrada en su dirección de correo electrónico (emailerroneo=S). Debe verificar su correo mediante el código de 7 minutos antes de formalizar una reserva.',
          );
        }
      }
    }

    if (dto.replacesAppointmentId) {
      const toCancel = await this.appointmentsRepo.findOne({
        where: { id: dto.replacesAppointmentId },
      });
      if (toCancel && toCancel.status !== AppointmentStatus.CANCELLED) {
        toCancel.status = AppointmentStatus.CANCELLED;
        toCancel.cancelledAt = new Date();
        toCancel.cancelledBy = 'agent';
        toCancel.cancellationReason = 'Reprogramada al nuevo horario';
        await this.appointmentsRepo.save(toCancel);
        if (toCancel.calBookingUid) {
          this.calcomService
            .cancelBooking(toCancel.calBookingUid, toCancel.cancellationReason)
            .catch(() => null);
        }
      }
    }

    let startsAt = new Date(parseFlexibleStartsAt(dto.startsAt));
    let endsAt = dto.endsAt ? new Date(parseFlexibleStartsAt(dto.endsAt)) : startsAt;
    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let serviceEntity: Service | null = null;
    if (dto.serviceId && UUID_REGEX.test(dto.serviceId)) {
      serviceEntity = await this.servicesRepo
        .findOne({
          where: { id: dto.serviceId },
          relations: ['manager'],
        })
        .catch(() => null);
    }
    if (!serviceEntity && dto.service) {
      serviceEntity = await this.servicesRepo
        .findOne({
          where: { name: dto.service },
          relations: ['manager'],
        })
        .catch(() => null);
      if (!serviceEntity) {
        serviceEntity = await this.servicesRepo
          .findOne({
            where: { name: ILike(`%${dto.service}%`) },
            relations: ['manager'],
          })
          .catch(() => null);
      }
    }

    if (serviceEntity) {
      if ((serviceEntity as any).isActive === false) {
        throw new BadRequestException(
          `El servicio "${serviceEntity.name}" no está activo actualmente y no admite reservas.`,
        );
      }
      const targetDateYmd = format(new TZDate(startsAt.getTime(), 'Europe/Madrid'), 'yyyy-MM-dd');
      const from = serviceEntity.fechaDesde || '2000-01-01';
      const until = serviceEntity.fechaHasta || '2099-12-31';
      if (serviceEntity.sinfechadefinitiva !== 'S' && (targetDateYmd < from || targetDateYmd > until)) {
        throw new BadRequestException(
          `El servicio "${serviceEntity.name}" solo está disponible entre ${from} y ${until}. No es posible reservar para el día ${targetDateYmd}.`,
        );
      }
      if (!dto.endsAt || endsAt <= startsAt) {
        endsAt = new Date(startsAt.getTime() + serviceEntity.durationMinutes * 60000);
      }
    }

    this.assertValidWindow(startsAt, endsAt, { mustBeFuture: true });

    const cleanServiceName = (dto.service || serviceEntity?.name || '').toLowerCase().trim();

    // Load contact info upfront
    const contact = dto.contactId
      ? await this.contactsRepo.findOne({ where: { id: dto.contactId } })
      : null;

    const isYoga = /hatha.*yoga|yoga.*terap/i.test(cleanServiceName);
    let isFirstClass = dto.isFirstClass ?? false;
    let computedPrice = dto.price !== undefined ? dto.price : (serviceEntity?.price ?? null);
    let computedPaymentStatus = PaymentStatus.UNPAID;
    let additionalNotes = '';

    // 2. Strict validation: Hatha Yoga Terapéutico
    if (isYoga && !dto.allowCustomSchedule) {
      const HATHA_YOGA_TIMETABLE: Record<number, string[]> = {
        2: ['09:45', '11:15', '17:00', '18:30', '20:00'],
        3: ['20:15'],
        4: ['09:45', '11:15', '16:00', '17:30', '19:00'],
      };
      const effectiveTimetable = HATHA_YOGA_TIMETABLE;
      let zoned = new TZDate(startsAt.getTime(), 'Europe/Madrid');
      let dayOfWeek = zoned.getDay();
      let timeStr = format(zoned, 'HH:mm');
      let allowed = effectiveTimetable[dayOfWeek] || [];
      if (!allowed.includes(timeStr)) {
        // Fallback: the agent/client passed local time with a 'Z' suffix (e.g. 19:00:00.000Z when 19:00 local was meant)
        const rawTimeMatch = dto.startsAt?.match(/[T ](\d{1,2}:\d{2})/);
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
              'Europe/Madrid',
            );
            startsAt = new Date(correctedZoned.getTime());
            endsAt = new Date(startsAt.getTime() + (serviceEntity?.durationMinutes || 90) * 60000);
            zoned = correctedZoned;
            dayOfWeek = zoned.getDay();
            timeStr = format(zoned, 'HH:mm');
            allowed = effectiveTimetable[dayOfWeek] || [];
          }
        }
      }
      if (!allowed.includes(timeStr)) {
        const scheduleDisplay =
          serviceEntity?.scheduleText ||
          'Martes (9:45, 11:15, 17:00, 18:30, 20:00), Miércoles (20:15) y Jueves (9:45, 11:15, 16:00, 17:30, 19:00)';
        throw new BadRequestException(
          `Ese horario no corresponde a los turnos oficiales de ${cleanServiceName} (${scheduleDisplay}).`,
        );
      }

      if (dto.contactId) {
        const isTwoClasses = /2\s*clases|dos\s*clases/i.test(cleanServiceName);
        const isStudent = Boolean(contact?.isStudent);
        let maxAllowed = isTwoClasses ? 2 : 1;

        if (isStudent) {
          if (contact?.studentModality === '2_clases_semanales') {
            maxAllowed = 2;
          } else if (contact?.studentModality === '1_clase_semanal') {
            maxAllowed = 1;
          }
          isFirstClass = false;
          computedPrice = '0.00';
          computedPaymentStatus = PaymentStatus.EXEMPT;
          additionalNotes = `Cuota mensual de alumno (${maxAllowed === 1 ? '1 clase semanal - 25€/mes' : '2 clases semanales - 42€/mes'})`;
        } else {
          // Check if contact has prior yoga appointments
          const priorYogaAppts = await this.appointmentsRepo.find({
            where: {
              contactId: dto.contactId,
              status: In([AppointmentStatus.SCHEDULED, AppointmentStatus.PENDING_APPROVAL, AppointmentStatus.COMPLETED]),
            },
          });
          const hasPriorYoga = priorYogaAppts.some((a) => /yoga/i.test(a.service));
          if (!hasPriorYoga) {
            isFirstClass = true;
            computedPrice = dto.price !== undefined ? dto.price : '0.00';
            computedPaymentStatus = PaymentStatus.EXEMPT;
            additionalNotes = 'Primera clase de prueba (gratuita / regalo del centro).';
          } else {
            isFirstClass = false;
            const singlePrice = dto.price !== undefined ? String(dto.price) : '10.00';
            computedPrice = singlePrice;
            computedPaymentStatus = PaymentStatus.UNPAID;
            additionalNotes = 'Clase suelta esporádica (10,00 €).';
          }
        }

        const weekStart = startOfWeek(startsAt, { weekStartsOn: 1 });
        const weekEnd = endOfWeek(startsAt, { weekStartsOn: 1 });
        const existingThisWeek = await this.appointmentsRepo.find({
          where: {
            contactId: dto.contactId,
            status: In([AppointmentStatus.SCHEDULED, AppointmentStatus.PENDING_APPROVAL]),
            startsAt: Between(weekStart, weekEnd),
          },
        });
        const hathaExisting = existingThisWeek.filter((a) => {
          if (!/yoga/i.test(a.service)) return false;
          const z = new TZDate(new Date(a.startsAt).getTime(), 'Europe/Madrid');
          return effectiveTimetable[z.getDay()]?.includes(format(z, 'HH:mm'));
        });

        if (isStudent && maxAllowed === 2 && hathaExisting.length > 0 && dto.price === undefined) {
          computedPrice = '0.00';
          computedPaymentStatus = PaymentStatus.EXEMPT;
          additionalNotes = 'Segunda clase semanal incluida en cuota 2 clases (42€/mes)';
        }

        const isRecovery = Boolean(dto.isRecovery);
        if (isRecovery) {
          // Verify student has available recoverable yoga classes
          if (!isStudent) {
            throw new BadRequestException('Solo los alumnos matriculados pueden disfrutar de clases de recuperación.');
          }
          const recoverable = await this.getAvailableYogaRecoveries(dto.contactId, startsAt);
          if (recoverable.availableCount <= 0) {
            throw new BadRequestException(
              'No tienes clases de recuperación pendientes o han caducado (plazo máximo de 3 meses a partir de la semana siguiente a la clase perdida).',
            );
          }
          // Mark recovery link
          computedPrice = '0.00';
          computedPaymentStatus = PaymentStatus.EXEMPT;
          additionalNotes = `Clase de recuperación de yoga (válida por 3 meses). ${additionalNotes}`.trim();
        } else if (hathaExisting.length >= maxAllowed) {
          // If already at weekly max, check if contact has pending recoveries to suggest
          const recoverable = isStudent ? await this.getAvailableYogaRecoveries(dto.contactId, startsAt) : { availableCount: 0 };
          const recoverySuggestion =
            recoverable.availableCount > 0
              ? ` Tienes ${recoverable.availableCount} clase(s) pendiente(s) de recuperar que puedes agendar indicando 'recuperación'.`
              : '';
          throw new BadRequestException(
            maxAllowed === 1
              ? `Ya tienes una clase de Hatha Yoga agendada para esa semana en la modalidad de 1 clase semanal.${recoverySuggestion}`
              : `Ya tienes 2 clases de Hatha Yoga agendadas para esa semana en la modalidad de 2 clases semanales.${recoverySuggestion}`,
          );
        }
      }
    }

    const isMeditacion =
      /meditaci/i.test(cleanServiceName) && !/gong|sonor/i.test(cleanServiceName);
    if (isMeditacion && !dto.allowCustomSchedule) {
      const fallbackTimetable: Record<number, string[]> = {
        2: ['09:15'],
        4: ['09:15'],
      };
      const hasCustomSchedule =
        serviceEntity?.weeklySchedule && Object.keys(serviceEntity.weeklySchedule).length > 0;
      const effectiveTimetable = hasCustomSchedule
        ? serviceEntity.weeklySchedule
        : fallbackTimetable;
      let zoned = new TZDate(startsAt.getTime(), 'Europe/Madrid');
      let dayOfWeek = zoned.getDay();
      let timeStr = format(zoned, 'HH:mm');
      let allowed = effectiveTimetable[dayOfWeek] || [];
      if (!allowed.includes(timeStr)) {
        const rawTimeMatch = dto.startsAt?.match(/[T ](\d{1,2}:\d{2})/);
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
              'Europe/Madrid',
            );
            startsAt = new Date(correctedZoned.getTime());
            endsAt = new Date(startsAt.getTime() + (serviceEntity?.durationMinutes || 30) * 60000);
            zoned = correctedZoned;
            dayOfWeek = zoned.getDay();
            timeStr = format(zoned, 'HH:mm');
            allowed = effectiveTimetable[dayOfWeek] || [];
          }
        }
      }
      if (!allowed.includes(timeStr)) {
        const scheduleDisplay =
          serviceEntity?.scheduleText || 'Martes y Jueves de 09:15 a 09:45';
        throw new BadRequestException(
          `Ese horario no corresponde a los turnos oficiales de Meditaciones Guiadas (${scheduleDisplay}).`,
        );
      }

      if (dto.contactId) {
        const isStudent = Boolean(contact?.isStudent);
        if (isStudent) {
          computedPrice = '0.00';
          computedPaymentStatus = PaymentStatus.EXEMPT;
          additionalNotes = 'Meditación guiada (gratuita para alumnos del centro de yoga).';
        } else {
          const medPrice = serviceEntity?.price || '3.00';
          computedPrice = dto.price !== undefined ? dto.price : medPrice;
          computedPaymentStatus = PaymentStatus.UNPAID;
          additionalNotes = `Meditación guiada sesión suelta (${medPrice} €) o abono mensual.`;
        }
      }
    }

    const calendarId = dto.calendarId || serviceEntity?.calendarId || 'default';
    const serviceName = dto.service || serviceEntity?.name || 'General';
    const cleanSvcLower = (serviceName || cleanServiceName || '').toLowerCase();
    const isGestalt = /gestalt/i.test(cleanSvcLower);

    if (isGestalt && !dto.allowCustomSchedule) {
      let zoned = new TZDate(startsAt.getTime(), 'Europe/Madrid');
      let dayOfWeek = zoned.getDay();
      if (dayOfWeek !== 1 && dayOfWeek !== 3) {
        const rawTimeMatch = dto.startsAt?.match(/[T ](\d{1,2}:\d{2})/);
        if (rawTimeMatch) {
          const rawHm = rawTimeMatch[1].padStart(5, '0');
          const [rh, rm] = rawHm.split(':').map(Number);
          const correctedZoned = new TZDate(
            zoned.getFullYear(),
            zoned.getMonth(),
            zoned.getDate(),
            rh,
            rm,
            'Europe/Madrid',
          );
          if (correctedZoned.getDay() === 1 || correctedZoned.getDay() === 3) {
            startsAt = new Date(correctedZoned.getTime());
            endsAt = new Date(startsAt.getTime() + (serviceEntity?.durationMinutes || 60) * 60000);
            zoned = correctedZoned;
            dayOfWeek = zoned.getDay();
          }
        }
      }
      if (dayOfWeek !== 1 && dayOfWeek !== 3) {
        throw new BadRequestException(
          'Las sesiones de Terapia Gestalt solo se realizan los lunes y algún miércoles previa coordinación y aprobación de la terapeuta (Salvadora Conesa Martinez).',
        );
      }
    }

    const serviceId =
      serviceEntity?.id ?? (dto.serviceId && UUID_REGEX.test(dto.serviceId) ? dto.serviceId : null);
    const price =
      serviceEntity?.sinpreciodefinitivo === 'S'
        ? '0.00'
        : dto.price !== undefined
        ? dto.price
        : isYoga || isMeditacion
        ? computedPrice
        : serviceEntity?.price ?? null;
    const defaultStatus = (serviceEntity?.requiresApproval || isGestalt)
      ? AppointmentStatus.PENDING_APPROVAL
      : AppointmentStatus.SCHEDULED;
    // Terapia Gestalt SIEMPRE requiere aprobación de la terapeuta, sea presencial u online
    const status = isGestalt ? AppointmentStatus.PENDING_APPROVAL : (dto.status ?? defaultStatus);

    // Resolve modality (in_person, phone, virtual)
    const allowed = serviceEntity?.allowedModalities?.length
      ? serviceEntity.allowedModalities
      : ['in_person'];
    const allowsVirtual = allowed.includes('virtual') || isGestalt;

    const notesLower = (dto.notes || '').toLowerCase();
    const reasonLower = (dto.reason || '').toLowerCase();
    const isVirtualExplicit =
      allowsVirtual &&
      (dto.modality === 'virtual' ||
        dto.modality === 'online' ||
        /online|virtual|videollamada/i.test(dto.modality || '') ||
        /online|virtual|videollamada/i.test(notesLower) ||
        /online|virtual|videollamada/i.test(reasonLower));

    let modality = isVirtualExplicit
      ? 'virtual'
      : (dto.modality && allowed.includes(dto.modality) ? dto.modality : (allowed[0] || 'in_person'));

    if (!allowsVirtual) {
      modality = 'in_person';
    }

    const reason = dto.reason || null;
    const finalNotes = additionalNotes
      ? (dto.notes ? `${dto.notes} | ${additionalNotes}` : additionalNotes)
      : (dto.notes || null);
    let calBookingId: string | null = null;
    let calBookingUid: string | null = null;
    let calMeetingUrl: string | null = allowsVirtual ? (dto.calMeetingUrl || null) : null;
    let calStatus: string | null = null;

    // Sincronización automática con Cal.com para citas virtuales:
    // Se ejecuta ÚNICAMENTE si la cita queda confirmada inmediatamente (SCHEDULED).
    // Si la cita requiere aprobación previa (PENDING_APPROVAL, como Terapia Gestalt), Cal.com NO debe llamarse aquí,
    // sino únicamente cuando la terapeuta/responsable la acepte (en accept()).
    if (modality === 'virtual' && contact && !calMeetingUrl && status === AppointmentStatus.SCHEDULED) {
      try {
        const calResult = await this.calcomService.createBooking({
          startsAt,
          endsAt,
          serviceName,
          contact: {
            name: contact.name,
            phone: contact.phone,
            email: contact.email,
          },
          managerEmail: serviceEntity?.manager?.email || null,
          managerName: serviceEntity?.manager?.name || null,
          reason,
          eventTypeId: serviceEntity?.calEventTypeId,
        });

        calBookingId = calResult.bookingId;
        calBookingUid = calResult.bookingUid;
        calMeetingUrl = calResult.meetingUrl;
        calStatus = calResult.status;
      } catch (err: any) {
        // Log but don't fail appointment creation
        console.error('Cal.com booking creation error:', err);
      }
    }

    // Check if the contact already has an existing pending_approval appointment for this service/calendar
    // (e.g. they are rescheduling or agreeing to an alternative time)
    let existingPending: Appointment | null = null;
    if (dto.contactId) {
      existingPending = await this.appointmentsRepo.findOne({
        where: [
          {
            contactId: dto.contactId,
            status: AppointmentStatus.PENDING_APPROVAL,
            serviceId: serviceId || undefined,
          },
          {
            contactId: dto.contactId,
            status: AppointmentStatus.PENDING_APPROVAL,
            calendarId,
          },
          {
            contactId: dto.contactId,
            status: AppointmentStatus.PENDING_APPROVAL,
          },
        ],
        order: { createdAt: 'DESC' },
      });
    }

    // Serialize the "is the slot free? then book it" sequence so two concurrent
    // requests can't both claim the same slot.
    const saved = await this.appointmentsRepo.manager.transaction(
      async (manager) => {
        await manager.query('SELECT pg_advisory_xact_lock($1)', [
          BOOKING_LOCK_KEY,
        ]);
        const repo = manager.getRepository(Appointment);
        const excludeId = existingPending?.id;
        await this.checkOverlap(repo, startsAt, endsAt, excludeId, calendarId, serviceId, serviceName, dto.contactId);

        if (existingPending) {
          existingPending.startsAt = startsAt;
          existingPending.endsAt = endsAt;
          existingPending.service = serviceName;
          existingPending.serviceId = serviceId;
          existingPending.calendarId = calendarId;
          existingPending.price = price;
          existingPending.modality = modality;
          if (modality !== 'virtual') {
            existingPending.calMeetingUrl = null;
            existingPending.calBookingUid = null;
            existingPending.calBookingId = null;
            existingPending.calStatus = null;
          }
          existingPending.isFirstClass = isFirstClass;
          existingPending.isRecovery = dto.isRecovery ?? existingPending.isRecovery ?? false;
          existingPending.recoveredFromAppointmentId = dto.recoveredFromAppointmentId ?? existingPending.recoveredFromAppointmentId;
          existingPending.notes = finalNotes || existingPending.notes;
          existingPending.reason = reason || existingPending.reason;
          existingPending.status = status;
          return repo.save(existingPending);
        }

        const appt = repo.create({
          ...dto,
          service: serviceName,
          serviceId,
          calendarId,
          price,
          status,
          startsAt,
          endsAt,
          modality,
          reason,
          notes: finalNotes,
          isFirstClass,
          isRecovery: dto.isRecovery ?? false,
          recoveredFromAppointmentId: dto.recoveredFromAppointmentId ?? null,
          paymentStatus:
            dto.paymentStatus !== undefined
              ? dto.paymentStatus
              : (isYoga || isMeditacion) && (contact?.isStudent || isFirstClass)
              ? computedPaymentStatus
              : (dto.paymentStatus ?? PaymentStatus.UNPAID),
          calBookingId,
          calBookingUid,
          calMeetingUrl,
          calStatus,
          responseDocument: (dto.responseDocument as any) || null,
        });
        return repo.save(appt);
      },
    );

    const withContact = await this.findOne(saved.id);
    this.eventEmitter.emit('appointment.created', withContact);

    const managerName = serviceEntity?.manager?.name || 'Centro de Yoga Salvadora Conesa';
    const channelOverrides = options?.skipWhatsappNotification ? { whatsapp: false } : undefined;
    if (saved.status === AppointmentStatus.SCHEDULED) {
      await this.notifyStudentDecision(withContact, 'accepted', managerName, undefined, undefined, false, channelOverrides).catch((err) => {
        this.logger.error(`Error notifying student on accepted appointment: ${err}`);
      });
    } else if (saved.status === AppointmentStatus.PENDING_APPROVAL) {
      await this.notifyStudentDecision(withContact, 'pending_approval', managerName, undefined, undefined, false, channelOverrides).catch((err) => {
        this.logger.error(`Error notifying student on pending_approval appointment: ${err}`);
      });
      await this.notifyTherapistPendingApproval(withContact, serviceEntity).catch((err) => {
        this.logger.error(`Error notifying therapist on pending_approval appointment: ${err}`);
      });
    }

    return withContact;
  }

  async update(id: string, dto: UpdateAppointmentDto): Promise<Appointment> {
    const appt = await this.findOne(id);

    let newStart = dto.startsAt ? new Date(parseFlexibleStartsAt(dto.startsAt)) : appt.startsAt;
    let newEnd = dto.endsAt ? new Date(parseFlexibleStartsAt(dto.endsAt)) : appt.endsAt;
    const timeChanged = Boolean(dto.startsAt || dto.endsAt);

    if (timeChanged) {
      const targetServiceName = dto.service || appt.service || '';
      const isYoga = /hatha.*yoga|yoga.*terap/i.test(targetServiceName);
      const isMeditacion =
        /meditaci/i.test(targetServiceName) && !/gong|sonor/i.test(targetServiceName);
      const isGestalt = /gestalt/i.test(targetServiceName);

      let targetServiceEntity: Service | null = null;
      if (appt.serviceId) {
        targetServiceEntity = await this.servicesRepo
          .findOne({ where: { id: appt.serviceId } })
          .catch(() => null);
      }
      if (!targetServiceEntity && targetServiceName) {
        targetServiceEntity = await this.servicesRepo
          .findOne({ where: { name: targetServiceName } })
          .catch(() => null);
      }

      if (isYoga && !dto.allowCustomSchedule) {
        let zoned = new TZDate(newStart.getTime(), 'Europe/Madrid');
        let dayOfWeek = zoned.getDay();
        let timeStr = format(zoned, 'HH:mm');
        let allowed = HATHA_YOGA_TIMETABLE[dayOfWeek] || [];
        if (!allowed.includes(timeStr) && dto.startsAt) {
          const rawTimeMatch = dto.startsAt.match(/[T ](\d{1,2}:\d{2})/);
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
                'Europe/Madrid',
              );
              newStart = new Date(correctedZoned.getTime());
              newEnd = new Date(newStart.getTime() + 90 * 60000);
              zoned = correctedZoned;
              dayOfWeek = zoned.getDay();
              timeStr = format(zoned, 'HH:mm');
              allowed = HATHA_YOGA_TIMETABLE[dayOfWeek] || [];
            }
          }
        }
        if (!allowed.includes(timeStr)) {
          throw new BadRequestException(
            'Ese horario no corresponde a los turnos oficiales de Hatha Yoga Terapéutico (Martes (9:45, 11:15, 17:00, 18:30, 20:00), Miércoles (20:15) y Jueves (9:45, 11:15, 16:00, 17:30, 19:00)).',
          );
        }
      } else if (isMeditacion && !dto.allowCustomSchedule) {
        let zoned = new TZDate(newStart.getTime(), 'Europe/Madrid');
        let dayOfWeek = zoned.getDay();
        let timeStr = format(zoned, 'HH:mm');
        const fallbackTimetable: Record<number, string[]> = {
          2: ['09:15'],
          4: ['09:15'],
        };
        const hasCustomSchedule =
          targetServiceEntity?.weeklySchedule &&
          Object.keys(targetServiceEntity.weeklySchedule).length > 0;
        const effectiveTimetable = hasCustomSchedule
          ? targetServiceEntity.weeklySchedule
          : fallbackTimetable;
        let allowed = effectiveTimetable[dayOfWeek] || [];
        if (!allowed.includes(timeStr) && dto.startsAt) {
          const rawTimeMatch = dto.startsAt.match(/[T ](\d{1,2}:\d{2})/);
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
                'Europe/Madrid',
              );
              newStart = new Date(correctedZoned.getTime());
              newEnd = new Date(newStart.getTime() + 30 * 60000);
              zoned = correctedZoned;
              dayOfWeek = zoned.getDay();
              timeStr = format(zoned, 'HH:mm');
              allowed = effectiveTimetable[dayOfWeek] || [];
            }
          }
        }
        if (!allowed.includes(timeStr)) {
          const scheduleDisplay =
            targetServiceEntity?.scheduleText || 'Martes y Jueves de 09:15 a 09:45';
          throw new BadRequestException(
            `Ese horario no corresponde a los turnos oficiales de Meditaciones Guiadas (${scheduleDisplay}).`,
          );
        }
      } else if (isGestalt && !dto.allowCustomSchedule) {
        const zoned = new TZDate(newStart.getTime(), 'Europe/Madrid');
        const dayOfWeek = zoned.getDay();
        if (dayOfWeek !== 1 && dayOfWeek !== 3) {
          throw new BadRequestException(
            'Las sesiones de Terapia Gestalt solo se realizan los lunes y algún miércoles previa coordinación y aprobación de la terapeuta (Salvadora Conesa Martinez).',
          );
        }
      }

      this.assertValidWindow(newStart, newEnd, { mustBeFuture: false });
      appt.startsAt = newStart;
      appt.endsAt = newEnd;
    }

    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (dto.serviceId !== undefined) {
      appt.serviceId = dto.serviceId && UUID_REGEX.test(dto.serviceId) ? dto.serviceId : null;
      if (dto.serviceId && UUID_REGEX.test(dto.serviceId)) {
        const svc = await this.servicesRepo.findOne({ where: { id: dto.serviceId } }).catch(() => null);
        if (svc) {
          appt.service = svc.name;
          if (dto.calendarId === undefined) appt.calendarId = svc.calendarId;
          if (dto.price === undefined && svc.price) appt.price = svc.price;
        }
      }
    }
    if (dto.service) appt.service = dto.service;
    if (dto.calendarId !== undefined) appt.calendarId = dto.calendarId || 'default';
    if (dto.notes !== undefined) appt.notes = dto.notes || null;
    if (dto.modality !== undefined) appt.modality = dto.modality;
    if (dto.reason !== undefined) appt.reason = dto.reason || null;
    if (dto.calMeetingUrl !== undefined) appt.calMeetingUrl = dto.calMeetingUrl || null;
    if (dto.responseDocument !== undefined) appt.responseDocument = (dto.responseDocument as any) || null;
    if (dto.isRecovery !== undefined) appt.isRecovery = dto.isRecovery;
    if (dto.recoveredFromAppointmentId !== undefined) appt.recoveredFromAppointmentId = dto.recoveredFromAppointmentId;

    if (dto.price !== undefined) {
      appt.price = dto.price === '' ? null : dto.price;
    }

    const statusChangedToCancelled =
      dto.status === AppointmentStatus.CANCELLED && appt.status !== AppointmentStatus.CANCELLED;

    const wasPendingApproval = appt.status === AppointmentStatus.PENDING_APPROVAL;
    if (dto.status && dto.status !== appt.status) {
      if (wasPendingApproval && dto.status === AppointmentStatus.SCHEDULED) {
        return this.accept(id, 'Administrador');
      }
      appt.status = dto.status;
      if (dto.status === AppointmentStatus.CANCELLED) {
        appt.cancelledAt = appt.cancelledAt ?? new Date();
        appt.cancelledBy = appt.cancelledBy ?? 'system';
      }
    }

    const calendarId = dto.calendarId || appt.calendarId || 'default';
    const serviceId = appt.serviceId;

    if (timeChanged && appt.status !== AppointmentStatus.CANCELLED) {
      const saved = await this.appointmentsRepo.manager.transaction(async (manager) => {
        await manager.query('SELECT pg_advisory_xact_lock($1)', [
          BOOKING_LOCK_KEY,
        ]);
        const repo = manager.getRepository(Appointment);
        await this.checkOverlap(repo, newStart, newEnd, appt.id, calendarId, serviceId, appt.service, appt.contactId);
        return repo.save(appt);
      });
      const withContact = await this.findOne(saved.id);
      this.eventEmitter.emit('appointment.created', withContact);

      // Load service manager info for notifications
      let serviceEntity: Service | null = null;
      if (withContact.serviceId) {
        serviceEntity = await this.servicesRepo.findOne({
          where: { id: withContact.serviceId },
          relations: ['manager'],
        }).catch(() => null);
      }
      if (!serviceEntity && withContact.service) {
        serviceEntity = await this.servicesRepo.findOne({
          where: { name: withContact.service },
          relations: ['manager'],
        }).catch(() => null);
      }

      const decision =
        withContact.status === AppointmentStatus.PENDING_APPROVAL ? 'pending_approval' : 'accepted';
      const managerName = serviceEntity?.manager?.name || 'Centro de Yoga Salvadora Conesa';

      // Enviar confirmación por email y SMS con el nuevo horario reprogramado
      await this.notifyStudentDecision(withContact, decision, managerName, undefined, undefined, true).catch((err) => {
        this.logger.error(`Error notifying student on update reschedule: ${err}`);
      });
      return withContact;
    }

    const updated = await this.appointmentsRepo.save(appt);
    this.eventEmitter.emit('appointment.created', updated);

    if (statusChangedToCancelled) {
      let serviceEntity: Service | null = null;
      if (updated.serviceId) {
        serviceEntity = await this.servicesRepo.findOne({
          where: { id: updated.serviceId },
          relations: ['manager'],
        }).catch(() => null);
      }
      if (!serviceEntity && updated.service) {
        serviceEntity = await this.servicesRepo.findOne({
          where: { name: updated.service },
          relations: ['manager'],
        }).catch(() => null);
      }
      const managerName = serviceEntity?.manager?.name || updated.cancelledBy || 'Centro de Yoga Salvadora Conesa';
      await this.notifyStudentDecision(
        updated,
        'cancelled',
        managerName,
        dto.reason || updated.cancellationReason || 'Cancelación registrada en el CRM',
      ).catch((err) => {
        this.logger.error(`Error notifying student on update cancel: ${err}`);
      });
    }

    return updated;
  }

  /** Save response document (diagnosis / session outcome / medical report) */
  async saveResponseDocument(
    id: string,
    docData: {
      templateKey: string;
      title: string;
      symptoms?: string;
      diagnosis?: string;
      treatment?: string;
      recommendations?: string;
      notes?: string;
      customFields?: Record<string, string>;
      markCompleted?: boolean;
      acceptAndSave?: boolean;
    },
    signedByName: string,
  ): Promise<Appointment> {
    let appt = await this.findOne(id);

    // If appointment is pending_approval and doc is being accepted/completed, run accept flow first
    if (appt.status === AppointmentStatus.PENDING_APPROVAL || docData.acceptAndSave) {
      appt = await this.accept(id, signedByName);
    }

    appt.responseDocument = {
      templateKey: docData.templateKey || 'clinical_diagnosis',
      title: docData.title || 'Informe de Consulta / Diagnóstico',
      symptoms: docData.symptoms,
      diagnosis: docData.diagnosis,
      treatment: docData.treatment,
      recommendations: docData.recommendations,
      notes: docData.notes,
      customFields: docData.customFields,
      issuedAt: new Date().toISOString(),
      signedBy: signedByName,
    };

    if (docData.markCompleted !== false && appt.status !== AppointmentStatus.CANCELLED) {
      appt.status = AppointmentStatus.COMPLETED;
    }

    // Generate and store PDF BLOB
    try {
      const pdfBuffer = await generateDoctorReportPdfBuffer({
        patientName: appt.contact?.name || 'Paciente',
        patientPhone: appt.contact?.phone || undefined,
        patientEmail: appt.contact?.email || undefined,
        serviceName: appt.service,
        startsAt: appt.startsAt,
        endsAt: appt.endsAt,
        templateKey: appt.responseDocument.templateKey,
        title: appt.responseDocument.title,
        symptoms: appt.responseDocument.symptoms,
        diagnosis: appt.responseDocument.diagnosis,
        treatment: appt.responseDocument.treatment,
        recommendations: appt.responseDocument.recommendations,
        notes: appt.responseDocument.notes,
        issuedAt: appt.responseDocument.issuedAt,
        signedBy: appt.responseDocument.signedBy,
      });
      appt.doctorReportPdf = pdfBuffer;
      const safePatientName = (appt.contact?.name || 'paciente')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '-');
      appt.doctorReportPdfName = `informe-${safePatientName}-${new Date().toISOString().slice(0, 10)}.pdf`;
      appt.doctorReportPdfMime = 'application/pdf';
      appt.doctorReportPdfSize = pdfBuffer.length;
    } catch (err) {
      this.logger.warn(`Could not generate PDF for appointment ${id}: ${err}`);
    }

    const saved = await this.appointmentsRepo.save(appt);
    this.eventEmitter.emit('appointment.created', saved);
    return saved;
  }

  async getDoctorReportPdf(id: string): Promise<{ buffer: Buffer; filename: string; mimeType: string }> {
    const appt = await this.appointmentsRepo
      .createQueryBuilder('a')
      .addSelect('a.doctorReportPdf')
      .leftJoinAndSelect('a.contact', 'contact')
      .where('a.id = :id', { id })
      .getOne();

    if (!appt) throw new NotFoundException('Cita no encontrada');
    if (!appt.doctorReportPdf) {
      // If responseDocument exists but PDF wasn't generated yet, generate on the fly
      if (appt.responseDocument) {
        const buffer = await generateDoctorReportPdfBuffer({
          patientName: appt.contact?.name || 'Paciente',
          patientPhone: appt.contact?.phone || undefined,
          patientEmail: appt.contact?.email || undefined,
          serviceName: appt.service,
          startsAt: appt.startsAt,
          endsAt: appt.endsAt,
          templateKey: appt.responseDocument.templateKey,
          title: appt.responseDocument.title,
          symptoms: appt.responseDocument.symptoms,
          diagnosis: appt.responseDocument.diagnosis,
          treatment: appt.responseDocument.treatment,
          recommendations: appt.responseDocument.recommendations,
          notes: appt.responseDocument.notes,
          issuedAt: appt.responseDocument.issuedAt,
          signedBy: appt.responseDocument.signedBy,
        });
        appt.doctorReportPdf = buffer;
        const safePatientName = (appt.contact?.name || 'paciente').toLowerCase().replace(/[^a-z0-9]/g, '-');
        appt.doctorReportPdfName = `informe-${safePatientName}-${new Date().toISOString().slice(0, 10)}.pdf`;
        appt.doctorReportPdfMime = 'application/pdf';
        appt.doctorReportPdfSize = buffer.length;
        await this.appointmentsRepo.save(appt);
        return {
          buffer,
          filename: appt.doctorReportPdfName,
          mimeType: 'application/pdf',
        };
      }
      throw new NotFoundException('Esta cita no tiene informe médico generado');
    }

    return {
      buffer: appt.doctorReportPdf,
      filename: appt.doctorReportPdfName || 'informe-medico.pdf',
      mimeType: appt.doctorReportPdfMime || 'application/pdf',
    };
  }

  async savePatientAttachment(
    id: string,
    file: { buffer: Buffer; originalname: string; mimetype: string; size: number },
  ): Promise<Appointment> {
    const appt = await this.findOne(id);
    appt.patientAttachmentData = file.buffer;
    appt.patientAttachmentName = file.originalname;
    appt.patientAttachmentMime = file.mimetype;
    appt.patientAttachmentSize = file.size;
    appt.patientAttachmentUploadedAt = new Date();

    const saved = await this.appointmentsRepo.save(appt);
    this.eventEmitter.emit('appointment.created', saved);
    return saved;
  }

  async getPatientAttachment(id: string): Promise<{ buffer: Buffer; filename: string; mimeType: string }> {
    const appt = await this.appointmentsRepo
      .createQueryBuilder('a')
      .addSelect('a.patientAttachmentData')
      .where('a.id = :id', { id })
      .getOne();

    if (!appt) throw new NotFoundException('Cita no encontrada');
    if (!appt.patientAttachmentData) {
      throw new NotFoundException('Esta cita no tiene documentos adjuntos del paciente');
    }

    return {
      buffer: appt.patientAttachmentData,
      filename: appt.patientAttachmentName || 'adjunto-paciente',
      mimeType: appt.patientAttachmentMime || 'application/octet-stream',
    };
  }

  async deletePatientAttachment(id: string): Promise<Appointment> {
    const appt = await this.findOne(id);
    appt.patientAttachmentData = null;
    appt.patientAttachmentName = null;
    appt.patientAttachmentMime = null;
    appt.patientAttachmentSize = null;
    appt.patientAttachmentUploadedAt = null;

    const saved = await this.appointmentsRepo.save(appt);
    this.eventEmitter.emit('appointment.created', saved);
    return saved;
  }

  // ─── AI Image Analysis & Cropping (analizaia) ───

  /** Executes AI evaluation on a cropped image without requiring a saved appointment */
  async analyzeImageStandalone(dto: RunAiAnalysisDto): Promise<AiAnalysisResponse> {
    const cleanBase64 = dto.imageBase64.replace(/^data:.*,/, '');
    const imageBuffer = Buffer.from(cleanBase64, 'base64');
    return this.analizaIaService.analyze({
      modality: dto.modality,
      imageBuffer,
      mimeType: dto.mimeType || 'image/jpeg',
      notes: dto.notes,
      patientName: dto.patientName,
    });
  }

  /** Executes AI analysis and persists the cropped image + findings on the appointment */
  async runAiAnalysisOnAppointment(
    id: string,
    dto: RunAiAnalysisDto,
  ): Promise<{ appointment: Appointment; analysis: AiAnalysisResponse }> {
    const appt = await this.findOne(id);
    const cleanBase64 = dto.imageBase64.replace(/^data:.*,/, '');
    const imageBuffer = Buffer.from(cleanBase64, 'base64');

    const analysis = await this.analizaIaService.analyze({
      modality: dto.modality,
      imageBuffer,
      mimeType: dto.mimeType || 'image/jpeg',
      notes: dto.notes || appt.reason || undefined,
      patientName: dto.patientName || appt.contact?.name,
    });

    appt.aiAnalysisType = dto.modality;
    appt.aiAnalysisResult = analysis.analysisText;
    appt.aiAnalysisDate = new Date();
    appt.aiCroppedImageData = imageBuffer;
    appt.aiCroppedImageMime = dto.mimeType || 'image/jpeg';

    const saved = await this.appointmentsRepo.save(appt);
    this.eventEmitter.emit('appointment.created', saved);

    return { appointment: saved, analysis };
  }

  /** Retrieves the cropped image analyzed by AI */
  async getAiCroppedImage(id: string): Promise<{ buffer: Buffer; mimeType: string }> {
    const appt = await this.appointmentsRepo
      .createQueryBuilder('a')
      .addSelect('a.aiCroppedImageData')
      .where('a.id = :id', { id })
      .getOne();

    if (!appt) throw new NotFoundException('Cita no encontrada');
    if (!appt.aiCroppedImageData) {
      throw new NotFoundException('Esta cita no tiene imagen analizada por IA');
    }

    return {
      buffer: appt.aiCroppedImageData,
      mimeType: appt.aiCroppedImageMime || 'image/jpeg',
    };
  }

  /** Accept an appointment (responsible manager approval) */
  async accept(id: string, acceptedBy: string): Promise<Appointment> {
    const appt = await this.findOne(id);
    const wasAlreadyAccepted = appt.status === AppointmentStatus.SCHEDULED && !!appt.acceptedAt;

    appt.status = AppointmentStatus.SCHEDULED;
    appt.acceptedAt = new Date();
    appt.acceptedBy = acceptedBy;

    // Resolve service entity and manager
    let serviceEntity: Service | null = null;
    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (appt.serviceId && UUID_REGEX.test(appt.serviceId)) {
      serviceEntity = await this.servicesRepo
        .findOne({
          where: { id: appt.serviceId },
          relations: ['manager'],
        })
        .catch(() => null);
    }
    if (!serviceEntity && appt.service) {
      serviceEntity = await this.servicesRepo
        .findOne({
          where: { name: appt.service },
          relations: ['manager'],
        })
        .catch(() => null);
      if (!serviceEntity) {
        const cleanSvc = appt.service.toLowerCase();
        const isGestalt = /gestalt/i.test(cleanSvc);
        const isBienestar = /bienestar/i.test(cleanSvc);
        serviceEntity = await this.servicesRepo
          .findOne({
            where: [
              { name: ILike(`%${appt.service}%`) },
              ...(isGestalt ? [{ name: ILike('%gestalt%') }] : []),
              ...(isBienestar ? [{ name: ILike('%bienestar%') }] : []),
            ],
            relations: ['manager'],
          })
          .catch(() => null);
      }
    }

    // Cal.com sync upon approval if virtual and not yet generated
    const allowsVirtual = serviceEntity?.allowedModalities?.includes('virtual') ?? (/gestalt/i.test(appt.service || ''));
    const isVirtualAppt =
      allowsVirtual &&
      (appt.modality === 'virtual' ||
        appt.modality === 'online' ||
        /online|virtual|videollamada/i.test(appt.notes || '') ||
        /online|virtual|videollamada/i.test(appt.reason || ''));

    if (!allowsVirtual) {
      appt.modality = 'in_person';
      appt.calMeetingUrl = null;
      appt.calBookingUid = null;
      appt.calBookingId = null;
      appt.calStatus = null;
    } else if (isVirtualAppt) {
      appt.modality = 'virtual';
      if (!appt.calMeetingUrl && appt.contact) {
        try {
          const calResult = await this.calcomService.createBooking({
            startsAt: appt.startsAt,
            endsAt: appt.endsAt,
            serviceName: appt.service,
            contact: {
              name: appt.contact.name,
              phone: appt.contact.phone,
              email: appt.contact.email,
            },
            managerEmail: serviceEntity?.manager?.email || null,
            managerName: serviceEntity?.manager?.name || acceptedBy || null,
            reason: appt.reason,
            eventTypeId: serviceEntity?.calEventTypeId,
          });

          appt.calBookingId = calResult.bookingId;
          appt.calBookingUid = calResult.bookingUid;
          appt.calMeetingUrl = calResult.meetingUrl;
          appt.calStatus = calResult.status;
        } catch (err) {
          this.logger.error(`Error syncing with Cal.com on approval: ${err}`);
        }
      }
      if (!appt.calMeetingUrl) {
        appt.calMeetingUrl = getAnonymizedMeetingUrl();
      } else {
        appt.calMeetingUrl = getAnonymizedMeetingUrl(appt.calMeetingUrl);
      }
    }

    const saved = await this.appointmentsRepo.save(appt);
    this.eventEmitter.emit('appointment.created', saved);

    // Notify student via Email, WhatsApp and SMS only if this is the first time it is accepted
    if (!wasAlreadyAccepted) {
      await this.notifyStudentDecision(
        saved,
        'accepted',
        serviceEntity?.manager?.name || acceptedBy || 'Salvadora Conesa Martinez',
        undefined,
        undefined,
        false,
        { email: true, whatsapp: true, sms: true },
      );
    }

    return saved;
  }

  /** Reject an appointment (responsible manager rejection) */
  async reject(
    id: string,
    rejectedBy: string,
    reason?: string,
    requestReschedule?: boolean,
    proposedTimes?: string,
  ): Promise<Appointment> {
    const defaultReason =
      reason ||
      (requestReschedule
        ? 'El horario solicitado no está disponible. Por favor, indícanos otra fecha u horario.'
        : 'No disponible en ese horario.');

    let appt: Appointment;
    if (requestReschedule) {
      // Keep appointment in PENDING_APPROVAL status so it remains visible as pending in the calendar and CRM
      appt = await this.findOne(id);
      appt.status = AppointmentStatus.PENDING_APPROVAL;
      const notePrefix = proposedTimes
        ? `[Propuesta de cambio de fecha enviada: ${proposedTimes}]`
        : `[Petición de nueva fecha enviada: ${defaultReason}]`;
      appt.reason = `${notePrefix} ${appt.reason || ''}`.trim();
      appt = await this.appointmentsRepo.save(appt);
      this.eventEmitter.emit('appointment.created', appt);
    } else {
      // Definite rejection -> cancelled
      appt = await this.cancel(id, rejectedBy, defaultReason);
    }

    let serviceEntity: Service | null = null;
    if (appt.service) {
      serviceEntity = await this.servicesRepo
        .findOne({
          where: { name: appt.service },
          relations: ['manager'],
        })
        .catch(() => null);
    }

    // Notify student via Email, WhatsApp and SMS and update conversation thread
    await this.notifyStudentDecision(
      appt,
      requestReschedule ? 'reschedule_requested' : 'rejected',
      serviceEntity?.manager?.name || rejectedBy || 'Salvadora Conesa Martinez',
      defaultReason,
      proposedTimes,
      false,
      { email: true, whatsapp: true, sms: true },
    );

    return appt;
  }

  /**
   * Dispatches the confirmation notification (Email, WhatsApp, SMS) for a specific appointment,
   * typically called when a customer's contact details (email/phone) become available after booking.
   */
  async sendAppointmentConfirmationNotification(
    appointmentId: string,
    channelOverrides?: { email?: boolean; whatsapp?: boolean; sms?: boolean; telegram?: boolean },
    isRescheduled: boolean = false,
  ): Promise<boolean> {
    const appt = await this.findOne(appointmentId);
    if (!appt) return false;

    // Reload latest contact data to ensure we have the freshly saved email/phone
    const contact = await this.contactsRepo.findOne({ where: { id: appt.contactId } });
    if (!contact || (!contact.email && !contact.phone)) {
      this.logger.warn(
        `Cannot send confirmation notification for appt ${appointmentId}: contact has neither email nor phone`,
      );
      return false;
    }
    appt.contact = contact;

    let serviceEntity: Service | null = null;
    if (appt.serviceId) {
      serviceEntity = await this.servicesRepo
        .findOne({
          where: { id: appt.serviceId },
          relations: ['manager'],
        })
        .catch(() => null);
    }
    if (!serviceEntity && appt.service) {
      serviceEntity = await this.servicesRepo
        .findOne({
          where: { name: appt.service },
          relations: ['manager'],
        })
        .catch(() => null);
      if (!serviceEntity) {
        serviceEntity = await this.servicesRepo
          .findOne({
            where: { name: ILike(`%${appt.service}%`) },
            relations: ['manager'],
          })
          .catch(() => null);
      }
    }

    const managerName = serviceEntity?.manager?.name || 'Centro de Yoga Salvadora Conesa';
    const decision =
      appt.status === AppointmentStatus.PENDING_APPROVAL ? 'pending_approval' : 'accepted';

    await this.notifyStudentDecision(
      appt,
      decision,
      managerName,
      undefined,
      undefined,
      isRescheduled,
      channelOverrides || { email: true, whatsapp: true, sms: true },
    );
    return true;
  }

  private async notifyStudentDecision(
    appt: Appointment,
    decision: 'accepted' | 'rejected' | 'reschedule_requested' | 'cancelled' | 'pending_approval',
    managerName: string,
    rejectionReason?: string,
    proposedTimes?: string,
    isRescheduled: boolean = false,
    channelOverrides?: { email?: boolean; whatsapp?: boolean; sms?: boolean; telegram?: boolean },
  ): Promise<void> {
    try {
      const contact =
        appt.contact ||
        (await this.contactsRepo.findOne({ where: { id: appt.contactId } }));
      if (!contact) {
        this.logger.warn(`[Email] No contact found for appointment ${appt.id}. Skipping notifications.`);
        return;
      }

      // If contact has no email, but has a phone number, attempt to recover email from any existing contact profile matching the phone
      if (!contact.email && contact.phone && typeof this.contactsRepo?.createQueryBuilder === 'function') {
        const digits = contact.phone.replace(/\D/g, '');
        const last9 = digits.slice(-9);
        if (last9.length === 9) {
          const matchWithEmail = await this.contactsRepo
            .createQueryBuilder('c')
            .where('(c.phone LIKE :p1 OR c.phone = :p2) AND c.email IS NOT NULL AND c.email != :empty', {
              p1: `%${last9}`,
              p2: contact.phone,
              empty: '',
            })
            .orderBy('c.updatedAt', 'DESC')
            .getOne()
            .catch(() => null);

          if (matchWithEmail?.email) {
            contact.email = matchWithEmail.email;
            if (!contact.name || contact.name === 'Alumno' || contact.name === 'Cliente Telefónico') {
              contact.name = matchWithEmail.name;
            }
            await this.contactsRepo.save(contact).catch(() => null);
            this.logger.log(
              `[Notification] Auto-linked email ${contact.email} to contact ${contact.id} from matching contact profile`,
            );
          }
        }
      }

      // Load serviceEntity for full details, description, reminderNotes and manager info
      let serviceEntity: Service | null = null;
      if (appt.serviceId) {
        serviceEntity = await this.servicesRepo
          .findOne({
            where: { id: appt.serviceId },
            relations: ['manager'],
          })
          .catch(() => null);
      }
      if (!serviceEntity && appt.service) {
        serviceEntity = await this.servicesRepo
          .findOne({
            where: { name: appt.service },
            relations: ['manager'],
          })
          .catch(() => null);
        if (!serviceEntity) {
          const cleanSvc = appt.service.toLowerCase();
          const isGestalt = /gestalt/i.test(cleanSvc);
          const isBienestar = /bienestar/i.test(cleanSvc);
          serviceEntity = await this.servicesRepo
            .findOne({
              where: [
                { name: ILike(`%${appt.service}%`) },
                ...(isGestalt ? [{ name: ILike('%gestalt%') }] : []),
                ...(isBienestar ? [{ name: ILike('%bienestar%') }] : []),
              ],
              relations: ['manager'],
            })
            .catch(() => null);
        }
      }

      const effectiveManager =
        serviceEntity?.manager?.name || managerName || 'Salvadora Conesa Martinez';

      const isSinFecha =
        serviceEntity?.sinfechadefinitiva === 'S' ||
        (appt.startsAt && new Date(appt.startsAt).getFullYear() >= 2099);
      const isSinPrecio = serviceEntity?.sinpreciodefinitivo === 'S';

      const isProvisional =
        isSinFecha ||
        /tentativ|provisional|sin confirmar|por confirmar|pendiente de confirmaci|plaza prioritaria/i.test(serviceEntity?.textoespecifico || '') ||
        /tentativ|provisional|sin confirmar|por confirmar|pendiente de confirmaci|plaza prioritaria/i.test(serviceEntity?.textosinfechadefinitiva || '') ||
        /tentativ|provisional|sin confirmar|por confirmar|pendiente de confirmaci|plaza prioritaria/i.test(serviceEntity?.eventDatesText || '') ||
        /tentativ|provisional|plaza prioritaria/i.test(appt.notes || '');

      let effectiveTextoEspecifico = (serviceEntity?.textoespecifico || '').trim();
      if (isProvisional) {
        if (!effectiveTextoEspecifico) {
          effectiveTextoEspecifico =
            (serviceEntity?.textosinfechadefinitiva || '').trim() ||
            'Sin confirmar la fecha y hora definitiva (convocatoria tentativa/provisional).';
        } else if (!/sin confirmar/i.test(effectiveTextoEspecifico)) {
          effectiveTextoEspecifico = `Sin confirmar la fecha y hora definitiva: ${effectiveTextoEspecifico}`;
        }
      }

      const startsAtDate = new Date(appt.startsAt);
      const endsAtDate = appt.endsAt ? new Date(appt.endsAt) : null;
      const rawFormattedDate = startsAtDate.toLocaleDateString('es-ES', {
        timeZone: 'Europe/Madrid',
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      });
      const formattedDate = isSinFecha
        ? (serviceEntity?.textosinfechadefinitiva || 'Fecha por confirmar')
        : rawFormattedDate;

      const formattedStartTime = startsAtDate.toLocaleTimeString('es-ES', {
        timeZone: 'Europe/Madrid',
        hour: '2-digit',
        minute: '2-digit',
      });
      const formattedEndTime = endsAtDate
        ? endsAtDate.toLocaleTimeString('es-ES', {
            timeZone: 'Europe/Madrid',
            hour: '2-digit',
            minute: '2-digit',
          })
        : '';
      const formattedTime = isSinFecha
        ? (serviceEntity?.textosinfechadefinitiva || 'Por determinar')
        : (formattedEndTime ? `${formattedStartTime} a ${formattedEndTime}` : formattedStartTime);

      const allowsVirtual = serviceEntity?.allowedModalities?.includes('virtual') ?? (/gestalt/i.test(appt.service || ''));
      const isVirtual =
        allowsVirtual &&
        (appt.modality === 'virtual' ||
          appt.modality === 'online' ||
          /online|virtual|videollamada/i.test(appt.notes || '') ||
          /online|virtual|videollamada/i.test(appt.reason || ''));

      if (isVirtual) {
        appt.modality = 'virtual';
        // Solo generar reunión Cal.com si la cita no está pendiente de aprobación (o si ya está siendo aprobada/aceptada)
        if (!appt.calMeetingUrl && appt.status !== AppointmentStatus.PENDING_APPROVAL) {
          try {
            const calResult = await this.calcomService.createBooking({
              startsAt: appt.startsAt,
              endsAt: appt.endsAt,
              serviceName: appt.service,
              contact: {
                name: contact?.name || appt.contact?.name,
                phone: contact?.phone || appt.contact?.phone,
                email: contact?.email || appt.contact?.email,
              },
              managerEmail: serviceEntity?.manager?.email || null,
              managerName: serviceEntity?.manager?.name || effectiveManager || null,
              reason: appt.reason,
              eventTypeId: serviceEntity?.calEventTypeId,
            });
            appt.calBookingId = calResult.bookingId;
            appt.calBookingUid = calResult.bookingUid;
            appt.calMeetingUrl = calResult.meetingUrl;
            appt.calStatus = calResult.status;
            await this.appointmentsRepo.save(appt).catch(() => null);
          } catch (err) {
            this.logger.error(`Error generating meeting URL in notifyStudentDecision: ${err}`);
          }
        }
        if (appt.status !== AppointmentStatus.PENDING_APPROVAL) {
          if (!appt.calMeetingUrl) {
            const uid = crypto.randomBytes(6).toString('hex');
            appt.calMeetingUrl = `https://app.cal.com/video/v-${uid}`;
            if (typeof this.appointmentsRepo?.save === 'function') {
              await this.appointmentsRepo.save(appt).catch(() => null);
            }
          }
        }
      }

      const modalityText = isVirtual
        ? 'Online (Videollamada)'
        : 'Presencial en el centro';

      const serviceDescHtml = serviceEntity?.description
        ? `<p style="margin: 8px 0; font-size: 13px; color: #4b5563; line-height: 1.4;"><strong>Detalles de la sesión / actividad:</strong> ${serviceEntity.description}</p>`
        : '';

      const formatHtmlWithLinks = (raw: string) => {
        if (!raw) return "";
        const urlRegex = /(https?:\/\/[^\s<]+[^<.,:;"')\]\s]|www\.[^\s<]+[^<.,:;"')\]\s])/gi;
        return raw.replace(urlRegex, (url) => {
          const href = url.startsWith("http") ? url : `https://${url}`;
          return `<a href="${href}" target="_blank" rel="noopener noreferrer" style="color: #b45309; font-weight: bold; text-decoration: underline;">${url} ↗</a>`;
        });
      };

      const textoEspecificoHtml = effectiveTextoEspecifico
        ? `<div style="margin: 14px 0; background-color: #fffbeb; border: 1.5px solid #f59e0b; padding: 14px 18px; border-radius: 8px; font-size: 13.5px; color: #92400e; line-height: 1.5;">
             <strong style="display: block; text-transform: uppercase; font-size: 11px; margin-bottom: 5px; color: #b45309; letter-spacing: 0.5px;">📌 Información Específica del Servicio:</strong>
             ${formatHtmlWithLinks(effectiveTextoEspecifico)}
           </div>`
        : '';

      const locationHtml = isVirtual
        ? `
          <p style="margin: 6px 0;">📍 <strong>Modalidad:</strong> Online (Videollamada)</p>
          ${
            appt.calMeetingUrl
              ? `<div style="margin: 12px 0 8px 0;">
                   <a href="${appt.calMeetingUrl}" style="background-color: #2563eb; color: #ffffff; padding: 10px 20px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: bold; font-size: 14px;">🎥 Acceder a la Videollamada (Cal.com)</a>
                 </div>
                 <p style="margin: 4px 0; font-size: 12px; color: #6b7280;">Enlace de acceso Cal.com: <a href="${appt.calMeetingUrl}" style="color: #2563eb;">${appt.calMeetingUrl}</a></p>
                 <p style="margin: 4px 0; font-size: 12px; color: #6b7280;">(Por favor, conéctate 5 minutos antes con cámara y micrófono activados).</p>`
              : ''
          }
        `
        : `
          <p style="margin: 6px 0;">📍 <strong>Modalidad:</strong> Presencial en el centro</p>
          <p style="margin: 6px 0;">🏢 <strong>Ubicación:</strong> Club Social Parque Granada (Escuela Salvadora Conesa), Calle Holanda 1, 28942 Fuenlabrada, Madrid</p>
        `;

      const dateHtml = isProvisional
        ? `<p style="margin: 6px 0;">📅 <strong>Fecha provisional / tentativa:</strong> ${formattedDate} <span style="display: inline-block; background-color: #fef3c7; color: #92400e; font-size: 11px; font-weight: bold; padding: 2px 8px; border-radius: 4px; margin-left: 6px; border: 1px solid #fde68a;">(Pendiente de confirmación definitiva)</span></p>
           ${isSinFecha ? '' : `<p style="margin: 6px 0;">⏰ <strong>Horario orientativo:</strong> ${formattedTime}</p>`}`
        : `<p style="margin: 6px 0;">📅 <strong>Fecha:</strong> ${formattedDate}</p>
           ${isSinFecha ? '' : `<p style="margin: 6px 0;">⏰ <strong>Horario:</strong> ${formattedTime}</p>`}`;

      let subject = '';
      let emailHtml = '';
      let chatMessageText = '';

      if (decision === 'pending_approval') {
        const isResched = isRescheduled || Boolean(appt.notes && /reprogramad/i.test(appt.notes));
        if (isProvisional) {
          subject = isResched
            ? `🔄 Solicitud de plaza prioritaria recibida: ${appt.service} (fecha provisional)`
            : `📋 Solicitud de plaza prioritaria recibida: ${appt.service} (fecha provisional)`;
        } else {
          subject = isResched
            ? `🔄 Solicitud de cambio de cita recibida: ${appt.service} - ${formattedDate}`
            : `📋 Solicitud de cita recibida: ${appt.service} - ${formattedDate}`;
        }
        const headerTitle = isProvisional
          ? 'Solicitud de Plaza Prioritaria Recibida'
          : (isResched ? 'Solicitud de Cambio de Cita Recibida' : 'Solicitud de Cita Recibida');
        const headerSubtitle = isProvisional
          ? `Hemos recibido correctamente tu solicitud de plaza prioritaria para <strong>${appt.service}</strong>.<br><span style="display:inline-block; margin-top: 8px; color: #92400e; background-color: #fef3c7; border: 1px solid #fde68a; padding: 6px 12px; border-radius: 6px; font-weight: 600; font-size: 13px;">⚠️ Convocatoria con fecha tentativa / provisional: te avisaremos personalmente en cuanto se confirme la fecha y hora definitivas.</span>`
          : (isResched
            ? `Hemos recibido correctamente tu solicitud de cambio de horario para <strong>${appt.service}</strong>.`
            : `Hemos recibido correctamente tu solicitud de cita para <strong>${appt.service}</strong>.`);

        emailHtml = `
          <div style="font-family: Arial, sans-serif; color: #1f2937; max-width: 600px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 10px; padding: 24px; background-color: #ffffff;">
            <div style="text-align: center; margin-bottom: 20px; border-bottom: 1px solid #f3f4f6; padding-bottom: 16px;">
              <h2 style="color: #2563eb; margin: 0; font-size: 22px;">${headerTitle}</h2>
              <p style="margin: 6px 0 0 0; color: #6b7280; font-size: 14px;">Centro de Yoga Salvadora Conesa & Club Social Parque Granada</p>
            </div>
            
            <p style="font-size: 15px;">Hola <strong>${contact.name || 'Alumno'}</strong>,</p>
            <p style="font-size: 14px; color: #374151;">${headerSubtitle}</p>
            
            <div style="background-color: #eff6ff; border: 1px solid #dbeafe; padding: 16px; border-radius: 8px; margin: 16px 0;">
              <p style="margin: 6px 0; color: #1e40af;">📌 <strong>Servicio / Actividad:</strong> ${appt.service}</p>
              ${serviceDescHtml}
              ${textoEspecificoHtml}
              ${dateHtml}
              <p style="margin: 6px 0; color: #1e40af;">📍 <strong>Modalidad:</strong> ${modalityText}</p>
              ${
                isVirtual
                  ? `<div style="margin: 10px 0; padding: 10px; background-color: #f8fafc; border-radius: 6px; border: 1px dashed #cbd5e1;">
                       <p style="margin: 0; font-size: 13px; color: #475569;">🔗 <strong>Enlace de la videollamada:</strong></p>
                       <p style="margin: 4px 0 0 0; font-size: 12px; color: #64748b;">El enlace de acceso para unirte a la videollamada te será facilitado por correo en cuanto la terapeuta revise y apruebe tu solicitud.</p>
                     </div>`
                  : ''
              }
              <p style="margin: 6px 0; color: #1e40af;">👤 <strong>Terapeuta / Profesor:</strong> ${effectiveManager}</p>
              <p style="margin: 6px 0; color: #1e40af;">⏳ <strong>Estado:</strong> Pendiente de confirmación del profesor</p>
            </div>

            <p style="font-size: 14px; color: #374151;">Esta sesión requiere coordinación previa de agenda con el profesor (<strong>${effectiveManager}</strong>). En cuanto el profesor revise y confirme tu solicitud, recibirás un nuevo correo con la confirmación definitiva.</p>

            <p style="font-size: 13px; color: #6b7280; margin-top: 20px; border-top: 1px solid #f3f4f6; padding-top: 14px;">Para cualquier consulta, puedes responder a este correo o escribirnos por WhatsApp al <strong>695 172 625</strong>.</p>
            <p style="margin-top: 12px; font-weight: bold; color: #374151;">¡Muchas gracias!</p>
          </div>
        `;

        if (isProvisional) {
          chatMessageText = `¡Hola ${contact.name || ''}! Hemos recibido tu solicitud de plaza prioritaria para *${appt.service}* (${formattedDate}). Convocatoria con fecha tentativa/provisional: te avisaremos personalmente en cuanto se confirme la fecha y hora definitivas.`;
        } else {
          chatMessageText = isSinFecha
            ? `¡Hola ${contact.name || ''}! Hemos recibido tu solicitud para *${appt.service}* (${formattedDate}). Se encuentra pendiente de confirmación por el responsable (${effectiveManager}). En cuanto se confirme recibirás los detalles.`
            : (isResched
              ? `¡Hola ${contact.name || ''}! Hemos recibido tu solicitud de cambio de horario para *${appt.service}* el *${formattedDate}* a las *${formattedTime}*. Se encuentra pendiente de confirmación por el profesor (${effectiveManager}). En cuanto se confirme recibirás los detalles.`
              : `¡Hola ${contact.name || ''}! Hemos recibido tu solicitud para *${appt.service}* el *${formattedDate}* a las *${formattedTime}*. Se encuentra pendiente de confirmación por el profesor (${effectiveManager}). En cuanto se confirme recibirás los detalles.`);
        }
      } else if (decision === 'accepted') {
        const isResched = isRescheduled || Boolean(appt.notes && /reprogramad/i.test(appt.notes));

        let headerTitle = isResched ? '¡Cita reprogramada con éxito!' : '¡Tu cita está confirmada!';
        let headerSubtitle = isResched
          ? `Te confirmamos que el cambio de horario para tu cita de <strong>${appt.service}</strong> ha quedado registrado correctamente.`
          : `Nos complace confirmarte que tu reserva para <strong>${appt.service}</strong> ha quedado formalizada.`;

        if (isProvisional) {
          subject = isResched
            ? `🔄 Reserva de plaza prioritaria actualizada: ${appt.service} (fecha provisional)`
            : `📋 Reserva de plaza prioritaria: ${appt.service} (fecha provisional)`;
          headerTitle = '¡Tu plaza prioritaria está reservada!';
          headerSubtitle = `Nos complace confirmarte que tu reserva de plaza prioritaria para <strong>${appt.service}</strong> ha quedado registrada.<br><span style="display:inline-block; margin-top: 8px; color: #92400e; background-color: #fef3c7; border: 1px solid #fde68a; padding: 6px 12px; border-radius: 6px; font-weight: 600; font-size: 13px;">⚠️ Convocatoria con fecha tentativa / provisional: te avisaremos personalmente en cuanto se confirme la fecha y hora definitivas.</span>`;
        } else {
          subject = isResched
            ? `🔄 Cita reprogramada: ${appt.service} - ${formattedDate}`
            : `✅ Confirmación de tu cita: ${appt.service} - ${formattedDate}`;
        }

        const reminderSectionHtml = serviceEntity?.reminderNotes
          ? `
            <div style="background-color: #fef3c7; border-left: 4px solid #f59e0b; padding: 14px 16px; border-radius: 6px; margin: 18px 0;">
              <p style="margin: 0; color: #92400e; font-weight: bold; font-size: 14px;">💡 Recordatorio y recomendaciones:</p>
              <p style="margin: 6px 0 0 0; color: #78350f; font-size: 13px; line-height: 1.5;">${serviceEntity.reminderNotes}</p>
            </div>
          `
          : '';

        const howToArriveVideoUrl = 'https://salvadora.jigretera.com/videos/como-llegar-escuela-whatsapp.mp4';
        const howToArriveVideoTitle = 'Vídeo explicativo: cómo llegar el primer día de clase a la Escuela de Yoga Salvadora Conesa';
        const howToArriveSectionHtml = isVirtual
          ? ''
          : `
            <div style="background-color: #fdf2f4; border: 1px solid #e5b8c2; padding: 14px 16px; border-radius: 8px; margin: 18px 0; text-align: center;">
              <p style="margin: 0 0 8px 0; color: #800020; font-weight: bold; font-size: 14px;">📍 ${howToArriveVideoTitle}</p>
              <a href="${howToArriveVideoUrl}" target="_blank" rel="noopener noreferrer" style="background-color: #800020; color: #ffffff; padding: 10px 20px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: bold; font-size: 13px;">🎬 Ver / descargar vídeo de cómo llegar</a>
            </div>
          `;

        emailHtml = `
          <div style="font-family: Arial, sans-serif; color: #1f2937; max-width: 600px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 10px; padding: 24px; background-color: #ffffff;">
            <div style="text-align: center; margin-bottom: 20px; border-bottom: 1px solid #f3f4f6; padding-bottom: 16px;">
              <h2 style="color: ${isProvisional ? '#d97706' : '#10b981'}; margin: 0; font-size: 22px;">${headerTitle}</h2>
              <p style="margin: 6px 0 0 0; color: #6b7280; font-size: 14px;">Centro de Yoga Salvadora Conesa & Club Social Parque Granada</p>
            </div>
            
            <p style="font-size: 15px;">Hola <strong>${contact.name || 'Alumno'}</strong>,</p>
            <p style="font-size: 14px; color: #374151;">${headerSubtitle}</p>
            
            <div style="background-color: #f9fafb; border: 1px solid #f3f4f6; padding: 16px; border-radius: 8px; margin: 16px 0;">
              <p style="margin: 6px 0;">📌 <strong>Servicio / Actividad:</strong> ${appt.service}</p>
              ${serviceDescHtml}
              ${textoEspecificoHtml}
              ${dateHtml}
              ${locationHtml}
              <p style="margin: 6px 0;">👤 <strong>Responsable / Terapeuta:</strong> ${effectiveManager}</p>
              ${
                isSinPrecio
                  ? `<p style="margin: 6px 0;">💶 <strong>Importe:</strong> ${serviceEntity?.textosinpreciodefinitivo || 'Por determinar'}</p>`
                  : appt.price
                    ? `<p style="margin: 6px 0;">💶 <strong>Importe:</strong> ${appt.price} €</p>`
                    : ''
              }
            </div>

            ${reminderSectionHtml}
            ${howToArriveSectionHtml}

            <p style="font-size: 13px; color: #6b7280; margin-top: 20px; border-top: 1px solid #f3f4f6; padding-top: 14px;">Si necesitas consultar, cancelar o cambiar cualquier detalle, puedes responder directamente a este correo o escribirnos por WhatsApp al <strong>695 172 625</strong>.</p>
            <p style="margin-top: 12px; font-weight: bold; color: #374151;">${isProvisional ? '¡Tu plaza prioritaria queda asegurada y te avisaremos en cuanto se confirme la fecha definitiva!' : '¡Te esperamos!'}</p>
          </div>
        `;

        const reminderWhatsApp = serviceEntity?.reminderNotes
          ? `\n\n💡 *Recordatorio y preparación:* ${serviceEntity.reminderNotes}`
          : '';
        const textoEspecificoWhatsApp = effectiveTextoEspecifico
          ? `\n\n📌 *Información específica:* ${effectiveTextoEspecifico}`
          : '';
        const effectiveMeetingLink = getAnonymizedMeetingUrl(appt.calMeetingUrl);
        const locationWhatsApp = isVirtual
          ? `Online por Videollamada (Cal.com)${effectiveMeetingLink ? `\n🔗 *Enlace videollamada Cal.com:* ${effectiveMeetingLink}` : ''}`
          : 'Presencial en Club Social Parque Granada (C/ Holanda 1, Fuenlabrada)';

        const priceWhatsApp = isSinPrecio
          ? `\n💶 *Importe:* ${serviceEntity?.textosinpreciodefinitivo || 'Por determinar'}`
          : appt.price
            ? `\n💶 *Importe:* ${appt.price} €`
            : '';

        const howToArriveWhatsApp = isVirtual
          ? ''
          : `\n\n🎬 *${howToArriveVideoTitle}:* ${howToArriveVideoUrl}`;

        if (isProvisional) {
          chatMessageText = isSinFecha
            ? `¡Hola ${contact.name || ''}! Te confirmamos que tu *reserva de plaza prioritaria* para *${appt.service}* ha quedado formalizada.\n\n⚠️ *Aviso importante:* Convocatoria con fecha tentativa/provisional. Te avisaremos personalmente en cuanto se confirme la fecha y hora definitivas.\n\n📅 *Fecha orientativa:* ${formattedDate}\n📍 *Modalidad:* ${locationWhatsApp}\n👤 *Responsable:* ${effectiveManager}${priceWhatsApp}${textoEspecificoWhatsApp}${reminderWhatsApp}${howToArriveWhatsApp}\n\n¡Muchas gracias! Tu plaza prioritaria queda asegurada.`
            : `¡Hola ${contact.name || ''}! Te confirmamos que tu *reserva de plaza prioritaria* para *${appt.service}* ha quedado formalizada.\n\n⚠️ *Aviso importante:* Convocatoria con fecha tentativa/provisional. Te avisaremos personalmente en cuanto se confirme la fecha y hora definitivas.\n\n📅 *Fecha provisional:* ${formattedDate}\n⏰ *Horario orientativo:* ${formattedTime}\n📍 *Modalidad:* ${locationWhatsApp}\n👤 *Responsable:* ${effectiveManager}${priceWhatsApp}${textoEspecificoWhatsApp}${reminderWhatsApp}${howToArriveWhatsApp}\n\n¡Muchas gracias! Tu plaza prioritaria queda asegurada.`;
        } else {
          chatMessageText = isSinFecha
            ? `¡Hola ${contact.name || ''}! Te confirmamos que tu cita para *${appt.service}* ha quedado formalizada.\n\n📅 *Fecha:* ${formattedDate}\n📍 *Modalidad:* ${locationWhatsApp}\n👤 *Responsable:* ${effectiveManager}${priceWhatsApp}${textoEspecificoWhatsApp}${reminderWhatsApp}${howToArriveWhatsApp}\n\n¡Muchas gracias y nos vemos pronto!`
            : `¡Hola ${contact.name || ''}! Te confirmamos que tu cita para *${appt.service}* ha quedado formalizada.\n\n📅 *Fecha:* ${formattedDate}\n⏰ *Hora:* ${formattedTime}\n📍 *Modalidad:* ${locationWhatsApp}\n👤 *Responsable:* ${effectiveManager}${priceWhatsApp}${textoEspecificoWhatsApp}${reminderWhatsApp}${howToArriveWhatsApp}\n\n¡Muchas gracias y nos vemos pronto!`;
        }
      } else if (decision === 'reschedule_requested') {
        const reasonText =
          rejectionReason ||
          'El horario solicitado no está disponible en este momento.';
        subject = `🔄 Solicitud de otra fecha para tu cita de ${appt.service}`;
        emailHtml = `
          <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; padding: 24px;">
            <h2 style="color: #f59e0b; margin-top: 0;">Solicitud de otra fecha / horario</h2>
            <p>Hola <strong>${contact.name}</strong>,</p>
            <p>Para tu solicitud de cita de <strong>${appt.service}</strong> prevista para el <strong>${formattedDate}</strong> a las <strong>${formattedTime}</strong>, el terapeuta/profesor responsable (<strong>${managerName}</strong>) te solicita elegir otra fecha u horario alternativo.</p>
            <p><strong>Motivo:</strong> ${reasonText}</p>
            ${
              proposedTimes
                ? `<p><strong>Propuesta de horarios alternativos:</strong> ${proposedTimes}</p>`
                : ''
            }
            <p>Por favor, responde a este correo o por WhatsApp indicándonos qué otro día y hora te vendría bien para reservarte la plaza.</p>
            <p>Disculpa las molestias y muchas gracias por tu flexibilidad.</p>
          </div>
        `;

        chatMessageText = `Hola ${contact.name}. Para tu solicitud de *${appt.service}* el *${formattedDate}* a las *${formattedTime}*, el terapeuta/responsable (${managerName}) te solicita cambiar de fecha u horario.\n\n*Motivo:* ${reasonText}${proposedTimes ? `\n*Horarios sugeridos:* ${proposedTimes}` : ''}\n\nPor favor, responde a este mensaje indicándome qué otro día y hora te vendría mejor para intentar formalizarla.`;
      } else if (decision === 'cancelled') {
        const reasonText =
          rejectionReason || appt.cancellationReason || 'Cancelación solicitada por el alumno o por el centro.';
        subject = `❌ Cancelación de tu cita: ${appt.service} - ${formattedDate}`;
        emailHtml = `
          <div style="font-family: Arial, sans-serif; color: #1f2937; max-width: 600px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 10px; padding: 24px; background-color: #ffffff;">
            <div style="text-align: center; margin-bottom: 20px; border-bottom: 1px solid #f3f4f6; padding-bottom: 16px;">
              <h2 style="color: #ef4444; margin: 0; font-size: 22px;">Cita Cancelada</h2>
              <p style="margin: 6px 0 0 0; color: #6b7280; font-size: 14px;">Centro de Yoga Salvadora Conesa & Club Social Parque Granada</p>
            </div>
            
            <p style="font-size: 15px;">Hola <strong>${contact.name || 'Alumno'}</strong>,</p>
            <p style="font-size: 14px; color: #374151;">Te confirmamos que tu cita para <strong>${appt.service}</strong> ha sido cancelada correctamente.</p>
            
            <div style="background-color: #fef2f2; border: 1px solid #fee2e2; padding: 16px; border-radius: 8px; margin: 16px 0;">
              <p style="margin: 6px 0; color: #991b1b;">📌 <strong>Servicio / Actividad:</strong> ${appt.service}</p>
              <p style="margin: 6px 0; color: #991b1b;">📅 <strong>Fecha anulada:</strong> ${formattedDate}</p>
              ${isSinFecha ? '' : `<p style="margin: 6px 0; color: #991b1b;">⏰ <strong>Horario:</strong> ${formattedTime}</p>`}
              <p style="margin: 6px 0; color: #991b1b;">📝 <strong>Motivo de cancelación:</strong> ${reasonText}</p>
            </div>

            <p style="font-size: 13px; color: #6b7280; margin-top: 20px; border-top: 1px solid #f3f4f6; padding-top: 14px;">Si deseas volver a reservar plaza o consultar nuevos horarios, puedes responder a este correo o escribirnos por WhatsApp al <strong>695 172 625</strong>.</p>
            <p style="margin-top: 12px; font-weight: bold; color: #374151;">¡Esperamos verte pronto!</p>
          </div>
        `;

        chatMessageText = isSinFecha
          ? `Hola ${contact.name || ''}. Te confirmamos que tu reserva para *${appt.service}* (${formattedDate}) ha sido cancelada.\n\n📝 *Motivo:* ${reasonText}\n\nSi deseas reprogramar o consultar en el futuro, indícanoslo y te ayudamos encantados.`
          : `Hola ${contact.name || ''}. Te confirmamos que tu cita para *${appt.service}* del *${formattedDate}* a las *${formattedTime}* ha sido cancelada.\n\n📝 *Motivo:* ${reasonText}\n\nSi deseas reprogramar o reservar en otro horario, indícanoslo y te ayudamos encantados.`;
      } else {
        const reasonText =
          rejectionReason ||
          'El horario solicitado no está disponible en este momento.';
        subject = `Información sobre tu solicitud de cita de ${appt.service}`;
        emailHtml = `
          <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; padding: 24px;">
            <h2 style="color: #ef4444; margin-top: 0;">Solicitud de cita no confirmada</h2>
            <p>Hola <strong>${contact.name}</strong>,</p>
            <p>Lamentamos comunicarte que tu solicitud de cita para <strong>${appt.service}</strong> el <strong>${formattedDate}</strong> a las <strong>${formattedTime}</strong> no ha podido ser confirmada por el responsable (<strong>${managerName}</strong>).</p>
            <p><strong>Motivo:</strong> ${reasonText}</p>
            <p>Por favor, responde a este mensaje o visita nuestra web para seleccionar otro día u hora que te venga bien.</p>
            <p>Disculpa las molestias.</p>
          </div>
        `;

        chatMessageText = `Hola ${contact.name}. Lamentamos comunicarte que tu solicitud para *${appt.service}* el *${formattedDate}* a las *${formattedTime}* no ha podido ser confirmada.\n\nMotivo: ${reasonText}\n\nPor favor, indícanos si deseas consultar otro día u horario para agendarla.`;
      }

      // Notification channel preferences configured per Service (defaults: Email=true, WhatsApp=true, SMS=false)
      const isMeditacionSvc =
        (/meditaci/i.test(appt.service || '') && !/gong|sonor/i.test(appt.service || '')) ||
        Boolean(serviceEntity && /meditaci/i.test(serviceEntity.name) && !/gong|sonor/i.test(serviceEntity.name));
      const isGestaltSvc =
        /gestalt/i.test(appt.service || '') ||
        Boolean(serviceEntity && /gestalt/i.test(serviceEntity.name));
      const isFromVapiOrCall = Boolean(
        appt.notes && /vapi|asistente de voz|llamada|asistente telefónico/i.test(appt.notes),
      );
      const shouldEmail =
        channelOverrides?.email !== undefined
          ? channelOverrides.email
          : isMeditacionSvc
          ? true
          : serviceEntity
          ? serviceEntity.notifyByEmail !== false
          : true;
      const shouldWhatsapp =
        channelOverrides?.whatsapp !== undefined
          ? channelOverrides.whatsapp
          : (isGestaltSvc || isMeditacionSvc)
          ? true
          : serviceEntity
          ? serviceEntity.notifyByWhatsapp !== false
          : true;
      const shouldSms =
        channelOverrides?.sms !== undefined
          ? channelOverrides.sms
          : (isFromVapiOrCall || isGestaltSvc || isMeditacionSvc)
          ? true
          : serviceEntity
          ? Boolean(serviceEntity.notifyBySms)
          : false;
      const shouldTelegram =
        channelOverrides?.telegram !== undefined
          ? channelOverrides.telegram
          : serviceEntity
          ? Boolean(serviceEntity.notifyByTelegram)
          : false;

      // 1. Dispatch Email notification if enabled for this service
      if (shouldEmail) {
        const isRealEmail =
          Boolean(contact.email) &&
          contact.email !== 'cargainicial' &&
          /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email?.trim() || '');

        if (isRealEmail) {
          const debounceKey = `email:${appt.id}:${decision}:${contact.email.toLowerCase().trim()}`;
          const lastSent = this.recentDispatches.get(debounceKey);
          if (lastSent && Date.now() - lastSent < 15000) {
            this.logger.log(`[Email] Skipping duplicate ${decision} email to ${contact.email} for appt ${appt.id} (sent < 15s ago).`);
          } else {
            this.recentDispatches.set(debounceKey, Date.now());
            this.logger.log(`[Email] Sending ${decision} email to ${contact.email} for appt ${appt.id}...`);
            const res = await this.emailService
              .sendNotification(
                contact.email,
                contact.name,
                subject,
                emailHtml,
                chatMessageText,
                undefined,
                contact.id,
              )
              .catch((err) => {
                this.logger.error(`[Email] Error sending ${decision} email to ${contact.email}: ${err}`);
                return { ok: false, error: String(err) };
              });
            this.logger.log(`[Email] Result for ${contact.email}: ${JSON.stringify(res)}`);
            if (res?.ok === false) {
              this.logger.warn(`[Email] Error detected sending email to contact ${contact.id} (${contact.email}). Setting emailerroneo='S'.`);
              contact.emailerroneo = 'S';
              await this.contactsRepo.save(contact).catch((e) => {
                this.logger.warn(`Failed to save contact emailerroneo flag: ${e}`);
              });
            }
          }
        } else {
          this.logger.log(
            `[Email] Contact ${contact.id} (${contact.name}) has no valid email (email: "${contact.email || ''}"). Skipping email notification.`,
          );
        }
      } else {
        this.logger.log(`[Email] Service "${appt.service}" has notifyByEmail=false. Skipping email notification.`);
      }

      // 2. Dispatch WhatsApp notification if enabled for this service
      if (shouldWhatsapp) {
        if (contact.phone) {
          const [settingsRow] =
            (await this.settingsRepo?.find({ take: 1 }).catch(() => [])) || [];
          const isPausedInRepo = Boolean(settingsRow?.whatsappAutomationPaused);
          if (isPausedInRepo) {
            this.logger.log(
              `[WhatsApp] Global WhatsApp automation is PAUSED. Skipping WhatsApp notification for appt ${appt.id}.`,
            );
          } else {
            const config = await this.agentsConfigService
              ?.findByKey('booking')
              .catch(() => null);
            const fromNumber =
              config?.whatsappNumber ||
              (config as any)?.whatsappPhoneNumber ||
              process.env.YCLOUD_WHATSAPP_NUMBER ||
              process.env.YCLOUD_FROM_PHONE ||
              '+34600000000';
            if (this.whatsappGateway) {
              await this.whatsappGateway
                .sendAutomatedTextMessage({
                  config,
                  from: fromNumber,
                  to: contact.phone,
                  body: chatMessageText,
                  apiKeyOverride: config?.ycloudApiKey,
                })
                .catch((err) => {
                  this.logger.warn(
                    `[WhatsApp] Error sending WhatsApp to ${contact.phone} for appt ${appt.id}: ${err}`,
                  );
                });
            } else {
              await this.ycloudClient
                ?.sendTextMessage(
                  fromNumber,
                  contact.phone,
                  chatMessageText,
                  config?.ycloudApiKey,
                )
                ?.catch((err) => {
                  this.logger.warn(
                    `[WhatsApp] Error sending WhatsApp to ${contact.phone} for appt ${appt.id}: ${err}`,
                  );
                });
            }
          }
        } else {
          this.logger.warn(`[WhatsApp] Contact ${contact.id} (${contact.name}) has NO phone. Cannot send WhatsApp notification.`);
        }
      } else {
        this.logger.log(`[WhatsApp] Service "${appt.service}" has notifyByWhatsapp=false. Skipping WhatsApp notification.`);
      }

      // 2.5 Dispatch Telegram notification if enabled for this service AND contact has conectadotelegram = 'S'
      if (shouldTelegram) {
        if (contact.conectadotelegram !== 'S') {
          this.logger.log(
            `[Telegram] Contact ${contact.id} (${contact.name}) has conectadotelegram='${contact.conectadotelegram || 'N'}' (!== 'S'). REGLA OBLIGATORIA: skipping Telegram confirmation for appt ${appt.id}.`,
          );
        } else if (!contact.telegramChatId) {
          this.logger.warn(
            `[Telegram] Contact ${contact.id} (${contact.name}) has conectadotelegram='S' but NO telegramChatId. Skipping Telegram confirmation.`,
          );
        } else if (contact.telegramBlocked || contact.bloqueado === 'S' || contact.optedOut || contact.anonymizedAt) {
          this.logger.log(
            `[Telegram] Contact ${contact.id} (${contact.name}) is blocked or opted out. Skipping Telegram confirmation for appt ${appt.id}.`,
          );
        } else if (this.telegramService) {
          const tgDebounceKey = `telegram:${appt.id}:${decision}:${contact.telegramChatId}`;
          const lastTgSent = this.recentDispatches.get(tgDebounceKey);
          if (lastTgSent && Date.now() - lastTgSent < 15000) {
            this.logger.log(
              `[Telegram] Skipping duplicate ${decision} Telegram message to ${contact.telegramChatId} for appt ${appt.id} (sent < 15s ago).`,
            );
          } else {
            this.recentDispatches.set(tgDebounceKey, Date.now());
            const tgRes = await this.telegramService
              .sendAutomatedTextMessage({
                agentKey: appt.agentKey || 'booking',
                contact,
                body: chatMessageText,
              })
              .catch((err) => {
                this.logger.warn(
                  `[Telegram] Error sending Telegram notification to ${contact.telegramChatId} for appt ${appt.id}: ${err}`,
                );
                return { ok: false, error: String(err) };
              });
            this.logger.log(
              `[Telegram] Notification result for appt ${appt.id} (contact ${contact.id}): ${JSON.stringify(tgRes)}`,
            );
          }
        }
      } else {
        this.logger.log(
          `[Telegram] Service "${appt.service}" has notifyByTelegram=false. Skipping Telegram notification.`,
        );
      }

      // Sincronizar y registrar el mensaje en la conversación del CRM / Inbox
      try {
        const conv = await this.conversationsRepo?.findOne({
          where: [{ contactId: contact.id }],
          order: { updatedAt: 'DESC' },
        });

        const threadId =
          conv?.threadId ||
          (contact.phone ? `booking:${contact.phone}` : `booking:${contact.id}`);
        const channel =
          conv?.channel === MessageChannel.WHATSAPP || contact.phone
            ? MessageChannel.WHATSAPP
            : MessageChannel.WIDGET;

        if (chatMessageText && this.messagesService) {
          const savedMsg = await this.messagesService.saveMessage({
            contactId: contact.id,
            threadId,
            direction: MessageDirection.OUTBOUND,
            channel,
            body: chatMessageText,
            status: MessageStatus.SENT,
          });

          this.eventEmitter.emit('message.received', {
            id: savedMsg.id,
            threadId,
            body: chatMessageText,
          });
          this.eventEmitter.emit('messages.created', savedMsg);
        }
      } catch (convErr) {
        this.logger.debug(`Could not append decision message to conversation: ${convErr}`);
      }

      // Dispatch SMS Webhook for n8n / C# notification system
      let smsText = '';
      const isResched = isRescheduled || Boolean(appt.notes && /reprogramad/i.test(appt.notes));
      if (decision === 'pending_approval') {
        if (isProvisional) {
          smsText = `Hola ${contact.name || ''}, tu solicitud de plaza prioritaria para ${appt.service} (${formattedDate}) ha sido recibida (fecha provisional). Centro Salvadora.`;
        } else {
          smsText = isVirtual
            ? `Hola ${contact.name || ''}, tu solicitud online para ${appt.service} el ${formattedDate} ha sido recibida y está pendiente de confirmación de la terapeuta. Te enviaremos el enlace de la videollamada una vez aprobada. Centro Salvadora.`
            : `Hola ${contact.name || ''}, tu solicitud para ${appt.service} el ${formattedDate} ha sido recibida y está pendiente de confirmación de la terapeuta (Salvadora Conesa Martinez). Centro de Yoga Salvadora Conesa.`;
        }
      } else if (decision === 'accepted' && isResched) {
        if (isProvisional) {
          smsText = `Hola ${contact.name || ''}, cambio registrado: tu plaza prioritaria de ${appt.service} es para el ${formattedDate} (fecha provisional). Centro Salvadora.`;
        } else {
          const calCode = (appt.calMeetingUrl || '').split('/').pop() || 'sala';
          smsText = isVirtual
            ? `Hola ${contact.name || ''}, confirmamos el cambio de tu cita online de ${appt.service}: tu nuevo horario es el ${formattedDate} a las ${formattedStartTime}. Videollamada Cal.com (sala ${calCode}, acceso directo en tu email y whatsapp). Centro Salvadora.`
            : `Hola ${contact.name || ''}, confirmamos el cambio de tu cita para ${appt.service}: tu nuevo horario es el ${formattedDate} a las ${formattedStartTime}. Centro de Yoga Salvadora Conesa.`;
        }
      } else if (decision === 'accepted') {
        if (isProvisional) {
          smsText = `Hola ${contact.name || ''}, tu plaza prioritaria para ${appt.service} (${formattedDate}) ha quedado reservada. Fecha provisional: te avisaremos al confirmarse la fecha definitiva. Centro Salvadora.`;
        } else {
          const calCode = (appt.calMeetingUrl || '').split('/').pop() || 'sala';
          smsText = isVirtual
            ? `Hola ${contact.name || ''}, confirmamos tu cita online de ${appt.service} el ${formattedDate} a las ${formattedStartTime}. Videollamada Cal.com (sala ${calCode}, acceso directo en tu email y whatsapp). Centro Salvadora.`
            : `Hola ${contact.name || ''}, tu cita para ${appt.service} el ${formattedDate} a las ${formattedStartTime} ha sido confirmada en Centro de Yoga Salvadora Conesa. ¡Te esperamos!`;
        }
      } else if (decision === 'reschedule_requested') {
        smsText = `Hola ${contact.name || ''}, para tu cita de ${appt.service} el ${formattedDate}, solicitamos cambiar de fecha u horario. Motivo: ${rejectionReason || 'No disponible'}`;
      } else if (decision === 'cancelled') {
        smsText = `Hola ${contact.name || ''}, confirmamos la cancelación de tu cita para ${appt.service} prevista para el ${formattedDate}.`;
      } else {
        smsText = `Hola ${contact.name || ''}, lamentamos informarte de que tu solicitud para ${appt.service} el ${formattedDate} no ha podido ser confirmada.`;
      }

      // Direct Zadarma SMS dispatch if enabled for this service and contact has phone
      if (shouldSms && contact.phone && this.zadarmaSms) {
        const smsDebounceKey = `sms:${appt.id}:${decision}:${contact.phone.replace(/\D/g, '')}`;
        const lastSmsSent = this.recentDispatches.get(smsDebounceKey);
        if (lastSmsSent && Date.now() - lastSmsSent < 15000) {
          this.logger.log(`[SMS] Skipping duplicate ${decision} SMS to ${contact.phone} for appt ${appt.id} (sent < 15s ago).`);
        } else {
          this.recentDispatches.set(smsDebounceKey, Date.now());
          try {
            this.logger.log(`[SMS] Dispatching Zadarma SMS for appointment ${appt.id} (${decision}) to ${contact.phone}...`);
            let sender: string | undefined;
            try {
              const vapiAcc = await this.appointmentsRepo.manager
                ?.getRepository(VapiAccount)
                ?.findOne({ where: {} })
                .catch(() => null);
              if (vapiAcc?.zadarmaSenderId) {
                sender = vapiAcc.zadarmaSenderId;
              }
            } catch {
              /* ignore */
            }

            const smsResult = await this.zadarmaSms.sendSms({
              number: contact.phone,
              message: smsText,
              sender,
              contactId: contact.id,
              appointmentId: appt.id,
            });
            this.logger.log(`[SMS] Zadarma SMS result for appt ${appt.id}: ${JSON.stringify(smsResult)}`);
          } catch (smsErr) {
            this.logger.error(`Could not dispatch Zadarma SMS for appointment ${appt.id}: ${smsErr}`);
          }
        }
      } else {
        this.logger.log(
          `[SMS] Zadarma SMS skipped for appt ${appt.id}: shouldSms=${shouldSms}, hasPhone=${Boolean(contact.phone)}, hasZadarmaSms=${Boolean(this.zadarmaSms)}`,
        );
      }

      await this.dispatchSmsWebhook({
        event: `appointment.${decision}`,
        decision,
        appointmentId: appt.id,
        service: appt.service,
        startsAt: appt.startsAt,
        endsAt: appt.endsAt,
        formattedDate,
        formattedTime,
        contact: {
          id: contact.id,
          name: contact.name,
          phone: contact.phone,
          email: contact.email,
        },
        smsText,
        manager: effectiveManager,
        rejectionReason,
      }).catch(() => null);
    } catch (err) {
      this.logger.error(`Error notifying student about appointment ${appt.id}: ${err}`);
    }
  }

  /**
   * Notifica por correo electrónico a la terapeuta / responsable del servicio
   * de una nueva cita registrada en estado PENDING_APPROVAL para su revisión y confirmación.
   */
  private async notifyTherapistPendingApproval(
    appt: Appointment,
    serviceEntity?: Service | null,
  ): Promise<void> {
    try {
      const contact =
        appt.contact ||
        (await this.contactsRepo.findOne({ where: { id: appt.contactId } }));

      let effectiveSvc = serviceEntity;
      if (!effectiveSvc && appt.serviceId) {
        effectiveSvc = await this.servicesRepo
          .findOne({
            where: { id: appt.serviceId },
            relations: ['manager'],
          })
          .catch(() => null);
      }
      if (!effectiveSvc && appt.service) {
        effectiveSvc = await this.servicesRepo
          .findOne({
            where: { name: appt.service },
            relations: ['manager'],
          })
          .catch(() => null);
      }

      const isGestalt =
        /gestalt/i.test(appt.service || '') ||
        /gestalt/i.test(effectiveSvc?.name || '');
      const therapistEmail =
        effectiveSvc?.manager?.email ||
        (isGestalt ? 'salvadoraconesa@gmail.com' : 'salvadoraconesa@gmail.com');
      const therapistName =
        effectiveSvc?.manager?.name ||
        (isGestalt ? 'Salvadora Conesa Martinez' : 'Terapeuta / Responsable');

      if (!therapistEmail) {
        this.logger.warn(
          `[Email Therapist] No therapist email configured for appointment ${appt.id}. Skipping notification.`,
        );
        return;
      }

      const startsAtDate = new Date(appt.startsAt);
      const endsAtDate = appt.endsAt ? new Date(appt.endsAt) : null;
      const formattedDate = startsAtDate.toLocaleDateString('es-ES', {
        timeZone: 'Europe/Madrid',
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      });
      const formattedStartTime = startsAtDate.toLocaleTimeString('es-ES', {
        timeZone: 'Europe/Madrid',
        hour: '2-digit',
        minute: '2-digit',
      });
      const formattedEndTime = endsAtDate
        ? endsAtDate.toLocaleTimeString('es-ES', {
            timeZone: 'Europe/Madrid',
            hour: '2-digit',
            minute: '2-digit',
          })
        : '';
      const formattedTime = formattedEndTime
        ? `${formattedStartTime} a ${formattedEndTime}`
        : formattedStartTime;

      const allowsVirtual = effectiveSvc?.allowedModalities?.includes('virtual') ?? (/gestalt/i.test(appt.service || ''));
      const isVirtual =
        allowsVirtual &&
        (appt.modality === 'virtual' ||
          appt.modality === 'online' ||
          /online|virtual|videollamada/i.test(appt.notes || '') ||
          /online|virtual|videollamada/i.test(appt.reason || ''));

      const modalityText = isVirtual
        ? 'Online (Videollamada)'
        : 'Presencial en el centro';
      const clientName = contact?.name || 'Cliente / Alumno';
      const clientPhone = contact?.phone || 'No facilitado';
      const clientEmail = contact?.email || 'No facilitado';
      const reasonOrNotes =
        appt.reason || appt.notes || '(Sin notas adicionales)';

      const subject = `🔔 Nueva solicitud de cita pendiente de aprobación: ${appt.service} - ${clientName}`;

      const meetingUrlSection =
        isVirtual && appt.calMeetingUrl
          ? `
            <div style="margin: 14px 0; padding: 12px; background-color: #f0fdf4; border: 1px dashed #22c55e; border-radius: 6px;">
              <p style="margin: 0; font-size: 13px; color: #15803d; font-weight: bold;">🎥 Sala virtual reservada (Cal.com para la terapeuta):</p>
              <p style="margin: 4px 0 0 0;"><a href="${appt.calMeetingUrl}" style="color: #16a34a; font-weight: bold; word-break: break-all;">${appt.calMeetingUrl}</a></p>
              <p style="margin: 4px 0 0 0; font-size: 11px; color: #6b7280;">(El alumno/paciente aún NO tiene este enlace; se le enviará automáticamente en cuanto apruebes la cita en el CRM).</p>
            </div>
          `
          : '';

      const emailHtml = `
        <div style="font-family: Arial, sans-serif; color: #1f2937; max-width: 620px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 10px; padding: 24px; background-color: #ffffff;">
          <div style="text-align: center; margin-bottom: 20px; border-bottom: 1px solid #f3f4f6; padding-bottom: 16px;">
            <h2 style="color: #d97706; margin: 0; font-size: 22px;">Nueva Solicitud de Cita Pendiente de Aprobación</h2>
            <p style="margin: 6px 0 0 0; color: #6b7280; font-size: 14px;">Centro de Yoga Salvadora Conesa & CRM</p>
          </div>

          <p style="font-size: 15px;">Hola <strong>${therapistName}</strong>,</p>
          <p style="font-size: 14px; color: #374151;">Has recibido una nueva solicitud de cita para <strong>${appt.service}</strong> que requiere tu revisión y confirmación previa.</p>

          <div style="background-color: #fffbeb; border: 1px solid #fde68a; padding: 16px; border-radius: 8px; margin: 16px 0;">
            <p style="margin: 6px 0;">👤 <strong>Paciente / Cliente:</strong> ${clientName}</p>
            <p style="margin: 6px 0;">📞 <strong>Teléfono:</strong> <a href="tel:${clientPhone}" style="color: #2563eb;">${clientPhone}</a></p>
            <p style="margin: 6px 0;">✉️ <strong>Email:</strong> ${clientEmail !== 'No facilitado' ? `<a href="mailto:${clientEmail}" style="color: #2563eb;">${clientEmail}</a>` : 'No facilitado'}</p>
            <hr style="border: none; border-top: 1px solid #fef3c7; margin: 10px 0;" />
            <p style="margin: 6px 0;">📌 <strong>Servicio:</strong> ${appt.service}</p>
            <p style="margin: 6px 0;">📅 <strong>Fecha solicitada:</strong> ${formattedDate}</p>
            <p style="margin: 6px 0;">⏰ <strong>Horario propuesto:</strong> ${formattedTime}</p>
            <p style="margin: 6px 0;">📍 <strong>Modalidad:</strong> ${modalityText}</p>
            <p style="margin: 6px 0;">📝 <strong>Motivo / Indicaciones:</strong> ${reasonOrNotes}</p>
            ${meetingUrlSection}
          </div>

          <p style="font-size: 14px; color: #374151;">Para aprobar, reprogramar o rechazar esta solicitud, accede al calendario de tu <strong>CRM</strong>.</p>
          <p style="font-size: 13px; color: #6b7280; margin-top: 20px; border-top: 1px solid #f3f4f6; padding-top: 14px;">Notificación automática del sistema de reservas.</p>
        </div>
      `;

      const plainText = `Nueva solicitud de cita para ${appt.service} de ${clientName} (${clientPhone}, ${clientEmail}) para el ${formattedDate} de ${formattedTime} (${modalityText}). Motivo: ${reasonOrNotes}. Accede al CRM para aprobarla o gestionarla.`;

      this.logger.log(
        `[Email Therapist] Sending pending_approval alert to therapist ${therapistEmail} for appt ${appt.id}...`,
      );
      await this.emailService.sendNotification(
        therapistEmail,
        therapistName,
        subject,
        emailHtml,
        plainText,
        undefined,
        appt.contactId,
      ).catch((err) => {
        this.logger.error(
          `[Email Therapist] Failed to send email to therapist ${therapistEmail}: ${err}`,
        );
      });
    } catch (err) {
      this.logger.error(`[Email Therapist] Error in notifyTherapistPendingApproval: ${err}`);
    }
  }

  /**
   * Dispatches outgoing webhook to n8n (or C# service) for SMS notifications.
   */
  private async dispatchSmsWebhook(payload: {
    event: string;
    decision: 'accepted' | 'rejected' | 'reschedule_requested' | 'cancelled' | 'pending_approval';
    appointmentId: string;
    service: string;
    startsAt: Date | string;
    endsAt?: Date | string | null;
    formattedDate: string;
    formattedTime: string;
    contact: {
      id: string;
      name: string;
      phone: string | null;
      email: string | null;
    };
    smsText: string;
    manager: string;
    rejectionReason?: string;
  }): Promise<void> {
    let webhookUrl = process.env.N8N_SMS_WEBHOOK_URL || process.env.SMS_WEBHOOK_URL;
    
    if (!webhookUrl) {
      try {
        const vapiAcc = await this.appointmentsRepo.manager
          .getRepository(VapiAccount)
          .findOne({ where: {} });
        if (vapiAcc?.smsWebhookUrl) {
          webhookUrl = vapiAcc.smsWebhookUrl;
        }
      } catch {
        // ignore if not found
      }
    }

    if (!webhookUrl || webhookUrl.trim() === '') {
      return;
    }
    if (!payload.contact.phone) {
      return;
    }
    try {
      this.logger.log(`Dispatching SMS webhook to n8n (${webhookUrl}) for contact ${payload.contact.phone}`);
      const res = await fetch(webhookUrl.trim(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'CRM-Salvadora-SMS/1.0',
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        this.logger.warn(`n8n SMS Webhook returned status ${res.status}: ${await res.text().catch(() => '')}`);
      } else {
        this.logger.log(`n8n SMS Webhook delivered successfully (${res.status})`);
      }
    } catch (err: any) {
      this.logger.error(`Failed to dispatch SMS webhook to n8n: ${err?.message || err}`);
    }
  }

  /** Logical cancellation — preserves the row (and its history) instead of deleting. */
  async cancel(
    id: string,
    cancelledBy: string,
    reason?: string,
  ): Promise<Appointment> {
    const appt = await this.findOne(id);
    const endRef = appt.endsAt ?? appt.startsAt;
    if (endRef && new Date(endRef).getTime() <= Date.now()) {
      throw new BadRequestException(
        'No se puede cancelar una cita que ya ha finalizado en el tiempo.',
      );
    }
    if (appt.status !== AppointmentStatus.CANCELLED) {
      appt.status = AppointmentStatus.CANCELLED;
      appt.cancelledAt = new Date();
      appt.cancelledBy = cancelledBy;
      appt.cancellationReason = reason ?? null;
      await this.appointmentsRepo.save(appt);

      if (appt.calBookingUid) {
        this.calcomService.cancelBooking(appt.calBookingUid, reason).catch((err) => {
          console.warn('Cal.com booking cancellation warning:', err);
        });
      }

      this.eventEmitter.emit('appointment.created', appt);

      // Notify student via Email and WhatsApp
      let serviceEntity: Service | null = null;
      if (appt.service) {
        serviceEntity = await this.servicesRepo
          .findOne({
            where: { name: appt.service },
            relations: ['manager'],
          })
          .catch(() => null);
      }
      await this.notifyStudentDecision(
        appt,
        'cancelled',
        serviceEntity?.manager?.name || cancelledBy || 'Salvadora Conesa Martinez',
        reason,
      ).catch((err) => {
        this.logger.error(`Error notifying student on cancel: ${err}`);
      });
    }
    return appt;
  }

  // ─── Validation helpers ───

  private assertValidWindow(
    startsAt: Date,
    endsAt: Date,
    opts: { mustBeFuture: boolean },
  ): void {
    if (isNaN(startsAt.getTime()) || isNaN(endsAt.getTime())) {
      throw new BadRequestException('Las fechas de la cita no son válidas.');
    }
    if (endsAt.getTime() <= startsAt.getTime()) {
      throw new BadRequestException(
        'La hora de fin debe ser posterior a la de inicio.',
      );
    }
    // 60s of grace to avoid rejecting "now" due to request latency.
    if (opts.mustBeFuture && startsAt.getTime() < Date.now() - 60_000) {
      throw new BadRequestException('No se puede crear una cita en el pasado.');
    }
  }

  /**
   * Reject a booking that exceeds the capacity for an existing non-cancelled appointment slot
   * on the SAME calendar OR across any service managed by the same responsible manager,
   * AND reject duplicate bookings for the SAME contact at the same time.
   */
  private async checkOverlap(
    repo: Repository<Appointment>,
    startsAt: Date,
    endsAt: Date,
    excludeId?: string,
    calendarId = 'default',
    serviceId?: string | null,
    serviceName?: string | null,
    contactId?: string | null,
  ): Promise<void> {
    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let managerServiceIds: string[] = [];
    let targetService: Service | null = null;

    if (serviceId && UUID_REGEX.test(serviceId)) {
      targetService = await this.servicesRepo
        .findOne({ where: { id: serviceId } })
        .catch(() => null);
    }
    if (!targetService && serviceName) {
      targetService = await this.servicesRepo
        .findOne({ where: { name: serviceName } })
        .catch(() => null);
      if (!targetService) {
        targetService = await this.servicesRepo
          .findOne({ where: { name: ILike(`%${serviceName}%`) } })
          .catch(() => null);
      }
    }

    const effectiveSvcName = serviceName || targetService?.name || '';
    const isYoga = /yoga/i.test(effectiveSvcName);
    const isMeditacion = /meditaci/i.test(effectiveSvcName) && !/gong|sonor/i.test(effectiveSvcName);
    const isGongOrPuja = /gong|puja/i.test(effectiveSvcName);
    const isGestalt = /gestalt/i.test(effectiveSvcName);
    const isYogaOrGroup =
      isYoga ||
      isMeditacion ||
      isGongOrPuja ||
      /taller|grupal/i.test(effectiveSvcName) ||
      Boolean(targetService?.maxCapacity && targetService.maxCapacity > 1);

    const isProvisional =
      startsAt.getFullYear() >= 2099 ||
      targetService?.sinfechadefinitiva === 'S';

    // 1. Prevent the SAME contact from booking two simultaneous appointments (e.g. Constelar + Participante, 1 clase + 2 clases, etc.)
    if (contactId) {
      const conflictQb = repo
        .createQueryBuilder('a')
        .where('a.contactId = :contactId', { contactId })
        .andWhere('a.status NOT IN (:...nonBlocking)', {
          nonBlocking: [AppointmentStatus.CANCELLED],
        })
        .andWhere('a.startsAt < :endsAt', { endsAt })
        .andWhere('a.endsAt > :startsAt', { startsAt })
        .andWhere(excludeId ? 'a.id != :excludeId' : '1=1', { excludeId });

      const contactConflicts: Appointment[] = conflictQb.getMany
        ? await conflictQb.getMany()
        : [await conflictQb.getOne()].filter(Boolean) as Appointment[];

      for (const conflict of contactConflicts) {
        const conflictIsProvisional =
          new Date(conflict.startsAt).getFullYear() >= 2099;

        if (isProvisional || conflictIsProvisional) {
          // Priority bookings for services with provisional / unconfirmed dates (year >= 2099 or sinfechadefinitiva)
          // do NOT conflict across different services. A customer can have priority bookings for Baño de Gong AND Constelaciones, etc.
          const isSameService =
            (targetService?.id && conflict.serviceId === targetService.id) ||
            (conflict.service && effectiveSvcName && conflict.service.trim().toLowerCase() === effectiveSvcName.trim().toLowerCase());

          if (!isSameService) {
            continue; // Not a conflict! Independent priority reservations for different services
          }
        }

        throw new ConflictException(
          `Este contacto ya tiene una reserva activa para «${conflict.service}» en ese mismo horario. No es posible agendar citas simultáneas para la misma persona.`,
        );
      }
    }

    if (targetService?.managerId) {
      const sharedServices = await this.servicesRepo.find({
        where: { managerId: targetService.managerId },
        select: ['id'],
      });
      managerServiceIds = sharedServices.map((s) => s.id);
    }

    let maxCapacity = 1;
    if (isYoga) {
      maxCapacity =
        targetService?.maxCapacity && targetService.maxCapacity > 1
          ? targetService.maxCapacity
          : 20;
    } else if (isMeditacion) {
      maxCapacity =
        targetService?.maxCapacity && targetService.maxCapacity > 1
          ? targetService.maxCapacity
          : 28;
    } else if (isGongOrPuja) {
      maxCapacity =
        targetService?.maxCapacity && targetService.maxCapacity > 1
          ? targetService.maxCapacity
          : 30;
    } else if (targetService?.maxCapacity && targetService.maxCapacity > 1) {
      maxCapacity = targetService.maxCapacity;
    } else if (isYogaOrGroup) {
      maxCapacity = 20;
    }

    const qb = repo
      .createQueryBuilder('a')
      .where('a.status NOT IN (:...nonBlocking)', {
        nonBlocking: [
          AppointmentStatus.CANCELLED,
          AppointmentStatus.PENDING_APPROVAL,
        ],
      })
      .andWhere('a.startsAt < :endsAt', { endsAt })
      .andWhere('a.endsAt > :startsAt', { startsAt });

    if (isProvisional) {
      // For provisional bookings without fixed date (year >= 2099 or sinfechadefinitiva),
      // only count appointments for the SAME service towards maxCapacity.
      if (targetService?.id) {
        qb.andWhere('(a.serviceId = :svcId OR a.service ILIKE :svcName)', {
          svcId: targetService.id,
          svcName: `%${serviceName || targetService.name}%`,
        });
      } else if (serviceName) {
        qb.andWhere('a.service ILIKE :svcName', {
          svcName: `%${serviceName}%`,
        });
      }
    } else if (isYoga) {
      // Clases de Yoga: NUNCA se ven limitadas porque el profesor tenga otra cita a esa hora
      // sino por el aforo máximo de alumnos por grupo (20 plazas).
      // Se contabilizan conjuntamente todas las modalidades de Yoga (1 clase, 2 clases, suelta, prueba, recuperación).
      qb.andWhere('(a.service ILIKE :yogaPattern OR a.calendarId = :yogaCal)', {
        yogaPattern: '%yoga%',
        yogaCal: targetService?.calendarId || 'cal-hatha-yoga',
      });
    } else if (isMeditacion) {
      // Clases de Meditación: NUNCA se ven limitadas porque el profesor tenga otra cita a esa hora
      // sino por el aforo máximo de alumnos por grupo (28 plazas).
      // Se contabilizan conjuntamente todas las modalidades de Meditación.
      qb.andWhere('(a.service ILIKE :medPattern OR a.calendarId = :medCal)', {
        medPattern: '%meditaci%',
        medCal: targetService?.calendarId || 'cal-meditacion',
      });
    } else if (isYogaOrGroup || maxCapacity > 1) {
      // Para otros eventos o talleres grupales (Gongs, talleres, etc.)
      if (targetService?.id) {
        qb.andWhere('(a.serviceId = :svcId OR a.service ILIKE :svcName)', {
          svcId: targetService.id,
          svcName: `%${serviceName || targetService.name}%`,
        });
      } else if (serviceName) {
        qb.andWhere('a.service ILIKE :svcName', {
          svcName: `%${serviceName}%`,
        });
      }
    } else if (isGestalt) {
      qb.andWhere('(a.calendarId = :calendarId OR a.service ILIKE :gestaltPattern)', {
        calendarId,
        gestaltPattern: '%gestalt%',
      });
    } else if (managerServiceIds.length > 0) {
      qb.andWhere(
        '(a.calendarId = :calendarId OR a.serviceId IN (:...managerServiceIds))',
        { calendarId, managerServiceIds },
      );
    } else {
      qb.andWhere('a.calendarId = :calendarId', { calendarId });
    }

    if (excludeId) qb.andWhere('a.id != :excludeId', { excludeId });
    const conflicts = await qb.getCount();
    if (conflicts >= maxCapacity) {
      const message =
        maxCapacity > 1
          ? `Ese horario ya ha alcanzado el aforo máximo permitido (${maxCapacity} plazas ocupadas). Elige otro hueco libre.`
          : 'Ese horario ya está ocupado en este calendario o por el responsable del servicio. Elige otro hueco libre.';
      throw new ConflictException(message);
    }
  }

  async countToday(
    timezone = process.env.BUSINESS_TIMEZONE || 'Europe/Madrid',
    managerId?: string,
  ): Promise<number> {
    const { start, end } = businessDayWindow(new Date(), timezone);
    return (
      await this.findAll(start.toISOString(), end.toISOString(), {
        status: AppointmentStatus.SCHEDULED,
        managerId,
      })
    ).length;
  }

  async countPending(managerId?: string): Promise<number> {
    return (
      await this.findAll(undefined, undefined, {
        status: AppointmentStatus.PENDING_APPROVAL,
        managerId,
      })
    ).length;
  }

  async findToday(
    timezone = process.env.BUSINESS_TIMEZONE || 'Europe/Madrid',
    managerId?: string,
  ): Promise<Appointment[]> {
    const { start, end } = businessDayWindow(new Date(), timezone);
    return this.findAll(start.toISOString(), end.toISOString(), { managerId });
  }

  async findUpcoming(limit = 5, managerId?: string): Promise<Appointment[]> {
    const all = await this.findAll(new Date().toISOString(), undefined, {
      status: AppointmentStatus.SCHEDULED,
      managerId,
    });
    return all.slice(0, limit);
  }

  async getAvailableSlots(
    date: Date,
    durationMinutes: number,
    workingHours: WorkingHourSlot[],
    timezone = 'Europe/Madrid',
    now = new Date(),
    calendarId = 'default',
    serviceId?: string,
    serviceName?: string,
  ): Promise<TimeSlot[]> {
    const [settings] = await this.settingsRepo.find({ take: 1 }).catch(() => []);
    if (settings?.serviciosEnMantenimiento === 'S') {
      return [];
    }

    // Day window in the business timezone
    const zoned = new TZDate(date.getTime(), timezone);
    const dayStart = new TZDate(zoned.getFullYear(), zoned.getMonth(), zoned.getDate(), 0, 0, timezone);
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let managerServiceIds: string[] = [];
    let targetService: Service | null = null;
    if (serviceId && UUID_REGEX.test(serviceId)) {
      targetService = await this.servicesRepo
        .findOne({ where: { id: serviceId } })
        .catch(() => null);
    }
    if (!targetService && serviceName) {
      targetService = await this.servicesRepo
        .findOne({ where: { name: serviceName } })
        .catch(() => null);
      if (!targetService) {
        targetService = await this.servicesRepo
          .findOne({ where: { name: ILike(`%${serviceName}%`) } })
          .catch(() => null);
      }
    }

    if (targetService) {
      if ((targetService as any).isActive === false) {
        return [];
      }
      const dayYmd = format(zoned, 'yyyy-MM-dd');
      const from = targetService.fechaDesde || '2000-01-01';
      const until = targetService.fechaHasta || '2099-12-31';
      if (dayYmd < from || dayYmd > until) {
        return [];
      }
    }

    const effectiveSvcName = serviceName || targetService?.name || '';
    const isYoga = /yoga/i.test(effectiveSvcName);
    const isMeditacion = /meditaci/i.test(effectiveSvcName) && !/gong|sonor/i.test(effectiveSvcName);
    const isGongOrPuja = /gong|puja/i.test(effectiveSvcName);
    const isGestalt = /gestalt/i.test(effectiveSvcName);
    const isYogaOrGroup =
      isYoga ||
      isMeditacion ||
      isGongOrPuja ||
      /taller|grupal/i.test(effectiveSvcName) ||
      Boolean(targetService?.maxCapacity && targetService.maxCapacity > 1);

    let maxCapacity = 1;
    if (isYoga) {
      maxCapacity =
        targetService?.maxCapacity && targetService.maxCapacity > 1
          ? targetService.maxCapacity
          : 20;
    } else if (isMeditacion) {
      maxCapacity =
        targetService?.maxCapacity && targetService.maxCapacity > 1
          ? targetService.maxCapacity
          : 28;
    } else if (isGongOrPuja) {
      maxCapacity =
        targetService?.maxCapacity && targetService.maxCapacity > 1
          ? targetService.maxCapacity
          : 30;
    } else if (targetService?.maxCapacity && targetService.maxCapacity > 1) {
      maxCapacity = targetService.maxCapacity;
    } else if (isYogaOrGroup) {
      maxCapacity = 20;
    }

    if (targetService?.calendarId) calendarId = targetService.calendarId;
    if (targetService?.managerId) {
      const sharedServices = await this.servicesRepo.find({
        where: { managerId: targetService.managerId },
        select: ['id'],
      });
      managerServiceIds = sharedServices.map((s) => s.id);
    }

    const qb = this.appointmentsRepo
      .createQueryBuilder('a')
      .where('a.startsAt BETWEEN :start AND :end', {
        start: new Date(dayStart.getTime()),
        end: dayEnd,
      })
      .andWhere('a.status NOT IN (:...nonBlocking)', {
        nonBlocking: [AppointmentStatus.CANCELLED],
      });

    if (isYogaOrGroup) {
      qb.andWhere(
        '(a.calendarId = :calendarId OR a.serviceId = :serviceId OR a.service ILIKE :serviceName)',
        {
          calendarId,
          serviceId: targetService?.id || 'none',
          serviceName: `%${effectiveSvcName}%`,
        },
      );
    } else if (isGestalt) {
      qb.andWhere('(a.calendarId = :calendarId OR a.service ILIKE :gestaltPattern)', {
        calendarId,
        gestaltPattern: '%gestalt%',
      });
    } else if (managerServiceIds.length > 0) {
      qb.andWhere(
        '(a.calendarId = :calendarId OR a.serviceId IN (:...managerServiceIds))',
        {
          calendarId,
          managerServiceIds,
        },
      );
    } else {
      qb.andWhere('a.calendarId = :calendarId', { calendarId });
    }

    const existing = await qb.getMany();

    // Enforce official service timetables strictly across all channels (VAPI, WhatsApp, Landing)
    const isHathaYoga = isYoga;

    const HATHA_YOGA_TIMETABLE: Record<number, string[]> = {
      2: ['09:45', '11:15', '17:00', '18:30', '20:00'], // Martes
      3: ['20:15'],                                     // Miércoles
      4: ['09:45', '11:15', '16:00', '17:30', '19:00'], // Jueves
    };

    const MEDITACION_TIMETABLE: Record<number, string[]> = {
      2: ['09:15'],
      4: ['09:15'],
    };

    if (isGestalt) {
      const targetDay = zoned.getDay();
      if (targetDay !== 1 && targetDay !== 3) {
        return [];
      }
      const gestaltWorkingHours: WorkingHourSlot[] = [
        { day: 1, open: '09:00', close: '14:00' },
        { day: 1, open: '16:00', close: '21:00' },
        { day: 3, open: '09:00', close: '14:00' },
        { day: 3, open: '16:00', close: '21:00' },
      ];
      // Para la disponibilidad de Gestalt, solo bloquean citas del mismo calendario o sesiones de terapia individual
      const gestaltAppts = existing.filter(
        (a) => a.calendarId === calendarId || /gestalt/i.test(a.service),
      );
      return computeFreeSlots(date, durationMinutes, gestaltWorkingHours, gestaltAppts, {
        timezone,
        now,
        maxCapacity: 1,
      });
    }

    const effectiveTimetable =
      isHathaYoga
        ? HATHA_YOGA_TIMETABLE
        : isMeditacion
        ? MEDITACION_TIMETABLE
        : !isGestalt && targetService?.weeklySchedule && Object.keys(targetService.weeklySchedule).length > 0
        ? targetService.weeklySchedule
        : null;

    if (effectiveTimetable) {
      const targetDay = zoned.getDay();
      const allowed = effectiveTimetable[targetDay] || [];
      const slots: TimeSlot[] = [];
      const durationMs = durationMinutes * 60 * 1000;
      const activeAppts = existing.filter(
        (a) => a.status !== AppointmentStatus.CANCELLED,
      );

      for (const timeStr of allowed) {
        const [h, m] = timeStr.split(':').map(Number);
        const slotStart = new TZDate(
          zoned.getFullYear(),
          zoned.getMonth(),
          zoned.getDate(),
          h,
          m,
          timezone,
        );
        const slotEnd = new Date(slotStart.getTime() + durationMs);

        const isPast = slotStart.getTime() <= now.getTime();
        const overlappingCount = activeAppts.filter(
          (a) =>
            new Date(a.startsAt).getTime() < slotEnd.getTime() &&
            new Date(a.endsAt).getTime() > slotStart.getTime(),
        ).length;

        if (!isPast && overlappingCount < maxCapacity) {
          slots.push({
            startsAt: new Date(slotStart.getTime()),
            endsAt: slotEnd,
          });
        }
      }
      return slots;
    }

    // If targetService is an event, handle event editions or specific schedule
    if (targetService?.serviceType === 'event') {
      const editions = this.eventEditionsRepo
        ? await this.eventEditionsRepo.find({
            where: {
              serviceId: targetService.id,
              status: In([EventEditionStatus.PROVISIONAL, EventEditionStatus.CONFIRMED]),
            },
            order: { createdAt: 'ASC' },
          }).catch(() => [])
        : [];

      const slots: TimeSlot[] = [];
      const targetDayYmd = format(zoned, 'yyyy-MM-dd');

      for (const edition of editions) {
        if (edition.isDateDefinite && edition.startsAt) {
          const edZoned = new TZDate(edition.startsAt.getTime(), timezone);
          const edYmd = format(edZoned, 'yyyy-MM-dd');
          if (edYmd === targetDayYmd) {
            const count = await this.appointmentsRepo.count({
              where: {
                editionId: edition.id,
                status: Not(AppointmentStatus.CANCELLED),
              },
            });
            const cap = edition.maxCapacity || targetService.maxCapacity || 30;
            if (count < cap && edition.startsAt.getTime() > now.getTime()) {
              slots.push({
                startsAt: edition.startsAt,
                endsAt: edition.endsAt || new Date(edition.startsAt.getTime() + durationMinutes * 60 * 1000),
              });
            }
          }
        }
      }

      if (editions.length > 0) {
        return slots;
      }

      // If no editions configured yet, check if scheduleText indicates recurring days (e.g. Sábados 10:00 a 14:00)
      if (targetService.scheduleText) {
        const parsed = parseWeeklyScheduleFromText(targetService.scheduleText);
        if (parsed && Object.keys(parsed).length > 0) {
          const targetDay = zoned.getDay();
          const allowed = parsed[targetDay] || [];
          for (const timeStr of allowed) {
            const [h, m] = timeStr.split(':').map(Number);
            const slotStart = new TZDate(zoned.getFullYear(), zoned.getMonth(), zoned.getDate(), h, m, timezone);
            const slotEnd = new Date(slotStart.getTime() + durationMinutes * 60 * 1000);
            if (slotStart.getTime() > now.getTime()) {
              slots.push({ startsAt: new Date(slotStart.getTime()), endsAt: slotEnd });
            }
          }
          return slots;
        }
      }

      // For an event without fixed schedule or date, do NOT return random 15-minute weekday slots!
      return [];
    }

    const rawSlots = computeFreeSlots(date, durationMinutes, workingHours, existing, {
      timezone,
      now,
      maxCapacity,
    });

    return rawSlots;
  }

  /** Cancellation requested by the AI agent (on the customer's behalf). */
  async cancelAppointment(id: string, reason?: string): Promise<Appointment> {
    return this.cancel(id, 'agent', reason);
  }

  /**
   * Reschedule an appointment requested by the AI agent:
   * First cancels the previous appointment, and then registers the new appointment
   * on the requested day/time.
   * If the previous appointment was a free trial class (isFirstClass = true), the new one
   * preserves isFirstClass = true and price = 0.00.
   */
  async rescheduleAppointment(
    id: string,
    newStartsAtIso: string,
    reason?: string,
  ): Promise<Appointment> {
    const oldAppt = await this.findOne(id);
    if (!oldAppt) {
      throw new NotFoundException(`No se encontró la cita con ID ${id}`);
    }

    if (oldAppt.status === AppointmentStatus.CANCELLED) {
      throw new BadRequestException('Esta cita ya se encuentra cancelada.');
    }

    const durationMs =
      oldAppt.endsAt.getTime() - oldAppt.startsAt.getTime() || 90 * 60_000;
    const timezone = 'Europe/Madrid';
    let startDate = new Date(parseFlexibleStartsAt(newStartsAtIso, timezone));

    const isYoga = /hatha.*yoga|yoga.*terap/i.test(oldAppt.service || '');
    const isMeditacion = /meditaci/i.test(oldAppt.service || '') && !/gong|sonor/i.test(oldAppt.service || '');
    if (isYoga || isMeditacion) {
      const timetable = isYoga ? HATHA_YOGA_TIMETABLE : MEDITACION_TIMETABLE;
      const zoned = new TZDate(startDate.getTime(), timezone);
      const dayOfWeek = zoned.getDay();
      const timeStr = format(zoned, 'HH:mm');
      const allowed = timetable[dayOfWeek] || [];
      if (!allowed.includes(timeStr)) {
        const rawTimeMatch = newStartsAtIso.match(/[T ](\d{1,2}:\d{2})/);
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
              timezone,
            );
            startDate = new Date(correctedZoned.getTime());
          }
        }
      }
    }

    const isGestalt = /gestalt/i.test(oldAppt.service || '');
    if (isGestalt) {
      const zoned = new TZDate(startDate.getTime(), timezone);
      const dayOfWeek = zoned.getDay();
      if (dayOfWeek !== 1 && dayOfWeek !== 3) {
        throw new BadRequestException(
          'Las sesiones de Terapia Gestalt solo se realizan los lunes y algún miércoles previa coordinación y aprobación de la terapeuta (Salvadora Conesa Martinez).',
        );
      }
    }

    const endDate = new Date(startDate.getTime() + durationMs);

    // 1. Cancel the previous appointment first (as requested)
    oldAppt.status = AppointmentStatus.CANCELLED;
    oldAppt.cancelledAt = new Date();
    oldAppt.cancelledBy = 'agent';
    const formattedDate = format(new TZDate(startDate, timezone), 'dd/MM/yyyy HH:mm');
    oldAppt.cancellationReason = reason || `Reprogramada para el ${formattedDate}`;
    await this.appointmentsRepo.save(oldAppt);

    if (oldAppt.calBookingUid) {
      this.calcomService
        .cancelBooking(oldAppt.calBookingUid, oldAppt.cancellationReason)
        .catch(() => null);
    }

    // 2. Create the new appointment on the new date
    try {
      const newAppt = await this.create({
        contactId: oldAppt.contactId,
        service: oldAppt.service,
        serviceId: oldAppt.serviceId || undefined,
        calendarId: oldAppt.calendarId || undefined,
        startsAt: startDate.toISOString(),
        endsAt: endDate.toISOString(),
        price: oldAppt.price || undefined,
        modality: oldAppt.modality || undefined,
        isFirstClass: oldAppt.isFirstClass,
        reason: reason || (oldAppt.reason ? `${oldAppt.reason} (Reprogramada)` : 'Cita reprogramada'),
        notes: oldAppt.notes ? `${oldAppt.notes} (Cita reprogramada)` : 'Cita reprogramada',
        agentKey: oldAppt.agentKey || undefined,
      });

      return newAppt;
    } catch (err) {
      // If booking the new slot fails, restore old appt so customer is not left without appointment
      oldAppt.status = AppointmentStatus.SCHEDULED;
      oldAppt.cancelledAt = null;
      oldAppt.cancelledBy = null;
      oldAppt.cancellationReason = null;
      await this.appointmentsRepo.save(oldAppt);
      throw err;
    }
  }

  async findByContact(contactId: string): Promise<Appointment[]> {
    return this.appointmentsRepo.find({
      where: { contactId },
      order: { startsAt: 'DESC' },
    });
  }

  /**
   * Retrieves appointments filtered for payment tracking, including full summary totals.
   */
  async getAppointmentPayments(query: QueryAppointmentPaymentsDto): Promise<{
    items: Appointment[];
    summary: {
      totalCount: number;
      paidCount: number;
      pendingCount: number;
      totalPaidAmount: number;
      totalPendingAmount: number;
    };
  }> {
    const qb = this.appointmentsRepo
      .createQueryBuilder('appointment')
      .leftJoinAndSelect('appointment.contact', 'contact')
      .orderBy('appointment.startsAt', 'DESC');

    if (query.startDate) {
      const start = new Date(query.startDate);
      if (!isNaN(start.getTime())) {
        qb.andWhere('appointment.startsAt >= :startDate', { startDate: start.toISOString() });
      }
    }

    if (query.endDate) {
      const end = new Date(query.endDate);
      if (!isNaN(end.getTime())) {
        if (query.endDate.length === 10) {
          end.setHours(23, 59, 59, 999);
        }
        qb.andWhere('appointment.startsAt <= :endDate', { endDate: end.toISOString() });
      }
    }

    if (query.service && query.service !== 'all') {
      qb.andWhere('(appointment.service ILIKE :service OR appointment.serviceId = :service)', {
        service: `%${query.service}%`,
      });
    }

    if (query.contactId) {
      qb.andWhere('appointment.contactId = :contactId', { contactId: query.contactId });
    }

    if (query.paymentStatus && query.paymentStatus !== 'all') {
      if (query.paymentStatus === 'pending') {
        qb.andWhere('appointment.paymentStatus IN (:...pendingStatuses)', {
          pendingStatuses: [PaymentStatus.PENDING, PaymentStatus.UNPAID],
        });
      } else {
        qb.andWhere('appointment.paymentStatus = :paymentStatus', {
          paymentStatus: query.paymentStatus,
        });
      }
    }

    if (query.paymentMethod && query.paymentMethod !== 'all') {
      qb.andWhere('appointment.paymentMethod = :paymentMethod', {
        paymentMethod: query.paymentMethod,
      });
    }

    if (query.search && query.search.trim()) {
      const term = `%${query.search.trim()}%`;
      qb.andWhere(
        '(contact.name ILIKE :search OR contact.phone ILIKE :search OR contact.email ILIKE :search OR appointment.service ILIKE :search)',
        { search: term },
      );
    }

    const items = await qb.getMany();

    let paidCount = 0;
    let pendingCount = 0;
    let totalPaidAmount = 0;
    let totalPendingAmount = 0;

    for (const appt of items) {
      const priceNum = appt.price ? parseFloat(appt.price) : 0;
      const paidNum = appt.paidAmount ? parseFloat(appt.paidAmount) : priceNum;

      if (appt.paymentStatus === PaymentStatus.PAID) {
        paidCount++;
        totalPaidAmount += isNaN(paidNum) ? 0 : paidNum;
      } else if (
        appt.paymentStatus === PaymentStatus.PENDING ||
        appt.paymentStatus === PaymentStatus.UNPAID ||
        !appt.paymentStatus
      ) {
        pendingCount++;
        totalPendingAmount += isNaN(priceNum) ? 0 : priceNum;
      }
    }

    return {
      items,
      summary: {
        totalCount: items.length,
        paidCount,
        pendingCount,
        totalPaidAmount: Math.round(totalPaidAmount * 100) / 100,
        totalPendingAmount: Math.round(totalPendingAmount * 100) / 100,
      },
    };
  }

  /**
   * Updates an appointment's payment status, method, amount, date and notes manually.
   */
  async updatePayment(
    _id: string,
    _dto: UpdateAppointmentPaymentDto,
    _recordedBy?: string,
  ): Promise<Appointment> {
    throw new BadRequestException(
      'La gestión de pagos y la actualización de cantidades pagadas están deshabilitadas.',
    );
  }

  /**
   * Retrieves available yoga class recoveries for an enrolled student.
   * Rule: If a student misses/cancels a yoga class, they can recover it
   * starting from the FOLLOWING week for up to 3 MONTHS (90 days).
   */
  async getAvailableYogaRecoveries(
    contactId: string,
    targetDate: Date = new Date(),
  ): Promise<{
    availableCount: number;
    missedClasses: { id: string; startsAt: Date; cancellationReason: string | null; expiresAt: Date }[];
    usedRecoveries: { id: string; startsAt: Date }[];
  }> {
    const contact = await this.contactsRepo.findOne({ where: { id: contactId } });
    if (!contact || !contact.isStudent) {
      return { availableCount: 0, missedClasses: [], usedRecoveries: [] };
    }

    // A class can be recovered for up to 3 months (90 days)
    const threeMonthsAgo = subMonths(targetDate, 3);
    const currentWeekStart = startOfWeek(targetDate, { weekStartsOn: 1 });

    // 1. Find cancelled yoga appointments in the last 3 months that took place BEFORE the current week
    const cancelledAppts = await this.appointmentsRepo.find({
      where: {
        contactId,
        status: AppointmentStatus.CANCELLED,
        startsAt: Between(threeMonthsAgo, currentWeekStart),
      },
      order: { startsAt: 'ASC' },
    });

    const missedYoga = cancelledAppts
      .filter((a) => /yoga/i.test(a.service))
      .map((a) => ({
        id: a.id,
        startsAt: new Date(a.startsAt),
        cancellationReason: a.cancellationReason,
        expiresAt: addDays(new Date(a.startsAt), 90),
      }))
      .filter((m) => m.expiresAt.getTime() >= targetDate.getTime());

    // 2. Find appointments that were booked as recoveries during this period
    const recoveryAppts = await this.appointmentsRepo.find({
      where: {
        contactId,
        isRecovery: true,
        status: In([AppointmentStatus.SCHEDULED, AppointmentStatus.COMPLETED, AppointmentStatus.PENDING_APPROVAL]),
        startsAt: Between(threeMonthsAgo, addDays(targetDate, 30)),
      },
    });

    const usedRecoveries = recoveryAppts.map((a) => ({
      id: a.id,
      startsAt: new Date(a.startsAt),
    }));

    const availableCount = Math.max(0, missedYoga.length - usedRecoveries.length);

    return {
      availableCount,
      missedClasses: missedYoga,
      usedRecoveries,
    };
  }

  /**
   * Cron job that runs every Sunday evening at 20:00 (Europe/Madrid)
   * to auto-generate next week's appointments for all active students.
   */
  @Cron('0 20 * * 0')
  async handleWeeklyYogaScheduleCron(): Promise<void> {
    try {
      this.logger.log('Executing Sunday Cron: auto-generating next week yoga appointments for active students...');
      const result = await this.generateWeeklyStudentAppointments();
      this.logger.log(
        `Weekly yoga auto-generation completed: ${result.createdCount} appointments created for ${result.studentsProcessed} students.`,
      );
    } catch (err: any) {
      this.logger.error(`Error in weekly yoga auto-generation cron: ${err?.message || err}`);
    }
  }

  /**
   * Generates next week's appointments for all active enrolled yoga students.
   * Can be triggered by the Sunday cron or invoked on demand by administrators.
   * Base schedule is derived from the student's ending week appointments
   * or official default slots, fully editable/rescheduleable.
   */
  async generateWeeklyStudentAppointments(referenceDate: Date = new Date()): Promise<{
    studentsProcessed: number;
    createdCount: number;
    details: { contactId: string; studentName: string; apptIds: string[] }[];
  }> {
    // 1. Find all active students
    const students = await this.contactsRepo.find({
      where: {
        isStudent: true,
      },
    });

    const activeStudents = students.filter((s) => s.status !== 'inactive');
    if (activeStudents.length === 0) {
      return { studentsProcessed: 0, createdCount: 0, details: [] };
    }

    // Next week window (starts on next Monday 00:00)
    const thisWeekStart = startOfWeek(referenceDate, { weekStartsOn: 1 });
    const thisWeekEnd = endOfWeek(referenceDate, { weekStartsOn: 1 });
    const nextWeekStart = addDays(thisWeekStart, 7);
    const nextWeekEnd = addDays(thisWeekEnd, 7);

    // Official Hatha Yoga timetable:
    // Martes (2): 09:45, 11:15, 17:00, 18:30, 20:00
    // Miércoles (3): 20:15
    // Jueves (4): 09:45, 11:15, 16:00, 17:30, 19:00
    const DEFAULT_SLOTS: { day: number; time: string; service: string }[] = [
      { day: 2, time: '09:45', service: 'Hatha Yoga Terapéutico' }, // Martes 09:45
      { day: 4, time: '17:30', service: 'Hatha Yoga Terapéutico' }, // Jueves 17:30
    ];

    let totalCreated = 0;
    const details: { contactId: string; studentName: string; apptIds: string[] }[] = [];

    for (const student of activeStudents) {
      // Check if student belongs to YOGA_TERAPEUTICO_2 in miembrosgrupo
      let isYoga2Member = false;
      try {
        const rows = await this.contactsRepo.query(
          `SELECT 1 FROM miembrosgrupo WHERE grupocontacto = 'YOGA_TERAPEUTICO_2' AND (contact_id = $1 OR movil = $2) LIMIT 1`,
          [student.id, student.phone || ''],
        );
        isYoga2Member = Boolean(rows && rows.length > 0);
      } catch {
        isYoga2Member = false;
      }

      const modality =
        student.studentModality === '2_clases_semanales' || isYoga2Member
          ? '2_clases_semanales'
          : '1_clase_semanal';
      const quota = modality === '2_clases_semanales' ? 2 : 1;
      const targetServiceName =
        modality === '2_clases_semanales'
          ? 'Hatha Yoga Terapéutico (2 clases semanales)'
          : 'Hatha Yoga Terapéutico (1 clase semanal)';
      const targetServiceId =
        modality === '2_clases_semanales'
          ? '15f33ff9-210c-45ab-b6fd-e660854505b4'
          : 'd3b4566d-e1da-430c-be1f-b2bd1d0a0bad';

      // Check if student already has appointments in the target next week
      const existingNextWeek = await this.appointmentsRepo.find({
        where: {
          contactId: student.id,
          status: In([AppointmentStatus.SCHEDULED, AppointmentStatus.PENDING_APPROVAL]),
          startsAt: Between(nextWeekStart, nextWeekEnd),
        },
      });

      const existingYogaNextWeek = existingNextWeek.filter((a) => /yoga/i.test(a.service));
      if (existingYogaNextWeek.length >= quota) {
        continue; // Already scheduled for next week
      }

      const neededCount = quota - existingYogaNextWeek.length;
      const recurringPatterns: { day: number; time: string; service: string }[] = [];

      // 1. If student has an assigned fixed weekly schedule (studentSchedule), respect it primarily
      if (student.studentSchedule && Array.isArray(student.studentSchedule) && student.studentSchedule.length > 0) {
        for (const slot of student.studentSchedule) {
          if (slot?.day !== undefined && slot?.time) {
            recurringPatterns.push({
              day: Number(slot.day),
              time: String(slot.time),
              service: targetServiceName,
            });
            if (recurringPatterns.length >= quota) break;
          }
        }
      }

      // 2. If not enough slots from studentSchedule, inspect appointments from previous active weeks
      if (recurringPatterns.length < quota) {
        const pastYogaAppts = await this.appointmentsRepo.find({
          where: {
            contactId: student.id,
            status: In([AppointmentStatus.SCHEDULED, AppointmentStatus.COMPLETED]),
            startsAt: Between(subMonths(referenceDate, 1), thisWeekEnd),
          },
          order: { startsAt: 'DESC' },
        });

        for (const past of pastYogaAppts) {
          if (!/yoga/i.test(past.service)) continue;
          const zoned = new TZDate(new Date(past.startsAt).getTime(), 'Europe/Madrid');
          const day = zoned.getDay();
          const time = format(zoned, 'HH:mm');
          if (!recurringPatterns.some((p) => p.day === day && p.time === time)) {
            recurringPatterns.push({ day, time, service: targetServiceName });
          }
          if (recurringPatterns.length >= quota) break;
        }
      }

      // Fill with default slots if no past pattern found
      let fallbackIndex = 0;
      while (recurringPatterns.length < quota && fallbackIndex < DEFAULT_SLOTS.length) {
        const fallback = DEFAULT_SLOTS[fallbackIndex];
        if (!recurringPatterns.some((p) => p.day === fallback.day && p.time === fallback.time)) {
          recurringPatterns.push({
            day: fallback.day,
            time: fallback.time,
            service: targetServiceName,
          });
        }
        fallbackIndex++;
      }

      const studentCreatedApptIds: string[] = [];

      for (let i = 0; i < neededCount; i++) {
        const pattern = recurringPatterns[i] || DEFAULT_SLOTS[i % DEFAULT_SLOTS.length];
        // Compute date in next week for pattern.day
        // In next week: Monday = nextWeekStart.
        // If pattern.day = 2 (Martes), offset = 1 day after Monday
        const dayOffset = pattern.day === 0 ? 6 : pattern.day - 1;
        const targetDay = addDays(nextWeekStart, dayOffset);
        const [hours, minutes] = pattern.time.split(':').map(Number);

        const apptStart = new TZDate(
          targetDay.getFullYear(),
          targetDay.getMonth(),
          targetDay.getDate(),
          hours,
          minutes,
          'Europe/Madrid',
        );
        const apptEnd = new Date(apptStart.getTime() + 90 * 60 * 1000);

        // Comprobar si el alumno ya tiene citas de yoga en este mes natural
        const monthStart = startOfMonth(targetDay);
        const monthEnd = endOfMonth(targetDay);
        const existingInMonth = await this.appointmentsRepo.findOne({
          where: {
            contactId: student.id,
            status: In([AppointmentStatus.SCHEDULED, AppointmentStatus.COMPLETED]),
            startsAt: Between(monthStart, monthEnd),
          },
        });

        // Es la primera cita del mes si no existen citas previas en este mes natural y es la primera generada en este turno
        const isFirstApptOfMonth = !existingInMonth && studentCreatedApptIds.length === 0;

        let apptPrice = '0.00';
        let apptPaymentStatus = PaymentStatus.EXEMPT;
        let apptNotes = '';

        if (isFirstApptOfMonth) {
          // Primera semana / primera cita del mes: cuota mensual devengada pendiente de pago
          apptPrice = modality === '2_clases_semanales' ? '42.00' : '25.00';
          apptPaymentStatus = PaymentStatus.PENDING;
          apptNotes = `Cita mensual alumno (Cuota mensual ${modality === '2_clases_semanales' ? '2 clases - 42€/mes' : '1 clase - 25€/mes'} pendiente de cobro). Reprogramable.`;
        } else {
          // Semanas posteriores a la primera (o segunda clase semanal): no se genera nuevo cargo, cubierta por la cuota mensual
          const isSecondOfTwo = modality === '2_clases_semanales' && studentCreatedApptIds.length > 0;
          apptPrice = '0.00';
          apptPaymentStatus = PaymentStatus.EXEMPT;
          apptNotes = isSecondOfTwo
            ? 'Cita semanal generada automáticamente (Segunda clase semanal incluida en cuota 2 clases 42€/mes). Reprogramable.'
            : 'Cita semanal generada automáticamente (Cubierta por la cuota mensual del alumno). Reprogramable.';
        }

        try {
          const isYogaService =
            /hatha yoga terapéutico/i.test(targetServiceName) ||
            /yoga/i.test(targetServiceName);
          const appt = await this.create(
            {
              contactId: student.id,
              service: targetServiceName,
              serviceId: targetServiceId,
              startsAt: apptStart.toISOString(),
              endsAt: apptEnd.toISOString(),
              notes: apptNotes,
              price: apptPrice,
              paymentStatus: apptPaymentStatus,
            },
            {
              // Suprimir confirmación WhatsApp exclusivamente para los servicios de Yoga al generar citas semanales de membresía
              skipWhatsappNotification: isYogaService,
            },
          );

          studentCreatedApptIds.push(appt.id);
          totalCreated++;
        } catch (err: any) {
          this.logger.warn(
            `Could not auto-generate appointment for student ${student.name} at ${apptStart.toISOString()}: ${err?.message || err}`,
          );
        }
      }

      if (studentCreatedApptIds.length > 0) {
        details.push({
          contactId: student.id,
          studentName: student.name,
          apptIds: studentCreatedApptIds,
        });
      }
    }

    return {
      studentsProcessed: activeStudents.length,
      createdCount: totalCreated,
      details,
    };
  }

  /**
   * Cancela la suscripción de yoga de un contacto:
   * - Cancela todas sus citas activas y futuras de yoga a partir de hoy (con notificación por email/whatsapp/sms).
   * - Elimina al contacto de los grupos YOGA_TERAPEUTICO_1 y YOGA_TERAPEUTICO_2 en miembrosgrupo.
   * - Añade al contacto al grupo EXALUMNOS en miembrosgrupo.
   * - Actualiza el contacto: isStudent = false, studentModality = null, studentSchedule = null,
   *   elimina tag 'alumno' y añade tag 'exalumno'.
   */
  async cancelYogaSubscription(
    contactId: string,
    reason?: string,
    actor: string = 'admin',
  ): Promise<{
    contact: Contact;
    cancelledAppointments: Appointment[];
  }> {
    const contact = await this.contactsRepo.findOne({ where: { id: contactId } });
    if (!contact) {
      throw new NotFoundException(`No se encontró el contacto con ID ${contactId}`);
    }

    const now = new Date();
    const todayMadrid = new TZDate(now.getTime(), 'Europe/Madrid');
    const startOfToday = new TZDate(todayMadrid.getFullYear(), todayMadrid.getMonth(), todayMadrid.getDate(), 0, 0, 0, 'Europe/Madrid');

    // 1. Encontrar citas de yoga activas a partir del inicio de hoy
    const activeAppts = await this.appointmentsRepo.find({
      where: {
        contactId: contact.id,
        status: In([AppointmentStatus.SCHEDULED, AppointmentStatus.PENDING_APPROVAL]),
        startsAt: MoreThanOrEqual(startOfToday),
      },
      order: { startsAt: 'ASC' },
    });

    const yogaAppts = activeAppts.filter((a) => /yoga|hatha/i.test(a.service || ''));
    const cancelled: Appointment[] = [];
    const cancelReason = reason || 'Anulación de suscripción de yoga';

    for (const appt of yogaAppts) {
      try {
        const c = await this.cancel(appt.id, actor, cancelReason);
        cancelled.push(c);
      } catch (err: any) {
        this.logger.warn(`Could not cancel appointment ${appt.id} in cancelYogaSubscription: ${err?.message || err}`);
      }
    }

    // 2. Gestión de miembrosgrupo: quitar de grupos de yoga y añadir a EXALUMNOS
    const cleanPhone = (contact.phone || '').replace(/[\s\-().]/g, '').trim();
    try {
      await this.contactsRepo.query(
        `DELETE FROM miembrosgrupo
         WHERE (grupocontacto = 'YOGA_TERAPEUTICO_1' OR grupocontacto = 'YOGA_TERAPEUTICO_2')
           AND (contact_id = $1 OR movil = $2 OR movil = $3 OR ($3 != '' AND movil LIKE '%' || $3))`,
        [contact.id, contact.phone || '', cleanPhone],
      );

      if (cleanPhone || contact.phone) {
        const phoneToUse = contact.phone || cleanPhone;
        await this.contactsRepo.query(
          `INSERT INTO miembrosgrupo (grupocontacto, movil, campofechayhora, contact_id)
           SELECT 'EXALUMNOS', $1, NOW(), $2
           WHERE NOT EXISTS (
             SELECT 1 FROM miembrosgrupo WHERE grupocontacto = 'EXALUMNOS' AND (contact_id = $2 OR movil = $1)
           )`,
          [phoneToUse, contact.id],
        );
      }
    } catch (err: any) {
      this.logger.warn(`Error updating miembrosgrupo in cancelYogaSubscription: ${err?.message || err}`);
    }

    // 3. Actualizar entidad Contact
    contact.isStudent = false;
    contact.studentModality = null;
    contact.studentSchedule = null;
    contact.studentEnrolledAt = null;
    if (!contact.tags) contact.tags = [];
    contact.tags = contact.tags.filter((t) => t !== 'alumno');
    if (!contact.tags.includes('exalumno')) {
      contact.tags.push('exalumno');
    }

    const saved = await this.contactsRepo.save(contact);
    this.eventEmitter.emit('contact.updated', saved);

    return {
      contact: saved,
      cancelledAppointments: cancelled,
    };
  }

  /**
   * Comprueba la disponibilidad y cupo (aforo máx 20 alumnos) en los horarios
   * definitivos/fijos de Hatha Yoga Terapéutico.
   */
  async checkYogaPermanentCapacity(
    schedule: Array<{ day: number | string; time: string }>,
    excludeContactId?: string,
  ): Promise<{
    available: boolean;
    slots: Array<{
      day: number;
      dayName: string;
      time: string;
      available: boolean;
      enrolledCount: number;
      maxCapacity: number;
      availableSeats: number;
    }>;
  }> {
    const maxCapacity = 20;
    const allStudents = this.contactsRepo?.find
      ? await this.contactsRepo.find({ where: { isStudent: true } }).catch(() => [])
      : [];

    const activeStudents = (allStudents || []).filter(
      (s: any) =>
        s.id !== excludeContactId &&
        s.status !== ContactStatus.INACTIVE &&
        s.status !== 'inactive',
    );

    const slotResults: Array<{
      day: number;
      dayName: string;
      time: string;
      available: boolean;
      enrolledCount: number;
      maxCapacity: number;
      availableSeats: number;
    }> = [];

    let allAvailable = true;
    const now = new Date();
    const todayMadrid = new TZDate(now.getTime(), 'Europe/Madrid');

    for (const slot of schedule) {
      const dayNum = typeof slot.day === 'number' ? slot.day : parseInt(String(slot.day), 10);
      const timeStr = String(slot.time || '').trim().padStart(5, '0');
      const dayName = getSpanishDayName(dayNum);

      // Contar alumnos fijos matriculados en este turno
      const enrolledCount = activeStudents.filter((s: any) => {
        if (!s.studentSchedule || !Array.isArray(s.studentSchedule)) return false;
        return s.studentSchedule.some(
          (sch: any) =>
            Number(sch.day) === dayNum && String(sch.time || '').padStart(5, '0') === timeStr,
        );
      }).length;

      // Contar citas activas en las próximas 2 semanas para este día y hora
      let maxApptsInSlot = 0;
      for (let offset = 0; offset <= 14; offset++) {
        const checkDate = addDays(todayMadrid, offset);
        if (checkDate.getDay() !== dayNum) continue;
        const [hours, minutes] = timeStr.split(':').map(Number);
        const apptStart = new TZDate(
          checkDate.getFullYear(),
          checkDate.getMonth(),
          checkDate.getDate(),
          hours,
          minutes,
          0,
          'Europe/Madrid',
        );
        if (apptStart.getTime() <= now.getTime()) continue;

        let count = 0;
        if (this.appointmentsRepo?.count) {
          count = await this.appointmentsRepo
            .count({
              where: {
                startsAt: apptStart,
                status: In([AppointmentStatus.SCHEDULED, AppointmentStatus.PENDING_APPROVAL]),
                contactId: excludeContactId ? Not(excludeContactId) : undefined,
              },
            })
            .catch(() => 0);
        } else if (this.appointmentsRepo?.find) {
          const list = await this.appointmentsRepo
            .find({
              where: {
                startsAt: apptStart,
                status: In([AppointmentStatus.SCHEDULED, AppointmentStatus.PENDING_APPROVAL]),
                contactId: excludeContactId ? Not(excludeContactId) : undefined,
              },
            })
            .catch(() => []);
          count = list.length;
        }

        if (count > maxApptsInSlot) {
          maxApptsInSlot = count;
        }
      }

      const effectiveOccupied = Math.max(enrolledCount, maxApptsInSlot);
      const availableSeats = Math.max(0, maxCapacity - effectiveOccupied);
      const isAvailable = effectiveOccupied < maxCapacity;

      if (!isAvailable) {
        allAvailable = false;
      }

      slotResults.push({
        day: dayNum,
        dayName,
        time: timeStr,
        available: isAvailable,
        enrolledCount: effectiveOccupied,
        maxCapacity,
        availableSeats,
      });
    }

    return {
      available: allAvailable,
      slots: slotResults,
    };
  }

  /**
   * Cambia o formaliza la suscripción de yoga de un contacto:
   * - Verifica la coherencia de los días y horas con los horarios oficiales de Hatha Yoga Terapéutico.
   * - Ajusta la modalidad según el número de turnos (1 turno -> 1_clase_semanal / 2 turnos -> 2_clases_semanales).
   * - Gestiona miembrosgrupo: sincroniza con YOGA_TERAPEUTICO_1 o YOGA_TERAPEUTICO_2 y elimina de EXALUMNOS.
   * - Actualiza el contacto: isStudent = true, studentModality, studentSchedule, tag alumno.
   * - Ajusta citas a partir de hoy:
   *   * Cancela citas futuras de yoga que no correspondan a los nuevos días/horas seleccionados.
   *   * Asegura la creación y confirmación de las citas para los turnos asignados en el ciclo inmediato/próximo.
   *   * Despacha notificaciones oficiales por Email / WhatsApp / SMS.
   */
  async changeYogaSubscription(
    contactId: string,
    dto: {
      modality?: string;
      schedule: Array<{ day: number | string; time: string }>;
      reason?: string;
    },
    actor: string = 'admin',
  ): Promise<{
    contact: Contact;
    modality: string;
    schedule: Array<{ day: number; time: string }>;
    cancelledCount: number;
    createdCount: number;
  }> {
    const contact = await this.contactsRepo.findOne({ where: { id: contactId } });
    if (!contact) {
      throw new NotFoundException(`No se encontró el contacto con ID ${contactId}`);
    }

    if (!dto.schedule || !Array.isArray(dto.schedule) || dto.schedule.length === 0 || dto.schedule.length > 2) {
      throw new BadRequestException('Debes indicar 1 turno semanal (1 clase/semana) o 2 turnos semanales (2 clases/semana).');
    }

    // Verificación de coherencia de horarios oficiales
    const normalizedSlots: Array<{ day: number; time: string }> = [];
    for (const slot of dto.schedule) {
      const dayNum = typeof slot.day === 'number' ? slot.day : parseInt(String(slot.day), 10);
      const timeStr = String(slot.time || '').trim().padStart(5, '0');
      const validTimes = OFFICIAL_YOGA_SLOTS_MAP[dayNum];
      if (!validTimes) {
        throw new BadRequestException(`El día ${getSpanishDayName(dayNum)} no tiene clases oficiales de Hatha Yoga Terapéutico.`);
      }
      const matches = validTimes.some((t) => t === timeStr || (t.slice(0, 2) === timeStr.slice(0, 2) && (timeStr === '16:00' || timeStr === '16:30')));
      if (!matches) {
        throw new BadRequestException(
          `La hora ${timeStr} no es válida para ${getSpanishDayName(dayNum)}. Horarios disponibles: ${validTimes.join(', ')}.`,
        );
      }
      normalizedSlots.push({ day: dayNum, time: timeStr });
    }

    if (normalizedSlots.length === 2) {
      if (normalizedSlots[0].day === normalizedSlots[1].day && normalizedSlots[0].time === normalizedSlots[1].time) {
        throw new BadRequestException('Los dos turnos semanales no pueden ser el mismo día a la misma hora.');
      }
    }

    // Verificación estricta de cupo en los horarios definitivos solicitados (máx 20 alumnos)
    const capacityCheck = await this.checkYogaPermanentCapacity(normalizedSlots, contact.id);
    if (!capacityCheck.available) {
      const fullSlot = capacityCheck.slots.find((s) => !s.available) || capacityCheck.slots[0];
      throw new ConflictException(
        `No hay cupo disponible para el horario definitivo de ${fullSlot.dayName} a las ${fullSlot.time} (aforo completo de ${fullSlot.maxCapacity} alumnos). Por favor, elige otro día u hora.`,
      );
    }

    const modality = normalizedSlots.length === 2 ? '2_clases_semanales' : '1_clase_semanal';
    const targetGroup = modality === '2_clases_semanales' ? 'YOGA_TERAPEUTICO_2' : 'YOGA_TERAPEUTICO_1';
    const oppositeGroup = modality === '2_clases_semanales' ? 'YOGA_TERAPEUTICO_1' : 'YOGA_TERAPEUTICO_2';

    // 1. Actualizar miembrosgrupo
    const cleanPhone = (contact.phone || '').replace(/[\s\-().]/g, '').trim();
    try {
      await this.contactsRepo.query(
        `DELETE FROM miembrosgrupo
         WHERE (grupocontacto = $1 OR grupocontacto = 'EXALUMNOS')
           AND (contact_id = $2 OR movil = $3 OR movil = $4 OR ($4 != '' AND movil LIKE '%' || $4))`,
        [oppositeGroup, contact.id, contact.phone || '', cleanPhone],
      );

      if (cleanPhone || contact.phone) {
        const phoneToUse = contact.phone || cleanPhone;
        await this.contactsRepo.query(
          `INSERT INTO miembrosgrupo (grupocontacto, movil, campofechayhora, contact_id)
           SELECT $1, $2, NOW(), $3
           WHERE NOT EXISTS (
             SELECT 1 FROM miembrosgrupo WHERE grupocontacto = $1 AND (contact_id = $3 OR movil = $2)
           )`,
          [targetGroup, phoneToUse, contact.id],
        );
      }
    } catch (err: any) {
      this.logger.warn(`Error updating miembrosgrupo in changeYogaSubscription: ${err?.message || err}`);
    }

    // 2. Actualizar entidad Contact
    contact.isStudent = true;
    contact.studentModality = modality;
    contact.studentSchedule = normalizedSlots;
    contact.studentEnrolledAt = contact.studentEnrolledAt || new Date();
    contact.status = ContactStatus.ACTIVE;
    if (!contact.tags) contact.tags = [];
    contact.tags = contact.tags.filter((t) => t !== 'exalumno');
    if (!contact.tags.includes('alumno')) contact.tags.push('alumno');
    if (!contact.tags.includes('cliente')) contact.tags.push('cliente');
    const savedContact = await this.contactsRepo.save(contact);

    // 3. Ajustar citas de yoga a partir de hoy
    const now = new Date();
    const todayMadrid = new TZDate(now.getTime(), 'Europe/Madrid');
    const startOfToday = new TZDate(todayMadrid.getFullYear(), todayMadrid.getMonth(), todayMadrid.getDate(), 0, 0, 0, 'Europe/Madrid');

    const futureAppts = await this.appointmentsRepo.find({
      where: {
        contactId: contact.id,
        status: In([AppointmentStatus.SCHEDULED, AppointmentStatus.PENDING_APPROVAL]),
        startsAt: MoreThanOrEqual(startOfToday),
      },
      order: { startsAt: 'ASC' },
    });

    const futureYogaAppts = futureAppts.filter((a) => /yoga|hatha/i.test(a.service || ''));
    let cancelledCount = 0;

    for (const appt of futureYogaAppts) {
      const zoned = new TZDate(new Date(appt.startsAt).getTime(), 'Europe/Madrid');
      const day = zoned.getDay();
      const time = format(zoned, 'HH:mm');
      const matches = normalizedSlots.some((s) => s.day === day && s.time === time);

      if (!matches) {
        await this.cancel(appt.id, actor, dto.reason || 'Ajuste por cambio de suscripción de yoga');
        cancelledCount++;
      } else {
        const targetServiceName =
          modality === '2_clases_semanales'
            ? 'Hatha Yoga Terapéutico (2 clases semanales)'
            : 'Hatha Yoga Terapéutico (1 clase semanal)';
        if (appt.service !== targetServiceName) {
          appt.service = targetServiceName;
          await this.appointmentsRepo.save(appt);
        }
      }
    }

    // 4. Asegurar creación y confirmación de citas para los turnos asignados en las próximas 2 semanas
    let createdCount = 0;
    const targetServiceName =
      modality === '2_clases_semanales'
        ? 'Hatha Yoga Terapéutico (2 clases semanales)'
        : 'Hatha Yoga Terapéutico (1 clase semanal)';

    for (let offset = 0; offset <= 14; offset++) {
      const checkDate = addDays(todayMadrid, offset);
      const checkDay = checkDate.getDay();
      const matchingSlot = normalizedSlots.find((s) => s.day === checkDay);
      if (!matchingSlot) continue;

      const [hours, minutes] = matchingSlot.time.split(':').map(Number);
      const apptStart = new TZDate(
        checkDate.getFullYear(),
        checkDate.getMonth(),
        checkDate.getDate(),
        hours,
        minutes,
        0,
        'Europe/Madrid',
      );

      // Debe ser estrictamente futura
      if (apptStart.getTime() <= now.getTime()) continue;

      const exists = await this.appointmentsRepo.findOne({
        where: {
          contactId: contact.id,
          status: In([AppointmentStatus.SCHEDULED, AppointmentStatus.PENDING_APPROVAL]),
          startsAt: Between(
            new Date(apptStart.getTime() - 15 * 60_000),
            new Date(apptStart.getTime() + 15 * 60_000),
          ),
        },
      });

      if (!exists) {
        const apptEnd = new Date(apptStart.getTime() + 90 * 60_000);
        try {
          const isYogaService =
            /hatha yoga terapéutico/i.test(targetServiceName || '') ||
            /yoga/i.test(targetServiceName || '');
          const created = await this.create(
            {
              contactId: contact.id,
              service: targetServiceName,
              startsAt: apptStart.toISOString(),
              endsAt: apptEnd.toISOString(),
              price: '0.00',
              paymentStatus: PaymentStatus.EXEMPT,
              notes: 'Cita generada automáticamente por cambio de suscripción de yoga.',
            },
            {
              skipWhatsappNotification: isYogaService,
            },
          );
          createdCount++;
          await this.sendAppointmentConfirmationNotification(
            created.id,
            isYogaService ? { whatsapp: false } : undefined,
            false,
          ).catch((err) => {
            this.logger.warn(`Could not send notification for created appointment ${created.id}: ${err?.message || err}`);
          });
        } catch (err: any) {
          this.logger.warn(`Could not create appointment at ${apptStart.toISOString()}: ${err?.message || err}`);
        }
      }
    }

    this.eventEmitter.emit('contact.updated', savedContact);

    return {
      contact: savedContact,
      modality,
      schedule: normalizedSlots,
      cancelledCount,
      createdCount,
    };
  }

  /**
   * Obtiene los datos detallados de la suscripción de yoga de un contacto,
   * sus grupos asignados y sus citas futuras de yoga.
   */
  async getYogaSubscription(contactId: string): Promise<{
    contact: Contact;
    groups: string[];
    futureYogaAppointments: Appointment[];
  }> {
    const contact = await this.contactsRepo.findOne({ where: { id: contactId } });
    if (!contact) {
      throw new NotFoundException(`No se encontró el contacto con ID ${contactId}`);
    }

    const cleanPhone = (contact.phone || '').replace(/[\s\-().]/g, '').trim();
    const groupRows = await this.contactsRepo.query(
      `SELECT DISTINCT grupocontacto FROM miembrosgrupo
       WHERE contact_id = $1 OR movil = $2 OR movil = $3 OR ($3 != '' AND movil LIKE '%' || $3)`,
      [contact.id, contact.phone || '', cleanPhone],
    );
    const groups = groupRows.map((r: any) => r.grupocontacto);

    const now = new Date();
    const futureAppts = await this.appointmentsRepo.find({
      where: {
        contactId: contact.id,
        status: In([AppointmentStatus.SCHEDULED, AppointmentStatus.PENDING_APPROVAL]),
        startsAt: MoreThanOrEqual(now),
      },
      order: { startsAt: 'ASC' },
    });
    const futureYogaAppointments = futureAppts.filter((a) => /yoga|hatha/i.test(a.service || ''));

    return {
      contact,
      groups,
      futureYogaAppointments,
    };
  }

  /**
   * Retrieves the upcoming available official slots for a given service.
   * Useful for UI slot pickers and operators to book without trial-and-error.
   */
  async getNextAvailableSlots(
    serviceId?: string,
    serviceName?: string,
    startDateStr?: string,
    daysAhead = 28,
  ): Promise<{
    serviceName: string;
    scheduleText: string;
    durationMinutes: number;
    slots: Array<{
      startsAt: string;
      endsAt: string;
      dateLabel: string;
      timeLabel: string;
      dayName: string;
      isNext: boolean;
    }>;
  }> {
    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let targetService: Service | null = null;
    if (serviceId && UUID_REGEX.test(serviceId)) {
      targetService = await this.servicesRepo.findOne({ where: { id: serviceId } }).catch(() => null);
    }
    if (!targetService && serviceName) {
      targetService = await this.servicesRepo.findOne({ where: { name: serviceName } }).catch(() => null);
      if (!targetService) {
        targetService = await this.servicesRepo.findOne({ where: { name: ILike(`%${serviceName}%`) } }).catch(() => null);
      }
    }

    const durationMinutes = targetService?.durationMinutes || 60;
    const effectiveSvcName = targetService?.name || serviceName || 'General';
    const scheduleText = targetService?.scheduleText || '';

    const defaultWorkingHours: WorkingHourSlot[] = [
      { day: 1, open: '08:00', close: '22:00' },
      { day: 2, open: '08:00', close: '22:00' },
      { day: 3, open: '08:00', close: '22:00' },
      { day: 4, open: '08:00', close: '22:00' },
      { day: 5, open: '08:00', close: '22:00' },
      { day: 6, open: '08:00', close: '22:00' },
      { day: 0, open: '08:00', close: '22:00' },
    ];

    const timezone = 'Europe/Madrid';
    const now = new Date();
    const startDate = startDateStr && !isNaN(new Date(startDateStr).getTime())
      ? new Date(startDateStr)
      : now;

    const daysToScan = Math.min(Math.max(daysAhead, 1), 60);
    const resultSlots: Array<{
      startsAt: string;
      endsAt: string;
      dateLabel: string;
      timeLabel: string;
      dayName: string;
      isNext: boolean;
    }> = [];

    const DAY_NAMES = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
    const MONTH_NAMES = [
      'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
      'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
    ];

    // If targetService is an event, check for active / provisional editions first
    if (targetService && targetService.serviceType === 'event') {
      const editions = this.eventEditionsRepo
        ? await this.eventEditionsRepo.find({
            where: {
              serviceId: targetService.id,
              status: In([EventEditionStatus.PROVISIONAL, EventEditionStatus.CONFIRMED]),
            },
            order: { createdAt: 'ASC' },
          }).catch(() => [])
        : [];

      for (const edition of editions) {
        const count = await this.appointmentsRepo.count({
          where: {
            editionId: edition.id,
            status: Not(AppointmentStatus.CANCELLED),
          },
        });
        const quorumReached = count >= (edition.minParticipants || 1);
        const cap = edition.maxCapacity || targetService.maxCapacity || 30;

        if (edition.isDateDefinite && edition.startsAt) {
          const zonedSlot = new TZDate(edition.startsAt.getTime(), timezone);
          const zonedEnd = edition.endsAt ? new TZDate(edition.endsAt.getTime(), timezone) : new TZDate(edition.startsAt.getTime() + durationMinutes * 60 * 1000, timezone);
          const dayName = DAY_NAMES[zonedSlot.getDay()];
          const dayNum = zonedSlot.getDate();
          const monthName = MONTH_NAMES[zonedSlot.getMonth()];
          const dateLabel = `${dayName}, ${dayNum} de ${monthName}`;
          const timeLabel = `${format(zonedSlot, 'HH:mm')} - ${format(zonedEnd, 'HH:mm')}`;

          resultSlots.push({
            startsAt: edition.startsAt.toISOString(),
            endsAt: (edition.endsAt || new Date(edition.startsAt.getTime() + durationMinutes * 60 * 1000)).toISOString(),
            dateLabel,
            timeLabel,
            dayName,
            isNext: resultSlots.length === 0,
            isProvisional: edition.status === EventEditionStatus.PROVISIONAL,
            editionId: edition.id,
            minParticipants: edition.minParticipants,
            enrolledCount: count,
            quorumReached,
            maxCapacity: cap,
            price: edition.isPriceDefinite && edition.price ? `${edition.price} €` : (edition.tentativePriceText || targetService.price || 'A determinar'),
            conditionsText: edition.conditionsText || null,
          } as any);
        } else {
          resultSlots.push({
            startsAt: edition.startsAt ? edition.startsAt.toISOString() : new Date(now.getTime() + 14 * 24 * 3600 * 1000).toISOString(),
            endsAt: edition.endsAt ? edition.endsAt.toISOString() : new Date(now.getTime() + 14 * 24 * 3600 * 1000 + durationMinutes * 60 * 1000).toISOString(),
            dateLabel: edition.tentativeDateText || 'Convocatoria Abierta (Fecha por determinar)',
            timeLabel: edition.tentativePriceText ? `Tarifa estimada: ${edition.tentativePriceText}` : 'Horario a determinar',
            dayName: 'Por determinar',
            isNext: resultSlots.length === 0,
            isProvisional: true,
            editionId: edition.id,
            minParticipants: edition.minParticipants,
            enrolledCount: count,
            quorumReached,
            maxCapacity: cap,
            price: edition.tentativePriceText || 'A determinar',
            conditionsText: edition.conditionsText || `Mínimo ${edition.minParticipants} participantes para confirmar`,
          } as any);
        }
      }

      if (resultSlots.length > 0) {
        return {
          serviceName: effectiveSvcName,
          scheduleText: targetService.scheduleText || (editions[0]?.tentativeDateText ?? ''),
          durationMinutes,
          slots: resultSlots,
        };
      }
    }

    for (let i = 0; i < daysToScan && resultSlots.length < 25; i++) {
      const scanDate = new Date(startDate.getTime() + i * 24 * 60 * 60 * 1000);
      const daySlots = await this.getAvailableSlots(
        scanDate,
        durationMinutes,
        defaultWorkingHours,
        timezone,
        now,
        targetService?.calendarId || 'default',
        targetService?.id,
        targetService?.name,
      );

      for (const slot of daySlots) {
        if (slot.startsAt.getTime() <= now.getTime()) continue;

        const zonedSlot = new TZDate(slot.startsAt.getTime(), timezone);
        const zonedEnd = new TZDate(slot.endsAt.getTime(), timezone);

        const dayName = DAY_NAMES[zonedSlot.getDay()];
        const dayNum = zonedSlot.getDate();
        const monthName = MONTH_NAMES[zonedSlot.getMonth()];
        const dateLabel = `${dayName}, ${dayNum} de ${monthName}`;
        const timeLabel = `${format(zonedSlot, 'HH:mm')} - ${format(zonedEnd, 'HH:mm')}`;

        resultSlots.push({
          startsAt: slot.startsAt.toISOString(),
          endsAt: slot.endsAt.toISOString(),
          dateLabel,
          timeLabel,
          dayName,
          isNext: resultSlots.length === 0,
        });

        if (resultSlots.length >= 25) break;
      }
    }

    return {
      serviceName: effectiveSvcName,
      scheduleText,
      durationMinutes,
      slots: resultSlots,
    };
  }

  /**
   * Obtiene y filtra citas para la exportación en pantalla (XLSX, CSV, PDF, ZIP),
   * aplicando de forma exacta los filtros visualizados en la vista de lista y calendario.
   * Por estricta protección de datos y confidencialidad médica, los datos de diagnóstico clínico
   * se excluyen por completo.
   */
  async getAppointmentsForExport(
    query: QueryAppointmentsExportDto,
    managerId?: string,
  ): Promise<{ items: Appointment[]; filterInfo: string; reportTitle: string }> {
    const qb = this.appointmentsRepo
      .createQueryBuilder('a')
      .leftJoinAndSelect('a.contact', 'contact')
      .addSelect('a.patientAttachmentData')
      .orderBy('a.startsAt', 'ASC');

    const now = new Date();
    const filterParts: string[] = [];

    // 1. Filtro por sub-tab
    if (query.tab === 'today') {
      const startOfToday = startOfDay(now);
      const endOfToday = endOfDay(now);
      qb.andWhere('a.startsAt BETWEEN :startOfToday AND :endOfToday', {
        startOfToday: startOfToday.toISOString(),
        endOfToday: endOfToday.toISOString(),
      });
      filterParts.push('Hoy');
    } else if (query.tab === 'upcoming') {
      qb.andWhere('a.startsAt > :now AND a.status NOT IN (:...nonUpcoming)', {
        now: now.toISOString(),
        nonUpcoming: [AppointmentStatus.COMPLETED, AppointmentStatus.CANCELLED],
      });
      filterParts.push('Próximas / Futuras');
    } else if (query.tab === 'past') {
      qb.andWhere('(a.startsAt <= :now OR a.status = :completedStatus)', {
        now: now.toISOString(),
        completedStatus: AppointmentStatus.COMPLETED,
      });
      filterParts.push('Pasadas / Historial');
    } else if (query.tab === 'pending') {
      qb.andWhere('a.status = :pendingStatus', {
        pendingStatus: AppointmentStatus.PENDING_APPROVAL,
      });
      filterParts.push('Pendientes de Aprobación');
    } else if (query.tab === 'prev_week') {
      const prevWeekStart = startOfWeek(subWeeks(now, 1), { weekStartsOn: 1 });
      const prevWeekEnd = endOfWeek(subWeeks(now, 1), { weekStartsOn: 1 });
      qb.andWhere('a.startsAt BETWEEN :prevWeekStart AND :prevWeekEnd', {
        prevWeekStart: prevWeekStart.toISOString(),
        prevWeekEnd: prevWeekEnd.toISOString(),
      });
      filterParts.push(
        `Semana Anterior (${prevWeekStart.toLocaleDateString('es-ES')} - ${prevWeekEnd.toLocaleDateString('es-ES')})`,
      );
    } else if (query.tab === 'next_week') {
      const nextWeekStart = startOfWeek(addWeeks(now, 1), { weekStartsOn: 1 });
      const nextWeekEnd = endOfWeek(addWeeks(now, 1), { weekStartsOn: 1 });
      qb.andWhere('a.startsAt BETWEEN :nextWeekStart AND :nextWeekEnd', {
        nextWeekStart: nextWeekStart.toISOString(),
        nextWeekEnd: nextWeekEnd.toISOString(),
      });
      filterParts.push(
        `Semana Posterior (${nextWeekStart.toLocaleDateString('es-ES')} - ${nextWeekEnd.toLocaleDateString('es-ES')})`,
      );
    }

    // 2. Filtro de rango de fechas ("De tal fecha a tal fecha")
    const effectiveStartDate = query.startDate || query.from;
    const effectiveEndDate = query.endDate || query.to;

    if (effectiveStartDate && query.tab !== 'prev_week' && query.tab !== 'next_week' && query.tab !== 'today') {
      const s = new Date(effectiveStartDate);
      if (!isNaN(s.getTime())) {
        const start = startOfDay(s);
        qb.andWhere('a.startsAt >= :customStartDate', { customStartDate: start.toISOString() });
        filterParts.push(`Desde: ${start.toLocaleDateString('es-ES')}`);
      }
    }

    if (effectiveEndDate && query.tab !== 'prev_week' && query.tab !== 'next_week' && query.tab !== 'today') {
      const e = new Date(effectiveEndDate);
      if (!isNaN(e.getTime())) {
        const end = endOfDay(e);
        qb.andWhere('a.startsAt <= :customEndDate', { customEndDate: end.toISOString() });
        filterParts.push(`Hasta: ${end.toLocaleDateString('es-ES')}`);
      }
    }

    // 3. Filtro de servicio / calendario
    if (query.serviceId && query.serviceId !== 'all') {
      qb.andWhere('(a.serviceId = :svcId OR a.calendarId = :svcId)', { svcId: query.serviceId });
      filterParts.push(`Servicio: ${query.serviceId}`);
    }

    // 4. Filtro de estado
    if (query.status) {
      qb.andWhere('a.status = :status', { status: query.status });
      filterParts.push(`Estado: ${query.status}`);
    }

    // 5. Filtro de contacto
    if (query.contactId) {
      qb.andWhere('a.contactId = :contactId', { contactId: query.contactId });
    }

    // 6. Búsqueda por texto (paciente, teléfono, email, servicio, motivo)
    if (query.search && query.search.trim()) {
      const term = `%${query.search.trim()}%`;
      qb.andWhere(
        '(contact.name ILIKE :search OR contact.phone ILIKE :search OR contact.email ILIKE :search OR a.service ILIKE :search OR a.reason ILIKE :search)',
        { search: term },
      );
      filterParts.push(`Búsqueda: "${query.search.trim()}"`);
    }

    // 7. Restricción por Service Manager
    if (managerId) {
      const managedServices = await this.servicesRepo.find({
        where: { managerId },
      });
      const managedServiceIds = managedServices.map((s) => s.id);
      const managedCalendarIds = managedServices.map((s) => s.calendarId);
      const managedNames = managedServices.map((s) => s.name);

      if (managedServiceIds.length > 0) {
        qb.andWhere(
          '(a.serviceId IN (:...managedServiceIds) OR a.calendarId IN (:...managedCalendarIds) OR a.service IN (:...managedNames))',
          { managedServiceIds, managedCalendarIds, managedNames },
        );
      } else {
        qb.andWhere('1 = 0');
      }
    }

    const items = await qb.getMany();
    const filterInfo = filterParts.length > 0 ? filterParts.join(' | ') : 'Todas las citas';
    const reportTitle = 'Listado Oficial de Citas y Reservas';

    return { items, filterInfo, reportTitle };
  }

  /**
   * EXCLUSIVO PARA EL AGENTE DE WHATSAPP:
   * Genera el informe oficial de citas del contacto que está implícito en el móvil de WhatsApp.
   * Filtra estrictamente por dicho contacto, permite configurar parámetros (semana anterior,
   * semana posterior, fecha puntual, desde/hasta, estado), genera PDF, XLSX, CSV y ZIP (con adjuntos
   * de paciente si los hubiera), y bajo ninguna circunstancia saca el diagnóstico clínico.
   */
  async getContactAppointmentsReport(params: {
    contactId?: string;
    phone?: string;
    startDate?: string;
    endDate?: string;
    specificDate?: string;
    semanaAnterior?: boolean;
    semanaPosterior?: boolean;
    status?: string;
    service?: string;
    forceZip?: boolean;
  }): Promise<{
    contact: { id?: string; name: string; phone: string; email: string };
    items: Appointment[];
    totalCitas: number;
    attachmentsCount: number;
    pdfBuffer: Buffer;
    xlsxBuffer: Buffer;
    csvBuffer: Buffer;
    zipBuffer: Buffer | null;
    textSummary: string;
    filenameBase: string;
  }> {
    let contact: Contact | null = null;
    const phone = params.phone?.trim() || '';
    const phoneDigits = phone.replace(/\D/g, '');

    if (this.contactsRepo) {
      if (params.contactId) {
        contact = await this.contactsRepo.findOne({
          where: { id: params.contactId },
        });
      }
      if (!contact && phone) {
        const norm = normalizePhoneLoose(phone);
        contact = await this.contactsRepo.findOne({
          where: [{ phone }, { phone: norm }],
        });
        if (!contact && phoneDigits.length >= 7) {
          contact = await this.contactsRepo
            .createQueryBuilder('c')
            .where("regexp_replace(c.phone, '[^0-9]', '', 'g') LIKE :dig", {
              dig: `%${phoneDigits.slice(-9)}%`,
            })
            .orderBy('c.createdAt', 'DESC')
            .getOne();
        }
      }
    }

    if (!contact) {
      throw new BadRequestException(
        'No se encontró ningún contacto registrado para el número de teléfono móvil de WhatsApp.',
      );
    }

    const contactInfo = {
      id: contact.id,
      name: contact.name || phone || 'Cliente',
      phone: contact.phone || phone,
      email: contact.email || '',
    };

    const qb = this.appointmentsRepo
      .createQueryBuilder('a')
      .leftJoinAndSelect('a.contact', 'contact')
      .addSelect('a.patientAttachmentData')
      .where('a.contactId = :contactId', { contactId: contact.id })
      .orderBy('a.startsAt', 'ASC');

    const now = new Date();
    let filterDescription = 'Historial completo de citas';

    if (params.semanaAnterior) {
      const prevWeekStart = startOfWeek(subWeeks(now, 1), { weekStartsOn: 1 });
      const prevWeekEnd = endOfWeek(subWeeks(now, 1), { weekStartsOn: 1 });
      qb.andWhere('a.startsAt BETWEEN :prevWeekStart AND :prevWeekEnd', {
        prevWeekStart: prevWeekStart.toISOString(),
        prevWeekEnd: prevWeekEnd.toISOString(),
      });
      filterDescription = `Semana anterior (${prevWeekStart.toLocaleDateString('es-ES')} a ${prevWeekEnd.toLocaleDateString('es-ES')})`;
    } else if (params.semanaPosterior) {
      const nextWeekStart = startOfWeek(addWeeks(now, 1), { weekStartsOn: 1 });
      const nextWeekEnd = endOfWeek(addWeeks(now, 1), { weekStartsOn: 1 });
      qb.andWhere('a.startsAt BETWEEN :nextWeekStart AND :nextWeekEnd', {
        nextWeekStart: nextWeekStart.toISOString(),
        nextWeekEnd: nextWeekEnd.toISOString(),
      });
      filterDescription = `Semana posterior (${nextWeekStart.toLocaleDateString('es-ES')} a ${nextWeekEnd.toLocaleDateString('es-ES')})`;
    } else if (params.specificDate) {
      const d = new Date(params.specificDate);
      if (!isNaN(d.getTime())) {
        const s = startOfDay(d);
        const e = endOfDay(d);
        qb.andWhere('a.startsAt BETWEEN :sDate AND :eDate', {
          sDate: s.toISOString(),
          eDate: e.toISOString(),
        });
        filterDescription = `Fecha: ${params.specificDate}`;
      }
    } else {
      if (params.startDate) {
        const s = new Date(params.startDate);
        if (!isNaN(s.getTime())) {
          qb.andWhere('a.startsAt >= :startDate', { startDate: startOfDay(s).toISOString() });
          filterDescription = `Desde: ${params.startDate}`;
        }
      }
      if (params.endDate) {
        const e = new Date(params.endDate);
        if (!isNaN(e.getTime())) {
          qb.andWhere('a.startsAt <= :endDate', { endDate: endOfDay(e).toISOString() });
          filterDescription += ` Hasta: ${params.endDate}`;
        }
      }
    }

    if (params.status && params.status !== 'all') {
      const st = params.status.toLowerCase();
      if (st.includes('programada')) {
        qb.andWhere('a.status = :st', { st: AppointmentStatus.SCHEDULED });
      } else if (st.includes('completada')) {
        qb.andWhere('a.status = :st', { st: AppointmentStatus.COMPLETED });
      } else if (st.includes('cancelada')) {
        qb.andWhere('a.status = :st', { st: AppointmentStatus.CANCELLED });
      } else if (st.includes('pendiente')) {
        qb.andWhere('a.status = :st', { st: AppointmentStatus.PENDING_APPROVAL });
      }
    }

    if (params.service && params.service !== 'all') {
      qb.andWhere('a.service ILIKE :svc', { svc: `%${params.service}%` });
    }

    const items = await qb.getMany();
    const attachmentsCount = items.filter((a) => a.patientAttachmentName).length;

    const reportTitle = `Historial Oficial de Citas - ${contactInfo.name}`;
    const [pdfBuffer, xlsxBuffer] = await Promise.all([
      generateAppointmentsPdf(items, filterDescription, reportTitle),
      generateAppointmentsXlsx(items, filterDescription, reportTitle),
    ]);
    const csvBuffer = generateAppointmentsCsv(items, filterDescription, reportTitle);

    let zipBuffer: Buffer | null = null;
    if (attachmentsCount > 0 || params.forceZip) {
      zipBuffer = await generateAppointmentsZip(items, filterDescription, reportTitle);
    }

    const safeContact = cleanSafeFilename(contactInfo.name || 'contacto');
    const dateSuffix = new Date().toISOString().slice(0, 10);
    const filenameBase = `Historial_Citas_${safeContact}_${dateSuffix}`;

    // Resumen en texto amigable para la respuesta del agente (SIN DIAGNÓSTICO CLÍNICO)
    let textSummary = '';
    if (items.length === 0) {
      textSummary = `No tienes citas registradas en el sistema para el periodo consultado (${filterDescription}).`;
    } else {
      const lines = [
        `📅 Tienes un total de ${items.length} cita(s) (${filterDescription}):`,
      ];
      items.forEach((item, idx) => {
        const dtStr = `${formatDateMadrid(item.startsAt)}`;
        const statusStr = formatAppointmentStatus(item.status);
        const modStr = formatModality(item.modality);
        const priceStr = item.price ? `${parseFloat(item.price).toFixed(2)} €` : '0,00 €';
        const isPaid = item.paymentStatus === 'paid';
        const methodStr = formatPaymentMethod(item.paymentMethod);
        const payStr = isPaid
          ? `Pagado${methodStr && methodStr !== '-' ? ` por ${methodStr}` : ''}`
          : formatPaymentStatus(item.paymentStatus);
        const attachStr = item.patientAttachmentName
          ? ` (📎 Documento adjunto: ${item.patientAttachmentName})`
          : '';
        lines.push(
          `${idx + 1}. ${dtStr} - ${item.service} (${modStr}) · ${priceStr} [${payStr}] · Estado cita: ${statusStr}${attachStr}`,
        );
      });
      if (attachmentsCount > 0) {
        lines.push(`\n📎 Se han localizado ${attachmentsCount} documento(s) adjunto(s) en tus citas y se han empaquetado en un archivo ZIP.`);
      }
      textSummary = lines.join('\n');
    }

    return {
      contact: contactInfo,
      items,
      totalCitas: items.length,
      attachmentsCount,
      pdfBuffer,
      xlsxBuffer,
      csvBuffer,
      zipBuffer,
      textSummary,
      filenameBase,
    };
  }

}

