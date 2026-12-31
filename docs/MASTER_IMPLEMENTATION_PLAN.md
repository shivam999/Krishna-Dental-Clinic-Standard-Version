# Krishna Dental Clinic — Master Implementation Plan

## Scope and governing decisions

This plan follows the user's production-readiness prompt and preserves the existing React, TypeScript, Vite, Express, SQLite WAL, and PostgreSQL architecture. Keep the Light Clinical Teal default and Dark Obsidian theme. Patient login and Razorpay remain deferred. Production database operations, paid services, domain purchase, and public deployment remain approval-gated.

## Phase status

| Phase | Status | Gate / evidence |
| --- | --- | --- |
| 1. Repository assessment | Complete | Reviewed project rules, design, handoff, migrations, bundled audits, package metadata, and source. The separately named 2026-12-29 independent audit was not present. Current export test baseline: 70 passed, 15 failed, 10 skipped; see Phase 2 note below. |
| 2. Repository hygiene, CI, and SEC-M1/SEC-M2 | Local work complete; remote gate pending | Dependency lockfile refreshed within existing ranges; full `npm audit` reports zero vulnerabilities; tests pass (86 passed, 0 failed, 10 live-PG skipped); lint and build pass. GitHub remote, on-main CI, native push protection, and repository secret-scanning settings still require an authenticated GitHub path. See `docs/DEPENDENCY_AUDIT_REPORT.md`. |
| 3. Authentication, role separation, and audit history | Core implementation complete; database validation pending | Staff refund defaults are revoked; appointment cancellation, clinical updates, and admin account changes produce append-only audit history. A separate admin role and account-management UI are implemented. Type check and production build pass. PostgreSQL migration 0006 still needs isolated validation; MFA remains optional and open. |
| 4. Patient confirmations | Local implementation complete; runtime validation pending | Booking and cancellation WhatsApp messages are privacy-minimized. Booking and cancellation confirmation states remain clear when delivery is unavailable; configured-provider delivery still needs runtime validation. |
| 5. PostgreSQL production integration | Migration and reconciliation code complete; staging validation blocked | SQLite-to-PostgreSQL ETL and 12-table reconciliation now include all three Phase 3 audit histories, immutable-ID conflict detection, and audit relationship checks. `npm run lint` and `npm run build` pass. No `TEST_DATABASE_URL`, `TEST_MIGRATION_DATABASE_URL`, or production `DATABASE_URL` is configured. Isolated PostgreSQL migration `0006` and live staging integration remain unvalidated. See `docs/PHASE_5_AUDIT_MIGRATION_REPORT.md`. |
| 6. Backup and restore | Runbooks ready; live drill pending | Stage 6 cutover/rollback and backup steps are documented. An off-host backup and restore drill still needs an approved isolated staging target and protected backup destination. |
| 7. QA | Local suite and visual review complete; staging QA pending | Full local suite passes (`86 passed, 0 failed, 10 live-PG skipped`); admin/portal visual review passed at mobile, tablet, and desktop widths in both themes; local accessibility regression tests pass. Authenticated manual QA with staging PostgreSQL and managed-provider delivery checks remain pending. |
| 8. Deployment readiness | Staging and production NO-GO | Staging PostgreSQL/Redis, release baseline, all live staging gates, backup/restore drill, and explicit production authorization are outstanding. No domain purchase or deployment has been made. |

## Phase 1 assessment baseline

- The export contains the existing architecture and five ordered migrations. No `.git`, `.github`, `node_modules`, or `data` directory is included.
- `npm run lint` passed on the inspection host (Node v26.14.0; project `.node-version` is 22.13).
- `npm run build` passed and generated `dist/`.
- The first isolated test run found 15 environment-dependent failures: most spawned test servers could not find the export-local `node_modules/tsx`, and one test depended on a database omitted from the export. Live PostgreSQL tests skipped because test connection URLs were not configured. Phase 2 will remove the production-data fixture dependency and run the suite after `npm ci`.
- No source modification is made to address missing PostgreSQL credentials or create production data.

## Phase 2 change record

See `docs/SECURITY_REMEDIATION_REPORT.md` for exact files, verification results, and the remaining GitHub setup blocker. The local export has no `.env` file or database, and `.gitignore` excludes those paths. Gitleaks is configured in CI but has not run locally. A local Git repository is now initialized; it has no commits or remote because no authenticated GitHub path is available.

## Phase 3 change record

See `docs/PHASE_3_SECURITY_IMPLEMENTATION_REPORT.md`. This pass closes the default staff-refund permission and unaudited appointment/clinical-history findings in SQLite, adds PostgreSQL migration `0006`, and implements admin role provisioning, account management, and audit review. The additive PostgreSQL migration has not been executed. Isolated PostgreSQL validation remains before closing Phase 3; MFA remains optional and open.

## Phase 4 change record

See `docs/PHASE_4_PATIENT_CONFIRMATIONS_REPORT.md`. Booking confirmation was already implemented; this pass reduces the patient WhatsApp content, adds a post-cancellation confirmation, and shows an on-page delivery warning without undoing a completed cancellation. Provider delivery and failure behavior still need runtime verification with the Express API.

## Remaining phase gates

- Phase 5–6: provision or identify an explicitly isolated staging database and protected backup destination. Do not use the Windows PostgreSQL service identified as off-limits by the Stage 6 runbook.
- Phase 7: local regression suite and visual review are complete. Still run the 10 skipped PostgreSQL integrations and complete staging-authenticated staff/doctor/admin, booking/cancellation, and provider-delivery QA.
- Phase 2 remote gate: connect the GitHub app to the intended repository, create the remote/VCS baseline, and verify CI and secret-scanning settings. The connected GitHub account currently exposes no installed repositories.
- Phase 8: satisfy staging gates and obtain explicit production deployment and domain-purchase approval before any external changes.

