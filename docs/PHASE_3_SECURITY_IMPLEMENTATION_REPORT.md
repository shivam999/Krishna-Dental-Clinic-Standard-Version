# Phase 3 — Security Implementation Report

## Implemented

- New staff accounts default to `canRefundPayments: false` in SQLite and PostgreSQL permission defaults.
- SQLite applies a one-time migration to turn off legacy staff refund permission values. PostgreSQL migration `0006_audit_retention_and_staff_refund_policy.sql` applies the same change once and preserves later explicit grants.
- The legacy Clinic Desk action now cancels an appointment instead of deleting its row. Desk status changes, staff status changes, and patient self-cancellations write an actor-attributed status event in the same transaction.
- Clinical record writes append previous and new snapshots to `clinical_record_audit_log` in the same transaction. SQLite blocks updates and deletes on both new audit tables; PostgreSQL gives the runtime role only `SELECT` and `INSERT` privileges.
- The dark and light Clinic Desk buttons now describe cancellation.
- Added an `admin` role with environment-only bootstrap credentials. Admins can create staff/doctor accounts, change their permission flags, deactivate eligible accounts, and review account and appointment audit history. Admin accounts cannot edit clinical records or use staff/doctor workflows.
- SQLite upgrades existing account/session role constraints to accept `admin`. PostgreSQL migration `0006` does the same, creates the audit tables, and applies the staff refund permission migration once.
- PostgreSQL migration `0006` now adds exact `kdc_app` SELECT/INSERT RLS policies for each Phase 3 audit table. Startup verification requires all three tables, their column types, RLS, and those runtime policies before the server can boot.

## Verification

| Check | Result |
| --- | --- |
| `npm run lint` | Passed (`tsc --noEmit`) after the admin role, audit routes, and schema verification changes. |
| `npm run build` | Passed; production Vite bundle generated. |
| Automated tests | Not run in this pass. |
| Browser visual audit | Not performed in this pass. |
| PostgreSQL migration | Added, not executed; no isolated PostgreSQL validation was performed in this pass. |
| Production data | Not opened or modified. |

## Remaining Phase 3 work

- Validate migration `0006` against an isolated PostgreSQL database and confirm runtime grants, RLS, and admin account flows.
- Decide whether to implement MFA/recovery; the roadmap currently marks MFA optional.
- Add and run regression tests, then perform browser verification of admin and portal flows in both themes and responsive sizes.
