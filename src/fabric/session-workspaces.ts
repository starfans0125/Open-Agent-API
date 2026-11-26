import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { WorkerConfig } from '../config/config.js';
import { AbortableWait } from '../core/abortable-wait.js';
import type { FilePayload, WorkContext } from '../core/contracts.js';
import {
  abortError,
  checkAbort,
  Fault,
  readBounded,
  relativeName,
  sha,
  writePrivate,
} from '../core/util.js';

type Phase = {
  fingerprint: string;
  stage?: () => Promise<string>;
  users: number;
  state: 'queued' | 'staging' | 'settled';
  result: PromiseWithResolvers<string>;
  ready: AbortableWait<string>;
};
type Lane = { phases: Phase[]; idle: PromiseWithResolvers<void> };

/** Same manifests can use one session directory concurrently. A change waits for its old users. */
export class SessionWorkspaces {
  private readonly lanes = new Map<string, Lane>();
  private readonly prepared = new Map<string, string>();
  private closing?: Promise<void>;

  constructor(
    private readonly config: Pick<WorkerConfig, 'dataDir' | 'nodeId' | 'owner'>,
    private readonly write = writePrivate,
  ) {}

  async use<T>(context: WorkContext, signal: AbortSignal, run: (root: string) => Promise<T>) {
    checkAbort(signal);
    if (this.closing) throw new Fault('shutting_down', 'Worker is shutting down.', 503);
    const session = context.sessionId;
    if (
      typeof session !== 'string' ||
      !/^[A-Za-z0-9_-]+$/.test(session) ||
      context.owner !== this.config.owner
    )
      throw new Fault('invalid_context', 'Worker ownership or session does not match.', 403);
    const files = this.select(context.files);
    const fingerprint = sha(
      JSON.stringify(
        [...files]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([name, f]) => [name, f.id, f.sha256]),
      ),
    );
    let lane = this.lanes.get(session);
    if (!lane) {
      lane = { phases: [], idle: Promise.withResolvers<void>() };
      this.lanes.set(session, lane);
    }
    let phase = lane.phases.at(-1);
    // Join only the last group; a new reader must not jump a different manifest already queued.
    if (!phase || phase.fingerprint !== fingerprint) {
      const result = Promise.withResolvers<string>();
      phase = {
        fingerprint,
        stage: () => this.stage(session, fingerprint, files),
        users: 0,
        state: 'queued',
        result,
        ready: new AbortableWait(result.promise),
      };
      lane.phases.push(phase);
    }
    phase.users++;
    this.advance(session, lane);
    try {
      const root = await phase.ready.wait(signal);
      checkAbort(signal);
      return await run(root);
    } finally {
      phase.users--;
      if (!phase.users && phase.state === 'queued') {
        lane.phases.splice(lane.phases.indexOf(phase), 1);
        phase.result.reject(abortError());
      }
      this.advance(session, lane);
    }
  }

  private advance(session: string, lane: Lane): void {
    while (lane.phases[0]?.state === 'settled' && !lane.phases[0].users) lane.phases.shift();
    const head = lane.phases[0];
    if (!head) {
      this.lanes.delete(session);
      lane.idle.resolve();
    } else if (head.state === 'queued') {
      head.state = 'staging';
      const stage = head.stage!;
      head.stage = undefined;
      const settled = () => {
        head.state = 'settled';
        this.advance(session, lane);
      };
      void stage().then(
        (root) => {
          head.result.resolve(root);
          settled();
        },
        (error) => {
          head.result.reject(error);
          settled();
        },
      );
    }
  }

  private select(files: FilePayload[]): Map<string, FilePayload> {
    // A later artifact at the same logical output path is the selected version, as on the wire.
    const selected = new Map(files.map((f) => [f.workspacePath ?? `inputs/${f.id}/${f.name}`, f]));
    for (const [name, file] of selected) {
      if (file.allowedNodes && !file.allowedNodes.includes(this.config.nodeId))
        throw new Fault('data_placement_denied', 'Input file cannot be sent to this node.', 403);
      if (
        typeof file.id !== 'string' ||
        !/^[A-Za-z0-9_-]+$/.test(file.id) ||
        (file.workspacePath !== undefined &&
          (typeof file.workspacePath !== 'string' || !file.workspacePath.startsWith('outputs/')))
      )
        throw new Fault('invalid_file', 'Invalid workspace file reference.');
      if (!file.workspacePath) relativeName(file.name);
      relativeName(name);
    }
    return selected;
  }

  private async stage(
    session: string,
    fingerprint: string,
    files: Map<string, FilePayload>,
  ): Promise<string> {
    const root = path.join(
      this.config.dataDir,
      'sessions',
      sha(this.config.owner).slice(0, 16),
      session,
    );
    if (this.prepared.get(session) === fingerprint && existsSync(root)) return root;
    // If staging fails partway, no prior fingerprint may stand in for the resulting directory.
    this.prepared.delete(session);
    await mkdir(root, { recursive: true, mode: 0o700 });
    for (const [name, file] of files) {
      const data = Buffer.from(file.content, 'base64');
      if (sha(data) !== file.sha256)
        throw new Fault('file_integrity', 'Input file digest mismatch.');
      try {
        await this.write(root, name, data, !file.workspacePath);
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== 'EEXIST' ||
          sha(await readBounded(root, name)) !== file.sha256
        )
          throw error;
      }
    }
    this.prepared.set(session, fingerprint);
    if (this.prepared.size > 256) this.prepared.delete(this.prepared.keys().next().value!);
    return root;
  }

  close(): Promise<void> {
    return (this.closing ??= this.drain());
  }

  private async drain(): Promise<void> {
    await Promise.all([...this.lanes.values()].map((lane) => lane.idle.promise));
    this.prepared.clear();
  }
}
