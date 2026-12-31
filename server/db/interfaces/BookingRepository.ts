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
import type { TransactionContext } from './TransactionContext.ts';

/**
 * Asynchronous Booking, Slot Conflict, Clinic Desk Config, and Desk Session Repository.
 * Implementations must map slot uniqueness violations to `SlotConflictError` and
 * linked-payment delete violations to `AppointmentInUseError`.
 */
export interface BookingRepository {
  getBookedSlotMinutesForDate(visitDate: string, tx?: TransactionContext): Promise<number[]>;

  getDailyIpBookingCount(
    ip: string,
    istDate: string,
    tx?: TransactionContext,
  ): Promise<number>;

  countActiveFutureBookingsForPhone(
    patientPhone: string,
    todayIst: string,
    minutesNowIst: number,
    tx?: TransactionContext,
  ): Promise<number>;

  checkBookingEligibility(
    input: BookingQuotaCheckInput,
    tx?: TransactionContext,
  ): Promise<BookingQuotaEligibilityResult>;

  incrementDailyIpBookingCount(
    ip: string,
    istDate: string,
    tx?: TransactionContext,
  ): Promise<number>;

  /**
   * Checks whether an active ('confirmed') appointment already occupies `(visitDate, slotStartMinutes)`.
   * Implementations may still rely on database unique index constraints as the final race guard.
   */
  hasActiveSlotConflict(
    visitDate: string,
    slotStartMinutes: number,
    tx?: TransactionContext,
  ): Promise<boolean>;

  createAppointmentRecord(
    input: CreateAppointmentRecordInput,
    tx?: TransactionContext,
  ): Promise<StoredAppointment>;

  /**
   * Dedicated atomic booking operation executing within a single ACID transaction:
   * 1. Enforces IP daily booking quota.
   * 2. Enforces mobile phone active future booking quota.
   * 3. Checks/enforces active-slot uniqueness (`SlotConflictError` on conflict).
   * 4. Persists the appointment record.
   * 5. Increments daily IP counter only when insertion succeeds (rolls back on any error).
   */
  createAppointmentWithQuotas(
    input: CreateAppointmentAtomicInput,
    tx?: TransactionContext,
  ): Promise<CreateAppointmentAtomicResult>;

  getAppointmentById(id: string, tx?: TransactionContext): Promise<StoredAppointment | null>;

  getAppointmentBySlipCode(
    code: string,
    nowMs?: number,
    tx?: TransactionContext,
  ): Promise<StoredAppointment | null>;

  resolveSlipCode(
    code: string,
    nowMs?: number,
    tx?: TransactionContext,
  ): Promise<AppointmentSlipSummary | null>;

  updateAppointmentDeliveryMetadata(
    id: string,
    meta: UpdateAppointmentDeliveryMetaInput,
    tx?: TransactionContext,
  ): Promise<void>;

  cancelAppointmentBySlipCode(
    code: string,
    nowMs?: number,
    tx?: TransactionContext,
  ): Promise<StoredAppointment | null>;

  listAppointments(
    options: ListAppointmentsOptions,
    tx?: TransactionContext,
  ): Promise<StoredAppointment[]>;

  listAppointmentHistoryByPhone(
    patientPhone: string,
    tx?: TransactionContext,
  ): Promise<StoredAppointment[]>;

  updateAppointmentStatus(
    id: string,
    nextStatus: AppointmentStatus,
    tx?: TransactionContext,
  ): Promise<StoredAppointment | null>;

  deleteAppointmentRecord(id: string, tx?: TransactionContext): Promise<boolean>;

  getStoredDeskPasscodeHash(tx?: TransactionContext): Promise<string | null>;

  claimDeskPasscodeHash(passcode: string, tx?: TransactionContext): Promise<boolean>;

  createDeskSessionRecord(
    sessionIdHash: string,
    expiresAt: EpochMillis,
    tx?: TransactionContext,
  ): Promise<void>;

  hasActiveDeskSession(
    sessionIdHash: string,
    nowMs?: number,
    tx?: TransactionContext,
  ): Promise<boolean>;

  revokeDeskSessionRecord(sessionIdHash: string, tx?: TransactionContext): Promise<boolean>;
}
