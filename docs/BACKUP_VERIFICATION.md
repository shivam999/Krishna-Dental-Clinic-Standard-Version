# BACKUP_VERIFICATION.md — Out-of-Repo & Off-Host Database Backup Strategy

**Verified:** 2026-12-31 (Updated 2027-01-01)  
**Source Database (Untouched):** `c:\Users\sivas\Documents\Workspace-AntiGravity-IDE\data\clinic-bookings.sqlite`  
**Source SHA-256 (Pre & Post Verification):** `BEFB7194C18D6F265BD3C90FA2C53222F8BE4457003F6F6FFA9C93EFA006811A`

---

## 1. Current Backup Status (Same-Host / Out-of-Repo)

> [!IMPORTANT]
> The current `C:\Users\sivas\Backups\KrishnaDentalClinic\20261231\` backup resides **outside the Git repository** on the local `C:` drive, **not on a separate physical device or off-host location**. A local `C:` drive failure or ransomware event would still affect both `data/` and `C:\Users\sivas\Backups\`. True off-host replication is required before production launch.

- **Out-of-Repo Same-Host Path:** `C:\Users\sivas\Backups\KrishnaDentalClinic\20261231\clinic-bookings-20261231.zip.enc` (`8,363` bytes)
  - **Encrypted Archive SHA-256:** `EF86A9D362249ABC6658CE8B07A6C018CF4A0B9652FE6B0A1C61CB44A85EC4A3`
- **Encryption Standard:** **AES-256-GCM** (random 256-bit key, 96-bit IV, 128-bit auth tag).
- **Key Protection:** Random 32-byte key wrapped with **Windows DPAPI (`DataProtectionScope.CurrentUser`)** at `C:\Users\sivas\Backups\KrishnaDentalClinic\20261231\clinic-bookings-20261231.key.dpapi` (stored strictly outside any Git repository).

---

## 2. Required True Off-Host Backup Strategy (Separate Device / Encrypted Cloud)

1. **Separate Physical Device (Immediate Clinic Control):**
   - Copy `clinic-bookings-YYYYMMDD.zip.enc` weekly (and before any migration) onto an **encrypted USB drive / BitLocker external SSD** kept offline in clinic custody.
   - Store the recovery passphrase/key separately (e.g., clinic password manager) because **DPAPI keys are tied to this Windows user/machine** and cannot decrypt on another machine without exporting a passphrase-wrapped backup.
2. **Encrypted Cloud Vault (Pre-Launch Production Target):**
   - Replicate encrypted `.zip.enc` (and future production `pg_dump --format=custom` AES-256 encrypted archives) to a **clinic-owned private cloud bucket or 2FA-protected drive** (e.g., Cloudflare R2 / AWS S3 `ap-south-1` with SSE + client-side encryption, or private clinic Drive) separate from Render & Supabase.
3. **Retention Policy:**
   - **Daily snapshots:** 7 days · **Weekly snapshots:** 4 weeks · **Pre-migration / cutover snapshots:** 90 days.

---

## 2. Restoration Test Results (Executed 2026-12-31)

| Step | Verification | Result |
| --- | --- | --- |
| 1. Snapshot parity | Read-only staged copy SHA-256 vs live `clinic-bookings.sqlite` | **MATCH** (`BEFB7194...`) |
| 2. AES-256-GCM + DPAPI decryption | Decrypted `.zip.enc` into isolated `$env:TEMP` folder | **PASS** (`ZIP_ROUNDTRIP_MATCH: True`) |
| 3. SQLite `PRAGMA integrity_check` | Opened restored DB read-only via `node:sqlite` | **`{"integrity_check":"ok"}`** |
| 4. Schema & row verification | Verified all 9 tables (`appointments`, `clinical_records`, `desk_config`, `desk_sessions`, `ip_daily_bookings`, `payment_audit_log`, `payments`, `portal_accounts`, `portal_sessions`) and `appointments` row count (`1`) | **PASS** |
| 5. Temp cleanup & live DB check | Deleted temporary decrypted folder; re-hashed live `data/clinic-bookings.sqlite` | **UNCHANGED** (`BEFB7194...`) |
