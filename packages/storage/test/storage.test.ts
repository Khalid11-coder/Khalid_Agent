import { mkdtempSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalSecretCodec, SCHEMA_VERSION, openStore, type Store } from '../src/index.js';

let store: Store;
const dirs: string[] = [];
afterEach(() => {
  store?.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'ka-test-'));
  dirs.push(d);
  return d;
};

function seedProvider(s: Store) {
  return s.providers.insert({ id: 'p1', name: 'mock', baseUrl: 'http://x/v1', apiKeyRef: null, headers: {}, options: {}, enabled: true });
}

describe('schema', () => {
  it('safely upgrades the same v5 database from two processes at once', async () => {
    const file = join(tempDir(), 'concurrent.db');
    store = openStore(file);
    store.db.exec('DROP TABLE task_events; DROP TABLE task_actions; DROP TABLE tasks; PRAGMA user_version = 5');
    store.close();
    const moduleUrl = pathToFileURL(fileURLToPath(new URL('../dist/index.js', import.meta.url))).href;
    const script = "import(process.argv[1]).then(({openStore})=>{const s=openStore(process.argv[2]); console.log(s.db.pragma('user_version',{simple:true})); s.close()}).catch(e=>{console.error(e);process.exitCode=1})";
    const run = promisify(execFile);
    const results = await Promise.all([run(process.execPath, ['-e', script, moduleUrl, file]), run(process.execPath, ['-e', script, moduleUrl, file])]);
    expect(results.map((r) => Number(r.stdout.trim()))).toEqual([SCHEMA_VERSION, SCHEMA_VERSION]);
    store = openStore(file);
  });
  it('upgrades an existing v5 database while preserving projects and sessions', () => {
    const file = join(tempDir(), 'old.db');
    store = openStore(file);
    const project = store.projects.ensure(join(tempDir(), 'project'), 'demo');
    const session = store.sessions.create({ projectId: project.id, title: 'existing chat' });
    store.db.exec('DROP TABLE task_events; DROP TABLE task_actions; DROP TABLE tasks; PRAGMA user_version = 5');
    store.close();
    store = openStore(file);
    expect(store.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(store.sessions.get(session.id)?.title).toBe('existing chat');
    expect(store.projects.get(project.id)?.name).toBe('demo');
    expect(store.tasks.list()).toEqual([]);
  });
  it('migrates a fresh file and is idempotent on reopen', () => {
    const file = join(tempDir(), 'db.sqlite');
    store = openStore(file);
    expect(store.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    store.close();
    store = openStore(file);
    expect(store.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
  });
});

describe('models', () => {
  it('re-sync replaces remote models but keeps manual ones and disabled flags', () => {
    store = openStore(':memory:');
    seedProvider(store);
    const base = { displayName: null, contextWindow: null, maxOutputTokens: null, supportsTools: null, supportsVision: null, supportsReasoning: null, priceInput: null, priceOutput: null };
    store.models.syncRemote('p1', [{ ...base, modelId: 'a' }, { ...base, modelId: 'b' }]);
    store.models.upsert({ ...base, providerId: 'p1', modelId: 'custom', source: 'manual', enabled: true });
    store.models.setEnabled('p1', 'a', false);
    store.models.syncRemote('p1', [{ ...base, modelId: 'a', contextWindow: 1000 }, { ...base, modelId: 'c' }]);

    const models = store.models.list('p1');
    expect(models.map((m) => m.modelId)).toEqual(['a', 'c', 'custom']);
    expect(models[0]).toMatchObject({ enabled: false, contextWindow: 1000 });
  });

  it('cascades when the provider is deleted', () => {
    store = openStore(':memory:');
    seedProvider(store);
    store.models.upsert({ providerId: 'p1', modelId: 'm', displayName: null, contextWindow: null, maxOutputTokens: null, supportsTools: true, supportsVision: null, supportsReasoning: null, priceInput: 1, priceOutput: 2, source: 'manual', enabled: true });
    store.providers.delete('p1');
    expect(store.models.list()).toHaveLength(0);
  });
});

describe('sessions & messages', () => {
  it('appends in order, forks, searches (incl. Arabic) and cascades deletes', () => {
    store = openStore(':memory:');
    const project = store.projects.ensure('D:\\proj', 'proj');
    expect(store.projects.ensure('D:\\proj', 'other').id).toBe(project.id);

    const s = store.sessions.create({ projectId: project.id, model: 'mock/mock-chat' });
    store.messages.append(s.id, { role: 'user', content: 'كيف أبني منصة agent؟' });
    store.messages.append(s.id, { role: 'assistant', content: 'Start with the provider layer' }, { promptTokens: 10, completionTokens: 5, cost: 0.01 });
    store.messages.append(s.id, { role: 'user', content: 'and then?' });

    expect(store.messages.list(s.id).map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(store.sessions.resolve(s.id.slice(0, 8)).id).toBe(s.id);

    const fork = store.sessions.fork(s.id, 2);
    expect(store.messages.list(fork.id)).toHaveLength(2);
    expect(fork).toMatchObject({ parentSessionId: s.id, forkedFromSeq: 2 });

    expect(store.messages.search('منصة').map((h) => h.sessionId).sort()).toEqual([s.id, fork.id].sort());
    expect(store.messages.search('provider layer')[0]?.snippet).toContain('[provider]');
    expect(store.messages.search('"quoted" weird*')).toEqual([]);

    expect(store.sessions.list({ projectId: project.id }).map((x) => x.messageCount).sort()).toEqual([2, 3]);

    store.sessions.delete(s.id);
    expect(store.messages.search('منصة').map((h) => h.sessionId)).toEqual([fork.id]);
    expect(store.sessions.get(fork.id)?.parentSessionId).toBeNull();
  });

  it('deleteIfEmpty only removes sessions without messages', () => {
    store = openStore(':memory:');
    const empty = store.sessions.create({ projectId: null });
    const used = store.sessions.create({ projectId: null });
    store.messages.append(used.id, { role: 'user', content: 'hi' });
    expect(store.sessions.deleteIfEmpty(empty.id)).toBe(true);
    expect(store.sessions.deleteIfEmpty(used.id)).toBe(false);
  });
});

describe('LocalSecretCodec', () => {
  it('round-trips encrypted keys, resolves env refs, and rejects tampering', () => {
    const codec = new LocalSecretCodec(join(tempDir(), 'secret.key'));
    const ref = codec.encode('sk-test-123');
    expect(ref).toMatch(/^enc:v1:/);
    expect(ref).not.toContain('sk-test');
    expect(codec.decode(ref)).toBe('sk-test-123');

    process.env.KA_TEST_KEY = 'from-env';
    expect(codec.decode('env:KA_TEST_KEY')).toBe('from-env');
    expect(codec.decode('env:KA_MISSING_KEY')).toBeNull();
    process.env.KA_EMPTY_KEY = '  ';
    expect(codec.decode('env:KA_EMPTY_KEY')).toBeNull();

    const parts = ref.split(':');
    parts[4] = Buffer.from('tampered').toString('base64');
    expect(() => codec.decode(parts.join(':'))).toThrow();
  });
});
