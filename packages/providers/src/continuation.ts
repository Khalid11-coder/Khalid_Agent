/** Merge continuation deltas without interpreting or re-encoding opaque signatures. */
export function mergeContinuation(previous: Record<string, unknown>, delta: Record<string, unknown>): Record<string, unknown> {
  const result = { ...previous };
  for (const key of ['extra_content', 'reasoning_content', 'reasoning_details']) {
    const value = delta[key];
    if (value === undefined || value === null) continue;
    if (key === 'reasoning_content' && typeof value === 'string') {
      result[key] = (typeof result[key] === 'string' ? result[key] : '') + value;
    } else if (key === 'reasoning_details' && Array.isArray(value)) {
      const details = structuredClone(Array.isArray(result[key]) ? result[key] : []) as Record<string, unknown>[];
      for (const raw of value) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const item = raw as Record<string, unknown>;
        const index = details.findIndex((d) => item.index !== undefined ? d.index === item.index : item.id !== undefined && d.id === item.id);
        if (index < 0) details.push(structuredClone(item));
        else {
          const old = details[index]!;
          const next = { ...old, ...item };
          for (const field of ['text', 'data', 'signature', 'summary']) {
            if (typeof old[field] === 'string' && typeof item[field] === 'string') next[field] = old[field] + item[field];
          }
          details[index] = next;
        }
      }
      result[key] = details;
    } else if (key === 'extra_content') result[key] = mergeObjects(result[key], value);
  }
  return result;
}

function mergeObjects(previous: unknown, delta: unknown): unknown {
  if (!delta || typeof delta !== 'object' || Array.isArray(delta)) return structuredClone(delta);
  const result: Record<string, unknown> = previous && typeof previous === 'object' && !Array.isArray(previous) ? { ...previous } : {};
  for (const [key, value] of Object.entries(delta)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    result[key] = mergeObjects(result[key], value);
  }
  return result;
}
