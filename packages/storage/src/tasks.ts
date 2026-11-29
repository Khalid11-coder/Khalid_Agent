import { randomUUID } from 'node:crypto';
import type { Task, TaskAction, TaskEvent, TaskLimits, TaskRequest, TaskStatus } from '@khalid-agent/shared';
import type { Db } from './db.js';

type Row = Record<string, any>;
const taskFrom = (r: Row): Task => ({
  id: r.id, sessionId: r.session_id, goal: r.goal, criteria: JSON.parse(r.criteria_json), steps: JSON.parse(r.steps_json),
  status: r.status, request: JSON.parse(r.request_json), limits: JSON.parse(r.limits_json), modelCalls: r.model_calls,
  cost: r.cost, costKnown: Boolean(r.cost_known), elapsedMs: r.elapsed_ms, attempts: r.attempts, firstMessageSeq: r.first_message_seq,
  pauseRequested: Boolean(r.pause_requested), result: r.result, error: r.error,
  owner: r.owner, ownerPid: r.owner_pid, heartbeatAt: r.heartbeat_at, startedAt: r.started_at, createdAt: r.created_at, updatedAt: r.updated_at,
});
const actionFrom = (r: Row): TaskAction => ({
  id: r.id, taskId: r.task_id, sessionId: r.session_id, callId: r.call_id, tool: r.tool, input: JSON.parse(r.input_json),
  risk: r.risk, kind: r.kind, status: r.status, result: r.result_json === null ? null : JSON.parse(r.result_json),
  resolution: r.resolution, createdAt: r.created_at, updatedAt: r.updated_at,
});

export class TasksRepo {
  constructor(private readonly db: Db) {}

  create(input: { sessionId: string; goal: string; criteria: string[]; request: TaskRequest; limits: TaskLimits }): Task {
    const id = randomUUID();
    const now = Date.now();
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO tasks (id,session_id,goal,criteria_json,status,request_json,limits_json,created_at,updated_at)
        VALUES (?,?,?,?,'queued',?,?,?,?)`).run(id, input.sessionId, input.goal, JSON.stringify(input.criteria), JSON.stringify(input.request), JSON.stringify(input.limits), now, now);
      this.event(id, 'created', { goal: input.goal, criteria: input.criteria, limits: input.limits });
    })();
    return this.require(id);
  }

  get(id: string): Task | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as Row | undefined;
    return row ? taskFrom(row) : null;
  }
  require(id: string): Task {
    const task = this.get(id);
    if (!task) throw new Error('Task not found');
    return task;
  }
  list(sessionId?: string): Task[] {
    return (sessionId ? this.db.prepare('SELECT * FROM tasks WHERE session_id=? ORDER BY created_at DESC, rowid DESC').all(sessionId)
      : this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC, rowid DESC').all() as Row[]).map((r) => taskFrom(r as Row));
  }
  actions(id: string): TaskAction[] {
    return (this.db.prepare('SELECT * FROM task_actions WHERE task_id=? ORDER BY created_at, rowid').all(id) as Row[]).map(actionFrom);
  }
  hasUnknown(id: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM task_actions WHERE task_id=? AND status='unknown' LIMIT 1").get(id));
  }
  events(id: string): TaskEvent[] {
    return (this.db.prepare('SELECT * FROM task_events WHERE task_id=? ORDER BY id').all(id) as Row[]).map((r) => ({ id: r.id, taskId: r.task_id, type: r.type, data: JSON.parse(r.data_json), createdAt: r.created_at }));
  }
  event(id: string, type: string, data: unknown): void {
    this.db.prepare('INSERT INTO task_events(task_id,type,data_json,created_at) VALUES(?,?,?,?)').run(id, type, JSON.stringify(data), Date.now());
    this.db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(Date.now(), id);
  }

  /** Compare-and-set ownership; the partial index also excludes a second task in this session. */
  claim(id: string, owner: string, pid: number): Task {
    this.db.transaction(() => {
      const task = this.require(id);
      if (task.owner || !['queued', 'paused', 'failed', 'limit_reached'].includes(task.status)) throw new Error('Task is not available to run');
      if (this.db.prepare("SELECT 1 FROM tasks WHERE session_id=? AND status='needs_review' LIMIT 1").get(task.sessionId)) throw new Error('Review uncertain actions before running another task in this chat');
      if (this.actions(id).some((a) => a.status === 'unknown')) throw new Error('Review uncertain actions before resuming');
      const now = Date.now();
      this.db.prepare(`UPDATE tasks SET status='running',owner=?,owner_pid=?,started_at=?,heartbeat_at=?,attempts=attempts+1,pause_requested=0,error=NULL,updated_at=? WHERE id=?`).run(owner, pid, now, now, now, id);
      this.event(id, 'started', { attempt: task.attempts + 1 });
    }).immediate();
    return this.require(id);
  }
  assertOwner(id: string, owner: string): Task {
    const task = this.require(id);
    if (task.owner !== owner) throw new Error('Task execution ownership was lost');
    return task;
  }
  heartbeat(id: string, owner: string): void {
    this.assertOwner(id, owner);
    this.db.prepare('UPDATE tasks SET heartbeat_at=? WHERE id=? AND owner=?').run(Date.now(), id, owner);
  }
  requestPause(id: string): void {
    this.require(id);
    this.db.prepare('UPDATE tasks SET pause_requested=1,updated_at=? WHERE id=? AND owner IS NOT NULL').run(Date.now(), id);
    this.event(id, 'pause_requested', {});
  }
  update(id: string, patch: Partial<Pick<Task, 'status' | 'steps' | 'limits' | 'criteria' | 'error'>>, owner?: string): Task {
    return this.db.transaction(() => {
      if (owner) this.assertOwner(id, owner);
      const task = { ...this.require(id), ...patch };
      this.db.prepare('UPDATE tasks SET status=?,steps_json=?,limits_json=?,criteria_json=?,error=?,updated_at=? WHERE id=?')
        .run(task.status, JSON.stringify(task.steps), JSON.stringify(task.limits), JSON.stringify(task.criteria), task.error, Date.now(), id);
      this.event(id, 'updated', patch);
      return this.require(id);
    })();
  }
  modelCall(id: string, owner: string): void {
    const changed = this.db.prepare('UPDATE tasks SET model_calls=model_calls+1 WHERE id=? AND owner=?').run(id, owner);
    if (!changed.changes) throw new Error('Task execution ownership was lost');
  }
  markMessage(id: string, owner: string, seq: number): void {
    this.assertOwner(id, owner);
    this.db.prepare('UPDATE tasks SET first_message_seq=COALESCE(first_message_seq,?) WHERE id=?').run(seq, id);
  }
  unmarkMessage(id: string, owner: string, seq: number): void {
    this.assertOwner(id, owner);
    this.db.prepare('UPDATE tasks SET first_message_seq=NULL WHERE id=? AND first_message_seq=?').run(id, seq);
  }
  addCost(id: string, owner: string, cost: number | null): void {
    const changed = this.db.prepare('UPDATE tasks SET cost=cost+?,cost_known=cost_known AND ? WHERE id=? AND owner=?').run(cost ?? 0, cost === null ? 0 : 1, id, owner);
    if (!changed.changes) throw new Error('Task execution ownership was lost');
  }
  finish(id: string, owner: string, status: TaskStatus, result: string | null, error: string | null, now = Date.now()): Task {
    return this.db.transaction(() => {
      const task = this.assertOwner(id, owner);
      this.db.prepare(`UPDATE tasks SET status=?,result=?,error=?,elapsed_ms=elapsed_ms+?,owner=NULL,owner_pid=NULL,started_at=NULL,heartbeat_at=NULL,updated_at=? WHERE id=?`)
        .run(status, result, error, Math.max(0, now - (task.startedAt ?? now)), Date.now(), id);
      this.event(id, status, { error });
      return this.require(id);
    })();
  }
  beginAction(id: string, owner: string, input: Pick<TaskAction, 'sessionId' | 'callId' | 'tool' | 'input' | 'risk' | 'kind'>): TaskAction {
    this.assertOwner(id, owner);
    const actionId = randomUUID();
    const now = Date.now();
    this.db.prepare(`INSERT INTO task_actions(id,task_id,session_id,call_id,tool,input_json,risk,kind,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'running',?,?)`)
      .run(actionId, id, input.sessionId, input.callId, input.tool, JSON.stringify(input.input), input.risk, input.kind, now, now);
    this.event(id, 'action_started', { actionId, tool: input.tool, risk: input.risk });
    return this.actions(id).find((a) => a.id === actionId)!;
  }
  finishAction(id: string, actionId: string, owner: string, status: TaskAction['status'], result: TaskAction['result']): void {
    this.assertOwner(id, owner);
    this.db.transaction(() => {
      const changed = this.db.prepare('UPDATE task_actions SET status=?,result_json=?,updated_at=? WHERE task_id=? AND id=? AND status=\'running\'')
        .run(status, result === null ? null : JSON.stringify(result), Date.now(), id, actionId);
      if (changed.changes) this.event(id, 'action_finished', { actionId, status });
    })();
  }
  recover(id: string, owner: string, stoppedAt?: number): Task {
    return this.db.transaction(() => {
      const task = this.assertOwner(id, owner);
      this.db.prepare(`UPDATE task_actions SET status=CASE WHEN risk='read' THEN 'failed' ELSE 'unknown' END,
        result_json=CASE WHEN risk='read' THEN ? ELSE NULL END,updated_at=? WHERE task_id=? AND status='running'`)
        .run(JSON.stringify({ output: 'Read interrupted; no completed result was saved.', isError: true }), Date.now(), id);
      const uncertain = this.actions(id).some((a) => a.status === 'unknown');
      return this.finish(id, owner, uncertain ? 'needs_review' : 'paused', task.result, 'Execution interrupted. Review the journal before continuing.', stoppedAt ?? task.heartbeatAt ?? task.startedAt ?? Date.now());
    }).immediate();
  }
  resolveAction(id: string, actionId: string, outcome: 'applied' | 'not_applied', note: string): Task {
    return this.db.transaction(() => {
      const task = this.require(id);
      if (task.owner) throw new Error('Stop the task before reviewing actions');
      const action = this.actions(id).find((a) => a.id === actionId);
      if (action?.status !== 'unknown') throw new Error('Action does not require review');
      const result = { output: `User reviewed this interrupted action: ${outcome}. ${note}`, isError: outcome === 'not_applied' };
      this.db.prepare('UPDATE task_actions SET status=?,result_json=?,resolution=?,updated_at=? WHERE id=?')
        .run(outcome === 'applied' ? 'succeeded' : 'not_applied', JSON.stringify(result), note, Date.now(), actionId);
      this.event(id, 'action_reviewed', { actionId, outcome, note });
      return this.update(id, { status: this.actions(id).some((a) => a.status === 'unknown') ? 'needs_review' : 'paused' });
    }).immediate();
  }
}
