import type { ModelInfo, ProviderConfig } from '@khalid-agent/shared';
import type { Db } from './db.js';
import { bool, int, parseJson } from './json.js';

interface ProviderRow {
  id: string;
  name: string;
  base_url: string;
  api_key_ref: string | null;
  headers_json: string;
  options_json: string;
  enabled: number;
  created_at: number;
  updated_at: number;
}

interface ModelRow {
  provider_id: string;
  model_id: string;
  display_name: string | null;
  context_window: number | null;
  max_output_tokens: number | null;
  supports_tools: number | null;
  supports_vision: number | null;
  supports_reasoning: number | null;
  price_input: number | null;
  price_output: number | null;
  source: 'remote' | 'manual';
  enabled: number;
  updated_at: number;
}

const toProvider = (r: ProviderRow): ProviderConfig => ({
  id: r.id,
  name: r.name,
  baseUrl: r.base_url,
  apiKeyRef: r.api_key_ref,
  headers: parseJson(r.headers_json, {}),
  options: parseJson(r.options_json, {}),
  enabled: r.enabled !== 0,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toModel = (r: ModelRow): ModelInfo => ({
  providerId: r.provider_id,
  modelId: r.model_id,
  displayName: r.display_name,
  contextWindow: r.context_window,
  maxOutputTokens: r.max_output_tokens,
  supportsTools: bool(r.supports_tools),
  supportsVision: bool(r.supports_vision),
  supportsReasoning: bool(r.supports_reasoning),
  priceInput: r.price_input,
  priceOutput: r.price_output,
  source: r.source,
  enabled: r.enabled !== 0,
  updatedAt: r.updated_at,
});

export type ProviderPatch = Partial<Pick<ProviderConfig, 'name' | 'baseUrl' | 'apiKeyRef' | 'headers' | 'options' | 'enabled'>>;
export type ModelInput = Omit<ModelInfo, 'updatedAt'>;
export type RemoteModelInput = Omit<ModelInfo, 'updatedAt' | 'source' | 'enabled' | 'providerId'>;

export class ProvidersRepo {
  constructor(private readonly db: Db) {}

  list(): ProviderConfig[] {
    return (this.db.prepare('SELECT * FROM providers ORDER BY name').all() as ProviderRow[]).map(toProvider);
  }

  get(id: string): ProviderConfig | null {
    const row = this.db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as ProviderRow | undefined;
    return row ? toProvider(row) : null;
  }

  getByName(name: string): ProviderConfig | null {
    const row = this.db.prepare('SELECT * FROM providers WHERE name = ?').get(name) as ProviderRow | undefined;
    return row ? toProvider(row) : null;
  }

  insert(p: Omit<ProviderConfig, 'createdAt' | 'updatedAt'>): ProviderConfig {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO providers (id, name, base_url, api_key_ref, headers_json, options_json, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(p.id, p.name, p.baseUrl, p.apiKeyRef, JSON.stringify(p.headers), JSON.stringify(p.options), p.enabled ? 1 : 0, now, now);
    return this.get(p.id)!;
  }

  update(id: string, patch: ProviderPatch): ProviderConfig {
    const current = this.get(id);
    if (!current) throw new Error(`Provider ${id} not found`);
    const next = { ...current, ...patch };
    this.db
      .prepare(
        `UPDATE providers
         SET name = ?, base_url = ?, api_key_ref = ?, headers_json = ?, options_json = ?, enabled = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        next.name,
        next.baseUrl,
        next.apiKeyRef,
        JSON.stringify(next.headers),
        JSON.stringify(next.options),
        next.enabled ? 1 : 0,
        Date.now(),
        id,
      );
    return this.get(id)!;
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM providers WHERE id = ?').run(id);
  }
}

export class ModelsRepo {
  constructor(private readonly db: Db) {}

  list(providerId?: string): ModelInfo[] {
    const rows = providerId
      ? this.db.prepare('SELECT * FROM models WHERE provider_id = ? ORDER BY model_id').all(providerId)
      : this.db.prepare('SELECT * FROM models ORDER BY provider_id, model_id').all();
    return (rows as ModelRow[]).map(toModel);
  }

  get(providerId: string, modelId: string): ModelInfo | null {
    const row = this.db.prepare('SELECT * FROM models WHERE provider_id = ? AND model_id = ?').get(providerId, modelId) as
      | ModelRow
      | undefined;
    return row ? toModel(row) : null;
  }

  /** Every model, across providers, whose id matches exactly. */
  findById(modelId: string): ModelInfo[] {
    return (this.db.prepare('SELECT * FROM models WHERE model_id = ?').all(modelId) as ModelRow[]).map(toModel);
  }

  count(providerId: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM models WHERE provider_id = ?').get(providerId) as { n: number }).n;
  }

  upsert(m: ModelInput): void {
    this.db
      .prepare(
        `INSERT INTO models (provider_id, model_id, display_name, context_window, max_output_tokens, supports_tools,
                             supports_vision, supports_reasoning, price_input, price_output, source, enabled, updated_at)
         VALUES (@providerId, @modelId, @displayName, @contextWindow, @maxOutputTokens, @supportsTools,
                 @supportsVision, @supportsReasoning, @priceInput, @priceOutput, @source, @enabled, @updatedAt)
         ON CONFLICT (provider_id, model_id) DO UPDATE SET
           display_name = excluded.display_name, context_window = excluded.context_window,
           max_output_tokens = excluded.max_output_tokens, supports_tools = excluded.supports_tools,
           supports_vision = excluded.supports_vision, supports_reasoning = excluded.supports_reasoning,
           price_input = excluded.price_input, price_output = excluded.price_output,
           source = excluded.source, updated_at = excluded.updated_at`,
      )
      .run({
        ...m,
        supportsTools: int(m.supportsTools),
        supportsVision: int(m.supportsVision),
        supportsReasoning: int(m.supportsReasoning),
        enabled: m.enabled ? 1 : 0,
        updatedAt: Date.now(),
      });
  }

  /**
   * Replaces the provider's remotely discovered models with `models`.
   * Manually added models are left untouched, and the user's enabled flag survives a re-sync.
   */
  syncRemote(providerId: string, models: RemoteModelInput[]): void {
    this.db.transaction(() => {
      const manual = new Set(
        (
          this.db.prepare(`SELECT model_id FROM models WHERE provider_id = ? AND source = 'manual'`).all(providerId) as {
            model_id: string;
          }[]
        ).map((r) => r.model_id),
      );
      const keep = new Set<string>();
      for (const m of models) {
        keep.add(m.modelId);
        if (!manual.has(m.modelId)) this.upsert({ ...m, providerId, source: 'remote', enabled: true });
      }
      const remote = this.db.prepare(`SELECT model_id FROM models WHERE provider_id = ? AND source = 'remote'`).all(providerId) as {
        model_id: string;
      }[];
      const del = this.db.prepare('DELETE FROM models WHERE provider_id = ? AND model_id = ?');
      for (const { model_id } of remote) if (!keep.has(model_id)) del.run(providerId, model_id);
    })();
  }

  setEnabled(providerId: string, modelId: string, enabled: boolean): void {
    this.db.prepare('UPDATE models SET enabled = ? WHERE provider_id = ? AND model_id = ?').run(enabled ? 1 : 0, providerId, modelId);
  }

  delete(providerId: string, modelId: string): void {
    this.db.prepare('DELETE FROM models WHERE provider_id = ? AND model_id = ?').run(providerId, modelId);
  }
}
