import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Principal, Run, RunStatus } from '../core/contracts.js';
import { Fault, canonical, sha, id } from '../core/util.js';
import { withSavepoint } from './savepoint.js';
import { installWorkflowInputClaims } from './input-journal.js';
import {
  enableWorkflowEvents,
  type PendingWorkflowEvent,
  type WorkflowEventKey,
} from './workflow-events.js';

const activeStates = "('queued','running','cancelling')";
const webhookHash = "json_extract(payload,'$.definition.trigger.secretHash')";
const webhook = `json_valid(payload) AND json_extract(payload,'$.definition.trigger.kind')='webhook'
  AND json_type(payload,'$.definition.trigger.secretHash')='text'`;
const scheduleFields = ['kind', 'minutes', 'expression', 'timezone'].map((name) => ({
  name,
  sql: `json_extract(payload,'$.definition.trigger.${name}')`,
}));
const scheduled = `json_valid(payload) AND json_extract(payload,'$.archivedAt') IS NULL
  AND json_extract(payload,'$.definition.enabled')=1 AND json_extract(payload,'$.definition.trigger.kind') IN ('interval','cron')`;

type Database = { db: DatabaseSync; prepare(sql: string): StatementSync };
export const RECOVERABLE_WORKFLOW_STATES = "('queued','running','cancelling','blocked')";
export type WorkflowRecord<T> = {
  definition: T;
  revision: string;
  authority: Principal;
  archivedAt?: number;
  triggerStatus?: { attemptedAt: number; error?: string };
};
export const WORKFLOW_STATUSES = [
  'queued',
  'running',
  'cancelling',
  'completed',
  'failed',
  'blocked',
  'cancelled',
] as const;
export type WorkflowExecutionStatus = (typeof WORKFLOW_STATUSES)[number];

export type WorkflowExecution<T> = {
  id: string;
  owner: string;
  subject: string;
  definition: T;
  revision: string;
  authority: Principal;
  input: unknown;
  fileIds: string[];
  status: WorkflowExecutionStatus;
  cancellation?: Principal;
  nodes: Record<string, string>;
  output?: unknown;
  error?: string;
  createdAt: number;
};
export type WorkflowStage = {
  stage: string;
  run_id: string;
  status: RunStatus | 'unavailable';
  waiting_on?: 'owner' | 'caller';
};
const revisionOf = <T>(record: Omit<WorkflowRecord<T>, 'revision'>) =>
  sha(
    canonical({
      definition: record.definition,
      authority: record.authority,
      archivedAt: record.archivedAt ?? null,
    }),
  );
export function workflowAllowsChildRecovery(
  store: Database,
  run: Pick<Run, 'id' | 'owner' | 'subject' | 'metadata'>,
) {
  const workflow = run.metadata['oaa.workflow_execution'];
  if (!workflow) return true;
  if (run.subject === undefined) return false;
  if (
    !store
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workflow_executions'")
      .get()
  )
    return false;
  const parent = store
    .prepare(
      `SELECT status,json_extract(payload,'$.cancellation') IS NOT NULL AS cancelling,
    EXISTS(SELECT 1 FROM json_each(workflow_executions.payload,'$.nodes') WHERE value=?) AS linked
    FROM workflow_executions WHERE id=? AND owner=? AND subject=?`,
    )
    .get(run.id, workflow, run.owner, run.subject);
  return (
    !!parent &&
    parent.linked === 1 &&
    parent.cancelling === 0 &&
    ['queued', 'running'].includes(String(parent.status))
  );
}
/** Called within child admission, before a child (or its key usage) can become visible. */
export function linkWorkflowStage(store: Database, execution: string, stage: string, child: Run) {
  const field = '$.nodes.' + JSON.stringify(stage);
  if (
    child.metadata['oaa.workflow_execution'] !== execution ||
    !child.subject ||
    !store
      .prepare(
        `UPDATE workflow_executions SET payload=json_set(payload,?,?) WHERE id=? AND owner=? AND subject=?
        AND status='running' AND json_extract(payload,'$.cancellation') IS NULL
        AND (json_type(payload,?) IS NULL OR json_extract(payload,?)=?)`,
      )
      .run(field, child.id, execution, child.owner, child.subject, field, field, child.id).changes
  )
    throw new Fault('not_resumable', 'Workflow is no longer accepting this stage.', 409);
}
export class TaskWorkflows<T extends { id: string }> {
  constructor(private readonly store: Database) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS task_workflows(owner TEXT NOT NULL,id TEXT NOT NULL,revision TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(owner,id));
      CREATE INDEX IF NOT EXISTS workflow_webhook_lookup ON task_workflows(id,owner,revision,${webhookHash}) WHERE ${webhook};
      CREATE INDEX IF NOT EXISTS workflow_schedule_clock ON task_workflows(owner,id,revision,${scheduleFields.map((f) => f.sql).join(',')}) WHERE ${scheduled};
      DROP INDEX IF EXISTS workflow_schedules;
      CREATE TABLE IF NOT EXISTS workflow_executions(id TEXT PRIMARY KEY,owner TEXT NOT NULL,subject TEXT NOT NULL,status TEXT NOT NULL,payload TEXT NOT NULL,created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS workflow_execution_owner ON workflow_executions(owner,subject,created_at DESC);
      CREATE TABLE IF NOT EXISTS workflow_trigger_receipts(owner TEXT NOT NULL,workflow TEXT NOT NULL,event TEXT NOT NULL,PRIMARY KEY(owner,workflow,event));
      CREATE TABLE IF NOT EXISTS workflow_pending_events(owner TEXT NOT NULL,workflow TEXT NOT NULL,event TEXT NOT NULL,revision TEXT NOT NULL,input TEXT NOT NULL,PRIMARY KEY(owner,workflow,event));
      CREATE INDEX IF NOT EXISTS workflow_dispatch_order ON workflow_executions((status='cancelling') DESC,created_at,id,owner)
        WHERE status IN ${activeStates};
      CREATE INDEX IF NOT EXISTS workflow_active_definition ON workflow_executions(owner,json_extract(payload,'$.definition.id'))
        WHERE status IN ${activeStates} AND json_valid(payload);
      CREATE INDEX IF NOT EXISTS workflow_active_owner ON workflow_executions(owner,status);
    `);
    installWorkflowInputClaims(store.db);
    enableWorkflowEvents(store.db);
  }
  list(owner: string): WorkflowRecord<T>[] {
    return this.store
      .prepare('SELECT payload FROM task_workflows WHERE owner=?')
      .all(owner)
      .map((row) => JSON.parse(String(row.payload)) as WorkflowRecord<T>);
  }
  *webhookCandidates(id: string) {
    const rows = this.store
      .prepare(
        `SELECT owner,revision,${webhookHash} AS digest FROM task_workflows WHERE id=? AND ${webhook}`,
      )
      .iterate(id);
    for (const row of rows)
      yield {
        owner: String(row.owner),
        revision: String(row.revision),
        digest: String(row.digest),
      };
  }
  *schedules() {
    // Finish each statement before admission can write on the same connection.
    const fields = scheduleFields.map((f) => f.sql + ' AS ' + f.name).join(',');
    let after: [string, string] | undefined;
    for (;;) {
      const rows = this.store
        .prepare(
          `SELECT owner,id,revision,${fields} FROM task_workflows
        WHERE ${scheduled}${after ? ' AND (owner,id)>(?,?)' : ''} ORDER BY owner,id LIMIT 64`,
        )
        .all(...(after ?? []));
      for (const row of rows) {
        const owner = String(row.owner),
          id = String(row.id);
        after = [owner, id];
        yield {
          owner,
          id,
          revision: String(row.revision),
          kind: row.kind,
          minutes: row.minutes,
          expression: row.expression,
          timezone: row.timezone,
        };
      }
      if (rows.length < 64) return;
    }
  }
  get(owner: string, key: string): WorkflowRecord<T> {
    const record = this.find(owner, key);
    if (!record) throw new Fault('scope_denied', 'Workflow not available.', 403);
    return record;
  }
  find(owner: string, key: string): WorkflowRecord<T> | undefined {
    const row = this.store
      .prepare('SELECT payload FROM task_workflows WHERE owner=? AND id=?')
      .get(owner, key);
    return row ? (JSON.parse(String(row.payload)) as WorkflowRecord<T>) : undefined;
  }
  put(owner: string, definition: T, authority: Principal, previous: string) {
    const row = this.store
      .prepare('SELECT revision,payload FROM task_workflows WHERE owner=? AND id=?')
      .get(owner, definition.id);
    if (previous !== (row?.revision ?? 'new'))
      throw new Fault('version_conflict', 'Workflow changed. Refresh before saving.', 409);
    if (row && (JSON.parse(String(row.payload)) as WorkflowRecord<T>).archivedAt)
      throw new Fault('invalid_request', 'Restore the archived workflow before editing it.');
    const record = { definition, authority, revision: revisionOf({ definition, authority }) };
    const changed = this.store
      .prepare(
        'INSERT INTO task_workflows VALUES(?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload WHERE task_workflows.revision=?',
      )
      .run(owner, definition.id, record.revision, JSON.stringify(record), previous).changes;
    if (!changed)
      throw new Fault('version_conflict', 'Workflow changed. Refresh before saving.', 409);
    return record;
  }
  archive(owner: string, key: string, previous: string, archived: boolean, definition: T) {
    const record = this.get(owner, key);
    if (record.revision !== previous)
      throw new Fault('version_conflict', 'Workflow changed. Refresh before saving.', 409);
    if (definition.id !== key)
      throw new Fault('invalid_request', 'Workflow identity cannot change.');
    if (!!record.archivedAt === archived) return record;
    record.definition = definition;
    if (archived) record.archivedAt = Date.now();
    else delete record.archivedAt;
    delete record.triggerStatus;
    record.revision = revisionOf(record);
    if (
      !this.store
        .prepare(
          'UPDATE task_workflows SET revision=?,payload=? WHERE owner=? AND id=? AND revision=?',
        )
        .run(record.revision, JSON.stringify(record), owner, key, previous).changes
    )
      throw new Fault('version_conflict', 'Workflow changed. Refresh before saving.', 409);
    return record;
  }
  create(value: Omit<WorkflowExecution<T>, 'id' | 'status' | 'nodes' | 'createdAt'>) {
    const count = Number(
      this.store
        .prepare(
          "SELECT count(*) AS n FROM workflow_executions WHERE owner=? AND status IN ('queued','running','cancelling')",
        )
        .get(value.owner)!.n,
    );
    if (count >= 32)
      throw new Fault(
        'concurrency_limit',
        'The owner has too many active workflow executions.',
        429,
      );
    const execution: WorkflowExecution<T> = {
      ...value,
      id: id('workflow'),
      status: 'queued',
      nodes: {},
      createdAt: Date.now(),
    };
    this.store
      .prepare('INSERT INTO workflow_executions VALUES(?,?,?,?,?,?)')
      .run(
        execution.id,
        execution.owner,
        execution.subject,
        execution.status,
        JSON.stringify(execution),
        execution.createdAt,
      );
    return execution;
  }
  noteTrigger(owner: string, key: string, revision: string, error?: string) {
    return !!this.store
      .prepare(
        `UPDATE task_workflows SET payload=json_set(payload,'$.triggerStatus',json(?))
      WHERE owner=? AND id=? AND revision=?`,
      )
      .run(
        JSON.stringify({ attemptedAt: Date.now(), ...(error ? { error } : {}) }),
        owner,
        key,
        revision,
      ).changes;
  }
  private createTriggered(value: Parameters<TaskWorkflows<T>['create']>[0]) {
    if (!this.noteTrigger(value.owner, value.definition.id, value.revision))
      throw new Fault('version_conflict', 'Workflow changed before trigger admission.', 409);
    return this.create(value);
  }
  admitWebhook(value: Parameters<TaskWorkflows<T>['create']>[0]) {
    return withSavepoint(this.store.db, () => this.createTriggered(value));
  }
  save(execution: WorkflowExecution<T>) {
    this.store
      .prepare('UPDATE workflow_executions SET status=?,payload=? WHERE id=? AND owner=?')
      .run(execution.status, JSON.stringify(execution), execution.id, execution.owner);
  }
  execution(owner: string, key: string): WorkflowExecution<T> {
    const row = this.store
      .prepare('SELECT payload FROM workflow_executions WHERE owner=? AND id=?')
      .get(owner, key);
    if (!row) throw new Fault('scope_denied', 'Workflow execution not available.', 403);
    return JSON.parse(String(row.payload)) as WorkflowExecution<T>;
  }
  executions(
    owner: string,
    filters: {
      subject?: string;
      status?: WorkflowExecutionStatus;
      workflow_id?: string;
      limit?: number;
    } = {},
  ): WorkflowExecution<T>[] {
    const where = ['owner=?'];
    const values = [owner];
    for (const [column, value] of [
      ['subject', filters.subject],
      ['status', filters.status],
      ["json_extract(payload,'$.definition.id')", filters.workflow_id],
    ] as const) {
      if (value !== undefined) {
        where.push(column + '=?');
        values.push(value);
      }
    }
    return this.store
      .prepare(
        `SELECT payload FROM workflow_executions WHERE ${where.join(' AND ')} ORDER BY created_at DESC,id DESC LIMIT ?`,
      )
      .all(...values, filters.limit ?? 200)
      .map((row) => JSON.parse(String(row.payload)) as WorkflowExecution<T>);
  }
  dispatchCandidates(limit: number, unavailable: (id: string) => boolean) {
    const candidates: Array<{ owner: string; id: string }> = [];
    if (limit <= 0) return candidates;
    const rows = this.store
      .prepare(
        `SELECT owner,id FROM workflow_executions WHERE status IN ${activeStates}
      ORDER BY (status='cancelling') DESC,created_at,id`,
      )
      .iterate();
    for (const row of rows) {
      const id = String(row.id);
      if (unavailable(id)) continue;
      candidates.push({ owner: String(row.owner), id });
      if (candidates.length === limit) break;
    }
    return candidates;
  }
  stages(execution: WorkflowExecution<T>): WorkflowStage[] {
    const nodes = Object.entries(execution.nodes).slice(0, 64);
    if (!nodes.length) return [];
    const rows = this.store
      .prepare(
        `SELECT run_id,status,json_extract(payload,'$.waiting_on') AS waiting FROM run_summaries WHERE owner=? AND subject=? AND run_id IN (${nodes.map(() => '?').join(',')})`,
      )
      .all(execution.owner, execution.subject, ...nodes.map(([, runId]) => runId));
    const byId = new Map(rows.map((row) => [String(row.run_id), row]));
    return nodes.map(([stage, run_id]) => {
      const row = byId.get(run_id);
      return {
        stage,
        run_id,
        status: row ? (row.status as RunStatus) : 'unavailable',
        ...(row?.waiting === 'owner' || row?.waiting === 'caller'
          ? { waiting_on: row.waiting }
          : {}),
      };
    });
  }
  hasReceipt(owner: string, workflow: string, event: string) {
    return !!this.store
      .prepare('SELECT 1 FROM workflow_trigger_receipts WHERE owner=? AND workflow=? AND event=?')
      .get(owner, workflow, event);
  }
  hasActiveWorkflow(owner: string, workflow: string) {
    return !!this.store
      .prepare(
        `SELECT 1 FROM workflow_executions WHERE owner=? AND status IN ${activeStates}
      AND json_valid(payload) AND json_extract(payload,'$.definition.id')=? LIMIT 1`,
      )
      .get(owner, workflow);
  }
  admitTrigger(value: Parameters<TaskWorkflows<T>['create']>[0], event: string, scheduled = false) {
    const { owner, definition } = value;
    const args = [owner, definition.id, event];
    return withSavepoint(this.store.db, () => {
      if (this.hasReceipt(owner, definition.id, event)) {
        if (!scheduled) this.dropPending(owner, definition.id, event);
        return;
      }
      if (scheduled && this.hasActiveWorkflow(owner, definition.id)) return;
      const execution = this.createTriggered(value);
      this.store.prepare('INSERT INTO workflow_trigger_receipts VALUES(?,?,?)').run(...args);
      if (!scheduled) this.dropPending(owner, definition.id, event);
      return execution;
    });
  }
  pendingEvents(): PendingWorkflowEvent[] {
    return this.store
      .prepare(
        `SELECT p.* FROM workflow_pending_events p WHERE
      (SELECT count(*) FROM workflow_executions e WHERE e.owner=p.owner AND e.status IN ('queued','running','cancelling')) < 32
      ORDER BY p.rowid LIMIT 32`,
      )
      .all()
      .map((r) => ({
        owner: String(r.owner),
        workflow: String(r.workflow),
        revision: String(r.revision),
        event: String(r.event),
        input: String(r.input),
      }));
  }
  pendingEvent(key: WorkflowEventKey): PendingWorkflowEvent | undefined {
    const row = this.store
      .prepare(
        'SELECT revision,input FROM workflow_pending_events WHERE owner=? AND workflow=? AND event=?',
      )
      .get(key.owner, key.workflow, key.event);
    return row ? { ...key, revision: String(row.revision), input: String(row.input) } : undefined;
  }
  dropPending(owner: string, workflow: string, event: string) {
    this.store
      .prepare('DELETE FROM workflow_pending_events WHERE owner=? AND workflow=? AND event=?')
      .run(owner, workflow, event);
  }
  rejectPending(pending: PendingWorkflowEvent, code: string) {
    withSavepoint(this.store.db, () => {
      this.noteTrigger(pending.owner, pending.workflow, pending.revision, code);
      this.dropPending(pending.owner, pending.workflow, pending.event);
    });
  }
}
