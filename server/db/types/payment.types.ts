import type { PortalAccountPublic, PortalRole } from './portal.types.ts';

export type PaymentMode = 'Cash' | 'UPI' | 'Card';
export type PaymentStatus = 'Paid' | 'Partially Paid' | 'Pending' | 'Refunded';
export type PaymentAuditAction = 'created' | 'corrected' | 'refunded';

/** Monetary values persisted strictly in integer paise (₹1 = 100 paise) inside databases. */
export type PaiseAmount = number;

export function paiseToInr(paise: PaiseAmount): number {
  return Number((paise / 100).toFixed(2));
}

export function inrToPaise(inr: unknown): PaiseAmount | null {
  if (typeof inr !== 'number' || !Number.isFinite(inr)) return null;
  const rounded = Math.round(inr * 100);
  if (rounded < 0 || rounded > 1_000_000_000) return null; // max ₹1,00,00,000
  return rounded;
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
  action: PaymentAuditAction;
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

export interface AppointmentBillingSnapshot {
  appointmentId: string;
  patientName: string;
  appointmentDate: string;
  visitReason: string;
  establishedTotalBill: number | null;
  totalNetCollected: number;
  remainingOutstanding: number | null;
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

export interface PaymentFilterOptions {
  dateFrom?: string;
  dateTo?: string;
  mode?: PaymentMode;
  status?: PaymentStatus;
  patient?: string;
  receiptNumber?: string;
}

export interface CreatePaymentInput {
  appointmentId: string;
  treatmentDescription: string;
  totalBill: number;
  amountPaid: number;
  paymentMode: PaymentMode;
  paymentConfirmed: boolean;
  markAsPending?: boolean;
  transactionRef?: string;
  paymentAtIso?: string;
  idempotencyKey?: string;
  actor: PortalAccountPublic;
}

export interface CorrectPaymentInput {
  paymentId: string;
  paymentMode?: PaymentMode;
  transactionRef?: string;
  treatmentDescription?: string;
  reason: string;
  actor: PortalAccountPublic;
}

export interface ProcessPaymentRefundInput {
  paymentId: string;
  refundAmount: number;
  reason: string;
  actor: PortalAccountPublic;
}

export interface PaymentMutationResult {
  payment: PaymentRecord;
  audit: PaymentAuditEntry;
}
