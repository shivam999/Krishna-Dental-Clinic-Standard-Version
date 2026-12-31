import 'dotenv/config';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeLogMessage } from '../securityLogging.ts';
import { runSqliteToPostgresMigration } from './migrateSqliteToPostgres.ts';
import type { MigrationMode } from './types.ts';

interface CliArgs {
  sqlitePath: string;
  mode: MigrationMode;
  batchSize?: number;
  checkpointPath?: string;
  resumePath?: string;
  rejectsPath?: string;
  includeExpiredSessions: boolean;
  allowNonEmptyWal: boolean;
  forceOverwriteConfig: boolean;
  reconcile: boolean;
  json: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  let sqlitePath =
    process.env.BOOKINGS_DB_PATH?.trim() ||
    path.resolve(process.cwd(), 'data', 'clinic-bookings.sqlite');
  let mode: MigrationMode = 'dry-run';
  let batchSize: number | undefined;
  let checkpointPath: string | undefined;
  let resumePath: string | undefined;
  let rejectsPath: string | undefined;
  let includeExpiredSessions = false;
  let allowNonEmptyWal = false;
  let forceOverwriteConfig = false;
  let reconcile: boolean | undefined;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--sqlite' && argv[i + 1]) {
      sqlitePath = path.resolve(argv[++i]);
    } else if (arg === '--dry-run') {
      mode = 'dry-run';
    } else if (arg === '--validate-only') {
      mode = 'validate-only';
    } else if (arg === '--execute') {
      mode = 'execute';
    } else if (arg === '--mode' && argv[i + 1]) {
      const m = argv[++i];
      if (m !== 'dry-run' && m !== 'validate-only' && m !== 'execute') {
        throw new Error(`Unsupported migration mode: ${m}`);
      }
      mode = m;
    } else if (arg === '--batch-size' && argv[i + 1]) {
      batchSize = Number(argv[++i]);
    } else if (arg === '--checkpoint' && argv[i + 1]) {
      checkpointPath = path.resolve(argv[++i]);
    } else if (arg === '--resume' && argv[i + 1]) {
      resumePath = path.resolve(argv[++i]);
      mode = 'execute';
    } else if (arg === '--rejects' && argv[i + 1]) {
      rejectsPath = path.resolve(argv[++i]);
    } else if (arg === '--include-expired-sessions') {
      includeExpiredSessions = true;
    } else if (arg === '--allow-non-empty-wal') {
      allowNonEmptyWal = true;
    } else if (arg === '--force-overwrite-config') {
      forceOverwriteConfig = true;
    } else if (arg === '--reconcile') {
      reconcile = true;
    } else if (arg === '--no-reconcile') {
      reconcile = false;
    } else if (arg === '--json') {
      json = true;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return {
    sqlitePath,
    mode,
    batchSize,
    checkpointPath,
    resumePath,
    rejectsPath,
    includeExpiredSessions,
    allowNonEmptyWal,
    forceOverwriteConfig,
    reconcile: reconcile ?? mode !== 'dry-run',
    json,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const summary = await runSqliteToPostgresMigration({
    sqlitePath: args.sqlitePath,
    mode: args.mode,
    batchSize: args.batchSize,
    checkpointPath: args.checkpointPath,
    resumeFromCheckpointPath: args.resumePath,
    rejectLogPath: args.rejectsPath,
    includeExpiredSessions: args.includeExpiredSessions,
    allowNonEmptyWal: args.allowNonEmptyWal,
    forceOverwriteConfig: args.forceOverwriteConfig,
    runReconciliation: args.reconcile,
  });

  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(
    `[MIGRATION ${summary.mode.toUpperCase()}] runId=${summary.runId} durationMs=${summary.durationMs}`,
  );
  console.log(
    `Source: ${path.basename(summary.snapshot.dbPath)} bytes=${summary.snapshot.fileBytes} sha256=${summary.snapshot.sha256} walBytes=${summary.snapshot.walBytes}`,
  );
  if (summary.snapshot.walWarning) {
    console.warn(`[WARNING] ${summary.snapshot.walWarning}`);
  }
  console.log(
    `Target: ${summary.target.sanitizedTarget} db=${summary.target.currentDatabase} user=${summary.target.currentUser} pg=${summary.target.serverVersion} rlsTables=${summary.target.rlsTables.length}`,
  );
  console.log(
    `Schema verification: ok=${summary.schemaVerification.ok} verifiedTables=${summary.schemaVerification.verifiedTables.length}`,
  );
  console.log(`Source table counts: ${JSON.stringify(summary.validation.tableCounts)}`);
  console.log(
    `Excluded expired sessions: ${JSON.stringify(summary.skippedExpiredSessionCounts)}`,
  );
  if (summary.mode === 'execute') {
    console.log(
      `Migrated counts: ${JSON.stringify(summary.migratedCounts)} batchesCommitted=${summary.batchesCommitted}`,
    );
  }
  if (summary.reconciliation) {
    console.log(
      `Reconciliation: ok=${summary.reconciliation.ok} (${summary.reconciliation.checks.filter((c) => c.passed).length}/${summary.reconciliation.checks.length} checks passed)`,
    );
    if (!summary.reconciliation.ok) {
      process.exitCode = 1;
    }
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err) => {
    const safeMsg = sanitizeLogMessage(err instanceof Error ? err.message : String(err));
    console.error(`[MIGRATION FAILED] ${safeMsg}`);
    process.exit(1);
  });
}
