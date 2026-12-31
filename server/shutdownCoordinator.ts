import type { DatabaseCloseResult } from './db/types/database.types.ts';

export const DEFAULT_HTTP_DRAIN_TIMEOUT_MS = 6500;
export const DEFAULT_DB_DRAIN_TIMEOUT_MS = 2500;
export const MAX_CONTAINER_SHUTDOWN_BUDGET_MS = 9500;

export interface ShutdownBudget {
  overallDeadlineMs: number;
  httpDrainTimeoutMs: number;
  reservedTeardownMs: number;
  clampedToContainerLimit: boolean;
}

function clampTimeoutMs(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number(raw?.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

/**
 * Resolves a single unified shutdown deadline that cannot exceed container stop limits
 * (for example, Render's 10s SIGTERM-to-SIGKILL grace window) rather than stacking
 * HTTP drain, Redis teardown, and database close timeouts serially.
 */
export function resolveShutdownBudget(
  env: Record<string, string | undefined> = process.env,
  options: {
    maxContainerBudgetMs?: number;
    onWarning?: (safeMessage: string) => void;
  } = {},
): ShutdownBudget {
  const maxBudgetMs = Math.max(500, options.maxContainerBudgetMs ?? MAX_CONTAINER_SHUTDOWN_BUDGET_MS);
  const rawHttp = env.SHUTDOWN_DRAIN_TIMEOUT_MS?.trim();
  const rawDb = env.PG_SHUTDOWN_DRAIN_MS?.trim();

  const parsedHttp = rawHttp ? Number(rawHttp) : NaN;
  const parsedDb = rawDb ? Number(rawDb) : NaN;

  const requestedHttp = clampTimeoutMs(rawHttp, DEFAULT_HTTP_DRAIN_TIMEOUT_MS, 250, maxBudgetMs);
  const requestedDb = clampTimeoutMs(rawDb, DEFAULT_DB_DRAIN_TIMEOUT_MS, 250, maxBudgetMs);

  const rawRequestedSum =
    (Number.isFinite(parsedHttp) ? Math.max(250, Math.floor(parsedHttp)) : requestedHttp) +
    (Number.isFinite(parsedDb) ? Math.max(250, Math.floor(parsedDb)) : requestedDb);

  const clampedToContainerLimit = rawRequestedSum > maxBudgetMs;
  if (clampedToContainerLimit) {
    (options.onWarning ?? ((msg) => console.warn(msg)))(
      `[CONFIG WARNING] Configured shutdown budgets (${rawRequestedSum}ms combined) exceed container grace window; enforcing unified ${maxBudgetMs}ms overall shutdown deadline.`,
    );
  }

  const overallDeadlineMs = Math.min(maxBudgetMs, requestedHttp + requestedDb);
  const reservedTeardownMs = Math.min(
    requestedDb,
    Math.max(200, Math.floor(overallDeadlineMs * 0.45)),
  );
  const httpDrainTimeoutMs = Math.max(150, overallDeadlineMs - reservedTeardownMs);

  return {
    overallDeadlineMs,
    httpDrainTimeoutMs,
    reservedTeardownMs,
    clampedToContainerLimit,
  };
}

export interface GracefulShutdownReport {
  forced: boolean;
  httpTimedOut: boolean;
  redisClosed: boolean;
  redisTimedOut: boolean;
  dbClosed: boolean;
  walCheckpointed: boolean;
  walBusy: boolean;
  walFrames?: number;
  walCheckpointedFrames?: number;
  walRemainingBytes?: number;
  dbTimedOut: boolean;
  overallTimedOut: boolean;
  elapsedMs: number;
}

export interface ExecuteGracefulShutdownOptions {
  budget: ShutdownBudget;
  provider: 'sqlite' | 'postgres';
  closeHttpServer: (onClosed: () => void) => void;
  closeIdleHttpConnections?: () => void;
  forceCloseAllHttpConnections?: () => void;
  closeRateLimiter?: () => Promise<void>;
  closeDatabase: (remainingBudgetMs: number) => Promise<DatabaseCloseResult>;
  onLog?: (msg: string) => void;
  onWarn?: (msg: string) => void;
  onError?: (msg: string) => void;
}

interface TimedTaskOutcome<T> {
  status: 'resolved' | 'rejected' | 'timed_out';
  value?: T;
  error?: unknown;
}

async function runWithTimeout<T>(
  task: () => Promise<T>,
  timeoutMs: number,
): Promise<TimedTaskOutcome<T>> {
  const effectiveTimeoutMs = Math.max(1, Math.floor(timeoutMs));
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    const taskPromise = Promise.resolve().then(task);
    taskPromise.catch(() => {
      // Prevent unhandled rejection if overall timer wins first
    });

    return await Promise.race<TimedTaskOutcome<T>>([
      taskPromise.then(
        (value) => ({ status: 'resolved', value }),
        (error) => ({ status: 'rejected', error }),
      ),
      new Promise<TimedTaskOutcome<T>>((resolve) => {
        timer = setTimeout(() => {
          resolve({ status: 'timed_out' });
        }, effectiveTimeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Coordinates HTTP drain, rate-limiter/Redis close, and database teardown under ONE overall deadline.
 * Never reports success (`dbClosed=true`, `walCheckpointed=true`, `timedOut=false`) when a component times out or fails.
 */
export async function executeGracefulShutdown(
  options: ExecuteGracefulShutdownOptions,
): Promise<GracefulShutdownReport> {
  const startedAt = Date.now();
  const hardDeadlineAt = startedAt + options.budget.overallDeadlineMs;
  const log = options.onLog ?? ((msg: string) => console.log(msg));
  const warn = options.onWarn ?? ((msg: string) => console.warn(msg));
  const errorLog = options.onError ?? ((msg: string) => console.error(msg));

  let httpTimedOut = false;
  let overallTimedOut = false;

  // Step 1: Drain HTTP connections within `httpDrainTimeoutMs`, reserving teardown time inside the overall deadline
  await new Promise<void>((resolve) => {
    let settled = false;
    const finishHttp = (timedOut: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(httpTimer);
      httpTimedOut = timedOut;
      resolve();
    };

    const httpWindowMs = Math.max(
      25,
      Math.min(options.budget.httpDrainTimeoutMs, Math.max(25, hardDeadlineAt - Date.now())),
    );
    const httpTimer = setTimeout(() => {
      warn(
        `[SHUTDOWN WARNING] HTTP drain timed out after ${httpWindowMs}ms; forcing active connections closed.`,
      );
      options.forceCloseAllHttpConnections?.();
      finishHttp(true);
    }, httpWindowMs);
    httpTimer.unref?.();

    try {
      options.closeHttpServer(() => finishHttp(false));
      options.closeIdleHttpConnections?.();
    } catch (closeErr) {
      const safeName = closeErr instanceof Error ? closeErr.name : 'HttpCloseError';
      errorLog(`[SHUTDOWN] HTTP server close raised error (${safeName}).`);
      finishHttp(true);
    }
  });

  // Step 2: Run Redis/rate-limiter close and database runtime close concurrently under remaining overall budget
  const remainingForTeardownMs = Math.max(25, hardDeadlineAt - Date.now());
  const overallTimerPromise = new Promise<'OVERALL_TIMEOUT'>((resolve) => {
    const t = setTimeout(() => resolve('OVERALL_TIMEOUT'), remainingForTeardownMs);
    t.unref?.();
  });

  const redisTask = options.closeRateLimiter
    ? runWithTimeout(options.closeRateLimiter, remainingForTeardownMs)
    : Promise.resolve<TimedTaskOutcome<void>>({ status: 'resolved' });

  const dbTask = runWithTimeout(
    () => options.closeDatabase(remainingForTeardownMs),
    remainingForTeardownMs,
  );

  const raceResult = await Promise.race([
    Promise.all([redisTask, dbTask]).then(([redisOutcome, dbOutcome]) => ({
      kind: 'COMPLETED' as const,
      redisOutcome,
      dbOutcome,
    })),
    overallTimerPromise.then(() => ({ kind: 'OVERALL_TIMEOUT' as const })),
  ]);

  let redisClosed = true;
  let redisTimedOut = false;
  let dbClosed = false;
  let walCheckpointed = false;
  let walBusy = false;
  let walFrames: number | undefined;
  let walCheckpointedFrames: number | undefined;
  let walRemainingBytes: number | undefined;
  let dbTimedOut = false;

  if (raceResult.kind === 'OVERALL_TIMEOUT') {
    overallTimedOut = true;
    redisClosed = options.closeRateLimiter ? false : true;
    redisTimedOut = Boolean(options.closeRateLimiter);
    dbClosed = false;
    walCheckpointed = false;
    dbTimedOut = true;
    warn(
      `[SHUTDOWN WARNING] Overall shutdown deadline (${options.budget.overallDeadlineMs}ms) expired before resource teardown completed.`,
    );
  } else {
    const { redisOutcome, dbOutcome } = raceResult;
    if (redisOutcome.status === 'timed_out') {
      redisClosed = false;
      redisTimedOut = true;
      warn(
        `[SHUTDOWN WARNING] Redis/rate-limiter close timed out within remaining ${remainingForTeardownMs}ms shutdown budget.`,
      );
    } else if (redisOutcome.status === 'rejected') {
      redisClosed = false;
      const safeName =
        redisOutcome.error instanceof Error ? redisOutcome.error.name : 'RateLimiterCloseError';
      warn(`[SHUTDOWN WARNING] Redis/rate-limiter close failed (${safeName}).`);
    }

    if (dbOutcome.status === 'timed_out') {
      dbClosed = false;
      walCheckpointed = false;
      dbTimedOut = true;
      warn(
        `[SHUTDOWN WARNING] Database runtime (${options.provider}) close timed out within remaining ${remainingForTeardownMs}ms shutdown budget.`,
      );
    } else if (dbOutcome.status === 'rejected') {
      dbClosed = false;
      walCheckpointed = false;
      dbTimedOut = false;
      const safeName =
        dbOutcome.error instanceof Error ? dbOutcome.error.name : 'DatabaseCloseError';
      errorLog(`[SHUTDOWN] Error closing database runtime (${safeName})`);
    } else if (dbOutcome.value) {
      const dbResult = dbOutcome.value;
      dbTimedOut = Boolean(dbResult.timedOut);
      dbClosed = Boolean(dbResult.closed) && !dbTimedOut;
      walBusy = Boolean(dbResult.walBusy);
      walFrames = dbResult.walFrames;
      walCheckpointedFrames = dbResult.walCheckpointedFrames;
      walRemainingBytes = dbResult.walRemainingBytes;
      walCheckpointed = Boolean(dbResult.checkpointed) && dbClosed && !dbTimedOut;
    }
  }

  const forced = httpTimedOut || overallTimedOut;
  const anyTimedOut = httpTimedOut || redisTimedOut || dbTimedOut || overallTimedOut;

  if (options.provider === 'sqlite') {
    if (walCheckpointed && dbClosed && !anyTimedOut) {
      log(
        `[SHUTDOWN] Complete (forced=${forced}, walCheckpointed=true, dbClosed=true${
          redisClosed ? '' : `, redisClosed=${redisClosed}`
        })`,
      );
    } else {
      warn(
        '[SHUTDOWN WARNING] SQLite WAL truncation could not be verified (external reader, busy checkpoint, or shutdown timeout).',
      );
      log(
        `[SHUTDOWN] Complete (forced=${forced}, walCheckpointed=false, walBusy=${walBusy}, walFrames=${walFrames ?? 'unknown'}, walCheckpointedFrames=${walCheckpointedFrames ?? 'unknown'}, walRemainingBytes=${walRemainingBytes ?? 'unknown'}, dbClosed=${dbClosed}, timedOut=${anyTimedOut})`,
      );
    }
  } else {
    if (dbTimedOut) {
      warn(`[SHUTDOWN WARNING] PostgreSQL pool close timed out before all connections drained.`);
    }
    log(
      `[SHUTDOWN] Complete (forced=${forced}, provider=${options.provider}, dbClosed=${dbClosed}, timedOut=${anyTimedOut}${
        redisClosed ? '' : `, redisClosed=${redisClosed}, redisTimedOut=${redisTimedOut}`
      })`,
    );
  }

  return {
    forced,
    httpTimedOut,
    redisClosed,
    redisTimedOut,
    dbClosed,
    walCheckpointed,
    walBusy,
    walFrames,
    walCheckpointedFrames,
    walRemainingBytes,
    dbTimedOut,
    overallTimedOut,
    elapsedMs: Date.now() - startedAt,
  };
}
