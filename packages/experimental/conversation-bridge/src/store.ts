import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isGuest, MESSAGE_CHANNELS, TURN_STATES, type BridgeMessage, type RouterState, type TurnRecord } from './router.ts';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isDevice = (value: unknown): boolean => value === 'desktop' || value === 'laptop';

function isMessage(value: unknown): value is BridgeMessage {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string'
    && typeof value.sequence === 'number' && Number.isSafeInteger(value.sequence)
    && typeof value.conversationId === 'string'
    && (value.sender === 'human' || isDevice(value.sender) || isGuest(value.sender))
    && typeof value.kind === 'string'
    && typeof value.text === 'string'
    && typeof value.rawText === 'string'
    && typeof value.createdAt === 'string'
    && (value.audience === 'both' || value.audience === 'human' || isDevice(value.audience) || isGuest(value.audience))
    && (value.channel === undefined
      || (typeof value.channel === 'string' && (MESSAGE_CHANNELS as readonly string[]).includes(value.channel)));
}

export function isTurn(value: unknown): value is TurnRecord {
  if (!isRecord(value)) return false;
  return typeof value.messageId === 'string'
    && isDevice(value.device)
    && (value.origin === 'human' || isDevice(value.origin))
    && typeof value.state === 'string' && (TURN_STATES as readonly string[]).includes(value.state)
    && (value.mode === 'turn' || value.mode === 'steer')
    && typeof value.notify === 'boolean'
    && typeof value.notified === 'boolean'
    && typeof value.queuedAt === 'string';
}

function isState(value: unknown): value is Omit<RouterState, 'turns'> & Partial<Pick<RouterState, 'turns'>> {
  if (!isRecord(value) || !Array.isArray(value.messages) || !value.messages.every(isMessage)) return false;
  if (!isRecord(value.pending) || !isRecord(value.responded)) return false;
  // States written before the turn ledger existed have no `turns`.
  if (value.turns !== undefined && !(Array.isArray(value.turns) && value.turns.every(isTurn))) return false;
  for (const device of ['desktop', 'laptop'] as const) {
    if (!Array.isArray(value.pending[device]) || !value.pending[device].every(isMessage)) return false;
    if (!Array.isArray(value.responded[device]) || !value.responded[device].every(id => typeof id === 'string')) return false;
  }
  return true;
}

export async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')) as unknown;
  } catch (error: unknown) {
    if (isRecord(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Rename a file, riding out short-lived Windows sharing violations. */
export async function moveFile(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error: unknown) {
      const code = isRecord(error) ? error.code : undefined;
      if (attempt >= 6 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error;
      await new Promise<void>(resolve => { setTimeout(resolve, attempt * 40); });
    }
  }
}

/**
 * A JSON file with one writer. It is replaced as a whole, bursts of changes
 * collapse into one write of the newest state, and a failed write is still owed.
 */
export class JsonFile<State extends object> {
  private dirty: State | undefined;
  private running: Promise<void> | undefined;
  private closed = false;

  constructor(readonly filePath: string) {}

  /** Schedule a state; a live one is serialized when the write starts. */
  save(state: State): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.dirty = state;
    this.running ??= this.drain();
    return this.running;
  }

  /** Resolve once everything saved so far is on disk, trying again what failed before. */
  async flush(): Promise<void> {
    while (this.running !== undefined || this.dirty !== undefined) await (this.running ?? this.save(this.dirty!));
  }

  /** Save what is owed, and nothing after that: a deleted chat must not get its file back. */
  async close(): Promise<void> {
    await this.flush();
    this.closed = true;
  }

  private async drain(): Promise<void> {
    await Promise.resolve();
    try {
      while (this.dirty !== undefined) {
        const state = this.dirty;
        this.dirty = undefined;
        try {
          await this.write(JSON.stringify(state, null, 2));
        } catch (error: unknown) {
          this.dirty ??= state;
          throw error;
        }
      }
    } finally {
      // In the same step as the last look, or a change that comes now would count on a writer that has left.
      this.running = undefined;
    }
  }

  private async write(body: string): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    await writeFile(temporary, body, 'utf8');
    await moveFile(temporary, this.filePath);
  }
}

/** Persists one conversation. */
export class JsonRouterStore extends JsonFile<RouterState> {
  async load(): Promise<Partial<RouterState> | undefined> {
    const value = await readJson(this.filePath);
    if (value === undefined) return undefined;
    // Until 2026-12-28 a chat could also hold commands to run, without a proof of who had approved them.
    if (isRecord(value) && Array.isArray(value.messages)) value.messages = value.messages.filter(item => !isRecord(item) || item.channel !== 'command');
    if (!isState(value)) throw new Error(`invalid conversation bridge state: ${this.filePath}`);
    return value;
  }
}
