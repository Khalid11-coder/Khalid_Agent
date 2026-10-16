import type { JsonSchema } from '@khalid-agent/shared';

type Schema = {
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  enum?: unknown[];
};

/**
 * Checks tool arguments against the (simple) JSON Schemas our tools declare, coercing the common
 * model mistakes: numbers and booleans sent as strings. Returns the cleaned value or an error message.
 */
export function validateArgs(schema: JsonSchema, value: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const errors: string[] = [];
  const result = check(schema as Schema, value, 'arguments', errors);
  if (errors.length) return { ok: false, error: errors.join('; ') };
  return { ok: true, value: result as Record<string, unknown> };
}

function check(schema: Schema, value: unknown, path: string, errors: string[]): unknown {
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path} must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`);
    return value;
  }
  switch (schema.type) {
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        errors.push(`${path} must be an object`);
        return value;
      }
      const obj = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of schema.required ?? []) {
        if (obj[key] === undefined || obj[key] === null) errors.push(`${path}.${key} is required`);
      }
      for (const [key, v] of Object.entries(obj)) {
        if (v === null || v === undefined) continue;
        const prop = schema.properties?.[key];
        out[key] = prop ? check(prop, v, `${path}.${key}`, errors) : v;
      }
      return out;
    }
    case 'array':
      if (!Array.isArray(value)) {
        errors.push(`${path} must be an array`);
        return value;
      }
      return schema.items ? value.map((item, i) => check(schema.items!, item, `${path}[${i}]`, errors)) : value;
    case 'string':
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      if (typeof value !== 'string') errors.push(`${path} must be a string`);
      return value;
    case 'integer':
    case 'number': {
      const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isFinite(n) || (schema.type === 'integer' && !Number.isInteger(n))) {
        errors.push(`${path} must be ${schema.type === 'integer' ? 'an integer' : 'a number'}`);
        return value;
      }
      return n;
    }
    case 'boolean':
      if (value === 'true') return true;
      if (value === 'false') return false;
      if (typeof value !== 'boolean') errors.push(`${path} must be a boolean`);
      return value;
    default:
      return value;
  }
}
