import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { WorkerConfig } from '../config/config.js';
import { AbortableWait } from '../core/abortable-wait.js';
import type { FilePayload, WorkContext } from '../core/contracts.js';
import { abortError, checkAbort, Fault, relativeName, sha, writePrivate } from '../core/util.js';
import {
  matchesWorkspaceFiles,
  missing,
  verifiedWorkspaceFileStamp,
  workspaceFileStamp,
} from './workspace-file.js';

type Phase = {
  fingerprint: string;
  stage?: () => Promise<string>;
  users: number;
  state: 'queued' | 'staging' | 'settled';
  result: PromiseWithResolvers<string>;
  ready: AbortableWait<string>;
};
type Lane = { phases: Phase[]; idle: PromiseWithResolvers<void> };
type Prepared = { fingerprint: string; stamps: Map<string, string> };
const PREPARED_SESSIONS = 256;
const PREPARED_FILES = 4096;

/** Same manifests can use one session directory concurrently. A change waits for its old users. */
export class SessionWorkspaces {
  private readonly lanes = new Map<string, Lane>();
  private readonly prepared = new Map<string, Prepared>();
  private preparedFiles = 0;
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
    const previous = this.prepared.get(session);
    const warm = previous?.fingerprint === fingerprint ? previous : undefined;
    // A different manifest may change aliases even if its staging eventually fails.
    if (!warm) this.forget(session);
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (warm && (await matchesWorkspaceFiles(root, warm.stamps))) {
      this.remember(session, warm);
      return root;
    }
    const stamps = new Map<string, string>();
    for (const [name, file] of files) {
      const stamp = warm
        ? await this.revalidate(root, name, file, warm.stamps.get(name))
        : await this.materialize(root, name, file, !file.workspacePath);
      if (files.size <= PREPARED_FILES) stamps.set(name, stamp);
    }
    if (files.size <= PREPARED_FILES) this.remember(session, { fingerprint, stamps });
    return root;
  }

  private async revalidate(
    root: string,
    name: string,
    file: FilePayload,
    previous?: string,
  ): Promise<string> {
    const observed = await workspaceFileStamp(root, name);
    if (observed !== undefined) {
      if (observed === previous) return observed;
      try {
        return await verifiedWorkspaceFileStamp(root, name, file.sha256);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    // Repair an absent path only. A concurrent replacement must pass verification, not be erased.
    return this.materialize(root, name, file, true);
  }

  private async materialize(
    root: string,
    name: string,
    file: FilePayload,
    exclusive: boolean,
  ): Promise<string> {
    const data = Buffer.from(file.content, 'base64');
    if (sha(data) !== file.sha256) throw new Fault('file_integrity', 'Input file digest mismatch.');
    try {
      await this.write(root, name, data, exclusive);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    // Read back materialized bytes once. A pathname stat alone cannot prove a completed write.
    return verifiedWorkspaceFileStamp(root, name, file.sha256);
  }

  private forget(session: string): void {
    this.preparedFiles -= this.prepared.get(session)?.stamps.size ?? 0;
    this.prepared.delete(session);
  }

  private remember(session: string, prepared: Prepared): void {
    this.forget(session);
    this.prepared.set(session, prepared);
    this.preparedFiles += prepared.stamps.size;
    while (this.prepared.size > PREPARED_SESSIONS || this.preparedFiles > PREPARED_FILES)
      this.forget(this.prepared.keys().next().value!);
  }

  close(): Promise<void> {
    return (this.closing ??= this.drain());
  }

  private async drain(): Promise<void> {
    await Promise.all([...this.lanes.values()].map((lane) => lane.idle.promise));
    this.prepared.clear();
    this.preparedFiles = 0;
  }
}
