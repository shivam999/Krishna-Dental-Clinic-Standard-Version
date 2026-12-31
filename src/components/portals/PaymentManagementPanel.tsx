import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  FileText,
  Filter,
  History,
  IndianRupee,
  Lock,
  Pencil,
  Printer,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { CLINIC_INFO } from '../../data/clinic';
import { useDialogAccessibility } from '../../hooks/useDialogAccessibility';
import { formatIsoToDisplay, getLocalTodayIso } from '../../utils/bookingSchedule';
import { downloadCsvFile } from '../../utils/csvExport';
import {
  correctPayment,
  fetchAppointmentBilling,
  fetchPaymentAudit,
  fetchPayments,
  PortalApiError,
  recordPayment,
  refundPayment,
  type AppointmentBillingSnapshot,
  type CollectionSummary,
  type PaymentAuditEntry,
  type PaymentFilterParams,
  type PaymentMode,
  type PaymentRecord,
  type PaymentStatus,
  type PortalAccount,
  type PortalAppointmentItem,
} from '../../utils/portalApi';

interface PaymentManagementPanelProps {
  account: PortalAccount;
  appointments: PortalAppointmentItem[];
  preselectedAppointmentId?: string;
  onClearPreselectedAppointment?: () => void;
  onDataChanged?: () => void;
}

const INR_FORMATTER = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

function formatInr(amount: number): string {
  return `₹${INR_FORMATTER.format(amount)}`;
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `kdc-pay-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function toLocalDateTimeInputValue(date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${min}`;
}

function formatDateTimeDisplay(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

function looksLikeSensitiveCardOrPin(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const digits = trimmed.replace(/[\s-]/g, '');
  if (/^\d{13,19}$/.test(digits)) return true;
  if (/\b(cvv|cvc|upi[\s_-]?pin|atm[\s_-]?pin|pin\s*[:=])/i.test(trimmed)) return true;
  return false;
}

function StatusBadge({ status }: { status: PaymentStatus }) {
  const cls =
    status === 'Paid'
      ? 'bg-status-confirmed-bg text-status-confirmed-text border-status-confirmed-border'
      : status === 'Partially Paid'
        ? 'bg-primary/15 text-primary border-primary/30'
        : status === 'Refunded'
          ? 'bg-error-container text-error border-error/30'
          : 'bg-ink/10 text-on-surface-variant border-border-avatar';

  return (
    <span
      className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-mono font-medium border ${cls}`}
    >
      {status}
    </span>
  );
}

export function PaymentManagementPanel({
  account,
  appointments,
  preselectedAppointmentId,
  onClearPreselectedAppointment,
  onDataChanged,
}: PaymentManagementPanelProps) {
  const canRecord = account.permissions.canRecordPayments;
  const canEdit = account.permissions.canEditPayments;
  const canRefund = account.permissions.canRefundPayments;

  const todayIso = getLocalTodayIso();

  // Filter & table state
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [modeFilter, setModeFilter] = useState<PaymentMode | ''>('');
  const [statusFilter, setStatusFilter] = useState<PaymentStatus | ''>('');
  const [patientFilter, setPatientFilter] = useState('');
  const [receiptFilter, setReceiptFilter] = useState('');
  const [payments, setPayments] = useState<PaymentRecord[]>([]);
  const [summary, setSummary] = useState<CollectionSummary>({
    totalCashCollected: 0,
    totalUpiCollected: 0,
    totalCardCollected: 0,
    totalCollected: 0,
    totalOutstandingBalance: 0,
    totalRefunded: 0,
    receiptCount: 0,
  });
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  // New Payment Recording Form state
  const [selectedApptId, setSelectedApptId] = useState('');
  const [billingSnapshot, setBillingSnapshot] = useState<AppointmentBillingSnapshot | null>(null);
  const [treatmentDesc, setTreatmentDesc] = useState('');
  const [totalBillInput, setTotalBillInput] = useState('');
  const [amountPaidInput, setAmountPaidInput] = useState('');
  const [paymentMode, setPaymentMode] = useState<PaymentMode>('Cash');
  const [markAsPending, setMarkAsPending] = useState(false);
  const [paymentConfirmed, setPaymentConfirmed] = useState(false);
  const [transactionRef, setTransactionRef] = useState('');
  const [paymentAtLocal, setPaymentAtLocal] = useState(toLocalDateTimeInputValue());
  const [idempotencyKey, setIdempotencyKey] = useState(makeIdempotencyKey);
  const [submittingPayment, setSubmittingPayment] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);

  // Modals: Receipt Preview, Audit Trail, Correction, Refund
  const [receiptModalPayment, setReceiptModalPayment] = useState<PaymentRecord | null>(null);
  const [auditModalState, setAuditModalState] = useState<{
    payment: PaymentRecord;
    audit: PaymentAuditEntry[];
  } | null>(null);
  const [correctModalPayment, setCorrectModalPayment] = useState<PaymentRecord | null>(null);
  const [correctMode, setCorrectMode] = useState<PaymentMode>('Cash');
  const [correctTxRef, setCorrectTxRef] = useState('');
  const [correctTreatment, setCorrectTreatment] = useState('');
  const [correctReason, setCorrectReason] = useState('');
  const [modalActionError, setModalActionError] = useState<string | null>(null);
  const [modalSubmitting, setModalSubmitting] = useState(false);

  const [refundModalPayment, setRefundModalPayment] = useState<PaymentRecord | null>(null);
  const [refundAmountInput, setRefundAmountInput] = useState('');
  const [refundReason, setRefundReason] = useState('');

  const receiptDialogRef = useRef<HTMLDivElement>(null);
  const receiptCloseButtonRef = useRef<HTMLButtonElement>(null);
  const auditDialogRef = useRef<HTMLDivElement>(null);
  const auditCloseButtonRef = useRef<HTMLButtonElement>(null);
  const correctDialogRef = useRef<HTMLDivElement>(null);
  const correctModeSelectRef = useRef<HTMLSelectElement>(null);
  const refundDialogRef = useRef<HTMLDivElement>(null);
  const refundAmountInputRef = useRef<HTMLInputElement>(null);

  const closeReceiptModal = useCallback(() => setReceiptModalPayment(null), []);
  const closeAuditModal = useCallback(() => setAuditModalState(null), []);
  const closeCorrectModal = useCallback(() => {
    if (modalSubmitting) return;
    setCorrectModalPayment(null);
    setModalActionError(null);
  }, [modalSubmitting]);
  const closeRefundModal = useCallback(() => {
    if (modalSubmitting) return;
    setRefundModalPayment(null);
    setModalActionError(null);
  }, [modalSubmitting]);

  useDialogAccessibility({
    isOpen: Boolean(receiptModalPayment),
    dialogRef: receiptDialogRef,
    initialFocusRef: receiptCloseButtonRef,
    onClose: closeReceiptModal,
  });

  useDialogAccessibility({
    isOpen: Boolean(auditModalState),
    dialogRef: auditDialogRef,
    initialFocusRef: auditCloseButtonRef,
    onClose: closeAuditModal,
  });

  useDialogAccessibility({
    isOpen: Boolean(correctModalPayment),
    dialogRef: correctDialogRef,
    initialFocusRef: correctModeSelectRef,
    onClose: closeCorrectModal,
  });

  useDialogAccessibility({
    isOpen: Boolean(refundModalPayment),
    dialogRef: refundDialogRef,
    initialFocusRef: refundAmountInputRef,
    onClose: closeRefundModal,
  });

  const loadPayments = useCallback(async () => {
    setLoadingList(true);
    setListError(null);
    const filters: PaymentFilterParams = {
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
      mode: modeFilter || undefined,
      status: statusFilter || undefined,
      patient: patientFilter.trim() || undefined,
      receiptNumber: receiptFilter.trim() || undefined,
    };
    try {
      const data = await fetchPayments(filters);
      setPayments(data.payments);
      setSummary(data.summary);
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'Unable to load payment records.');
    } finally {
      setLoadingList(false);
    }
  }, [dateFrom, dateTo, modeFilter, patientFilter, receiptFilter, statusFilter]);

  useEffect(() => {
    void loadPayments();
  }, [loadPayments]);

  const applyAppointmentSelection = useCallback(
    async (apptId: string) => {
      setSelectedApptId(apptId);
      setFormError(null);
      setFormSuccess(null);
      setIdempotencyKey(makeIdempotencyKey());
      if (!apptId) {
        setBillingSnapshot(null);
        return;
      }
      const match = appointments.find((a) => a.id === apptId);
      if (match && !treatmentDesc.trim()) {
        setTreatmentDesc(match.visitReason);
      }
      try {
        const res = await fetchAppointmentBilling(apptId);
        setBillingSnapshot(res.billing);
        if (res.billing.establishedTotalBill !== null) {
          setTotalBillInput(String(res.billing.establishedTotalBill));
          if (res.billing.remainingOutstanding !== null) {
            setAmountPaidInput(String(res.billing.remainingOutstanding));
          }
        }
      } catch {
        setBillingSnapshot(null);
      }
    },
    [appointments, treatmentDesc],
  );

  useEffect(() => {
    if (preselectedAppointmentId) {
      const match = appointments.find((a) => a.id === preselectedAppointmentId);
      if (match) {
        setTreatmentDesc(match.visitReason);
      }
      void applyAppointmentSelection(preselectedAppointmentId);
      onClearPreselectedAppointment?.();
    }
  }, [
    preselectedAppointmentId,
    appointments,
    applyAppointmentSelection,
    onClearPreselectedAppointment,
  ]);

  const selectedAppt = useMemo(
    () => appointments.find((a) => a.id === selectedApptId) ?? null,
    [appointments, selectedApptId],
  );

  const previewOutstanding = useMemo(() => {
    const parsedBill = Number(totalBillInput);
    const parsedPaid = markAsPending ? 0 : Number(amountPaidInput);
    const effectiveBill = billingSnapshot?.establishedTotalBill ?? parsedBill;
    const priorNet = billingSnapshot?.totalNetCollected ?? 0;
    if (!Number.isFinite(effectiveBill) || effectiveBill <= 0) return null;
    const safePaid = Number.isFinite(parsedPaid) && parsedPaid >= 0 ? parsedPaid : 0;
    return Math.max(0, Math.round((effectiveBill - priorNet - safePaid) * 100) / 100);
  }, [amountPaidInput, billingSnapshot, markAsPending, totalBillInput]);

  const handleRecordPayment = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);

    if (!selectedApptId) {
      setFormError('Select a linked patient appointment first.');
      return;
    }

    const totalBill = billingSnapshot?.establishedTotalBill ?? Number(totalBillInput);
    const amountPaid = markAsPending ? 0 : Number(amountPaidInput);

    if (!Number.isFinite(totalBill) || totalBill <= 0) {
      setFormError('Total bill amount must be greater than ₹0.');
      return;
    }
    if (!Number.isFinite(amountPaid) || amountPaid < 0) {
      setFormError('Amount paid cannot be negative.');
      return;
    }
    if (
      billingSnapshot?.remainingOutstanding !== null &&
      billingSnapshot?.remainingOutstanding !== undefined &&
      amountPaid > billingSnapshot.remainingOutstanding + 0.001
    ) {
      setFormError(
        `Amount paid (${formatInr(amountPaid)}) exceeds remaining outstanding balance (${formatInr(
          billingSnapshot.remainingOutstanding,
        )}).`,
      );
      return;
    }
    if (!billingSnapshot?.establishedTotalBill && amountPaid > totalBill + 0.001) {
      setFormError('Amount paid cannot exceed the total bill amount.');
      return;
    }
    if (!treatmentDesc.trim()) {
      setFormError('Enter the treatment or service description.');
      return;
    }
    if (looksLikeSensitiveCardOrPin(transactionRef)) {
      setFormError(
        'Never enter full card numbers (13–19 digits), CVV, or UPI/ATM PINs. Store only a short UPI UTR or card slip reference.',
      );
      return;
    }
    if (!markAsPending && amountPaid > 0 && !paymentConfirmed) {
      setFormError(
        `Please check the confirmation box verifying that ${paymentMode} funds were actually received.`,
      );
      return;
    }

    setSubmittingPayment(true);
    try {
      const paymentIso = paymentAtLocal ? new Date(paymentAtLocal).toISOString() : undefined;
      const result = await recordPayment({
        appointmentId: selectedApptId,
        treatmentDescription: treatmentDesc.trim(),
        totalBill,
        amountPaid,
        paymentMode,
        paymentConfirmed: !markAsPending && paymentConfirmed,
        markAsPending,
        transactionRef: transactionRef.trim(),
        paymentAt: paymentIso,
        idempotencyKey,
      });

      setFormSuccess(
        `Receipt ${result.payment.receiptNumber} recorded (${result.payment.paymentStatus}, Outstanding: ${formatInr(
          result.payment.outstandingBalance,
        )}).`,
      );
      setReceiptModalPayment(result.payment);
      setIdempotencyKey(makeIdempotencyKey());
      setPaymentConfirmed(false);
      setTransactionRef('');
      setAmountPaidInput('');
      setMarkAsPending(false);
      setPaymentAtLocal(toLocalDateTimeInputValue());
      await applyAppointmentSelection(selectedApptId);
      await loadPayments();
      onDataChanged?.();
    } catch (err) {
      if (err instanceof PortalApiError && err.code === 'DUPLICATE_PAYMENT') {
        setFormError(err.message);
      } else {
        setFormError(err instanceof Error ? err.message : 'Unable to save payment record.');
      }
    } finally {
      setSubmittingPayment(false);
    }
  };

  const handleOpenAudit = async (payment: PaymentRecord) => {
    try {
      const res = await fetchPaymentAudit(payment.id);
      setAuditModalState(res);
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'Unable to load audit trail.');
    }
  };

  const handleOpenCorrect = (payment: PaymentRecord) => {
    setCorrectModalPayment(payment);
    setCorrectMode(payment.paymentMode);
    setCorrectTxRef(payment.transactionRef);
    setCorrectTreatment(payment.treatmentDescription);
    setCorrectReason('');
    setModalActionError(null);
  };

  const handleSaveCorrection = async (e: FormEvent) => {
    e.preventDefault();
    if (!correctModalPayment) return;
    setModalActionError(null);
    if (looksLikeSensitiveCardOrPin(correctTxRef)) {
      setModalActionError('Never enter card numbers, CVV, or PINs.');
      return;
    }
    if (correctReason.trim().length < 3) {
      setModalActionError('Provide a short correction reason (at least 3 characters).');
      return;
    }

    setModalSubmitting(true);
    try {
      const res = await correctPayment(correctModalPayment.id, {
        paymentMode: correctMode,
        transactionRef: correctTxRef.trim(),
        treatmentDescription: correctTreatment.trim(),
        reason: correctReason.trim(),
      });
      setCorrectModalPayment(null);
      setReceiptModalPayment(res.payment);
      await loadPayments();
      onDataChanged?.();
    } catch (err) {
      setModalActionError(err instanceof Error ? err.message : 'Unable to save correction.');
    } finally {
      setModalSubmitting(false);
    }
  };

  const handleOpenRefund = (payment: PaymentRecord) => {
    const netRefundable = Math.max(0, payment.amountPaid - payment.refundedAmount);
    setRefundModalPayment(payment);
    setRefundAmountInput(String(netRefundable));
    setRefundReason('');
    setModalActionError(null);
  };

  const handleConfirmRefund = async (e: FormEvent) => {
    e.preventDefault();
    if (!refundModalPayment) return;
    setModalActionError(null);
    const refundAmount = Number(refundAmountInput);
    const maxRefundable = Math.max(
      0,
      refundModalPayment.amountPaid - refundModalPayment.refundedAmount,
    );
    if (!Number.isFinite(refundAmount) || refundAmount <= 0 || refundAmount > maxRefundable + 0.001) {
      setModalActionError(`Refund amount must be between ₹1 and ${formatInr(maxRefundable)}.`);
      return;
    }
    if (refundReason.trim().length < 3) {
      setModalActionError('Enter a refund reason (at least 3 characters).');
      return;
    }

    setModalSubmitting(true);
    try {
      const res = await refundPayment(refundModalPayment.id, {
        refundAmount,
        reason: refundReason.trim(),
      });
      setRefundModalPayment(null);
      setReceiptModalPayment(res.payment);
      await loadPayments();
      onDataChanged?.();
    } catch (err) {
      setModalActionError(err instanceof Error ? err.message : 'Unable to record refund.');
    } finally {
      setModalSubmitting(false);
    }
  };

  const handleExportCsv = () => {
    const headers = [
      'Receipt Number',
      'Patient Name',
      'Appointment ID',
      'Appointment Date',
      'Treatment',
      'Total Bill (INR)',
      'Amount Paid (INR)',
      'Refunded (INR)',
      'Outstanding Balance (INR)',
      'Mode',
      'Status',
      'Transaction Ref',
      'Payment Timestamp',
      'Recorded By',
    ];
    const rows = payments.map((p) => [
      p.receiptNumber,
      p.patientName,
      p.appointmentId,
      p.appointmentDate,
      p.treatmentDescription,
      String(p.totalBill),
      String(p.amountPaid),
      String(p.refundedAmount),
      String(p.outstandingBalance),
      p.paymentMode,
      p.paymentStatus,
      p.transactionRef,
      p.paymentAt,
      `${p.recordedByName} (${p.recordedByRole})`,
    ]);
    downloadCsvFile(`krishna-dental-payments-${todayIso}.csv`, headers, rows);
  };

  return (
    <div className="space-y-6">
      {/* Collection Summaries */}
      <section aria-label="Collection Summary" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-serif text-[1.35rem] text-on-surface">
              Collection &amp; Balance Summary
            </h2>
            <p className="text-[12px] text-on-surface-variant">
              Net collections across Cash, UPI, and Card after processed refunds ({summary.receiptCount}{' '}
              receipt{summary.receiptCount === 1 ? '' : 's'} shown)
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setDateFrom(todayIso);
                setDateTo(todayIso);
              }}
              className={`min-h-11 px-4 py-2 rounded-full text-[12px] font-medium border transition-colors cursor-pointer ${
                dateFrom === todayIso && dateTo === todayIso
                  ? 'bg-primary text-on-primary border-primary'
                  : 'border-outline text-on-surface-variant hover:text-on-surface'
              }`}
            >
              Today Only
            </button>
            <button
              type="button"
              onClick={() => {
                setDateFrom('');
                setDateTo('');
              }}
              className={`min-h-11 px-4 py-2 rounded-full text-[12px] font-medium border transition-colors cursor-pointer ${
                !dateFrom && !dateTo
                  ? 'bg-primary text-on-primary border-primary'
                  : 'border-outline text-on-surface-variant hover:text-on-surface'
              }`}
            >
              All Dates
            </button>
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={payments.length === 0}
              className="inline-flex items-center gap-1.5 min-h-11 px-4 py-2 rounded-full text-[12px] font-medium border border-outline text-on-surface hover:bg-surface-container-lowest disabled:opacity-45 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Export CSV
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          <div className="rounded-[16px] border border-border-panel bg-surface-container-lowest p-4">
            <p className="text-[11px] font-mono uppercase tracking-[0.12em] text-muted">
              Cash Collected
            </p>
            <p className="mt-1 font-mono text-[1.25rem] font-semibold text-on-surface tabular-nums">
              {formatInr(summary.totalCashCollected)}
            </p>
          </div>
          <div className="rounded-[16px] border border-border-panel bg-surface-container-lowest p-4">
            <p className="text-[11px] font-mono uppercase tracking-[0.12em] text-muted">
              UPI Collected
            </p>
            <p className="mt-1 font-mono text-[1.25rem] font-semibold text-on-surface tabular-nums">
              {formatInr(summary.totalUpiCollected)}
            </p>
          </div>
          <div className="rounded-[16px] border border-border-panel bg-surface-container-lowest p-4">
            <p className="text-[11px] font-mono uppercase tracking-[0.12em] text-muted">
              Card Collected
            </p>
            <p className="mt-1 font-mono text-[1.25rem] font-semibold text-on-surface tabular-nums">
              {formatInr(summary.totalCardCollected)}
            </p>
          </div>
          <div className="rounded-[16px] border border-primary/35 bg-primary/10 p-4">
            <p className="text-[11px] font-mono uppercase tracking-[0.12em] text-primary">
              Total Collected
            </p>
            <p className="mt-1 font-mono text-[1.25rem] font-semibold text-on-surface tabular-nums">
              {formatInr(summary.totalCollected)}
            </p>
          </div>
          <div className="rounded-[16px] border border-border-panel bg-surface-container-lowest p-4">
            <p className="text-[11px] font-mono uppercase tracking-[0.12em] text-muted">
              Outstanding Balance
            </p>
            <p className="mt-1 font-mono text-[1.25rem] font-semibold text-on-surface tabular-nums">
              {formatInr(summary.totalOutstandingBalance)}
            </p>
          </div>
          <div className="rounded-[16px] border border-border-panel bg-surface-container-lowest p-4">
            <p className="text-[11px] font-mono uppercase tracking-[0.12em] text-muted">
              Refund Totals
            </p>
            <p className="mt-1 font-mono text-[1.25rem] font-semibold text-error tabular-nums">
              {formatInr(summary.totalRefunded)}
            </p>
          </div>
        </div>
      </section>

      {/* Permission Banner for Read-Only Doctor Account vs Staff Recording Form */}
      {!canRecord ? (
        <div className="rounded-[18px] border border-border-panel bg-surface-container-lowest p-5 flex items-start gap-3">
          <Lock className="w-5 h-5 text-primary mt-0.5 shrink-0" aria-hidden="true" />
          <div className="space-y-1 text-[13px]">
            <p className="font-semibold text-on-surface">
              Read-Only Payment View ({account.displayName})
            </p>
            <p className="text-on-surface-variant">
              You have full visibility into payment receipts, Cash/UPI/Card collection totals, and
              outstanding balances. Creating, editing, or refunding payment receipts requires
              explicitly assigned payment-write permission or authorized Staff Portal collection.
            </p>
          </div>
        </div>
      ) : (
        <section
          aria-label="Record Patient Payment"
          className="rounded-[20px] border border-border-panel bg-surface-container-lowest p-5 sm:p-6 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-serif text-[1.2rem] text-on-surface flex items-center gap-2">
                <IndianRupee className="w-4 h-4 text-primary" aria-hidden="true" />
                Record Patient Payment
              </h3>
              <p className="text-[12px] text-on-surface-variant mt-0.5">
                Initial payment recording &amp; receipt ledger. Never store card numbers, CVV, or
                UPI PINs.
              </p>
            </div>
            <span className="inline-flex items-center gap-1.5 text-[11px] font-mono text-muted">
              <ShieldCheck className="w-3.5 h-3.5 text-primary" aria-hidden="true" />
              Recorded by: {account.displayName} ({account.role})
            </span>
          </div>

          {formError && (
            <div
              role="alert"
              className="rounded-xl border border-error/30 bg-error-container px-4 py-3 text-[13px] text-error flex items-start gap-2"
            >
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
              <span>{formError}</span>
            </div>
          )}

          {formSuccess && (
            <div
              role="status"
              className="rounded-xl border border-status-confirmed-border bg-status-confirmed-bg px-4 py-3 text-[13px] text-status-confirmed-text flex items-start gap-2"
            >
              <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
              <span>{formSuccess}</span>
            </div>
          )}

          <form onSubmit={handleRecordPayment} className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              <div className="lg:col-span-2">
                <label
                  htmlFor="pay-appointment-select"
                  className="block text-[12px] font-medium text-on-surface-variant mb-1"
                >
                  Linked Patient &amp; Appointment *
                </label>
                <select
                  id="pay-appointment-select"
                  value={selectedApptId}
                  onChange={(e) => void applyAppointmentSelection(e.target.value)}
                  required
                  className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3.5 py-2.5 text-[13px] text-on-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary"
                >
                  <option value="">Select patient appointment...</option>
                  {appointments.map((appt) => (
                    <option key={appt.id} value={appt.id}>
                      {appt.patientName} · {formatIsoToDisplay(appt.visitDate)} ({appt.timeSlot}) ·{' '}
                      {appt.id} [{appt.status}]
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="pay-mode-select"
                  className="block text-[12px] font-medium text-on-surface-variant mb-1"
                >
                  Payment Mode *
                </label>
                <select
                  id="pay-mode-select"
                  value={paymentMode}
                  onChange={(e) => setPaymentMode(e.target.value as PaymentMode)}
                  className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3.5 py-2.5 text-[13px] text-on-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary"
                >
                  <option value="Cash">Cash</option>
                  <option value="UPI">UPI</option>
                  <option value="Card">Card</option>
                </select>
              </div>

              {selectedAppt && (
                <div className="md:col-span-2 lg:col-span-3 rounded-xl border border-border-panel bg-surface-container-low px-4 py-3 grid grid-cols-1 sm:grid-cols-4 gap-3 text-[12px]">
                  <div>
                    <span className="text-muted block">Patient</span>
                    <strong className="text-on-surface">{selectedAppt.patientName}</strong>
                  </div>
                  <div>
                    <span className="text-muted block">Appointment ID</span>
                    <span className="font-mono text-on-surface">{selectedAppt.id}</span>
                  </div>
                  <div>
                    <span className="text-muted block">Appointment Date</span>
                    <span className="text-on-surface">{formatIsoToDisplay(selectedAppt.visitDate)}</span>
                  </div>
                  <div>
                    <span className="text-muted block">Prior Collected / Remaining</span>
                    <span className="font-mono text-on-surface">
                      {formatInr(billingSnapshot?.totalNetCollected ?? 0)} /{' '}
                      {billingSnapshot?.remainingOutstanding !== null &&
                      billingSnapshot?.remainingOutstanding !== undefined
                        ? formatInr(billingSnapshot.remainingOutstanding)
                        : 'New Bill'}
                    </span>
                  </div>
                </div>
              )}

              <div className="lg:col-span-2">
                <label
                  htmlFor="pay-treatment"
                  className="block text-[12px] font-medium text-on-surface-variant mb-1"
                >
                  Treatment / Service Description *
                </label>
                <input
                  id="pay-treatment"
                  type="text"
                  value={treatmentDesc}
                  onChange={(e) => setTreatmentDesc(e.target.value)}
                  placeholder="e.g. Consultation, Root Canal Stage 1, Composite Restoration"
                  required
                  maxLength={200}
                  className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3.5 py-2.5 text-[13px] text-on-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary"
                />
              </div>

              <div>
                <label
                  htmlFor="pay-datetime"
                  className="block text-[12px] font-medium text-on-surface-variant mb-1"
                >
                  Payment Date &amp; Time *
                </label>
                <input
                  id="pay-datetime"
                  type="datetime-local"
                  value={paymentAtLocal}
                  onChange={(e) => setPaymentAtLocal(e.target.value)}
                  required
                  className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3.5 py-2.5 text-[13px] font-mono text-on-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary"
                />
              </div>

              <div>
                <label
                  htmlFor="pay-total-bill"
                  className="block text-[12px] font-medium text-on-surface-variant mb-1"
                >
                  Total Bill Amount (₹) *
                </label>
                <input
                  id="pay-total-bill"
                  type="number"
                  min="1"
                  step="0.01"
                  value={totalBillInput}
                  onChange={(e) => setTotalBillInput(e.target.value)}
                  disabled={
                    billingSnapshot?.establishedTotalBill !== null &&
                    billingSnapshot?.establishedTotalBill !== undefined
                  }
                  placeholder="e.g. 1500"
                  required
                  className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3.5 py-2.5 text-[13px] font-mono text-on-surface disabled:opacity-70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary"
                />
              </div>

              <div>
                <label
                  htmlFor="pay-amount-paid"
                  className="block text-[12px] font-medium text-on-surface-variant mb-1"
                >
                  Amount Paid Now (₹) *
                </label>
                <input
                  id="pay-amount-paid"
                  type="number"
                  min="0"
                  step="0.01"
                  value={markAsPending ? '0' : amountPaidInput}
                  onChange={(e) => setAmountPaidInput(e.target.value)}
                  disabled={markAsPending}
                  placeholder="e.g. 500 or full amount"
                  required={!markAsPending}
                  className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3.5 py-2.5 text-[13px] font-mono text-on-surface disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary"
                />
              </div>

              <div>
                <label
                  htmlFor="pay-tx-ref"
                  className="block text-[12px] font-medium text-on-surface-variant mb-1"
                >
                  {paymentMode === 'Cash'
                    ? 'Receipt Note / Ref (optional)'
                    : `${paymentMode} Transaction Ref / UTR (optional)`}
                </label>
                <input
                  id="pay-tx-ref"
                  type="text"
                  value={transactionRef}
                  onChange={(e) => setTransactionRef(e.target.value)}
                  placeholder={
                    paymentMode === 'UPI'
                      ? 'e.g. UTR 412398761234'
                      : paymentMode === 'Card'
                        ? 'e.g. POS Auth #4821 (never card #)'
                        : 'Optional note'
                  }
                  maxLength={64}
                  className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3.5 py-2.5 text-[13px] font-mono text-on-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-border-panel">
              <div className="space-y-2">
                <label htmlFor="pay-pending-checkbox" className="min-h-11 inline-flex items-center gap-2.5 text-[13px] text-on-surface cursor-pointer py-1">
                  <input
                    id="pay-pending-checkbox"
                    type="checkbox"
                    checked={markAsPending}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setMarkAsPending(next);
                      if (next) {
                        setPaymentConfirmed(false);
                        setAmountPaidInput('0');
                      }
                    }}
                    className="w-5 h-5 rounded border-outline"
                  />
                  Record as Pending Bill (₹0 collected now)
                </label>

                {!markAsPending && (
                  <label htmlFor="pay-confirmed-checkbox" className="min-h-11 flex items-center gap-2.5 text-[13px] text-on-surface cursor-pointer py-1">
                    <input
                      id="pay-confirmed-checkbox"
                      type="checkbox"
                      checked={paymentConfirmed}
                      onChange={(e) => setPaymentConfirmed(e.target.checked)}
                      className="w-5 h-5 rounded border-outline shrink-0"
                    />
                    <span>
                      I confirm the <strong>{paymentMode}</strong> payment of{' '}
                      <strong>{formatInr(Number(amountPaidInput) || 0)}</strong> has actually been
                      received.
                    </span>
                  </label>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-4">
                {previewOutstanding !== null && (
                  <div className="text-right">
                    <span className="block text-[11px] font-mono uppercase text-muted">
                      Resulting Outstanding
                    </span>
                    <span className="font-mono text-[15px] font-semibold text-on-surface">
                      {formatInr(previewOutstanding)}
                    </span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submittingPayment}
                  className="glass-sheen min-h-11 rounded-full bg-primary px-6 py-2.5 text-[13px] font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-60 transition-colors cursor-pointer"
                >
                  {submittingPayment ? 'Recording Payment...' : 'Record & Issue Receipt'}
                </button>
              </div>
            </div>
          </form>
        </section>
      )}

      {/* Payment History Filters & Table */}
      <section
        aria-label="Payment History"
        className="rounded-[20px] border border-border-panel bg-surface-container-lowest p-5 sm:p-6 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-serif text-[1.25rem] text-on-surface flex items-center gap-2">
            <FileText className="w-4 h-4 text-primary" aria-hidden="true" />
            Payment History &amp; Receipts
          </h3>
          <button
            type="button"
            onClick={() => void loadPayments()}
            className="inline-flex items-center gap-1.5 min-h-11 rounded-full border border-outline px-4 py-2 text-[12px] font-medium text-on-surface hover:bg-surface cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            Refresh
          </button>
        </div>

        {/* Filters */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 items-end">
          <div>
            <label htmlFor="flt-from" className="block text-[11px] text-muted mb-1">
              From Date
            </label>
            <input
              id="flt-from"
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[12px] text-on-surface"
            />
          </div>
          <div>
            <label htmlFor="flt-to" className="block text-[11px] text-muted mb-1">
              To Date
            </label>
            <input
              id="flt-to"
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[12px] text-on-surface"
            />
          </div>
          <div>
            <label htmlFor="flt-mode" className="block text-[11px] text-muted mb-1">
              Mode
            </label>
            <select
              id="flt-mode"
              value={modeFilter}
              onChange={(e) => setModeFilter(e.target.value as PaymentMode | '')}
              className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[12px] text-on-surface"
            >
              <option value="">All Modes</option>
              <option value="Cash">Cash</option>
              <option value="UPI">UPI</option>
              <option value="Card">Card</option>
            </select>
          </div>
          <div>
            <label htmlFor="flt-status" className="block text-[11px] text-muted mb-1">
              Status
            </label>
            <select
              id="flt-status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as PaymentStatus | '')}
              className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[12px] text-on-surface"
            >
              <option value="">All Statuses</option>
              <option value="Paid">Paid</option>
              <option value="Partially Paid">Partially Paid</option>
              <option value="Pending">Pending</option>
              <option value="Refunded">Refunded</option>
            </select>
          </div>
          <div>
            <label htmlFor="flt-patient" className="block text-[11px] text-muted mb-1">
              Patient / Appt ID
            </label>
            <input
              id="flt-patient"
              type="text"
              value={patientFilter}
              onChange={(e) => setPatientFilter(e.target.value)}
              placeholder="Search patient..."
              className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[12px] text-on-surface"
            />
          </div>
          <div>
            <label htmlFor="flt-receipt" className="block text-[11px] text-muted mb-1">
              Receipt #
            </label>
            <div className="flex gap-2">
              <input
                id="flt-receipt"
                type="text"
                value={receiptFilter}
                onChange={(e) => setReceiptFilter(e.target.value)}
                placeholder="RCP-..."
                className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[12px] font-mono text-on-surface"
              />
              {(dateFrom ||
                dateTo ||
                modeFilter ||
                statusFilter ||
                patientFilter ||
                receiptFilter) && (
                <button
                  type="button"
                  onClick={() => {
                    setDateFrom('');
                    setDateTo('');
                    setModeFilter('');
                    setStatusFilter('');
                    setPatientFilter('');
                    setReceiptFilter('');
                  }}
                  title="Clear all filters"
                  aria-label="Clear payment filters"
                  className="inline-flex items-center justify-center w-11 h-11 rounded-xl border border-outline text-on-surface-variant hover:text-on-surface shrink-0 cursor-pointer"
                >
                  <Filter className="w-4 h-4" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>

        {listError && (
          <div
            role="alert"
            className="rounded-xl border border-error/30 bg-error-container px-4 py-3 text-[13px] text-error"
          >
            {listError}
          </div>
        )}

        {loadingList ? (
          <p className="py-8 text-center text-[13px] text-on-surface-variant">Loading payment records...</p>
        ) : payments.length === 0 ? (
          <div className="py-10 text-center rounded-2xl border border-dashed border-border-avatar text-[13px] text-on-surface-variant">
            No payment records match the current filters.
          </div>
        ) : (
          <div className="overflow-x-auto -mx-2 px-2">
            <table className="w-full min-w-[820px] text-left border-collapse text-[13px]">
              <thead>
                <tr className="border-b border-border-avatar text-[11px] font-mono uppercase tracking-[0.08em] text-muted">
                  <th className="py-2.5 pr-3">Receipt number</th>
                  <th className="py-2.5 px-3">Patient</th>
                  <th className="py-2.5 px-3">Appointment</th>
                  <th className="py-2.5 px-3">Amount</th>
                  <th className="py-2.5 px-3">Mode</th>
                  <th className="py-2.5 px-3">Date</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3">Recorded by</th>
                  <th className="py-2.5 pl-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {payments.map((p) => {
                  const netRefundable = p.amountPaid - p.refundedAmount;
                  return (
                    <tr key={p.id} className="hover:bg-surface-container-low/60 transition-colors">
                      <td className="py-3 pr-3 font-mono text-[12px] font-semibold text-on-surface whitespace-nowrap">
                        {p.receiptNumber}
                      </td>
                      <td className="py-3 px-3">
                        <div className="font-medium text-on-surface">{p.patientName}</div>
                        <div className="text-[11px] text-muted truncate max-w-[180px]">
                          {p.treatmentDescription}
                        </div>
                      </td>
                      <td className="py-3 px-3 text-[12px] text-on-surface-variant whitespace-nowrap">
                        <div className="font-mono text-on-surface">{p.appointmentId}</div>
                        <div>{formatIsoToDisplay(p.appointmentDate)}</div>
                      </td>
                      <td className="py-3 px-3 font-mono whitespace-nowrap">
                        <div className="font-semibold text-on-surface">
                          {formatInr(p.amountPaid)}
                          {p.refundedAmount > 0 && (
                            <span className="ml-1 text-[11px] text-error">
                              (-{formatInr(p.refundedAmount)})
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-muted">
                          Bill {formatInr(p.totalBill)} · Bal {formatInr(p.outstandingBalance)}
                        </div>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <span className="font-medium text-on-surface">{p.paymentMode}</span>
                        {p.transactionRef && (
                          <div className="text-[11px] font-mono text-muted">
                            {p.transactionRef}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-3 text-[12px] text-on-surface-variant whitespace-nowrap">
                        {formatDateTimeDisplay(p.paymentAt)}
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <StatusBadge status={p.paymentStatus} />
                      </td>
                      <td className="py-3 px-3 text-[12px] text-on-surface-variant">
                        <div>{p.recordedByName}</div>
                        <div className="text-[11px] font-mono uppercase text-muted">
                          {p.recordedByRole}
                        </div>
                      </td>
                      <td className="py-3 pl-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setReceiptModalPayment(p)}
                            title="View / Print Receipt"
                            className="min-h-11 px-3 py-1.5 rounded-lg border border-outline text-[12px] font-medium text-on-surface hover:border-primary cursor-pointer"
                          >
                            Receipt
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleOpenAudit(p)}
                            title="View Audit Trail"
                            aria-label={`View audit log for ${p.receiptNumber}`}
                            className="inline-flex items-center justify-center w-11 h-11 rounded-lg border border-outline text-on-surface-variant hover:text-on-surface cursor-pointer"
                          >
                            <History className="w-4 h-4" aria-hidden="true" />
                          </button>
                          {canEdit && (
                            <button
                              type="button"
                              onClick={() => handleOpenCorrect(p)}
                              title="Correct Payment Metadata"
                              aria-label={`Correct ${p.receiptNumber}`}
                              className="inline-flex items-center justify-center w-11 h-11 rounded-lg border border-outline text-on-surface-variant hover:text-primary cursor-pointer"
                            >
                              <Pencil className="w-4 h-4" aria-hidden="true" />
                            </button>
                          )}
                          {canRefund && p.confirmedReceived && netRefundable > 0 && (
                            <button
                              type="button"
                              onClick={() => handleOpenRefund(p)}
                              title="Process Refund"
                              aria-label={`Refund ${p.receiptNumber}`}
                              className="inline-flex items-center justify-center w-11 h-11 rounded-lg border border-error text-error hover:bg-error-container cursor-pointer"
                            >
                              <RotateCcw className="w-4 h-4" aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Receipt Preview & Print Modal */}
      {receiptModalPayment && (
        <div
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeReceiptModal();
          }}
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div
            ref={receiptDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="payment-receipt-dialog-title"
            aria-describedby="payment-receipt-dialog-desc"
            tabIndex={-1}
            className="portal-print-receipt w-full max-w-[560px] rounded-[24px] border border-border-avatar bg-surface-container-lowest p-6 sm:p-8 shadow-2xl space-y-5 max-h-[90vh] overflow-y-auto outline-none"
          >
            <div className="flex items-start justify-between gap-4 border-b border-border-panel pb-4">
              <div>
                <p className="text-[11px] font-mono uppercase tracking-[0.16em] text-primary">
                  Payment Receipt · {receiptModalPayment.receiptNumber}
                </p>
                <h4 id="payment-receipt-dialog-title" className="font-serif text-[1.4rem] text-on-surface">
                  {CLINIC_INFO.clinicName}
                </h4>
                <p id="payment-receipt-dialog-desc" className="text-[12px] text-on-surface-variant">
                  {CLINIC_INFO.doctorFull} · {CLINIC_INFO.locationShort}
                </p>
              </div>
              <button
                ref={receiptCloseButtonRef}
                type="button"
                onClick={closeReceiptModal}
                aria-label="Close receipt preview"
                className="inline-flex items-center justify-center w-11 h-11 rounded-lg text-on-surface-variant hover:text-on-surface print:hidden cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 text-[13px]">
              <div>
                <span className="text-[11px] text-muted block">Receipt Number</span>
                <strong className="font-mono text-on-surface">
                  {receiptModalPayment.receiptNumber}
                </strong>
              </div>
              <div className="text-right">
                <span className="text-[11px] text-muted block">Status</span>
                <StatusBadge status={receiptModalPayment.paymentStatus} />
              </div>
              <div>
                <span className="text-[11px] text-muted block">Patient Name</span>
                <strong className="text-on-surface">{receiptModalPayment.patientName}</strong>
              </div>
              <div className="text-right">
                <span className="text-[11px] text-muted block">Appointment ID &amp; Date</span>
                <span className="font-mono text-on-surface text-[12px]">
                  {receiptModalPayment.appointmentId} ·{' '}
                  {formatIsoToDisplay(receiptModalPayment.appointmentDate)}
                </span>
              </div>
              <div>
                <span className="text-[11px] text-muted block">Payment Mode</span>
                <span className="text-on-surface font-medium">{receiptModalPayment.paymentMode}</span>
              </div>
              <div className="text-right">
                <span className="text-[11px] text-muted block">Date &amp; Time</span>
                <span className="text-on-surface">
                  {formatDateTimeDisplay(receiptModalPayment.paymentAt)}
                </span>
              </div>
            </div>

            <div className="rounded-2xl border border-border-panel bg-surface-container-low p-4 space-y-2 text-[13px]">
              <div className="flex justify-between gap-2">
                <span className="text-on-surface-variant">Treatment / Service</span>
                <span className="text-on-surface font-medium text-right">
                  {receiptModalPayment.treatmentDescription}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-on-surface-variant">Total Bill Amount</span>
                <span className="font-mono text-on-surface">
                  {formatInr(receiptModalPayment.totalBill)}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-on-surface-variant">Amount Collected (This Receipt)</span>
                <span className="font-mono font-semibold text-on-surface">
                  {formatInr(receiptModalPayment.amountPaid)}
                </span>
              </div>
              {receiptModalPayment.refundedAmount > 0 && (
                <div className="flex justify-between gap-2 text-error">
                  <span>Refund Processed</span>
                  <span className="font-mono">
                    -{formatInr(receiptModalPayment.refundedAmount)}
                  </span>
                </div>
              )}
              <div className="flex justify-between gap-2 pt-2 border-t border-border-panel font-semibold">
                <span className="text-on-surface">Outstanding Balance</span>
                <span className="font-mono text-primary">
                  {formatInr(receiptModalPayment.outstandingBalance)}
                </span>
              </div>
            </div>

            {receiptModalPayment.transactionRef && (
              <p className="text-[12px] font-mono text-on-surface-variant">
                Transaction Reference: {receiptModalPayment.transactionRef}
              </p>
            )}

            <div className="text-[11px] text-muted flex flex-wrap items-center justify-between gap-2 border-t border-border-panel pt-3">
              <span>
                Recorded by: {receiptModalPayment.recordedByName} (
                {receiptModalPayment.recordedByRole})
              </span>
              <span>{CLINIC_INFO.address}</span>
            </div>

            <div className="flex justify-end gap-3 print:hidden">
              <button
                type="button"
                onClick={closeReceiptModal}
                className="min-h-11 px-4 py-2 rounded-full border border-outline text-[13px] font-medium text-on-surface cursor-pointer"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => window.print()}
                className="glass-sheen inline-flex items-center gap-2 min-h-11 rounded-full bg-primary px-5 py-2 text-[13px] font-semibold text-on-primary hover:bg-primary-hover cursor-pointer"
              >
                <Printer className="w-4 h-4" aria-hidden="true" />
                Print Receipt
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Audit Trail Modal */}
      {auditModalState && (
        <div
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeAuditModal();
          }}
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div
            ref={auditDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="payment-audit-dialog-title"
            aria-describedby="payment-audit-dialog-desc"
            tabIndex={-1}
            className="w-full max-w-[580px] rounded-[24px] border border-border-avatar bg-surface-container-lowest p-6 shadow-2xl space-y-4 max-h-[85vh] overflow-y-auto outline-none"
          >
            <div className="flex items-center justify-between gap-3">
              <div>
                <p
                  id="payment-audit-dialog-desc"
                  className="text-[11px] font-mono uppercase tracking-[0.14em] text-primary"
                >
                  Immutable Audit Log · Payment &amp; Adjustment History
                </p>
                <h4 id="payment-audit-dialog-title" className="font-serif text-[1.25rem] text-on-surface">
                  {auditModalState.payment.receiptNumber} — {auditModalState.payment.patientName}
                </h4>
              </div>
              <button
                ref={auditCloseButtonRef}
                type="button"
                onClick={closeAuditModal}
                aria-label="Close audit trail"
                className="inline-flex items-center justify-center w-11 h-11 rounded-lg text-on-surface-variant hover:text-on-surface cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-3">
              {auditModalState.audit.map((entry) => (
                <div
                  key={entry.id}
                  className="rounded-xl border border-border-panel bg-surface-container-low p-3.5 text-[12px] space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono uppercase font-semibold text-primary">
                      {entry.action}
                    </span>
                    <span className="text-muted">{formatDateTimeDisplay(entry.createdAt)}</span>
                  </div>
                  <p className="text-on-surface">
                    Actor: <strong>{entry.actorUsername}</strong> ({entry.actorRole})
                  </p>
                  <pre className="text-[11px] font-mono text-on-surface-variant whitespace-pre-wrap break-words bg-surface-container-lowest rounded-lg p-2 border border-border-panel">
                    {JSON.stringify(entry.details, null, 2)}
                  </pre>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Correction Modal */}
      {correctModalPayment && (
        <div
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeCorrectModal();
          }}
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div
            ref={correctDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="payment-correct-dialog-title"
            aria-describedby="payment-correct-dialog-desc"
            tabIndex={-1}
            className="w-full max-w-[480px] rounded-[24px] border border-border-avatar bg-surface-container-lowest p-6 shadow-2xl outline-none"
          >
            <form onSubmit={handleSaveCorrection} className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h4 id="payment-correct-dialog-title" className="font-serif text-[1.25rem] text-on-surface">
                    Correct Receipt {correctModalPayment.receiptNumber}
                  </h4>
                  <p id="payment-correct-dialog-desc" className="text-[12px] text-on-surface-variant mt-0.5">
                    Update payment metadata with a required audit log reason.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={closeCorrectModal}
                  disabled={modalSubmitting}
                  aria-label="Close correction dialog"
                  className="inline-flex items-center justify-center w-11 h-11 rounded-lg text-on-surface-variant hover:text-on-surface disabled:opacity-50 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {modalActionError && (
                <p role="alert" className="text-[12px] text-error bg-error-container rounded-xl px-3 py-2">
                  {modalActionError}
                </p>
              )}

              <div>
                <label htmlFor="correct-payment-mode" className="block text-[12px] text-on-surface-variant mb-1">
                  Payment Mode
                </label>
                <select
                  ref={correctModeSelectRef}
                  id="correct-payment-mode"
                  value={correctMode}
                  onChange={(e) => setCorrectMode(e.target.value as PaymentMode)}
                  className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                >
                  <option value="Cash">Cash</option>
                  <option value="UPI">UPI</option>
                  <option value="Card">Card</option>
                </select>
              </div>

              <div>
                <label htmlFor="correct-tx-ref" className="block text-[12px] text-on-surface-variant mb-1">
                  Transaction Reference (optional)
                </label>
                <input
                  id="correct-tx-ref"
                  type="text"
                  value={correctTxRef}
                  onChange={(e) => setCorrectTxRef(e.target.value)}
                  maxLength={64}
                  className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] font-mono text-on-surface"
                />
              </div>

              <div>
                <label htmlFor="correct-treatment" className="block text-[12px] text-on-surface-variant mb-1">
                  Treatment Description
                </label>
                <input
                  id="correct-treatment"
                  type="text"
                  value={correctTreatment}
                  onChange={(e) => setCorrectTreatment(e.target.value)}
                  required
                  maxLength={200}
                  className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                />
              </div>

              <div>
                <label htmlFor="correct-reason" className="block text-[12px] text-on-surface-variant mb-1">
                  Audit Reason for Correction *
                </label>
                <input
                  id="correct-reason"
                  type="text"
                  value={correctReason}
                  onChange={(e) => setCorrectReason(e.target.value)}
                  placeholder="e.g. Updated UPI reference after bank slip check"
                  required
                  minLength={3}
                  className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={closeCorrectModal}
                  disabled={modalSubmitting}
                  className="min-h-11 px-4 py-2 rounded-full border border-outline text-[12px] font-medium text-on-surface disabled:opacity-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={modalSubmitting}
                  className="min-h-11 rounded-full bg-primary px-5 py-2 text-[12px] font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-60 cursor-pointer"
                >
                  {modalSubmitting ? 'Saving...' : 'Save Audited Correction'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Refund Modal */}
      {refundModalPayment && (
        <div
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeRefundModal();
          }}
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div
            ref={refundDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="payment-refund-dialog-title"
            aria-describedby="payment-refund-dialog-desc"
            tabIndex={-1}
            className="w-full max-w-[460px] rounded-[24px] border border-border-avatar bg-surface-container-lowest p-6 shadow-2xl outline-none"
          >
            <form onSubmit={handleConfirmRefund} className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <h4 id="payment-refund-dialog-title" className="font-serif text-[1.25rem] text-on-surface">
                  Process Refund — {refundModalPayment.receiptNumber}
                </h4>
                <button
                  type="button"
                  onClick={closeRefundModal}
                  disabled={modalSubmitting}
                  aria-label="Close refund dialog"
                  className="inline-flex items-center justify-center w-11 h-11 rounded-lg text-on-surface-variant hover:text-on-surface disabled:opacity-50 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <p id="payment-refund-dialog-desc" className="text-[13px] text-on-surface-variant">
                Patient: <strong>{refundModalPayment.patientName}</strong> · Net refundable:{' '}
                <strong className="font-mono text-on-surface">
                  {formatInr(refundModalPayment.amountPaid - refundModalPayment.refundedAmount)}
                </strong>
              </p>

              {modalActionError && (
                <p role="alert" className="text-[12px] text-error bg-error-container rounded-xl px-3 py-2">
                  {modalActionError}
                </p>
              )}

              <div>
                <label htmlFor="refund-amount-input" className="block text-[12px] text-on-surface-variant mb-1">
                  Refund Amount (₹) *
                </label>
                <input
                  ref={refundAmountInputRef}
                  id="refund-amount-input"
                  type="number"
                  min="1"
                  step="0.01"
                  max={refundModalPayment.amountPaid - refundModalPayment.refundedAmount}
                  value={refundAmountInput}
                  onChange={(e) => setRefundAmountInput(e.target.value)}
                  required
                  className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] font-mono text-on-surface"
                />
              </div>

              <div>
                <label htmlFor="refund-reason-input" className="block text-[12px] text-on-surface-variant mb-1">
                  Refund Reason (recorded in audit log) *
                </label>
                <input
                  id="refund-reason-input"
                  type="text"
                  value={refundReason}
                  onChange={(e) => setRefundReason(e.target.value)}
                  placeholder="e.g. Cancelled procedure prior to treatment"
                  required
                  minLength={3}
                  className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={closeRefundModal}
                  disabled={modalSubmitting}
                  className="min-h-11 px-4 py-2 rounded-full border border-outline text-[12px] font-medium text-on-surface disabled:opacity-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={modalSubmitting}
                  className="min-h-11 rounded-full bg-error px-5 py-2 text-[12px] font-semibold text-on-error hover:opacity-90 disabled:opacity-60 cursor-pointer"
                >
                  {modalSubmitting ? 'Processing...' : 'Confirm Refund'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
