# Krishna Dental Clinic — Stage 7.3B: Staging Acceptance Matrix

**Purpose:** Formal Go/No-Go acceptance criteria separating **(A) Local & Isolated PG18 Pre-Staging Gates (Verified Post–Stage 7.3A)** from **(B) Live Managed Staging Gates (Pending External Provisioning Approval)**.

---

## A. Local & Isolated Scratch PG `18.4` Pre-Staging Gates (Post–Stage 7.3A)

| Gate ID | Verification Area | Evidence Source | Result |
| :--- | :--- | :--- | :---: |
| **`LOC-PRE-01`** | TypeScript strict check & production Vite build | `npm run lint` (`0` errors) & `npm run build` (`dist/index.html 6.39 kB`, exit `0`) | **PASS** |
| **`LOC-PRE-02`** | Offline test suite & Stage 7.3A env-injection regression | `npx tsx --test tests/*.test.ts` (`68 passed, 0 failed, 10 skipped`); `tests/stage7_3ARemediation.test.ts` (`4/4 pass`) | **PASS** |
| **`LOC-PRE-03`** | Fresh PostgreSQL `18.4` (`127.0.0.1:55433`, `kdc_stage73b_test`) sequential migrations `0001..0004` + idempotent `0004` re-run | `psql -v ON_ERROR_STOP=1`: `0` errors; `clinical_records_appointment_id_fkey` `confdeltype='r'`; RLS `t` on 9 tables; `kdc_app` `rolsuper=f`, `rolbypassrls=f` | **PASS** |
| **`LOC-PRE-04`** | Full live PostgreSQL `18.4` test suite post–Stage 7.3A (`127.0.0.1:55433/kdc_stage6_rehearsal`) | `npx tsx --test --test-concurrency=1 tests/*.test.ts`: **`78 passed, 0 failed, 0 skipped`** (`90,622.25ms`), plus `13/13` on `kdc_stage73b_test` | **PASS** |
| **`LOC-PRE-05`** | Workspace & host PostgreSQL safety isolation | Host PG `:5432` untouched; scratch cluster torn down & deleted (`PG_CTL_STOP_EXIT=0`); `data/clinic-bookings.sqlite` SHA-256 unchanged (`6A577803...15EA247`) | **PASS** |
| **`LOC-PRE-06`** | Remediation verification (`AUD71-01..07`, `LOC-01..05`, Stage 7.3A, Stage 8A Phase 0 `0004`) & Stage 7 connectivity source-to-runbook audit | Direct source & doc reconciliation across `server/`, `supabase/migrations/`, `vite.config.ts`, `.env.example`, `docs/STAGE_7_CONNECTIVITY_*` | **PASS** |

---

## B. Live Managed Staging Acceptance Gates (Awaiting Provisioning & Deployment Approval)

Every gate below is **Pending External Execution** and must pass **100%** in the live staging environment before any production deployment authorization.

### B.1 PostgreSQL & Supavisor (`:6543`) Gates
| Gate ID | Criterion | Verification Method | Blocking? | Status |
| :--- | :--- | :--- | :---: | :---: |
| **`STG-PG-01`** | Clean out-of-band DDL `0001` through `0006` via `:5432` `MIGRATION_DATABASE_URL` | `psql -v ON_ERROR_STOP=1` + verify nullable `appointments.patient_email`, clinical FK `ON DELETE RESTRICT`, three audit tables and their `kdc_app` SELECT/INSERT policies, and active `kdc_app` login | Yes | Pending Staging |
| **`STG-PG-02`** | Supavisor `:6543` boots as `kdc_app.<project_ref>` with `PG_ENFORCE_LEAST_PRIVILEGE=true` & `PG_VERIFY_PORTAL_TABLES=true` | Startup logs cleanly report all 12 tables, RLS enabled, required audit policies, and zero `PUBLIC`/`anon`/`authenticated` access; `MIGRATION_DATABASE_URL` absent from container env | Yes | Pending Staging |
| **`STG-PG-03`** | Strict PostgreSQL TLS & CA rejection (`AUD71-02`) | Confirm boot fails loudly with `PgConfigurationError` + sanitized error log when supplied an unrelated CA bundle | Yes | Pending Staging |
| **`STG-PG-04`** | Zero `:6543` prepared-statement errors under concurrent traffic | Parallel bookings + `/healthz` polls across `>= 2` replicas succeed cleanly (`409` on slot race) | Yes | Pending Staging |
| **`STG-PG-05`** | Stage 8A Phase 0 FK protection & RBAC live on staging PG | Doctor writes clinical record $\rightarrow$ Desk `DELETE` returns `409 Conflict`; Staff listing returns billing summary without clinical notes | Yes | Pending Staging |

### B.2 Managed Redis TLS (`rediss://`) & Multi-Replica Rate Limiting Gates
| Gate ID | Criterion | Verification Method | Blocking? | Status |
| :--- | :--- | :--- | :---: | :---: |
| **`STG-RED-01`** | Managed Redis exposes standalone/single-endpoint RESP2 on `/0` (no Cluster/Sentinel) over TLS 1.2+ (`rediss://`) under minimal 11-command ACL (`-@all +ping +eval +time +zremrangebyscore +zcard +zadd +pexpire +exists +get +set +del`) on `~kdc:staging:*` | Boot startup passes `PING` + ACL capability probe (`EVAL`, `TIME`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE`, `DEL`) + startup retention lease (`EXISTS`, `GET`, `SET`) & cleans up `__startup_probe:*` | Yes | Pending Staging |
| **`STG-RED-02`** | Shared cross-replica rate limiting (`>= 2` replicas) | `12` sequential failed `/api/desk/login` attempts distributed across replicas succeed/`401`; `13th` returns `429` | Yes | Pending Staging |
| **`STG-RED-03`** | Fail-closed HTTP `503` behavior & alert on Redis outage (`AUD71-01`) | Revoke ACL or block Redis egress temporarily $\rightarrow$ booking/login POST returns `503 RATE_LIMIT_UNAVAILABLE` (`Retry-After: 5`) + emits `[RATE LIMITER]` log alert | Yes | Pending Staging |
| **`STG-RED-04`** | Automatic recovery without container restart | Restore Redis connectivity $\rightarrow$ next `/api/appointments` / login probe returns normal `200`/`201`/`401` status | Yes | Pending Staging |

### B.3 Data Migration & Reconciliation Gates (If Seeding Staging Snapshot)
| Gate ID | Criterion | Verification Method | Blocking? | Status |
| :--- | :--- | :--- | :---: | :---: |
| **`STG-MIG-01`** | Isolated snapshot (`walBytes=0`) passes `--dry-run --reconcile` pre-flight prior to app boot | `0` validation rejects, `0` pre-flight username/email/slot collisions | Yes | Pending Staging |
| **`STG-MIG-02`** | `--execute` completes 12-table migration with `12/12` reconciliation (`PG_QUERY_TIMEOUT_MS=30000`) | Row counts, PK parity, SHA-256 table digests, paise sums, all audit history parity, and audit relationship checks `PASS` | Yes | Pending Staging |
| **`STG-MIG-03`** | Repeat `--execute` idempotency verified | Second `--execute` creates `0` duplicate audit rows and preserves identical table digests | Yes | Pending Staging |

### B.4 Origin, Proxy, Security & Operations Gates
| Gate ID | Criterion | Verification Method | Blocking? | Status |
| :--- | :--- | :--- | :---: | :---: |
| **`STG-SEC-01`** | `PUBLIC_APP_URL` build/runtime parity & SEO/CSP/HSTS headers (`AUD71-07`) | Verify HTTPS origin headers, canonical links, `/robots.txt`, `/sitemap.xml`, and `X-Robots-Tag: noindex, nofollow` on `/desk` & portals | Yes | Pending Staging |
| **`STG-SEC-02`** | Calibrated `TRUST_PROXY` real client IP isolation & origin lockdown | Send 13 login attempts from one IP with rotating forged `X-Forwarded-For` $\rightarrow$ `429` on 13th; confirm two distinct external IPs maintain independent daily quotas & direct origin bypass is blocked (`STAGE_7_CONNECTIVITY_PROXY_VALIDATION.md`) | Yes | Pending Staging |
| **`STG-SEC-03`** | Zero secret, connection string, or patient PII leaks in logs/bundles/errors | Inspect stdout/stderr startup, `4xx`/`5xx`, and client JS bundle for connection strings, tokens, PEMs, or patient phone/notes | Yes | Pending Staging |
| **`STG-OPS-01`** | `/healthz` readiness & unified `<= 9500ms` graceful `SIGTERM` drain (`AUD71-04`) | Rolling restart flips `/healthz` to `503`, closes HTTP + Redis + PG within `<= 9500ms` (`forced=false`, exit `0`) | Yes | Pending Staging |
| **`STG-OPS-02`** | Retention coordination & `RETENTION_ENABLED=false` safety | Confirm rolling restart skips duplicate retention via `5.1h` Redis cooldown & preserves `clinical_records`/`payments`-linked rows | Yes | Pending Staging |
| **`STG-OPS-03`** | Supabase backup & restore rehearsal completed before production go-live | Verify snapshot / `pg_dump` restore into test DB yields intact 12 tables, audit trails, RLS policies, and constraints | Yes | Pending Staging |

---

## C. Sign-Off Record (To Complete After Live Staging Execution)

- **Staging Provisioning Authorized By:** `Pending Approval`
- **Staging Validation Verdict:** `Pending External Staging Execution` (`Local & Isolated PG 18.4 Pre-Staging Gates: 6/6 PASS`)
- **Target Production Promotion Eligibility:** Blocked until all `STG-*` blocking gates record `PASS` with timestamps and sanitized logs.
