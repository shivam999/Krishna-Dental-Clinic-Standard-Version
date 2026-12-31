import crypto from 'node:crypto';
import { executePgQuery, type PgPoolLike } from '../../pgConnection.ts';
import type { PgQueryable, PgQueryResultRow } from '../../pgSchemaVerify.ts';
import {
  DatabaseTransactionError,
  SlotConflictError,
} from '../errors/DatabaseErrors.ts';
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
import {
  toIsoTimestampString,
  toSafeEpochMillis,
  type EpochMillis,
} from '../types/database.types.ts';
import { resolvePgExecutor, runWithPgExecutor } from './PostgresTransactionContext.ts';
import {
  computeIpHashCandidates,
  hashPasswordScrypt,
} from './postgresCryptoHelpers.ts';
import { mapPostgresError } from './postgresErrorMapper.ts';

interface PgAppointmentRow extends PgQueryResultRow {
  id: string;
  status: string;
  patient_name: string;
  patient_age: string | null;
  patient_gender: string | null;
  patient_phone: string;
  patient_email: string | null;
  patient_city: string | null;
  patient_state: string | null;
  visit_reason: string;
  visit_date: string;
  time_slot: string;
  slot_start_minutes: number;
  notes: string;
  slip_code: string;
  slip_expires_at: string | number | bigint;
  clinic_notified: boolean;
  clinic_notify_channels: string;
  patient_notified: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapAppointmentRow(row: PgAppointmentRow): StoredAppointment {
  const status: AppointmentStatus =
    row.status === 'completed' || row.status === 'cancelled' ? row.status : 'confirmed';
  return {
    id: row.id,
    status,
    patientName: row.patient_name,
    patientAge: row.patient_age || undefined,
    patientGender: row.patient_gender || undefined,
    patientPhone: row.patient_phone,
    patientEmail: row.patient_email?.trim() || undefined,
    patientCity: row.patient_city || undefined,
    patientState: row.patient_state || undefined,
    visitReason: row.visit_reason,
    visitDate: row.visit_date,
    timeSlot: row.time_slot,
    slotStartMinutes: Number(row.slot_start_minutes),
    notes: row.notes || '',
    slipCode: row.slip_code,
    slipExpiresAt: toSafeEpochMillis(row.slip_expires_at, 'appointments.slip_expires_at'),
    clinicNotified: Boolean(row.clinic_notified),
    clinicNotifyChannels: row.clinic_notify_channels
      ? row.clinic_notify_channels.split(',').filter(Boolean)
      : [],
    patientNotified: Boolean(row.patient_notified),
    createdAt: toIsoTimestampString(row.created_at, 'appointments.created_at'),
    updatedAt: toIsoTimestampString(row.updated_at, 'appointments.updated_at'),
  };
}

function generateSlipCode(): string {
  return crypto.randomBytes(16).toString('base64url');
}

export class PostgresBookingRepository implements BookingRepository {
  constructor(
    private readonly getPool: () => PgPoolLike,
    private readonly boundTx?: TransactionContext,
    private readonly env: Record<string, string | undefined> = process.env,
  ) {}

  private resolveEffectiveTx(tx?: TransactionContext): TransactionContext | undefined {
    if (this.boundTx !== undefined && tx !== undefined && tx !== this.boundTx) {
      throw new DatabaseTransactionError(
        'Mismatched transaction context passed to transaction-bound booking repository.',
      );
    }
    return tx ?? this.boundTx;
  }

  private getExecutor(tx?: TransactionContext): PgQueryable {
    return resolvePgExecutor(this.getPool(), this.resolveEffectiveTx(tx));
  }

  async getBookedSlotMinutesForDate(
    visitDate: string,
    tx?: TransactionContext,
  ): Promise<number[]> {
    try {
      const rows = await executePgQuery<{ slot_start_minutes: number }>(
        this.getExecutor(tx),
        `SELECT slot_start_minutes
         FROM public.appointments
         WHERE visit_date = $1 AND status = 'confirmed'
         ORDER BY slot_start_minutes ASC`,
        [visitDate],
      );
      return rows.map((row) => Number(row.slot_start_minutes));
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async getDailyIpBookingCount(
    ip: string,
    istDate: string,
    tx?: TransactionContext,
  ): Promise<number> {
    try {
      const ipHashes = computeIpHashCandidates(ip, this.env);
      const rows = await executePgQuery<{ total: number }>(
        this.getExecutor(tx),
        `SELECT COALESCE(SUM(count), 0)::int AS total
         FROM public.ip_daily_bookings
         WHERE ip_hash = ANY($1::text[]) AND booking_date = $2`,
        [ipHashes.readHashes, istDate],
      );
      return Number(rows[0]?.total ?? 0);
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async countActiveFutureBookingsForPhone(
    patientPhone: string,
    todayIst: string,
    minutesNowIst: number,
    tx?: TransactionContext,
  ): Promise<number> {
    try {
      const canonicalPhone = patientPhone.trim();
      const rows = await executePgQuery<{ total: number }>(
        this.getExecutor(tx),
        `SELECT COUNT(*)::int AS total
         FROM public.appointments
         WHERE patient_phone = $1
           AND status = 'confirmed'
           AND (visit_date > $2 OR (visit_date = $2 AND slot_start_minutes > $3))`,
        [canonicalPhone, todayIst, minutesNowIst],
      );
      return Number(rows[0]?.total ?? 0);
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async checkBookingEligibility(
    input: BookingQuotaCheckInput,
    tx?: TransactionContext,
  ): Promise<BookingQuotaEligibilityResult> {
    const dailyIpCount = await this.getDailyIpBookingCount(input.clientIp, input.istToday, tx);
    const activePhoneCount = await this.countActiveFutureBookingsForPhone(
      input.patientPhone,
      input.istToday,
      input.istMinutesNow,
      tx,
    );

    if (dailyIpCount >= input.maxDailyPerIp) {
      return { eligible: false, reason: 'IP_DAILY_LIMIT', dailyIpCount, activePhoneCount };
    }
    if (activePhoneCount >= input.maxActivePerPhone) {
      return { eligible: false, reason: 'PHONE_BOOKING_LIMIT', dailyIpCount, activePhoneCount };
    }
    return { eligible: true, dailyIpCount, activePhoneCount };
  }

  async incrementDailyIpBookingCount(
    ip: string,
    istDate: string,
    tx?: TransactionContext,
  ): Promise<number> {
    try {
      const executor = this.getExecutor(tx);
      const ipHashes = computeIpHashCandidates(ip, this.env);
      await executePgQuery(
        executor,
        `INSERT INTO public.ip_daily_bookings (ip_hash, booking_date, count, updated_at)
         VALUES ($1, $2, 1, NOW())
         ON CONFLICT (ip_hash, booking_date)
         DO UPDATE SET count = public.ip_daily_bookings.count + 1, updated_at = NOW()`,
        [ipHashes.writeHash, istDate],
      );
      const rows = await executePgQuery<{ total: number }>(
        executor,
        `SELECT COALESCE(SUM(count), 0)::int AS total
         FROM public.ip_daily_bookings
         WHERE ip_hash = ANY($1::text[]) AND booking_date = $2`,
        [ipHashes.readHashes, istDate],
      );
      return Number(rows[0]?.total ?? 0);
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async hasActiveSlotConflict(
    visitDate: string,
    slotStartMinutes: number,
    tx?: TransactionContext,
  ): Promise<boolean> {
    try {
      const rows = await executePgQuery<{ occupied: number }>(
        this.getExecutor(tx),
        `SELECT 1 AS occupied
         FROM public.appointments
         WHERE visit_date = $1 AND slot_start_minutes = $2 AND status = 'confirmed'
         LIMIT 1`,
        [visitDate, slotStartMinutes],
      );
      return rows.length > 0;
    } catch (err) {
      mapPostgresError(err);
    }
  }

  private async insertAppointmentWithExecutor(
    executor: PgQueryable,
    input: CreateAppointmentRecordInput,
  ): Promise<StoredAppointment> {
    const slipCode = generateSlipCode();
    const slipExpiresAt = Date.now() + input.slipTtlMs;
    const normalizedEmail = input.patientEmail?.trim() || null;
    const rows = await executePgQuery<PgAppointmentRow>(
      executor,
      `INSERT INTO public.appointments (
         id, status, patient_name, patient_age, patient_gender, patient_phone,
         patient_city, patient_state, visit_reason, visit_date, time_slot,
         slot_start_minutes, notes, slip_code, slip_expires_at, patient_email,
         clinic_notified, clinic_notify_channels, patient_notified,
         created_at, updated_at
       ) VALUES (
         $1, 'confirmed', $2, $3, $4, $5,
         $6, $7, $8, $9, $10,
         $11, $12, $13, $14, $15,
         FALSE, '', FALSE,
         NOW(), NOW()
       )
       RETURNING *`,
      [
        input.id,
        input.patientName,
        input.patientAge ?? null,
        input.patientGender ?? null,
        input.patientPhone.trim(),
        input.patientCity ?? null,
        input.patientState ?? null,
        input.visitReason,
        input.visitDate,
        input.timeSlot,
        input.slotStartMinutes,
        input.notes,
        slipCode,
        slipExpiresAt,
        normalizedEmail,
      ],
    );
    return mapAppointmentRow(rows[0]);
  }

  async createAppointmentRecord(
    input: CreateAppointmentRecordInput,
    tx?: TransactionContext,
  ): Promise<StoredAppointment> {
    try {
      return await this.insertAppointmentWithExecutor(this.getExecutor(tx), input);
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async createAppointmentWithQuotas(
    input: CreateAppointmentAtomicInput,
    tx?: TransactionContext,
  ): Promise<CreateAppointmentAtomicResult> {
    try {
      const effectiveTx = this.resolveEffectiveTx(tx);
      const canonicalPhone = input.appointment.patientPhone.trim();
      const ipHashes = computeIpHashCandidates(input.clientIp, this.env);

      return await runWithPgExecutor(this.getPool(), effectiveTx, async (client) => {
        const useSavepoint = effectiveTx !== undefined;
        if (useSavepoint) {
          await executePgQuery(client, 'SAVEPOINT kdc_booking_atomic_sp');
        }
        try {
          // Strict global lock hierarchy: Namespace 1 (IP + date) BEFORE Namespace 2 (patient phone)
          await executePgQuery(client, 'SELECT pg_advisory_xact_lock(1, hashtext($1))', [
            `${ipHashes.lockSeed}:${input.istToday}`,
          ]);
          await executePgQuery(client, 'SELECT pg_advisory_xact_lock(2, hashtext($1))', [
            canonicalPhone,
          ]);

          const ipRows = await executePgQuery<{ total: number }>(
            client,
            `SELECT COALESCE(SUM(count), 0)::int AS total
             FROM public.ip_daily_bookings
             WHERE ip_hash = ANY($1::text[]) AND booking_date = $2`,
            [ipHashes.readHashes, input.istToday],
          );
          const dailyIpCount = Number(ipRows[0]?.total ?? 0);
          if (dailyIpCount >= input.maxDailyPerIp) {
            if (useSavepoint) {
              await executePgQuery(
                client,
                'ROLLBACK TO SAVEPOINT kdc_booking_atomic_sp; RELEASE SAVEPOINT kdc_booking_atomic_sp',
              );
            }
            return { outcome: 'ip_limit_reached', dailyIpCount };
          }

          const phoneRows = await executePgQuery<{ total: number }>(
            client,
            `SELECT COUNT(*)::int AS total
             FROM public.appointments
             WHERE patient_phone = $1
               AND status = 'confirmed'
               AND (visit_date > $2 OR (visit_date = $2 AND slot_start_minutes > $3))`,
            [canonicalPhone, input.istToday, input.istMinutesNow],
          );
          const activePhoneCount = Number(phoneRows[0]?.total ?? 0);
          if (activePhoneCount >= input.maxActivePerPhone) {
            if (useSavepoint) {
              await executePgQuery(
                client,
                'ROLLBACK TO SAVEPOINT kdc_booking_atomic_sp; RELEASE SAVEPOINT kdc_booking_atomic_sp',
              );
            }
            return { outcome: 'phone_limit_reached', activePhoneCount };
          }

          // Insert appointment (idx_appointments_active_slot serves as final concurrency guard)
          const created = await this.insertAppointmentWithExecutor(client, {
            ...input.appointment,
            patientPhone: canonicalPhone,
          });

          await executePgQuery(
            client,
            `INSERT INTO public.ip_daily_bookings (ip_hash, booking_date, count, updated_at)
             VALUES ($1, $2, 1, NOW())
             ON CONFLICT (ip_hash, booking_date)
             DO UPDATE SET count = public.ip_daily_bookings.count + 1, updated_at = NOW()`,
            [ipHashes.writeHash, input.istToday],
          );

          if (useSavepoint) {
            await executePgQuery(client, 'RELEASE SAVEPOINT kdc_booking_atomic_sp');
          }
          return { outcome: 'created', appointment: created };
        } catch (innerErr) {
          if (useSavepoint) {
            await executePgQuery(
              client,
              'ROLLBACK TO SAVEPOINT kdc_booking_atomic_sp; RELEASE SAVEPOINT kdc_booking_atomic_sp',
            ).catch(() => {});
          }
          throw innerErr;
        }
      });
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async getAppointmentById(
    id: string,
    tx?: TransactionContext,
  ): Promise<StoredAppointment | null> {
    try {
      const rows = await executePgQuery<PgAppointmentRow>(
        this.getExecutor(tx),
        'SELECT * FROM public.appointments WHERE id = $1',
        [id],
      );
      return rows[0] ? mapAppointmentRow(rows[0]) : null;
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async getAppointmentBySlipCode(
    code: string,
    nowMs = Date.now(),
    tx?: TransactionContext,
  ): Promise<StoredAppointment | null> {
    if (!/^[A-Za-z0-9_-]{12,40}$/.test(code)) return null;
    try {
      const rows = await executePgQuery<PgAppointmentRow>(
        this.getExecutor(tx),
        'SELECT * FROM public.appointments WHERE slip_code = $1 AND slip_expires_at > $2',
        [code, nowMs],
      );
      return rows[0] ? mapAppointmentRow(rows[0]) : null;
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async resolveSlipCode(
    code: string,
    nowMs = Date.now(),
    tx?: TransactionContext,
  ): Promise<AppointmentSlipSummary | null> {
    const appt = await this.getAppointmentBySlipCode(code, nowMs, tx);
    if (!appt) return null;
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
  }

  async updateAppointmentDeliveryMetadata(
    id: string,
    meta: UpdateAppointmentDeliveryMetaInput,
    tx?: TransactionContext,
  ): Promise<void> {
    try {
      await executePgQuery(
        this.getExecutor(tx),
        `UPDATE public.appointments
         SET clinic_notified = $1,
             clinic_notify_channels = $2,
             patient_notified = $3,
             updated_at = NOW()
         WHERE id = $4`,
        [
          Boolean(meta.clinicNotified),
          meta.clinicNotifyChannels.join(','),
          Boolean(meta.patientNotified),
          id,
        ],
      );
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async cancelAppointmentBySlipCode(
    code: string,
    nowMs = Date.now(),
    tx?: TransactionContext,
  ): Promise<StoredAppointment | null> {
    if (!/^[A-Za-z0-9_-]{12,40}$/.test(code)) return null;

    const runCancel = async (executor: PgQueryable): Promise<StoredAppointment | null> => {
      const rows = await executePgQuery<PgAppointmentRow>(
        executor,
        'SELECT * FROM public.appointments WHERE slip_code = $1 AND slip_expires_at > $2 FOR UPDATE',
        [code, nowMs],
      );
      const existing = rows[0];
      if (!existing) return null;
      if (existing.status === 'cancelled' || existing.status === 'completed') {
        return mapAppointmentRow(existing);
      }
      const updated = await executePgQuery<PgAppointmentRow>(
        executor,
        `UPDATE public.appointments
         SET status = 'cancelled', updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [existing.id],
      );
      return updated[0] ? mapAppointmentRow(updated[0]) : null;
    };

    try {
      return await runWithPgExecutor(
        this.getPool(),
        this.resolveEffectiveTx(tx),
        (client) => runCancel(client),
      );
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async listAppointments(
    options: ListAppointmentsOptions,
    tx?: TransactionContext,
  ): Promise<StoredAppointment[]> {
    try {
      const executor = this.getExecutor(tx);
      let rows: PgAppointmentRow[];

      if (options.scope === 'day') {
        rows = await executePgQuery<PgAppointmentRow>(
          executor,
          `SELECT * FROM public.appointments
           WHERE visit_date = $1
           ORDER BY slot_start_minutes ASC, created_at ASC`,
          [options.date],
        );
      } else if (options.scope === 'upcoming') {
        rows = await executePgQuery<PgAppointmentRow>(
          executor,
          `SELECT * FROM public.appointments
           WHERE visit_date >= $1
           ORDER BY visit_date ASC, slot_start_minutes ASC, created_at ASC
           LIMIT 500`,
          [options.date],
        );
      } else {
        rows = await executePgQuery<PgAppointmentRow>(
          executor,
          `SELECT * FROM public.appointments
           ORDER BY visit_date DESC, slot_start_minutes ASC, created_at DESC
           LIMIT 500`,
        );
      }

      return rows.map(mapAppointmentRow);
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async listAppointmentHistoryByPhone(
    patientPhone: string,
    tx?: TransactionContext,
  ): Promise<StoredAppointment[]> {
    try {
      const rows = await executePgQuery<PgAppointmentRow>(
        this.getExecutor(tx),
        `SELECT * FROM public.appointments
         WHERE patient_phone = $1
         ORDER BY visit_date DESC, slot_start_minutes DESC
         LIMIT 100`,
        [patientPhone.trim()],
      );
      return rows.map(mapAppointmentRow);
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async updateAppointmentStatus(
    id: string,
    nextStatus: AppointmentStatus,
    tx?: TransactionContext,
  ): Promise<StoredAppointment | null> {
    try {
      const rows = await executePgQuery<PgAppointmentRow>(
        this.getExecutor(tx),
        `UPDATE public.appointments
         SET status = $1, updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [nextStatus, id],
      );
      return rows[0] ? mapAppointmentRow(rows[0]) : null;
    } catch (err) {
      const pgErr = err as { code?: unknown; constraint?: unknown };
      if (pgErr?.code === '23505' && pgErr?.constraint === 'idx_appointments_active_slot') {
        throw new SlotConflictError(
          'Cannot re-confirm this appointment because another patient has booked the same 30-minute slot.',
          err,
        );
      }
      mapPostgresError(err);
    }
  }

  async deleteAppointmentRecord(id: string, tx?: TransactionContext): Promise<boolean> {
    try {
      const rows = await executePgQuery<{ id: string }>(
        this.getExecutor(tx),
        'DELETE FROM public.appointments WHERE id = $1 RETURNING id',
        [id],
      );
      return rows.length > 0;
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async getStoredDeskPasscodeHash(tx?: TransactionContext): Promise<string | null> {
    try {
      const rows = await executePgQuery<{ value: string }>(
        this.getExecutor(tx),
        'SELECT value FROM public.desk_config WHERE key = $1',
        ['desk_passcode_hash'],
      );
      return rows[0]?.value ?? null;
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async claimDeskPasscodeHash(passcode: string, tx?: TransactionContext): Promise<boolean> {
    try {
      const encoded = hashPasswordScrypt(passcode);
      const rows = await executePgQuery<{ key: string }>(
        this.getExecutor(tx),
        `INSERT INTO public.desk_config (key, value, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO NOTHING
         RETURNING key`,
        ['desk_passcode_hash', encoded],
      );
      return rows.length === 1;
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async createDeskSessionRecord(
    sessionIdHash: string,
    expiresAt: EpochMillis,
    tx?: TransactionContext,
  ): Promise<void> {
    try {
      await executePgQuery(
        this.getExecutor(tx),
        `INSERT INTO public.desk_sessions (session_id_hash, expires_at, created_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (session_id_hash)
         DO UPDATE SET expires_at = EXCLUDED.expires_at, created_at = NOW()`,
        [sessionIdHash, expiresAt],
      );
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async hasActiveDeskSession(
    sessionIdHash: string,
    nowMs = Date.now(),
    tx?: TransactionContext,
  ): Promise<boolean> {
    try {
      const executor = this.getExecutor(tx);
      const rows = await executePgQuery<{ expires_at: string | number | bigint }>(
        executor,
        'SELECT expires_at FROM public.desk_sessions WHERE session_id_hash = $1',
        [sessionIdHash],
      );
      const row = rows[0];
      if (!row) return false;

      const expiresAt = toSafeEpochMillis(row.expires_at, 'desk_sessions.expires_at');
      if (expiresAt <= nowMs) {
        await executePgQuery(
          executor,
          'DELETE FROM public.desk_sessions WHERE session_id_hash = $1 AND expires_at <= $2',
          [sessionIdHash, nowMs],
        );
        return false;
      }
      return true;
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async revokeDeskSessionRecord(
    sessionIdHash: string,
    tx?: TransactionContext,
  ): Promise<boolean> {
    try {
      const rows = await executePgQuery<{ session_id_hash: string }>(
        this.getExecutor(tx),
        'DELETE FROM public.desk_sessions WHERE session_id_hash = $1 RETURNING session_id_hash',
        [sessionIdHash],
      );
      return rows.length > 0;
    } catch (err) {
      mapPostgresError(err);
    }
  }
}
