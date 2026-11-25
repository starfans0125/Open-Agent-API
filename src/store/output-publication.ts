import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { LEGACY_SUBJECT, type Run, type RunEvent } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import { insertOutputBatch } from './output-batch.js';
import { markOversizedEvent } from './event-replay-size.js';
import { isWriteUnavailable } from './checkpoint.js';
import type { FileWriter } from './file-writer.js';
import {
  type EventInput,
  type Projection,
  isOutputEvent,
  outputCursorSql,
  projectedTypesSql,
  projectOutput,
} from './output.js';
import { hasUnconfirmedSteps, UnconfirmedStepCommit } from './step-commit.js';
import type { PendingTerminalCommit, TerminalPublications } from './terminal-publication.js';

type Storage = {
  db: DatabaseSync;
  prepare(sql: string): StatementSync;
  fileWriter: FileWriter;
  terminalPublications: TerminalPublications;
};
const sourceSql = ` FROM runs r JOIN run_output_baselines b ON b.run_id=r.id
  WHERE r.id=$id AND r.owner=$owner AND r.subject=$subject AND r.agent_id=$agent
  AND r.session_id=$session AND r.status=$status AND r.payload=$snapshot
  AND b.cursor=$base AND b.payload=$baseline`;
const beforeSql =
  'SELECT coalesce((SELECT max(id) FROM events),0) AS output_source' + sourceSql + outputCursorSql;
const matchesSql =
  'SELECT v.id AS output_confirmed,v.type,v.time,v.payload FROM events v WHERE v.run_id=$id AND v.id>$head AND v.id<=$last AND EXISTS (SELECT 1' +
  sourceSql +
  `
  AND NOT EXISTS(SELECT 1 FROM events e WHERE e.run_id=r.id AND e.id>$last AND e.type IN (${projectedTypesSql}))
  AND (SELECT count(*) FROM events e WHERE e.run_id=r.id AND e.id>$cursor AND e.id<=$last
    AND e.type IN (${projectedTypesSql}))=$projected) ORDER BY v.id`;
const absentSql =
  'SELECT 1 AS output_absent' +
  sourceSql +
  outputCursorSql +
  `
  AND EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='events' AND typeof(seq)='integer' AND seq>=0 AND seq<$first)
  AND NOT EXISTS (SELECT 1 FROM events WHERE id>=$first)`;
class RolledBackOutput extends Error {}

/** Output is an append-only projection, not a run snapshot. A producer may retry only
 * the original local append and only after its exact source and rollback are proven. */
export class OutputPublications {
  private snapshots = new WeakMap<Run, string>();
  private tails = new WeakMap<Run, Promise<void>>();
  constructor(
    private store: Storage,
    private projection: (id: string) => Projection,
    private publish: (run: Run, next: Projection, events: RunEvent[]) => void,
  ) {}
  remember(run: Run, saved: string) {
    this.snapshots.set(run, saved);
  }
  fence(id: string) {
    const { cursor, base, baseline } = this.projection(id);
    const facts = { id, cursor, base, baseline };
    return {
      cursor,
      base,
      baseline,
      matches: () =>
        !!this.store
          .prepare(
            'SELECT 1 FROM runs r JOIN run_output_baselines b ON b.run_id=r.id WHERE r.id=$id AND b.cursor=$base AND b.payload=$baseline' +
              outputCursorSql,
          )
          .get(facts),
    };
  }
  append(run: Run, specs: EventInput[]): void | Promise<void> {
    if (
      !specs.length ||
      specs.some((e) => !isOutputEvent(e.type) && !e.type.startsWith('response.content_part.'))
    )
      throw new Fault('invalid_output_event', 'Output writes require output events.', 500);
    const store = this.store,
      { id, owner, agentId: agent, sessionId: session, status } = run,
      subject = run.subject ?? LEGACY_SUBJECT;
    store.terminalPublications.requireConfirmed(id);
    if (hasUnconfirmedSteps(run)) throw new UnconfirmedStepCommit();
    const snapshot =
      this.snapshots.get(run) ??
      store
        .prepare(
          'SELECT payload FROM runs WHERE id=? AND owner=? AND subject=? AND agent_id=? AND session_id=? AND status=?',
        )
        .get(id, owner, subject, agent, session, status)?.payload;
    if (typeof snapshot !== 'string') throw new Fault('run_not_found', 'Response not found.', 404);
    this.remember(run, snapshot);
    let frozen: EventInput[] | undefined;
    const freeze = () => {
      frozen ??= structuredClone(specs);
    };
    const append = () => {
      const prior = this.projection(id),
        facts = {
          id,
          owner,
          subject,
          agent,
          session,
          status,
          snapshot,
          base: prior.base,
          baseline: prior.baseline,
          cursor: prior.cursor,
        };
      let receipt: PendingTerminalCommit | undefined,
        backoff = 10;
      const current = () =>
        run.id === id &&
        run.owner === owner &&
        (run.subject ?? LEGACY_SUBJECT) === subject &&
        run.agentId === agent &&
        run.sessionId === session &&
        run.status === status &&
        this.snapshots.get(run) === snapshot;
      const work = (): undefined => {
        store.terminalPublications.requireConfirmed(id);
        if (hasUnconfirmedSteps(run)) throw new UnconfirmedStepCommit();
        const source = current() && store.prepare(beforeSql).get(facts);
        if (!source) throw store.terminalPublications.detachedRun(id, 'output');
        const time = Date.now(),
          input = frozen ?? specs;
        const { last, payloads } = insertOutputBatch(store, id, time, input);
        let messages = prior.messages,
          projected = 0;
        for (const spec of input) {
          messages = projectOutput(messages, spec);
          if (isOutputEvent(spec.type)) projected++;
        }
        const expected = { ...facts, head: Number(source.output_source), projected, last },
          read = (original?: RunEvent[]) => {
            const actual = store.prepare(matchesSql).all(expected);
            return actual.length === payloads.length &&
              actual.every(
                (r, i) =>
                  (!original || r.output_confirmed === original[i]!.id) &&
                  r.type === (original ?? input)[i]!.type &&
                  r.time === time &&
                  r.payload === payloads[i],
              )
              ? actual
              : undefined;
          };
        const rows = read();
        if (!rows)
          throw new Fault(
            'persistence_failed',
            'The streamed output batch did not match its events.',
            500,
          );
        const batch = input.map((spec, i) =>
          markOversizedEvent(
            {
              id: Number(rows[i]!.output_confirmed),
              runId: id,
              time,
              type: spec.type,
              data: spec.data,
            },
            payloads[i]!,
          ),
        );
        const first = batch[0]!.id,
          next = {
            ...prior,
            messages,
            updatedAt: time,
            cursor: batch.findLast((e) => isOutputEvent(e.type))?.id ?? prior.cursor,
          };
        try {
          store.db.exec('COMMIT');
        } catch (error) {
          if (store.db.isTransaction) {
            if (!isWriteUnavailable(error)) throw error;
            try {
              store.db.exec('ROLLBACK');
            } catch {
              /* Read back rather than infer rollback. */
            }
          }
          const inspect = (): 'committed' | 'absent' | 'unknown' => {
            if (store.db.isTransaction || !current()) return 'unknown';
            try {
              if (read(batch)) return 'committed';
              if (store.prepare(absentSql).get({ ...facts, first })) return 'absent';
            } catch {
              /* Unreadable rows cannot establish a rollback. */
            }
            return 'unknown';
          };
          const seen = inspect();
          if (seen !== 'committed')
            frozen = batch.map((e, i) => ({ type: e.type, data: JSON.parse(payloads[i]!) }));
          if (seen === 'absent') throw new RolledBackOutput();
          if (seen === 'unknown') {
            receipt = store.terminalPublications.hold(id, 'output', inspect, () =>
              this.publish(
                run,
                next,
                batch.map((e, i) =>
                  markOversizedEvent({ ...e, data: JSON.parse(payloads[i]!) }, payloads[i]!),
                ),
              ),
            );
            throw receipt;
          }
        }
        if (store.db.isTransaction)
          throw new Fault('persistence_failed', 'The output transaction is still open.', 500);
        this.publish(run, next, batch);
      };
      const retry = (): Promise<void> => {
        freeze();
        const ms = backoff;
        backoff = Math.min(250, 2 * backoff);
        return delay(ms).then(attempt);
      };
      const recover = (error: unknown): Promise<void> => {
        if (error instanceof RolledBackOutput) return retry();
        if (receipt && error === receipt) {
          freeze();
          return receipt.settlement.then((outcome) => {
            if (outcome === 'committed') return;
            if (outcome === 'absent') return retry();
            throw error;
          });
        }
        throw error;
      };
      const attempt = (): void | Promise<void> => {
        try {
          return store.fileWriter.checkpoint(owner, work, { onWait: freeze })?.catch(recover);
        } catch (error) {
          return recover(error);
        }
      };
      return attempt();
    };
    const earlier = this.tails.get(run);
    if (earlier) freeze();
    const wait = earlier ? earlier.then(append) : append();
    if (!wait) return;
    const done = wait.finally(() => {
      if (this.tails.get(run) === done) this.tails.delete(run);
    });
    this.tails.set(run, done);
    return done;
  }
}
