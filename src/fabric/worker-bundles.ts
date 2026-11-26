import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentBundle } from '../core/contracts.js';
import { checkAbort, Fault, readBounded, writePrivate } from '../core/util.js';
import { installBundle } from '../lang/bundle.js';

export const WORKER_WARM_BUNDLES = 128;
export const WORKER_WARM_BUNDLE_BYTES = 16 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 12 * 1024 * 1024;
const DIGEST = /^[a-f0-9]{64}$/;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export type InstalledBundle = Pick<AgentBundle, 'digest' | 'agent'> & {
  files: Pick<AgentBundle['files'][number], 'path' | 'sha256'>[];
};
type Entry = { manifest: InstalledBundle; bytes: number; sealed: boolean };

/** Keep parsed manifests hot. Before eviction, preserve trust in private runtime scratch. */
export class WorkerBundles {
  private readonly hot = new Map<string, Entry>();
  private readonly installing = new Map<string, Promise<void>>();
  private readonly reading = new Map<string, Promise<Entry | undefined>>();
  private key?: Buffer;
  private directory?: Promise<string>;
  private serialized = Promise.resolve();
  private closing?: Promise<void>;
  private bytes = 0;

  constructor(
    private readonly bundleRoot: string,
    private readonly capacity = WORKER_WARM_BUNDLES,
    private readonly byteBudget = WORKER_WARM_BUNDLE_BYTES,
  ) {}

  warm(): string[] {
    // Report membership, not recency. Merely using a digest must not churn advertisements.
    return [...this.hot.keys()].sort();
  }

  cached(digest: string): InstalledBundle | undefined {
    if (this.closing) return undefined;
    const entry = this.hot.get(digest);
    if (!entry) return undefined;
    this.hot.delete(digest);
    this.hot.set(digest, entry);
    return entry.manifest;
  }

  async load(digest: string): Promise<InstalledBundle | undefined> {
    // An admitted dispatch can read cold data without having to evict another entry first.
    return (await this.read(digest))?.manifest;
  }

  async install(raw: AgentBundle, signal?: AbortSignal): Promise<void> {
    if (signal) checkAbort(signal);
    if (this.closing) throw new Fault('shutting_down', 'Worker is shutting down.', 503);
    const digest = raw?.digest;
    if (!DIGEST.test(digest ?? '')) throw new Fault('bundle_integrity', 'Invalid bundle digest.');
    if (this.cached(digest)) return;
    let pending = this.installing.get(digest);
    if (!pending) {
      pending = this.prepare(digest, raw).finally(() => this.installing.delete(digest));
      this.installing.set(digest, pending);
    }
    await pending;
    if (signal) checkAbort(signal);
  }

  private async prepare(digest: string, raw: AgentBundle): Promise<void> {
    const cold = await this.read(digest);
    if (cold) return this.admit(cold);
    const bundle = await installBundle(this.bundleRoot, raw);
    const manifest: InstalledBundle = {
      digest: bundle.digest,
      agent: bundle.agent,
      files: bundle.files.map(({ path, sha256 }) => ({ path, sha256 })),
    };
    await this.admit({
      manifest,
      bytes: Buffer.byteLength(JSON.stringify(manifest)),
      sealed: false,
    });
  }

  private admit(entry: Entry): Promise<void> {
    const publish = this.serialized.then(async () => {
      if (entry.bytes > this.byteBudget) return this.spill(entry);
      while (this.hot.size >= this.capacity || this.bytes + entry.bytes > this.byteBudget) {
        const victim = this.hot.values().next().value!;
        // A failed spill leaves the installed copy live and the new install unacknowledged.
        await this.spill(victim);
        this.hot.delete(victim.manifest.digest);
        this.bytes -= victim.bytes;
      }
      this.hot.set(entry.manifest.digest, entry);
      this.bytes += entry.bytes;
    });
    this.serialized = publish.catch(() => {});
    return publish;
  }

  private scratch(): Promise<string> {
    if (!this.directory) {
      this.directory = mkdtemp(path.join(os.tmpdir(), 'oaa-worker-manifests-')).catch((error) => {
        this.directory = undefined;
        throw error;
      });
    }
    return this.directory;
  }

  private async spill(entry: Entry): Promise<void> {
    if (entry.sealed) return;
    const dir = await this.scratch();
    const digest = entry.manifest.digest;
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', (this.key ??= randomBytes(32)), nonce);
    cipher.setAAD(Buffer.from(digest));
    const ciphertext = [cipher.update(JSON.stringify(entry.manifest), 'utf8'), cipher.final()];
    const stage = `${digest}.part`;
    try {
      await writePrivate(
        dir,
        stage,
        Buffer.concat([nonce, cipher.getAuthTag(), ...ciphertext]),
        true,
      );
      await rename(path.join(dir, stage), path.join(dir, digest));
      entry.sealed = true;
    } catch (error) {
      await rm(path.join(dir, stage), { force: true }).catch(() => {});
      throw error;
    }
  }

  private async read(digest: string): Promise<Entry | undefined> {
    const directory = this.directory;
    if (this.closing || !DIGEST.test(digest) || !directory) return undefined;
    let pending = this.reading.get(digest);
    if (!pending) {
      pending = directory
        .then((dir) => this.open(dir, digest))
        .finally(() => this.reading.delete(digest));
      this.reading.set(digest, pending);
    }
    return pending;
  }

  private async open(dir: string, digest: string): Promise<Entry | undefined> {
    const key = this.key;
    if (!key) return undefined;
    try {
      const data = await readBounded(dir, digest, MAX_MANIFEST_BYTES + NONCE_BYTES + TAG_BYTES);
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, NONCE_BYTES));
      decipher.setAAD(Buffer.from(digest));
      decipher.setAuthTag(data.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
      const body = Buffer.concat([
        decipher.update(data.subarray(NONCE_BYTES + TAG_BYTES)),
        decipher.final(),
      ]);
      return {
        manifest: JSON.parse(body.toString('utf8')) as InstalledBundle,
        bytes: body.length,
        sealed: true,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Fault('bundle_integrity', 'The installed bundle manifest could not be verified.');
    }
  }

  close(): Promise<void> {
    return (this.closing ??= this.cleanup().finally(() => (this.closing = undefined)));
  }

  private async cleanup(): Promise<void> {
    await Promise.allSettled([...this.installing.values(), ...this.reading.values()]);
    this.hot.clear();
    this.bytes = 0;
    this.key?.fill(0);
    this.key = undefined;
    const dir = await this.directory?.catch(() => undefined);
    this.directory = undefined;
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
