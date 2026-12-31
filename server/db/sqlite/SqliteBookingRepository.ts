import {
  cancelAppointmentBySlipCode as sqliteCancelAppointmentBySlipCode,
  claimDeskPasscodeHash as sqliteClaimDeskPasscodeHash,
  countActiveFutureBookingsForPhone as sqliteCountActiveFutureBookingsForPhone,
  createAppointmentRecord as sqliteCreateAppointmentRecord,
  createDeskSessionRecord as sqliteCreateDeskSessionRecord,
  deleteAppointmentRecord as sqliteDeleteAppointmentRecord,
  getAppointmentById as sqliteGetAppointmentById,
  getAppointmentBySlipCode as sqliteGetAppointmentBySlipCode,
  getBookedSlotMinutesForDate as sqliteGetBookedSlotMinutesForDate,
  getDailyIpBookingCount as sqliteGetDailyIpBookingCount,
  getSharedSqliteDb,
  getStoredDeskPasscodeHash as sqliteGetStoredDeskPasscodeHash,
  hasActiveDeskSession as sqliteHasActiveDeskSession,
  incrementDailyIpBookingCount as sqliteIncrementDailyIpBookingCount,
  listAppointmentHistoryByPhone as sqliteListAppointmentHistoryByPhone,
  listAppointmentsForDesk as sqliteListAppointmentsForDesk,
  resolveSlipCodeFromDb as sqliteResolveSlipCodeFromDb,
  revokeDeskSessionRecord as sqliteRevokeDeskSessionRecord,
  updateAppointmentDeliveryMetadata as sqliteUpdateAppointmentDeliveryMetadata,
  updateAppointmentStatus as sqliteUpdateAppointmentStatus,
} from '../../bookingsDb.ts';
import type { BookingRepository } from '../interfaces/BookingRepository.ts';
import type { TransactionContext } from '../interfaces/TransactionContext.ts';
import type {
  AppointmentSlipSummary,
  AppointmentStatus,
  BookingQuotaCheckInput,
  BookingQuotaEligibilityResult,
  CreateAppointmentAtomicInput,
  CreateAppointmentAtomicResult,
  CreateAppointmentRecordInput,
  ListAppointmentsOptions,
  StoredAppointment,
  UpdateAppointmentDeliveryMetaInput,
} from '../types/booking.types.ts';
import type { EpochMillis } from '../types/database.types.ts';
import { assertActiveSqliteTx, mapSqliteError } from './sqliteErrorMapper.ts';

export class SqliteBookingRepository implements BookingRepository {
  async getBookedSlotMinutesForDate(
    visitDate: string,
    tx?: TransactionContext,
  ): Promise<number[]> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteGetBookedSlotMinutesForDate(visitDate);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async getDailyIpBookingCount(
    ip: string,
    istDate: string,
    tx?: TransactionContext,
  ): Promise<number> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteGetDailyIpBookingCount(ip, istDate);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async countActiveFutureBookingsForPhone(
    patientPhone: string,
    todayIst: string,
    minutesNowIst: number,
    tx?: TransactionContext,
  ): Promise<number> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteCountActiveFutureBookingsForPhone(patientPhone, todayIst, minutesNowIst);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async checkBookingEligibility(
    input: BookingQuotaCheckInput,
    tx?: TransactionContext,
  ): Promise<BookingQuotaEligibilityResult> {
    assertActiveSqliteTx(tx);
    try {
      const dailyIpCount = sqliteGetDailyIpBookingCount(input.clientIp, input.istToday);
      const activePhoneCount = sqliteCountActiveFutureBookingsForPhone(
        input.patientPhone,
        input.istToday,
        input.istMinutesNow,
      );
      if (dailyIpCount >= input.maxDailyPerIp) {
        return { eligible: false, reason: 'IP_DAILY_LIMIT', dailyIpCount, activePhoneCount };
      }
      if (activePhoneCount >= input.maxActivePerPhone) {
        return { eligible: false, reason: 'PHONE_BOOKING_LIMIT', dailyIpCount, activePhoneCount };
      }
      return { eligible: true, dailyIpCount, activePhoneCount };
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async incrementDailyIpBookingCount(
    ip: string,
    istDate: string,
    tx?: TransactionContext,
  ): Promise<number> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteIncrementDailyIpBookingCount(ip, istDate);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async hasActiveSlotConflict(
    visitDate: string,
    slotStartMinutes: number,
    tx?: TransactionContext,
  ): Promise<boolean> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteGetBookedSlotMinutesForDate(visitDate).includes(slotStartMinutes);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async createAppointmentRecord(
    input: CreateAppointmentRecordInput,
    tx?: TransactionContext,
  ): Promise<StoredAppointment> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteCreateAppointmentRecord(input);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async createAppointmentWithQuotas(
    input: CreateAppointmentAtomicInput,
    tx?: TransactionContext,
  ): Promise<CreateAppointmentAtomicResult> {
    assertActiveSqliteTx(tx);
    const db = getSharedSqliteDb();
    const ownsTransaction = !db.isTransaction;
    db.exec(ownsTransaction ? 'BEGIN IMMEDIATE;' : 'SAVEPOINT kdc_booking_atomic_sp;');
    try {
      const dailyIpCount = sqliteGetDailyIpBookingCount(input.clientIp, input.istToday);
      if (dailyIpCount >= input.maxDailyPerIp) {
        db.exec(
          ownsTransaction
            ? 'ROLLBACK;'
            : 'ROLLBACK TO SAVEPOINT kdc_booking_atomic_sp; RELEASE SAVEPOINT kdc_booking_atomic_sp;',
        );
        return { outcome: 'ip_limit_reached', dailyIpCount };
      }

      const activePhoneCount = sqliteCountActiveFutureBookingsForPhone(
        input.appointment.patientPhone,
        input.istToday,
        input.istMinutesNow,
      );
      if (activePhoneCount >= input.maxActivePerPhone) {
        db.exec(
          ownsTransaction
            ? 'ROLLBACK;'
            : 'ROLLBACK TO SAVEPOINT kdc_booking_atomic_sp; RELEASE SAVEPOINT kdc_booking_atomic_sp;',
        );
        return { outcome: 'phone_limit_reached', activePhoneCount };
      }

      const created = sqliteCreateAppointmentRecord(input.appointment);
      sqliteIncrementDailyIpBookingCount(input.clientIp, input.istToday);

      db.exec(ownsTransaction ? 'COMMIT;' : 'RELEASE SAVEPOINT kdc_booking_atomic_sp;');
      return { outcome: 'created', appointment: created };
    } catch (err) {
      try {
        db.exec(
          ownsTransaction
            ? 'ROLLBACK;'
            : 'ROLLBACK TO SAVEPOINT kdc_booking_atomic_sp; RELEASE SAVEPOINT kdc_booking_atomic_sp;',
        );
      } catch {
        // Ignore rollback errors
      }
      mapSqliteError(err);
    }
  }

  async getAppointmentById(
    id: string,
    tx?: TransactionContext,
  ): Promise<StoredAppointment | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteGetAppointmentById(id);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async getAppointmentBySlipCode(
    code: string,
    nowMs?: number,
    tx?: TransactionContext,
  ): Promise<StoredAppointment | null> {
    assertActiveSqliteTx(tx);
    try {
      const appt = sqliteGetAppointmentBySlipCode(code);
      if (!appt) return null;
      if (typeof nowMs === 'number' && appt.slipExpiresAt <= nowMs) {
        return null;
      }
      return appt;
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async resolveSlipCode(
    code: string,
    nowMs?: number,
    tx?: TransactionContext,
  ): Promise<AppointmentSlipSummary | null> {
    assertActiveSqliteTx(tx);
    try {
      const appt = await this.getAppointmentBySlipCode(code, nowMs, tx);
      if (!appt) {
        return null;
      }
      if (nowMs === undefined) {
        return sqliteResolveSlipCodeFromDb(code);
      }
      return {
        id: appt.id,
        patientName: appt.patientName,
        patientAge: appt.patientAge,
        patientGender: appt.patientGender,
        patientPhone: appt.patientPhone,
        patientCity: appt.patientCity,
        patientState: appt.patientState,
        visitReason: appt.visitReason,
        visitDate: appt.visitDate,
        timeSlot: appt.timeSlot,
        notes: appt.notes,
      };
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async updateAppointmentDeliveryMetadata(
    id: string,
    meta: UpdateAppointmentDeliveryMetaInput,
    tx?: TransactionContext,
  ): Promise<void> {
    assertActiveSqliteTx(tx);
    try {
      sqliteUpdateAppointmentDeliveryMetadata(id, meta);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async cancelAppointmentBySlipCode(
    code: string,
    nowMs?: number,
    tx?: TransactionContext,
  ): Promise<StoredAppointment | null> {
    assertActiveSqliteTx(tx);
    try {
      if (typeof nowMs === 'number') {
        const appt = sqliteGetAppointmentBySlipCode(code);
        if (!appt || appt.slipExpiresAt <= nowMs) return null;
      }
      return sqliteCancelAppointmentBySlipCode(code);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async listAppointments(
    options: ListAppointmentsOptions,
    tx?: TransactionContext,
  ): Promise<StoredAppointment[]> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteListAppointmentsForDesk(options);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async listAppointmentHistoryByPhone(
    patientPhone: string,
    tx?: TransactionContext,
  ): Promise<StoredAppointment[]> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteListAppointmentHistoryByPhone(patientPhone);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async updateAppointmentStatus(
    id: string,
    nextStatus: AppointmentStatus,
    tx?: TransactionContext,
  ): Promise<StoredAppointment | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteUpdateAppointmentStatus(id, nextStatus);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async deleteAppointmentRecord(id: string, tx?: TransactionContext): Promise<boolean> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteDeleteAppointmentRecord(id);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async getStoredDeskPasscodeHash(tx?: TransactionContext): Promise<string | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteGetStoredDeskPasscodeHash();
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async claimDeskPasscodeHash(passcode: string, tx?: TransactionContext): Promise<boolean> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteClaimDeskPasscodeHash(passcode);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async createDeskSessionRecord(
    sessionIdHash: string,
    expiresAt: EpochMillis,
    tx?: TransactionContext,
  ): Promise<void> {
    assertActiveSqliteTx(tx);
    try {
      sqliteCreateDeskSessionRecord(sessionIdHash, expiresAt);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async hasActiveDeskSession(
    sessionIdHash: string,
    nowMs = Date.now(),
    tx?: TransactionContext,
  ): Promise<boolean> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteHasActiveDeskSession(sessionIdHash, nowMs);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async revokeDeskSessionRecord(
    sessionIdHash: string,
    tx?: TransactionContext,
  ): Promise<boolean> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteRevokeDeskSessionRecord(sessionIdHash);
    } catch (err) {
      mapSqliteError(err);
    }
  }
}
