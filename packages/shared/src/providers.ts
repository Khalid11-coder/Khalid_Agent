export interface ProviderOptions {
  /** Request token usage in the stream (`stream_options.include_usage`). Default: true. */
  streamUsage?: boolean;
  /** Time allowed for the server to start responding, in ms. */
  timeoutMs?: number;
  maxRetries?: number;
}

export interface ProviderConfig {
  id: string;
  /** Unique, lowercase handle used in model refs: `<name>/<model-id>`. */
  name: string;
  baseUrl: string;
  /** Where the API key lives: `env:VAR`, `enc:v1:…`, or null for keyless local servers. */
  apiKeyRef: string | null;
  headers: Record<string, string>;
  options: ProviderOptions;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ModelInfo {
  providerId: string;
  modelId: string;
  displayName: string | null;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  /** null = unknown; treated as "try native tool calling". */
  supportsTools: boolean | null;
  supportsVision: boolean | null;
  supportsReasoning: boolean | null;
  /** USD per 1M tokens. */
  priceInput: number | null;
  priceOutput: number | null;
  source: 'remote' | 'manual';
  enabled: boolean;
  updatedAt: number;
}
