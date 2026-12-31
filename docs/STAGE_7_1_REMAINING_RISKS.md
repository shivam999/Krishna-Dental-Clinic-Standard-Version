# Krishna Dental Clinic — Stage 7.1: Remaining Risks & Unverified Conditions

> [!NOTE]
> **Historical Snapshot (Superseded by [`STAGE_7_3B_RISK_REGISTER.md`](./STAGE_7_3B_RISK_REGISTER.md)):** Records residual risks as of Stage 7.1 prior to Stage 7.2 (`RSK-01..03` closed), Stage 7.3A, and Stage 8A Phase 0. Consult [`STAGE_7_3B_RISK_REGISTER.md`](./STAGE_7_3B_RISK_REGISTER.md) for the active release risk register.

---

## 1. Risks Requiring Local Code/Doc Fixes Before Staging Provisioning

| Risk ID | Risk Description | Linked Finding | Mitigation Before Staging |
| :--- | :--- | :--- | :--- |
| **RSK-01** | **Runbook Env Templates Crash Production Boot (`RATE_LIMIT_ALLOW_MEMORY` omitted):** Operators following Options A/B/C in `PRODUCTION_DEPLOYMENT_RUNBOOK.md` or Section 2 of `RENDER_DEPLOYMENT_RUNBOOK.md` omit `RATE_LIMIT_ALLOW_MEMORY=true` and portal/IP-hash keys, triggering immediate startup failure under `STG-AUD-05`. | `AUD71-03` | Patch both runbooks, remove contradictory `"Pending Approval"` sections, align `.env.example` (`WHATSAPP_API_VERSION`), and fix `STAGE_7_*` doc accuracy (`REDIS_POOL_MAX` = `1..32, default 8`). |
| **RSK-02** | **Partial Multi-Cert CA Validation in PG Loader:** `loadAndValidateCaPem()` validates only `firstCertMatch[0]`; a malformed secondary certificate inside a Supabase CA bundle passes config parsing. | `AUD71-02` | Iterate all PEM blocks with `/g` + `crypto.X509Certificate` and add regression test. |
| **RSK-03** | **Silent Multi-Replica Degradation on Redis Outage / ACL Error:** With `RATE_LIMIT_FAIL_CLOSED` defaulting to `false`, Redis ACL `EVAL` denials (`PING` passes, `EVAL` fails) or runtime Redis outages silently fall back to process-local `MemoryRateLimiter`. | `AUD71-01` | Document `RATE_LIMIT_FAIL_CLOSED=true` trade-offs, require alerting on `[RATE LIMITER] Redis backend error`, and verify Redis ACL `EVAL` permissions in staging. |

---

## 2. Infrastructure Risks Unverified Locally (Staging Validation Mandatory)

1. **Supavisor `:6543` WAN Latency vs `5000ms` Statement/Query Timeouts:**
   - Local tests ran against loopback PG18 (`127.0.0.1:55433`) with sub-millisecond RTT. Under real WAN routing to Supabase Supavisor `:6543`, cold pooler handshakes, lock contention, or multi-statement portal payment transactions must be stress-tested against `PG_QUERY_TIMEOUT_MS=5000` (`kdc_app` `statement_timeout='5000ms'`, `lock_timeout='3000ms'`) and `idleErrorCount` under idle backend recycling.
   - Migration CLI runs over WAN must verify `PG_QUERY_TIMEOUT_MS=30000` suffices for 250-row batches on `MIGRATION_DATABASE_URL` (`:5432`).
2. **Real Managed TLS Redis Proxy Protocol & ACL Compliance:**
   - Custom `RespRedisClient` was tested against a local Node `tls` mock, not a live managed Redis provider (Upstash / Render Key Value / Redis Cloud / Memorystore). Real proxy edge cases—TLS ALPN/SNI behavior, idle server-side socket drops (`idleSockets` cleanup), IP SANs vs hostnames, `/db > 0` `SELECT` errors on single-DB serverless Redis, and ACL `EVAL` permissions—remain staging-only checks.
3. **Combined Multi-Process `server.ts` + `PostgresDatabaseRuntime` + TLS Redis Concurrency:**
   - Existing `securityRemediation.test.ts` multi-instance `server.ts` test uses SQLite + plaintext Redis; existing `runtimeIntegration.test.ts` live PG18 `server.ts` E2E test passes `RATE_LIMIT_ALLOW_MEMORY=true` (bypassing Redis); and existing `stage7Remediation.test.ts` tests `PostgresDatabaseRuntime` cooldown components separately. Two concurrent live `server.ts` OS processes connected to **both** shared PG `:6543` and shared TLS Redis (`RATE_LIMIT_FAIL_CLOSED` true & false, plus concurrent `RetentionScheduler` startup race) have **not** yet executed together.
4. **Reverse Proxy Header Stripping & `TRUST_PROXY` Topology:**
   - Loopback tests pass spoofed `TRUST_PROXY=loopback`. Real staging ingress (`Render` / `Railway` / CDN / ALB) must be tested live so `X-Forwarded-For` stripping and proxy CIDR matching isolate patient IPs accurately without allowing header spoofing.
5. **Graceful `SIGTERM` Budget Under Platform `SIGKILL` (`AUD71-04`):**
   - Defaults (`6500ms + 2500ms = 9000ms`) sit within `1s` of a strict `10s` container kill limit, and `finish(true)` awaits `rateLimiter.close()` + `activeRuntime.close(2500)` sequentially *after* `forceTimer`. Real active-request cancellation under Supavisor latency in the staging platform orchestrator must confirm `exit 0` before `SIGKILL`.
6. **Irreversible Staging Payment Ledger Rows (`kdc_app` Privilege Design):**
   - Because `kdc_app` intentionally lacks `DELETE` on `payments` and `UPDATE`/`DELETE` on `payment_audit_log`, staging payment smoke tests append permanent financial records until the disposable staging database is truncated/re-seeded via `MIGRATION_DATABASE_URL`.
7. **Build/Runtime `PUBLIC_APP_URL` Consistency (`AUD71-07`):**
   - Verified statically (`vite.config.ts:29` vs `server.ts:2850`), not yet verified across CI/CD build + deploy stages against a real staging hostname.

---

## 3. Low-Severity Accepted Design Trade-Offs (Track Only)

- **Node Clock vs Redis `TIME` in Rate Limiter (`AUD71-06`):** Relies on container host NTP sync across replicas (`<1s` drift negligible for 10–15 minute windows).
- **Direct `process.env` Helpers (`AUD71-05`):** `getRetentionDays()`, `computeIpHashCandidates()`, and `SqliteDatabaseRuntime.purgeExpiredRecords(_nowMs)` affect programmatic custom-`env` callers, not standard `server.ts` process execution.
- **Coarse Role-Level PG RLS (`USING (true)` to `kdc_app`):** Security of multi-user portal isolation (`staff` vs `doctor`) and patient slip capability URLs rests cleanly on Express auth/RBAC middleware and 128-bit `slip_code` entropy while PG RLS prevents any `PUBLIC`/`anon`/`authenticated` PostgREST access. `kdc_app` DB credentials must remain strictly server-side.
