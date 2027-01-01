export type PortalRole = 'staff' | 'doctor' | 'admin';

export type PortalRoleSetupMode = 'configured' | 'unclaimed' | 'locked';

export interface PortalPermissions {
  canRecordPayments: boolean;
  canEditPayments: boolean;
  canRefundPayments: boolean;
  canManageAppointments: boolean;
  canEditClinicalNotes: boolean;
}

export interface PortalAccountPublic {
  id: string;
  role: PortalRole;
  username: string;
  email?: string;
  displayName: string;
  permissions: PortalPermissions;
  mfaEnabled?: boolean;
}

export interface PortalAccountMfaState {
  accountId: string;
  role: PortalRole;
  username: string;
  displayName: string;
  mfaEnabled: boolean;
  totpSecretEnc: string | null;
  totpLastStep: number;
  recoveryHashes: string[];
  pendingSecretEnc: string | null;
}

export interface ConfiguredPortalAccountSeed {
  id: string;
  role: PortalRole;
  username: string;
  password: string;
  email?: string;
  displayName: string;
  permissions: PortalPermissions;
}

export interface ClaimLocalDevPortalAccountInput {
  role: 'staff' | 'doctor';
  username: string;
  email?: string;
  displayName?: string;
  password: string;
}

export type ClaimLocalDevPortalAccountResult =
  | { ok: true; account: PortalAccountPublic }
  | { ok: false; reason: 'ALREADY_CLAIMED' | 'CONFLICT' };

export type PortalAuthResult =
  | { ok: true; account: PortalAccountPublic }
  | { ok: false; reason: 'INVALID_CREDENTIALS' | 'WRONG_PORTAL'; actualRole?: PortalRole };

export interface PortalSessionResolution {
  account: PortalAccountPublic;
  role: PortalRole;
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

export interface UpsertClinicalRecordInput {
  appointmentId: string;
  chiefComplaint: string;
  clinicalNotes: string;
  treatmentPlan: string;
  followUpDate?: string;
  actor: PortalAccountPublic;
}

export interface AppointmentAuditInput {
  appointmentId: string;
  action: 'status_changed' | 'cancelled';
  previousStatus: 'confirmed' | 'completed' | 'cancelled';
  nextStatus: 'confirmed' | 'completed' | 'cancelled';
  actorId: string;
  actorName: string;
  actorRole: 'staff' | 'doctor' | 'legacy_desk' | 'patient';
}

export interface AppointmentAuditEntry extends AppointmentAuditInput {
  id: string;
  createdAt: string;
}

export interface ManagedPortalAccountInput {
  role: 'staff' | 'doctor';
  username: string;
  email?: string;
  displayName: string;
  password: string;
  permissions: PortalPermissions;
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
