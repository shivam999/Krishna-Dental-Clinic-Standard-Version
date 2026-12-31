import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CalendarPlus,
  CheckCircle2,
  ClipboardList,
  FileDown,
  IndianRupee,
  LogOut,
  Phone,
  RefreshCw,
  Users,
  XCircle,
} from 'lucide-react';
import {
  CLINIC_INFO,
  INDIAN_STATES,
  PATIENT_GENDERS,
  VISIT_REASONS,
  type PageRoute,
} from '../../data/clinic';
import { useTheme } from '../../context/ThemeContext';
import { useDialogAccessibility } from '../../hooks/useDialogAccessibility';
import { fetchBookedSlotsForDate } from '../../utils/bookingsApi';
import {
  formatIsoToDisplay,
  getLocalTodayIso,
  getMaxBookingDateIso,
  getSessionGroupsForDate,
  isDateSunday,
} from '../../utils/bookingSchedule';
import {
  createStaffPortalAppointment,
  fetchPortalAppointments,
  fetchPortalPatients,
  getPortalAuthStatus,
  logoutPortal,
  updateStaffPortalAppointmentStatus,
  type PatientSummary,
  type PortalAccount,
  type PortalAppointmentItem,
} from '../../utils/portalApi';
import { DoctorEmblem } from '../DoctorEmblem';
import { PaymentManagementPanel } from './PaymentManagementPanel';

interface StaffDashboardPageProps {
  onNavigate: (route: PageRoute) => void;
}

type StaffTab = 'appointments' | 'patients' | 'payments';

const INR_FORMATTER = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

function formatInr(amount: number): string {
  return `₹${INR_FORMATTER.format(amount)}`;
}

export function StaffDashboardPage({ onNavigate }: StaffDashboardPageProps) {
  const { isDark } = useTheme();
  const [account, setAccount] = useState<PortalAccount | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [activeTab, setActiveTab] = useState<StaffTab>('appointments');

  const [scope, setScope] = useState<'day' | 'upcoming' | 'all'>('day');
  const [selectedDate, setSelectedDate] = useState(getLocalTodayIso());
  const [appointments, setAppointments] = useState<PortalAppointmentItem[]>([]);
  const [allAppointmentsForBilling, setAllAppointmentsForBilling] = useState<
    PortalAppointmentItem[]
  >([]);
  const [patients, setPatients] = useState<PatientSummary[]>([]);
  const [loadingData, setLoadingData] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusFeedback, setStatusFeedback] = useState<string | null>(null);
  const [busyAppointmentId, setBusyAppointmentId] = useState<string | null>(null);
  const [cancelTargetAppointment, setCancelTargetAppointment] =
    useState<PortalAppointmentItem | null>(null);
  const [cancellingAppointmentId, setCancellingAppointmentId] = useState<string | null>(null);
  const [cancelDialogError, setCancelDialogError] = useState<string | null>(null);
  const [preselectedApptId, setPreselectedApptId] = useState<string | undefined>(undefined);

  const cancelDialogRef = useRef<HTMLDivElement>(null);
  const keepAppointmentButtonRef = useRef<HTMLButtonElement>(null);

  const closeCancelDialog = useCallback(() => {
    if (cancellingAppointmentId) return;
    setCancelTargetAppointment(null);
    setCancelDialogError(null);
  }, [cancellingAppointmentId]);

  useDialogAccessibility({
    isOpen: Boolean(cancelTargetAppointment),
    dialogRef: cancelDialogRef,
    initialFocusRef: keepAppointmentButtonRef,
    onClose: closeCancelDialog,
  });

  // Staff new appointment registration state
  const [showScheduleForm, setShowScheduleForm] = useState(false);
  const [patientName, setPatientName] = useState('');
  const [patientAge, setPatientAge] = useState('');
  const [patientGender, setPatientGender] = useState(PATIENT_GENDERS[0]);
  const [patientPhone, setPatientPhone] = useState('');
  const [patientCity, setPatientCity] = useState('Chilakaluripet');
  const [patientState, setPatientState] = useState('Andhra Pradesh');
  const [visitReason, setVisitReason] = useState(VISIT_REASONS[0]);
  const [bookingDate, setBookingDate] = useState(getLocalTodayIso());
  const [bookedSlots, setBookedSlots] = useState<number[]>([]);
  const [selectedSlot, setSelectedSlot] = useState('');
  const [notes, setNotes] = useState('');
  const [scheduling, setScheduling] = useState(false);
  const [scheduleMsg, setScheduleMsg] = useState<string | null>(null);
  const [scheduleErr, setScheduleErr] = useState<string | null>(null);

  const loadWorkspaceData = useCallback(async () => {
    setLoadingData(true);
    setActionError(null);
    try {
      const [scopedRes, allRes, patientsRes] = await Promise.all([
        fetchPortalAppointments(scope, selectedDate),
        fetchPortalAppointments('all'),
        fetchPortalPatients(),
      ]);
      setAppointments(scopedRes.appointments);
      setAllAppointmentsForBilling(allRes.appointments);
      setPatients(patientsRes.patients);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to refresh staff portal data.');
    } finally {
      setLoadingData(false);
    }
  }, [scope, selectedDate]);

  useEffect(() => {
    let active = true;
    void getPortalAuthStatus()
      .then((res) => {
        if (!active) return;
        if (!res.authenticated || !res.account) {
          onNavigate('staff-login');
          return;
        }
        if (res.role !== 'staff') {
          onNavigate('doctor-dashboard');
          return;
        }
        setAccount(res.account);
      })
      .catch(() => {
        if (active) onNavigate('staff-login');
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
      void loadWorkspaceData();
    }
  }, [account, loadWorkspaceData]);

  useEffect(() => {
    if (!showScheduleForm) return;
    let active = true;
    void fetchBookedSlotsForDate(bookingDate)
      .then((res) => {
        if (active) setBookedSlots(res ?? []);
      })
      .catch(() => {
        if (active) setBookedSlots([]);
      });
    return () => {
      active = false;
    };
  }, [bookingDate, showScheduleForm]);

  const availableSlotOptions = useMemo(() => {
    const groups = getSessionGroupsForDate(isDateSunday(bookingDate));
    const bookedSet = new Set(bookedSlots);
    return groups.flatMap((group) =>
      group.slots
        .filter((slot) => !bookedSet.has(slot.startMinutes))
        .map((slot) => ({
          label: `${group.title.replace(' Session', '')} · ${slot.rangeLabel}`,
          value: slot.rangeLabel,
        })),
    );
  }, [bookedSlots, bookingDate]);

  useEffect(() => {
    if (availableSlotOptions.length > 0 && !availableSlotOptions.some((s) => s.value === selectedSlot)) {
      setSelectedSlot(availableSlotOptions[0].value);
    }
  }, [availableSlotOptions, selectedSlot]);

  const handleScheduleAppointment = async (e: FormEvent) => {
    e.preventDefault();
    setScheduleErr(null);
    setScheduleMsg(null);
    setScheduling(true);
    try {
      const res = await createStaffPortalAppointment({
        patientName,
        patientAge,
        patientGender,
        patientPhone,
        patientCity,
        patientState,
        visitReason,
        visitDate: bookingDate,
        timeSlot: selectedSlot,
        notes: notes.trim() || undefined,
      });
      setScheduleMsg(
        `Scheduled ${res.appointment.patientName} on ${formatIsoToDisplay(
          res.appointment.visitDate,
        )} (${res.appointment.timeSlot}) · ID: ${res.appointment.id}.`,
      );
      setPatientName('');
      setPatientAge('');
      setPatientPhone('');
      setNotes('');
      await loadWorkspaceData();
    } catch (err) {
      setScheduleErr(err instanceof Error ? err.message : 'Unable to schedule appointment.');
    } finally {
      setScheduling(false);
    }
  };

  const handleCompleteAppointment = async (appointment: PortalAppointmentItem) => {
    if (busyAppointmentId) return;
    setActionError(null);
    setStatusFeedback(null);
    setBusyAppointmentId(appointment.id);
    try {
      await updateStaffPortalAppointmentStatus(appointment.id, 'completed');
      setStatusFeedback(
        `Marked appointment ${appointment.id} (${formatIsoToDisplay(appointment.visitDate)} · ${appointment.timeSlot}) as completed.`,
      );
      await loadWorkspaceData();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to update status.');
    } finally {
      setBusyAppointmentId(null);
    }
  };

  const handleRequestCancelAppointment = (appointment: PortalAppointmentItem) => {
    setActionError(null);
    setCancelDialogError(null);
    setCancelTargetAppointment(appointment);
  };

  const handleConfirmCancellation = async () => {
    if (!cancelTargetAppointment || cancellingAppointmentId) return;
    const target = cancelTargetAppointment;
    setCancelDialogError(null);
    setActionError(null);
    setStatusFeedback(null);
    setCancellingAppointmentId(target.id);
    try {
      await updateStaffPortalAppointmentStatus(target.id, 'cancelled');
      setCancelTargetAppointment(null);
      setStatusFeedback(
        `Cancelled appointment ${target.id} for ${formatIsoToDisplay(target.visitDate)} (${target.timeSlot}). The slot is now free.`,
      );
      await loadWorkspaceData();
    } catch (err) {
      setCancelDialogError(
        err instanceof Error ? err.message : 'Unable to cancel appointment. Please try again.',
      );
    } finally {
      setCancellingAppointmentId(null);
    }
  };

  const handleLogout = async () => {
    try {
      await logoutPortal();
      onNavigate('staff-login');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to log out safely.');
    }
  };

  if (authChecking || !account) {
    return (
      <div className="min-h-screen bg-surface flex items-center justify-center p-6 text-[14px] text-on-surface-variant">
        Verifying Staff Portal session...
      </div>
    );
  }

  const heroBannerClass = isDark
    ? 'surface-hero rim-hero text-hero-text'
    : 'bg-primary-container text-on-primary-container shadow-sm';

  const confirmedCount = appointments.filter((a) => a.status === 'confirmed').length;
  const completedCount = appointments.filter((a) => a.status === 'completed').length;

  return (
    <div className="min-h-screen bg-surface py-6 sm:py-8 px-4 sm:px-6">
      <div className="mx-auto max-w-[1240px] space-y-6">
        {/* Top Banner */}
        <header className={`rounded-[24px] p-5 sm:p-7 ${heroBannerClass}`}>
          <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
            <div className="flex items-center gap-3.5">
              <DoctorEmblem variant="dark" className="w-11 h-11 rounded-xl shrink-0" />
              <div>
                <p className="text-[11px] font-mono uppercase tracking-[0.16em] opacity-80">
                  {CLINIC_INFO.clinicName} · Staff Operations
                </p>
                <h1 className="font-serif text-[1.5rem] sm:text-[1.85rem] leading-tight">
                  Staff Portal Dashboard
                </h1>
                <p className="text-[12px] opacity-85 mt-0.5">
                  Signed in as <strong>{account.displayName}</strong> (@{account.username})
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => void loadWorkspaceData()}
                className="inline-flex items-center gap-1.5 min-h-11 rounded-full border border-white/25 bg-white/10 px-4 py-2 text-[12px] font-medium hover:bg-white/20 transition-colors cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                Refresh
              </button>
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="inline-flex items-center gap-1.5 min-h-11 rounded-full bg-black/25 border border-white/20 px-4 py-2 text-[12px] font-semibold hover:bg-black/35 transition-colors cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
                Sign Out
              </button>
            </div>
          </div>
        </header>

        {/* Sub-Navigation Tabs */}
        <nav aria-label="Staff Dashboard Sections" className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setActiveTab('appointments')}
            className={`inline-flex items-center gap-2 min-h-11 rounded-full px-5 py-2.5 text-[13px] font-semibold transition-colors cursor-pointer ${
              activeTab === 'appointments'
                ? 'bg-primary text-on-primary'
                : 'border border-outline bg-surface-container-lowest text-on-surface-variant hover:border-primary hover:bg-surface-variant hover:text-on-surface'
            }`}
          >
            <ClipboardList className="w-4 h-4" aria-hidden="true" />
            Appointments &amp; Scheduling
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('patients')}
            className={`inline-flex items-center gap-2 min-h-11 rounded-full px-5 py-2.5 text-[13px] font-semibold transition-colors cursor-pointer ${
              activeTab === 'patients'
                ? 'bg-primary text-on-primary'
                : 'border border-outline bg-surface-container-lowest text-on-surface-variant hover:border-primary hover:bg-surface-variant hover:text-on-surface'
            }`}
          >
            <Users className="w-4 h-4" aria-hidden="true" />
            Patient Records ({patients.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('payments')}
            className={`inline-flex items-center gap-2 min-h-11 rounded-full px-5 py-2.5 text-[13px] font-semibold transition-colors cursor-pointer ${
              activeTab === 'payments'
                ? 'bg-primary text-on-primary'
                : 'border border-outline bg-surface-container-lowest text-on-surface-variant hover:border-primary hover:bg-surface-variant hover:text-on-surface'
            }`}
          >
            <IndianRupee className="w-4 h-4" aria-hidden="true" />
            Payment Management &amp; Reports
          </button>
        </nav>

        {statusFeedback && (
          <div
            role="status"
            className="rounded-xl border border-status-confirmed-border bg-status-confirmed-bg px-4 py-3 text-[13px] text-status-confirmed-text flex items-start gap-2"
          >
            <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
            <span>{statusFeedback}</span>
          </div>
        )}

        {actionError && (
          <div
            role="alert"
            className="rounded-xl border border-error/30 bg-error-container px-4 py-3 text-[13px] text-error flex items-start gap-2"
          >
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
            <span>{actionError}</span>
          </div>
        )}

        {/* TAB 1: APPOINTMENTS & SCHEDULING */}
        {activeTab === 'appointments' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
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
                    {s === 'day' ? 'Selected Day' : s === 'upcoming' ? 'Upcoming' : 'All Records'}
                  </button>
                ))}
                {scope === 'day' && (
                  <input
                    type="date"
                    aria-label="Filter appointments by date"
                    value={selectedDate}
                    onChange={(e) => setSelectedDate(e.target.value)}
                    className="min-h-11 rounded-full border border-outline bg-surface-container-lowest px-4 py-1.5 text-[12px] text-on-surface"
                  />
                )}
              </div>

              <button
                type="button"
                onClick={() => setShowScheduleForm((v) => !v)}
                className="glass-sheen inline-flex items-center gap-2 min-h-11 rounded-full bg-primary px-5 py-2.5 text-[13px] font-semibold text-on-primary hover:bg-primary-hover transition-colors cursor-pointer"
              >
                <CalendarPlus className="w-4 h-4" aria-hidden="true" />
                {showScheduleForm ? 'Close Walk-in / New Booking' : 'Register & Schedule Patient'}
              </button>
            </div>

            {showScheduleForm && (
              <form
                onSubmit={handleScheduleAppointment}
                className="rounded-[20px] border border-border-panel bg-surface-container-lowest p-5 sm:p-6 space-y-4"
              >
                <h2 className="font-serif text-[1.25rem] text-on-surface">
                  Staff Walk-In / Reception Appointment Registration
                </h2>

                {scheduleErr && (
                  <p role="alert" className="rounded-xl border border-error/30 bg-error-container px-4 py-2.5 text-[13px] text-error">
                    {scheduleErr}
                  </p>
                )}
                {scheduleMsg && (
                  <p role="status" className="rounded-xl border border-status-confirmed-border bg-status-confirmed-bg px-4 py-2.5 text-[13px] text-status-confirmed-text">
                    {scheduleMsg}
                  </p>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
                  <div>
                    <label htmlFor="staff-walkin-name" className="block text-[11px] text-muted mb-1">Patient Name *</label>
                    <input
                      id="staff-walkin-name"
                      type="text"
                      required
                      value={patientName}
                      onChange={(e) => setPatientName(e.target.value)}
                      placeholder="Full name"
                      className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                    />
                  </div>
                  <div>
                    <label htmlFor="staff-walkin-phone" className="block text-[11px] text-muted mb-1">Mobile Number *</label>
                    <input
                      id="staff-walkin-phone"
                      type="tel"
                      required
                      value={patientPhone}
                      onChange={(e) => setPatientPhone(e.target.value)}
                      placeholder="10-digit mobile"
                      className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] font-mono text-on-surface"
                    />
                  </div>
                  <div>
                    <label htmlFor="staff-walkin-age" className="block text-[11px] text-muted mb-1">Age (yrs) *</label>
                    <input
                      id="staff-walkin-age"
                      type="text"
                      required
                      value={patientAge}
                      onChange={(e) => setPatientAge(e.target.value)}
                      placeholder="e.g. 34"
                      className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                    />
                  </div>
                  <div>
                    <label htmlFor="staff-walkin-gender" className="block text-[11px] text-muted mb-1">Gender *</label>
                    <select
                      id="staff-walkin-gender"
                      value={patientGender}
                      onChange={(e) => setPatientGender(e.target.value)}
                      className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                    >
                      {PATIENT_GENDERS.map((g) => (
                        <option key={g} value={g}>
                          {g}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="staff-walkin-city" className="block text-[11px] text-muted mb-1">Town / City *</label>
                    <input
                      id="staff-walkin-city"
                      type="text"
                      required
                      value={patientCity}
                      onChange={(e) => setPatientCity(e.target.value)}
                      className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                    />
                  </div>
                  <div>
                    <label htmlFor="staff-walkin-state" className="block text-[11px] text-muted mb-1">State *</label>
                    <select
                      id="staff-walkin-state"
                      value={patientState}
                      onChange={(e) => setPatientState(e.target.value)}
                      className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                    >
                      {INDIAN_STATES.map((st) => (
                        <option key={st} value={st}>
                          {st}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="staff-walkin-date" className="block text-[11px] text-muted mb-1">Visit Date *</label>
                    <input
                      id="staff-walkin-date"
                      type="date"
                      required
                      min={getLocalTodayIso()}
                      max={getMaxBookingDateIso()}
                      value={bookingDate}
                      onChange={(e) => setBookingDate(e.target.value)}
                      className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                    />
                  </div>
                  <div>
                    <label htmlFor="staff-walkin-slot" className="block text-[11px] text-muted mb-1">Open Slot *</label>
                    <select
                      id="staff-walkin-slot"
                      value={selectedSlot}
                      onChange={(e) => setSelectedSlot(e.target.value)}
                      required
                      className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                    >
                      {availableSlotOptions.length === 0 ? (
                        <option value="">No open slots remaining</option>
                      ) : (
                        availableSlotOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                  <div className="sm:col-span-2">
                    <label htmlFor="staff-walkin-reason" className="block text-[11px] text-muted mb-1">
                      Reason for Visit *
                    </label>
                    <select
                      id="staff-walkin-reason"
                      value={visitReason}
                      onChange={(e) => setVisitReason(e.target.value)}
                      className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                    >
                      {VISIT_REASONS.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="sm:col-span-2">
                    <label htmlFor="staff-walkin-notes" className="block text-[11px] text-muted mb-1">
                      Front Desk Notes (optional)
                    </label>
                    <input
                      id="staff-walkin-notes"
                      type="text"
                      value={notes}
                      onChange={(e) => setNotes(e.target.value)}
                      placeholder="Optional arrival notes"
                      className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3 py-2 text-[13px] text-on-surface"
                    />
                  </div>
                </div>

                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={scheduling || availableSlotOptions.length === 0}
                    className="glass-sheen min-h-11 rounded-full bg-primary px-6 py-2.5 text-[13px] font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-55 cursor-pointer"
                  >
                    {scheduling ? 'Scheduling...' : 'Confirm Appointment'}
                  </button>
                </div>
              </form>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="rounded-[16px] border border-border-panel bg-surface-container-lowest p-4">
                <p className="text-[11px] font-mono uppercase text-muted">Visible Records</p>
                <p className="mt-1 font-mono text-[1.4rem] text-on-surface">{appointments.length}</p>
              </div>
              <div className="rounded-[16px] border border-border-panel bg-surface-container-lowest p-4">
                <p className="text-[11px] font-mono uppercase text-muted">Confirmed</p>
                <p className="mt-1 font-mono text-[1.4rem] text-primary">{confirmedCount}</p>
              </div>
              <div className="rounded-[16px] border border-border-panel bg-surface-container-lowest p-4">
                <p className="text-[11px] font-mono uppercase text-muted">Completed</p>
                <p className="mt-1 font-mono text-[1.4rem] text-status-confirmed-text">
                  {completedCount}
                </p>
              </div>
              <div className="rounded-[16px] border border-border-panel bg-surface-container-lowest p-4">
                <p className="text-[11px] font-mono uppercase text-muted">Patients Registered</p>
                <p className="mt-1 font-mono text-[1.4rem] text-on-surface">{patients.length}</p>
              </div>
            </div>

            {loadingData ? (
              <p className="py-10 text-center text-[13px] text-on-surface-variant">
                Loading appointment schedule...
              </p>
            ) : appointments.length === 0 ? (
              <div className="rounded-[20px] border border-dashed border-border-avatar p-10 text-center text-[13px] text-on-surface-variant">
                No appointments found for this filter.
              </div>
            ) : (
              <div className="space-y-3">
                {appointments.map((item) => (
                  <article
                    key={item.id}
                    className="rounded-[18px] border border-border-panel bg-surface-container-lowest p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4"
                  >
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2 text-[12px]">
                        <span className="font-mono font-semibold text-primary">
                          {formatIsoToDisplay(item.visitDate)} · {item.timeSlot}
                        </span>
                        <span className="px-2 py-0.5 rounded-full text-[11px] font-mono uppercase border border-border-avatar text-on-surface">
                          {item.status}
                        </span>
                        <span className="font-mono text-[11px] text-muted">{item.id}</span>
                      </div>
                      <h3 className="text-[16px] font-semibold text-on-surface">
                        {item.patientName}{' '}
                        <span className="text-[12px] font-normal text-on-surface-variant">
                          ({item.patientAge} yrs · {item.patientGender})
                        </span>
                      </h3>
                      <p className="text-[13px] text-on-surface-variant">
                        <strong>Reason:</strong> {item.visitReason} ·{' '}
                        <span className="font-mono">{item.patientPhone}</span>
                      </p>
                      {item.billing && item.billing.establishedTotalBill !== null && (
                        <p className="text-[12px] font-mono text-muted">
                          Bill: {formatInr(item.billing.establishedTotalBill)} · Paid:{' '}
                          {formatInr(item.billing.totalNetCollected)} · Balance:{' '}
                          <strong className="text-on-surface">
                            {formatInr(item.billing.remainingOutstanding ?? 0)}
                          </strong>
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                      <a
                        href={`tel:+91${item.patientPhone}`}
                        className="inline-flex items-center gap-1.5 min-h-11 rounded-full border border-outline px-3.5 py-2 text-[12px] text-on-surface hover:border-primary"
                      >
                        <Phone className="w-3.5 h-3.5" aria-hidden="true" />
                        Call
                      </a>
                      <a
                        href={item.pdfDownloadUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 min-h-11 rounded-full border border-outline px-3.5 py-2 text-[12px] text-on-surface hover:border-primary"
                      >
                        <FileDown className="w-3.5 h-3.5" aria-hidden="true" />
                        PDF Slip
                      </a>
                      <button
                        type="button"
                        onClick={() => {
                          setPreselectedApptId(item.id);
                          setActiveTab('payments');
                        }}
                        className="inline-flex items-center gap-1.5 min-h-11 rounded-full bg-primary/15 border border-primary/50 px-3.5 py-2 text-[12px] font-semibold text-primary hover:bg-primary/25 cursor-pointer"
                      >
                        <IndianRupee className="w-3.5 h-3.5" aria-hidden="true" />
                        Collect Payment
                      </button>
                      {item.status !== 'completed' && (
                        <button
                          type="button"
                          disabled={busyAppointmentId === item.id || cancellingAppointmentId === item.id}
                          onClick={() => void handleCompleteAppointment(item)}
                          className="inline-flex items-center gap-1.5 min-h-11 rounded-full border border-status-confirmed-border px-3.5 py-2 text-[12px] text-status-confirmed-text hover:bg-status-confirmed-bg disabled:opacity-55 cursor-pointer"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                          {busyAppointmentId === item.id ? 'Updating...' : 'Complete'}
                        </button>
                      )}
                      {item.status !== 'cancelled' && (
                        <button
                          type="button"
                          disabled={busyAppointmentId === item.id || cancellingAppointmentId === item.id}
                          onClick={() => handleRequestCancelAppointment(item)}
                          className="sm:ml-1 inline-flex items-center gap-1.5 min-h-11 rounded-full border border-error px-3.5 py-2 text-[12px] font-medium text-error hover:bg-error-container disabled:opacity-55 cursor-pointer"
                        >
                          <XCircle className="w-3.5 h-3.5" aria-hidden="true" />
                          Cancel
                        </button>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 2: PATIENT RECORDS & BALANCES */}
        {activeTab === 'patients' && (
          <section
            aria-label="Patient Records and Billing Balances"
            className="rounded-[20px] border border-border-panel bg-surface-container-lowest p-5 sm:p-6 space-y-4"
          >
            <h2 className="font-serif text-[1.35rem] text-on-surface">
              Registered Patient Register &amp; Ledger Balances
            </h2>
            {patients.length === 0 ? (
              <p className="text-[13px] text-on-surface-variant py-6">No patient records recorded yet.</p>
            ) : (
              <div className="overflow-x-auto -mx-2 px-2">
                <table className="w-full min-w-[700px] text-left border-collapse text-[13px]">
                  <thead>
                    <tr className="border-b border-border-avatar text-[11px] font-mono uppercase text-muted">
                      <th className="py-2.5 pr-3">Patient</th>
                      <th className="py-2.5 px-3">Mobile</th>
                      <th className="py-2.5 px-3">Location</th>
                      <th className="py-2.5 px-3">Visits</th>
                      <th className="py-2.5 px-3">Latest Visit</th>
                      <th className="py-2.5 px-3">Billed</th>
                      <th className="py-2.5 px-3">Paid</th>
                      <th className="py-2.5 pl-3 text-right">Outstanding</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle">
                    {patients.map((pt) => (
                      <tr key={pt.patientPhone}>
                        <td className="py-3 pr-3 font-medium text-on-surface">
                          {pt.patientName}
                          <div className="text-[11px] text-muted">
                            {[pt.patientAge ? `${pt.patientAge} yrs` : '', pt.patientGender]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        </td>
                        <td className="py-3 px-3 font-mono text-on-surface">{pt.patientPhone}</td>
                        <td className="py-3 px-3 text-on-surface-variant">
                          {[pt.patientCity, pt.patientState].filter(Boolean).join(', ') || '—'}
                        </td>
                        <td className="py-3 px-3 font-mono text-on-surface">{pt.visitCount}</td>
                        <td className="py-3 px-3 text-on-surface-variant">
                          {formatIsoToDisplay(pt.latestVisitDate)}
                        </td>
                        <td className="py-3 px-3 font-mono text-on-surface">
                          {formatInr(pt.totalBilled)}
                        </td>
                        <td className="py-3 px-3 font-mono text-status-confirmed-text">
                          {formatInr(pt.totalPaid)}
                        </td>
                        <td className="py-3 pl-3 text-right font-mono font-semibold text-on-surface">
                          {formatInr(pt.outstandingBalance)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {/* TAB 3: PAYMENT MANAGEMENT */}
        {activeTab === 'payments' && (
          <PaymentManagementPanel
            account={account}
            appointments={allAppointmentsForBilling}
            preselectedAppointmentId={preselectedApptId}
            onClearPreselectedAppointment={() => setPreselectedApptId(undefined)}
            onDataChanged={() => void loadWorkspaceData()}
          />
        )}

        {/* AUD-05: Destructive Appointment Cancellation Confirmation Dialog */}
        {cancelTargetAppointment && (
          <div
            role="presentation"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) closeCancelDialog();
            }}
            className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          >
            <div
              ref={cancelDialogRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby="staff-cancel-dialog-title"
              aria-describedby="staff-cancel-dialog-desc"
              tabIndex={-1}
              className="w-full max-w-[480px] rounded-[24px] border border-outline bg-surface-container-lowest p-6 shadow-2xl space-y-4 outline-none"
            >
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-full bg-error-container border border-error/40 flex items-center justify-center text-error shrink-0">
                  <AlertTriangle className="w-5 h-5" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <h2
                    id="staff-cancel-dialog-title"
                    className="font-serif text-[1.25rem] text-on-surface leading-snug"
                  >
                    Confirm appointment cancellation
                  </h2>
                  <p id="staff-cancel-dialog-desc" className="text-[13px] text-on-surface-variant mt-1">
                    Cancelling this appointment updates its status to cancelled and frees the time
                    slot for other patients.
                  </p>
                </div>
              </div>

              <div className="rounded-xl border border-border-panel bg-surface-container-low p-3.5 text-[13px] space-y-1">
                <p className="text-on-surface">
                  <strong>Patient:</strong> {cancelTargetAppointment.patientName}
                </p>
                <p className="text-on-surface-variant font-mono text-[12px]">
                  ID: {cancelTargetAppointment.id} ·{' '}
                  {formatIsoToDisplay(cancelTargetAppointment.visitDate)} ·{' '}
                  {cancelTargetAppointment.timeSlot}
                </p>
                <p className="text-on-surface-variant text-[12px]">
                  <strong>Reason:</strong> {cancelTargetAppointment.visitReason}
                </p>
              </div>

              {cancelDialogError && (
                <div
                  role="alert"
                  className="rounded-xl border border-error/40 bg-error-container px-3.5 py-2.5 text-[12px] text-error flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                  <span>{cancelDialogError}</span>
                </div>
              )}

              <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-3 pt-1">
                <button
                  ref={keepAppointmentButtonRef}
                  type="button"
                  onClick={closeCancelDialog}
                  disabled={Boolean(cancellingAppointmentId)}
                  className="min-h-11 px-5 py-2.5 rounded-full border border-outline bg-surface-container-lowest text-[13px] font-medium text-on-surface hover:border-primary hover:text-primary disabled:opacity-55 cursor-pointer"
                >
                  Keep appointment
                </button>
                <button
                  type="button"
                  onClick={() => void handleConfirmCancellation()}
                  disabled={Boolean(cancellingAppointmentId)}
                  className="min-h-11 px-5 py-2.5 rounded-full bg-error text-[13px] font-semibold text-on-error hover:opacity-90 disabled:opacity-60 cursor-pointer"
                >
                  {cancellingAppointmentId ? 'Cancelling...' : 'Confirm cancellation'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
