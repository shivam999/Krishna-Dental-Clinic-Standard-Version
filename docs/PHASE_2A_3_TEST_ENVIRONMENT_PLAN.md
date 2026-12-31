# Phase 2A.3 — Isolated PostgreSQL 18 Test Environment Plan

**Plan Date:** 2026-12-11  
**Status:** **PENDING USER APPROVAL** — No containers, clusters, databases, roles, credentials, or files outside documentation were created or started.  
**Active Application Status:** **SQLite Preserved** — `server.ts`, `server/bookingsDb.ts`, Clinic Desk auth, booking routes, and existing Windows service `postgresql-x64-18` remain completely untouched.

---

## 1. Host Environment Inspection Results

Read-only inspection of the workstation established the following verified baseline:

| Component | Verified State | Notes |
| :--- | :--- | :--- |
| **Docker CLI (`docker.exe`)** | **Not Installed / Not in `PATH`** | `Get-Command docker` returned nothing; `C:\Program Files\Docker\Docker\Docker Desktop.exe` does not exist (`False`). |
| **Docker Windows Service** | **Not Present** | `Get-Service *docker*` returned zero services; `podman` and `nerdctl` are also absent. (`%LOCALAPPDATA%\Docker` folder exists on disk, and `wsl.exe` is present.) |
| **Existing Host PostgreSQL** | `postgresql-x64-18` **Running** (`v18.4`) | Bound to `0.0.0.0:5432` and `:::5432` (PID `1600`). Binaries present at `C:\Program Files\PostgreSQL\18\bin`. **Must NOT be modified or probed.** |
| **Candidate Isolated Port** | **`127.0.0.1:55432`** | Verified **unbound / free** (`Get-NetTCPConnection` on `5433` and `55432` returned zero listeners). |

### Prerequisite Blocker & Two Approved Paths
Because **Docker Desktop is NOT installed or running**, the containerized PostgreSQL plan (**Path A**) cannot run until you install and start Docker Desktop. Alternatively, **Path B** outlines a disposable user-space PostgreSQL 18.4 cluster using the existing binaries into a temporary scratch folder (`127.0.0.1:55432`) that leaves the Windows `postgresql-x64-18` service, its data directory, and its `pg_hba.conf` completely untouched. **Neither path will be executed without your explicit approval.**

---

## 2. Architecture of the Isolated Test Environment (Path A — Disposable Docker Container)

When Docker Desktop is installed and running, the disposable test environment isolates every boundary:

| Property | Configuration | Isolation Guarantee |
| :--- | :--- | :--- |
| **Container Name** | `kdc-pg18-test` | Completely separate Linux container (`postgres:18`); zero shared PID, filesystem, or config with host Windows `postgresql-x64-18`. |
| **Published Socket** | `127.0.0.1:55432:5432` | Bound strictly to loopback (`127.0.0.1`); avoids host port `5432` collision and rejects external LAN connections. |
| **Dedicated Test Database** | `kdc_test_db` | Synthetic schema and synthetic clinic test data only; zero production or personal records. |
| **Dedicated Test Admin** | `kdc_test_admin` (`POSTGRES_USER`) | Exists solely inside `kdc-pg18-test`; password generated randomly in memory per test session (never hardcoded or committed). |
| **Application Runtime Role** | `kdc_app` | Provisioned by `0002_rls_and_role.sql` (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`), activated out-of-band with an ephemeral random test password only inside `kdc_test_db`. |
| **Storage Strategy** | Named disposable volume `kdc_pg18_test_vol` *(or ephemeral `--tmpfs`)* | Dedicated solely to `kdc-pg18-test`; explicitly removed during cleanup (`docker volume rm`) so zero test data persists. |
| **Strict TLS Support (`pgConnection.ts`)** | Container-local `openssl` ephemeral CA + server cert (`ssl=on`) | Generates a throwaway test Root CA inside the container, copies `test-root.crt` into `%TEMP%\kdc-pg18-test-certs`, and sets `SUPABASE_DB_CA_PATH` so `pgConnection.ts` runs with `rejectUnauthorized: true` against real PostgreSQL 18 TLS without weakening TLS verification. |

---

## 3. Proposed PowerShell Commands (Path A — Run ONLY After Docker Desktop Is Installed & Approved)

> **Warning:** Commands below are **NOT executed**. Passwords are generated dynamically in PowerShell memory (`$AdminPass`, `$AppPass`) and exist only for the active shell session.

### Step 3.1 — Generate Ephemeral Session Secrets & Scratch Cert Directory
```powershell
# Generate random high-entropy passwords strictly in shell memory (never written to source/Git)
Add-Type -AssemblyName System.Security
function New-RandomToken {
  $bytes = New-Object byte[] 24
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return ([Convert]::ToBase64String($bytes) -replace '[+/=]', '')
}

$AdminPass = New-RandomToken
$AppPass   = New-RandomToken
$CertDir   = Join-Path $env:TEMP 'kdc-pg18-test-certs'
New-Item -ItemType Directory -Force -Path $CertDir | Out-Null
```

### Step 3.2 — Provision Throwaway TLS Certs & Start Isolated `postgres:18` Container
```powershell
# Generate ephemeral self-signed CA + server cert inside a disposable helper container (zero host OpenSSL dependency)
docker run --rm -v "${CertDir}:/certs" postgres:18 bash -c @"
set -euo pipefail
openssl req -new -x509 -days 2 -nodes -text -out /certs/test-root.crt \
  -keyout /certs/test-root.key -subj "/CN=kdc-test-ca"
openssl req -new -nodes -text -out /certs/server.csr \
  -keyout /certs/server.key -subj "/CN=localhost" \
  -addext "subjectAltName = DNS:localhost,IP:127.0.0.1"
openssl x509 -req -in /certs/server.csr -days 2 -CA /certs/test-root.crt \
  -CAkey /certs/test-root.key -CAcreateserial -out /certs/server.crt \
  -copy_extensions copy
chown 999:999 /certs/server.key /certs/server.crt /certs/test-root.crt
chmod 600 /certs/server.key
rm -f /certs/test-root.key /certs/server.csr /certs/test-root.srl
"@

# Create dedicated disposable volume and launch isolated PostgreSQL 18 container on 127.0.0.1:55432
docker volume create kdc_pg18_test_vol

docker run -d `
  --name kdc-pg18-test `
  -p 127.0.0.1:55432:5432 `
  -v kdc_pg18_test_vol:/var/lib/postgresql/data `
  -v "${CertDir}:/etc/postgresql/certs:ro" `
  -e POSTGRES_USER=kdc_test_admin `
  -e POSTGRES_PASSWORD=$AdminPass `
  -e POSTGRES_DB=kdc_test_db `
  postgres:18 `
  -c ssl=on `
  -c ssl_cert_file=/etc/postgresql/certs/server.crt `
  -c ssl_key_file=/etc/postgresql/certs/server.key `
  -c ssl_ca_file=/etc/postgresql/certs/test-root.crt
```

### Step 3.3 — Verify Readiness & Configure Session Environment Variables (In-Memory Only)
```powershell
# Wait for isolated container health without touching host PostgreSQL on port 5432
do {
  Start-Sleep -Seconds 1
  docker exec kdc-pg18-test pg_isready -h 127.0.0.1 -p 5432 -U kdc_test_admin -d kdc_test_db
} while ($LASTEXITCODE -ne 0)

# Set ephemeral environment variables strictly in current PowerShell session (NEVER .env or committed files)
$env:SUPABASE_DB_CA_PATH     = Join-Path $CertDir 'test-root.crt'
$env:TEST_ADMIN_DATABASE_URL = "postgresql://kdc_test_admin:${AdminPass}@127.0.0.1:55432/kdc_test_db"
$env:TEST_DATABASE_URL       = "postgresql://kdc_app:${AppPass}@127.0.0.1:55432/kdc_test_db"
$env:TEST_APP_LOGIN_PASS     = $AppPass   # Used solely out-of-band during test role activation SQL
```

> **Optional Non-Docker Alternative (Path B — Native Scratch Cluster):**
> If installing Docker Desktop is undesirable, the same strict isolation pattern can run via existing PostgreSQL 18.4 binaries using `initdb.exe -D "$env:TEMP\kdc-pg18-scratch-data" -U kdc_test_admin` and `pg_ctl.exe -D "$env:TEMP\kdc-pg18-scratch-data" -o "-h 127.0.0.1 -p 55432" start`. Note that Windows `postgresql-x64-18` binaries do not bundle `openssl.exe` on `PATH` for generating throwaway TLS certs unless an external certificate is supplied, making **Docker Desktop (Path A)** cleaner for testing full `pgConnection.ts` strict TLS (`rejectUnauthorized: true`).

---

## 4. Proposed Cleanup Commands (Post-Validation Teardown)

```powershell
# 1. Stop and remove disposable container & test volume
docker rm -f kdc-pg18-test
docker volume rm kdc_pg18_test_vol

# 2. Remove ephemeral scratch TLS certificates
Remove-Item -Recurse -Force (Join-Path $env:TEMP 'kdc-pg18-test-certs') -ErrorAction SilentlyContinue

# 3. Clear session-only environment variables and secrets
Remove-Item Env:SUPABASE_DB_CA_PATH, Env:TEST_ADMIN_DATABASE_URL, Env:TEST_DATABASE_URL, Env:TEST_APP_LOGIN_PASS -ErrorAction SilentlyContinue
Clear-Variable AdminPass, AppPass -ErrorAction SilentlyContinue
```

---

## 5. Data Retention vs. Destruction Matrix

| Artifact / Asset | Retained or Destroyed on Cleanup? | Rationale |
| :--- | :---: | :--- |
| **Container `kdc-pg18-test`** | **Destroyed** | Removed permanently via `docker rm -f`. |
| **Volume `kdc_pg18_test_vol` & all synthetic rows/roles** | **Destroyed** | Removed permanently via `docker volume rm`; zero synthetic bookings, `kdc_test_admin`, or `kdc_app` credentials persist. |
| **Scratch TLS certs (`%TEMP%\kdc-pg18-test-certs`)** | **Destroyed** | Deleted after tests complete; never committed to workspace or Git. |
| **PowerShell session env vars & passwords** | **Destroyed** | Cleared immediately on cleanup and discarded automatically when shell exits. |
| **Host Windows service `postgresql-x64-18`, data dir, & `pg_hba.conf`** | **Untouched / Retained** | Never connected to, inspected, restarted, or altered in any step. |
| **Application SQLite DB (`server.ts`, `bookingsDb.ts`) & migrations (`0001`, `0002`)** | **Retained** | Workspace source and SQLite baseline remain intact. |
| **Validation Reports (`docs/*.md`) & Test Output** | **Retained** | Phase 2A.3 validation evidence preserved in documentation (with zero secrets). |

---

## 6. Safeguard Confirmation & Next Step

- **Confirmed Non-Actions:** No container was started, no credentials were created, host `postgresql-x64-18` was untouched, no `pg_hba.conf` was changed, SQLite remains active, and Phase 2A.3 tests have not been executed.
- **Decision Requested Before Proceeding:**
  1. Confirm whether you want to **install/start Docker Desktop** so **Path A** can be executed cleanly (including strict TLS testing); **or**
  2. Confirm whether you prefer **Path B** (disposable user-space `initdb` cluster on `127.0.0.1:55432`) or providing an external disposable PostgreSQL 18 `TEST_ADMIN_DATABASE_URL`.
