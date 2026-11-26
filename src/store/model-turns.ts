import type { ModelMark, Run } from '../core/contracts.js';
import type { Fault } from '../core/util.js';
import type { EventInput } from './output.js';
import {
  runCheckpointScope,
  type RunCheckpoints,
  type CheckpointSource,
} from './run-checkpoints.js';

export type ModelContextWitness = Readonly<{ bytes: number; digest: string }>;
export type ModelPermit = Readonly<{
  admittedContext: ModelContextWitness;
  verify: () => undefined;
  dispatched: () => void;
  rejectChangedRequest: () => void;
}>;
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
  private protectTerminalSource(live: Run, source: CheckpointSource) {
    if (this.checkpoints.sourceOf(live) !== source || runCheckpointScope(live) !== source.scope)
      throw this.checkpoints.detached(live);
    this.checkpoints.protectTerminal(
      live,
      'model',
      () =>
        this.checkpoints.sourceOf(live) === source &&
        runCheckpointScope(live) === source.scope &&
        source.matches(),
    );
  }
  private protectRejectedContext(live: Run, source: CheckpointSource) {
    this.protectTerminalSource(live, source);
    // Reject from the confirmed conversation, not from mutable input that just failed its check.
    const confirmed = (JSON.parse(source.saved) as Run).checkpoint;
    live.checkpoint.messages = confirmed.messages;
    if (confirmed.modelInstructions === undefined) delete live.checkpoint.modelInstructions;
    else live.checkpoint.modelInstructions = confirmed.modelInstructions;
  }
  async prepare(
    live: Run,
    mark: ModelMark,
    offeredTools: string[],
    limit: number,
    events: EventInput[],
    signal: AbortSignal,
    admit: () => ModelContextWitness,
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
    const guard = this.checkpoints.guard(live, signal);
    guard();
    let admittedContext: ModelContextWitness;
    try {
      admittedContext = Object.freeze(admit());
    } catch (error) {
      // No attempt was written: the terminal rejection must still belong to this exact source.
      this.protectRejectedContext(live, source);
      throw error;
    }
    const next = {
      ...live,
      checkpoint: {
        ...live.checkpoint,
        offeredTools,
        marks: [...(live.checkpoint.marks ?? []), mark].slice(-limit),
      },
    };
    const proof = await this.checkpoints.model(live, next, source, events, { guard, signal });
    guard();
    const prepared = this.checkpoints.sourceOf(live);
    if (!prepared || prepared.mark !== mark.receipt) throw this.checkpoints.detached(live);
    const ticket = {
      permit: {
        admittedContext,
        verify: (): undefined => {
          guard();
          if (ticket.verified || this.sent.get(live) !== ticket || !proof())
            throw this.checkpoints.detached(live);
          ticket.verified = true;
        },
        dispatched: () => {
          if (ticket.verified && this.sent.get(live) === ticket) ticket.sent = true;
        },
        rejectChangedRequest: () => {
          if (this.sent.get(live) !== ticket) throw this.checkpoints.detached(live);
          this.protectRejectedContext(live, prepared);
        },
      },
      receipt: mark.receipt,
      source: prepared,
      sent: false,
      verified: false,
    };
    this.sent.set(live, ticket);
    return Object.freeze(ticket.permit);
  }
  async finish(
    live: Run,
    permit: ModelPermit,
    events: EventInput[],
    project: (next: Run) => void | Fault,
  ): Promise<Fault | undefined> {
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
    const refusal = project(next);
    if (
      next.checkpoint.turn !== source.turn + 1 ||
      next.checkpoint.marks?.at(-1)?.receipt !== ticket.receipt
    )
      throw this.checkpoints.detached(live);
    if (refusal) {
      if (next.checkpoint.phase !== 'model' || next.checkpoint.pending?.length)
        throw this.checkpoints.detached(live);
      // The terminal writer commits accounting and the refusal together. There is no replayable tool checkpoint.
      this.protectTerminalSource(live, source);
      this.checkpoints.apply(live, { ...next, output: live.output });
      return refusal;
    }
    const proof = await this.checkpoints.model(live, next, source, events);
    if (!proof()) throw this.checkpoints.detached(live);
    return undefined;
  }
}
