import { MigrationInterface, QueryRunner } from 'typeorm';

export class UpdateBanoGongDic20261796465000000 implements MigrationInterface {
  name = 'UpdateBanoGongDic20261796465000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      UPDATE services
      SET "eventStartDate" = '2026-12-12T17:00:00.000Z',
          "eventEndDate" = '2026-12-12T19:00:00.000Z',
          "eventDatesText" = E'📅 Sábado 12 de diciembre de 2026, de 18:00 a 20:00 h\n📍 Club Social Parque Granada, Calle Holanda 1 · Fuenlabrada (Junto al Metro Parque Europa)\n💛 16 € · 14 € alumnos o si vienes acompañado/a',
          "scheduleText" = 'Sábado 12 de diciembre de 2026, de 18:00 a 20:00 h',
          sinfechadefinitiva = 'N',
          textosinfechadefinitiva = NULL,
          textoespecifico = E'🔔 *Baño de Gong · Especial Cierre del Año*\n✨ Especial Sistema Inmunitario',
          "flyerParticularUrl" = '/flyers/banogongparticular.jpg',
          "flyerParticularPath" = 'public/flyers/banogongparticular.jpg',
          "videoParticularUrl" = '/videos/Bano-de-Gong_particular.mp4',
          "videoParticularPath" = 'public/videos/Bano-de-Gong_particular.mp4',
          description = 'Un sábado al mes. Sesión completa de 2 horas: preparación, baño de sonido envolvente con gongs y meditación integradora. Próxima sesión: Sábado 12 de diciembre de 2026, de 18:00 a 20:00 h. Club Social Parque Granada, Calle Holanda 1 · Fuenlabrada. Aforo máximo: 30 personas. 16 € · 14 € alumnos o si vienes acompañado/a.'
      WHERE id = '3886172f-4a00-4af7-9d5f-5c4015e07f9c' OR name ILIKE '%Baño de Gong%'
    `);

    await queryRunner.query(`
      UPDATE agent_configs
      SET services = (
        SELECT jsonb_agg(
          jsonb_build_object(
            'name', s.name,
            'durationMinutes', s."durationMinutes",
            'price', s.price,
            'serviceType', s."serviceType",
            'eventDatesText', s."eventDatesText",
            'scheduleText', s."scheduleText",
            'description', s.description,
            'weeklySchedule', s."weeklySchedule",
            'maxCapacity', s."maxCapacity",
            'minQuorum', s."minQuorum",
            'paymentType', s."paymentType",
            'externalPaymentUrl', s."externalPaymentUrl",
            'allowedModalities', s."allowedModalities",
            'requiresReason', s."requiresReason",
            'sinfechadefinitiva', s.sinfechadefinitiva,
            'textosinfechadefinitiva', s.textosinfechadefinitiva,
            'sinpreciodefinitivo', s.sinpreciodefinitivo,
            'textosinpreciodefinitivo', s.textosinpreciodefinitivo,
            'flyerUrl', s."flyerUrl",
            'flyerParticularUrl', s."flyerParticularUrl",
            'videoUrl', s."videoUrl",
            'videoParticularUrl', s."videoParticularUrl",
            'textoespecifico', s.textoespecifico
          )
        )
        FROM services s
        WHERE s."isActive" = true
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // No-op rollback
  }
}
