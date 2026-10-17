import { APP_NAME, APP_VERSION } from '@khalid-agent/shared';
import { envRef, describeSecretRef, type SecretCodec, type Store } from '@khalid-agent/storage';
import { ToolError, defineTool, type Tool } from '@khalid-agent/tools';
import { htmlToMarkdown } from './html.js';

/**
 * Web access for the agent:
 *   web_search — through a search API the user configures (Tavily, Brave Search, or a SearXNG instance)
 *   web_fetch  — reads any http(s) page as Markdown (no setup)
 * Search engines' HTML pages are deliberately not scraped: an API key or a self-hosted SearXNG keeps
 * results reliable and within the services' terms.
 */

export type SearchProvider = 'tavily' | 'brave' | 'searxng';
export const SEARCH_PROVIDERS: readonly SearchProvider[] = ['tavily', 'brave', 'searxng'];

export interface WebSearchConfig {
  provider: SearchProvider;
  apiKeyRef?: string | null;
  /** SearXNG instance, e.g. http://localhost:8080 */
  url?: string;
}

export interface WebSearchView {
  provider: SearchProvider | null;
  keyStatus: string;
  url?: string;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

const CONFIG_KEY = 'web_search';
const FETCH_TIMEOUT_MS = 20_000;
const MAX_DOWNLOAD_BYTES = 3 * 1024 * 1024;
const PAGE_CHARS = 20_000;
const USER_AGENT = `Mozilla/5.0 (compatible; ${APP_NAME}/${APP_VERSION})`;

async function fetchWithTimeout(fetchImpl: typeof fetch, url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  return fetchImpl(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
}

async function readLimited(res: Response): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: await res.text(), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size > MAX_DOWNLOAD_BYTES) {
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), truncated };
}

export class WebService {
  constructor(
    private readonly store: Store,
    private readonly secrets: SecretCodec,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {}

  config(): WebSearchConfig | null {
    return this.store.settings.get<WebSearchConfig>(CONFIG_KEY) ?? null;
  }

  view(): WebSearchView {
    const c = this.config();
    return { provider: c?.provider ?? null, keyStatus: describeSecretRef(c?.apiKeyRef ?? null), url: c?.url };
  }

  /** null turns web search off. */
  configure(input: { provider: SearchProvider; apiKey?: string; apiKeyEnv?: string; url?: string } | null): WebSearchView {
    if (!input) {
      this.store.settings.delete(CONFIG_KEY);
      return this.view();
    }
    if (!SEARCH_PROVIDERS.includes(input.provider)) throw new Error(`Unknown search provider "${input.provider}". Use: ${SEARCH_PROVIDERS.join(', ')}`);
    const previous = this.config();
    let apiKeyRef = previous?.provider === input.provider ? (previous.apiKeyRef ?? null) : null;
    if (input.apiKeyEnv?.trim()) apiKeyRef = envRef(input.apiKeyEnv.trim());
    else if (input.apiKey?.trim()) apiKeyRef = this.secrets.encode(input.apiKey.trim());
    if (input.provider === 'searxng') {
      if (!input.url?.trim()) throw new Error('SearXNG needs the URL of your instance, e.g. http://localhost:8080');
      new URL(input.url); // validates
    } else if (!apiKeyRef) {
      throw new Error(`${input.provider} needs an API key`);
    }
    this.store.settings.set(CONFIG_KEY, { provider: input.provider, apiKeyRef, url: input.url?.trim().replace(/\/+$/, '') || undefined });
    return this.view();
  }

  private key(config: WebSearchConfig): string {
    const key = config.apiKeyRef ? this.secrets.decode(config.apiKeyRef) : null;
    if (!key) throw new ToolError(`The ${config.provider} API key is not available (check Settings → Extensions → Web search).`);
    return key;
  }

  async search(query: string, maxResults = 8, signal?: AbortSignal): Promise<SearchResult[]> {
    const config = this.config();
    if (!config) throw new ToolError('Web search is not set up. The user can configure it in Settings → Extensions (Tavily, Brave Search or SearXNG).');
    const n = Math.min(Math.max(1, maxResults), 20);
    let res: Response;
    try {
      if (config.provider === 'tavily') {
        res = await fetchWithTimeout(
          this.fetchImpl,
          'https://api.tavily.com/search',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.key(config)}` },
            body: JSON.stringify({ query, max_results: n, search_depth: 'basic' }),
          },
          signal,
        );
      } else if (config.provider === 'brave') {
        const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${n}`;
        res = await fetchWithTimeout(this.fetchImpl, url, { headers: { Accept: 'application/json', 'X-Subscription-Token': this.key(config) } }, signal);
      } else {
        const url = `${config.url}/search?q=${encodeURIComponent(query)}&format=json`;
        res = await fetchWithTimeout(this.fetchImpl, url, { headers: { Accept: 'application/json', 'User-Agent': USER_AGENT } }, signal);
      }
    } catch (err) {
      if (err instanceof ToolError) throw err;
      throw new ToolError(`Web search failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) {
      const hint = config.provider === 'searxng' && res.status === 403 ? ' (enable the "json" format in the SearXNG settings)' : '';
      throw new ToolError(`Web search failed: HTTP ${res.status}${hint}`);
    }
    const body = (await res.json()) as {
      results?: { title?: string; url?: string; content?: string }[];
      web?: { results?: { title?: string; url?: string; description?: string }[] };
    };
    const raw =
      config.provider === 'brave'
        ? (body.web?.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.description }))
        : (body.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.content }));
    return raw
      .filter((r): r is { title: string; url: string; snippet: string | undefined } => Boolean(r.url))
      .slice(0, n)
      .map((r) => ({ title: (r.title ?? r.url).replace(/<[^>]+>/g, ''), url: r.url, snippet: (r.snippet ?? '').replace(/<[^>]+>/g, '').slice(0, 400) }));
  }

  /** Reads a page; HTML becomes Markdown. Long pages come in chunks of 20k characters. */
  async fetchPage(url: string, offset = 0, signal?: AbortSignal): Promise<{ output: string; meta: Record<string, unknown> }> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new ToolError(`Not a valid URL: ${url}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new ToolError('Only http and https URLs can be fetched');
    let res: Response;
    try {
      res = await fetchWithTimeout(
        this.fetchImpl,
        parsed.toString(),
        { headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml,text/plain,text/markdown,application/json;q=0.9,*/*;q=0.5' }, redirect: 'follow' },
        signal,
      );
    } catch (err) {
      throw new ToolError(`Could not fetch ${parsed.host}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) throw new ToolError(`HTTP ${res.status} from ${res.url || parsed.toString()}`);
    const type = (res.headers.get('content-type') ?? '').toLowerCase();
    const textual = /text\/|json|xml|javascript|markdown|yaml/.test(type) || type === '';
    if (!textual) throw new ToolError(`Cannot read ${type || 'this content'} as text (only web pages and text files).`);

    const { text, truncated } = await readLimited(res);
    const finalUrl = res.url || parsed.toString();
    let content: string;
    let title = '';
    if (type.includes('html') || (!type && /<html|<body|<div/i.test(text.slice(0, 2000)))) {
      const page = htmlToMarkdown(text, finalUrl);
      title = page.title;
      content = page.markdown;
    } else {
      content = text;
    }
    const start = Math.max(0, offset);
    const chunk = content.slice(start, start + PAGE_CHARS);
    const header = `${title ? `# ${title}\n` : ''}Source: ${finalUrl}\n\n`;
    const more = start + PAGE_CHARS < content.length ? `\n\n(…${content.length - start - PAGE_CHARS} more characters — call web_fetch again with offset=${start + PAGE_CHARS})` : '';
    const cut = truncated ? '\n\n(The page was larger than 3 MB; only the beginning was read.)' : '';
    return { output: header + (chunk || '(no readable text on this page)') + more + cut, meta: { url: finalUrl, title, chars: content.length } };
  }

  tools(): Tool[] {
    const fetchTool = defineTool<{ url: string; offset?: number }>({
      name: 'web_fetch',
      description:
        'Read a web page or text file from the internet (documentation, READMEs, release notes, API references). ' +
        'HTML is converted to Markdown. Long pages are returned in chunks; use offset to read further.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'http(s) URL' },
          offset: { type: 'integer', description: 'Character offset to continue from' },
        },
        required: ['url'],
      },
      risk: 'read',
      summary: (i) => i.url,
      subject: (i) => {
        try {
          return { kind: 'command', command: new URL(i.url).host };
        } catch {
          return { kind: 'command', command: i.url };
        }
      },
      run: async (input, ctx) => this.fetchPage(input.url, input.offset ?? 0, ctx.signal),
    });

    const searchTool = defineTool<{ query: string; max_results?: number }>({
      name: 'web_search',
      description:
        'Search the web for current information: library docs, APIs, error messages, recent releases. ' +
        'Returns titles, URLs and snippets; read a result in full with web_fetch.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
          max_results: { type: 'integer', description: 'Number of results (default 8, max 20)' },
        },
        required: ['query'],
      },
      risk: 'read',
      summary: (i) => i.query,
      run: async (input, ctx) => {
        const results = await this.search(input.query, input.max_results ?? 8, ctx.signal);
        if (!results.length) return { output: 'No results.' };
        const output = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ''}`).join('\n\n');
        return { output, meta: { results: results.length } };
      },
    });

    // Search is only offered once a provider is configured; fetching needs no setup.
    return this.config() ? [searchTool, fetchTool] : [fetchTool];
  }
}
