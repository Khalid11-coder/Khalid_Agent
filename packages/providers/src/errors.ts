import { asRecord, str } from './util.js';

export interface ProviderErrorOptions {
  status?: number;
  code?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  cause?: unknown;
}

export class ProviderError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, options: ProviderErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = 'ProviderError';
    this.status = options.status;
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

export async function errorFromResponse(res: Response): Promise<ProviderError> {
  const raw = await res.text().catch(() => '');
  let message = raw.trim().slice(0, 500) || res.statusText || 'request failed';
  let code: string | undefined;
  try {
    const body = asRecord(JSON.parse(raw));
    const err = body.error ?? body;
    if (typeof err === 'string') message = err;
    else {
      const e = asRecord(err);
      message = str(e.message) ?? message;
      code = str(e.code) ?? str(e.type) ?? (typeof e.code === 'number' ? String(e.code) : undefined);
    }
  } catch {
    // Not JSON — keep the raw text.
  }
  return new ProviderError(`HTTP ${res.status}: ${message}`, {
    status: res.status,
    code,
    retryable: RETRYABLE_STATUS.has(res.status),
    retryAfterMs: parseRetryAfter(res.headers.get('retry-after')),
  });
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}
