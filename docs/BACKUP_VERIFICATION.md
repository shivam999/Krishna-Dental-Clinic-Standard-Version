# BACKUP_VERIFICATION.md — Off-Host Encrypted Database Backup Plan & Evidence

**Verified:** 2026-12-31 (Phase 1 / Phase 2 Gate)  
**Source Database (Untouched):** `c:\Users\sivas\Documents\Workspace-AntiGravity-IDE\data\clinic-bookings.sqlite`  
**Source SHA-256 (Pre & Post Verification):** `BEFB7194C18D6F265BD3C90FA2C53222F8BE4457003F6F6FFA9C93EFA006811A`

---

## 1. Backup Location, Encryption & Retention Policy

- **Off-Repository Backup Path:** `C:\Users\sivas\Backups\KrishnaDentalClinic\20261231\clinic-bookings-20261231.zip.enc` (`8,363` bytes)
  - **Encrypted Archive SHA-256:** `EF86A9D362249ABC6658CE8B07A6C018CF4A0B9652FE6B0A1C61CB44A85EC4A3`
- **Encryption Standard:** **AES-256-GCM** (random 256-bit key, 96-bit IV, 128-bit auth tag).
- **Key Protection:** Random 32-byte key wrapped with **Windows DPAPI (`DataProtectionScope.CurrentUser`)** at `C:\Users\sivas\Backups\KrishnaDentalClinic\20261231\clinic-bookings-20261231.key.dpapi` (stored strictly outside any Git repository).
- **Recommended Off-Host & Retention Policy:**
  - Keep **daily encrypted snapshots for 7 days**, **weekly snapshots for 4 weeks**, and **pre-migration/pre-cutover snapshots for 90 days**.
  - Replicate the `.zip.enc` file (separate from the `.key.dpapi` or passphrase) to clinic-owned encrypted cloud storage (e.g., private clinic Google Drive / OneDrive vault with 2FA) for true off-device disaster recovery.

---

## 2. Restoration Test Results (Executed 2026-12-31)

| Step | Verification | Result |
| --- | --- | --- |
| 1. Snapshot parity | Read-only staged copy SHA-256 vs live `clinic-bookings.sqlite` | **MATCH** (`BEFB7194...`) |
| 2. AES-256-GCM + DPAPI decryption | Decrypted `.zip.enc` into isolated `$env:TEMP` folder | **PASS** (`ZIP_ROUNDTRIP_MATCH: True`) |
| 3. SQLite `PRAGMA integrity_check` | Opened restored DB read-only via `node:sqlite` | **`{"integrity_check":"ok"}`** |
| 4. Schema & row verification | Verified all 9 tables (`appointments`, `clinical_records`, `desk_config`, `desk_sessions`, `ip_daily_bookings`, `payment_audit_log`, `payments`, `portal_accounts`, `portal_sessions`) and `appointments` row count (`1`) | **PASS** |
| 5. Temp cleanup & live DB check | Deleted temporary decrypted folder; re-hashed live `data/clinic-bookings.sqlite` | **UNCHANGED** (`BEFB7194...`) |
