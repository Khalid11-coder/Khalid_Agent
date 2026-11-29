import { ArrowUp, Check, ChevronDown, ClipboardCopy, Copy, FileText, Folder, FolderOpen, GitBranch, Layers, GitFork, ListTodo, MessageSquare, MoreHorizontal, Paperclip, Sparkles, Square, Trash2, Undo2, Wrench, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { PermissionMode, RewindView, SessionNodeView } from '../../../shared/api';
import { fileToAttachment, formatSize } from '../attachments';
import { useT } from '../i18n';
import {
  addAttachments,
  adoptDetail,
  api,
  attempt,
  openSession,
  refreshDetail,
  refreshSessions,
  removeAttachment,
  sendMessage,
  setMode,
  setUi,
  stopTurn,
  toast,
  useApp,
} from '../store';
import { MessageList } from './MessageList';
import { ExecutionPanel } from './ExecutionPanel';
import { TodoList } from './ToolCard';
import { Badge, Button, IconButton, Modal, Segmented, Select, cx, timeAgo } from './ui';

function ModelPicker() {
  const t = useT();
  // Select raw state and derive: a selector returning a fresh array would re-render forever.
  const allModels = useApp((s) => s.models);
  const models = useMemo(() => allModels.filter((m) => m.enabled), [allModels]);
  const detail = useApp((s) => s.detail);
  const current = detail?.modelRef ?? '';
  return (
    <Select
      value={current}
      onChange={(e) => detail && void attempt(async () => adoptDetail(await api.call('sessions.setModel', detail.session.id, e.target.value)))}
      className="max-w-64 font-mono text-[12.5px]"
      title={t('models')}
      dir="ltr"
    >
      {!current && <option value="">—</option>}
      {current && !models.some((m) => m.ref === current) && <option value={current}>{current}</option>}
      {models.map((m) => (
        <option key={m.ref} value={m.ref}>
          {m.ref}
        </option>
      ))}
    </Select>
  );
}

function Header({ onTree }: { onTree: () => void }) {
  const t = useT();
  const detail = useApp((s) => s.detail)!;
  const ui = useApp((s) => s.ui);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState('');
  const [menu, setMenu] = useState(false);
  const id = detail.session.id;

  const rename = async () => {
    setEditing(false);
    if (title.trim() && title !== detail.session.title) {
      adoptDetail(await api.call('sessions.rename', id, title.trim()));
    }
  };

  const menuItem = (icon: ReactNode, label: string, action: () => void | Promise<void>, danger?: boolean) => (
    <button
      type="button"
      className={cx('flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-start text-[13px] hover:bg-panel2', danger && 'text-bad')}
      onClick={() => {
        setMenu(false);
        void attempt(async () => action());
      }}
    >
      {icon}
      {label}
    </button>
  );

  return (
    <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line px-4">
      <div className="min-w-0 flex-1">
        {editing ? (
          <input
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => void rename()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void rename();
              if (e.key === 'Escape') setEditing(false);
            }}
            className="w-full rounded-md border border-accent bg-panel px-2 py-1 text-[14.5px] font-semibold outline-none"
            dir="auto"
          />
        ) : (
          <button
            type="button"
            title={t('rename')}
            onClick={() => {
              setTitle(detail.session.title ?? '');
              setEditing(true);
            }}
            className="max-w-full truncate rounded-md px-1 text-start text-[14.5px] font-semibold hover:bg-panel2"
            dir="auto"
          >
            {detail.session.parentSessionId && <GitBranch size={13} className="me-1.5 inline text-muted" />}
            {detail.session.title ?? t('untitled')}
          </button>
        )}
      </div>

      {detail.toolMode === 'xml' && ui.tools && (
        <span title={t('xmlModeHint')}>
          <Badge tone="warn">{t('xmlMode')}</Badge>
        </span>
      )}
      <ModelPicker />
      <Segmented<PermissionMode>
        value={ui.mode}
        onChange={(m) => void setMode(m)}
        options={[
          { value: 'ask', label: t('modeAsk'), title: t('modeAskHint') },
          { value: 'auto', label: t('modeAuto'), title: t('modeAutoHint') },
          { value: 'plan', label: t('modePlan'), title: t('modePlanHint') },
        ]}
      />
      <IconButton
        label={ui.tools ? t('toolsOnHint') : t('toolsOffHint')}
        onClick={() => void setUi({ tools: !ui.tools })}
        tone={ui.tools ? 'active' : 'default'}
        aria-pressed={ui.tools}
      >
        <Wrench size={16} />
      </IconButton>

      <div className="relative">
        <IconButton label="…" onClick={() => setMenu(!menu)}>
          <MoreHorizontal size={17} />
        </IconButton>
        {menu && (
          <>
            <div className="fixed inset-0 z-10" onClick={() => setMenu(false)} />
            <div className="absolute end-0 top-9 z-20 w-56 rounded-xl border border-line bg-panel p-1.5 shadow-xl">
              {menuItem(<Sparkles size={14} />, t('generateTitle'), async () => {
                await api.call('sessions.generateTitle', id);
                await refreshDetail(id);
                await refreshSessions(detail.session.projectId);
              })}
              {menuItem(<GitFork size={14} />, t('fork'), async () => adoptDetail(await api.call('sessions.fork', id)))}
              {menuItem(<GitBranch size={14} />, t('tree'), onTree)}
              {menuItem(<Layers size={14} />, t('compactNow'), async () => {
                const done = await api.call('sessions.compact', id);
                await refreshDetail(id);
                toast(done ? t('compactedHere') : t('nothingToCompact'));
              })}
              {menuItem(<ClipboardCopy size={14} />, t('exportMd'), async () => {
                await navigator.clipboard.writeText(await api.call('sessions.exportMarkdown', id));
                toast(t('copied'));
              })}
              <div className="my-1 border-t border-line" />
              {menuItem(
                <Trash2 size={14} />,
                t('deleteChat'),
                async () => {
                  if (!window.confirm(t('confirmDelete'))) return;
                  await api.call('sessions.remove', id);
                  useApp.setState({ activeSessionId: null, detail: null });
                  await refreshSessions(detail.session.projectId);
                },
                true,
              )}
            </div>
          </>
        )}
      </div>
    </header>
  );
}

/** Shortens long filesystem paths while keeping the root and last two segments readable. */
function compactPath(fullPath: string): string {
  const trimmed = fullPath.length > 3 ? fullPath.replace(/[\\/]+$/, '') : fullPath;
  if (!trimmed || trimmed.length <= 38) return trimmed || fullPath;
  const sep = trimmed.includes('\\') ? '\\' : '/';
  const isUnc = trimmed.startsWith('\\\\');
  const isRootUnix = trimmed.startsWith('/') && !isUnc;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 3) return trimmed;
  const tail = parts.slice(-2).join(sep);
  if (isUnc) return `\\\\${parts[0]}${sep}…${sep}${tail}`;
  if (isRootUnix) return `/…/${tail}`;
  return `${parts[0]}${sep}…${sep}${tail}`;
}

/** Compact indicator showing the session's active working directory, with copy and reveal-in-explorer actions. */
function WorkingDirBadge({ cwd }: { cwd: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);

  const copyPath = () => {
    void attempt(async () => {
      await navigator.clipboard.writeText(cwd);
      setCopied(true);
      toast(t('copied'));
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div
      className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-line bg-panel px-2 py-1 text-[12px] text-muted shadow-xs"
      title={`${t('workingDir')}: ${cwd}`}
    >
      <Folder size={13} className="shrink-0 text-accent" />
      <span className="ltr-block min-w-0 truncate font-mono text-[11.5px] text-fg/85" dir="ltr" title={cwd}>
        {compactPath(cwd)}
      </span>
      <span className="ms-0.5 flex shrink-0 items-center gap-0.5 border-s border-line ps-1">
        <button
          type="button"
          onClick={copyPath}
          title={t('copyPath')}
          aria-label={t('copyPath')}
          className="inline-flex size-5 items-center justify-center rounded text-muted transition hover:bg-panel2 hover:text-fg"
        >
          {copied ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
        </button>
        <button
          type="button"
          onClick={() => void attempt(() => api.call('app.openPath', cwd))}
          title={t('openInExplorer')}
          aria-label={t('openInExplorer')}
          className="inline-flex size-5 items-center justify-center rounded text-muted transition hover:bg-panel2 hover:text-fg"
        >
          <FolderOpen size={12} />
        </button>
      </span>
    </div>
  );
}

/** The session's task list, docked in-flow below the top bar so it never overlaps borders or messages. */
function TasksPanel({ running }: { running: boolean }) {
  const t = useT();
  const todos = useApp((s) => s.detail?.todos) ?? [];
  const done = todos.filter((x) => x.status === 'completed').length;
  const allDone = todos.length > 0 && todos.every((x) => x.status === 'completed' || x.status === 'blocked');
  const active = running && !allDone;
  const [open, setOpen] = useState(active);

  // Auto-open while actively working on incomplete tasks; auto-close once execution ends or all tasks finish.
  useEffect(() => {
    setOpen(active);
  }, [active]);

  if (todos.length === 0) return null;

  return (
    <section className="relative z-20 shrink-0 border-b border-line bg-panel/95">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-5 py-1.5 text-start text-[12.5px] font-medium text-muted transition hover:bg-panel2/50 hover:text-fg"
      >
        <ListTodo size={14} className={cx('shrink-0', allDone ? 'text-ok' : active ? 'text-accent' : 'text-muted')} />
        <span className="min-w-0 flex-1 truncate">
          {t('todos')} · <span dir="ltr">{done}/{todos.length}</span>
        </span>
        <ChevronDown size={14} className={cx('shrink-0 transition', open && 'rotate-180')} />
      </button>
      {open && (
        <div className="max-h-[35vh] overflow-y-auto border-t border-line/70 bg-panel2/30 px-5 py-2.5">
          <TodoList todos={todos} />
        </div>
      )}
    </section>
  );
}

function Composer() {
  const t = useT();
  const draft = useApp((s) => s.draft);
  const detail = useApp((s) => s.detail);
  const running = useApp((s) => (s.activeSessionId ? Boolean(s.running[s.activeSessionId]) : false));
  const area = useRef<HTMLTextAreaElement>(null);
  const noModel = detail ? !detail.modelRef : false;
  const toolsOn = useApp((s) => s.ui.tools);

  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 260)}px`;
  }, [draft]);

  useEffect(() => area.current?.focus(), [detail?.session.id]);

  const attachments = useApp((s) => s.draftAttachments);
  const [dragging, setDragging] = useState(false);

  const submit = async () => {
    const text = draft.trim();
    if ((!text && attachments.length === 0) || running) return;
    useApp.setState({ draft: '' });
    if (!(await sendMessage(text))) useApp.setState({ draft: text });
  };

  /** Files from a drop or a paste → attachments; problems become toasts. */
  const addFiles = async (files: File[]) => {
    const results = await Promise.allSettled(files.map(fileToAttachment));
    addAttachments(results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : [])));
    for (const r of results) if (r.status === 'rejected') toast(r.reason instanceof Error ? r.reason.message : String(r.reason), 'error');
  };

  const pick = async () => {
    const { attachments: picked, errors } = await api.call('app.pickAttachments');
    addAttachments(picked);
    for (const e of errors) toast(e, 'error');
  };

  return (
    <div className="shrink-0 px-6 pb-5">
      <div className="mx-auto max-w-3xl">
        {!toolsOn && (
          <div className="mb-2 flex items-center gap-2 rounded-xl border border-warn/30 bg-warn/8 px-3.5 py-2 text-[12.5px] text-warn">
            <MessageSquare size={14} className="shrink-0" />
            <span className="flex-1">{t('chatOnlyNote')}</span>
            <button type="button" onClick={() => void setUi({ tools: true })} className="flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1 font-medium hover:bg-warn/12">
              <Wrench size={13} />
              {t('enableTools')}
            </button>
          </div>
        )}
        <div
          className={cx(
            'rounded-2xl border bg-panel p-2 shadow-sm transition focus-within:border-accent/60',
            dragging ? 'border-accent border-dashed bg-accent-soft/40' : 'border-line',
          )}
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes('Files')) return;
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            if (e.dataTransfer.files.length) void addFiles([...e.dataTransfer.files]);
          }}
        >
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-2 px-1 pb-2">
              {attachments.map((a, i) => (
                <div key={`${a.name}-${i}`} className="group relative flex items-center gap-2 rounded-lg border border-line bg-panel2 py-1 ps-1 pe-2 text-[12px]">
                  {a.kind === 'image' ? (
                    <img src={a.data} alt={a.name} className="size-9 rounded-md object-cover" />
                  ) : (
                    <span className="flex size-9 items-center justify-center rounded-md bg-panel text-muted">
                      <FileText size={16} />
                    </span>
                  )}
                  <span className="flex min-w-0 flex-col">
                    <span className="max-w-40 truncate font-medium" dir="auto">
                      {a.name}
                    </span>
                    <span className="text-[11px] text-muted">{formatSize(a.size)}</span>
                  </span>
                  <button
                    type="button"
                    title={t('remove')}
                    onClick={() => removeAttachment(i)}
                    className="absolute -top-1.5 -end-1.5 hidden size-5 items-center justify-center rounded-full border border-line bg-panel text-muted group-hover:flex hover:text-bad"
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="flex items-end gap-2">
            <IconButton label={t('attach')} onClick={() => void attempt(pick)} disabled={noModel} className="mb-1 size-9">
              <Paperclip size={17} />
            </IconButton>
            <textarea
              ref={area}
              value={draft}
              onChange={(e) => useApp.setState({ draft: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void submit();
                }
              }}
              onPaste={(e) => {
                // Pasted screenshots/files become attachments; plain text pastes as usual.
                const files = [...e.clipboardData.files];
                if (files.length) {
                  e.preventDefault();
                  void addFiles(files);
                }
              }}
              rows={1}
              dir="auto"
              placeholder={noModel ? t('pickModel') : t('composerPlaceholder')}
              disabled={noModel}
              className="max-h-64 min-h-10 flex-1 resize-none bg-transparent px-1 py-2 text-[14px] leading-6 outline-none placeholder:text-muted/70"
            />
            {running ? (
              <Button variant="subtle" className="size-10 rounded-xl p-0" onClick={stopTurn} title={t('stop')}>
                <Square size={15} fill="currentColor" />
              </Button>
            ) : (
              <Button
                variant="primary"
                className="size-10 rounded-xl p-0"
                onClick={() => void submit()}
                disabled={(!draft.trim() && attachments.length === 0) || noModel}
                title={t('send')}
              >
                <ArrowUp size={18} />
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function RewindDialog({ seq, onClose }: { seq: number; onClose: () => void }) {
  const t = useT();
  const detail = useApp((s) => s.detail)!;
  const [files, setFiles] = useState(true);
  const [chat, setChat] = useState(true);
  const undone = detail.turns.filter((x) => x.seq >= seq);
  const paths = useMemo(() => [...new Set(undone.flatMap((x) => x.files))], [undone]);
  const rel = (p: string) => (p.toLowerCase().startsWith(detail.cwd.toLowerCase()) ? p.slice(detail.cwd.length + 1).replaceAll('\\', '/') : p);

  const run = async () => {
    const result: RewindView | undefined = await attempt(() => api.call('sessions.rewind', detail.session.id, seq, { files, conversation: chat }));
    onClose();
    if (!result) return;
    await refreshDetail(detail.session.id);
    if (chat) useApp.setState({ draft: result.prompt });
    toast(`${t('rewindDone')}${chat ? ` — ${t('yourMessage')}` : ''}`);
  };

  return (
    <Modal
      title={t('rewindTitle')}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" onClick={() => void run()} disabled={!files && !chat}>
            <Undo2 size={15} />
            {t('confirm')}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-[13.5px]">
        <p className="text-muted">{t('rewindBody')}</p>
        <div className="rounded-lg bg-panel2 px-3 py-2 whitespace-pre-wrap" dir="auto">
          {undone[0]?.prompt}
        </div>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={files} onChange={(e) => setFiles(e.target.checked)} />
          {t('rewindFiles')} {paths.length > 0 && <Badge>{paths.length}</Badge>}
        </label>
        {files && paths.length > 0 && (
          <ul className="ltr-block ms-6 max-h-36 overflow-auto font-mono text-[12px] text-muted">
            {paths.map((p) => (
              <li key={p}>{rel(p)}</li>
            ))}
          </ul>
        )}
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={chat} onChange={(e) => setChat(e.target.checked)} />
          {t('rewindChat')} <Badge>{undone.length}</Badge>
        </label>
        <p className="text-[12px] text-warn">{t('rewindNote')}</p>
      </div>
    </Modal>
  );
}

function TreeDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const lang = useApp((s) => s.ui.language);
  const detail = useApp((s) => s.detail)!;
  const [tree, setTree] = useState<SessionNodeView | null>(null);
  useEffect(() => {
    void attempt(async () => setTree(await api.call('sessions.tree', detail.session.id)));
  }, [detail.session.id]);

  const Node = ({ node, depth }: { node: SessionNodeView; depth: number }) => (
    <div>
      <button
        type="button"
        onClick={() => {
          onClose();
          void openSession(node.session.id);
        }}
        className={cx('flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-start text-[13px] hover:bg-panel2', node.session.id === detail.session.id && 'bg-accent-soft')}
        style={{ paddingInlineStart: `${10 + depth * 22}px` }}
      >
        {depth > 0 && <GitBranch size={13} className="shrink-0 text-muted" />}
        <span className="min-w-0 flex-1 truncate" dir="auto">
          {node.session.title ?? t('untitled')}
        </span>
        {node.branchedAfterTurn !== null && (
          <span className="text-[11.5px] text-muted">
            {t('afterTurn')} {node.branchedAfterTurn}
          </span>
        )}
        <span className="text-[11.5px] text-muted">
          {node.session.messageCount} {t('messagesShort')} · {timeAgo(node.session.updatedAt, lang)}
        </span>
        {node.session.id === detail.session.id && <Badge tone="accent">{t('current')}</Badge>}
      </button>
      {node.children.map((c) => (
        <Node key={c.session.id} node={c} depth={depth + 1} />
      ))}
    </div>
  );

  return (
    <Modal title={t('treeTitle')} onClose={onClose} wide>
      {tree ? <Node node={tree} depth={0} /> : null}
    </Modal>
  );
}

export function ChatView() {
  const t = useT();
  const detail = useApp((s) => s.detail);
  const sessionId = detail?.session.id ?? '';
  const live = useApp((s) => s.live[sessionId]);
  const running = useApp((s) => Boolean(s.running[sessionId]));
  const allApprovals = useApp((s) => s.approvals);
  const approvals = useMemo(() => allApprovals.filter((a) => a.sessionId === sessionId), [allApprovals, sessionId]);
  const lastTurn = useApp((s) => s.lastTurn[sessionId]);
  const error = useApp((s) => s.turnError[sessionId]);
  const [rewindSeq, setRewindSeq] = useState<number | null>(null);
  const [treeOpen, setTreeOpen] = useState(false);

  if (!detail) return null;
  const empty = detail.messages.length === 0;

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <Header onTree={() => setTreeOpen(true)} />
      <ExecutionPanel />
      <TasksPanel running={running} />
      {empty ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-8 text-center">
          <div className="mb-2 flex size-12 items-center justify-center rounded-2xl bg-accent-soft text-accent">
            <Sparkles size={22} />
          </div>
          <h2 className="text-[19px] font-semibold">{t('emptyChat')}</h2>
          <p className="max-w-md text-muted">{t('emptyChatHint')}</p>
          {detail.session.projectId === null && <p className="max-w-md text-muted">{useApp.getState().ui.language === 'ar' ? 'بدون مشروع — تستخدم المحادثات العامة مجلد العمل المشترك التالي عند التعامل مع الملفات.' : 'No project — general chats use this shared working folder for files.'}</p>}
          <p className="ltr-block mt-1 font-mono text-[12px] text-muted/80" dir="ltr">{detail.cwd}</p>
        </div>
      ) : (
        <MessageList
          detail={detail}
          live={live}
          running={running}
          approvals={approvals}
          lastTurn={lastTurn}
          error={error}
          onBranch={(seq) => void attempt(async () => adoptDetail(await api.call('sessions.branch', sessionId, seq)))}
          onRewind={setRewindSeq}
        />
      )}
      <div className="mx-auto mb-1.5 flex w-full max-w-3xl items-center justify-between gap-3 px-6 pt-1">
        <WorkingDirBadge cwd={detail.cwd} />
        {!running && detail.turns.length > 0 && (
          <button type="button" className="flex shrink-0 items-center gap-1 text-[12px] text-muted hover:text-fg" onClick={() => setRewindSeq(detail.turns.at(-1)!.seq)}>
            <Undo2 size={12} /> {t('undoLast')}
          </button>
        )}
      </div>
      <Composer />
      {rewindSeq !== null && <RewindDialog seq={rewindSeq} onClose={() => setRewindSeq(null)} />}
      {treeOpen && <TreeDialog onClose={() => setTreeOpen(false)} />}
    </div>
  );
}

