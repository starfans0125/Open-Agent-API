import { ACTION_PREVIEW_BYTES } from '../core/limits.js';
import { record } from './shared.js';

type Report = Record<string, unknown>;
type Rejection =
  | 'detail_too_large'
  | 'invalid_permission_detail'
  | 'permission_evidence_missing'
  | 'permission_evidence_limit';
const fields = ['name', 'title', 'kind', 'locations', 'rawInput', 'content'] as const;
const MAX_CALLS = 128;
const unsafe = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/;

function callId(report: Report): string | undefined {
  const id = report.toolCallId;
  return typeof id === 'string' && id.length && id.length <= 160 && !unsafe.test(id)
    ? id
    : undefined;
}

function merge(previous: Report | undefined, update: Report): Report {
  const merged = { ...previous };
  for (const key of fields) if (update[key] != null) merged[key] = update[key];
  return merged;
}

/** Match the escaped JSON-string budget of the existing operator action view. */
function fitsReview(value: unknown): boolean {
  try {
    return Buffer.byteLength(JSON.stringify(JSON.stringify(value))) <= ACTION_PREVIEW_BYTES;
  } catch {
    return false;
  }
}

type Snapshot = { report: Report; fingerprint: string } | 'detail_too_large';

export class AcpApprovalEvidence {
  private readonly active = new Map<string, Snapshot>();
  private atCapacity = false;

  observe(update: Report): void {
    const id = callId(update);
    if (!id) return;
    if (update.status === 'completed' || update.status === 'failed') {
      this.active.delete(id);
      return;
    }
    const prior = this.active.get(id);
    if (prior === 'detail_too_large') return;
    if (!prior && this.active.size >= MAX_CALLS) {
      this.atCapacity = true;
      return;
    }
    const report = merge(prior?.report, update);
    if (!fitsReview(report)) {
      this.active.set(id, 'detail_too_large');
      return;
    }
    const fingerprint = JSON.stringify(report);
    if (prior?.fingerprint !== fingerprint) this.active.set(id, { report, fingerprint });
  }

  prepare(request: Report): { id: string; report: Report } | { reason: Rejection } {
    const id = callId(request);
    if (!id) return { reason: 'invalid_permission_detail' };
    const prior = this.active.get(id);
    if (prior === 'detail_too_large') return { reason: prior };
    if (!prior && (this.atCapacity || this.active.size >= MAX_CALLS))
      return { reason: 'permission_evidence_limit' };
    return { id, report: merge(prior?.report, request) };
  }

  watch(id: string, report: Report): () => boolean {
    const observed = { report, fingerprint: JSON.stringify(report) };
    this.active.set(id, observed);
    return () => this.active.get(id) === observed;
  }

  invalidate(id: string): void {
    this.active.delete(id);
  }
}

export function acpApprovalDetail(
  id: string,
  report: Report,
  choices: Report[],
  adapter: string,
  preset: string | undefined,
  fallbackTitle: string,
): { detail: Report } | { reason: Rejection } {
  for (const key of ['title', 'kind', 'name'] as const)
    if (report[key] !== undefined && typeof report[key] !== 'string')
      return { reason: 'invalid_permission_detail' };
  if (report.locations !== undefined && !Array.isArray(report.locations))
    return { reason: 'invalid_permission_detail' };
  if (report.content !== undefined && !Array.isArray(report.content))
    return { reason: 'invalid_permission_detail' };
  // Do not allocate another large array just to discover it cannot be shown.
  if (!fitsReview(report)) return { reason: 'detail_too_large' };
  const locations: string[] = [];
  const lines: { index: number; line: number }[] = [];
  for (const item of report.locations ?? []) {
    const { path, line } = record(item);
    if (typeof path !== 'string' || !path.length || unsafe.test(path))
      return { reason: 'invalid_permission_detail' };
    if (line != null) {
      if (typeof line !== 'number' || !Number.isInteger(line) || line < 1 || line > 0xffffffff)
        return { reason: 'invalid_permission_detail' };
      lines.push({ index: locations.length, line });
    }
    locations.push(path);
  }
  if (
    !report.title &&
    !report.name &&
    report.rawInput === undefined &&
    !locations.length &&
    !(report.content as unknown[] | undefined)?.length
  )
    return { reason: 'permission_evidence_missing' };
  const options = choices.filter(
    (option) => option.kind === 'allow_once' || option.kind === 'reject_once',
  );
  if (options.some((o) => typeof o.name !== 'string' || !o.name.trim()))
    return { reason: 'invalid_permission_detail' };
  const detail = {
    native: 'acp',
    adapter,
    ...(preset ? { preset } : {}),
    tool_call_id: id,
    title: report.title || fallbackTitle,
    ...(report.name === undefined ? {} : { name: report.name }),
    kind: report.kind ?? null,
    input: report.rawInput ?? null,
    locations,
    ...(report.locations === undefined ? { locations_reported: false } : {}),
    ...(lines.length ? { location_lines: lines } : {}),
    ...(report.content === undefined ? {} : { content: report.content }),
    options: options.map(({ kind, name }) => ({ kind, name })),
  };
  return fitsReview(detail) ? { detail } : { reason: 'detail_too_large' };
}
