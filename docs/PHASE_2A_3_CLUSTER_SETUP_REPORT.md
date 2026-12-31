# Phase 2A.3 — Isolated Native PostgreSQL 18.4 Scratch Cluster Setup Report

**Setup Date:** 2026-12-11  
**Approved Path:** Path B — Native User-Space Scratch Cluster (`127.0.0.1:55432`)  
**Migration / Test Status:** Cluster initialized, started, and verified for isolation. Phase 2A.3 SQL migrations (`0001`, `0002`), `kdc_app` role activation, RLS tests, and query-wrapper tests have **NOT** been executed yet (awaiting review). Active SQLite application (`server.ts`, `server/bookingsDb.ts`) remains untouched.

---

## 1. Environment & Cluster Summary

| Property | Verified Result |
| :--- | :--- |
| **PostgreSQL Version** | `PostgreSQL 18.4 on x86_64-windows, compiled by msvc-19.44.35227, 64-bit` (`C:\Program Files\PostgreSQL\18\bin`) |
| **Scratch Data Directory** | `C:\Users\sivas\AppData\Local\Temp\kdc-pg18-scratch-data` (freshly created; no pre-existing dir overwritten) |
| **Log File** | `C:\Users\sivas\AppData\Local\Temp\kdc-pg18-scratch-data\postgres-scratch.log` |
| **Host & Port Binding** | `127.0.0.1:55432` ONLY (`listen_addresses = '127.0.0.1'`, `port = 55432`, PID `11412`; zero external/wildcard `0.0.0.0` binding) |
| **Authentication Method** | `scram-sha-256` (`--auth-local=scram-sha-256 --auth-host=scram-sha-256`); random password generated strictly in PowerShell memory via temp ACL-restricted `--pwfile` deleted immediately after `initdb.exe` (`PW_FILE_CLEANED => True`) |
| **Test Database** | `kdc_test_db` created (`OWNER kdc_test_admin`), UTF-8 encoding |
| **Test Superuser Role** | `kdc_test_admin` (isolated to scratch cluster only) |
| **Windows Service Registration** | **None** (process started in user space via `pg_ctl.exe`; no Windows service registered) |

---

## 2. Preflight, Startup & Isolation Verification Output

1. **Preflight Checks (`Step 1`):**
   - `initdb.exe`, `pg_ctl.exe`, `psql.exe`, and `pg_isready.exe` all verified at version `PostgreSQL 18.4`.
   - Port `55432` verified free (`PORT_55432 => FREE`).
   - Scratch directory verified absent prior to initialization.
   - Host service `postgresql-x64-18` verified `Running`.
2. **Initialization & Startup (`Steps 2–3`):**
   - `initdb.exe` completed cleanly with checksums enabled (`UTF8`, `scram-sha-256`).
   - `pg_ctl.exe` started cleanly (`waiting for server to start.... done / server started`).
   - Temporary `--pwfile` verified removed (`PW_FILE_CLEANED => True`).
3. **Isolation & Connectivity Verification (`Steps 4–5`):**
   - `pg_isready.exe -h 127.0.0.1 -p 55432 -U kdc_test_admin -d postgres` → `127.0.0.1:55432 - accepting connections`.
   - `CREATE DATABASE kdc_test_db OWNER kdc_test_admin;` → `CREATE DATABASE`.
   - Verification query on `kdc_test_db`:
     - `version`: `PostgreSQL 18.4 on x86_64-windows, compiled by msvc-19.44.35227, 64-bit`
     - `current_database`: `kdc_test_db`
     - `current_user`: `kdc_test_admin`
     - `inet_server_addr`: `127.0.0.1`
     - `inet_server_port`: `55432`
   - Listening socket check (`5432` & `55432`):
     - `0.0.0.0:5432` / `:::5432` → PID `1600` (existing `postgresql-x64-18` service unchanged)
     - `127.0.0.1:55432` → PID `11412` (scratch cluster, loopback only)
   - `Get-Service postgresql-x64-18` → `Running (Automatic)` — untouched, uninspected, and unmodified.
4. **Skipped / Deferred Steps (By Design):**
   - `0001_initial_schema.sql`, `0002_rls_and_role.sql`, `kdc_app` activation, RLS verification, and `pgConnection.ts` wrapper tests were **not** executed in this setup step.
   - Note on non-persistent shell credentials: Per Safeguard #10, `$AdminPass` existed only inside the initialization PowerShell process and was cleared on exit. For the upcoming Phase 2A.3 validation step across isolated tool invocations, either run validation with a freshly initialized scratch cycle in a single PowerShell session or supply an operator-held password variable for `kdc_test_admin`.

---

## 3. Starting, Stopping & Cleanup Commands

### Check Status
```powershell
& 'C:\Program Files\PostgreSQL\18\bin\pg_ctl.exe' -D (Join-Path $env:TEMP 'kdc-pg18-scratch-data') status
& 'C:\Program Files\PostgreSQL\18\bin\pg_isready.exe' -h 127.0.0.1 -p 55432
```

### Start Scratch Cluster
```powershell
$scratchDir = Join-Path $env:TEMP 'kdc-pg18-scratch-data'
$logFile    = Join-Path $scratchDir 'postgres-scratch.log'
& 'C:\Program Files\PostgreSQL\18\bin\pg_ctl.exe' -D $scratchDir -l $logFile -o '-h 127.0.0.1 -p 55432' start
```

### Stop Scratch Cluster
```powershell
$scratchDir = Join-Path $env:TEMP 'kdc-pg18-scratch-data'
& 'C:\Program Files\PostgreSQL\18\bin\pg_ctl.exe' -D $scratchDir -m fast stop
```

### Cleanup Commands *(Do NOT run automatically — run only after validation & explicit approval)*
```powershell
$scratchDir = Join-Path $env:TEMP 'kdc-pg18-scratch-data'
if (Test-Path $scratchDir) {
  & 'C:\Program Files\PostgreSQL\18\bin\pg_ctl.exe' -D $scratchDir -m immediate stop 2>$null
  Remove-Item -Recurse -Force $scratchDir
}
Remove-Item Env:PGPASSWORD, Env:TEST_ADMIN_DATABASE_URL, Env:TEST_DATABASE_URL, Env:SUPABASE_DB_CA_PATH -ErrorAction SilentlyContinue
```

---

## 4. Safeguards Confirmation

- `postgresql-x64-18` service, its port (`5432`), data directory, and `pg_hba.conf` were untouched.
- Zero unrelated host databases were inspected.
- Zero passwords or connection URLs containing credentials were saved to `.env`, source files, Git, or reports.
- `server.ts`, `server/bookingsDb.ts`, active SQLite database, routes, and frontend code remain unchanged.
