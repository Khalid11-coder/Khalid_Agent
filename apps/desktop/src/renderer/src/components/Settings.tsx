import { Blocks, Brain, Check, Cpu, KeyRound, Plug, RefreshCw, Shield, SlidersHorizontal, Star, Terminal, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Memory } from '@khalid-agent/shared';
import type { CliStatus, ExtensionsView, PermissionMode, ProviderPresetView, RuleAction, RuleSets, UpdateStatus, WebSearchView } from '../../../shared/api';
import { useT, type MessageKey } from '../i18n';
import { api, attempt, refreshDetail, refreshProviders, setUi, toast, useApp, type SettingsTab } from '../store';
import { Badge, Button, Field, IconButton, Input, Segmented, Select, Spinner, cx, formatTokens, timeAgo } from './ui';

// ---------------- General ----------------

function UpdatesRow() {
  const t = useT();
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  useEffect(() => {
    void api.call('app.update').then(setStatus);
    return api.on('update:status', setStatus);
  }, []);
  if (!status) return null;
  const label: Record<UpdateStatus['state'], string> = {
    disabled: t('updatesDisabled'),
    idle: t('updatesIdle'),
    checking: t('updatesChecking'),
    none: t('updatesNone'),
    downloading: `${t('updatesDownloading')} ${status.version ?? ''} ${status.progress ? `(${status.progress}%)` : ''}`,
    ready: `${t('updatesReady')} ${status.version ?? ''}`,
    error: `${t('error')}: ${status.error ?? ''}`,
  };
  return (
    <div className="flex items-center gap-3 rounded-xl border border-line p-4">
      <RefreshCw size={16} className="shrink-0 text-muted" />
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-medium">{t('updates')}</div>
        <div className={cx('text-[12.5px]', status.state === 'error' ? 'text-bad' : 'text-muted')} dir="auto">
          {label[status.state]}
        </div>
      </div>
      {status.state === 'ready' ? (
        <Button variant="primary" onClick={() => void api.call('app.installUpdate')}>
          {t('restartToUpdate')}
        </Button>
      ) : (
        <Button
          disabled={status.state === 'disabled' || status.state === 'checking' || status.state === 'downloading'}
          onClick={() => void attempt(async () => setStatus(await api.call('app.checkUpdates')))}
        >
          {status.state === 'checking' ? <Spinner size={12} /> : null}
          {t('checkUpdates')}
        </Button>
      )}
    </div>
  );
}

function CliRow() {
  const t = useT();
  const [status, setStatus] = useState<CliStatus | null>(null);
  useEffect(() => {
    void api.call('app.cliStatus').then(setStatus);
  }, []);
  if (!status?.supported) return null;
  return (
    <div className="flex items-center gap-3 rounded-xl border border-line p-4">
      <Terminal size={16} className="shrink-0 text-muted" />
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-medium">{t('cliTitle')}</div>
        <div className="text-[12.5px] text-muted">{status.current ? t('cliInstalled') : status.installed ? t('cliOther') : t('cliHint')}</div>
        {status.installed && <div className="ltr-block mt-0.5 truncate font-mono text-[11.5px] text-muted">{status.path}</div>}
      </div>
      {status.current ? (
        <Button onClick={() => void attempt(async () => setStatus(await api.call('app.uninstallCli')))}>{t('remove')}</Button>
      ) : (
        <Button
          variant="primary"
          onClick={() =>
            void attempt(async () => {
              setStatus(await api.call('app.installCli'));
              toast(t('cliDone'));
            })
          }
        >
          {t('cliInstall')}
        </Button>
      )}
    </div>
  );
}

function General() {
  const t = useT();
  const ui = useApp((s) => s.ui);
  const info = useApp((s) => s.info);
  return (
    <div className="space-y-6">
      <Field label={t('language')}>
        <Segmented value={ui.language} onChange={(language) => void setUi({ language })} options={[{ value: 'ar', label: 'العربية' }, { value: 'en', label: 'English' }]} />
      </Field>
      <Field label={t('theme')}>
        <Segmented
          value={ui.theme}
          onChange={(theme) => void setUi({ theme })}
          options={[
            { value: 'dark', label: t('themeDark') },
            { value: 'light', label: t('themeLight') },
            { value: 'system', label: t('themeSystem') },
          ]}
        />
      </Field>
      <Field label={t('defaultMode')}>
        <Segmented<PermissionMode>
          value={ui.mode}
          onChange={(mode) => void setUi({ mode })}
          options={[
            { value: 'ask', label: t('modeAsk'), title: t('modeAskHint') },
            { value: 'auto', label: t('modeAuto'), title: t('modeAutoHint') },
            { value: 'plan', label: t('modePlan'), title: t('modePlanHint') },
          ]}
        />
      </Field>
      {info && (
        <div className="space-y-1.5 rounded-xl border border-line bg-panel2/50 p-4 text-[13px]">
          <Row label={t('version')} value={info.version} />
          <Row label={t('dataDir')} value={info.dataDir} mono />
          <Row label={t('shell')} value={info.shell} />
          <p className="pt-1 text-[12px] text-muted">{t('sharedWithCli')}</p>
        </div>
      )}
      <UpdatesRow />
      <CliRow />
    </div>
  );
}

const Row = ({ label, value, mono }: { label: string; value: string; mono?: boolean }) => (
  <div className="flex gap-3">
    <span className="w-32 shrink-0 text-muted">{label}</span>
    <span className={cx('min-w-0 break-all', mono && 'ltr-block font-mono text-[12px]')}>{value}</span>
  </div>
);

// ---------------- Providers ----------------

type KeyMode = 'paste' | 'env' | 'none';

function AddProvider({ onDone }: { onDone: () => void }) {
  const t = useT();
  const [presets, setPresets] = useState<ProviderPresetView[]>([]);
  const [presetId, setPresetId] = useState('openrouter');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [keyMode, setKeyMode] = useState<KeyMode>('paste');
  const [key, setKey] = useState('');
  const [env, setEnv] = useState('');
  const [busy, setBusy] = useState(false);
  const providerList = useApp((s) => s.providers);
  const existing = useMemo(() => providerList.map((p) => p.name), [providerList]);

  useEffect(() => {
    void api.call('providers.presets').then(setPresets);
  }, []);

  useEffect(() => {
    const preset = presets.find((p) => p.id === presetId);
    let base = preset?.id ?? '';
    for (let i = 2; base && existing.includes(base); i++) base = `${preset!.id}-${i}`;
    setName(base);
    setBaseUrl(preset?.baseUrl ?? '');
    setEnv(preset?.apiKeyEnv ?? '');
    setKeyMode(preset?.local ? 'none' : 'paste');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetId, presets]);

  const save = async () => {
    setBusy(true);
    const added = await attempt(() =>
      api.call('providers.add', {
        name,
        baseUrl,
        apiKey: keyMode === 'paste' ? key : undefined,
        apiKeyEnv: keyMode === 'env' ? env : undefined,
      }),
    );
    setBusy(false);
    if (!added) return;
    await refreshProviders();
    if (!useApp.getState().defaultModel) {
      const first = useApp.getState().models.find((m) => m.providerName === added.name);
      if (first) {
        await api.call('models.setDefault', first.ref);
        await refreshProviders();
      }
    }
    await refreshDetail();
    toast(`${added.name}: ${added.modelCount} ${t('modelsCount')}`);
    onDone();
  };

  return (
    <div className="space-y-4 rounded-xl border border-accent/40 bg-accent-soft/30 p-4">
      <Field label={t('preset')}>
        <Select value={presetId} onChange={(e) => setPresetId(e.target.value)} className="w-full">
          {presets.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
          <option value="">{t('custom')}</option>
        </Select>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('name')}>
          <Input value={name} onChange={(e) => setName(e.target.value)} dir="ltr" placeholder="my-provider" />
        </Field>
        <Field label={t('baseUrl')}>
          <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} dir="ltr" placeholder="https://api.example.com/v1" />
        </Field>
      </div>
      <Field label={t('apiKey')} hint={keyMode === 'paste' ? t('keyEncrypted') : undefined}>
        <div className="space-y-2">
          <Segmented<KeyMode>
            value={keyMode}
            onChange={setKeyMode}
            options={[
              { value: 'paste', label: t('keyPaste') },
              { value: 'env', label: t('keyEnv') },
              { value: 'none', label: t('keyNone') },
            ]}
          />
          {keyMode === 'paste' && <Input type="password" value={key} onChange={(e) => setKey(e.target.value)} dir="ltr" placeholder="sk-…" autoComplete="off" />}
          {keyMode === 'env' && <Input value={env} onChange={(e) => setEnv(e.target.value)} dir="ltr" placeholder="OPENROUTER_API_KEY" />}
        </div>
      </Field>
      <div className="flex justify-end gap-2">
        <Button onClick={onDone}>{t('cancel')}</Button>
        <Button variant="primary" onClick={() => void save()} disabled={busy || !name || !baseUrl || (keyMode === 'paste' && !key) || (keyMode === 'env' && !env)}>
          {busy ? <Spinner /> : <Plug size={15} />}
          {busy ? t('adding') : t('add')}
        </Button>
      </div>
    </div>
  );
}

function Providers() {
  const t = useT();
  const providers = useApp((s) => s.providers);
  const [adding, setAdding] = useState(providers.length === 0);
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<Record<string, string>>({});

  const run = async (name: string, what: 'test' | 'sync') => {
    setBusy(`${name}:${what}`);
    if (what === 'test') {
      const r = await attempt(() => api.call('providers.test', name));
      if (r) setStatus((s) => ({ ...s, [name]: r.ok ? `${t('testOk')} · ${r.latencyMs}ms · ${r.modelCount} ${t('modelsCount')}` : `✗ ${r.error}` }));
    } else {
      const n = await attempt(() => api.call('providers.sync', name));
      if (n !== undefined) setStatus((s) => ({ ...s, [name]: `${n} ${t('modelsCount')}` }));
      await refreshProviders();
    }
    setBusy(null);
  };

  return (
    <div className="space-y-3">
      {!adding && (
        <Button variant="primary" onClick={() => setAdding(true)}>
          <Plug size={15} />
          {t('addProvider')}
        </Button>
      )}
      {adding && <AddProvider onDone={() => setAdding(false)} />}
      {providers.length === 0 && !adding && <p className="text-muted">{t('noProviders')}</p>}
      {providers.map((p) => (
        <div key={p.id} className="rounded-xl border border-line p-4">
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="font-semibold" dir="ltr">{p.name}</span>
                <Badge tone={p.keyStatus === 'none' ? 'muted' : 'ok'}>
                  <KeyRound size={11} />
                  {p.keyStatus}
                </Badge>
                <Badge>
                  {p.modelCount} {t('modelsCount')}
                </Badge>
              </div>
              <div className="ltr-block mt-1 truncate font-mono text-[12px] text-muted">{p.baseUrl}</div>
            </div>
            <label className="flex items-center gap-1.5 text-[12.5px] text-muted">
              <input
                type="checkbox"
                checked={p.enabled}
                onChange={(e) => void attempt(async () => (await api.call('providers.update', p.name, { enabled: e.target.checked }), await refreshProviders()))}
              />
              {t('enabled')}
            </label>
            <Button size="sm" onClick={() => void run(p.name, 'test')} disabled={busy !== null}>
              {busy === `${p.name}:test` ? <Spinner size={12} /> : <Check size={13} />}
              {t('test')}
            </Button>
            <Button size="sm" onClick={() => void run(p.name, 'sync')} disabled={busy !== null}>
              {busy === `${p.name}:sync` ? <Spinner size={12} /> : <RefreshCw size={13} />}
              {t('sync')}
            </Button>
            <IconButton
              label={t('remove')}
              onClick={() => {
                if (window.confirm(`${t('remove')} ${p.name}?`)) void attempt(async () => (await api.call('providers.remove', p.name), await refreshProviders()));
              }}
            >
              <Trash2 size={15} />
            </IconButton>
          </div>
          {status[p.name] && (
            <div className={cx('mt-2 text-[12.5px]', status[p.name]!.startsWith('✗') ? 'text-bad' : 'text-ok')} dir="auto">
              {status[p.name]}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

// ---------------- Models ----------------

function Models() {
  const t = useT();
  const models = useApp((s) => s.models);
  const providers = useApp((s) => s.providers);
  const defaultModel = useApp((s) => s.defaultModel);
  const [titleModel, setTitleModel] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [manualProvider, setManualProvider] = useState(providers[0]?.name ?? '');
  const [manualId, setManualId] = useState('');

  useEffect(() => {
    if (!providers.some((p) => p.name === manualProvider)) {
      setManualProvider(providers[0]?.name ?? '');
    }
  }, [providers, manualProvider]);

  useEffect(() => {
    void api.call('models.titleModel').then(setTitleModel);
  }, []);

  const shown = useMemo(() => models.filter((m) => m.ref.toLowerCase().includes(filter.toLowerCase())).slice(0, 300), [models, filter]);

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('defaultModel')}>
          <Select
            value={defaultModel ?? ''}
            onChange={(e) => void attempt(async () => (await api.call('models.setDefault', e.target.value), await refreshProviders()))}
            className="w-full font-mono text-[12.5px]"
            dir="ltr"
          >
            {!defaultModel && <option value="">—</option>}
            {models.filter((m) => m.enabled).map((m) => (
              <option key={m.ref} value={m.ref}>
                {m.ref}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t('titleModel')}>
          <Select
            value={titleModel ?? ''}
            onChange={(e) =>
              void attempt(async () => setTitleModel(await api.call('models.setTitleModel', e.target.value === '' ? null : e.target.value)))
            }
            className="w-full font-mono text-[12.5px]"
            dir="ltr"
          >
            <option value="">{t('titleDefault')}</option>
            <option value="off">{t('titleOff')}</option>
            {models.filter((m) => m.enabled).map((m) => (
              <option key={m.ref} value={m.ref}>
                {m.ref}
              </option>
            ))}
          </Select>
        </Field>
      </div>

      <div className="flex items-end gap-2 rounded-xl border border-line p-3">
        <Field label={t('addModel')}>
          <div className="flex gap-2">
            <Select value={manualProvider} onChange={(e) => setManualProvider(e.target.value)} dir="ltr">
              {providers.map((p) => (
                <option key={p.id} value={p.name}>
                  {p.name}
                </option>
              ))}
            </Select>
            <Input value={manualId} onChange={(e) => setManualId(e.target.value)} placeholder={t('modelId')} dir="ltr" className="w-72" />
            <Button
              disabled={!manualProvider || !manualId.trim()}
              onClick={() => void attempt(async () => (await api.call('models.add', manualProvider, manualId.trim()), setManualId(''), await refreshProviders()))}
            >
              {t('add')}
            </Button>
          </div>
        </Field>
      </div>

      <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t('filter')} dir="ltr" />
      <div className="overflow-hidden rounded-xl border border-line">
        <table className="w-full text-[12.5px]">
          <thead className="bg-panel2 text-muted">
            <tr>
              <th className="px-3 py-2 text-start font-medium">ID</th>
              <th className="px-3 py-2 text-start font-medium">{t('context')}</th>
              <th className="px-3 py-2 text-start font-medium">$ / 1M</th>
              <th className="px-3 py-2 text-start font-medium">{t('tools')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {shown.map((m) => (
              <tr key={m.ref} className="border-t border-line">
                <td className="ltr-block px-3 py-1.5 font-mono">{m.ref}</td>
                <td className="px-3 py-1.5 text-muted">{formatTokens(m.contextWindow)}</td>
                <td className="px-3 py-1.5 text-muted" dir="ltr">
                  {m.priceInput == null ? '–' : `${m.priceInput} / ${m.priceOutput}`}
                </td>
                <td className="px-3 py-1.5">{m.supportsTools === null ? <span className="text-muted">?</span> : m.supportsTools ? <Check size={13} className="text-ok" /> : <X size={13} className="text-muted" />}</td>
                <td className="px-3 py-1.5 text-end">
                  {m.ref === defaultModel ? (
                    <Badge tone="accent">
                      <Star size={11} />
                      {t('isDefault')}
                    </Badge>
                  ) : (
                    <button type="button" className="text-[12px] text-accent hover:underline" onClick={() => void attempt(async () => (await api.call('models.setDefault', m.ref), await refreshProviders()))}>
                      {t('setDefault')}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ---------------- Permissions ----------------

const ACTION_TONE: Record<RuleAction, 'ok' | 'warn' | 'bad'> = { allow: 'ok', ask: 'warn', deny: 'bad' };

function RuleList({ rules, onRemove }: { rules: Record<RuleAction, string[]>; onRemove?: (rule: string) => void }) {
  const t = useT();
  const rows = (['deny', 'ask', 'allow'] as RuleAction[]).flatMap((a) => rules[a].map((r) => ({ a, r })));
  if (rows.length === 0) return <p className="text-[12.5px] text-muted">{t('noRules')}</p>;
  return (
    <ul className="space-y-1">
      {rows.map(({ a, r }) => (
        <li key={`${a}:${r}`} className="flex items-center gap-2">
          <Badge tone={ACTION_TONE[a]} className="w-12 justify-center">
            {a}
          </Badge>
          <code className="ltr-block min-w-0 flex-1 truncate font-mono text-[12.5px]">{r}</code>
          {onRemove && (
            <IconButton label={t('remove')} className="size-7" onClick={() => onRemove(r)}>
              <Trash2 size={13} />
            </IconButton>
          )}
        </li>
      ))}
    </ul>
  );
}

function Permissions() {
  const t = useT();
  const projectId = useApp((s) => s.activeProjectId);
  const sessionId = useApp((s) => s.activeSessionId);
  const [sets, setSets] = useState<RuleSets | null>(null);
  const [scope, setScope] = useState<'project' | 'global'>('project');
  const [action, setAction] = useState<RuleAction>('allow');
  const [rule, setRule] = useState('');

  const load = async () => setSets(await api.call('permissions.get', projectId, sessionId ?? undefined));
  useEffect(() => {
    void attempt(load);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, sessionId]);

  const remove = (s: 'project' | 'global') => (r: string) => void attempt(async () => (await api.call('permissions.remove', s, r, projectId ?? undefined), await load()));

  return (
    <div className="space-y-5">
      <div className="space-y-1 text-[13px] text-muted">
        <p>{t('rulesIntro')}</p>
        <p className="ltr-block font-mono text-[12px]">{t('ruleExamples')}</p>
      </div>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (rule.trim()) void attempt(async () => (await api.call('permissions.add', projectId ? scope : 'global', action, rule.trim(), projectId ?? undefined), setRule(''), await load()));
        }}
      >
        <Select value={projectId ? scope : 'global'} onChange={(e) => setScope(e.target.value as 'project' | 'global')}>
          {projectId && <option value="project">{t('scopeProject')}</option>}
          <option value="global">{t('scopeGlobal')}</option>
        </Select>
        <Select value={action} onChange={(e) => setAction(e.target.value as RuleAction)} dir="ltr">
          <option value="allow">allow</option>
          <option value="ask">ask</option>
          <option value="deny">deny</option>
        </Select>
        <Input value={rule} onChange={(e) => setRule(e.target.value)} placeholder="run_command(npm test*)" dir="ltr" className="flex-1 font-mono" />
        <Button variant="primary" type="submit" disabled={!rule.trim()}>
          {t('add')}
        </Button>
      </form>
      {sets && (
        <div className="grid gap-3">
          {sets.session && (
            <Section title={t('scopeSession')} note={t('readOnly')}>
              <RuleList rules={sets.session} />
            </Section>
          )}
          {projectId && <Section title={t('scopeProject')}>
            <RuleList rules={sets.project} onRemove={remove('project')} />
          </Section>}
          {projectId && <Section title={t('scopeFile')} note={t('readOnly')}>
            {sets.fileError && <p className="mb-2 text-[12.5px] text-bad">{sets.fileError}</p>}
            <RuleList rules={sets.file} />
          </Section>}
          <Section title={t('scopeGlobal')}>
            <RuleList rules={sets.global} onRemove={remove('global')} />
          </Section>
        </div>
      )}
    </div>
  );
}

const Section = ({ title, note, children }: { title: string; note?: string; children: ReactNode }) => (
  <div className="rounded-xl border border-line p-3.5">
    <div className="mb-2.5 flex items-center gap-2 text-[13px] font-semibold">
      {title}
      {note && <span className="font-normal text-muted">· {note}</span>}
    </div>
    {children}
  </div>
);

// ---------------- Memory ----------------

function MemoryTab() {
  const t = useT();
  const lang = useApp((s) => s.ui.language);
  const projectId = useApp((s) => s.activeProjectId);
  const [items, setItems] = useState<Memory[]>([]);
  const [text, setText] = useState('');
  const [global, setGlobal] = useState(false);
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null);

  const load = async () => setItems(await api.call('memory.list', projectId));
  useEffect(() => {
    void attempt(load);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  return (
    <div className="space-y-4">
      <p className="text-[13px] text-muted">{t('memoryIntro')}</p>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) void attempt(async () => (await api.call('memory.add', global || !projectId ? null : projectId, text), setText(''), await load()));
        }}
      >
        <Select value={global || !projectId ? 'g' : 'p'} onChange={(e) => setGlobal(e.target.value === 'g')}>
          {projectId && <option value="p">{t('memoryProject')}</option>}
          <option value="g">{t('memoryGlobal')}</option>
        </Select>
        <Input value={text} onChange={(e) => setText(e.target.value)} placeholder={t('memoryPlaceholder')} dir="auto" className="flex-1" />
        <Button variant="primary" type="submit" disabled={!text.trim()}>
          {t('add')}
        </Button>
      </form>
      {items.length === 0 && <p className="text-muted">{t('noMemories')}</p>}
      <ul className="space-y-2">
        {items.map((m) => (
          <li key={m.id} className="flex items-start gap-3 rounded-xl border border-line px-3.5 py-2.5">
            <Badge tone={m.projectId ? 'muted' : 'accent'} className="mt-0.5 shrink-0">
              m{m.id} · {m.projectId ? t('memoryProject') : t('memoryGlobal')}
            </Badge>
            {editing?.id === m.id ? (
              <form
                className="flex flex-1 gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void attempt(async () => (await api.call('memory.update', m.id, editing.text), setEditing(null), await load()));
                }}
              >
                <Input autoFocus value={editing.text} onChange={(e) => setEditing({ id: m.id, text: e.target.value })} dir="auto" />
                <Button type="submit" size="sm">
                  {t('save')}
                </Button>
              </form>
            ) : (
              <button type="button" className="min-w-0 flex-1 text-start text-[13.5px]" dir="auto" title={t('edit')} onClick={() => setEditing({ id: m.id, text: m.content })}>
                {m.content}
              </button>
            )}
            <span className="shrink-0 text-[11.5px] text-muted">
              {m.source === 'agent' ? t('byAgent') : t('byYou')} · {timeAgo(m.updatedAt, lang)}
            </span>
            <IconButton label={t('remove')} className="size-7" onClick={() => void attempt(async () => (await api.call('memory.remove', m.id), await load()))}>
              <Trash2 size={13} />
            </IconButton>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------- Web search ----------------

type SearchChoice = 'none' | 'tavily' | 'brave' | 'searxng';

function WebSearchSection() {
  const t = useT();
  const [view, setView] = useState<WebSearchView | null>(null);
  const [choice, setChoice] = useState<SearchChoice>('none');
  const [key, setKey] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    void api.call('web.get').then((v) => {
      setView(v);
      setChoice(v.provider ?? 'none');
      setUrl(v.url ?? '');
    });
  }, []);

  const save = async () => {
    setResult(null);
    const next = choice === 'none' ? null : { provider: choice, apiKey: key || undefined, url: choice === 'searxng' ? url : undefined };
    const v = await api.call('web.set', next);
    setView(v);
    setKey('');
    toast(t('saved'));
  };

  const test = async () => {
    setBusy(true);
    setResult(null);
    try {
      const r = await api.call('web.test', 'Khalid_Agent OpenAI compatible API');
      setResult(r.count ? `✓ ${r.count} ${t('webResults')}${r.first ? ` — ${r.first.title}` : ''}` : t('noResults'));
    } catch (err) {
      setResult(`✗ ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const needsKey = choice === 'tavily' || choice === 'brave';
  const keyMissing = needsKey && !key && !(view?.provider === choice && view.keyStatus !== 'none');

  return (
    <Section title={t('webSearch')}>
      <p className="mb-3 text-[12.5px] text-muted">{t('webIntro')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={choice} onChange={(e) => setChoice(e.target.value as SearchChoice)}>
          <option value="none">{t('webOff')}</option>
          <option value="tavily">Tavily</option>
          <option value="brave">Brave Search</option>
          <option value="searxng">SearXNG</option>
        </Select>
        {needsKey && (
          <Input
            type="password"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder={view?.provider === choice && view.keyStatus !== 'none' ? `${t('apiKey')} (${view.keyStatus})` : t('apiKey')}
            dir="ltr"
            autoComplete="off"
            className="min-w-56 flex-1"
          />
        )}
        {choice === 'searxng' && <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://localhost:8080" dir="ltr" className="min-w-56 flex-1 font-mono" />}
        <Button variant="primary" onClick={() => void attempt(save)} disabled={keyMissing || (choice === 'searxng' && !url.trim())}>
          {t('save')}
        </Button>
        {view?.provider && (
          <Button onClick={() => void test()} disabled={busy}>
            {busy ? <Spinner size={12} /> : null}
            {t('test')}
          </Button>
        )}
      </div>
      {needsKey && <p className="mt-2 text-[12px] text-muted">{choice === 'tavily' ? t('webTavilyHint') : t('webBraveHint')}</p>}
      {result && (
        <p className={cx('mt-2 text-[12.5px]', result.startsWith('✗') ? 'text-bad' : 'text-ok')} dir="auto">
          {result}
        </p>
      )}
      <p className="mt-2 text-[12px] text-muted">{t('webFetchNote')}</p>
    </Section>
  );
}

// ---------------- Extensions ----------------

function Extensions() {
  const t = useT();
  const projectId = useApp((s) => s.activeProjectId);
  const [view, setView] = useState<ExtensionsView | null>(null);
  const [loading, setLoading] = useState(false);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'command' | 'url'>('command');
  const [target, setTarget] = useState('');
  const [scope, setScope] = useState<'project' | 'global'>('project');

  const load = async () => {
    setLoading(true);
    try {
      setView(await api.call('extensions.get', projectId));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void attempt(load);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const add = async () => {
    // "npx -y pkg ." → command + args (quoted parts kept together).
    const parts = target.match(/"[^"]*"|'[^']*'|\S+/g)?.map((p) => p.replace(/^["']|["']$/g, '')) ?? [];
    const config = kind === 'url' ? { url: target.trim() } : { command: parts[0] ?? '', args: parts.slice(1) };
    await api.call('extensions.addMcp', projectId ? scope : 'global', name.trim(), config, projectId ?? undefined);
    setName('');
    setTarget('');
    await load();
  };

  const stateBadge = (state: string) =>
    state === 'connected' ? <Badge tone="ok">{t('connected')}</Badge> : state === 'untrusted' ? <Badge tone="warn">{t('untrusted')}</Badge> : <Badge tone={state === 'error' ? 'bad' : 'muted'}>{state}</Badge>;

  return (
    <div className="space-y-5">
      <p className="text-[13px] text-muted">{t('extensionsIntro')}</p>

      <WebSearchSection />

      <Section title={t('mcpServers')} note={loading ? '…' : undefined}>
        {view && view.mcp.length === 0 && <p className="text-[12.5px] text-muted">{t('noMcp')}</p>}
        <ul className="space-y-2">
          {view?.mcp.map((s) => (
            <li key={`${s.scope}:${s.name}`} className="rounded-lg border border-line px-3 py-2">
              <div className="flex items-center gap-2">
                <span className="font-mono text-[13px] font-semibold" dir="ltr">{s.name}</span>
                {stateBadge(s.state)}
                <Badge>{s.scope}</Badge>
                <span className="ltr-block min-w-0 flex-1 truncate font-mono text-[12px] text-muted">{s.target}</span>
                {s.scope !== 'project-file' && (
                  <IconButton
                    label={t('remove')}
                    className="size-7"
                    onClick={() => void attempt(async () => (await api.call('extensions.removeMcp', s.scope as 'project' | 'global', s.name, projectId ?? undefined), await load()))}
                  >
                    <Trash2 size={13} />
                  </IconButton>
                )}
              </div>
              {s.tools.length > 0 && <div className="ltr-block mt-1 font-mono text-[11.5px] text-muted">{s.tools.join(' · ')}</div>}
              {s.error && <div className="mt-1 text-[12px] text-bad" dir="auto">{s.error}</div>}
            </li>
          ))}
        </ul>
        <form
          className="mt-3 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && target.trim()) void attempt(add);
          }}
        >
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('name')} dir="ltr" className="w-36" />
          <Select value={kind} onChange={(e) => setKind(e.target.value as 'command' | 'url')}>
            <option value="command">{t('mcpCommand')}</option>
            <option value="url">{t('mcpUrl')}</option>
          </Select>
          <Input
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            placeholder={kind === 'url' ? 'https://example.com/mcp' : 'npx -y @modelcontextprotocol/server-filesystem .'}
            dir="ltr"
            className="min-w-64 flex-1 font-mono"
          />
          <Select value={projectId ? scope : 'global'} onChange={(e) => setScope(e.target.value as 'project' | 'global')}>
            {projectId && <option value="project">{t('scopeProject')}</option>}
            <option value="global">{t('scopeGlobal')}</option>
          </Select>
          <Button variant="primary" type="submit" disabled={!name.trim() || !target.trim()}>
            {t('add')}
          </Button>
        </form>
      </Section>

      {view && view.shared.length > 0 && (
        <Section title={t('sharedTitle')}>
          <p className="mb-2 text-[12.5px] text-warn">{t('sharedHint')}</p>
          <ul className="space-y-1.5">
            {view.shared.map((i) => (
              <li key={i.fingerprint} className="flex items-center gap-2 text-[12.5px]">
                <Badge tone={i.trusted ? 'ok' : 'warn'}>{i.kind === 'mcp' ? 'MCP' : i.label}</Badge>
                {i.kind === 'mcp' && <span className="font-mono font-semibold">{i.label}</span>}
                <code className="ltr-block min-w-0 flex-1 truncate font-mono text-muted">{i.detail}</code>
                {!i.trusted && (
                  <Button size="sm" disabled={!projectId} onClick={() => void attempt(async () => { if (projectId) { await api.call('extensions.trust', projectId, [i.fingerprint]); await load(); } })}>
                    <Shield size={12} />
                    {t('trust')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title={t('skillsTitle')}>
        {view && view.skills.length === 0 && <p className="ltr-block text-[12.5px] text-muted">{t('noSkills')}</p>}
        <ul className="space-y-1">
          {view?.skills.map((s) => (
            <li key={s.name} className="flex items-center gap-2 text-[13px]" title={s.path}>
              <code className="font-mono text-accent">/{s.name}</code>
              <Badge>{s.scope}</Badge>
              <span className="min-w-0 flex-1 truncate text-muted" dir="auto">
                {s.description}
              </span>
            </li>
          ))}
        </ul>
      </Section>

      <Section title={t('hooksTitle')}>
        {view && view.hooks.length === 0 && <p className="ltr-block text-[12.5px] text-muted">{t('noHooks')}</p>}
        <ul className="space-y-1">
          {view?.hooks.map((h, i) => (
            <li key={i} className="flex items-center gap-2 text-[12.5px]">
              <Badge tone="accent">{h.event}</Badge>
              <code className="font-mono text-muted">{h.matcher}</code>
              {!h.trusted && <Badge tone="warn">{t('untrusted')}</Badge>}
              <code className="ltr-block min-w-0 flex-1 truncate font-mono">{h.command}</code>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

// ---------------- Shell ----------------

const TABS: { id: SettingsTab; label: MessageKey; icon: ReactNode }[] = [
  { id: 'general', label: 'general', icon: <SlidersHorizontal size={15} /> },
  { id: 'providers', label: 'providers', icon: <Plug size={15} /> },
  { id: 'models', label: 'models', icon: <Cpu size={15} /> },
  { id: 'permissions', label: 'permissions', icon: <Shield size={15} /> },
  { id: 'memory', label: 'memory', icon: <Brain size={15} /> },
  { id: 'extensions', label: 'extensions', icon: <Blocks size={15} /> },
];

export function Settings({ tab }: { tab: SettingsTab }) {
  const t = useT();
  const close = () => useApp.setState({ settingsTab: null });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="fixed inset-0 z-30 flex bg-black/45 p-8 backdrop-blur-[2px]" onMouseDown={close}>
      <div className="mx-auto flex h-full w-full max-w-5xl overflow-hidden rounded-2xl border border-line bg-panel shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
        <nav className="w-52 shrink-0 space-y-0.5 border-e border-line bg-panel2/40 p-3">
          <h2 className="px-2.5 pt-1 pb-3 text-[15px] font-semibold">{t('settings')}</h2>
          {TABS.map((x) => (
            <button
              key={x.id}
              type="button"
              onClick={() => useApp.setState({ settingsTab: x.id })}
              className={cx('flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13.5px]', tab === x.id ? 'bg-panel font-medium shadow-sm' : 'text-muted hover:text-fg')}
            >
              {x.icon}
              {t(x.label)}
            </button>
          ))}
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-14 shrink-0 items-center justify-between border-b border-line px-6">
            <h3 className="text-[15px] font-semibold">{t(TABS.find((x) => x.id === tab)!.label)}</h3>
            <IconButton label={t('close')} onClick={close}>
              <X size={17} />
            </IconButton>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
            {tab === 'general' && <General />}
            {tab === 'providers' && <Providers />}
            {tab === 'models' && <Models />}
            {tab === 'permissions' && <Permissions />}
            {tab === 'memory' && <MemoryTab />}
            {tab === 'extensions' && <Extensions />}
          </div>
        </div>
      </div>
    </div>
  );
}
