export type AppointmentStatus = 'confirmed' | 'completed' | 'cancelled';

export interface AppointmentSlipSummary {
  id: string;
  patientName: string;
  patientAge?: string;
  patientGender?: string;
  patientPhone: string;
  patientCity?: string;
  patientState?: string;
  visitReason: string;
  visitDate: string;
  timeSlot: string;
  notes: string;
}

export interface StoredAppointment {
  id: string;
  status: AppointmentStatus;
  patientName: string;
  patientAge?: string;
  patientGender?: string;
  patientPhone: string;
  patientEmail?: string;
  patientCity?: string;
  patientState?: string;
  visitReason: string;
  visitDate: string;
  timeSlot: string;
  slotStartMinutes: number;
  notes: string;
  slipCode: string;
  slipExpiresAt: number;
  clinicNotified: boolean;
  clinicNotifyChannels: string[];
  patientNotified: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAppointmentRecordInput {
  id: string;
  patientName: string;
  patientAge?: string;
  patientGender?: string;
  patientPhone: string;
  patientEmail?: string;
  patientCity?: string;
  patientState?: string;
  visitReason: string;
  visitDate: string;
  timeSlot: string;
  slotStartMinutes: number;
  notes: string;
  slipTtlMs: number;
}

export interface UpdateAppointmentDeliveryMetaInput {
  clinicNotified: boolean;
  clinicNotifyChannels: string[];
  patientNotified: boolean;
}

export type AppointmentListScope = 'day' | 'upcoming' | 'all';

export interface ListAppointmentsOptions {
  scope: AppointmentListScope;
  date: string;
}

export interface BookingQuotaCheckInput {
  clientIp: string;
  patientPhone: string;
  istToday: string;
  istMinutesNow: number;
  maxDailyPerIp: number;
  maxActivePerPhone: number;
}

export interface BookingQuotaEligibilityResult {
  eligible: boolean;
  reason?: 'IP_DAILY_LIMIT' | 'PHONE_BOOKING_LIMIT';
  dailyIpCount: number;
  activePhoneCount: number;
}

export interface CreateAppointmentAtomicInput {
  appointment: CreateAppointmentRecordInput;
  clientIp: string;
  istToday: string;
  istMinutesNow: number;
  maxDailyPerIp: number;
  maxActivePerPhone: number;
}

export type CreateAppointmentAtomicResult =
  | { outcome: 'created'; appointment: StoredAppointment }
  | { outcome: 'ip_limit_reached'; dailyIpCount: number }
  | { outcome: 'phone_limit_reached'; activePhoneCount: number };
