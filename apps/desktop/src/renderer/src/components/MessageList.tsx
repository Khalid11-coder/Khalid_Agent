import { Brain, ChevronDown, Copy, GitBranch, Undo2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { messageText, type AssistantMessage, type StoredMessage } from '@khalid-agent/shared';
import type { ApprovalPrompt, SessionDetail, ToolResultView, TurnSummary } from '../../../shared/api';
import { useT } from '../i18n';
import type { LiveTurn } from '../store';
import { Markdown } from './Markdown';
import { ToolCard } from './ToolCard';
import { IconButton, Spinner, cx, formatCost, formatTokens } from './ui';

interface Turn {
  user: StoredMessage;
  steps: StoredMessage[];
}

function groupTurns(messages: StoredMessage[]): { turns: Turn[]; results: Record<string, ToolResultView> } {
  const turns: Turn[] = [];
  const results: Record<string, ToolResultView> = {};
  for (const m of messages) {
    if (m.message.role === 'user') turns.push({ user: m, steps: [] });
    else if (m.message.role === 'assistant') turns.at(-1)?.steps.push(m);
    else if (m.message.role === 'tool') {
      results[m.message.tool_call_id] = { output: m.message.content, isError: Boolean(m.meta?.isError), meta: m.meta ?? undefined };
    }
  }
  return { turns, results };
}

function Reasoning({ text, live }: { text: string; live?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="text-[13px]">
      <button type="button" onClick={() => setOpen(!open)} className="flex items-center gap-1.5 text-muted hover:text-fg">
        <Brain size={14} />
        {t('thinking')}
        {live && <Spinner size={11} />}
        <ChevronDown size={13} className={cx('transition', open && 'rotate-180')} />
      </button>
      {open && <div className="mt-1.5 border-s-2 border-line ps-3 whitespace-pre-wrap text-muted" dir="auto">{text}</div>}
    </div>
  );
}

function TurnFooter({ steps, summary }: { steps: StoredMessage[]; summary?: TurnSummary }) {
  const t = useT();
  const prompt = steps.reduce((n, s) => n + (s.promptTokens ?? 0), 0);
  const completion = steps.reduce((n, s) => n + (s.completionTokens ?? 0), 0);
  const costs = steps.map((s) => s.cost);
  const cost = costs.some((c) => c === null) ? null : costs.reduce<number>((n, c) => n + (c ?? 0), 0);
  const model = steps.at(-1)?.model;
  const last = steps.at(-1)?.finishReason;
  const parts = [model, prompt ? `${formatTokens(prompt)} ${t('tokensIn')}` : null, completion ? `${formatTokens(completion)} ${t('tokensOut')}` : null, cost !== null && prompt ? formatCost(cost) : null];
  if (summary) parts.push(`${(summary.durationMs / 1000).toFixed(1)}s`);
  const reason = summary?.finishReason ?? last;
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 text-[11.5px] text-muted/80">
      {/* One isolated span per part, so mixed Arabic/Latin/numbers keep their order in both directions. */}
      {parts.filter(Boolean).map((part, i) => (
        <span key={i}>
          {i > 0 && '· '}
          <bdi>{part}</bdi>
        </span>
      ))}
      {reason === 'aborted' && <span className="text-warn">· {t('stopped')}</span>}
      {reason === 'length' && <span className="text-warn">· {t('cutOff')}</span>}
      {reason === 'max_steps' && <span className="text-warn">· {t('stepLimit')}</span>}
    </div>
  );
}

function UserBubble({ message, onBranch, onRewind }: { message: StoredMessage; onBranch?: () => void; onRewind?: () => void }) {
  const t = useT();
  const text = messageText(message.message);
  return (
    <div className="group flex flex-col items-end gap-1">
      <div className="max-w-[85%] rounded-2xl rounded-se-md bg-accent-soft px-4 py-2.5 whitespace-pre-wrap" dir="auto">
        {text}
      </div>
      {message.id > 0 && (
        <div className="flex gap-0.5 opacity-0 transition group-hover:opacity-100">
          <IconButton label={t('copy')} onClick={() => void navigator.clipboard.writeText(text)} className="size-7">
            <Copy size={13} />
          </IconButton>
          {onBranch && (
            <IconButton label={t('branchHere')} onClick={onBranch} className="size-7">
              <GitBranch size={13} />
            </IconButton>
          )}
          {onRewind && (
            <IconButton label={t('rewindHere')} onClick={onRewind} className="size-7">
              <Undo2 size={13} />
            </IconButton>
          )}
        </div>
      )}
    </div>
  );
}

function AssistantStep({
  message,
  results,
  approvals,
  running,
}: {
  message: AssistantMessage;
  results: Record<string, ToolResultView>;
  approvals: ApprovalPrompt[];
  running: boolean;
}) {
  return (
    <div className="space-y-2.5">
      {message.reasoning && <Reasoning text={message.reasoning} />}
      {message.content && <Markdown text={message.content} />}
      {message.tool_calls?.map((call) => (
        <ToolCard key={call.id} call={call} result={results[call.id]} approval={approvals.find((a) => a.callId === call.id)} running={running} />
      ))}
    </div>
  );
}

export function MessageList({
  detail,
  live,
  running,
  approvals,
  lastTurn,
  error,
  onBranch,
  onRewind,
}: {
  detail: SessionDetail;
  live?: LiveTurn;
  running: boolean;
  approvals: ApprovalPrompt[];
  lastTurn?: TurnSummary;
  error?: string;
  onBranch: (seq: number) => void;
  onRewind: (seq: number) => void;
}) {
  const t = useT();
  const { turns, results } = useMemo(() => groupTurns(detail.messages), [detail.messages]);
  const allResults = useMemo(() => ({ ...results, ...live?.results }), [results, live?.results]);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  // Follow the stream unless the user scrolled up to read.
  // (Scroll the list itself: scrollIntoView would also scroll the window and shift the whole layout.)
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [detail.messages, live?.text, live?.reasoning, approvals.length, running]);

  return (
    <div
      ref={scroller}
      className="min-h-0 flex-1 overflow-y-auto"
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
    >
      <div className="mx-auto max-w-3xl space-y-7 px-6 py-6">
        {turns.map((turn, index) => {
          const isLast = index === turns.length - 1;
          return (
            <div key={turn.user.id} className="space-y-4">
              <UserBubble
                message={turn.user}
                onBranch={running ? undefined : () => onBranch(turn.user.seq)}
                onRewind={running ? undefined : () => onRewind(turn.user.seq)}
              />
              {turn.steps.map((step) => (
                <AssistantStep key={step.id} message={step.message as AssistantMessage} results={allResults} approvals={approvals} running={running && isLast} />
              ))}
              {isLast && running && live && (live.reasoning || live.text) && (
                <div className="space-y-2.5">
                  {live.reasoning && <Reasoning text={live.reasoning} live={!live.text} />}
                  {live.text && <Markdown text={live.text} streaming />}
                </div>
              )}
              {isLast && running && live && !live.text && !live.reasoning && approvals.length === 0 && (
                <div className="flex items-center gap-2 text-[13px] text-muted">
                  <Spinner /> {t('working')}
                </div>
              )}
              {turn.steps.length > 0 && !(isLast && running) && <TurnFooter steps={turn.steps} summary={isLast ? lastTurn : undefined} />}
              {isLast && error && <div className="rounded-lg border border-bad/30 bg-bad/8 px-3.5 py-2.5 text-[13px] text-bad" dir="auto">{error}</div>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
