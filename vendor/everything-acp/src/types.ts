import type { ContentBlock, PermissionOption, RequestPermissionResponse, SessionNotification, StopReason, ToolCallUpdate } from '@agentclientprotocol/sdk';

export interface Message { role: 'user' | 'assistant'; content: string }
export interface SessionContext { id: string; cwd: string; signal: AbortSignal }
export interface PeerResult { id: string; peer: string; ok: boolean; text?: string; error?: string }
export interface PeerCall { id: string; peer: string; prompt: string }
export interface LinkTrace { taskId: string; chain: string[]; limit?: number }
export interface Turn {
  prompt: ContentBlock[];
  text: string;
  history: Message[];
  signal: AbortSignal;
  taskText?: string;
  peerResult?: PeerResult;
  trace?: LinkTrace;
  resultMode?: 'passthrough';
  delegate?(request: PeerCall): Promise<void>;
  emit(text: string): Promise<void>;
  update(update: SessionNotification['update']): Promise<void>;
  permission(toolCall: ToolCallUpdate, options?: PermissionOption[]): Promise<RequestPermissionResponse>;
}
export interface AdapterSession {
  run(turn: Turn): Promise<StopReason>;
  close(): Promise<void>;
}

export const PERMISSION_OPTIONS: PermissionOption[] = [
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow-session', name: 'Allow for this session', kind: 'allow_always' },
  { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
];

export class AdapterError extends Error {
  constructor(public readonly kind: string, message: string) { super(message); }
}

export function abortError(): Error { return new DOMException('Cancelled', 'AbortError'); }
export function throwIfAborted(signal: AbortSignal): void { if (signal.aborted) throw signal.reason ?? abortError(); }

export async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason ?? abortError());
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([operation, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

export function promptText(prompt: ContentBlock[]): string {
  return prompt.map(block => {
    if (block.type === 'text') return block.text;
    if (block.type === 'resource' && 'text' in block.resource) return block.resource.text;
    if (block.type === 'resource_link') return `[Resource: ${block.uri}]`;
    throw new AdapterError('unsupported_content', `This adapter cannot consume ${block.type} content. It was not sent.`);
  }).join('\n');
}

export function transcript(history: Message[], text: string): string {
  if (!history.length) return text;
  return `${history.map(m => `${m.role.toUpperCase()}:\n${m.content}`).join('\n\n')}\n\nUSER:\n${text}`;
}

export function getPath(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((v, key) => v && typeof v === 'object' &&
    !['__proto__', 'prototype', 'constructor'].includes(key) && Object.hasOwn(v, key) ? (v as Record<string, unknown>)[key] : undefined, value);
}

export async function delay(ms: number, signal: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason ?? abortError()); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}
