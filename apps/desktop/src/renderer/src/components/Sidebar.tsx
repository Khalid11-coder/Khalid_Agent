import { ChevronDown, FolderOpen, FolderPlus, GitBranch, Languages, MessageSquarePlus, Search, Settings, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { SearchHitView } from '../../../shared/api';
import { useT } from '../i18n';
import { api, newChat, openFolder, openSession, selectProject, setUi, useApp } from '../store';
import { IconButton, cx, timeAgo } from './ui';

function SearchResults({ hits, onPick }: { hits: SearchHitView[]; onPick: () => void }) {
  const t = useT();
  if (hits.length === 0) return <p className="px-3 py-2 text-[12.5px] text-muted">{t('noResults')}</p>;
  return (
    <div className="space-y-0.5">
      {hits.map((h) => (
        <button
          key={h.messageId}
          type="button"
          onClick={() => {
            onPick();
            void openSession(h.sessionId);
          }}
          className="w-full rounded-lg px-3 py-2 text-start hover:bg-panel2"
        >
          <div className="truncate text-[13px] font-medium" dir="auto">
            {h.sessionTitle ?? t('untitled')}
          </div>
          <div className="line-clamp-2 text-[12px] text-muted" dir="auto">
            {h.snippet.split(/(\[[^\]]*\])/).map((part, i) =>
              part.startsWith('[') && part.endsWith(']') ? (
                <mark key={i} className="rounded bg-accent-soft px-0.5 text-accent">
                  {part.slice(1, -1)}
                </mark>
              ) : (
                part
              ),
            )}
          </div>
        </button>
      ))}
    </div>
  );
}

export function Sidebar() {
  const t = useT();
  const lang = useApp((s) => s.ui.language);
  const projects = useApp((s) => s.projects);
  const sessions = useApp((s) => s.sessions);
  const activeProjectId = useApp((s) => s.activeProjectId);
  const activeSessionId = useApp((s) => s.activeSessionId);
  const running = useApp((s) => s.running);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHitView[] | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!query.trim()) {
      setHits(null);
      return;
    }
    const timer = setTimeout(() => void api.call('sessions.search', query).then(setHits, () => setHits([])), 200);
    return () => clearTimeout(timer);
  }, [query]);

  return (
    <aside className="flex w-72 shrink-0 flex-col border-e border-line bg-panel">
      <div className="flex h-14 items-center gap-2.5 border-b border-line px-4">
        <div className="flex size-7 items-center justify-center rounded-lg bg-accent text-[13px] font-bold text-white">K</div>
        <span className="text-[15px] font-semibold tracking-tight" dir="ltr">
          Khalid_Agent
        </span>
      </div>

      <div className="space-y-2 p-3">
        <button
          type="button"
          onClick={() => void openFolder()}
          className="flex h-9 w-full items-center justify-center gap-2 rounded-lg border border-dashed border-line text-[13px] text-muted transition hover:border-accent hover:text-fg"
        >
          <FolderPlus size={15} />
          {t('openFolder')}
        </button>
        <div className="relative">
          <Search size={14} className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('search')}
            dir="auto"
            className="h-8 w-full rounded-lg border border-line bg-bg ps-8 pe-2 text-[12.5px] outline-none focus:border-accent"
          />
        </div>
      </div>

      <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {hits ? (
          <SearchResults hits={hits} onPick={() => setQuery('')} />
        ) : (
          projects.map((p) => {
            const list = (sessions[p.id] ?? []).filter((s) => s.messageCount > 0 || s.id === activeSessionId);
            const isOpen = !collapsed[p.id] && p.id === activeProjectId;
            return (
              <div key={p.id} className="mb-1">
                <div className={cx('group flex items-center gap-1 rounded-lg pe-1', p.id === activeProjectId && 'bg-panel2/60')}>
                  <button
                    type="button"
                    onClick={() => {
                      if (p.id === activeProjectId) setCollapsed((c) => ({ ...c, [p.id]: !c[p.id] }));
                      else {
                        setCollapsed((c) => ({ ...c, [p.id]: false }));
                        void selectProject(p.id);
                      }
                    }}
                    title={p.path}
                    className="flex min-w-0 flex-1 items-center gap-2 px-2 py-2 text-start"
                  >
                    <ChevronDown size={13} className={cx('shrink-0 text-muted transition', !isOpen && '-rotate-90 rtl:rotate-90')} />
                    {p.exists ? <FolderOpen size={14} className="shrink-0 text-muted" /> : <TriangleAlert size={14} className="shrink-0 text-warn" />}
                    <span className="truncate text-[13px] font-medium">{p.name}</span>
                  </button>
                  <IconButton label={t('newChat')} className="size-7 opacity-0 group-hover:opacity-100" onClick={() => void newChat(p.id)} disabled={!p.exists}>
                    <MessageSquarePlus size={14} />
                  </IconButton>
                </div>
                {isOpen && (
                  <div className="mt-0.5 space-y-0.5 ps-5">
                    {list.length === 0 && <p className="px-2 py-1.5 text-[12px] text-muted">{t('noSessions')}</p>}
                    {list.map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() => void openSession(s.id)}
                        className={cx(
                          'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-start transition',
                          s.id === activeSessionId ? 'bg-accent-soft text-fg' : 'text-fg/85 hover:bg-panel2',
                        )}
                      >
                        {s.parentSessionId && <GitBranch size={12} className="shrink-0 text-muted" />}
                        <span className="min-w-0 flex-1 truncate text-[13px]" dir="auto">
                          {s.title ?? t('untitled')}
                        </span>
                        {running[s.id] ? (
                          <span className="size-2 shrink-0 animate-pulse rounded-full bg-accent" />
                        ) : (
                          <span className="shrink-0 text-[11px] text-muted">{timeAgo(s.updatedAt, lang)}</span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </nav>

      <div className="flex items-center gap-1 border-t border-line p-2">
        <button
          type="button"
          onClick={() => useApp.setState({ settingsTab: 'general' })}
          className="flex h-9 flex-1 items-center gap-2 rounded-lg px-2.5 text-[13px] text-muted hover:bg-panel2 hover:text-fg"
        >
          <Settings size={15} />
          {t('settings')}
        </button>
        <IconButton label={t('language')} onClick={() => void setUi({ language: lang === 'ar' ? 'en' : 'ar' })}>
          <Languages size={16} />
        </IconButton>
      </div>
    </aside>
  );
}
