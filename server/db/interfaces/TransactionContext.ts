import type { BookingRepository } from './BookingRepository.ts';
import type { PortalRepository } from './PortalRepository.ts';

/**
 * Driver-neutral database transaction handle.
 *
 * INVARIANTS FOR ADAPTER IMPLEMENTATIONS (Stage 3 & Stage 4):
 * 1. Ownership & Lifecycle: One connection/transaction scope per active `TransactionContext`.
 *    No nested transactions are supported; callers must execute multi-step work within a
 *    single top-level transaction boundary (`DatabaseRuntime.withTransaction`).
 * 2. Safe Cleanup: On any thrown error or explicit `rollback()`, the underlying driver handle
 *    must roll back changes (ignoring secondary rollback errors if the socket broke) and release
 *    the checked-out client immediately.
 * 3. Strict Lock Ordering (Deadlock Prevention):
 *    - Table hierarchy: Always lock parent `appointments` rows (`FOR UPDATE` in PostgreSQL)
 *      BEFORE inspecting, inserting, or updating child `payments` or `payment_audit_log` rows.
 *    - Advisory locks: When acquiring multiple quota locks (e.g., IP daily limit and phone
 *      active-booking limit), PostgreSQL implementations must use transaction-scoped
 *      `pg_advisory_xact_lock` (never session locks) in a fixed, deterministic order
 *      (IP quota lock namespace before phone quota lock namespace).
 */
export interface TransactionContext {
  readonly isActive: boolean;
  readonly bookings: BookingRepository;
  readonly portals: PortalRepository;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}
