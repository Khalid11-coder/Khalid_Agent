import pc from 'picocolors';

export const c = pc;

export const out = (text = ''): void => {
  process.stdout.write(`${text}\n`);
};
export const write = (text: string): void => {
  process.stdout.write(text);
};
export const info = (text: string): void => out(c.dim(text));
export const success = (text: string): void => out(`${c.green('✓')} ${text}`);
export const warn = (text: string): void => out(`${c.yellow('!')} ${text}`);
export const fail = (text: string): void => {
  process.stderr.write(`${c.red('✗')} ${text}\n`);
};

export const shortId = (id: string): string => id.slice(0, 8);

export function formatTokens(n: number | null | undefined): string {
  if (n == null) return '–';
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatCost(usd: number | null | undefined): string {
  if (usd == null) return '–';
  if (usd === 0) return '$0';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatPrice(perMillion: number | null | undefined): string {
  return perMillion == null ? '–' : `$${Number(perMillion.toFixed(3))}`;
}

export function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function timeAgo(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return new Date(ts).toISOString().slice(0, 10);
}

// Visible width, ignoring ANSI colour codes.
// eslint-disable-next-line no-control-regex
const visible = (s: string): number => s.replace(/\x1b\[[0-9;]*m/g, '').length;

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Prints rows as aligned columns. */
export function table(headers: string[], rows: string[][]): void {
  const widths = headers.map((h, i) => Math.max(visible(h), ...rows.map((r) => visible(r[i] ?? ''))));
  const line = (cells: string[]) => cells.map((cell, i) => cell + ' '.repeat(Math.max(0, widths[i]! - visible(cell)))).join('  ').trimEnd();
  out(c.bold(line(headers)));
  for (const row of rows) out(line(row));
}
