import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AlertCircle, ClipboardList, LogOut, Plus, RefreshCw, ShieldCheck, UserRoundCog } from 'lucide-react';
import type { PageRoute } from '../../data/clinic';
import {
  confirmPortalMfa,
  createAdminManagedAccount,
  disablePortalMfa,
  fetchAdminAccounts,
  fetchAdminAppointmentAudit,
  getPortalAuthStatus,
  logoutPortal,
  resetAdminAccountMfa,
  setAdminManagedAccountActive,
  setupPortalMfa,
  updateAdminManagedAccountPermissions,
  type AppointmentAuditEntry,
  type PortalAccount,
} from '../../utils/portalApi';

interface AdminDashboardPageProps {
  onNavigate: (route: PageRoute, reason?: string) => void;
}

type ManagedPermissionKey = 'canRecordPayments' | 'canEditPayments' | 'canRefundPayments' | 'canManageAppointments';
const permissionLabels: Array<{ key: ManagedPermissionKey; label: string }> = [
  { key: 'canManageAppointments', label: 'Manage appointments' },
  { key: 'canRecordPayments', label: 'Record payments' },
  { key: 'canEditPayments', label: 'Edit payment details' },
  { key: 'canRefundPayments', label: 'Process refunds' },
];

export function AdminDashboardPage({ onNavigate }: AdminDashboardPageProps) {
  const [accounts, setAccounts] = useState<PortalAccount[]>([]);
  const [audit, setAudit] = useState<AppointmentAuditEntry[]>([]);
  const [accountAudit, setAccountAudit] = useState<import('../../utils/portalApi').PortalAccountAuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [role, setRole] = useState<'staff' | 'doctor'>('staff');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [currentAccount, setCurrentAccount] = useState<PortalAccount | null>(null);
  const [mfaSetupSecret, setMfaSetupSecret] = useState<string | null>(null);
  const [mfaSetupUri, setMfaSetupUri] = useState<string | null>(null);
  const [mfaConfirmCode, setMfaConfirmCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [disableMfaPassword, setDisableMfaPassword] = useState('');
  const [disableMfaCode, setDisableMfaCode] = useState('');

  const refresh = useCallback(async () => {
    setError('');
    setLoading(true);
    try {
      const auth = await getPortalAuthStatus();
      if (!auth.authenticated || auth.role !== 'admin') {
        onNavigate('admin-login');
        return;
      }
      setCurrentAccount(auth.account);
      const [accountResult, auditResult] = await Promise.all([
        fetchAdminAccounts(),
        fetchAdminAppointmentAudit(),
      ]);
      setAccounts(accountResult.accounts);
      setAccountAudit(accountResult.audit);
      setAudit(auditResult.audit);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load administrator data.');
    } finally {
      setLoading(false);
    }
  }, [onNavigate]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    setError('');
    setSaving(true);
    try {
      await createAdminManagedAccount({
        role,
        username: username.trim(),
        email: email.trim() || undefined,
        displayName: displayName.trim(),
        password,
      });
      setUsername('');
      setEmail('');
      setDisplayName('');
      setPassword('');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create account.');
    } finally {
      setSaving(false);
    }
  };

  const changePermission = async (account: PortalAccount, key: ManagedPermissionKey) => {
    setError('');
    setSaving(true);
    try {
      await updateAdminManagedAccountPermissions(account.id, { [key]: !account.permissions[key] });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update permission.');
    } finally {
      setSaving(false);
    }
  };

  const deactivate = async (account: PortalAccount) => {
    setError('');
    setSaving(true);
    try {
      await setAdminManagedAccountActive(account.id, false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to deactivate account.');
    } finally {
      setSaving(false);
    }
  };

  const handleStartMfa = async () => {
    setError('');
    setSaving(true);
    try {
      const res = await setupPortalMfa();
      setMfaSetupSecret(res.secretBase32);
      setMfaSetupUri(res.otpauthUri);
      setRecoveryCodes(null);
      setMfaConfirmCode('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start MFA setup.');
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmMfa = async (event: FormEvent) => {
    event.preventDefault();
    setError('');
    setSaving(true);
    try {
      const res = await confirmPortalMfa(mfaConfirmCode.trim());
      setRecoveryCodes(res.recoveryCodes);
      setMfaSetupSecret(null);
      setMfaSetupUri(null);
      setMfaConfirmCode('');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to confirm MFA code.');
    } finally {
      setSaving(false);
    }
  };

  const handleDisableMfa = async (event: FormEvent) => {
    event.preventDefault();
    setError('');
    setSaving(true);
    try {
      await disablePortalMfa(disableMfaPassword, disableMfaCode.trim());
      setDisableMfaPassword('');
      setDisableMfaCode('');
      setRecoveryCodes(null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to disable MFA.');
    } finally {
      setSaving(false);
    }
  };

  const handleResetAccountMfa = async (account: PortalAccount) => {
    setError('');
    setSaving(true);
    try {
      await resetAdminAccountMfa(account.id);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reset account MFA.');
    } finally {
      setSaving(false);
    }
  };

  const signOut = async () => {
    try {
      await logoutPortal();
    } finally {
      onNavigate('admin-login');
    }
  };

  return (
    <div className="min-h-screen bg-surface px-4 py-8 sm:px-6 sm:py-12">
      <div className="mx-auto max-w-6xl space-y-6">
        <header className="rounded-[24px] border border-border-panel bg-surface-container-lowest p-6 sm:p-8">
          <div className="flex flex-wrap items-start justify-between gap-5">
            <div className="flex items-start gap-4">
              <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-primary/12 text-primary">
                <ShieldCheck aria-hidden="true" />
              </div>
              <div>
                <p className="text-[11px] font-mono uppercase tracking-[0.16em] text-primary">Clinic administration</p>
                <h1 className="mt-1 font-serif text-3xl text-on-surface">Accounts &amp; audit history</h1>
                <p className="mt-2 max-w-2xl text-sm leading-relaxed text-on-surface-variant">
                  Manage named staff and doctor accounts and review appointment status changes. Clinical notes remain doctor-only.
                </p>
              </div>
            </div>
            <div className="flex gap-2">
              <button type="button" onClick={() => void refresh()} className="inline-flex min-h-11 items-center gap-2 rounded-full border border-outline px-4 text-sm text-on-surface hover:bg-surface-container-low">
                <RefreshCw className="h-4 w-4" aria-hidden="true" /> Refresh
              </button>
              <button type="button" onClick={() => void signOut()} className="inline-flex min-h-11 items-center gap-2 rounded-full bg-primary px-4 text-sm font-semibold text-on-primary hover:bg-primary-hover">
                <LogOut className="h-4 w-4" aria-hidden="true" /> Sign out
              </button>
            </div>
          </div>
        </header>

        {error && (
          <div role="alert" className="flex items-start gap-2 rounded-xl border border-error/30 bg-error-container px-4 py-3 text-sm text-error">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /> {error}
          </div>
        )}

        <section className="grid gap-6 xl:grid-cols-[0.85fr_1.15fr]">
          <form onSubmit={(event) => void handleCreate(event)} className="space-y-4 rounded-[20px] border border-border-panel bg-surface-container-lowest p-5 sm:p-6">
            <div className="flex items-center gap-2">
              <Plus className="h-5 w-5 text-primary" aria-hidden="true" />
              <h2 className="font-serif text-xl text-on-surface">Add a staff or doctor account</h2>
            </div>
            <p className="text-sm text-on-surface-variant">New accounts start with role defaults. Admin access is provisioned through server credentials.</p>
            <label className="block text-sm text-on-surface-variant">Role
              <select value={role} onChange={(event) => setRole(event.target.value as 'staff' | 'doctor')} className="mt-1 min-h-11 w-full rounded-xl border border-outline bg-surface px-3 text-on-surface">
                <option value="staff">Staff</option>
                <option value="doctor">Doctor</option>
              </select>
            </label>
            <label className="block text-sm text-on-surface-variant">Display name
              <input required value={displayName} onChange={(event) => setDisplayName(event.target.value)} maxLength={80} className="mt-1 min-h-11 w-full rounded-xl border border-outline bg-surface px-3 text-on-surface" />
            </label>
            <label className="block text-sm text-on-surface-variant">Username
              <input required value={username} onChange={(event) => setUsername(event.target.value)} minLength={3} maxLength={60} autoComplete="off" className="mt-1 min-h-11 w-full rounded-xl border border-outline bg-surface px-3 text-on-surface" />
            </label>
            <label className="block text-sm text-on-surface-variant">Email (optional)
              <input type="email" value={email} onChange={(event) => setEmail(event.target.value)} maxLength={120} className="mt-1 min-h-11 w-full rounded-xl border border-outline bg-surface px-3 text-on-surface" />
            </label>
            <label className="block text-sm text-on-surface-variant">Temporary password (12+ characters)
              <input required type="password" value={password} onChange={(event) => setPassword(event.target.value)} minLength={12} maxLength={128} autoComplete="new-password" className="mt-1 min-h-11 w-full rounded-xl border border-outline bg-surface px-3 text-on-surface" />
            </label>
            <button disabled={saving} className="min-h-11 rounded-full bg-primary px-5 text-sm font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-60">Create account</button>
          </form>

          <section className="rounded-[20px] border border-border-panel bg-surface-container-lowest p-5 sm:p-6">
            <div className="mb-4 flex items-center gap-2">
              <UserRoundCog className="h-5 w-5 text-primary" aria-hidden="true" />
              <h2 className="font-serif text-xl text-on-surface">Active accounts</h2>
            </div>
            {loading ? <p className="text-sm text-on-surface-variant">Loading accounts…</p> : accounts.length === 0 ? <p className="text-sm text-on-surface-variant">No active accounts found.</p> : (
              <div className="space-y-3">
                {accounts.map((account) => (
                  <article key={account.id} className="rounded-xl border border-outline-variant p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <h3 className="font-semibold text-on-surface">{account.displayName}</h3>
                        <p className="text-xs text-on-surface-variant">{account.username} · <span className="capitalize">{account.role}</span>{account.email ? ' · ' + account.email : ''}</p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {account.role !== 'admin' && account.mfaEnabled && (
                          <button type="button" disabled={saving} onClick={() => void handleResetAccountMfa(account)} className="min-h-10 rounded-full border border-outline px-3 text-xs font-semibold text-on-surface hover:bg-surface-container disabled:opacity-50">Reset MFA</button>
                        )}
                        {account.role !== 'admin' && !account.id.startsWith('acct-env-') && (
                          <button type="button" disabled={saving} onClick={() => void deactivate(account)} className="min-h-10 rounded-full border border-error/40 px-3 text-xs font-semibold text-error hover:bg-error-container disabled:opacity-50">Deactivate</button>
                        )}
                      </div>
                    </div>
                    {account.role !== 'admin' && (
                      <div className="mt-3 grid gap-2 sm:grid-cols-2">
                        {permissionLabels.map(({ key, label }) => (
                          <label key={key} className="flex min-h-9 items-center gap-2 text-xs text-on-surface-variant">
                            <input type="checkbox" checked={account.permissions[key]} disabled={saving || account.id.startsWith('acct-env-')} onChange={() => void changePermission(account, key)} className="h-4 w-4 accent-primary" />
                            {label}
                          </label>
                        ))}
                        {account.id.startsWith('acct-env-') && <p className="sm:col-span-2 text-xs text-on-surface-variant">Environment-managed accounts are controlled by server configuration.</p>}
                      </div>
                    )}
                  </article>
                ))}
              </div>
            )}
          </section>
        </section>

        <section className="rounded-[20px] border border-border-panel bg-surface-container-lowest p-5 sm:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-primary" aria-hidden="true" />
              <h2 className="font-serif text-xl text-on-surface">Two-Factor Authentication (TOTP MFA)</h2>
            </div>
            <span className="font-mono text-xs uppercase tracking-wider text-on-surface-variant">
              Status: {currentAccount?.mfaEnabled ? 'Enabled' : 'Not enabled'}
            </span>
          </div>

          {!currentAccount?.mfaEnabled && !mfaSetupSecret && (
            <button type="button" disabled={saving} onClick={() => void handleStartMfa()} className="min-h-11 rounded-full bg-primary px-5 text-sm font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-60">
              Set up Authenticator App (TOTP)
            </button>
          )}

          {mfaSetupSecret && (
            <form onSubmit={(event) => void handleConfirmMfa(event)} className="space-y-3 rounded-xl border border-outline-variant p-4">
              <p className="text-sm text-on-surface-variant">Add this secret key to Google Authenticator, Microsoft Authenticator, or 1Password, then enter a 6-digit code to activate:</p>
              <p className="font-mono text-xs break-all rounded-lg bg-surface-container px-3 py-2 text-on-surface">{mfaSetupSecret}</p>
              {mfaSetupUri && <p className="font-mono text-[11px] break-all text-on-surface-variant">{mfaSetupUri}</p>}
              <div className="flex flex-wrap items-end gap-3">
                <label className="block text-sm text-on-surface-variant">Verification code
                  <input required value={mfaConfirmCode} onChange={(e) => setMfaConfirmCode(e.target.value)} placeholder="123456" className="mt-1 min-h-11 w-48 rounded-xl border border-outline bg-surface px-3 font-mono text-on-surface" />
                </label>
                <button type="submit" disabled={saving} className="min-h-11 rounded-full bg-primary px-5 text-sm font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-60">Confirm &amp; Enable MFA</button>
              </div>
            </form>
          )}

          {recoveryCodes && (
            <div className="rounded-xl border border-status-confirmed-border bg-status-confirmed-bg p-4 space-y-2">
              <p className="text-sm font-semibold text-status-confirmed-text">Save these single-use recovery codes offline (shown once):</p>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-xs text-on-surface">
                {recoveryCodes.map((code) => <span key={code} className="rounded bg-surface px-2.5 py-1.5 border border-outline-variant">{code}</span>)}
              </div>
            </div>
          )}

          {currentAccount?.mfaEnabled && (
            <form onSubmit={(event) => void handleDisableMfa(event)} className="grid gap-3 sm:grid-cols-3 items-end rounded-xl border border-outline-variant p-4">
              <label className="block text-xs text-on-surface-variant">Current password (required)
                <input required type="password" value={disableMfaPassword} onChange={(e) => setDisableMfaPassword(e.target.value)} className="mt-1 min-h-11 w-full rounded-xl border border-outline bg-surface px-3 text-on-surface" />
              </label>
              <label className="block text-xs text-on-surface-variant">6-digit code or recovery code
                <input required value={disableMfaCode} onChange={(e) => setDisableMfaCode(e.target.value)} className="mt-1 min-h-11 w-full rounded-xl border border-outline bg-surface px-3 font-mono text-on-surface" />
              </label>
              <button type="submit" disabled={saving} className="min-h-11 rounded-full border border-error/40 px-4 text-xs font-semibold text-error hover:bg-error-container disabled:opacity-60">Disable MFA</button>
            </form>
          )}
        </section>

        <section className="rounded-[20px] border border-border-panel bg-surface-container-lowest p-5 sm:p-6">
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <ClipboardList className="h-5 w-5 text-primary" aria-hidden="true" />
            <h2 className="font-serif text-xl text-on-surface">Recent appointment status history</h2>
            <span className="text-xs text-on-surface-variant">Latest 200 events · no clinical notes</span>
          </div>
          {loading ? <p className="text-sm text-on-surface-variant">Loading audit history…</p> : audit.length === 0 ? <p className="text-sm text-on-surface-variant">No appointment status changes recorded.</p> : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[650px] text-left text-sm">
                <thead className="border-b border-outline-variant text-xs uppercase tracking-wide text-on-surface-variant"><tr><th className="py-2 pr-3">Time</th><th className="py-2 pr-3">Appointment</th><th className="py-2 pr-3">Change</th><th className="py-2 pr-3">Actor</th></tr></thead>
                <tbody>{audit.map((event) => <tr key={event.id} className="border-b border-outline-variant/60"><td className="py-3 pr-3 text-xs text-on-surface-variant">{new Date(event.createdAt).toLocaleString()}</td><td className="py-3 pr-3 font-mono text-xs text-on-surface">{event.appointmentId}</td><td className="py-3 pr-3 text-on-surface"><span className="capitalize">{event.previousStatus}</span> → <span className="capitalize">{event.nextStatus}</span></td><td className="py-3 pr-3 text-on-surface-variant">{event.actorName} <span className="capitalize">({event.actorRole.replace('_', ' ')})</span></td></tr>)}</tbody>
              </table>
            </div>
          )}
        </section>

        <section className="rounded-[20px] border border-border-panel bg-surface-container-lowest p-5 sm:p-6">
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <UserRoundCog className="h-5 w-5 text-primary" aria-hidden="true" />
            <h2 className="font-serif text-xl text-on-surface">Administrator actions</h2>
            <span className="text-xs text-on-surface-variant">Latest 100 account changes</span>
          </div>
          {loading ? <p className="text-sm text-on-surface-variant">Loading account history…</p> : accountAudit.length === 0 ? <p className="text-sm text-on-surface-variant">No administrator account changes recorded.</p> : (
            <ul className="space-y-2">
              {accountAudit.map((event) => (
                <li key={event.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-outline-variant px-3 py-2 text-xs">
                  <span className="text-on-surface">{event.actorName} <span className="text-on-surface-variant">{event.action.replace('_', ' ')}</span> account <span className="font-mono">{event.targetAccountId}</span></span>
                  <time className="text-on-surface-variant">{new Date(event.createdAt).toLocaleString()}</time>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
