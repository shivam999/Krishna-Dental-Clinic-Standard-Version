# Phase 2 Security Remediation Report

**Project:** Krishna Dental Clinic  
**Scope:** Repository hygiene, CI, SEC-M1, and SEC-M2  
**Status:** Local implementation complete; GitHub remote and settings pending

## Implemented

### SEC-M1 — Require same-origin evidence for cookie mutations

Cookie-authenticated mutation requests are rejected unless they carry a matching `Origin`/`Referer` or `Sec-Fetch-Site: same-origin`. `Sec-Fetch-Site: cross-site` remains rejected even if other metadata is present. Bearer-authenticated requests retain their existing behavior.

### SEC-M2 — Keep session tokens out of JSON

Desk and portal setup/login responses continue to set the `HttpOnly` session cookie and return expiry/account metadata, but no longer include the raw session bearer token in JSON. API bearer authentication remains supported for non-browser clients.

## Repository and CI changes

- Set package metadata to `krishna-dental-clinic` and added `npm test` using the existing `tsx` test runner; synchronized the lockfile root metadata.
- Added `.github/workflows/ci.yml` for locked install, TypeScript check, isolated tests, production dependency audit, Gitleaks, production build, and a job summary.
- Added weekly npm and GitHub Actions update checks in `.github/dependabot.yml`.
- Extended `.dockerignore` to exclude SQLite/database files in addition to the existing `/data` exclusion.
- Changed the SQLite migration validation test to create and verify a temporary schema fixture instead of reading `data/clinic-bookings.sqlite`.
- Added explicit regression checks for token-free session responses and missing CSRF origin evidence.

## Verification

| Check | Result |
| --- | --- |
| `npm ci` | Passed; installed from the committed lockfile. npm reported two package install scripts not approved by its current install-script policy; the build and tests below pass without running them. |
| `npm run lint` | Passed (`tsc --noEmit`). |
| `KDC_FORBID_DEFAULT_SQLITE_PATH=true; npm test` | Passed: 85 passed, 0 failed, 10 skipped. Skips require `TEST_DATABASE_URL` or migration-test URLs and an isolated PostgreSQL test service. |
| `npm audit --omit=dev --audit-level=high` | Passed; zero production dependency vulnerabilities reported. |
| `npm run build` | Passed; 1,952 modules transformed. |
| Gitleaks | Configured in CI; not yet run. A local Git repository is initialized but has no commits or remote. |

No application database was read or changed. The test fixture is generated under the operating system temporary directory and removed after the test.

## Files changed

- `.dockerignore`
- `.github/dependabot.yml` (new)
- `.github/workflows/ci.yml` (new)
- `docs/MASTER_IMPLEMENTATION_PLAN.md` (new/updated)
- `docs/SECURITY_REMEDIATION_REPORT.md` (new)
- `package.json`
- `package-lock.json`
- `server.ts`
- `tests/deskAuth.test.ts`
- `tests/portalPayments.test.ts`
- `tests/runtimeIntegration.test.ts`
- `tests/sqliteToPostgresMigration.test.ts`
- `tests/stage8Phase0.test.ts`

## Remaining gate

The project folder has a local Git repository initialized on `main` but no commits or remote. GitHub CLI is unavailable and no authenticated GitHub session is available in the browser. A private remote, on-main CI run, native secret-scanning/push-protection settings, and CI failure notifications therefore remain unverified. No paid GitHub feature was enabled or purchased. The independent audit mentioned in the master prompt was not supplied; findings here were checked against the bundled 2026-12-27 security audit.

