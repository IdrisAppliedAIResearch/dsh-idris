/** Durable shared history plus the turn ledger for one group-chat conversation. */

export const DEVICES = ['desktop', 'laptop'] as const;
export type Device = (typeof DEVICES)[number];
/** Who a message is for. `human` is an agent writing to the person: no device owes it an answer. */
export type Audience = Device | 'both' | 'human';
export type MessageKind = 'text' | 'image' | 'audio' | 'status' | 'result' | 'command';
export const MESSAGE_CHANNELS = ['human', 'peer', 'settlement', 'internal', 'command'] as const;
export type MessageChannel = (typeof MESSAGE_CHANNELS)[number];
export type CommandTier = 'read' | 'user' | 'elevated' | 'destructive';

export interface CommandDetails {
  readonly command: string;
  readonly tier: CommandTier;
  readonly shell: 'powershell' | 'cmd';
  readonly timeout: number;
  readonly approval: 'pending' | 'approved' | 'denied';
}

export interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly error?: string;
}

export interface BridgeMessage {
  readonly id: string;
  readonly sequence: number;
  readonly conversationId: string;
  readonly sender: Device | 'human';
  readonly kind: MessageKind;
  readonly text: string;
  readonly rawText: string;
  readonly createdAt: string;
  readonly audience: Audience;
  /** Optional for backwards-compatible persisted records. Internal records are not public history. */
  readonly channel?: MessageChannel;
  readonly mime?: string;
  readonly dataBase64?: string;
  /** What a recording says, as far as the computer could hear it. */
  readonly heard?: string;
  readonly replyTo?: string;
  readonly status?: 'approval_pending' | 'pending' | 'approved' | 'denied' | 'completed' | 'failed' | 'received' | 'delivered';
  readonly command?: CommandDetails;
  readonly result?: CommandResult;
  readonly files?: SentFiles;
  /** Replies the person can tap, when the message is a question with fixed options. */
  readonly choices?: readonly string[];
}

/** Files that travel with a message: from the person, sent to the laptop, or handed over by an agent with its answer. */
export interface SentFiles {
  /** Absolute paths on the sending device, inside `kept`. */
  readonly sources: readonly string[];
  /** Names inside the receiving folder. */
  readonly names: readonly string[];
  /** Where they are on the receiving device, once they arrived. */
  readonly folder?: string;
  /** Holds an exact copy of everything that was sent, for the person to open. */
  readonly kept?: string;
  readonly items?: readonly Attachment[];
  /** The laptop's folder they come from, when the laptop agent handed them over. */
  readonly remote?: string;
  /** Folders of the desktop agent's own work that its message names, such as a program it has just built. */
  readonly projects?: readonly string[];
}

/** One file of a message, as the chat app shows it. */
export interface Attachment {
  /** Path inside the message's files, with forward slashes. */
  readonly name: string;
  readonly size: number;
  readonly type: 'text' | 'markdown' | 'image' | 'pdf' | 'other';
  /** Pixels of a picture, when its file says so, for a place of the right shape before it has loaded. */
  readonly width?: number;
  readonly height?: number;
}

/**
 * Lifecycle of one requested response turn.
 *
 * `queued` waits on the desktop for the peer link; `delivered` is durably held
 * by the laptop; `preparing` is waiting for a model; `working` is running.
 */
export const TURN_STATES = [
  'queued', 'delivered', 'preparing', 'working',
  'completed', 'failed', 'interrupted', 'cancelled', 'expired',
] as const;
export type TurnState = (typeof TURN_STATES)[number];
const OPEN_STATES: ReadonlySet<TurnState> = new Set(['queued', 'delivered', 'preparing', 'working']);

/** Detail of a turn that is waiting for a model rather than for its agent. */
export const PREPARING_MODEL = 'Getting the model ready.';

export const isOpen = (state: TurnState): boolean => OPEN_STATES.has(state);

export interface TurnProgress {
  readonly steps: number;
  readonly tool?: string;
  readonly lastActivityAt: string;
}

/** One device's obligation to answer one message. */
export interface TurnRecord {
  readonly messageId: string;
  readonly device: Device;
  /** Who asked for this turn. */
  readonly origin: Device | 'human';
  readonly state: TurnState;
  /** `steer` joins the turn already running; `turn` opens its own. */
  readonly mode: 'turn' | 'steer';
  /** Wake the desktop agent when this turn ends. */
  readonly notify: boolean;
  /** The interested party has been told about the terminal state. */
  readonly notified: boolean;
  readonly detail?: string;
  readonly queuedAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly settlementId?: string;
  /** Message that asked again after this turn did not work out. */
  readonly retriedAs?: string;
  /** For a turn the agent's harness started by itself: the message whose turn began that work. */
  readonly follows?: string;
  readonly progress?: TurnProgress;
}

export type TurnPatch = Partial<Omit<TurnRecord, 'messageId' | 'device'>>;

export interface RouterState {
  readonly messages: BridgeMessage[];
  /** Context each device has not been given yet. On the laptop, `desktop` is the outgoing queue. */
  readonly pending: Record<Device, BridgeMessage[]>;
  /** Legacy completion ids, still used to deduplicate approved commands. */
  readonly responded: Record<Device, string[]>;
  readonly turns: TurnRecord[];
}

export interface MessageInput {
  readonly id?: string;
  readonly conversationId: string;
  readonly sender: Device | 'human';
  readonly text: string;
  readonly rawText?: string;
  readonly kind?: MessageKind;
  readonly mime?: string;
  readonly dataBase64?: string;
  readonly heard?: string;
  readonly replyTo?: string;
  readonly createdAt?: string;
  readonly command?: CommandDetails;
  readonly status?: BridgeMessage['status'];
  readonly result?: CommandResult;
  readonly channel?: MessageChannel;
  readonly audience?: Audience;
  readonly files?: SentFiles;
  /** Replies the person can tap, when the message is a question with fixed options. */
  readonly choices?: readonly string[];
}

export interface RouterOptions {
  readonly state?: Partial<RouterState>;
  readonly onChange?: (state: RouterState) => void;
  readonly id?: () => string;
  readonly now?: () => string;
}

export interface ParsedAudience {
  readonly audience: Device | 'both';
  readonly text: string;
}

export const otherDevice = (device: Device): Device => device === 'desktop' ? 'laptop' : 'desktop';

/** Parse a leading device tag without treating tags elsewhere in prose as directives. */
export function parseAudience(text: string): ParsedAudience {
  const match = /^\s*@(laptop|desktop)\b[ \t]*[:,]?[ \t]*/i.exec(text);
  if (match === null) return { audience: 'both', text };
  const device = match[1];
  if (device === undefined) throw new Error('device tag could not be parsed');
  return {
    audience: device.toLowerCase() as Device,
    text: text.slice(match[0].length).trimStart(),
  };
}

/** Finished turns kept per conversation; older ones only matter as history. */
const MAX_FINISHED_TURNS = 200;

/**
 * Owns one conversation's records. It never talks to agents or the network, so
 * every state change is synchronous and durable before anything acts on it.
 */
export class ConversationRouter {
  private readonly state: RouterState;
  private readonly onChange: (state: RouterState) => void;
  private readonly nextId: () => string;
  private readonly now: () => string;

  constructor(options: RouterOptions = {}) {
    const loaded = options.state === undefined ? {} : structuredClone(options.state);
    this.state = {
      messages: loaded.messages ?? [],
      pending: { desktop: loaded.pending?.desktop ?? [], laptop: loaded.pending?.laptop ?? [] },
      responded: { desktop: loaded.responded?.desktop ?? [], laptop: loaded.responded?.laptop ?? [] },
      turns: loaded.turns ?? [],
    };
    // Command records travel only through the approval-gated path, never as context.
    for (const device of DEVICES) {
      this.state.pending[device] = this.state.pending[device]
        .filter(message => message.kind !== 'command' && message.channel !== 'internal');
    }
    this.onChange = options.onChange ?? (() => undefined);
    this.nextId = options.id ?? (() => crypto.randomUUID());
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** Append one record, or return the existing record with the same id. */
  add(input: MessageInput): BridgeMessage {
    const existing = input.id === undefined ? undefined : this.find(input.id);
    if (existing !== undefined) return existing;
    const sequence = (this.state.messages.at(-1)?.sequence ?? 0) + 1;
    const message: BridgeMessage = {
      id: input.id ?? this.nextId(),
      sequence,
      conversationId: input.conversationId,
      sender: input.sender,
      kind: input.kind ?? 'text',
      text: input.text,
      rawText: input.rawText ?? input.text,
      createdAt: input.createdAt ?? this.now(),
      audience: input.audience ?? 'both',
      ...(input.channel === undefined ? {} : { channel: input.channel }),
      ...(input.mime === undefined ? {} : { mime: input.mime }),
      ...(input.dataBase64 === undefined ? {} : { dataBase64: input.dataBase64 }),
      ...(input.heard === undefined ? {} : { heard: input.heard }),
      ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
      ...(input.command === undefined ? {} : { command: input.command }),
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.result === undefined ? {} : { result: input.result }),
      ...(input.files === undefined ? {} : { files: input.files }),
      ...(input.choices === undefined || input.choices.length === 0 ? {} : { choices: input.choices }),
    };
    this.state.messages.push(message);
    this.commit();
    return message;
  }

  // ---- context queues ----

  /** Hold a record as context for a device's next turn, in the order of the chat even when it comes back late. */
  addPending(device: Device, message: BridgeMessage): void {
    if (message.kind === 'command' || message.channel === 'internal') return;
    const pending = this.state.pending[device];
    if (pending.some(item => item.id === message.id)) return;
    pending.splice(pending.findLastIndex(item => item.sequence <= message.sequence) + 1, 0, message);
    this.commit();
  }

  pending(device: Device): readonly BridgeMessage[] {
    return this.state.pending[device];
  }

  /** Drop context records a device has durably received. */
  acknowledge(device: Device, ids: readonly string[]): string[] {
    const wanted = new Set(ids);
    const removed = this.state.pending[device].filter(message => wanted.has(message.id)).map(message => message.id);
    if (removed.length === 0) return [];
    this.state.pending[device] = this.state.pending[device].filter(message => !wanted.has(message.id));
    this.commit();
    return removed;
  }

  // ---- turn ledger ----

  /** Record that a device owes a turn. Idempotent for the same message and device. */
  openTurn(input: Pick<TurnRecord, 'messageId' | 'device' | 'origin'> & TurnPatch): TurnRecord {
    const existing = this.turn(input.messageId, input.device);
    if (existing !== undefined) return existing;
    const turn: TurnRecord = {
      state: 'queued', mode: 'turn', notify: false, notified: false, queuedAt: this.now(), ...input,
    };
    this.state.turns.push(turn);
    const finished = this.state.turns.filter(item => !isOpen(item.state));
    if (finished.length > MAX_FINISHED_TURNS) {
      const stale = new Set(finished.slice(0, finished.length - MAX_FINISHED_TURNS));
      this.state.turns.splice(0, this.state.turns.length, ...this.state.turns.filter(item => !stale.has(item)));
    }
    this.commit();
    return turn;
  }

  /** Change one turn. A finished turn keeps its outcome unless `reopen` is set. */
  updateTurn(messageId: string, device: Device, patch: TurnPatch, reopen = false): TurnRecord | undefined {
    const index = this.state.turns.findIndex(turn => turn.messageId === messageId && turn.device === device);
    const current = this.state.turns[index];
    if (current === undefined) return undefined;
    const next: { -readonly [Key in keyof TurnRecord]: TurnRecord[Key] } = { ...current, ...patch };
    if (!reopen && !isOpen(current.state)) next.state = current.state;
    if (!isOpen(next.state) && next.finishedAt === undefined) next.finishedAt = this.now();
    if (next.state === 'working' && next.startedAt === undefined) next.startedAt = this.now();
    if (reopen) delete next.finishedAt;
    this.state.turns[index] = next;
    // Progress ticks are presentation only; they are not worth a disk write each.
    if (Object.keys(patch).some(key => key !== 'progress')) this.commit();
    return next;
  }

  turn(messageId: string, device: Device): TurnRecord | undefined {
    return this.state.turns.find(turn => turn.messageId === messageId && turn.device === device);
  }

  turns(device?: Device): TurnRecord[] {
    return this.state.turns.filter(turn => device === undefined || turn.device === device);
  }

  openTurns(device?: Device): TurnRecord[] {
    return this.turns(device).filter(turn => isOpen(turn.state));
  }

  // ---- approval-gated commands ----

  /** Create an approval-pending command record without delivering it. */
  createCommand(input: MessageInput & { readonly command: CommandDetails }): BridgeMessage {
    return this.recordCommand({
      ...input, status: 'approval_pending', command: { ...input.command, approval: 'pending' },
    });
  }

  /** Record a command received from a peer without executing it here. */
  recordCommand(input: MessageInput & { readonly command: CommandDetails }): BridgeMessage {
    return this.add({ ...input, kind: 'command', channel: 'command', audience: input.audience ?? 'laptop' });
  }

  approveCommand(id: string): BridgeMessage {
    const message = this.requireCommand(id);
    if (message.status === 'denied') throw new Error('command was denied');
    // A second tap must not reset one that is running or done.
    if (message.command.approval === 'approved') return message;
    return this.updateMessage(message, { status: 'pending', command: { ...message.command, approval: 'approved' } });
  }

  denyCommand(id: string): BridgeMessage {
    const message = this.requireCommand(id);
    return this.updateMessage(message, { status: 'denied', command: { ...message.command, approval: 'denied' } });
  }

  completeCommand(id: string, result: CommandResult): BridgeMessage {
    const message = this.requireCommand(id);
    if (message.status === 'completed' || message.status === 'failed') return message;
    return this.updateMessage(message, { status: result.exitCode === 0 ? 'completed' : 'failed', result });
  }

  hasResponded(device: Device, id: string): boolean {
    return this.state.responded[device].includes(id);
  }

  markResponded(device: Device, id: string): void {
    if (this.hasResponded(device, id)) return;
    this.state.responded[device].push(id);
    this.commit();
  }

  // ---- reads ----

  /** Add what a recording says, also for the agent that has yet to be told about it. */
  hear(id: string, heard: string): void {
    const message = this.find(id);
    if (message !== undefined) this.updateMessage(message, { heard });
  }

  message(id: string): BridgeMessage | undefined {
    return this.find(id);
  }

  /** Latest public records in chronological order. */
  messages(limit = 200): BridgeMessage[] {
    const requested = Number.isFinite(limit) ? Math.trunc(limit) : 200;
    const bounded = Math.max(1, Math.min(500, requested));
    return this.history().slice(-bounded);
  }

  /** Everything that was said in this chat. */
  history(): BridgeMessage[] {
    return this.state.messages.filter(message => message.channel !== 'internal');
  }

  /** Detached copy for tests and diagnostics. */
  snapshot(): RouterState {
    return structuredClone(this.state);
  }

  private requireCommand(id: string): BridgeMessage & { readonly command: CommandDetails } {
    const message = this.find(id);
    if (message?.kind !== 'command' || message.command === undefined) throw new Error('command request not found');
    return message as BridgeMessage & { readonly command: CommandDetails };
  }

  /** Add files to a message that was stored before they were copied. */
  attach(id: string, files: SentFiles): void {
    const message = this.find(id);
    if (message !== undefined) this.updateMessage(message, { files });
  }

  private updateMessage(message: BridgeMessage, update: Partial<BridgeMessage>): BridgeMessage {
    const index = this.state.messages.indexOf(message);
    const updated: BridgeMessage = { ...message, ...update };
    this.state.messages[index] = updated;
    // The same record may still wait to be told to a device.
    for (const device of DEVICES) this.state.pending[device] = this.state.pending[device].map(item => item.id === message.id ? updated : item);
    this.commit();
    return updated;
  }

  private find(id: string): BridgeMessage | undefined {
    return this.state.messages.find(message => message.id === id);
  }

  private commit(): void {
    this.onChange(this.state);
  }
}
