# Phase 5 — Audit History Migration Readiness

**Status:** Implementation complete; isolated PostgreSQL validation pending.

## Changes

- Extended the SQLite-to-PostgreSQL migration order to carry `clinical_record_audit_log`, `appointment_audit_log`, and `portal_account_audit_log` alongside the existing tables. Older SQLite databases created before migration 0006 may omit these new tables; they migrate as empty histories.
- Added append-only inserts for the three histories. Before writing, the migrator checks any matching target IDs and rejects a differing immutable payload rather than silently keeping divergent audit history.
- Extended PostgreSQL reconciliation to compare all 12 table counts, primary-key sets, and canonical SHA-256 digests. Audit integrity checks validate appointment links, clinical record plus appointment links, and portal actor/target account links.
- Updated current cutover and rollback runbooks to include all 12 data tables and preserve the new audit histories in recovery bundles.

## Verification

- `npm run lint` — passed (`tsc --noEmit`).
- `npm run build` — passed.
- `npm test` — passed (`86 passed, 0 failed, 10 skipped`). The skips require PostgreSQL integration URLs. A focused fixture test validates all three new audit histories and confirms that pre-0006 SQLite sources can omit them.
- Live PostgreSQL migration was not run. No isolated staging database is configured, and the local PostgreSQL service remains out of scope under the Stage 6 runbook.

## Remaining gate

Apply migrations `0001`–`0006` to a fresh isolated scratch PostgreSQL instance, then run migration dry-run, execution, and the independent 12-point reconciliation using an anonymized fixture that exercises all three audit tables. Production remains blocked until this and the documented backup/restore and staging acceptance gates pass.
