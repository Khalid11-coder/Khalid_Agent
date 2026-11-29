import { useEffect, useRef, useState } from 'react';
import { criterionChecks, type Task, type TaskDetail, type TaskLimits, type TaskStatus } from '@khalid-agent/shared';
import { api, attempt, refreshDetail, setUi, useApp } from '../store';
import { Button, Input } from './ui';

const labels: Record<TaskStatus, [string, string]> = {
  queued: ['جاهزة', 'Queued'], running: ['قيد التنفيذ', 'Running'], waiting_approval: ['بانتظار موافقتك', 'Awaiting approval'],
  paused: ['متوقفة — قابلة للاستئناف', 'Paused — resumable'], needs_review: ['تحتاج مراجعة إجراء منقطع', 'Interrupted action needs review'],
  limit_reached: ['وصلت إلى الحد المحدد', 'Limit reached'], completed: ['انتهى التنفيذ', 'Execution finished'],
  failed: ['تعذّر إكمال التنفيذ', 'Execution failed'], cancelled: ['ملغاة', 'Cancelled'],
  invalidated: ['أُبطلت بسبب التراجع', 'Invalidated by rewind'],
};
const defaults: TaskLimits = { maxSteps: 50, maxDurationMs: 1_800_000, maxCostUsd: null };

export function ExecutionPanel() {
  const sessionId = useApp((s) => s.detail?.session.id);
  const detailUpdatedAt = useApp((s) => s.detail?.session.updatedAt);
  const isRunning = useApp((s) => (sessionId ? Boolean(s.running[sessionId]) : false));
  const lastTurn = useApp((s) => (sessionId ? s.lastTurn[sessionId] : undefined));
  const ui = useApp((s) => s.ui);
  const arabic = ui.language === 'ar';
  const txt = (ar: string, en: string) => arabic ? ar : en;
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selected, setSelected] = useState('');
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [open, setOpen] = useState(false);
  const [configure, setConfigure] = useState(false);
  const [limits, setLimits] = useState<TaskLimits>(ui.taskLimits ?? defaults);
  const [criteria, setCriteria] = useState((ui.taskCriteria ?? []).join('\n'));
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const sawRunning = useRef(false);
  const current = tasks.find((t) => t.id === selected) ?? tasks[0];
  const hasRunningTask = tasks.some((task) => task.owner !== null);
  const invalidLimits = !Number.isInteger(limits.maxSteps) || limits.maxSteps < 1 || limits.maxSteps > 10000 ||
    !Number.isFinite(limits.maxDurationMs) || limits.maxDurationMs < 1 || limits.maxDurationMs > 86_400_000 ||
    (limits.maxCostUsd !== null && (!Number.isFinite(limits.maxCostUsd) || limits.maxCostUsd <= 0));

  useEffect(() => {
    setSelected('');
    setDetail(null);
    setTasks([]);
    sawRunning.current = false;
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    let disposed = false;
    const load = async () => {
      try {
        const values = await api.call('tasks.list', sessionId);
        if (!disposed) {
          setTasks(values);
          const running = values.some((task) => task.owner !== null);
          if (running || sawRunning.current) useApp.setState((s) => ({ running: { ...s.running, [sessionId]: running } }));
          sawRunning.current = running;
        }
      } catch { /* Closed or deleted chat: the next navigation clears the panel. */ }
    };
    void load();
    if (!isRunning && !hasRunningTask) return () => { disposed = true; };
    const timer = setInterval(() => void load(), 1200);
    return () => { disposed = true; clearInterval(timer); };
  }, [sessionId, isRunning, hasRunningTask, detailUpdatedAt, lastTurn, open]);

  useEffect(() => {
    if (!open || !current) { setDetail(null); return; }
    let disposed = false;
    void api.call('tasks.get', current.id).then((value) => { if (!disposed) setDetail(value); }).catch(() => {});
    return () => { disposed = true; };
  }, [open, current?.id, current?.updatedAt, current?.status]);

  const perform = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await attempt(async () => { await action(); if (sessionId) { setTasks(await api.call('tasks.list', sessionId)); await refreshDetail(sessionId); } });
    } finally { setBusy(false); }
  };
  const chooseConfiguration = (task?: Task) => {
    setLimits(task?.limits ?? ui.taskLimits ?? defaults);
    setCriteria((task?.criteria ?? ui.taskCriteria ?? []).join('\n'));
    setConfigure(true);
  };

  return <section className="max-h-[50vh] shrink-0 overflow-y-auto border-b border-line bg-panel px-5 py-2 text-[12px]">
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className="text-accent" onClick={() => setOpen(!open)}>{txt('سجل المهام', 'Task journal')} {open ? '▴' : '▾'}</button>
      {current && <><span>{labels[current.status][arabic ? 0 : 1]}</span><span className="text-muted">{current.modelCalls}/{current.limits.maxSteps} · ${current.cost.toFixed(4)}{current.costKnown ? '' : ' + ?'}</span></>}
      <button type="button" className="ms-auto text-muted" onClick={() => { setSelected(''); chooseConfiguration(); }}>{txt('حدود المهمة الجديدة', 'New task limits')}</button>
    </div>
    {open && <div className="mt-3 space-y-3">
      {tasks.length === 0 ? <p className="text-muted">{txt('ستُحفظ رسالتك التالية كمهمة قابلة للاستعادة.', 'Your next message will be saved as a recoverable task.')}</p> : <>
        <select className="w-full rounded border border-line bg-bg p-2" value={current?.id ?? ''} onChange={(e) => setSelected(e.target.value)}>
          {tasks.map((task) => <option key={task.id} value={task.id}>{labels[task.status][arabic ? 0 : 1]} — {task.goal.slice(0, 100)}</option>)}
        </select>
        <p dir="auto" className="whitespace-pre-wrap">{current?.goal}</p>
        {current?.criteria.length ? <ul className="list-inside list-disc">{(detail ? criterionChecks(current.criteria, detail.actions) : current.criteria.map((criterion) => ({ criterion, status: null }))).map((check, i) => {
          const label = check.status && ({ unverified: txt('لا يوجد فحص مسجل', 'No recorded check'), passed_command: txt('نجح أمر الفحص', 'Check command passed'), failed_command: txt('فشل أمر الفحص', 'Check command failed'), unresolved: txt('نتيجة الفحص غير محسومة', 'Check unresolved'), stale: txt('قدمت النتيجة بعد إجراء لاحق؛ أعد الفحص', 'Check may be stale after a later action') })[check.status];
          return <li key={i} dir="auto">{check.criterion} <span className="text-muted">{label ? `— ${label}` : ''}</span></li>;
        })}</ul> : null}
        {current?.steps.length ? <ul className="space-y-1">{current.steps.map((step, i) => <li key={i} dir="auto">{step.status === 'completed' ? '✓' : step.status === 'blocked' ? '✕' : step.status === 'in_progress' ? '◉' : '○'} {step.content}</li>)}</ul> : null}
        <p className="text-muted">{txt('نجاح أمر الفحص لا يثبت الشرط وحده. أي تغيير خارج سجل المهمة قد يجعل النتيجة قديمة أيضًا.', 'A successful check does not by itself prove the criterion. Changes outside the task journal can also make a result stale.')}</p>
        {detail?.actions.some((a) => a.tool === 'verify_command') && <details open><summary>{txt('نتائج الفحوص المسجلة', 'Recorded verification checks')}</summary><div className="space-y-2">{detail.actions.filter((a) => a.tool === 'verify_command').map((a) => <div key={a.id} className="rounded border border-line p-2"><div dir="auto">{String((a.input as { criterion?: string }).criterion ?? '')} · {a.status === 'succeeded' ? txt('الأمر نجح', 'Command passed') : a.status === 'failed' ? txt('الأمر فشل', 'Command failed') : txt('النتيجة غير محسومة', 'Result unresolved')}</div><pre dir="auto" className="max-h-32 overflow-auto whitespace-pre-wrap">{a.result?.output}</pre></div>)}</div></details>}
        {current?.error && <p className="text-warn" dir="auto">{current.error}</p>}
        {current && <div className="flex flex-wrap gap-2">
          {current.owner ? <Button disabled={busy} onClick={() => void perform(() => api.call('tasks.pause', current.id))}>{txt('إيقاف مؤقت', 'Pause')}</Button> : <>
            {['paused', 'failed', 'limit_reached', 'queued'].includes(current.status) && <Button disabled={busy} onClick={() => void perform(async () => {
              useApp.setState((s) => ({ running: { ...s.running, [current.sessionId]: true } }));
              try { await api.call('tasks.resume', current.id); } catch (err) { useApp.setState((s) => ({ running: { ...s.running, [current.sessionId]: false } })); throw err; }
            })}>{txt('استئناف المهمة', 'Resume task')}</Button>}
            {!['completed', 'cancelled', 'invalidated'].includes(current.status) && <>
              <Button disabled={busy} onClick={() => { setSelected(current.id); chooseConfiguration(current); }}>{txt('تعديل حدود هذه المهمة', 'Edit this task limits')}</Button>
              <Button disabled={busy || current.status === 'needs_review'} onClick={() => void perform(() => api.call('tasks.cancel', current.id))}>{txt('إلغاء المهمة', 'Cancel task')}</Button>
            </>}
          </>}
        </div>}
        {detail?.actions.some((a) => a.status === 'unknown') && <div className="space-y-2 rounded border border-warn/40 p-3">
          <p>{txt('قد يكون الإجراء نُفّذ قبل الانقطاع. افحص النتيجة الفعلية ثم سجّل ما وجدته؛ لن يُعاد تلقائيًا.', 'An action may have taken effect before interruption. Inspect the actual result and record your finding; it will not be replayed automatically.')}</p>
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder={txt('ما الذي فحصته وما النتيجة؟', 'What did you inspect and find?')} />
          {detail.actions.filter((a) => a.status === 'unknown').map((action) => <div key={action.id} className="space-y-1 border-t border-line pt-2">
            <div dir="ltr">{action.tool}</div><pre dir="ltr" className="max-h-28 overflow-auto whitespace-pre-wrap">{JSON.stringify(action.input, null, 2)}</pre>
            <div className="flex gap-2">{(['applied', 'not_applied'] as const).map((outcome) => <Button key={outcome} disabled={busy || !note.trim() || Boolean(current?.owner)} onClick={() => void perform(async () => {
              await api.call('tasks.resolve', action.taskId, action.id, outcome, note); setNote(''); setDetail(await api.call('tasks.get', action.taskId));
            })}>{outcome === 'applied' ? txt('تأكدت أنه نُفّذ', 'Confirmed applied') : txt('تأكدت أنه لم يُنفّذ', 'Confirmed not applied')}</Button>)}</div>
          </div>)}
        </div>}
        {detail && <details><summary className="cursor-pointer text-muted">{txt('الإجراءات المسجلة', 'Recorded actions')} ({detail.actions.length})</summary><div className="max-h-48 overflow-auto">{detail.actions.map((a) => <div className="border-b border-line py-1" key={a.id}><span dir="ltr">{a.tool}</span> · {txt(({ running: 'جارٍ', succeeded: 'نتيجة محفوظة', failed: 'فشل مسجّل', unknown: 'نتيجة غير محسومة', not_applied: 'لم يُنفّذ' })[a.status], a.status)}<details><summary>{txt('التفاصيل', 'Details')}</summary><pre dir="auto" className="whitespace-pre-wrap">{JSON.stringify(a.input, null, 2)}{'\n'}{a.result?.output}</pre></details></div>)}</div></details>}
      </>}
    </div>}
    {configure && <div className="mt-3 space-y-2 rounded border border-line p-3">
      <p>{selected ? txt('إعدادات المهمة المختارة', 'Selected task settings') : txt('إعدادات المهام الجديدة', 'New task settings')}</p>
      <div className="flex flex-wrap gap-3">
        <label>{txt('عدد خطوات النموذج', 'Model calls')}<Input type="number" min={1} max={10000} value={limits.maxSteps} onChange={(e) => setLimits({ ...limits, maxSteps: Number(e.target.value) })} /></label>
        <label>{txt('الوقت بالدقائق', 'Minutes')}<Input type="number" min={1} max={1440} value={limits.maxDurationMs / 60_000} onChange={(e) => setLimits({ ...limits, maxDurationMs: Number(e.target.value) * 60_000 })} /></label>
        <label>{txt('حد التكلفة بالدولار — اختياري', 'USD limit — optional')}<Input type="number" min={0.001} step="any" value={limits.maxCostUsd ?? ''} onChange={(e) => setLimits({ ...limits, maxCostUsd: e.target.value === '' ? null : Number(e.target.value) })} /></label>
      </div>
      <textarea className="w-full rounded border border-line bg-bg p-2" rows={3} value={criteria} onChange={(e) => setCriteria(e.target.value)} placeholder={txt('شروط النجاح — كل شرط في سطر', 'Acceptance criteria — one per line')} />
      <p className="text-muted">{txt('حد التكلفة يعتمد على الأسعار المسجلة والاستهلاك المبلّغ، وليس سقف فوترة مضمونًا لدى المزوّد.', 'The cost limit uses configured prices and reported usage; it is not a provider billing guarantee.')}</p>
      {invalidLimits && <p className="text-bad">{txt('أدخل حدودًا صحيحة وموجبة قبل الحفظ.', 'Enter valid positive limits before saving.')}</p>}
      <div className="flex gap-2"><Button disabled={busy || invalidLimits} onClick={() => void perform(async () => {
        const items = criteria.split('\n').map((c) => c.trim()).filter(Boolean);
        if (selected) await api.call('tasks.update', selected, { limits, criteria: items });
        else await setUi({ taskLimits: limits, taskCriteria: items });
        setConfigure(false);
      })}>{txt('حفظ', 'Save')}</Button><Button onClick={() => setConfigure(false)}>{txt('إغلاق', 'Close')}</Button></div>
    </div>}
  </section>;
}
