export type PortalRole = 'staff' | 'doctor' | 'admin';
export type PaymentMode = 'Cash' | 'UPI' | 'Card';
export type PaymentStatus = 'Paid' | 'Partially Paid' | 'Pending' | 'Refunded';
export type PortalSetupMode = 'configured' | 'unclaimed' | 'locked';

export interface PortalPermissions {
  canRecordPayments: boolean;
  canEditPayments: boolean;
  canRefundPayments: boolean;
  canManageAppointments: boolean;
  canEditClinicalNotes: boolean;
}

export interface PortalAccount {
  id: string;
  role: PortalRole;
  username: string;
  email?: string;
  displayName: string;
  permissions: PortalPermissions;
  mfaEnabled?: boolean;
}

export interface AppointmentAuditEntry {
  id: string;
  appointmentId: string;
  action: 'status_changed' | 'cancelled';
  previousStatus: 'confirmed' | 'completed' | 'cancelled';
  nextStatus: 'confirmed' | 'completed' | 'cancelled';
  actorId: string;
  actorName: string;
  actorRole: 'staff' | 'doctor' | 'legacy_desk' | 'patient';
  createdAt: string;
}

export type PortalAccountAuditAction =
  | 'created'
  | 'permissions_updated'
  | 'deactivated'
  | 'mfa_setup_started'
  | 'mfa_enabled'
  | 'mfa_disabled'
  | 'mfa_recovery_used'
  | 'mfa_reset'
  | 'mfa_failed';

export interface PortalAccountAuditEntry {
  id: string;
  actorAccountId: string;
  actorName: string;
  targetAccountId: string;
  action: PortalAccountAuditAction;
  createdAt: string;
}

export async function fetchAdminAccounts(): Promise<{
  accounts: PortalAccount[];
  audit: PortalAccountAuditEntry[];
}> {
  const res = await fetch('/api/portal/admin/accounts', {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  return parsePortalResponse(res, 'Unable to load managed accounts.');
}

export async function createAdminManagedAccount(input: {
  role: 'staff' | 'doctor';
  username: string;
  email?: string;
  displayName: string;
  password: string;
}): Promise<{ account: PortalAccount }> {
  const res = await fetch('/api/portal/admin/accounts', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return parsePortalResponse(res, 'Unable to create account.');
}

export async function updateAdminManagedAccountPermissions(
  accountId: string,
  permissions: Partial<PortalPermissions>,
): Promise<{ account: PortalAccount }> {
  const res = await fetch(`/api/portal/admin/accounts/${encodeURIComponent(accountId)}/permissions`, {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(permissions),
  });
  return parsePortalResponse(res, 'Unable to update account permissions.');
}

export async function setAdminManagedAccountActive(
  accountId: string,
  active: boolean,
): Promise<{ ok: boolean }> {
  const res = await fetch(`/api/portal/admin/accounts/${encodeURIComponent(accountId)}/active`, {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ active }),
  });
  return parsePortalResponse(res, 'Unable to update account status.');
}

export async function fetchAdminAppointmentAudit(): Promise<{ audit: AppointmentAuditEntry[] }> {
  const res = await fetch('/api/portal/admin/audit/appointments', {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  return parsePortalResponse(res, 'Unable to load appointment audit history.');
}

export interface PortalAuthStatus {
  staffMode: PortalSetupMode;
  doctorMode: PortalSetupMode;
  adminMode: PortalSetupMode;
  authenticated: boolean;
  role: PortalRole | null;
  account: PortalAccount | null;
}

export interface AppointmentBillingSnapshot {
  appointmentId: string;
  patientName: string;
  appointmentDate: string;
  visitReason: string;
  establishedTotalBill: number | null;
  totalNetCollected: number;
  remainingOutstanding: number | null;
}

export interface ClinicalRecord {
  id: string;
  appointmentId: string;
  patientName: string;
  patientPhone: string;
  chiefComplaint: string;
  clinicalNotes: string;
  treatmentPlan: string;
  followUpDate?: string;
  updatedByAccountId: string;
  updatedByName: string;
  createdAt: string;
  updatedAt: string;
}

export interface PortalAppointmentItem {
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
  slotStartMinutes: number;
  notes?: string;
  status: 'confirmed' | 'completed' | 'cancelled';
  slipCode: string;
  pdfDownloadUrl: string;
  createdAt: string;
  billing: AppointmentBillingSnapshot | null;
  clinicalRecord?: ClinicalRecord | null;
}

export interface PaymentRecord {
  id: string;
  receiptNumber: string;
  appointmentId: string;
  patientName: string;
  appointmentDate: string;
  treatmentDescription: string;
  totalBill: number;
  amountPaid: number;
  outstandingBalance: number;
  paymentMode: PaymentMode;
  paymentStatus: PaymentStatus;
  transactionRef: string;
  confirmedReceived: boolean;
  paymentAt: string;
  recordedByAccountId: string;
  recordedByName: string;
  recordedByRole: PortalRole;
  refundedAmount: number;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentAuditEntry {
  id: string;
  paymentId: string;
  action: 'created' | 'corrected' | 'refunded';
  actorAccountId: string;
  actorUsername: string;
  actorRole: PortalRole;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface CollectionSummary {
  totalCashCollected: number;
  totalUpiCollected: number;
  totalCardCollected: number;
  totalCollected: number;
  totalOutstandingBalance: number;
  totalRefunded: number;
  receiptCount: number;
}

export interface PatientSummary {
  patientPhone: string;
  patientName: string;
  patientAge?: string;
  patientGender?: string;
  patientCity?: string;
  patientState?: string;
  visitCount: number;
  latestVisitDate: string;
  totalBilled: number;
  totalPaid: number;
  outstandingBalance: number;
}

export interface PaymentFilterParams {
  dateFrom?: string;
  dateTo?: string;
  mode?: PaymentMode | '';
  status?: PaymentStatus | '';
  patient?: string;
  receiptNumber?: string;
}

export class PortalApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'PortalApiError';
    this.status = status;
    this.code = code;
  }
}

async function parsePortalResponse<T>(res: Response, fallbackMsg: string): Promise<T> {
  const json = (await res.json().catch(() => null)) as
    | ({ error?: string; code?: string } & T)
    | null;
  if (!res.ok) {
    throw new PortalApiError(json?.error || fallbackMsg, res.status, json?.code);
  }
  return json as T;
}

export async function getPortalAuthStatus(): Promise<PortalAuthStatus> {
  const res = await fetch('/api/portal/auth-status', {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  return parsePortalResponse<PortalAuthStatus>(res, 'Unable to verify portal session status.');
}

export async function loginPortalRole(
  role: PortalRole,
  identifier: string,
  password: string,
): Promise<
  | { mfaRequired: true; role: PortalRole; expiresAt: number }
  | { mfaRequired?: false; account: PortalAccount; role: PortalRole; expiresAt: number }
> {
  const res = await fetch(`/api/portal/${role}/login`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier, password }),
  });
  return parsePortalResponse(res, 'Sign-in failed.');
}

export async function verifyPortalMfa(
  code: string,
): Promise<{ account: PortalAccount; role: PortalRole; expiresAt: number }> {
  const res = await fetch('/api/portal/mfa/verify', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  return parsePortalResponse(res, 'MFA verification failed.');
}

export async function setupPortalMfa(): Promise<{ secretBase32: string; otpauthUri: string }> {
  const res = await fetch('/api/portal/mfa/setup', {
    method: 'POST',
    credentials: 'same-origin',
  });
  return parsePortalResponse(res, 'Unable to initialize authenticator setup.');
}

export async function confirmPortalMfa(
  code: string,
): Promise<{ mfaEnabled: boolean; account: PortalAccount; recoveryCodes: string[] }> {
  const res = await fetch('/api/portal/mfa/confirm', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  return parsePortalResponse(res, 'Unable to verify authenticator code.');
}

export async function disablePortalMfa(
  currentPassword: string,
  code: string,
): Promise<{ mfaEnabled: boolean; account: PortalAccount }> {
  const res = await fetch('/api/portal/mfa/disable', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ currentPassword, code }),
  });
  return parsePortalResponse(res, 'Unable to disable MFA.');
}

export async function resetAdminAccountMfa(
  accountId: string,
): Promise<{ ok: boolean; account: PortalAccount }> {
  const res = await fetch(`/api/portal/admin/accounts/${encodeURIComponent(accountId)}/mfa/reset`, {
    method: 'POST',
    credentials: 'same-origin',
  });
  return parsePortalResponse(res, 'Unable to reset MFA.');
}

export async function setupDevPortalAccount(input: {
  role: PortalRole;
  username: string;
  email?: string;
  displayName?: string;
  password: string;
}): Promise<{ account: PortalAccount; role: PortalRole; expiresAt: number }> {
  const res = await fetch('/api/portal/dev-setup', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return parsePortalResponse(res, 'Unable to initialize local development account.');
}

export async function logoutPortal(): Promise<void> {
  const res = await fetch('/api/portal/logout', {
    method: 'POST',
    credentials: 'same-origin',
  });
  await parsePortalResponse<{ ok: boolean }>(res, 'Sign-out failed.');
}

export async function fetchPortalAppointments(
  scope: 'day' | 'upcoming' | 'all',
  date?: string,
): Promise<{
  scope: 'day' | 'upcoming' | 'all';
  date: string;
  todayIst: string;
  appointments: PortalAppointmentItem[];
}> {
  const params = new URLSearchParams({ scope });
  if (date) params.set('date', date);
  const res = await fetch(`/api/portal/appointments?${params.toString()}`, {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  return parsePortalResponse(res, 'Unable to load appointments.');
}

export async function createStaffPortalAppointment(payload: {
  id?: string;
  patientName: string;
  patientAge: string;
  patientGender: string;
  patientPhone: string;
  patientCity: string;
  patientState: string;
  visitReason: string;
  visitDate: string;
  timeSlot: string;
  notes?: string;
}): Promise<{ appointment: PortalAppointmentItem; todayIst: string }> {
  const res = await fetch('/api/portal/staff/appointments', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parsePortalResponse(res, 'Unable to schedule appointment.');
}

export async function updateStaffPortalAppointmentStatus(
  id: string,
  status: 'confirmed' | 'completed' | 'cancelled',
): Promise<{ appointment: PortalAppointmentItem }> {
  const res = await fetch(`/api/portal/staff/appointments/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
  });
  return parsePortalResponse(res, 'Unable to update appointment status.');
}

export async function fetchPortalPatients(): Promise<{ patients: PatientSummary[] }> {
  const res = await fetch('/api/portal/patients', {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  return parsePortalResponse(res, 'Unable to load patient records.');
}

export async function fetchDoctorClinicalRecords(
  date?: string,
): Promise<{ records: ClinicalRecord[] }> {
  const query = date ? `?date=${encodeURIComponent(date)}` : '';
  const res = await fetch(`/api/portal/doctor/clinical-records${query}`, {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  return parsePortalResponse(res, 'Unable to load clinical records.');
}

export async function saveDoctorClinicalRecord(
  appointmentId: string,
  payload: {
    chiefComplaint: string;
    clinicalNotes: string;
    treatmentPlan: string;
    followUpDate?: string;
  },
): Promise<{ record: ClinicalRecord }> {
  const res = await fetch(
    `/api/portal/doctor/clinical-records/${encodeURIComponent(appointmentId)}`,
    {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
  return parsePortalResponse(res, 'Unable to save consultation record.');
}

export async function fetchAppointmentBilling(
  appointmentId: string,
): Promise<{ billing: AppointmentBillingSnapshot }> {
  const res = await fetch(
    `/api/portal/appointments/${encodeURIComponent(appointmentId)}/billing`,
    {
      credentials: 'same-origin',
      cache: 'no-store',
    },
  );
  return parsePortalResponse(res, 'Unable to load appointment billing summary.');
}

export async function fetchPayments(
  filters: PaymentFilterParams = {},
): Promise<{ payments: PaymentRecord[]; summary: CollectionSummary }> {
  const params = new URLSearchParams();
  if (filters.dateFrom) params.set('dateFrom', filters.dateFrom);
  if (filters.dateTo) params.set('dateTo', filters.dateTo);
  if (filters.mode) params.set('mode', filters.mode);
  if (filters.status) params.set('status', filters.status);
  if (filters.patient?.trim()) params.set('patient', filters.patient.trim());
  if (filters.receiptNumber?.trim()) params.set('receiptNumber', filters.receiptNumber.trim());

  const qs = params.toString();
  const res = await fetch(`/api/portal/payments${qs ? `?${qs}` : ''}`, {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  return parsePortalResponse(res, 'Unable to load payment records.');
}

export async function recordPayment(payload: {
  appointmentId: string;
  treatmentDescription: string;
  totalBill: number;
  amountPaid: number;
  paymentMode: PaymentMode;
  paymentConfirmed: boolean;
  markAsPending?: boolean;
  transactionRef?: string;
  paymentAt?: string;
  idempotencyKey?: string;
}): Promise<{ payment: PaymentRecord; audit: PaymentAuditEntry }> {
  const res = await fetch('/api/portal/payments', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parsePortalResponse(res, 'Unable to record payment.');
}

export async function correctPayment(
  paymentId: string,
  payload: {
    paymentMode?: PaymentMode;
    transactionRef?: string;
    treatmentDescription?: string;
    reason: string;
  },
): Promise<{ payment: PaymentRecord; audit: PaymentAuditEntry }> {
  const res = await fetch(`/api/portal/payments/${encodeURIComponent(paymentId)}`, {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parsePortalResponse(res, 'Unable to update payment record.');
}

export async function refundPayment(
  paymentId: string,
  payload: { refundAmount: number; reason: string },
): Promise<{ payment: PaymentRecord; audit: PaymentAuditEntry }> {
  const res = await fetch(`/api/portal/payments/${encodeURIComponent(paymentId)}/refund`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parsePortalResponse(res, 'Unable to process refund.');
}

export async function fetchPaymentAudit(
  paymentId: string,
): Promise<{ payment: PaymentRecord; audit: PaymentAuditEntry[] }> {
  const res = await fetch(`/api/portal/payments/${encodeURIComponent(paymentId)}/audit`, {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  return parsePortalResponse(res, 'Unable to load payment audit trail.');
}
