import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Contact } from '../common/entities/contact.entity';
import { TelegramService } from '../telegram/telegram.service';

const HEARTBEAT_RECIPIENT_NAME = 'jose ignacio gomez raya';
const HEARTBEAT_FALLBACK_PHONE_DIGITS = '649453996';
const HEARTBEAT_MESSAGE = 'Estoy vivo';

@Injectable()
export class TelegramHeartbeatService {
  private readonly logger = new Logger(TelegramHeartbeatService.name);

  constructor(
    @InjectRepository(Contact)
    private readonly contactsRepo: Repository<Contact>,
    @Optional()
    private readonly telegramService?: TelegramService,
  ) {}

  /**
   * Proceso totalmente independiente (22:00 hora de Madrid):
   * envía un mensaje diario por Telegram a Jose Ignacio Gomez Raya
   * diciendo "Estoy vivo" para confirmar que el servicio sigue activo.
   */
  @Cron('0 22 * * *', { timeZone: 'Europe/Madrid' })
  async handleDailyTelegramHeartbeatCron(): Promise<void> {
    this.logger.log(
      'Ejecutando cron diario de Telegram heartbeat (22:00 Madrid): enviando "Estoy vivo" a Jose Ignacio Gomez Raya...',
    );
    await this.sendHeartbeat();
  }

  async sendHeartbeat(): Promise<{
    ok: boolean;
    contactId?: string;
    chatId?: string;
    error?: string;
  }> {
    if (!this.telegramService) {
      const error = 'TelegramService no está disponible.';
      this.logger.warn(`Telegram heartbeat omitido: ${error}`);
      return { ok: false, error };
    }

    const contact = await this.findTargetContact();
    if (!contact) {
      const error =
        'No se encontró el contacto de Jose Ignacio Gomez Raya conectado a Telegram.';
      this.logger.warn(`Telegram heartbeat omitido: ${error}`);
      return { ok: false, error };
    }

    try {
      const res = await this.telegramService.sendAutomatedTextMessage({
        agentKey: 'booking',
        contact,
        body: HEARTBEAT_MESSAGE,
      });

      if (res.ok) {
        this.logger.log(
          `Telegram heartbeat ("${HEARTBEAT_MESSAGE}") enviado correctamente a ${contact.name} (chatId: ${contact.telegramChatId}).`,
        );
        return {
          ok: true,
          contactId: contact.id,
          chatId: contact.telegramChatId || undefined,
        };
      }

      const error = res.error || 'Error enviando mensaje por Telegram.';
      this.logger.error(
        `Error enviando Telegram heartbeat a ${contact.name}: ${error}`,
      );
      return {
        ok: false,
        contactId: contact.id,
        chatId: contact.telegramChatId || undefined,
        error,
      };
    } catch (err: any) {
      const error = err?.message || String(err);
      this.logger.error(`Excepción en Telegram heartbeat: ${error}`);
      return { ok: false, contactId: contact.id, error };
    }
  }

  private async findTargetContact(): Promise<Contact | null> {
    // 1. Buscar por nombre exacto/parcial con Telegram conectado
    const byName = await this.contactsRepo
      .createQueryBuilder('c')
      .where('LOWER(c.name) LIKE :name', {
        name: `%${HEARTBEAT_RECIPIENT_NAME}%`,
      })
      .andWhere("c.conectadotelegram = 'S'")
      .andWhere('c.telegramChatId IS NOT NULL')
      .andWhere("TRIM(c.telegramChatId) <> ''")
      .orderBy('c.updatedAt', 'DESC')
      .getOne();

    if (byName) return byName;

    // 2. Respaldo: buscar por teléfono principal del destinatario con Telegram conectado
    const byPhone = await this.contactsRepo
      .createQueryBuilder('c')
      .where("regexp_replace(COALESCE(c.phone, ''), '[^0-9]', '', 'g') LIKE :dig", {
        dig: `%${HEARTBEAT_FALLBACK_PHONE_DIGITS}`,
      })
      .andWhere("c.conectadotelegram = 'S'")
      .andWhere('c.telegramChatId IS NOT NULL')
      .andWhere("TRIM(c.telegramChatId) <> ''")
      .orderBy('c.updatedAt', 'DESC')
      .getOne();

    return byPhone || null;
  }
}
