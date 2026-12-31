/**
 * Shared CSV export formatting & formula-injection neutralization utility.
 * Pure string helpers can execute safely in both Node export boundaries and browser UI views.
 */

// Strip invisible control bytes other than TAB (\u0009), LF (\u000A), and CR (\u000D),
// which are handled explicitly during formula neutralization and row-break normalization.
// eslint-disable-next-line no-control-regex
const DANGEROUS_CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

// Matches spreadsheet formula triggers (`=`, `+`, `-`, `@`, TAB, CR) even after
// leading whitespace/newlines (` `, `\u00A0`, `\t`, `\r`, `\n`).
const FORMULA_TRIGGER_RE = /^(?:[\t\r=+\-@]|\s+[=+\-@\t\r])/;

/**
 * Neutralizes spreadsheet formula injection (CSV/DDE injection) and strips unsafe control
 * characters while preserving plain numbers, dates, and ordinary punctuation intact.
 */
export function sanitizeCsvCellValue(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const withoutHiddenControls = raw.replace(DANGEROUS_CONTROL_CHARS_RE, '');
  const formulaSafe = FORMULA_TRIGGER_RE.test(withoutHiddenControls)
    ? `'${withoutHiddenControls}`
    : withoutHiddenControls;
  return formulaSafe.replace(/\r\n|\r|\n/g, ' ');
}

export function escapeCsvCell(value: unknown): string {
  const safe = sanitizeCsvCellValue(value);
  return `"${safe.replace(/"/g, '""')}"`;
}

export function buildSafeCsv(
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
  lineEnding: '\r\n' | '\n' = '\r\n',
): string {
  const headerLine = headers.map(escapeCsvCell).join(',');
  const bodyLines = rows.map((row) => row.map(escapeCsvCell).join(','));
  return [headerLine, ...bodyLines].join(lineEnding);
}

export function downloadCsvFile(
  filename: string,
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
): void {
  const csv = buildSafeCsv(headers, rows, '\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
