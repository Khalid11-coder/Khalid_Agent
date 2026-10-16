/**
 * Cleans a user-entered base URL: trims, drops trailing slashes and a pasted `/chat/completions` suffix.
 * Does NOT append `/v1` — some providers (e.g. Gemini's `/v1beta/openai`) use other paths.
 */
export function normalizeBaseUrl(input: string): string {
  let url = input.trim().replace(/\/+$/, '');
  url = url.replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid base URL: "${input}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Base URL must start with http:// or https:// (got "${input}")`);
  }
  return url;
}
