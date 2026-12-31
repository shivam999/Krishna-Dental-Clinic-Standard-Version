# Krishna Dental Clinic — Stage 7.3C: Release Baseline Report

**Baseline Date:** 2026-12-14 *(Updated Stage 7.3G on 2026-12-15 for `0005_optional_patient_email.sql` & SQLite SHA-256 baseline)*  
**Phase Scope:** Final Governance & Release Baseline Audit (Read-Only Assessment & Documentation Consolidation)  
**Target Stack:** Vite 8 + React 19 + TypeScript + Express (`server.ts`) + Dual SQLite WAL / Managed PostgreSQL 18 (Supavisor `:6543`) + Managed TLS Redis (`rediss://.../0`)  
**Workspace Safety State:** Zero production/staging deployments executed; Windows PostgreSQL `:5432` untouched; `data/clinic-bookings.sqlite` row `kdc-1796929968209-79e6` intact with accepted post-`patient_email` SHA-256 `BEFB7194C18D6F265BD3C90FA2C53222F8BE4457003F6F6FFA9C93EFA006811A` (pre-`0005` Stage 7.3B hash was `6A577803193AB9A4FC1BD4CE98B6051D8A020D8CDFC0F8CE83BFEB37615EA247`; protected from test fallback in Stage 7.3G).

---

## 1. Release Governance Document Completeness Audit

All four required Stage 7.3B/Connectivity governance documents were audited directly on disk:

| Required Document | Pre-7.3C Status | Stage 7.3C Disposition & Verified Evidence |
| :--- | :---: | :--- |
| [`STAGE_7_3B_RISK_REGISTER.md`](./STAGE_7_3B_RISK_REGISTER.md) | **Missing** | **Created in Stage 7.3C** from verified source/test evidence: documents `5` closed pre-staging risks (`RSK-01..03`, `AUD71-05` SQLite, Stage 8A Phase 0 FK), `8` active staging-gated risks (`RISK-STG-01..08`) mapped to `STG-*` gates, and `5` accepted trade-offs (`ACC-01..05`). |
| [`STAGE_7_CONNECTIVITY_SOURCE_AUDIT.md`](./STAGE_7_CONNECTIVITY_SOURCE_AUDIT.md) | **Present** (`16,945` bytes) | Verified complete: reconciles Redis RESP2/Lua/key-prefix, PG pool/validation vs migration CLI clamping, Supavisor `:6543` unnamed queries, timeout layering, `TRUST_PROXY`, `PORTAL_SESSION_SECRET` HMAC fallback, and code-vs-provider assumptions. |
| [`STAGE_7_CONNECTIVITY_ACL_MATRIX.md`](./STAGE_7_CONNECTIVITY_ACL_MATRIX.md) | **Present** (`10,605` bytes) | Verified complete: traces every Redis command across connect/auth/probe/rate-limit/retention/shutdown, proves minimal `/0` ACL = **11 commands** (`+ping +eval +time +zremrangebyscore +zcard +zadd +pexpire +exists +get +set +del`), explains omitting `+auth`/`+quit`/`/0 +select`, and traces all 7 `kdc:staging:*` keys. |
| [`STAGE_7_CONNECTIVITY_PROXY_VALIDATION.md`](./STAGE_7_CONNECTIVITY_PROXY_VALIDATION.md) | **Present** (`9,911` bytes) | Verified complete: audits `parseTrustProxyConfig()` & `getClientIp()`, provides validated settings for Direct, Private Proxy, Cloud LB, and CDN+ALB (with origin lockdown), explains CIDR discovery, and defines spoofing test criteria. |

---

## 2. Stage 7 Documentation Consistency Audit & Reconciliations

All `docs/STAGE_7*.md` documents (`24` files total including Stage 7.3C deliverables) were cross-checked for consistency across code invariants, ACL lists, migration order, crypto fallback algorithms, and test counts:

1. **Redis Minimal ACL Alignment (`11` commands on `/0`, `~kdc:staging:*`):**
   - Active planning, connectivity, architecture, runbook, and acceptance docs ([`STAGE_7_MANAGED_CONNECTIVITY_PLAN.md`](./STAGE_7_MANAGED_CONNECTIVITY_PLAN.md), [`STAGE_7_3B_STAGING_ARCHITECTURE.md`](./STAGE_7_3B_STAGING_ARCHITECTURE.md), [`STAGE_7_3B_DEPLOYMENT_RUNBOOK.md`](./STAGE_7_3B_DEPLOYMENT_RUNBOOK.md), [`STAGE_7_3B_STAGING_ACCEPTANCE_MATRIX.md`](./STAGE_7_3B_STAGING_ACCEPTANCE_MATRIX.md), [`STAGE_7_3B_STAGING_READINESS_PLAN.md`](./STAGE_7_3B_STAGING_READINESS_PLAN.md), [`STAGE_7_3B_FINAL_VALIDATION_REPORT.md`](./STAGE_7_3B_FINAL_VALIDATION_REPORT.md)) uniformly require only the 11 minimal commands and omit `+auth`, `+quit`, and `/0 +select`.
2. **Migration Sequence (`0001` $\rightarrow$ `0002` $\rightarrow$ `0003` $\rightarrow$ `0004` $\rightarrow$ `0005`):**
   - Confirmed sequential out-of-band execution order via `MIGRATION_DATABASE_URL` (`0001_initial_schema.sql` $\rightarrow$ `0002_rls_and_role.sql` $\rightarrow$ `0003_portals_and_payments.sql` $\rightarrow$ `0004_phase0_clinical_retention_fk.sql` $\rightarrow$ `0005_optional_patient_email.sql`) across all Stage 6 and Stage 7.3B/7.3C runbooks and cutover plans, strictly separated from runtime `DATABASE_URL` (`kdc_app`). *(Note: Stage 7.3B scratch PG `18.4` live tests on `2026-12-14` verified `0001..0004`; Stage 7.3E added `0005_optional_patient_email.sql` and `server/pgSchemaVerify.ts` enforcement, making `0001..0005` mandatory for staging/production.)*
3. **Secret & Key Derivation Accuracy:**
   - Fixed residual table description in [`STAGE_7_3B_STAGING_READINESS_PLAN.md`](./STAGE_7_3B_STAGING_READINESS_PLAN.md) (`DESK_SESSION_SECRET` row now matches `server.ts:180-183` **HMAC-SHA256** fallback for `PORTAL_SESSION_SECRET` and **HKDF-SHA256** fallback for `IP_HASH_SECRET`).
   - *(Minor Non-Code Note):* [`.env.example`](../.env.example#L15) still contains a comment referring to HKDF for `PORTAL_SESSION_SECRET`; left untouched under docs-only governance constraints and tracked as `ACC-05` in the Risk Register.
4. **Shutdown Phrasing & Historical Snapshot Separation:**
   - Updated [`STAGE_7_SECURITY_AND_RUNTIME_VALIDATION.md`](./STAGE_7_SECURITY_AND_RUNTIME_VALIDATION.md#L72) to describe Redis shutdown accurately (`close()` writes best-effort `QUIT` on idle sockets + immediate `sock.destroy()`).
   - Added explicit supersession banners to pre-remediation Stage 7.1 snapshots ([`STAGE_7_1_STAGING_READINESS_CHECKLIST.md`](./STAGE_7_1_STAGING_READINESS_CHECKLIST.md), [`STAGE_7_1_REMAINING_RISKS.md`](./STAGE_7_1_REMAINING_RISKS.md)) so historical Stage 7.1 inputs cannot be mistaken for active Stage 7.3B/7.3C operational criteria.

---

## 3. Verified Code, Build & PostgreSQL Baseline Summary (Stage 7.3A / 7.3B Evidence)

All verified checks below are reproduced strictly from recorded Stage 7.3A/7.3B execution outputs without modification or extrapolation:

| Verification Gate | Command / Environment | Verified Outcome | Source Record |
| :--- | :--- | :--- | :--- |
| **TypeScript Strict Check** | `npm run lint` (`tsc --noEmit`) | **PASS** (`0` errors) | [`STAGE_7_3B_FINAL_VALIDATION_REPORT.md`](./STAGE_7_3B_FINAL_VALIDATION_REPORT.md) |
| **Production Bundle** | `npm run build` (`cross-env NODE_ENV=production vite build`) | **PASS** (`1950` modules, `dist/index.html` `6.39 kB`) | [`STAGE_7_3B_FINAL_VALIDATION_REPORT.md`](./STAGE_7_3B_FINAL_VALIDATION_REPORT.md) |
| **Stage 7.3A Env Injection Suite** | `npx tsx --test tests/stage7_3ARemediation.test.ts` | **PASS** (`4 passed, 0 failed, 0 skipped`) | [`STAGE_7_3A_REGRESSION_TEST_REPORT.md`](./STAGE_7_3A_REGRESSION_TEST_REPORT.md) |
| **Full Offline Test Suite** | `npx tsx --test tests/*.test.ts` (`TEST_DATABASE_URL` unset) | **PASS** (`68 passed, 0 failed, 10 skipped` out of `78`) | [`STAGE_7_3B_FINAL_VALIDATION_REPORT.md`](./STAGE_7_3B_FINAL_VALIDATION_REPORT.md) |
| **Isolated Live PG `18.4` Full Suite** | `npx tsx --test --test-concurrency=1 tests/*.test.ts` on `127.0.0.1:55433/kdc_stage6_rehearsal` (OpenSSL SAN TLS `verify-full`) | **PASS** (**`78 passed, 0 failed, 0 skipped`**) | [`STAGE_7_3B_FINAL_VALIDATION_REPORT.md`](./STAGE_7_3B_FINAL_VALIDATION_REPORT.md) |
| **Fresh `0001..0004` Migration + Idempotency** | `psql -v ON_ERROR_STOP=1` on `127.0.0.1:55433/kdc_stage73b_test` + `databaseFactory` & `pgFoundation` | **PASS** (`0` SQL errors, `13/13` tests, `ON DELETE RESTRICT` + 9-table RLS + `kdc_app` least privilege verified) | [`STAGE_7_3B_FINAL_VALIDATION_REPORT.md`](./STAGE_7_3B_FINAL_VALIDATION_REPORT.md) |
| **Original Workspace SQLite Integrity** | `Get-FileHash -Algorithm SHA256 data/clinic-bookings.sqlite` | **PASS** (Stage 7.3B historical: `6A577803193AB9A4FC1BD4CE98B6051D8A020D8CDFC0F8CE83BFEB37615EA247`; Stage 7.3F/7.3G accepted baseline: `BEFB7194C18D6F265BD3C90FA2C53222F8BE4457003F6F6FFA9C93EFA006811A`) | Stage 7.3B & Stage 7.3F/7.3G hash check |

---

## 4. Workspace Version-Control Inspection & Recommended Git Baseline Procedure

### 4.1 Verified VCS State & Root Cause of Missing `.git`
- **Direct Check Results:**
  - `git rev-parse --show-toplevel` $\rightarrow$ `fatal: not a git repository (or any of the parent directories): .git`
  - `Test-Path .git` $\rightarrow$ `False` | `Test-Path ..\.git` $\rightarrow$ `False`
- **Why No `.git` Directory Exists:**
  - Root workspace artifacts (`.aistudio/` entries in [`.gitignore`](../.gitignore) and [`.dockerignore`](../.dockerignore), `metadata.json`, `09-12-2026` base files, plus root-level zip archives and delivery snapshot directories) demonstrate that this workspace was created from a **Google AI Studio / local workspace download or unpack**, iterated directly on disk across Stages 1–8A, and never initialized with `git init`.
- **Critical Hygiene Findings in Root Directory Before Any `git init`:**
  - [`.gitignore`](../.gitignore) currently excludes `node_modules/`, `dist/`, `.env`, `.env.*` (`!.env.example`), `.firebase/`, `.aistudio/`, `/data/`, `*.sqlite*`, `*.db*`, `*.log`, `.DS_Store`, `/Krishna-Dental-Clinic/`, and legacy scratch items.
  - However, the following **non-runtime / heavy snapshot artifacts** sit in the workspace root and are **not** ignored by `.gitignore`:
    - `krishna-dental-clinic-clean.zip` (`6.80 MB`)
    - `krishna-dental-clinic-updated-clean.zip` (`8.55 MB`)
    - `dental-3d-particles-4k.png` (`5.39 MB`, unreferenced root media)
    - `client-delivery-20261211-141706/` (`2,093` files)
    - `client-delivery-20261211-142133/` (`2,093` files)
    - `client-delivery-20261211-142416/` (`2,093` files)
    - `FINAL-CLIENT-DELIVERY-20261211-142654/` (`2,094` files)

### 4.2 Recommended Git Baseline Procedure *(Do Not Execute Without Explicit Approval)*
Execute this sequence **only after** obtaining explicit approval to create the release repository:

1. **Move Non-Source Archives & Delivery Folders Out of the Repo Root:**
   - Move `krishna-dental-clinic-clean.zip`, `krishna-dental-clinic-updated-clean.zip`, `dental-3d-particles-4k.png`, `client-delivery-20261211-*`, and `FINAL-CLIENT-DELIVERY-20261211-142654` to an external archive folder outside the workspace (preventing >100 MB / >8,000 duplicate files from bloating Git history).
2. **Audit Exclusion Rules & Secret Hygiene Before Initialization:**
   - Confirm no `.env`, `.env.local`, `.env.staging`, `.env.production`, `*.pem`, `*.crt`, `*.key`, `checkpoint*.json`, or `rejects*.jsonl` exist anywhere inside workspace directories (`Get-ChildItem -Recurse -Force -Include .env*,*.pem,*.key,*.crt`).
   - Confirm `.gitignore` continues ignoring `node_modules/`, `dist/`, `/data/`, `*.sqlite*`, `*.db*`, `.env`, `.env.*` (`!.env.example`), and `*.log` (and add `*.zip` / `*.pem` / `*.key` / `client-delivery-*/` / `FINAL-CLIENT-DELIVERY-*/` if desired as defense-in-depth).
3. **Initialize Repository & Inspect Ignored vs Candidate Files (`git init`):**
   ```powershell
   git init -b main
   git status --short --ignored
   ```
   - Visually verify **zero** database files (`data/clinic-bookings.sqlite`), **zero** `dist/` build files, **zero** `node_modules/`, and **zero** `.env*` secret files appear in the untracked/to-be-staged list. Only `.env.example` should appear for env templates.
4. **Stage Clean Baseline Selectively & Re-Verify Pre-Commit Diff:**
   ```powershell
   git add .dockerignore .env.example .gitignore .node-version AGENTS.md DESIGN.md README.md index.html metadata.json package.json package-lock.json tsconfig.json vite.config.ts server.ts src server supabase tests docs .agents
   git diff --cached --stat
   ```
   - Search staged content for accidental secrets (`git grep -iE "BEGIN (RSA |EC |)PRIVATE KEY|sk_live_|re_[A-Za-z0-9]|postgres://.*:.*@" --cached` $\rightarrow$ must return 0 real secrets).
5. **Run Pre-Tag Verification & Commit Clean Baseline:**
   ```powershell
   npm run lint
   npm run build
   npx tsx --test tests/*.test.ts
   git commit -m "chore(release): Stage 7.3C verified application and governance baseline"
   git tag -a stage-7.3c-baseline -m "Verified Stage 7.3B PG18 + Stage 7.3C governance baseline"
   ```
   - Configure remote (`git remote add origin <APPROVED_REPO_URL>`) and push only after verifying repository visibility (**Private** recommended) and branch protection rules.
