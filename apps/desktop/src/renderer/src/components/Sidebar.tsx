import { Check, ChevronDown, FolderOpen, FolderPlus, GitBranch, Languages, MessageSquarePlus, Pencil, Search, Settings, Trash2, TriangleAlert, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { SessionSummary } from '@khalid-agent/shared';
import type { SearchHitView } from '../../../shared/api';
import { useT } from '../i18n';
import { api, attempt, deleteSession, GENERAL_SESSIONS, newChat, openFolder, openSession, refreshProjects, renameSession, selectGeneral, selectProject, setUi, useApp } from '../store';
import { IconButton, cx, timeAgo } from './ui';
import logo from '../assets/logo.png';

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

/** One chat in the sidebar: open on click; rename and delete (confirmed in place) on hover. */
function ChatItem({ session, active, running, lang }: { session: SessionSummary; active: boolean; running: boolean; lang: string }) {
  const t = useT();
  const [mode, setMode] = useState<'view' | 'rename' | 'confirm'>('view');
  const [title, setTitle] = useState('');

  const finishRename = () => {
    setMode('view');
    if (title.trim() && title.trim() !== session.title) void attempt(() => renameSession(session.id, title.trim()));
  };

  if (mode === 'rename') {
    return (
      <input
        autoFocus
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onBlur={finishRename}
        onKeyDown={(e) => {
          if (e.key === 'Enter') finishRename();
          if (e.key === 'Escape') setMode('view');
        }}
        dir="auto"
        className="h-8 w-full rounded-lg border border-accent bg-bg px-2.5 text-[13px] outline-none"
      />
    );
  }

  return (
    <div
      className={cx(
        'group flex w-full items-center gap-1 rounded-lg ps-2.5 pe-1 transition',
        mode === 'confirm' ? 'bg-bad/10' : active ? 'bg-accent-soft text-fg' : 'text-fg/85 hover:bg-panel2',
      )}
    >
      <button type="button" onClick={() => void openSession(session.id)} className="flex min-w-0 flex-1 items-center gap-2 py-1.5 text-start">
        {session.parentSessionId && <GitBranch size={12} className="shrink-0 text-muted" />}
        <span className="min-w-0 flex-1 truncate text-[13px]" dir="auto">
          {mode === 'confirm' ? t('deleteChatQ') : (session.title ?? t('untitled'))}
        </span>
      </button>
      {mode === 'confirm' ? (
        <>
          <IconButton label={t('deleteChat')} tone="danger" className="size-6" onClick={() => void attempt(() => deleteSession(session.id))}>
            <Check size={14} />
          </IconButton>
          <IconButton label={t('cancel')} className="size-6" onClick={() => setMode('view')}>
            <X size={14} />
          </IconButton>
        </>
      ) : (
        <>
          {running ? (
            <span className="me-1.5 size-2 shrink-0 animate-pulse rounded-full bg-accent" />
          ) : (
            <span className="me-1 shrink-0 text-[11px] text-muted group-hover:hidden">{timeAgo(session.updatedAt, lang)}</span>
          )}
          <div className="hidden shrink-0 group-hover:flex">
            <IconButton
              label={t('rename')}
              className="size-6"
              onClick={() => {
                setTitle(session.title ?? '');
                setMode('rename');
              }}
            >
              <Pencil size={12} />
            </IconButton>
            {!running && (
              <IconButton label={t('deleteChat')} tone="dangerHover" className="size-6" onClick={() => setMode('confirm')}>
                <Trash2 size={12} />
              </IconButton>
            )}
          </div>
        </>
      )}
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
  const [worktree, setWorktree] = useState<{ projectId: string; root: string; commit: string; hasChanges: boolean; parent: string | null } | null>(null);
  const [creatingWorktree, setCreatingWorktree] = useState(false);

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
        <img src={logo} alt="" className="size-8 shrink-0" draggable={false} />
        <span className="text-[15px] font-semibold tracking-tight" dir="ltr">
          Khalid_Agent
        </span>
      </div>

      <div className="space-y-2 p-3">
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => useApp.setState({ newProjectOpen: true })}
            className="flex h-9 flex-1 items-center justify-center gap-2 rounded-lg bg-accent text-[13px] font-medium text-white transition hover:brightness-110"
          >
            <FolderPlus size={15} />
            {t('newProject')}
          </button>
          <button
            type="button"
            onClick={() => void openFolder()}
            className="flex h-9 flex-1 items-center justify-center gap-2 rounded-lg border border-dashed border-line text-[13px] text-muted transition hover:border-accent hover:text-fg"
          >
            <FolderOpen size={15} />
            {t('openFolder')}
          </button>
        </div>
        {worktree && <div className="space-y-2 rounded border border-line p-2 text-[12px]">
          <p>{lang === 'ar' ? 'مساحة عمل منفصلة من آخر نسخة محفوظة في Git' : 'Separate worktree from the committed Git version'}</p>
          <p dir="ltr" className="break-all text-muted">{worktree.root}<br />{worktree.commit.slice(0, 12)}</p>
          <p className="text-warn">{lang === 'ar' ? 'التعديلات غير المسجلة والملفات الجديدة لا تُنسخ. المساحة تشارك بيانات Git مع الأصل ولا تعزل الأوامر عن الجهاز.' : 'Uncommitted and untracked files are not copied. The worktree shares Git metadata with the source and does not sandbox commands.'}</p>
          {worktree.hasChanges && <p className="text-warn">{lang === 'ar' ? 'المشروع الأصلي يحتوي تغييرات غير مسجلة.' : 'The source project has uncommitted changes.'}</p>}
          <button type="button" className="text-accent" onClick={() => void attempt(async () => {
            const parent = await api.call('app.pickFolder');
            if (parent) setWorktree({ ...worktree, parent });
          })}>{lang === 'ar' ? 'اختيار مكان المساحة' : 'Choose location'}</button>
          {worktree.parent && <p dir="auto" className="break-all">{worktree.parent}</p>}
          <div className="flex gap-3"><button type="button" disabled={!worktree.parent || creatingWorktree} className="text-accent disabled:opacity-40" onClick={() => void attempt(async () => {
            if (!worktree.parent) return;
            setCreatingWorktree(true);
            try {
              const project = await api.call('projects.createWorktree', worktree.projectId, worktree.parent, worktree.commit);
              await refreshProjects(); await selectProject(project.id); setWorktree(null);
            } finally { setCreatingWorktree(false); }
          })}>{lang === 'ar' ? 'إنشاء وفتح' : 'Create and open'}</button><button type="button" disabled={creatingWorktree} onClick={() => setWorktree(null)}>{lang === 'ar' ? 'إلغاء' : 'Cancel'}</button></div>
        </div>}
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
        ) : (<>
          <div className="mb-1">
            <div className={cx('group flex items-center gap-1 rounded-lg pe-1', activeProjectId === null && 'bg-panel2/60')}>
              <button type="button" className="flex min-w-0 flex-1 items-center gap-2 px-2 py-2 text-start" onClick={() => void attempt(selectGeneral)}>
                <MessageSquarePlus size={14} className="shrink-0 text-muted" />
                <span className="truncate text-[13px] font-medium">{lang === 'ar' ? 'بدون مشروع' : 'No project'}</span>
              </button>
              <IconButton label={t('newChat')} className="size-7" onClick={() => void attempt(() => newChat(null))}><MessageSquarePlus size={14} /></IconButton>
            </div>
            {activeProjectId === null && <div className="mt-0.5 space-y-0.5 ps-5">{(sessions[GENERAL_SESSIONS] ?? []).filter((s) => s.messageCount > 0 || s.taskCount > 0 || s.id === activeSessionId).map((s) =>
              <ChatItem key={s.id} session={s} active={s.id === activeSessionId} running={Boolean(running[s.id])} lang={lang} />)}</div>}
          </div>
          {projects.map((p) => {
            const list = (sessions[p.id] ?? []).filter((s) => s.messageCount > 0 || s.taskCount > 0 || s.id === activeSessionId);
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
                        void attempt(() => selectProject(p.id));
                      }
                    }}
                    title={p.path}
                    className="flex min-w-0 flex-1 items-center gap-2 px-2 py-2 text-start"
                  >
                    <ChevronDown size={13} className={cx('shrink-0 text-muted transition', !isOpen && '-rotate-90 rtl:rotate-90')} />
                    {p.exists ? <FolderOpen size={14} className="shrink-0 text-muted" /> : <TriangleAlert size={14} className="shrink-0 text-warn" />}
                    <span className="truncate text-[13px] font-medium">{p.name}</span>
                  </button>
                  <IconButton label={t('newChat')} className="size-7 opacity-0 group-hover:opacity-100" onClick={() => void attempt(() => newChat(p.id))} disabled={!p.exists}>
                    <MessageSquarePlus size={14} />
                  </IconButton>
                  <IconButton label={lang === 'ar' ? 'إنشاء مساحة عمل Git منفصلة' : 'Create separate Git worktree'} className="size-7 opacity-0 group-hover:opacity-100" disabled={!p.exists} onClick={() => void attempt(async () => {
                    const plan = await api.call('projects.inspectWorktree', p.id);
                    setWorktree({ projectId: p.id, ...plan, parent: null });
                  })}><GitBranch size={14} /></IconButton>
                </div>
                {isOpen && (
                  <div className="mt-0.5 space-y-0.5 ps-5">
                    {list.length === 0 && <p className="px-2 py-1.5 text-[12px] text-muted">{t('noSessions')}</p>}
                    {list.map((s) => (
                      <ChatItem key={s.id} session={s} active={s.id === activeSessionId} running={Boolean(running[s.id])} lang={lang} />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </>)}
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
