import { randomUUID } from 'node:crypto';
import type { ModelInfo, ProviderConfig, ProviderOptions } from '@khalid-agent/shared';
import { OpenAICompatibleClient, normalizeBaseUrl, type ConnectionTest } from '@khalid-agent/providers';
import { envRef, type SecretCodec, type Store } from '@khalid-agent/storage';

export const DEFAULT_MODEL_KEY = 'default_model';
export const TITLE_MODEL_KEY = 'title_model';

export interface NewProvider {
  name: string;
  baseUrl: string;
  /** Raw key — encrypted before it is stored. */
  apiKey?: string;
  /** Name of an environment variable holding the key (stored as a reference only). */
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  options?: ProviderOptions;
}

export interface ProviderUpdate {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  /** Remove the stored key (keyless local server). */
  clearKey?: boolean;
  headers?: Record<string, string>;
  options?: ProviderOptions;
  enabled?: boolean;
}

export interface ResolvedModel {
  provider: ProviderConfig;
  modelId: string;
  /** Metadata when the model is known (synced or added manually). */
  info: ModelInfo | null;
  /** Canonical ref: `<provider>/<model-id>`. */
  ref: string;
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export const formatModelRef = (providerName: string, modelId: string): string => `${providerName}/${modelId}`;

/** Manages the unlimited set of OpenAI-compatible providers and their models. */
export class ProviderService {
  constructor(
    private readonly store: Store,
    private readonly secrets: SecretCodec,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  list(): ProviderConfig[] {
    return this.store.providers.list();
  }

  /** Looks a provider up by name (case-insensitive) or id. */
  get(nameOrId: string): ProviderConfig {
    const provider = this.store.providers.getByName(nameOrId.toLowerCase()) ?? this.store.providers.get(nameOrId);
    if (!provider) throw new Error(`Unknown provider "${nameOrId}". See: ka provider list`);
    return provider;
  }

  add(input: NewProvider): ProviderConfig {
    const name = validateName(input.name);
    if (this.store.providers.getByName(name)) throw new Error(`A provider named "${name}" already exists`);
    return this.store.providers.insert({
      id: randomUUID(),
      name,
      baseUrl: normalizeBaseUrl(input.baseUrl),
      apiKeyRef: this.keyRef(input.apiKey, input.apiKeyEnv),
      headers: input.headers ?? {},
      options: input.options ?? {},
      enabled: true,
    });
  }

  update(nameOrId: string, patch: ProviderUpdate): ProviderConfig {
    const current = this.get(nameOrId);
    const name = patch.name === undefined ? current.name : validateName(patch.name);
    if (name !== current.name && this.store.providers.getByName(name)) throw new Error(`A provider named "${name}" already exists`);

    let apiKeyRef = current.apiKeyRef;
    if (patch.clearKey) apiKeyRef = null;
    if (patch.apiKey !== undefined || patch.apiKeyEnv !== undefined) apiKeyRef = this.keyRef(patch.apiKey, patch.apiKeyEnv);

    const next = this.store.providers.update(current.id, {
      name,
      baseUrl: patch.baseUrl === undefined ? current.baseUrl : normalizeBaseUrl(patch.baseUrl),
      apiKeyRef,
      headers: patch.headers ?? current.headers,
      options: patch.options ? { ...current.options, ...patch.options } : current.options,
      enabled: patch.enabled ?? current.enabled,
    });
    if (name !== current.name) this.renameDefaultModel(current.name, name);
    return next;
  }

  remove(nameOrId: string): void {
    const provider = this.get(nameOrId);
    this.store.providers.delete(provider.id);
    for (const key of [DEFAULT_MODEL_KEY, TITLE_MODEL_KEY]) {
      if (this.store.settings.get<string>(key)?.startsWith(`${provider.name}/`)) this.store.settings.delete(key);
    }
  }

  client(provider: ProviderConfig): OpenAICompatibleClient {
    let apiKey: string | null = null;
    if (provider.apiKeyRef) {
      apiKey = this.secrets.decode(provider.apiKeyRef);
      if (apiKey === null) {
        throw new Error(`API key for "${provider.name}" is not available: environment variable ${provider.apiKeyRef.slice(4)} is not set`);
      }
    }
    return new OpenAICompatibleClient({
      providerId: provider.id,
      baseUrl: provider.baseUrl,
      apiKey,
      headers: provider.headers,
      timeoutMs: provider.options.timeoutMs,
      idleTimeoutMs: provider.options.idleTimeoutMs,
      maxRetries: provider.options.maxRetries,
      streamUsage: provider.options.streamUsage,
      fetch: this.fetchImpl,
    });
  }

  async test(nameOrId: string): Promise<ConnectionTest> {
    return this.client(this.get(nameOrId)).testConnection();
  }

  /** Fetches the provider's model list and stores it. Returns the number of models discovered. */
  async syncModels(nameOrId: string, signal?: AbortSignal): Promise<number> {
    const provider = this.get(nameOrId);
    const remote = await this.client(provider).listModels(signal);
    this.store.models.syncRemote(
      provider.id,
      remote.map((m) => ({
        modelId: m.id,
        displayName: null,
        contextWindow: m.contextWindow ?? null,
        maxOutputTokens: m.maxOutputTokens ?? null,
        supportsTools: m.supportsTools ?? null,
        supportsVision: m.supportsVision ?? null,
        supportsReasoning: m.supportsReasoning ?? null,
        priceInput: m.priceInput ?? null,
        priceOutput: m.priceOutput ?? null,
      })),
    );
    return remote.length;
  }

  models(nameOrId?: string): { provider: ProviderConfig; model: ModelInfo }[] {
    const providers = nameOrId ? [this.get(nameOrId)] : this.list();
    return providers.flatMap((provider) => this.store.models.list(provider.id).map((model) => ({ provider, model })));
  }

  addModel(nameOrId: string, modelId: string, meta: Partial<Omit<ModelInfo, 'providerId' | 'modelId' | 'source' | 'updatedAt'>> = {}): ModelInfo {
    const provider = this.get(nameOrId);
    this.store.models.upsert({
      providerId: provider.id,
      modelId,
      displayName: meta.displayName ?? null,
      contextWindow: meta.contextWindow ?? null,
      maxOutputTokens: meta.maxOutputTokens ?? null,
      supportsTools: meta.supportsTools ?? null,
      supportsVision: meta.supportsVision ?? null,
      supportsReasoning: meta.supportsReasoning ?? null,
      priceInput: meta.priceInput ?? null,
      priceOutput: meta.priceOutput ?? null,
      source: 'manual',
      enabled: meta.enabled ?? true,
    });
    return this.store.models.get(provider.id, modelId)!;
  }

  removeModel(nameOrId: string, modelId: string): void {
    this.store.models.delete(this.get(nameOrId).id, modelId);
  }

  defaultModelRef(): string | null {
    return this.store.settings.get<string>(DEFAULT_MODEL_KEY) ?? null;
  }

  /** Model used for session titles: a ref, 'off' (no LLM titles), or null (each session's own model). */
  titleModelRef(): string | 'off' | null {
    return this.store.settings.get<string>(TITLE_MODEL_KEY) ?? null;
  }

  setTitleModel(ref: string | 'off' | null): string | 'off' | null {
    if (ref === null) this.store.settings.delete(TITLE_MODEL_KEY);
    else this.store.settings.set(TITLE_MODEL_KEY, ref === 'off' ? 'off' : this.resolveModel(ref).ref);
    return this.titleModelRef();
  }

  setDefaultModel(ref: string): ResolvedModel {
    const resolved = this.resolveModel(ref);
    this.store.settings.set(DEFAULT_MODEL_KEY, resolved.ref);
    return resolved;
  }

  /**
   * Resolves a model reference:
   *   `provider/model-id`  — explicit (model ids may themselves contain slashes, e.g. `openrouter/openai/gpt-4o`)
   *   `model-id`           — looked up across all providers; must be unambiguous
   *   undefined            — the default model
   */
  resolveModel(ref?: string | null): ResolvedModel {
    const wanted = ref?.trim() || this.defaultModelRef();
    if (!wanted) throw new Error('No model selected. Pick one with: ka models default <provider/model>');

    const slash = wanted.indexOf('/');
    if (slash > 0) {
      const provider = this.store.providers.getByName(wanted.slice(0, slash).toLowerCase());
      if (provider) return this.resolved(provider, wanted.slice(slash + 1));
    }

    const matches = this.store.models.findById(wanted).filter((m) => this.store.providers.get(m.providerId)?.enabled);
    if (matches.length === 1) return this.resolved(this.store.providers.get(matches[0]!.providerId)!, wanted);
    if (matches.length > 1) {
      const options = matches.map((m) => formatModelRef(this.store.providers.get(m.providerId)!.name, m.modelId)).join(', ');
      throw new Error(`Model "${wanted}" is offered by several providers — be specific: ${options}`);
    }
    const providers = this.list().filter((p) => p.enabled);
    if (providers.length === 1) return this.resolved(providers[0]!, wanted);
    throw new Error(`Unknown model "${wanted}". Use <provider>/<model-id>, or list models with: ka models`);
  }

  private resolved(provider: ProviderConfig, modelId: string): ResolvedModel {
    if (!provider.enabled) throw new Error(`Provider "${provider.name}" is disabled`);
    if (!modelId) throw new Error('Model id is empty');
    return { provider, modelId, info: this.store.models.get(provider.id, modelId), ref: formatModelRef(provider.name, modelId) };
  }

  private keyRef(apiKey: string | undefined, apiKeyEnv: string | undefined): string | null {
    if (apiKeyEnv?.trim()) return envRef(apiKeyEnv.trim());
    if (apiKey?.trim()) return this.secrets.encode(apiKey.trim());
    return null;
  }

  private renameDefaultModel(from: string, to: string): void {
    for (const key of [DEFAULT_MODEL_KEY, TITLE_MODEL_KEY]) {
      const ref = this.store.settings.get<string>(key);
      if (ref?.startsWith(`${from}/`)) this.store.settings.set(key, `${to}/${ref.slice(from.length + 1)}`);
    }
  }
}

function validateName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (!NAME_RE.test(name)) {
    throw new Error(`Invalid provider name "${raw}": use letters, digits, "-" or "_" (max 40), starting with a letter or digit`);
  }
  return name;
}
