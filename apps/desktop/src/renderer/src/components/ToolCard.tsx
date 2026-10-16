import { Ban, Brain, CheckCircle2, ChevronDown, FilePen, FileSearch, FileText, FolderTree, ListTodo, ShieldAlert, Terminal, XCircle } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { Todo, ToolCall } from '@khalid-agent/shared';
import type { ApprovalPrompt, ToolResultView } from '../../../shared/api';
import { useT } from '../i18n';
import { answerApproval } from '../store';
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
};

function summaryOf(call: ToolCall): string {
  try {
    const args = JSON.parse(call.function.arguments) as Record<string, unknown>;
    const v = args.command ?? args.path ?? args.pattern ?? args.content ?? args.id;
    if (typeof v === 'string') return v;
    if (call.function.name === 'todo_write' && Array.isArray(args.todos)) return `${args.todos.length}`;
  } catch {
    // partial or invalid JSON
  }
  return '';
}

export function TodoList({ todos }: { todos: Todo[] }) {
  return (
    <ul className="space-y-1">
      {todos.map((t, i) => (
        <li key={i} className={cx('flex items-start gap-2 text-[13px]', t.status === 'completed' && 'text-muted line-through')} dir="auto">
          <span className={cx('mt-1 size-2.5 shrink-0 rounded-full border', t.status === 'completed' ? 'border-ok bg-ok' : t.status === 'in_progress' ? 'border-accent bg-accent/40' : 'border-muted')} />
          <span className={t.status === 'in_progress' ? 'font-medium' : ''}>{t.content}</span>
        </li>
      ))}
    </ul>
  );
}

function Approval({ prompt }: { prompt: ApprovalPrompt }) {
  const t = useT();
  const [feedback, setFeedback] = useState('');
  const canRemember = prompt.suggestedRules.length > 0;
  return (
    <div className="space-y-3 border-t border-warn/30 bg-warn/6 px-3.5 py-3">
      <div className="flex items-center gap-2 text-[13px] font-medium text-warn">
        <ShieldAlert size={15} />
        {t('approvalTitle')}
        {prompt.rule && (
          <span className="font-normal text-muted">
            · {t('approvalBecauseRule')} <code className="ltr-block font-mono">{prompt.rule}</code>
          </span>
        )}
      </div>
      {prompt.diff && <DiffView diff={prompt.diff} max={120} />}
      {prompt.risk === 'execute' && !prompt.diff && (
        <pre className="ltr-block overflow-x-auto rounded-lg border border-line bg-[#0b0e14] px-3 py-2 font-mono text-[12.5px] text-[#e6e8ee]">$ {prompt.summary}</pre>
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
            <Button size="sm" onClick={() => void answerApproval(prompt, { allow: true, remember: 'project' })}>
              {t('allowProject')}
            </Button>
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
          {t('approvalRemember')}: <code className="ltr-block font-mono">{prompt.suggestedRules.join(', ')}</code>
        </div>
      )}
    </div>
  );
}

function ResultBody({ toolName, result }: { toolName: string; result: ToolResultView }) {
  const meta = result.meta ?? {};
  if ((toolName === 'edit_file' || toolName === 'write_file') && typeof meta.diff === 'string') return <DiffView diff={meta.diff} />;
  if (toolName === 'todo_write' && Array.isArray(meta.todos)) return <TodoList todos={meta.todos as Todo[]} />;
  return (
    <pre className="ltr-block max-h-80 overflow-auto rounded-lg border border-line bg-[#0b0e14] px-3 py-2 font-mono text-[12px] leading-[1.55] whitespace-pre-wrap text-[#c7cbd6]">
      {result.output}
    </pre>
  );
}

export function ToolCard({ call, result, approval, running }: { call: ToolCall; result?: ToolResultView; approval?: ApprovalPrompt; running: boolean }) {
  const t = useT();
  const name = call.function.name;
  const meta = result?.meta ?? {};
  const failed = Boolean(result?.isError);
  // Edits and todos are worth seeing without a click; command output and reads are folded.
  const [open, setOpen] = useState(name === 'edit_file' || name === 'write_file' || name === 'todo_write');

  let status: ReactNode;
  if (approval) status = <Badge tone="warn">{t('approvalTitle')}</Badge>;
  else if (!result) status = running ? <Spinner size={13} /> : <Badge>{t('stopped')}</Badge>;
  else if (meta.denied) status = <Badge tone="warn"><Ban size={12} />{t('denied')}</Badge>;
  else if (meta.blocked) status = <Badge tone="bad"><Ban size={12} />{t('blocked')}</Badge>;
  else if (failed) status = <Badge tone="bad"><XCircle size={12} />{t('failed')}</Badge>;
  else status = <CheckCircle2 size={15} className="text-ok" />;

  let stats: ReactNode = null;
  if (result && !failed) {
    if (typeof meta.added === 'number') stats = <span className="text-[12px]" dir="ltr"><span className="text-ok">+{meta.added}</span> <span className="text-bad">−{String(meta.removed ?? 0)}</span>{meta.created ? ` · ${t('newFile')}` : ''}</span>;
    else if (typeof meta.lines === 'number') stats = <span className="text-[12px] text-muted">{meta.lines} {t('linesShort')}</span>;
    else if (typeof meta.exitCode === 'number') stats = <span className="text-[12px] text-muted">{t('exitCode')} {meta.exitCode}</span>;
  }

  return (
    <div className={cx('overflow-hidden rounded-xl border bg-panel', approval ? 'border-warn/50' : failed ? 'border-bad/30' : 'border-line')}>
      <button type="button" onClick={() => result && setOpen(!open)} className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-start">
        <span className="text-muted">{ICONS[name] ?? <Terminal size={15} />}</span>
        <span className="font-mono text-[12.5px] font-medium">{name}</span>
        <span className="ltr-block min-w-0 flex-1 truncate font-mono text-[12.5px] text-muted" dir="ltr">{summaryOf(call)}</span>
        {stats}
        {status}
        {result && <ChevronDown size={14} className={cx('text-muted transition', open && 'rotate-180')} />}
      </button>
      {open && result && (
        <div className="border-t border-line px-3.5 py-3">
          <ResultBody toolName={name} result={result} />
        </div>
      )}
      {approval && <Approval prompt={approval} />}
    </div>
  );
}
