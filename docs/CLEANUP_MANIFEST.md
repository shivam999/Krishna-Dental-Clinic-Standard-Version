# CLEANUP_MANIFEST.md — Root Workspace Archival Inventory

**Prepared:** 2026-12-31 (Phase 2 — Proposed Cleanup Manifest)  
**Target Directory:** `c:\Users\sivas\Documents\Workspace-AntiGravity-IDE\`  
**Status:** **PENDING OWNER APPROVAL — ZERO FILES DELETED OR MOVED.**

---

## 1. Proposed Items for Removal or Off-Repo Archival

| Item | Type | Size | Last Modified | Classification | Recommended Action |
| --- | --- | ---: | --- | --- | --- |
| `client-delivery-20261211-141706\` | Folder (2,093 files) | **94.13 MB** | 2026-12-11 | Outdated Dec 11 snapshot | **Delete** (superseded by `Export-20261229` & encrypted backup) |
| `client-delivery-20261211-142133\` | Folder (2,093 files) | **94.13 MB** | 2026-12-11 | Outdated Dec 11 snapshot | **Delete** |
| `client-delivery-20261211-142416\` | Folder (2,093 files) | **94.13 MB** | 2026-12-11 | Outdated Dec 11 snapshot | **Delete** |
| `FINAL-CLIENT-DELIVERY-20261211-142654\` | Folder (2,094 files) | **94.13 MB** | 2026-12-11 | Outdated Dec 11 snapshot + zip | **Delete** |
| `krishna-dental-clinic-clean.zip` | Archive | **6.48 MB** | 2026-12-10 | Outdated Dec 10 archive | **Delete** |
| `krishna-dental-clinic-updated-clean.zip` | Archive | **8.15 MB** | 2026-12-10 | Outdated Dec 10 archive | **Delete** |
| `Krishna-Dental-Clinic-Export-20261229.zip` | Archive | **2.25 MB** | 2026-12-29 | Pre-Phase-2 Dec 29 snapshot | **Delete or move off-repo** (superseded by live `Export-20261229` Git repo) |
| `dental-3d-particles-4k.png` | Image (unreferenced) | **5.14 MB** | 2026-12-10 | Unused scratch asset (0 code references) | **Delete** |

**Total Reclaimable Space:** **~398.54 MB** across **8,376+ files**.

---

## 2. Explicitly Protected (NEVER Delete or Move in Cleanup)

- `c:\Users\sivas\Documents\Workspace-AntiGravity-IDE\data\clinic-bookings.sqlite` (and `-wal`, `-shm`)
- `c:\Users\sivas\Documents\Workspace-AntiGravity-IDE\Krishna-Dental-Clinic-Export-20261229\` (Authoritative Git repository)
- `C:\Users\sivas\Backups\KrishnaDentalClinic\20261231\` (Verified AES-256-GCM + DPAPI off-repo backup)
- Any `.env*` files if later created locally
