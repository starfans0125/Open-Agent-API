import type { ModelMark, Run } from '../core/contracts.js';
import type { EventInput } from './output.js';
import {
  runCheckpointScope,
  type RunCheckpoints,
  type CheckpointSource,
} from './run-checkpoints.js';

export type ModelPermit = { verify: () => undefined; dispatched: () => void };
function inputOf(saved: string) {
  const run = JSON.parse(saved) as Run;
  run.updatedAt = 0;
  const mark = run.checkpoint.marks?.at(-1);
  if (mark) delete mark.dispatched;
  return JSON.stringify(run);
}
export class ModelTurns {
  private sent = new WeakMap<
    Run,
    { permit: ModelPermit; receipt: string; source: CheckpointSource; sent: boolean }
  >();
  constructor(private checkpoints: RunCheckpoints) {}
  release(run: Run) {
    this.sent.delete(run);
  }
  async prepare(
    live: Run,
    mark: ModelMark,
    offeredTools: string[],
    limit: number,
    events: EventInput[],
    signal: AbortSignal,
  ): Promise<ModelPermit> {
    const source = this.checkpoints.sourceOf(live),
      last = live.checkpoint.marks?.at(-1);
    if (
      !source ||
      source.scope !== runCheckpointScope(live) ||
      source.phase !== 'model' ||
      source.turn !== live.checkpoint.turn ||
      source.mark !== last?.receipt ||
      !mark.receipt
    )
      throw this.checkpoints.detached(live);
    const next = {
      ...live,
      checkpoint: {
        ...live.checkpoint,
        offeredTools,
        marks: [...(live.checkpoint.marks ?? []), mark].slice(-limit),
      },
    };
    const guard = this.checkpoints.guard(live, signal);
    const proof = await this.checkpoints.model(live, next, source, events, { guard, signal });
    guard();
    const prepared = this.checkpoints.sourceOf(live);
    if (!prepared || prepared.mark !== mark.receipt) throw this.checkpoints.detached(live);
    const ticket = {
      permit: {
        verify: (): undefined => {
          guard();
          if (ticket.verified || this.sent.get(live) !== ticket || !proof())
            throw this.checkpoints.detached(live);
          ticket.verified = true;
        },
        dispatched: () => {
          if (ticket.verified && this.sent.get(live) === ticket) ticket.sent = true;
        },
      },
      receipt: mark.receipt,
      source: prepared,
      sent: false,
      verified: false,
    };
    this.sent.set(live, ticket);
    return ticket.permit;
  }
  async finish(live: Run, permit: ModelPermit, events: EventInput[], project: (next: Run) => void) {
    const source = this.checkpoints.sourceOf(live),
      ticket = this.sent.get(live);
    if (
      !source ||
      !ticket?.sent ||
      ticket.permit !== permit ||
      ticket.receipt !== source.mark ||
      source.scope !== runCheckpointScope(live) ||
      ticket.source.turn !== source.turn ||
      source.phase !== 'model' ||
      (source !== ticket.source && inputOf(source.saved) !== inputOf(ticket.source.saved))
    )
      throw this.checkpoints.detached(live);
    this.sent.delete(live);
    // Append the answer to the committed conversation, not a shared, potentially mutated array.
    const next = JSON.parse(source.saved) as Run;
    project(next);
    if (
      next.checkpoint.turn !== source.turn + 1 ||
      next.checkpoint.marks?.at(-1)?.receipt !== ticket.receipt
    )
      throw this.checkpoints.detached(live);
    const proof = await this.checkpoints.model(live, next, source, events);
    if (!proof()) throw this.checkpoints.detached(live);
  }
}
