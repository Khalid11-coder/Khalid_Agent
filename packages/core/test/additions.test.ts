import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { builtinTools } from '@khalid-agent/tools';
// @ts-expect-error — plain JS dev script
import { startMockServer } from '../../../scripts/mock-openai.mjs';
import {
  KhalidAgent,
  buildUserContent,
  createProjectFolder,
  htmlToMarkdown,
  projectNameError,
  readAttachment,
  splitUserContent,
} from '../src/index.js';

type Mock = { url: string; requests: { body: any }[]; close(): Promise<void> };
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ka-add-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// ---------------------------------------------------------------- new project

describe('new project', () => {
  it('validates names with Windows rules', () => {
    expect(projectNameError('my-app')).toBeNull();
    expect(projectNameError('تطبيقي')).toBeNull();
    expect(projectNameError('a/b')).toMatch(/cannot contain/);
    expect(projectNameError('CON')).toMatch(/reserved/);
    expect(projectNameError('name.')).toMatch(/dot or a space/);
    expect(projectNameError('  ')).toMatch(/empty/);
  });

  it('creates the folder with AGENTS.md and a git repository', async () => {
    const result = await createProjectFolder(dir, 'my-app', { git: true, instructions: true });
    expect(result.path).toBe(join(dir, 'my-app'));
    expect(readFileSync(join(result.path, 'AGENTS.md'), 'utf8')).toContain('# my-app');
    if (result.git) expect(existsSync(join(result.path, '.git'))).toBe(true);
    else expect(result.warnings[0]).toMatch(/git/);
  }, 30_000);

  it('refuses non-empty existing folders and missing locations', async () => {
    mkdirSync(join(dir, 'taken'));
    writeFileSync(join(dir, 'taken', 'x.txt'), 'x');
    await expect(createProjectFolder(dir, 'taken')).rejects.toThrow(/not empty/);
    await expect(createProjectFolder(join(dir, 'nope'), 'app')).rejects.toThrow(/does not exist/);
    mkdirSync(join(dir, 'empty'));
    await expect(createProjectFolder(dir, 'empty')).resolves.toMatchObject({ path: join(dir, 'empty') });
  });
});

// ---------------------------------------------------------------- web

describe('htmlToMarkdown', () => {
  it('keeps the content, drops the chrome', () => {
    const html = `<html><head><title>Docs &amp; Guide</title><script>evil()</script><style>p{}</style></head><body>
      <nav><a href="/home">Home</a></nav>
      <main><h1>Install</h1><p>Run <code>npm i x</code> then read the <a href="/api#top">API</a>.</p>
      <pre><code class="language-ts">const a = 1 &lt; 2;
console.log(a);</code></pre>
      <ul><li>One</li><li><strong>Two</strong></li></ul>
      <p>${'Long enough content. '.repeat(15)}</p></main>
      <footer>© footer</footer></body></html>`;
    const page = htmlToMarkdown(html, 'https://example.com/docs/');
    expect(page.title).toBe('Docs & Guide');
    expect(page.markdown).toContain('# Install');
    expect(page.markdown).toContain('Run `npm i x` then read the [API](https://example.com/api#top).');
    expect(page.markdown).toContain('```ts\nconst a = 1 < 2;\nconsole.log(a);\n```');
    expect(page.markdown).toContain('- One\n- **Two**');
    expect(page.markdown).not.toMatch(/evil|footer|Home/);
  });
});

describe('web tools', () => {
  let server: Server;
  let base: string;
  let agent: KhalidAgent;
  let fetched: string[];

  beforeEach(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/page') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<html><head><title>Page</title></head><body><h2>Hello</h2><p>مرحبا ${'x'.repeat(30_000)}</p></body></html>`);
      } else if (url.pathname === '/data.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      } else if (url.pathname === '/image.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(Buffer.from(PNG_1PX, 'base64'));
      } else if (url.pathname === '/search') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ results: [{ title: 'SearXNG <b>hit</b>', url: 'https://a.example', content: `about ${url.searchParams.get('q')}` }] }));
      } else {
        res.writeHead(404);
        res.end('missing');
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    fetched = [];
    // Tavily and Brave are answered locally; everything else goes to the real fetch (the local server).
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      fetched.push(`${init?.method ?? 'GET'} ${url} ${JSON.stringify(init?.headers ?? {})} ${init?.body ?? ''}`);
      if (url.startsWith('https://api.tavily.com/')) {
        return new Response(JSON.stringify({ results: [{ title: 'Tavily hit', url: 'https://t.example', content: 'tavily snippet' }] }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (url.startsWith('https://api.search.brave.com/')) {
        return new Response(JSON.stringify({ web: { results: [{ title: 'Brave hit', url: 'https://b.example', description: 'brave snippet' }] } }), { headers: { 'Content-Type': 'application/json' } });
      }
      return fetch(input, init);
    };
    agent = KhalidAgent.open({ dataDir: dir, fetch: fakeFetch });
  });
  afterEach(async () => {
    await agent.dispose();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('fetches pages as Markdown, in chunks, and refuses non-text', async () => {
    const page = await agent.web.fetchPage(`${base}/page`);
    expect(page.output).toContain('# Page\nSource:');
    expect(page.output).toContain('## Hello');
    expect(page.output).toMatch(/call web_fetch again with offset=20000/);
    const next = await agent.web.fetchPage(`${base}/page`, 20_000);
    expect(next.output).not.toContain('## Hello');
    expect((await agent.web.fetchPage(`${base}/data.json`)).output).toContain('{"ok":true}');
    await expect(agent.web.fetchPage(`${base}/image.png`)).rejects.toThrow(/Cannot read image\/png/);
    await expect(agent.web.fetchPage(`${base}/missing`)).rejects.toThrow(/HTTP 404/);
    await expect(agent.web.fetchPage('file:///etc/passwd')).rejects.toThrow(/Only http and https/);
  });

  it('offers web_search only once a provider is configured', () => {
    expect(agent.web.tools().map((t) => t.name)).toEqual(['web_fetch']);
    expect(() => agent.web.configure({ provider: 'tavily' })).toThrow(/needs an API key/);
    agent.web.configure({ provider: 'tavily', apiKey: 'tvly-secret' });
    expect(agent.web.tools().map((t) => t.name)).toEqual(['web_search', 'web_fetch']);
    expect(agent.web.view()).toEqual({ provider: 'tavily', keyStatus: 'encrypted', url: undefined });
    agent.web.configure(null);
    expect(agent.web.view().provider).toBeNull();
  });

  it('searches with Tavily, Brave and SearXNG', async () => {
    agent.web.configure({ provider: 'tavily', apiKey: 'tvly-secret' });
    expect(await agent.web.search('react 19', 3)).toEqual([{ title: 'Tavily hit', url: 'https://t.example', snippet: 'tavily snippet' }]);
    expect(fetched.at(-1)).toContain('Bearer tvly-secret');
    expect(fetched.at(-1)).toContain('"max_results":3');

    agent.web.configure({ provider: 'brave', apiKey: 'brave-key' });
    expect((await agent.web.search('electron'))[0]!.title).toBe('Brave hit');
    expect(fetched.at(-1)).toContain('q=electron');
    expect(fetched.at(-1)).toContain('brave-key');

    agent.web.configure({ provider: 'searxng', url: `${base}/` });
    expect(await agent.web.search('مرحبا')).toEqual([{ title: 'SearXNG hit', url: 'https://a.example', snippet: 'about مرحبا' }]);
  });
});

// ---------------------------------------------------------------- attachments

describe('attachments', () => {
  it('reads images and text files, and refuses binaries', () => {
    writeFileSync(join(dir, 'pic.png'), Buffer.from(PNG_1PX, 'base64'));
    writeFileSync(join(dir, 'app.ts'), 'export const x = 1;\n');
    writeFileSync(join(dir, 'blob.bin'), Buffer.from([1, 0, 2, 3]));
    expect(readAttachment(join(dir, 'pic.png'))).toMatchObject({ kind: 'image', mimeType: 'image/png', data: `data:image/png;base64,${PNG_1PX}` });
    expect(readAttachment(join(dir, 'app.ts'))).toMatchObject({ kind: 'text', data: 'export const x = 1;\n' });
    expect(() => readAttachment(join(dir, 'blob.bin'))).toThrow(/binary files cannot be attached/);
  });

  it('round-trips message content', () => {
    const content = buildUserContent('look at these', [
      { name: 'a.ts', mimeType: 'text/plain', kind: 'text', data: 'let a = 1;', size: 10 },
      { name: 'b.png', mimeType: 'image/png', kind: 'image', data: `data:image/png;base64,${PNG_1PX}`, size: 70 },
    ]);
    expect(splitUserContent({ role: 'user', content })).toEqual({
      text: 'look at these',
      files: [{ name: 'a.ts', text: 'let a = 1;' }],
      images: [`data:image/png;base64,${PNG_1PX}`],
    });
    expect(buildUserContent('plain', [])).toBe('plain');
  });

  describe('in conversations', () => {
    let mock: Mock;
    let agent: KhalidAgent;
    const tools = builtinTools();
    beforeEach(async () => {
      mock = await startMockServer();
      agent = KhalidAgent.open({ dataDir: join(dir, 'data') });
      agent.providers.add({ name: 'mock', baseUrl: mock.url });
      await agent.providers.syncModels('mock');
      agent.providers.setTitleModel('off');
    });
    afterEach(async () => {
      await agent.dispose();
      await mock.close();
    });

    it('sends images as image parts and text files as one string', async () => {
      const convo = agent.startConversation({ cwd: dir, model: 'mock/mock-chat' });
      const image = { name: 'b.png', mimeType: 'image/png', kind: 'image' as const, data: `data:image/png;base64,${PNG_1PX}`, size: 70 };
      const file = { name: 'a.ts', mimeType: 'text/plain', kind: 'text' as const, data: 'let a = 1;', size: 10 };

      await convo.send('with image', { tools, attachments: [image, file] });
      const withImage = mock.requests.at(-1)!.body.messages.at(-1);
      expect(withImage.content.map((p: { type: string }) => p.type)).toEqual(['text', 'text', 'image_url']);

      await convo.send('only a file', { tools, attachments: [file] });
      const flat = mock.requests.at(-1)!.body.messages.at(-1);
      expect(flat.content).toBe('only a file\n\n<file name="a.ts">\nlet a = 1;\n</file>');

      const stored = convo.history().find((m) => m.message.role === 'user')!;
      expect(stored.meta).toMatchObject({ attachments: [{ name: 'b.png', kind: 'image', size: 70 }, { name: 'a.ts', kind: 'text', size: 10 }], taskId: expect.any(String) });
      expect(convo.turns().map((t) => t.prompt)).toEqual(['with image', 'only a file']);
    });

    it('refuses images for models known to be text-only', async () => {
      agent.providers.addModel('mock', 'mock-chat', { supportsVision: false });
      const convo = agent.startConversation({ cwd: dir, model: 'mock/mock-chat' });
      const image = { name: 'b.png', mimeType: 'image/png', kind: 'image' as const, data: `data:image/png;base64,${PNG_1PX}`, size: 70 };
      await expect(convo.send('see?', { tools, attachments: [image] })).rejects.toThrow(/cannot read images/);
      expect(convo.history()).toHaveLength(0);
    });
  });
});
