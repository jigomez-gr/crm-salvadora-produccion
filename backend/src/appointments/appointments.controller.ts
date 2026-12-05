import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Param,
  Body,
  Query,
  HttpCode,
  HttpStatus,
  UseGuards,
  Res,
  UploadedFile,
  UseInterceptors,
  BadRequestException,
} from '@nestjs/common';
import { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { AppointmentsService } from './appointments.service';
import {
  generatePaymentsCsv,
  generatePaymentsXlsx,
  generatePaymentsPdf,
} from './payments-export.generator';
import {
  generateAppointmentsCsv,
  generateAppointmentsXlsx,
  generateAppointmentsPdf,
  generateAppointmentsZip,
  cleanSafeFilename,
} from './appointments-export.generator';
import {
  CreateAppointmentDto,
  UpdateAppointmentDto,
  UploadPatientAttachmentDto,
  RunAiAnalysisDto,
  RejectAppointmentDto,
  UpdateAppointmentPaymentDto,
  QueryAppointmentPaymentsDto,
  QueryAppointmentsExportDto,
} from './dto/appointment.dto';
import { AppointmentStatus } from '../common/entities/appointment.entity';
import { UserRole } from '../common/entities/user.entity';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser, AuthUser } from '../auth/current-user.decorator';

@Controller('appointments')
@UseGuards(JwtAuthGuard)
export class AppointmentsController {
  constructor(private readonly appointmentsService: AppointmentsService) {}

  @Get()
  findAll(
    @CurrentUser() user: AuthUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('serviceId') serviceId?: string,
    @Query('calendarId') calendarId?: string,
    @Query('status') status?: AppointmentStatus,
  ) {
    const managerId = user.role === UserRole.SERVICE_MANAGER ? user.id : undefined;
    return this.appointmentsService.findAll(from, to, {
      serviceId,
      calendarId,
      status,
      managerId,
    });
  }

  @Get('next-available-slots')
  async getNextAvailableSlots(
    @Query('serviceId') serviceId?: string,
    @Query('serviceName') serviceName?: string,
    @Query('startDate') startDate?: string,
    @Query('daysAhead') daysAhead?: string,
  ) {
    const days = daysAhead ? parseInt(daysAhead, 10) : 28;
    return this.appointmentsService.getNextAvailableSlots(
      serviceId,
      serviceName,
      startDate,
      isNaN(days) ? 28 : days,
    );
  }

  // Static routes MUST be declared before the `:id` param route.
  @Get('today')
  findToday(@CurrentUser() user: AuthUser) {
    const managerId = user.role === UserRole.SERVICE_MANAGER ? user.id : undefined;
    return this.appointmentsService.findToday(undefined, managerId);
  }

  @Get('pending')
  findPending(@CurrentUser() user: AuthUser) {
    const managerId = user.role === UserRole.SERVICE_MANAGER ? user.id : undefined;
    return this.appointmentsService.findAll(undefined, undefined, {
      status: AppointmentStatus.PENDING_APPROVAL,
      managerId,
    });
  }

  @Post('generate-weekly-yoga')
  async generateWeeklyYoga() {
    return this.appointmentsService.generateWeeklyStudentAppointments();
  }

  @Post('yoga-subscription/:contactId/cancel')
  async cancelYogaSubscription(
    @Param('contactId') contactId: string,
    @Body() dto: { reason?: string },
    @CurrentUser() user: AuthUser,
  ) {
    return this.appointmentsService.cancelYogaSubscription(
      contactId,
      dto?.reason,
      user?.name || user?.email || 'admin',
    );
  }

  @Post('yoga-subscription/:contactId/change')
  async changeYogaSubscription(
    @Param('contactId') contactId: string,
    @Body() dto: { modality?: string; schedule: Array<{ day: number; time: string }>; reason?: string },
    @CurrentUser() user: AuthUser,
  ) {
    return this.appointmentsService.changeYogaSubscription(
      contactId,
      dto,
      user?.name || user?.email || 'admin',
    );
  }

  @Get('yoga-subscription/:contactId')
  async getYogaSubscription(@Param('contactId') contactId: string) {
    return this.appointmentsService.getYogaSubscription(contactId);
  }

  @Get('yoga-capacity')
  async getYogaCapacity(
    @Query('schedule') scheduleJson?: string,
    @Query('contactId') contactId?: string,
  ) {
    let schedule: Array<{ day: number | string; time: string }> = [];
    if (scheduleJson) {
      try {
        schedule = JSON.parse(scheduleJson);
      } catch {
        schedule = [];
      }
    }
    return this.appointmentsService.checkYogaPermanentCapacity(schedule, contactId);
  }

  /**
   * Exporta el listado actual de citas según los filtros visualizados en pantalla a XLSX, CSV, PDF o ZIP (con adjuntos de pacientes).
   * Por confidencialidad médica y protección de datos, bajo ninguna circunstancia incluye diagnósticos clínicos.
   */
  @Get('export')
  async exportAppointments(
    @Query() query: QueryAppointmentsExportDto,
    @CurrentUser() user: AuthUser,
    @Res() res: Response,
  ) {
    const managerId = user.role === UserRole.SERVICE_MANAGER ? user.id : undefined;
    const { items, filterInfo, reportTitle } =
      await this.appointmentsService.getAppointmentsForExport(query, managerId);

    const format = (query.format || 'xlsx').toLowerCase();
    const dateSuffix = new Date().toISOString().slice(0, 10);
    const searchSlug = query.search ? cleanSafeFilename(query.search) : 'listado';
    const baseFilename = `citas_${searchSlug}_${dateSuffix}`;

    if (format === 'csv') {
      const buffer = generateAppointmentsCsv(items, filterInfo, reportTitle);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${baseFilename}.csv"`);
      res.setHeader('Content-Length', buffer.length);
      return res.end(buffer);
    }

    if (format === 'pdf') {
      const buffer = await generateAppointmentsPdf(items, filterInfo, reportTitle);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${baseFilename}.pdf"`);
      res.setHeader('Content-Length', buffer.length);
      return res.end(buffer);
    }

    if (format === 'zip') {
      const buffer = await generateAppointmentsZip(items, filterInfo, reportTitle);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${baseFilename}.zip"`);
      res.setHeader('Content-Length', buffer.length);
      return res.end(buffer);
    }

    // Default: xlsx
    const buffer = await generateAppointmentsXlsx(items, filterInfo, reportTitle);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', `attachment; filename="${baseFilename}.xlsx"`);
    res.setHeader('Content-Length', buffer.length);
    return res.end(buffer);
  }

  @Get('payments/export')
  async exportPayments(
    @Query() query: QueryAppointmentPaymentsDto,
    @Res() res: Response,
  ) {
    const { items, summary } = await this.appointmentsService.getAppointmentPayments(query);

    const format = (query.format || 'csv').toLowerCase();
    const filterParts: string[] = [];
    if (query.startDate) filterParts.push(`Desde: ${query.startDate}`);
    if (query.endDate) filterParts.push(`Hasta: ${query.endDate}`);
    if (query.service && query.service !== 'all') filterParts.push(`Servicio: ${query.service}`);
    if (query.paymentStatus && query.paymentStatus !== 'all') filterParts.push(`Estado: ${query.paymentStatus}`);
    if (query.paymentMethod && query.paymentMethod !== 'all') filterParts.push(`Método: ${query.paymentMethod}`);
    if (query.search) filterParts.push(`Búsqueda: ${query.search}`);
    const filterInfo = filterParts.join(' | ') || 'Todas las citas consultadas';

    const dateSuffix = new Date().toISOString().slice(0, 10);

    if (format === 'xlsx') {
      const buffer = await generatePaymentsXlsx(items, summary, filterInfo);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="cobros_citas_${dateSuffix}.xlsx"`,
      );
      return res.send(buffer);
    }

    if (format === 'pdf') {
      const buffer = await generatePaymentsPdf(items, summary, filterInfo);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="cobros_citas_${dateSuffix}.pdf"`,
      );
      return res.send(buffer);
    }

    // Default to CSV
    const buffer = generatePaymentsCsv(items, summary, filterInfo);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="cobros_citas_${dateSuffix}.csv"`,
    );
    return res.send(buffer);
  }

  @Get('payments')
  getPayments(@Query() query: QueryAppointmentPaymentsDto) {
    return this.appointmentsService.getAppointmentPayments(query);
  }

  @Patch(':id/payment')
  patchPayment(
    @Param('id') id: string,
    @Body() dto: UpdateAppointmentPaymentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.appointmentsService.updatePayment(id, dto, user.name || user.email);
  }

  @Put(':id/payment')
  putPayment(
    @Param('id') id: string,
    @Body() dto: UpdateAppointmentPaymentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.appointmentsService.updatePayment(id, dto, user.name || user.email);
  }

  @Post('analyze-ai')
  async analyzeAiStandalone(@Body() dto: RunAiAnalysisDto) {
    return this.appointmentsService.analyzeImageStandalone(dto);
  }

  @Post(':id/analyze-ai')
  async analyzeAiForAppointment(
    @Param('id') id: string,
    @Body() dto: RunAiAnalysisDto,
  ) {
    return this.appointmentsService.runAiAnalysisOnAppointment(id, dto);
  }

  @Get(':id/ai-cropped-image')
  async getAiCroppedImage(@Param('id') id: string, @Res() res: Response) {
    const { buffer, mimeType } = await this.appointmentsService.getAiCroppedImage(id);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Length', buffer.length);
    res.end(buffer);
  }

  @Get('recoveries/contact/:contactId')
  async getContactRecoveries(@Param('contactId') contactId: string) {
    return this.appointmentsService.getAvailableYogaRecoveries(contactId);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.appointmentsService.findOne(id);
  }

  @Post()
  create(@Body() dto: CreateAppointmentDto) {
    return this.appointmentsService.create(dto);
  }

  @Post(':id/accept')
  async accept(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.appointmentsService.accept(id, user.name || user.email || user.id);
  }

  @Post(':id/resend-confirmation')
  async resendConfirmation(@Param('id') id: string) {
    const sent = await this.appointmentsService.sendAppointmentConfirmationNotification(id);
    return { ok: sent };
  }

  @Post(':id/reject')
  async reject(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto?: RejectAppointmentDto,
  ) {
    return this.appointmentsService.reject(
      id,
      user.name || user.email || user.id,
      dto?.reason,
      dto?.requestReschedule,
      dto?.proposedTimes,
    );
  }

  @Post(':id/response-document')
  async saveResponseDocument(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Body() docData: {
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
  ) {
    const signer = user.name || user.email || 'Responsable';
    return this.appointmentsService.saveResponseDocument(id, docData, signer);
  }

  @Get(':id/doctor-report/pdf')
  async viewDoctorReportPdf(@Param('id') id: string, @Res() res: Response) {
    const { buffer, filename, mimeType } = await this.appointmentsService.getDoctorReportPdf(id);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Content-Length', buffer.length);
    res.end(buffer);
  }

  @Get(':id/doctor-report/download')
  async downloadDoctorReportPdf(@Param('id') id: string, @Res() res: Response) {
    const { buffer, filename, mimeType } = await this.appointmentsService.getDoctorReportPdf(id);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', buffer.length);
    res.end(buffer);
  }

  @Post(':id/patient-attachment')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 100 * 1024 * 1024 } }))
  async uploadPatientAttachment(
    @Param('id') id: string,
    @UploadedFile() file?: Express.Multer.File,
    @Body() base64Dto?: UploadPatientAttachmentDto,
  ) {
    if (file) {
      return this.appointmentsService.savePatientAttachment(id, {
        buffer: file.buffer,
        originalname: file.originalname,
        mimetype: file.mimetype,
        size: file.size,
      });
    }

    if (base64Dto?.base64Data && base64Dto?.fileName) {
      const cleanBase64 = base64Dto.base64Data.replace(/^data:.*,/, '');
      const buffer = Buffer.from(cleanBase64, 'base64');
      return this.appointmentsService.savePatientAttachment(id, {
        buffer,
        originalname: base64Dto.fileName,
        mimetype: base64Dto.mimeType || 'application/octet-stream',
        size: buffer.length,
      });
    }

    throw new BadRequestException('No se ha proporcionado ningún archivo para adjuntar.');
  }

  @Get(':id/patient-attachment/view')
  async viewPatientAttachment(@Param('id') id: string, @Res() res: Response) {
    const { buffer, filename, mimeType } = await this.appointmentsService.getPatientAttachment(id);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Content-Length', buffer.length);
    res.end(buffer);
  }

  @Get(':id/patient-attachment/download')
  async downloadPatientAttachment(@Param('id') id: string, @Res() res: Response) {
    const { buffer, filename, mimeType } = await this.appointmentsService.getPatientAttachment(id);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', buffer.length);
    res.end(buffer);
  }

  @Delete(':id/patient-attachment')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deletePatientAttachment(@Param('id') id: string) {
    await this.appointmentsService.deletePatientAttachment(id);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateAppointmentDto) {
    return this.appointmentsService.update(id, dto);
  }

  // DELETE = logical cancellation (preserves history), not a hard delete.
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async cancel(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    await this.appointmentsService.cancel(id, user.id);
  }
}
