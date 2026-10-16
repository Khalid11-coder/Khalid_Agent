export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export const bool = (v: number | null): boolean | null => (v === null ? null : v !== 0);
export const int = (v: boolean | null | undefined): number | null => (v === null || v === undefined ? null : v ? 1 : 0);
