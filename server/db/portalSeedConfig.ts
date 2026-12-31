import type {
  ConfiguredPortalAccountSeed,
  PortalPermissions,
  PortalRole,
} from './types/portal.types.ts';

export const MANAGED_ENV_PORTAL_ACCOUNT_IDS = [
  'acct-env-staff',
  'acct-env-doctor',
  'acct-env-admin',
] as const;

export function defaultPortalPermissionsForRole(
  role: PortalRole,
  env: Record<string, string | undefined> = process.env,
): PortalPermissions {
  if (role === 'staff') {
    return {
      canRecordPayments: true,
      canEditPayments: true,
      canRefundPayments: false,
      canManageAppointments: true,
      canEditClinicalNotes: false,
    };
  }
  if (role === 'admin') {
    return {
      canRecordPayments: false,
      canEditPayments: false,
      canRefundPayments: false,
      canManageAppointments: false,
      canEditClinicalNotes: false,
    };
  }
  const allowDoctorPayments = env.DOCTOR_PAYMENT_WRITE_ENABLED?.trim() === 'true';
  return {
    canRecordPayments: allowDoctorPayments,
    canEditPayments: allowDoctorPayments,
    canRefundPayments: allowDoctorPayments,
    canManageAppointments: true,
    canEditClinicalNotes: true,
  };
}

export function isPortalRoleEnvConfigured(
  role: PortalRole,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const user =
    role === 'staff'
      ? env.STAFF_PORTAL_USERNAME?.trim()
      : role === 'doctor'
        ? env.DOCTOR_PORTAL_USERNAME?.trim()
        : env.ADMIN_PORTAL_USERNAME?.trim();
  const pass =
    role === 'staff'
      ? env.STAFF_PORTAL_PASSWORD?.trim()
      : role === 'doctor'
        ? env.DOCTOR_PORTAL_PASSWORD?.trim()
        : env.ADMIN_PORTAL_PASSWORD?.trim();
  return Boolean(user && pass);
}

export function buildConfiguredPortalAccountSeeds(
  env: Record<string, string | undefined> = process.env,
): ConfiguredPortalAccountSeed[] {
  const seeds: ConfiguredPortalAccountSeed[] = [];

  const staffUser = env.STAFF_PORTAL_USERNAME?.trim();
  const staffPass = env.STAFF_PORTAL_PASSWORD?.trim();
  const staffEmail = env.STAFF_PORTAL_EMAIL?.trim() || undefined;
  const staffDisplay = env.STAFF_PORTAL_DISPLAY_NAME?.trim() || 'Front Desk Staff';
  if (staffUser && staffPass) {
    seeds.push({
      role: 'staff',
      id: 'acct-env-staff',
      username: staffUser,
      password: staffPass,
      email: staffEmail,
      displayName: staffDisplay,
      permissions: defaultPortalPermissionsForRole('staff', env),
    });
  }

  const docUser = env.DOCTOR_PORTAL_USERNAME?.trim();
  const docPass = env.DOCTOR_PORTAL_PASSWORD?.trim();
  const docEmail = env.DOCTOR_PORTAL_EMAIL?.trim() || undefined;
  const docDisplay =
    env.DOCTOR_PORTAL_DISPLAY_NAME?.trim() || 'Dr. Saravan Kumar Vemula, BDS';
  if (docUser && docPass) {
    seeds.push({
      role: 'doctor',
      id: 'acct-env-doctor',
      username: docUser,
      password: docPass,
      email: docEmail,
      displayName: docDisplay,
      permissions: defaultPortalPermissionsForRole('doctor', env),
    });
  }

  const adminUser = env.ADMIN_PORTAL_USERNAME?.trim();
  const adminPass = env.ADMIN_PORTAL_PASSWORD?.trim();
  if (adminUser && adminPass) {
    seeds.push({
      role: 'admin',
      id: 'acct-env-admin',
      username: adminUser,
      password: adminPass,
      email: env.ADMIN_PORTAL_EMAIL?.trim() || undefined,
      displayName: env.ADMIN_PORTAL_DISPLAY_NAME?.trim() || 'Clinic Administrator',
      permissions: defaultPortalPermissionsForRole('admin', env),
    });
  }

  return seeds;
}
