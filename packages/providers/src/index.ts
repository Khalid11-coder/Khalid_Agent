export { OpenAICompatibleClient, eventsFromChunk } from './client.js';
export type { ClientConfig, CompletionResult, ConnectionTest, RemoteModel } from './client.js';
export { MessageAccumulator } from './accumulator.js';
export { ProviderError } from './errors.js';
export { PROVIDER_PRESETS, findPreset, type ProviderPreset } from './presets.js';
export { parseSSE, type SSEMessage } from './sse.js';
export { normalizeBaseUrl } from './url.js';
