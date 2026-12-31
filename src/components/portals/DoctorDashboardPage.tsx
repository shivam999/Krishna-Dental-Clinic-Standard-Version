import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  FileText,
  IndianRupee,
  LogOut,
  RefreshCw,
  Stethoscope,
} from 'lucide-react';
import { CLINIC_IMAGES, CLINIC_INFO, type PageRoute } from '../../data/clinic';
import { useTheme } from '../../context/ThemeContext';
import { formatIsoToDisplay, getLocalTodayIso } from '../../utils/bookingSchedule';
import {
  fetchDoctorClinicalRecords,
  fetchPayments,
  fetchPortalAppointments,
  getPortalAuthStatus,
  logoutPortal,
  saveDoctorClinicalRecord,
  type ClinicalRecord,
  type CollectionSummary,
  type PortalAccount,
  type PortalAppointmentItem,
} from '../../utils/portalApi';
import { PaymentManagementPanel } from './PaymentManagementPanel';

interface DoctorDashboardPageProps {
  onNavigate: (route: PageRoute) => void;
}

type DoctorTab = 'overview' | 'clinical' | 'payments';

const INR_FORMATTER = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

function formatInr(amount: number): string {
  return `₹${INR_FORMATTER.format(amount)}`;
}

export function DoctorDashboardPage({ onNavigate }: DoctorDashboardPageProps) {
  const { isDark } = useTheme();
  const [account, setAccount] = useState<PortalAccount | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [activeTab, setActiveTab] = useState<DoctorTab>('overview');

  const todayIso = getLocalTodayIso();
  const [scope, setScope] = useState<'day' | 'upcoming' | 'all'>('day');
  const [selectedDate, setSelectedDate] = useState(todayIso);
  const [appointments, setAppointments] = useState<PortalAppointmentItem[]>([]);
  const [allAppointments, setAllAppointments] = useState<PortalAppointmentItem[]>([]);
  const [clinicalRecords, setClinicalRecords] = useState<ClinicalRecord[]>([]);
  const [todaySummary, setTodaySummary] = useState<CollectionSummary>({
    totalCashCollected: 0,
    totalUpiCollected: 0,
    totalCardCollected: 0,
    totalCollected: 0,
    totalOutstandingBalance: 0,
    totalRefunded: 0,
    receiptCount: 0,
  });
  const [loadingData, setLoadingData] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Clinical Consultation Note Editor
  const [clinApptId, setClinApptId] = useState('');
  const [chiefComplaint, setChiefComplaint] = useState('');
  const [clinicalNotes, setClinicalNotes] = useState('');
  const [treatmentPlan, setTreatmentPlan] = useState('');
  const [followUpDate, setFollowUpDate] = useState('');
  const [savingClinical, setSavingClinical] = useState(false);
  const [clinicalSuccess, setClinicalSuccess] = useState<string | null>(null);

  const loadDoctorWorkspace = useCallback(async () => {
    setLoadingData(true);
    setErrorMsg(null);
    try {
      const [scopedAppts, allAppts, clinRes, todayPayRes] = await Promise.all([
        fetchPortalAppointments(scope, selectedDate),
        fetchPortalAppointments('all'),
        fetchDoctorClinicalRecords(),
        fetchPayments({ dateFrom: todayIso, dateTo: todayIso }),
      ]);
      setAppointments(scopedAppts.appointments);
      setAllAppointments(allAppts.appointments);
      setClinicalRecords(clinRes.records);
      setTodaySummary(todayPayRes.summary);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load Doctor Portal data.');
    } finally {
      setLoadingData(false);
    }
  }, [scope, selectedDate, todayIso]);

  useEffect(() => {
    let active = true;
    void getPortalAuthStatus()
      .then((res) => {
        if (!active) return;
        if (!res.authenticated || !res.account) {
          onNavigate('doctor-login');
          return;
        }
        if (res.role !== 'doctor') {
          onNavigate('staff-dashboard');
          return;
        }
        setAccount(res.account);
      })
      .catch(() => {
        if (active) onNavigate('doctor-login');
      })
      .finally(() => {
        if (active) setAuthChecking(false);
      });
    return () => {
      active = false;
    };
  }, [onNavigate]);

  useEffect(() => {
    if (account) {
      void loadDoctorWorkspace();
    }
  }, [account, loadDoctorWorkspace]);

  const openClinicalEditorForAppt = (appt: PortalAppointmentItem) => {
    setClinApptId(appt.id);
    setChiefComplaint(appt.clinicalRecord?.chiefComplaint ?? appt.visitReason);
    setClinicalNotes(appt.clinicalRecord?.clinicalNotes ?? '');
    setTreatmentPlan(appt.clinicalRecord?.treatmentPlan ?? '');
    setFollowUpDate(appt.clinicalRecord?.followUpDate ?? '');
    setClinicalSuccess(null);
    setActiveTab('clinical');
  };

  const handleSaveClinical = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setClinicalSuccess(null);
    if (!clinApptId) {
      setErrorMsg('Select a patient appointment first.');
      return;
    }

    setSavingClinical(true);
    try {
      const res = await saveDoctorClinicalRecord(clinApptId, {
        chiefComplaint,
        clinicalNotes,
        treatmentPlan,
        followUpDate: followUpDate || undefined,
      });
      setClinicalSuccess(
        `Saved consultation notes for ${res.record.patientName} (${res.record.appointmentId}).`,
      );
      await loadDoctorWorkspace();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save clinical record.');
    } finally {
      setSavingClinical(false);
    }
  };

  const handleLogout = async () => {
    try {
      await logoutPortal();
      onNavigate('doctor-login');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to log out cleanly.');
    }
  };

  if (authChecking || !account) {
    return (
      <div className="min-h-screen bg-surface flex items-center justify-center p-6 text-[14px] text-on-surface-variant">
        Verifying Doctor Portal session...
      </div>
    );
  }

  const heroBannerClass = isDark
    ? 'surface-hero rim-hero text-hero-text'
    : 'bg-primary-container text-on-primary-container shadow-sm';

  return (
    <div className="min-h-screen bg-surface py-6 sm:py-8 px-4 sm:px-6">
      <div className="mx-auto max-w-[1240px] space-y-6">
        {/* Doctor Header Identity */}
        <header className={`rounded-[24px] p-5 sm:p-7 ${heroBannerClass}`}>
          <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
            <div className="flex items-center gap-4">
              <img
                src={CLINIC_IMAGES.doctorPortrait}
                alt={CLINIC_INFO.doctorFull}
                className="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl object-cover object-top border border-white/25 bg-black/20 shrink-0"
              />
              <div>
                <p className="text-[11px] font-mono uppercase tracking-[0.16em] opacity-80">
                  {CLINIC_INFO.clinicName} · Doctor Clinical Portal
                </p>
                <h1 className="font-serif text-[1.45rem] sm:text-[1.8rem] leading-tight">
                  {account.displayName}
                </h1>
                <p className="text-[12px] opacity-85 mt-0.5">
                  {CLINIC_INFO.doctorRole} ·{' '}
                  {account.permissions.canRecordPayments
                    ? 'Payment write permission enabled'
                    : 'Read-only billing visibility'}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => void loadDoctorWorkspace()}
                className="inline-flex items-center gap-1.5 min-h-11 rounded-full border border-white/25 bg-white/10 px-4 py-2 text-[12px] font-medium hover:bg-white/20 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                Refresh
              </button>
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="inline-flex items-center gap-1.5 min-h-11 rounded-full bg-black/25 border border-white/20 px-4 py-2 text-[12px] font-semibold hover:bg-black/35 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
                Sign Out
              </button>
            </div>
          </div>
        </header>

        {/* Daily Quick KPIs */}
        <section aria-label="Doctor Daily Summary" className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="rounded-[16px] border border-border-panel bg-surface-container-lowest p-4">
            <p className="text-[11px] font-mono uppercase text-muted">Schedule View</p>
            <p className="mt-1 font-mono text-[1.35rem] text-on-surface">{appointments.length}</p>
          </div>
          <div className="rounded-[16px] border border-border-panel bg-surface-container-lowest p-4">
            <p className="text-[11px] font-mono uppercase text-muted">Today Cash</p>
            <p className="mt-1 font-mono text-[1.35rem] text-on-surface">
              {formatInr(todaySummary.totalCashCollected)}
            </p>
          </div>
          <div className="rounded-[16px] border border-border-panel bg-surface-container-lowest p-4">
            <p className="text-[11px] font-mono uppercase text-muted">Today UPI / Card</p>
            <p className="mt-1 font-mono text-[1.35rem] text-on-surface">
              {formatInr(todaySummary.totalUpiCollected + todaySummary.totalCardCollected)}
            </p>
          </div>
          <div className="rounded-[16px] border border-primary/35 bg-primary/10 p-4">
            <p className="text-[11px] font-mono uppercase text-primary">Today Total</p>
            <p className="mt-1 font-mono text-[1.35rem] font-semibold text-on-surface">
              {formatInr(todaySummary.totalCollected)}
            </p>
          </div>
          <div className="rounded-[16px] border border-border-panel bg-surface-container-lowest p-4 col-span-2 lg:col-span-1">
            <p className="text-[11px] font-mono uppercase text-muted">Consultations Logged</p>
            <p className="mt-1 font-mono text-[1.35rem] text-on-surface">{clinicalRecords.length}</p>
          </div>
        </section>

        {/* Tabs */}
        <nav aria-label="Doctor Dashboard Sections" className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setActiveTab('overview')}
            className={`inline-flex items-center gap-2 min-h-11 rounded-full px-5 py-2.5 text-[13px] font-semibold transition-colors cursor-pointer ${
              activeTab === 'overview'
                ? 'bg-primary text-on-primary'
                : 'border border-outline bg-surface-container-lowest text-on-surface-variant hover:text-on-surface'
            }`}
          >
            <Calendar className="w-4 h-4" aria-hidden="true" />
            Daily Appointments
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('clinical')}
            className={`inline-flex items-center gap-2 min-h-11 rounded-full px-5 py-2.5 text-[13px] font-semibold transition-colors cursor-pointer ${
              activeTab === 'clinical'
                ? 'bg-primary text-on-primary'
                : 'border border-outline bg-surface-container-lowest text-on-surface-variant hover:text-on-surface'
            }`}
          >
            <Stethoscope className="w-4 h-4" aria-hidden="true" />
            Consultation &amp; Treatment Records
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('payments')}
            className={`inline-flex items-center gap-2 min-h-11 rounded-full px-5 py-2.5 text-[13px] font-semibold transition-colors cursor-pointer ${
              activeTab === 'payments'
                ? 'bg-primary text-on-primary'
                : 'border border-outline bg-surface-container-lowest text-on-surface-variant hover:text-on-surface'
            }`}
          >
            <IndianRupee className="w-4 h-4" aria-hidden="true" />
            Payment History &amp; Collections
          </button>
        </nav>

        {errorMsg && (
          <div
            role="alert"
            className="rounded-xl border border-error/30 bg-error-container px-4 py-3 text-[13px] text-error flex items-start gap-2"
          >
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* TAB 1: DAILY APPOINTMENTS OVERVIEW */}
        {activeTab === 'overview' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              {(['day', 'upcoming', 'all'] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setScope(s)}
                  className={`min-h-11 px-4 py-2 rounded-full text-[12px] font-medium border transition-colors cursor-pointer ${
                    scope === s
                      ? 'bg-primary text-on-primary border-primary'
                      : 'border-outline bg-surface-container-lowest text-on-surface-variant hover:border-primary hover:bg-surface-variant hover:text-on-surface'
                  }`}
                >
                  {s === 'day' ? 'Daily View' : s === 'upcoming' ? 'Upcoming' : 'All Visits'}
                </button>
              ))}
              {scope === 'day' && (
                <input
                  type="date"
                  aria-label="Select schedule date"
                  value={selectedDate}
                  onChange={(e) => setSelectedDate(e.target.value)}
                  className="min-h-11 rounded-full border border-outline bg-surface-container-lowest px-4 py-1.5 text-[12px] text-on-surface"
                />
              )}
            </div>

            {loadingData ? (
              <p className="py-10 text-center text-[13px] text-on-surface-variant">
                Loading patient appointments...
              </p>
            ) : appointments.length === 0 ? (
              <div className="rounded-[20px] border border-dashed border-border-avatar p-10 text-center text-[13px] text-on-surface-variant">
                No scheduled appointments match this date filter.
              </div>
            ) : (
              <div className="space-y-3">
                {appointments.map((appt) => (
                  <article
                    key={appt.id}
                    className="rounded-[18px] border border-border-panel bg-surface-container-lowest p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4"
                  >
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2 text-[12px]">
                        <span className="font-mono font-semibold text-primary">
                          {formatIsoToDisplay(appt.visitDate)} · {appt.timeSlot}
                        </span>
                        <span className="px-2 py-0.5 rounded-full text-[11px] font-mono uppercase border border-border-avatar text-on-surface">
                          {appt.status}
                        </span>
                        {appt.clinicalRecord && (
                          <span className="px-2 py-0.5 rounded-full text-[11px] bg-status-confirmed-bg text-status-confirmed-text font-medium">
                            Clinical Note Saved
                          </span>
                        )}
                      </div>
                      <h3 className="text-[16px] font-semibold text-on-surface">
                        {appt.patientName}{' '}
                        <span className="text-[12px] font-normal text-on-surface-variant">
                          ({appt.patientAge} yrs · {appt.patientGender})
                        </span>
                      </h3>
                      <p className="text-[13px] text-on-surface-variant">
                        <strong>Reason:</strong> {appt.visitReason}
                        {appt.notes ? ` · Patient Note: ${appt.notes}` : ''}
                      </p>
                      {appt.billing && appt.billing.establishedTotalBill !== null && (
                        <p className="text-[12px] font-mono text-muted">
                          Billed: {formatInr(appt.billing.establishedTotalBill)} · Collected:{' '}
                          {formatInr(appt.billing.totalNetCollected)} · Outstanding:{' '}
                          <strong className="text-on-surface">
                            {formatInr(appt.billing.remainingOutstanding ?? 0)}
                          </strong>
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                      <button
                        type="button"
                        onClick={() => openClinicalEditorForAppt(appt)}
                        className="glass-sheen inline-flex items-center gap-1.5 min-h-11 rounded-full bg-primary px-4 py-2 text-[12px] font-semibold text-on-primary hover:bg-primary-hover cursor-pointer"
                      >
                        <FileText className="w-3.5 h-3.5" aria-hidden="true" />
                        {appt.clinicalRecord ? 'Edit Clinical Notes' : 'Record Consultation'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveTab('payments')}
                        className="inline-flex items-center gap-1.5 min-h-11 rounded-full border border-outline px-4 py-2 text-[12px] font-medium text-on-surface hover:border-primary cursor-pointer"
                      >
                        View Payments
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 2: DOCTOR-ONLY CLINICAL CONSULTATION RECORDS */}
        {activeTab === 'clinical' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <form
              onSubmit={handleSaveClinical}
              className="lg:col-span-6 rounded-[20px] border border-border-panel bg-surface-container-lowest p-5 sm:p-6 space-y-4"
            >
              <div>
                <h2 className="font-serif text-[1.25rem] text-on-surface">
                  Consultation &amp; Treatment Note
                </h2>
                <p className="text-[12px] text-on-surface-variant mt-0.5">
                  Clinical notes are private to authenticated Doctor Portal accounts.
                </p>
              </div>

              {clinicalSuccess && (
                <div
                  role="status"
                  className="rounded-xl border border-status-confirmed-border bg-status-confirmed-bg px-4 py-2.5 text-[13px] text-status-confirmed-text flex items-center gap-2"
                >
                  <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{clinicalSuccess}</span>
                </div>
              )}

              <div>
                <label htmlFor="doc-clin-appointment" className="block text-[12px] text-on-surface-variant mb-1">
                  Patient Appointment *
                </label>
                <select
                  id="doc-clin-appointment"
                  value={clinApptId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setClinApptId(id);
                    const found = allAppointments.find((a) => a.id === id);
                    if (found) {
                      setChiefComplaint(found.clinicalRecord?.chiefComplaint ?? found.visitReason);
                      setClinicalNotes(found.clinicalRecord?.clinicalNotes ?? '');
                      setTreatmentPlan(found.clinicalRecord?.treatmentPlan ?? '');
                      setFollowUpDate(found.clinicalRecord?.followUpDate ?? '');
                    }
                  }}
                  required
                  className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2.5 text-[13px] text-on-surface"
                >
                  <option value="">Select appointment...</option>
                  {allAppointments.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.patientName} · {formatIsoToDisplay(a.visitDate)} ({a.id})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="doc-clin-complaint" className="block text-[12px] text-on-surface-variant mb-1">Chief Complaint *</label>
                <input
                  id="doc-clin-complaint"
                  type="text"
                  required
                  maxLength={400}
                  value={chiefComplaint}
                  onChange={(e) => setChiefComplaint(e.target.value)}
                  placeholder="Primary dental symptom or concern"
                  className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                />
              </div>

              <div>
                <label htmlFor="doc-clin-notes" className="block text-[12px] text-on-surface-variant mb-1">
                  Clinical Findings &amp; Examination Notes *
                </label>
                <textarea
                  id="doc-clin-notes"
                  required
                  rows={4}
                  maxLength={1500}
                  value={clinicalNotes}
                  onChange={(e) => setClinicalNotes(e.target.value)}
                  placeholder="Oral examination observations, tooth notation, radiographic notes..."
                  className="w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="doc-clin-plan" className="block text-[12px] text-on-surface-variant mb-1">Treatment Plan</label>
                  <input
                    id="doc-clin-plan"
                    type="text"
                    maxLength={800}
                    value={treatmentPlan}
                    onChange={(e) => setTreatmentPlan(e.target.value)}
                    placeholder="Recommended procedure / next step"
                    className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                  />
                </div>
                <div>
                  <label htmlFor="doc-clin-followup" className="block text-[12px] text-on-surface-variant mb-1">
                    Follow-Up Date (optional)
                  </label>
                  <input
                    id="doc-clin-followup"
                    type="date"
                    value={followUpDate}
                    onChange={(e) => setFollowUpDate(e.target.value)}
                    className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={savingClinical}
                className="glass-sheen min-h-11 rounded-full bg-primary px-6 py-2.5 text-[13px] font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-60 cursor-pointer"
              >
                {savingClinical ? 'Saving Clinical Record...' : 'Save Consultation Record'}
              </button>
            </form>

            <div className="lg:col-span-6 space-y-3">
              <h3 className="font-serif text-[1.15rem] text-on-surface">
                Saved Clinical Records ({clinicalRecords.length})
              </h3>
              {clinicalRecords.length === 0 ? (
                <div className="rounded-[18px] border border-dashed border-border-avatar p-8 text-center text-[13px] text-on-surface-variant">
                  No consultation records entered yet.
                </div>
              ) : (
                clinicalRecords.map((rec) => (
                  <article
                    key={rec.id}
                    className="rounded-[18px] border border-border-panel bg-surface-container-lowest p-4 space-y-2 text-[13px]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <strong className="text-on-surface">{rec.patientName}</strong>
                      <span className="font-mono text-[11px] text-muted">
                        {rec.appointmentId}
                      </span>
                    </div>
                    <p className="text-on-surface-variant">
                      <strong>Complaint:</strong> {rec.chiefComplaint}
                    </p>
                    <p className="text-on-surface-variant whitespace-pre-line">{rec.clinicalNotes}</p>
                    {rec.treatmentPlan && (
                      <p className="text-on-surface">
                        <strong>Plan:</strong> {rec.treatmentPlan}
                      </p>
                    )}
                    <div className="text-[11px] text-muted flex flex-wrap justify-between gap-2 pt-1 border-t border-border-panel">
                      <span>Updated by {rec.updatedByName}</span>
                      {rec.followUpDate && (
                        <span>Follow-up: {formatIsoToDisplay(rec.followUpDate)}</span>
                      )}
                    </div>
                  </article>
                ))
              )}
            </div>
          </div>
        )}

        {/* TAB 3: DOCTOR PAYMENT HISTORY & COLLECTION SUMMARY */}
        {activeTab === 'payments' && (
          <PaymentManagementPanel
            account={account}
            appointments={allAppointments}
            onDataChanged={() => void loadDoctorWorkspace()}
          />
        )}
      </div>
    </div>
  );
}
