import { useEffect, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowRight,
  ClipboardList,
  Eye,
  EyeOff,
  Lock,
  ShieldCheck,
  Stethoscope,
  UserCheck,
} from 'lucide-react';
import { CLINIC_IMAGES, CLINIC_INFO, type PageRoute } from '../../data/clinic';
import { useTheme } from '../../context/ThemeContext';
import { DoctorEmblem } from '../DoctorEmblem';
import {
  getPortalAuthStatus,
  loginPortalRole,
  PortalApiError,
  setupDevPortalAccount,
  verifyPortalMfa,
  type PortalAuthStatus,
  type PortalRole,
} from '../../utils/portalApi';

interface PortalNavProps {
  onNavigate: (route: PageRoute) => void;
}

export function PortalSelectionPage({ onNavigate }: PortalNavProps) {
  const { isDark } = useTheme();
  const [status, setStatus] = useState<PortalAuthStatus | null>(null);

  useEffect(() => {
    let active = true;
    void getPortalAuthStatus()
      .then((res) => {
        if (active) setStatus(res);
      })
      .catch(() => {
        // Non-blocking
      });
    return () => {
      active = false;
    };
  }, []);

  const heroClass = isDark
    ? 'surface-hero rim-hero text-hero-text'
    : 'bg-primary-container text-on-primary-container shadow-sm';

  return (
    <div className="min-h-screen bg-surface">
      <section className={`mx-auto max-w-[1180px] px-4 sm:px-6 pt-6 sm:pt-8`}>
        <div className={`rounded-[24px] p-6 sm:p-10 ${heroClass}`}>
          <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-6">
            <div className="space-y-3 max-w-2xl">
              <div className="inline-flex items-center gap-2 rounded-full bg-white/10 px-3 py-1 text-[11px] font-mono uppercase tracking-[0.18em]">
                <Lock className="w-3.5 h-3.5" aria-hidden="true" />
                Authorized Clinic Access Only
              </div>
              <h1 className="font-serif text-[clamp(1.8rem,4vw,2.75rem)] leading-[1.08] tracking-[-0.02em]">
                Krishna Dental Clinic — Staff &amp; Doctor Portals
              </h1>
              <p className="text-[14px] sm:text-[15px] opacity-90 leading-relaxed">
                Separate role-authenticated workspaces for reception operations, clinical notes, and
                payment recording. No patient or financial records are exposed on public pages.
              </p>
            </div>

            <button
              type="button"
              onClick={() => onNavigate('home')}
              className="glass-sheen self-start md:self-center min-h-11 px-5 py-2.5 rounded-full border border-white/25 bg-white/10 text-[13px] font-semibold hover:bg-white/20 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            >
              Return to Public Website
            </button>
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-[1180px] px-4 sm:px-6 py-8 sm:py-12">
        {status?.authenticated && status.account && (
          <div className="mb-6 rounded-[18px] border border-status-confirmed-border bg-status-confirmed-bg px-5 py-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="flex items-center gap-3 text-[13px] text-on-surface">
              <UserCheck className="w-5 h-5 text-status-confirmed-text shrink-0" aria-hidden="true" />
              <span>
                Currently signed in as <strong>{status.account.displayName}</strong> (
                <span className="capitalize">{status.account.role}</span> Portal).
              </span>
            </div>
            <button
              type="button"
              onClick={() =>
                onNavigate(
                  status.role === 'doctor'
                    ? 'doctor-dashboard'
                    : status.role === 'admin'
                      ? 'admin-dashboard'
                      : 'staff-dashboard',
                )
              }
              className="glass-sheen inline-flex items-center min-h-11 gap-2 rounded-full bg-primary px-4 py-2 text-[12px] font-semibold text-on-primary hover:bg-primary-hover transition-colors cursor-pointer"
            >
              Open Active Dashboard
              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
          {/* Staff Portal Card */}
          <article className="rounded-[22px] border border-border-panel bg-surface-container-lowest p-6 sm:p-8 flex flex-col justify-between gap-6 shadow-sm">
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div className="w-12 h-12 rounded-2xl bg-primary/12 border border-primary/25 flex items-center justify-center text-primary">
                  <ClipboardList className="w-6 h-6" aria-hidden="true" />
                </div>
                <span className="text-[11px] font-mono uppercase tracking-[0.14em] text-muted">
                  Front Desk &amp; Billing
                </span>
              </div>

              <div>
                <h2 className="font-serif text-[1.6rem] text-on-surface leading-tight">Staff Portal</h2>
                <p className="mt-2 text-[14px] text-on-surface-variant leading-relaxed">
                  Appointment scheduling, cancellations, patient register summaries, Cash / UPI / Card
                  payment collection, receipt printing, and operational billing reports.
                </p>
              </div>

              <ul className="space-y-1.5 text-[13px] text-on-surface-variant">
                <li>• Book, complete, or cancel patient appointments</li>
                <li>• Record full, partial, or pending Cash / UPI / Card payments</li>
                <li>• Print unique numbered receipts and filter payment history</li>
              </ul>
            </div>

            <div className="pt-2 flex flex-wrap items-center justify-between gap-3 border-t border-border-panel">
              <span className="text-[12px] font-mono text-muted">/staff/login</span>
              <button
                type="button"
                onClick={() => onNavigate('staff-login')}
                className="glass-sheen inline-flex items-center gap-2 min-h-11 rounded-full bg-primary px-6 py-2.5 text-[13px] font-semibold text-on-primary hover:bg-primary-hover transition-colors"
              >
                Staff Login
                <ArrowRight className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </article>

          {/* Doctor Portal Card */}
          <article className="rounded-[22px] border border-border-panel bg-surface-container-lowest p-6 sm:p-8 flex flex-col justify-between gap-6 shadow-sm">
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div className="w-12 h-12 rounded-2xl bg-primary/12 border border-primary/25 flex items-center justify-center text-primary">
                  <Stethoscope className="w-6 h-6" aria-hidden="true" />
                </div>
                <span className="text-[11px] font-mono uppercase tracking-[0.14em] text-muted">
                  Clinical &amp; Overview
                </span>
              </div>

              <div>
                <h2 className="font-serif text-[1.6rem] text-on-surface leading-tight">Doctor Portal</h2>
                <p className="mt-2 text-[14px] text-on-surface-variant leading-relaxed">
                  Daily patient schedule for <strong>{CLINIC_INFO.doctorFull}</strong>,
                  doctor-authorized consultation records, payment history, and daily / date-range
                  collection summaries.
                </p>
              </div>

              <ul className="space-y-1.5 text-[13px] text-on-surface-variant">
                <li>• View daily appointments and doctor-only clinical notes</li>
                <li>• Inspect Cash, UPI, Card, and outstanding balance summaries</li>
                <li>• Read-only billing protection unless write access is assigned</li>
              </ul>
            </div>

            <div className="pt-2 flex flex-wrap items-center justify-between gap-3 border-t border-border-panel">
              <span className="text-[12px] font-mono text-muted">/doctor/login</span>
              <button
                type="button"
                onClick={() => onNavigate('doctor-login')}
                className="glass-sheen inline-flex items-center gap-2 min-h-11 rounded-full border border-primary/40 bg-primary/12 px-6 py-2.5 text-[13px] font-semibold text-primary hover:bg-primary/20 transition-colors"
              >
                Doctor Login
                <ArrowRight className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </article>

          <article className="rounded-[22px] border border-border-panel bg-surface-container-lowest p-6 sm:p-8 flex flex-col justify-between gap-6 shadow-sm">
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div className="w-12 h-12 rounded-2xl bg-primary/12 border border-primary/25 flex items-center justify-center text-primary">
                  <ShieldCheck className="w-6 h-6" aria-hidden="true" />
                </div>
                <span className="text-[11px] font-mono uppercase tracking-[0.14em] text-muted">
                  Access &amp; Audit
                </span>
              </div>
              <div>
                <h2 className="font-serif text-[1.6rem] text-on-surface leading-tight">Admin Portal</h2>
                <p className="mt-2 text-[14px] text-on-surface-variant leading-relaxed">
                  Manage staff and doctor accounts, permissions, and appointment status history.
                  Clinical notes remain doctor-only.
                </p>
              </div>
            </div>
            <div className="pt-2 flex flex-wrap items-center justify-between gap-3 border-t border-border-panel">
              <span className="text-[12px] font-mono text-muted">/admin/login</span>
              <button
                type="button"
                onClick={() => onNavigate('admin-login')}
                className="glass-sheen inline-flex items-center gap-2 min-h-11 rounded-full bg-primary px-6 py-2.5 text-[13px] font-semibold text-on-primary hover:bg-primary-hover transition-colors"
              >
                Admin Login
                <ArrowRight className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </article>
        </div>

        <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-[16px] border border-border-panel bg-surface-container-low px-5 py-3.5 text-[13px] text-on-surface-variant">
          <span>Looking for the legacy quick passcode desk view?</span>
          <button
            type="button"
            onClick={() => onNavigate('desk')}
            className="min-h-11 px-3 inline-flex items-center rounded-lg text-primary font-semibold hover:underline"
          >
            Open Clinic Desk (/desk)
          </button>
        </div>
      </section>
    </div>
  );
}

interface RoleLoginShellProps {
  role: PortalRole;
  onNavigate: (route: PageRoute, reason?: string) => void;
}

function RoleLoginShell({ role, onNavigate }: RoleLoginShellProps) {
  const { isDark } = useTheme();
  const isDoctor = role === 'doctor';
  const isAdmin = role === 'admin';
  const roleLabel = isDoctor ? 'Doctor' : isAdmin ? 'Admin' : 'Staff';
  const targetDashboard: PageRoute = isDoctor
    ? 'doctor-dashboard'
    : isAdmin
      ? 'admin-dashboard'
      : 'staff-dashboard';
  const alternateLogin: PageRoute = isAdmin ? 'portal-select' : isDoctor ? 'staff-login' : 'doctor-login';

  const [authStatus, setAuthStatus] = useState<PortalAuthStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // Local dev first-time account claiming fields
  const [devUsername, setDevUsername] = useState(isDoctor ? 'dr.saravan' : 'clinic.staff');
  const [devEmail, setDevEmail] = useState('');
  const [devDisplayName, setDevDisplayName] = useState(
    isDoctor ? CLINIC_INFO.doctorFull : 'Front Desk Staff',
  );
  const [devPassword, setDevPassword] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [wrongPortalHint, setWrongPortalHint] = useState(false);
  const [mfaRequired, setMfaRequired] = useState(false);
  const [mfaCode, setMfaCode] = useState('');

  useEffect(() => {
    let active = true;
    setLoadingStatus(true);
    void getPortalAuthStatus()
      .then((res) => {
        if (!active) return;
        setAuthStatus(res);
        if (res.authenticated && res.role === role) {
          onNavigate(targetDashboard);
        }
      })
      .catch(() => {
        if (active) setErrorMsg('Unable to reach the authentication server.');
      })
      .finally(() => {
        if (active) setLoadingStatus(false);
      });
    return () => {
      active = false;
    };
  }, [onNavigate, role, targetDashboard]);

  const reportedSetupMode = authStatus
    ? isDoctor
      ? authStatus.doctorMode
      : isAdmin
        ? authStatus.adminMode
        : authStatus.staffMode
    : 'configured';
  const roleSetupMode = isAdmin && reportedSetupMode === 'unclaimed' ? 'locked' : reportedSetupMode;

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setWrongPortalHint(false);

    if (!identifier.trim() || !password) {
      setErrorMsg('Please enter both your username/email and password.');
      return;
    }

    setSubmitting(true);
    try {
      const loginResult = await loginPortalRole(role, identifier.trim(), password);
      if ('mfaRequired' in loginResult && loginResult.mfaRequired) {
        setMfaRequired(true);
        setMfaCode('');
        return;
      }
      onNavigate(targetDashboard);
    } catch (err) {
      if (err instanceof PortalApiError) {
        setErrorMsg(err.message);
        if (err.code === 'WRONG_PORTAL') {
          setWrongPortalHint(true);
        }
      } else {
        setErrorMsg('Unable to verify credentials. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleMfaSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (!mfaCode.trim()) {
      setErrorMsg('Enter your 6-digit authenticator code or a recovery code.');
      return;
    }

    setSubmitting(true);
    try {
      await verifyPortalMfa(mfaCode.trim());
      onNavigate(targetDashboard);
    } catch (err) {
      if (err instanceof PortalApiError) {
        setErrorMsg(err.message);
      } else {
        setErrorMsg('Unable to verify MFA code. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleDevSetup = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (devUsername.trim().length < 3) {
      setErrorMsg('Username must be at least 3 characters.');
      return;
    }
    if (devPassword.length < 8) {
      setErrorMsg('Choose a strong password of at least 8 characters.');
      return;
    }

    setSubmitting(true);
    try {
      await setupDevPortalAccount({
        role,
        username: devUsername.trim(),
        email: devEmail.trim() || undefined,
        displayName: devDisplayName.trim() || undefined,
        password: devPassword,
      });
      onNavigate(targetDashboard);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to create initial local account.');
    } finally {
      setSubmitting(false);
    }
  };

  const bannerClass = isDark
    ? 'surface-hero rim-hero text-hero-text'
    : 'bg-primary-container text-on-primary-container shadow-sm';

  return (
    <div className="min-h-screen bg-surface py-8 sm:py-12 px-4 sm:px-6">
      <div className="mx-auto max-w-[980px] space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => onNavigate('portal-select')}
            className="min-h-11 px-2 inline-flex items-center rounded-lg text-[13px] font-medium text-primary hover:underline"
          >
            ← Back to Portal Selection
          </button>
          {!isAdmin && (
            <button
              type="button"
              onClick={() => onNavigate(alternateLogin)}
              className="min-h-11 px-2 inline-flex items-center rounded-lg text-[13px] font-medium text-on-surface-variant hover:text-on-surface"
            >
              {`Switch to ${isDoctor ? 'Staff' : 'Doctor'} Login →`}
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
          {/* Left Identity Column */}
          <div className={`lg:col-span-5 rounded-[24px] p-6 sm:p-8 flex flex-col justify-between gap-6 ${bannerClass}`}>
            <div className="space-y-4">
              <div className="flex items-center gap-3">
                <DoctorEmblem variant="dark" className="w-11 h-11 rounded-xl shrink-0" />
                <div>
                  <p className="text-[11px] font-mono uppercase tracking-[0.16em] opacity-80">
                    {CLINIC_INFO.clinicName}
                  </p>
                  <p className="text-[13px] font-semibold">
                    {isDoctor ? 'Doctor Clinical Portal' : isAdmin ? 'Administrator Portal' : 'Staff Operations Portal'}
                  </p>
                </div>
              </div>

              {isDoctor ? (
                <div className="space-y-4 pt-2">
                  <div className="flex items-center gap-4">
                    <img
                      src={CLINIC_IMAGES.doctorPortrait}
                      alt={CLINIC_INFO.doctorFull}
                      className="w-16 h-16 rounded-2xl object-cover object-top border border-white/25 bg-black/20 shrink-0"
                    />
                    <div>
                      <h1 className="font-serif text-[1.45rem] leading-tight">
                        {CLINIC_INFO.doctorFull}
                      </h1>
                      <p className="text-[12px] opacity-85 mt-1">{CLINIC_INFO.doctorRole}</p>
                    </div>
                  </div>
                  <p className="text-[13px] opacity-90 leading-relaxed">
                    Authorized clinical access to daily consultations, clinical assessment notes,
                    patient histories, and real-time Cash, UPI, and Card collection summaries.
                  </p>
                </div>
              ) : isAdmin ? (
                <div className="space-y-3 pt-2">
                  <h1 className="font-serif text-[1.65rem] leading-tight">Clinic Access Administration</h1>
                  <p className="text-[13px] opacity-90 leading-relaxed">
                    Manage staff and doctor accounts and review appointment status history. Clinical records remain doctor-only.
                  </p>
                </div>
              ) : (
                <div className="space-y-3 pt-2">
                  <h1 className="font-serif text-[1.65rem] leading-tight">
                    Front Desk &amp; Payment Operations
                  </h1>
                  <p className="text-[13px] opacity-90 leading-relaxed">
                    Manage patient appointments, chair-side scheduling, receipts, and payment
                    collection across Cash, UPI, and Card modes.
                  </p>
                </div>
              )}
            </div>

            <div className="rounded-2xl bg-black/15 border border-white/15 p-4 text-[12px] space-y-1.5">
              <div className="flex items-center gap-2 font-semibold">
                <ShieldCheck className="w-4 h-4 shrink-0" aria-hidden="true" />
                Strict Role Isolation
              </div>
              <p className="opacity-85 leading-relaxed">
                {isDoctor
                  ? 'Doctor sessions expire automatically after 12 hours and require separate doctor credentials.'
                  : isAdmin
                    ? 'Administrator sessions expire automatically after 12 hours. Clinical notes remain doctor-restricted.'
                    : 'Staff sessions expire automatically after 12 hours. Clinical consultation notes remain doctor-restricted.'}
              </p>
            </div>
          </div>

          {/* Right Form Column */}
          <div className="lg:col-span-7 rounded-[24px] border border-border-panel bg-surface-container-lowest p-6 sm:p-8 shadow-sm">
            {loadingStatus ? (
              <div className="py-12 text-center text-[14px] text-on-surface-variant">
                Checking portal session status...
              </div>
            ) : roleSetupMode === 'locked' ? (
              <div className="space-y-4">
                <div className="flex items-center gap-2.5 text-error">
                  <AlertCircle className="w-5 h-5 shrink-0" aria-hidden="true" />
                  <h2 className="font-serif text-[1.35rem] text-on-surface">
                    Portal Credentials Not Configured
                  </h2>
                </div>
                <p className="text-[14px] text-on-surface-variant leading-relaxed">
                  {roleLabel} Portal login is locked until{' '}
                  <code className="font-mono text-[12px] bg-surface px-1.5 py-0.5 rounded">
                    {isDoctor
                      ? 'DOCTOR_PORTAL_USERNAME / DOCTOR_PORTAL_PASSWORD'
                      : isAdmin
                        ? 'ADMIN_PORTAL_USERNAME / ADMIN_PORTAL_PASSWORD'
                        : 'STAFF_PORTAL_USERNAME / STAFF_PORTAL_PASSWORD'}
                  </code>{' '}
                  are configured in the server environment. Public self-registration is disabled.
                </p>
              </div>
            ) : roleSetupMode === 'unclaimed' ? (
              <form onSubmit={handleDevSetup} className="space-y-4">
                <div>
                  <span className="inline-block text-[11px] font-mono uppercase tracking-[0.14em] text-primary">
                    Local Development Setup
                  </span>
                  <h2 className="font-serif text-[1.45rem] text-on-surface mt-1">
                    Initialize {roleLabel} Portal Account
                  </h2>
                  <p className="text-[13px] text-on-surface-variant mt-1">
                    One-time setup for local testing (disabled in production). Self-registration is
                    closed once claimed.
                  </p>
                </div>

                {errorMsg && (
                  <div
                    role="alert"
                    className="rounded-xl border border-error/30 bg-error-container px-4 py-3 text-[13px] text-error flex items-start gap-2.5"
                  >
                    <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                    <span>{errorMsg}</span>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label
                      htmlFor="dev-username"
                      className="block text-[12px] font-medium text-on-surface-variant mb-1.5"
                    >
                      Username *
                    </label>
                    <input
                      id="dev-username"
                      type="text"
                      value={devUsername}
                      onChange={(e) => setDevUsername(e.target.value)}
                      required
                      className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3.5 py-2.5 text-[14px] text-on-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="dev-email"
                      className="block text-[12px] font-medium text-on-surface-variant mb-1.5"
                    >
                      Email (optional)
                    </label>
                    <input
                      id="dev-email"
                      type="email"
                      value={devEmail}
                      onChange={(e) => setDevEmail(e.target.value)}
                      placeholder={isDoctor ? 'doctor@clinic.local' : isAdmin ? 'admin@clinic.local' : 'staff@clinic.local'}
                      className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3.5 py-2.5 text-[14px] text-on-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="dev-display-name"
                    className="block text-[12px] font-medium text-on-surface-variant mb-1.5"
                  >
                    Display Name
                  </label>
                  <input
                    id="dev-display-name"
                    type="text"
                    value={devDisplayName}
                    onChange={(e) => setDevDisplayName(e.target.value)}
                    className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3.5 py-2.5 text-[14px] text-on-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary"
                  />
                </div>

                <div>
                  <label
                    htmlFor="dev-password"
                    className="block text-[12px] font-medium text-on-surface-variant mb-1.5"
                  >
                    Password (min 8 characters) *
                  </label>
                  <div className="relative">
                    <input
                      id="dev-password"
                      type={showPassword ? 'text' : 'password'}
                      value={devPassword}
                      onChange={(e) => setDevPassword(e.target.value)}
                      required
                      minLength={8}
                      className="min-h-11 w-full rounded-xl border border-outline bg-surface pl-3.5 pr-12 py-2.5 text-[14px] text-on-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-0.5 top-1/2 -translate-y-1/2 w-11 h-11 inline-flex items-center justify-center rounded-lg text-on-surface-variant hover:text-on-surface"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={submitting}
                  className="glass-sheen min-h-11 w-full rounded-full bg-primary py-3 text-[14px] font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-60 transition-colors"
                >
                  {submitting ? 'Creating Local Account...' : `Save & Enter ${roleLabel} Portal`}
                </button>
              </form>
            ) : mfaRequired ? (
              <form onSubmit={handleMfaSubmit} className="space-y-5">
                <div>
                  <span className="inline-block text-[11px] font-mono uppercase tracking-[0.14em] text-primary">
                    Two-Factor Verification
                  </span>
                  <h2 className="font-serif text-[1.5rem] text-on-surface mt-1">
                    Enter Authenticator Code
                  </h2>
                  <p className="text-[13px] text-on-surface-variant mt-1">
                    Enter the 6-digit TOTP code from your authenticator app or a single-use recovery code.
                  </p>
                </div>

                {errorMsg && (
                  <div
                    role="alert"
                    className="rounded-xl border border-error/30 bg-error-container px-4 py-3 text-[13px] text-error flex items-start gap-2.5"
                  >
                    <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                    <span>{errorMsg}</span>
                  </div>
                )}

                <div>
                  <label
                    htmlFor={`portal-mfa-code-${role}`}
                    className="block text-[12px] font-medium text-on-surface-variant mb-1.5"
                  >
                    6-Digit Code or Recovery Code
                  </label>
                  <input
                    id={`portal-mfa-code-${role}`}
                    type="text"
                    inputMode="text"
                    autoComplete="one-time-code"
                    value={mfaCode}
                    onChange={(e) => setMfaCode(e.target.value)}
                    placeholder="123456 or ABCD-EFGH"
                    required
                    className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3.5 py-2.5 font-mono text-[15px] tracking-wider text-on-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary"
                  />
                </div>

                <div className="flex flex-col sm:flex-row gap-3">
                  <button
                    type="submit"
                    disabled={submitting}
                    className="glass-sheen min-h-11 flex-1 inline-flex items-center justify-center gap-2 rounded-full bg-primary py-3 px-5 text-[14px] font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-60 transition-colors"
                  >
                    <ShieldCheck className="w-4 h-4" aria-hidden="true" />
                    {submitting ? 'Verifying Code...' : 'Verify & Enter Portal'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMfaRequired(false);
                      setMfaCode('');
                      setErrorMsg(null);
                    }}
                    className="min-h-11 rounded-full border border-border-panel px-5 py-2.5 text-[13px] font-medium text-on-surface hover:bg-surface-container transition-colors"
                  >
                    Back
                  </button>
                </div>
              </form>
            ) : (
              <form onSubmit={handleLogin} className="space-y-5">
                <div>
                  <span className="inline-block text-[11px] font-mono uppercase tracking-[0.14em] text-primary">
                    {roleLabel} Sign-In
                  </span>
                  <h2 className="font-serif text-[1.5rem] text-on-surface mt-1">
                    Sign in to {roleLabel} Portal
                  </h2>
                  <p className="text-[13px] text-on-surface-variant mt-1">
                    Enter your authorized {roleLabel.toLowerCase()} username or email and
                    password.
                  </p>
                </div>

                {authStatus?.authenticated && authStatus.account && authStatus.role !== role && (
                  <div className="rounded-xl border border-primary/30 bg-primary/10 px-4 py-3 text-[13px] text-on-surface flex flex-wrap items-center justify-between gap-2">
                    <span>
                      Signed in as <strong>{authStatus.account.displayName}</strong> (
                      {authStatus.role}). Signing in here replaces that session.
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        onNavigate(
                          authStatus.role === 'doctor'
                            ? 'doctor-dashboard'
                            : authStatus.role === 'admin'
                              ? 'admin-dashboard'
                              : 'staff-dashboard',
                        )
                      }
                      className="min-h-11 px-2 inline-flex items-center text-primary font-semibold hover:underline"
                    >
                      Go to {authStatus.role === 'doctor' ? 'Doctor' : authStatus.role === 'admin' ? 'Admin' : 'Staff'} Dashboard
                    </button>
                  </div>
                )}

                {errorMsg && (
                  <div
                    role="alert"
                    className="rounded-xl border border-error/30 bg-error-container px-4 py-3 text-[13px] text-error space-y-2"
                  >
                    <div className="flex items-start gap-2.5">
                      <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                      <span>{errorMsg}</span>
                    </div>
                    {wrongPortalHint && (
                      <button
                        type="button"
                        onClick={() => onNavigate(alternateLogin)}
                        className="min-h-11 px-2 inline-flex items-center gap-1.5 text-[12px] font-semibold underline"
                      >
                        Go to {isAdmin ? 'Portal Selection' : isDoctor ? 'Staff Login' : 'Doctor Login'}
                        <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                )}

                <div>
                  <label
                    htmlFor={`portal-identifier-${role}`}
                    className="block text-[12px] font-medium text-on-surface-variant mb-1.5"
                  >
                    Username or Email
                  </label>
                  <input
                    id={`portal-identifier-${role}`}
                    type="text"
                    autoComplete="username"
                    value={identifier}
                    onChange={(e) => setIdentifier(e.target.value)}
                    placeholder={`${roleLabel.toLowerCase()} username or email`}
                    required
                    className="min-h-11 w-full rounded-xl border border-outline bg-surface px-3.5 py-2.5 text-[14px] text-on-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary"
                  />
                </div>

                <div>
                  <label
                    htmlFor={`portal-password-${role}`}
                    className="block text-[12px] font-medium text-on-surface-variant mb-1.5"
                  >
                    Password
                  </label>
                  <div className="relative">
                    <input
                      id={`portal-password-${role}`}
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Enter your password"
                      required
                      className="min-h-11 w-full rounded-xl border border-outline bg-surface pl-3.5 pr-12 py-2.5 text-[14px] text-on-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-0.5 top-1/2 -translate-y-1/2 w-11 h-11 inline-flex items-center justify-center rounded-lg text-on-surface-variant hover:text-on-surface"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={submitting}
                  className="glass-sheen min-h-11 w-full inline-flex items-center justify-center gap-2 rounded-full bg-primary py-3 text-[14px] font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-60 transition-colors"
                >
                  <Lock className="w-4 h-4" aria-hidden="true" />
                  {submitting
                    ? 'Verifying Credentials...'
                    : `Sign In to ${roleLabel} Portal`}
                </button>
              </form>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function StaffLoginPage({ onNavigate }: PortalNavProps) {
  return <RoleLoginShell role="staff" onNavigate={onNavigate} />;
}

export function DoctorLoginPage({ onNavigate }: PortalNavProps) {
  return <RoleLoginShell role="doctor" onNavigate={onNavigate} />;
}

export function AdminLoginPage({ onNavigate }: PortalNavProps) {
  return <RoleLoginShell role="admin" onNavigate={onNavigate} />;
}
