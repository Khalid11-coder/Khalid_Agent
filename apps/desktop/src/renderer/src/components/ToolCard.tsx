import { Ban, Bot, Brain, CheckCircle2, ChevronDown, FilePen, FileSearch, FileText, FolderTree, ListTodo, Plug, ShieldAlert, Sparkles, Terminal, XCircle } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { Todo, ToolCall } from '@khalid-agent/shared';
import type { ApprovalPrompt, ToolResultView } from '../../../shared/api';
import { useT } from '../i18n';
import { answerApproval, useApp, type SubagentStep } from '../store';
import { Markdown, bidiDir } from './Markdown';
import { DiffView } from './DiffView';
import { Badge, Button, Input, Spinner, cx } from './ui';

const ICONS: Record<string, ReactNode> = {
  read_file: <FileText size={15} />,
  list_dir: <FolderTree size={15} />,
  glob: <FileSearch size={15} />,
  grep: <FileSearch size={15} />,
  edit_file: <FilePen size={15} />,
  write_file: <FilePen size={15} />,
  run_command: <Terminal size={15} />,
  todo_write: <ListTodo size={15} />,
  memory_save: <Brain size={15} />,
  memory_forget: <Brain size={15} />,
  agent: <Bot size={15} />,
  use_skill: <Sparkles size={15} />,
};

const iconFor = (name: string) => ICONS[name] ?? (name.startsWith('mcp__') ? <Plug size={15} /> : <Terminal size={15} />);

/** mcp__server__tool → server › tool */
const displayName = (name: string) => (name.startsWith('mcp__') ? name.slice(5).replace('__', ' › ') : name);

function summaryOf(call: ToolCall): string {
  try {
    const args = JSON.parse(call.function.arguments) as Record<string, unknown>;
    const v = args.command ?? args.path ?? args.pattern ?? args.content ?? args.id ?? args.description ?? args.task ?? args.name;
    if (typeof v === 'string') return v;
    if (call.function.name === 'todo_write' && Array.isArray(args.todos)) {
      const active = (args.todos as { status?: string; content?: string }[]).find((item) => item?.status === 'in_progress');
      return typeof active?.content === 'string' ? active.content : '';
    }
    if (call.function.name.startsWith('mcp__')) return JSON.stringify(args);
  } catch {
    // partial or invalid JSON
  }
  return '';
}

export function TodoList({ todos }: { todos: Todo[] }) {
  return (
    <ul className="space-y-1">
      {todos.map((t, i) => (
        <li key={i} className={cx('flex items-start gap-2 text-[13px]', t.status === 'completed' && 'text-muted line-through', t.status === 'blocked' && 'text-warn')} dir={bidiDir(t.content)}>
          <span className={cx('mt-1 size-2.5 shrink-0 rounded-full border', t.status === 'completed' ? 'border-ok bg-ok' : t.status === 'blocked' ? 'border-warn bg-warn/40' : t.status === 'in_progress' ? 'border-accent bg-accent/40' : 'border-muted')} />
          <span className={t.status === 'in_progress' ? 'font-medium' : ''}>{t.content}</span>
        </li>
      ))}
    </ul>
  );
}

function Approval({ prompt }: { prompt: ApprovalPrompt }) {
  const t = useT();
  const hasProject = useApp((s) => Boolean(s.detail?.session.projectId));
  const [feedback, setFeedback] = useState('');
  const canRemember = prompt.suggestedRules.length > 0;
  return (
    <div className="space-y-3 border-t border-warn/30 bg-warn/6 px-3.5 py-3">
      <div className="flex items-center gap-2 text-[13px] font-medium text-warn">
        <ShieldAlert size={15} />
        {t('approvalTitle')}
        {prompt.rule && (
          <span className="font-normal text-muted">
            · {t('approvalBecauseRule')} <code className="ltr-block font-mono" dir="ltr">{prompt.rule}</code>
          </span>
        )}
      </div>
      {prompt.diff && <DiffView diff={prompt.diff} max={120} />}
      {prompt.risk === 'execute' && !prompt.diff && (
        <pre className="ltr-block overflow-x-auto rounded-lg border border-line bg-[#0b0e14] px-3 py-2 font-mono text-[12.5px] text-[#e6e8ee]" dir="ltr">$ {prompt.summary}</pre>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" size="sm" onClick={() => void answerApproval(prompt, { allow: true })}>
          {t('allow')}
        </Button>
        {canRemember && (
          <>
            <Button size="sm" onClick={() => void answerApproval(prompt, { allow: true, remember: 'session' })}>
              {t('allowSession')}
            </Button>
            {hasProject && <Button size="sm" onClick={() => void answerApproval(prompt, { allow: true, remember: 'project' })}>
              {t('allowProject')}
            </Button>}
          </>
        )}
        <Button size="sm" variant="ghost" className="text-bad" onClick={() => void answerApproval(prompt, { allow: false, feedback })}>
          {t('deny')}
        </Button>
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (feedback.trim()) void answerApproval(prompt, { allow: false, feedback });
        }}
      >
        <Input value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder={t('feedbackPlaceholder')} dir="auto" />
      </form>
      {canRemember && (
        <div className="text-[12px] text-muted">
          {t('approvalRemember')}: <code className="ltr-block font-mono" dir="ltr">{prompt.suggestedRules.join(', ')}</code>
        </div>
      )}
    </div>
  );
}

function ResultBody({ toolName, result }: { toolName: string; result: ToolResultView }) {
  const meta = result.meta ?? {};
  if ((toolName === 'edit_file' || toolName === 'write_file') && typeof meta.diff === 'string') return <DiffView diff={meta.diff} />;
  if (toolName === 'todo_write' && Array.isArray(meta.todos)) return <TodoList todos={meta.todos as Todo[]} />;
  if (toolName === 'agent' && !result.isError) return <Markdown text={result.output} />;
  return (
    <pre className="ltr-block max-h-80 overflow-auto rounded-lg border border-line bg-[#0b0e14] px-3 py-2 font-mono text-[12px] leading-[1.55] whitespace-pre-wrap text-[#c7cbd6]" dir="ltr">
      {result.output}
    </pre>
  );
}

/** Live activity of a sub-agent: one line per tool it uses. */
function SubagentActivity({ steps }: { steps: SubagentStep[] }) {
  return (
    <ul className="space-y-1 border-t border-line px-3.5 py-2.5">
      {steps.slice(-8).map((s) => (
        <li key={s.callId} className="flex items-center gap-2 text-[12.5px] text-muted">
          <span className="shrink-0">{s.done ? s.failed ? <XCircle size={13} className="text-bad" /> : <CheckCircle2 size={13} className="text-ok" /> : <Spinner size={11} />}</span>
          <span className="font-mono">{displayName(s.toolName)}</span>
          <span className="ltr-block min-w-0 flex-1 truncate font-mono" dir="ltr">{s.summary}</span>
        </li>
      ))}
    </ul>
  );
}

export function ToolCard({
  call,
  result,
  approval,
  running,
  subagent,
}: {
  call: ToolCall;
  result?: ToolResultView;
  approval?: ApprovalPrompt;
  running: boolean;
  subagent?: SubagentStep[];
}) {
  const t = useT();
  const name = call.function.name;
  const meta = result?.meta ?? {};
  const failed = Boolean(result?.isError);
  const todos = name === 'todo_write' && Array.isArray(meta.todos) ? (meta.todos as Todo[]) : null;
  const completedTodos = todos ? todos.filter((x) => x.status === 'completed').length : 0;
  const allTodosCompleted = Boolean(todos && todos.length > 0 && completedTodos === todos.length);
  const shouldCollapseTodo = name === 'todo_write' && (!running || allTodosCompleted);

  // Edits, subagents, and live incomplete todos start open; completed or post-run todo_write cards auto-collapse.
  const [open, setOpen] = useState(
    name === 'edit_file' || name === 'write_file' || name === 'agent' || (name === 'todo_write' && !shouldCollapseTodo),
  );

  useEffect(() => {
    if (shouldCollapseTodo) setOpen(false);
  }, [shouldCollapseTodo]);

  const summary = summaryOf(call);

  let status: ReactNode;
  if (approval) status = <Badge tone="warn">{t('approvalTitle')}</Badge>;
  else if (!result) status = running ? <Spinner size={13} /> : <Badge>{t('stopped')}</Badge>;
  else if (meta.denied) status = <Badge tone="warn"><Ban size={12} />{t('denied')}</Badge>;
  else if (meta.blocked || meta.hookBlocked) status = <Badge tone="bad"><Ban size={12} />{t(meta.hookBlocked ? 'blockedHook' : 'blocked')}</Badge>;
  else if (failed) status = <Badge tone="bad"><XCircle size={12} />{t('failed')}</Badge>;
  else status = <CheckCircle2 size={15} className="text-ok" />;

  let stats: ReactNode = null;
  if (result && !failed) {
    if (typeof meta.added === 'number') stats = <span className="text-[12px]" dir="ltr"><span className="text-ok">+{meta.added}</span> <span className="text-bad">−{String(meta.removed ?? 0)}</span>{meta.created ? ` · ${t('newFile')}` : ''}</span>;
    else if (typeof meta.lines === 'number') stats = <span className="text-[12px] text-muted">{meta.lines} {t('linesShort')}</span>;
    else if (typeof meta.exitCode === 'number') stats = <span className="text-[12px] text-muted">{t('exitCode')} {meta.exitCode}</span>;
    else if (typeof meta.steps === 'number') stats = <span className="text-[12px] text-muted">{String(meta.toolCalls ?? 0)} {t('toolCallsN')}</span>;
    else if (todos) stats = <span className={cx('text-[12px] font-medium', allTodosCompleted ? 'text-ok' : 'text-muted')} dir="ltr">{completedTodos}/{todos.length}</span>;
  }

  return (
    <div className={cx('overflow-hidden rounded-xl border bg-panel', approval ? 'border-warn/50' : failed ? 'border-bad/30' : 'border-line')}>
      <button type="button" onClick={() => result && setOpen(!open)} className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-start">
        <span className="text-muted">{iconFor(name)}</span>
        <span className="font-mono text-[12.5px] font-medium" dir="ltr">{displayName(name)}</span>
        <span
          className={cx('min-w-0 flex-1 truncate text-[12.5px] text-muted', name !== 'todo_write' && 'ltr-block font-mono')}
          dir={name === 'todo_write' ? bidiDir(summary) : 'ltr'}
        >
          {summary}
        </span>
        {stats}
        {status}
        {result && <ChevronDown size={14} className={cx('text-muted transition', open && 'rotate-180')} />}
      </button>
      {!result && subagent && subagent.length > 0 && <SubagentActivity steps={subagent} />}
      {open && result && (
        <div className="border-t border-line px-3.5 py-3">
          <ResultBody toolName={name} result={result} />
        </div>
      )}
      {approval && <Approval prompt={approval} />}
    </div>
  );
}
