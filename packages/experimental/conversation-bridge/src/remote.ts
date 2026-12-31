/** Wire protocol between the two bridges. The desktop always initiates. */

import { isAbsolute } from 'node:path';
import type {
  Attachment, Audience, BridgeMessage, Device, MessageChannel, MessageKind, TurnRecord,
} from './router.ts';
import { isGuest, MESSAGE_CHANNELS } from './router.ts';
import type { ModelStatus } from './model.ts';
import { fileBlob, isPixels, MAX_HANDOVER_FILES, storeFile, type FileEntry } from './files.ts';
import { isRecord, isTurn } from './store.ts';

/** Bumped when the two bridges can no longer understand each other. */
export const PROTOCOL = 4;

export interface WireMessage {
  readonly id: string;
  readonly conversation_id: string;
  readonly sender: Device | 'human';
  readonly kind: MessageKind;
  readonly text: string;
  readonly raw_text?: string;
  readonly created_at?: string;
  readonly audience?: Audience;
  readonly channel?: MessageChannel;
  readonly mime?: string;
  readonly data_base64?: string;
  /** What a recording says. */
  readonly heard?: string;
  readonly reply_to?: string;
  readonly needs_you?: boolean;
  /** Files the laptop agent hands over with its answer; read it with {@link handoverFrom}. */
  readonly files?: unknown;
}

export interface Handover {
  /** The laptop's folder for this chat. */
  readonly folder: string;
  readonly items: readonly Attachment[];
}

const FILE_TYPES: ReadonlySet<unknown> = new Set(['text', 'markdown', 'image', 'pdf', 'other']);
const ENTRIES: ReadonlySet<unknown> = new Set(['calendar', 'contact']);

/** Files that came with a message, or nothing if any part of it is not what it should be. */
export function handoverFrom(wire: WireMessage): Handover | undefined {
  const { files } = wire;
  // The id becomes a folder name here.
  if (!isRecord(files) || typeof files.folder !== 'string' || !Array.isArray(files.items) || !/^[\w-][\w.-]*$/.test(wire.id)) return undefined;
  const items = files.items.flatMap((item: unknown) => isRecord(item) && typeof item.name === 'string' && item.name !== ''
    && !isAbsolute(item.name) && !item.name.split(/[\\/]/).includes('..') && Number.isSafeInteger(item.size) && FILE_TYPES.has(item.type)
    ? [{ name: item.name, size: item.size, type: item.type, ...(ENTRIES.has(item.opens) ? { opens: item.opens } : {}), ...(isPixels(item.width) && isPixels(item.height) ? { width: item.width, height: item.height } : {}) } as Attachment] : []);
  return items.length === 0 || items.length !== files.items.length || items.length > MAX_HANDOVER_FILES ? undefined : { folder: files.folder, items };
}

export interface TurnDelivery {
  readonly conversation: { readonly id: string; readonly title: string; readonly sessionId: string };
  readonly message: WireMessage;
  /** Shared history the peer has not seen, oldest first. */
  readonly context: readonly WireMessage[];
  readonly mode: TurnRecord['mode'];
  readonly origin: TurnRecord['origin'];
  /** Names of files uploaded for this message just before it. */
  readonly files?: readonly string[];
  /** The same for messages in the context, by their ids. */
  readonly context_files?: Readonly<Record<string, readonly string[]>>;
}

export interface SyncRequest {
  readonly ack_messages: readonly string[];
  readonly ack_turns: readonly { readonly conversation_id: string; readonly message_id: string }[];
}

export interface WireTurn {
  readonly conversation_id: string;
  readonly turn: TurnRecord;
}

/** What the owner's proof for an "allow" has to cover. Neither device changes a character of it. */
export interface OwnerRequest {
  readonly request: string;
  readonly text: string;
}

const MAX_OWNER_CHARS = 100_000;

export const isOwnerRequest = (value: unknown): value is OwnerRequest => isRecord(value)
  && typeof value.request === 'string' && value.request.length <= MAX_OWNER_CHARS && typeof value.text === 'string' && value.text.length <= MAX_OWNER_CHARS;

/** A permission request of the laptop agent, for the person in the chat. */
export interface WireApproval {
  readonly conversation_id: string;
  readonly id: string;
  readonly tool: string;
  readonly reason: string;
  readonly command: string;
  readonly asked_at: string;
  readonly owner?: OwnerRequest;
}

/** The well-formed ones, at a length that still fits a chat. */
export function approvalsFrom(value: unknown): WireApproval[] {
  if (!Array.isArray(value)) return [];
  const text = (item: Record<string, unknown>, key: string, limit: number): string => typeof item[key] === 'string' ? item[key].slice(0, limit) : '';
  return value.slice(0, 50).flatMap((item: unknown) => isRecord(item) && typeof item.conversation_id === 'string' && typeof item.id === 'string' && /^[\w-]{1,100}$/.test(item.id)
    ? [{ conversation_id: item.conversation_id, id: item.id, tool: text(item, 'tool', 200), reason: text(item, 'reason', 2_000), command: text(item, 'command', 20_000), asked_at: text(item, 'asked_at', 40),
      // Too long or malformed, it still shows that a proof is needed. The laptop then refuses every one.
      ...(item.owner === undefined ? {} : { owner: isOwnerRequest(item.owner) ? { request: item.owner.request, text: item.owner.text } : { request: '', text: '' } }) }] : []);
}

/** An agent that cannot go on in its browser without a person, while nobody looks at it. Told by the harness's shared browser. */
export interface BrowserWait {
  readonly session: string;
  /** The conversation that a helper's one belongs to. */
  readonly parent?: string;
  /** What the person has to do, in the agent's words. */
  readonly reason: string;
  /** Since when, in milliseconds. */
  readonly since: number;
}

export const browserWaitsFrom = (value: unknown): readonly BrowserWait[] => (Array.isArray(value) ? value : []).slice(0, 20)
  .filter((one): one is BrowserWait => isRecord(one) && typeof one.session === 'string' && one.session.length <= 128
    && (one.parent === undefined || typeof one.parent === 'string') && typeof one.reason === 'string' && typeof one.since === 'number')
  .map(({ session, parent, reason, since }) => ({ session, ...(parent === undefined ? {} : { parent }), reason: reason.slice(0, 300), since }));

export interface SyncResponse {
  readonly protocol: number;
  readonly model: ModelStatus;
  readonly messages: readonly WireMessage[];
  /** Every open turn, plus finished turns the desktop has not acknowledged. */
  readonly turns: readonly WireTurn[];
  /** What the laptop agent waits for the person to allow. */
  readonly approvals?: readonly WireApproval[];
  /** Where its browser waits for a person. */
  readonly browser?: readonly BrowserWait[];
}

export function toWire(message: BridgeMessage): WireMessage {
  const { sender } = message;
  if (isGuest(sender)) throw new Error('a chat with a guest stays on this computer');
  return {
    id: message.id,
    conversation_id: message.conversationId,
    sender,
    kind: message.kind,
    text: message.text,
    raw_text: message.rawText,
    created_at: message.createdAt,
    audience: message.audience,
    ...(message.channel === undefined ? {} : { channel: message.channel }),
    ...(message.mime === undefined ? {} : { mime: message.mime }),
    // Whoever has the words needs no recording.
    ...(message.heard !== undefined ? { heard: message.heard } : message.dataBase64 === undefined ? {} : { data_base64: message.dataBase64 }),
    ...(message.replyTo === undefined ? {} : { reply_to: message.replyTo }),
    ...(message.needsYou === true ? { needs_you: true } : {}),
  };
}

const KINDS: ReadonlySet<string> = new Set<MessageKind>(['text', 'image', 'audio', 'status']);

export function isWireMessage(value: unknown): value is WireMessage {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.conversation_id === 'string'
    && typeof value.text === 'string'
    && typeof value.kind === 'string' && KINDS.has(value.kind)
    && (value.sender === 'desktop' || value.sender === 'laptop' || value.sender === 'human')
    && (value.audience === undefined || ['both', 'human', 'desktop', 'laptop'].includes(value.audience as string))
    && (value.heard === undefined || typeof value.heard === 'string')
    && (value.channel === undefined || (MESSAGE_CHANNELS as readonly unknown[]).includes(value.channel));
}

export function isTurnDelivery(value: unknown): value is TurnDelivery {
  return isRecord(value)
    && isRecord(value.conversation)
    && typeof value.conversation.id === 'string' && /^[A-Za-z0-9._-]+$/.test(value.conversation.id)
    && typeof value.conversation.sessionId === 'string' && /^[A-Za-z0-9._-]+$/.test(value.conversation.sessionId)
    && typeof value.conversation.title === 'string'
    && isWireMessage(value.message)
    && Array.isArray(value.context) && value.context.every(isWireMessage)
    && (value.mode === 'turn' || value.mode === 'steer')
    && (value.origin === 'human' || value.origin === 'desktop')
    && (value.files === undefined || (Array.isArray(value.files) && value.files.every(name => typeof name === 'string')));
}

function isSyncResponse(value: unknown): value is SyncResponse {
  return isRecord(value)
    && typeof value.protocol === 'number'
    && isRecord(value.model)
    && Array.isArray(value.messages) && value.messages.every(isWireMessage)
    && Array.isArray(value.turns)
    && value.turns.every(item => isRecord(item) && typeof item.conversation_id === 'string' && isTurn(item.turn));
}

/** The peer answered, but refused the request. Retrying the same request will not help. */
export class PeerRejectedError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** HTTP client for the laptop bridge. Every call is bounded so a dead link cannot hang a turn. */
export class PeerClient {
  constructor(
    private readonly baseUrl: () => string | undefined,
    private readonly token: () => Promise<string>,
  ) {}

  /** Protocol version of a running peer. */
  async health(): Promise<number> {
    const value = await this.request('GET', '/v1/health', undefined, 4_000);
    return isRecord(value) && typeof value.protocol === 'number' ? value.protocol : 1;
  }

  async sync(request: SyncRequest): Promise<SyncResponse> {
    const value = await this.request('POST', '/v1/sync', request, 15_000);
    if (!isSyncResponse(value)) throw new Error('the laptop bridge returned an invalid sync response');
    return value;
  }

  async deliver(delivery: TurnDelivery): Promise<void> {
    await this.request('POST', '/v1/turns', delivery, 45_000);
  }

  /** Context for a turn that is already running. */
  async inform(conversationId: string, messages: readonly BridgeMessage[]): Promise<void> {
    await this.request('POST', '/v1/context', { conversation_id: conversationId, messages: messages.map(toWire) }, 15_000);
  }

  async answerApproval(conversationId: string, id: string, allow: boolean, proof?: unknown): Promise<void> {
    await this.request('POST', '/v1/approvals', { conversation_id: conversationId, id, allow, proof }, 15_000);
  }

  async interrupt(conversationId: string): Promise<void> {
    await this.request('POST', '/v1/interrupt', { conversation_id: conversationId }, 15_000);
  }

  /** Copy one file into the chat's folder on the laptop, replacing an earlier copy. `instead` names a folder there that goes first. */
  async upload(conversationId: string, file: FileEntry, instead?: string): Promise<void> {
    const query = new URLSearchParams({ conversation: conversationId, name: file.name, ...(instead === undefined ? {} : { instead }) });
    await this.send('PUT', `/v1/files?${query.toString()}`, await fileBlob(file.path), 'application/octet-stream', 300_000);
  }

  /** List the files behind one laptop path. */
  async list(path: string): Promise<FileEntry[]> {
    const value = await this.request('GET', `/v1/files?${new URLSearchParams({ path }).toString()}`, undefined, 30_000);
    const files = isRecord(value) && Array.isArray(value.files) ? value.files : [];
    return files.filter((file): file is FileEntry => isRecord(file)
      && typeof file.path === 'string' && typeof file.name === 'string' && typeof file.size === 'number');
  }

  /** Copy one laptop file here. */
  async download(path: string, target: string): Promise<void> {
    const response = await this.open('GET', `/v1/file?${new URLSearchParams({ path }).toString()}`, undefined, undefined, 300_000);
    if (!response.ok || response.body === null) throw new Error(`the laptop could not send ${path} (${response.status})`);
    await storeFile(response.body, target);
  }

  /** Remove the peer's half of a deleted chat. */
  async forget(conversationId: string): Promise<void> {
    await this.request('POST', '/v1/forget', { conversation_id: conversationId }, 30_000);
  }

  /** Load the model in the background. */
  async prepare(): Promise<void> {
    await this.request('POST', '/v1/prepare', {}, 10_000);
  }

  /** Stop all work and unload the model. */
  async release(): Promise<void> {
    await this.request('POST', '/v1/release', {}, 180_000);
  }

  private async request(method: string, path: string, body: unknown, timeoutMs: number): Promise<unknown> {
    return body === undefined
      ? await this.send(method, path, undefined, undefined, timeoutMs)
      : await this.send(method, path, JSON.stringify(body), 'application/json', timeoutMs);
  }

  private async open(method: string, path: string, body: string | Blob | undefined, type: string | undefined, timeoutMs: number): Promise<Response> {
    const base = this.baseUrl();
    if (base === undefined) throw new Error('the laptop is not connected');
    const token = await this.token();
    return await fetch(`${base}${path}`, {
      method,
      headers: { ...(token === '' ? {} : { 'X-Agent-Token': token }), ...(type === undefined ? {} : { 'Content-Type': type }) },
      ...(body === undefined ? {} : { body }),
      // The laptop may not send this request, and the token with it, to another address.
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  private async send(method: string, path: string, body: string | Blob | undefined, type: string | undefined, timeoutMs: number): Promise<unknown> {
    const response = await this.open(method, path, body, type, timeoutMs);
    const raw = await response.text();
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      value = undefined;
    }
    if (response.ok) return value;
    const reason = isRecord(value) && typeof value.error === 'string' ? value.error : raw.slice(0, 300);
    const message = `the laptop bridge answered ${response.status}: ${reason}`;
    // A server-side failure may pass; a client-side refusal will not.
    if (response.status >= 400 && response.status < 500) throw new PeerRejectedError(response.status, message);
    throw new Error(message);
  }
}
