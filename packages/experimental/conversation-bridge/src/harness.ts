/** Binds one shared conversation to one harness session and reports how its turns end. */

import { join, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { brandString } from '@deepseek-ai/dsh-brand';
import {
  admitEncodedFile,
  admitEncodedImages,
  type AttachmentStore,
  type ImageMediaType,
} from '@deepseek-ai/dsh-attachment';
import type {
  Agent,
  AgentHandle,
  AgentOptions,
  CreateAgentOptions,
  ModelSelection,
  ResumeAgentOptions,
} from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-agent-preset-registry';
import { boundContextSummary, freezeMessage, type ContentBlock, type MessageId, type UserMessage } from '@deepseek-ai/dsh-llm';
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session';
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence';
import type { BridgeMessage, Device, TurnProgress } from './router.ts';
import { ENDS_TURN, RESTART_TOOL } from './restart.ts';
import { isRecord } from './store.ts';

/** Stands in the place of a tool while the harness sums up the older part of the session. */
export const SUMMING_UP = 'compaction';

/** Tools whose arguments name files the agent made, or wants the person to see. */
const FILE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'present']);

/** Durable attribution for a shared-chat message, shown by the harness as a one-line notice. */
export interface BridgeMessageSource {
  readonly kind: 'conversation-bridge';
  readonly form: 'notice';
  /** The collapsed row's account of the message. */
  readonly summary: string;
  readonly device: Device | 'human';
  readonly messageId: string;
  /** A `prompt` opens or steers a turn; `context` only informs the next one. */
  readonly role: 'prompt' | 'context';
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'conversation-bridge': BridgeMessageSource;
  }
}

export interface HarnessAgentRegistry {
  get(id: SessionId): Agent | undefined;
  create(options: CreateAgentOptions): Promise<AgentHandle>;
  resume(options: ResumeAgentOptions): Promise<AgentHandle>;
}

/** The Agent preset roster used to compose resumed and created harness agents. */
export interface AgentPresetService {
  resolve(id?: string): Promise<{ id: string }>;
  mount(ctx: Context, id?: string): Promise<{ id: string }>;
  presetForSession?(session: Session): string | null;
}

export type TurnOutcome = 'completed' | 'failed' | 'interrupted' | 'cancelled';

export interface SettledTurn {
  /** Bridge messages this turn answered. Empty for a follow-up turn the harness started itself. */
  readonly messageIds: readonly string[];
  readonly turn: number;
  /** Numbers the answers a turn gave before its last one, because the person wrote again in the meantime. */
  readonly part?: number;
  readonly outcome: TurnOutcome;
  /** The agent's final text; empty when there was none. */
  readonly text: string;
  readonly detail?: string;
}

export interface SessionBindingOptions {
  readonly device: Device;
  readonly sessionId: SessionId;
  readonly cwd: string;
  readonly agentOptions?: AgentOptions;
  readonly presets?: AgentPresetService;
  /** Which of them a new session gets, if not the harness's default. */
  readonly preset?: string;
  readonly attachments?: AttachmentStore;
  /** Runs once for a session this binding had to create, not for one it found. */
  readonly onCreated?: (agent: Agent) => void;
  /** Runs before a message is handed to the agent. */
  readonly beforeTurn?: () => Promise<void>;
  readonly onStarted?: (messageIds: readonly string[]) => void;
  readonly onProgress?: (messageIds: readonly string[], progress: TurnProgress) => void;
  /** The harness goes on by itself with something started for the message `startedBy`. Returns the id that turn is kept under, if it is kept. */
  readonly onContinued?: (turn: string, startedBy: string | undefined) => string | undefined;
  readonly onSettled: (settled: SettledTurn) => void;
  /** The agent has ended its turn to restart what it runs on. What it works on stays open until it is back. */
  readonly onRestarting?: (messageIds: readonly string[]) => void;
  /** True for a message that came through the bridge, now or in an earlier process. */
  readonly isBridged?: (messageId: string) => boolean;
  /** True while a message still waits for its answer on this device. */
  readonly isOpen?: (messageId: string) => boolean;
  /** True for queued prompts from an earlier process whose turn has already been written off. */
  readonly isStale?: (messageId: string) => boolean;
  /** How long a completed turn waits for an active goal to continue it. */
  readonly goalGraceMs?: number;
}

export interface Submission {
  readonly message: BridgeMessage;
  readonly context: readonly BridgeMessage[];
  /** Join the running turn at its next step instead of waiting for it to end. */
  readonly steer: boolean;
  readonly selection?: ModelSelection | undefined;
  /** Distinguishes a retry from the first delivery of the same message. */
  readonly attempt?: string;
}

const SPEAKER: Record<BridgeMessage['sender'], string> = {
  human: 'the human', desktop: 'the desktop agent', laptop: 'the laptop agent', claude: 'Claude',
};

/** Without this, one agent tends to wait for the other, or to answer for it. */
const TO_BOTH = '[The human sent this to you and to the other agent. Answer for yourself now; the other one answers separately. '
  + 'If you see its answer before you give yours, do not write your own version of it: say in a few words where you agree, and add only what is different or missing.]';

/** Two agents doing the same thing at once end up with two versions of it. */
const YOU_FIRST = '[The human sent this to you and to the laptop agent. You go first. It gets this message together with your answer and the files you name there, to check and complete it '
  + 'and to do what concerns its own device, so do not pass it on or answer for it. If your answer needs a fact from its device, ask it for that fact with laptop_send.]';

/** The person reads both answers, so a second version of the first one only costs them time. */
const ALREADY_ANSWERED = '[The human sent this to you and to the desktop agent. The desktop agent went first: its answer is above, and the human has it. '
  + 'If the message asks something of you in particular, or is about your own device, answer that. Otherwise do not write your own version: check that answer, then reply in a few short lines: '
  + 'what is wrong, what you would do differently and why, or what is missing. If there is nothing like that, answer with 👍 and nothing else.]';

/** Messages the harness sends itself to continue work that a bridge turn started. */
const CONTINUATION_KINDS: ReadonlySet<string> = new Set(['goal', 'schedule', 'tool-jobs', 'subagent-settled', 'agent-message', 'team-message', 'restart']);

/** Names the harness gives to what goes on by itself, such as `schedule-…` for a reminder or `pwsh-…` for a job. */
const WORK_ID = /\b[a-z]+-[0-9a-f]{8}[0-9a-f-]*\b/g;

/** A model server wraps its reason in JSON. People and agents only need the reason: "503: Loading model". */
const readable = (error: string): string => error.replace(/\{.*?"message":\s*"((?:[^"\\]|\\.)+)".*\}/s, '$1');

const textOf = (content: readonly ContentBlock[]): string => content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');

const TITLES: Record<BridgeMessage['sender'], string> = { human: 'You', desktop: 'Desktop agent', laptop: 'Laptop agent', claude: 'Claude' };

/** One line that tells the person what a row holds without opening it. */
function summarize(message: BridgeMessage, role: BridgeMessageSource['role']): string {
  const line = message.text.split('\n').find(item => item.trim() !== '')?.trim() ?? message.kind;
  // Reports about finished work already open with their own heading.
  if (line.startsWith('[')) return line.replace(/^\[([^\]]*)\].*$/, '$1');
  return `${TITLES[message.sender]}${role === 'context' ? ' in the shared chat' : ''}: ${line}`;
}

/** Paths for a model to read. A folder with many files takes one line, because it can look for itself. */
function listed(heading: string, paths: readonly string[]): string {
  const folders = new Map<string, string[]>();
  for (const path of paths) {
    const folder = /^(?:from-\w+\/)?(?!from-)[^/\\:]+\//.exec(path)?.[0] ?? path;
    folders.set(folder, [...folders.get(folder) ?? [], path]);
  }
  const lines = [...folders].flatMap(([folder, files]) => files.length > 5 ? [`${folder} (${files.length} files)`] : files);
  return `\n\n[${heading}]\n${lines.map(line => `- ${line}`).join('\n')}`;
}

/** Files of the laptop agent that the desktop agent may read without fetching them. */
export const filesHere = (paths: readonly string[]): string => listed('Files it names, already copied to this desktop', paths);

/** Convert one shared record into an identified harness user message. */
export async function toUserMessage(
  message: BridgeMessage,
  role: BridgeMessageSource['role'],
  attachments?: AttachmentStore,
  attempt?: string,
  toBoth = TO_BOTH,
): Promise<UserMessage> {
  const { folder, names = [], kept, remote } = message.files ?? {};
  // Whoever asks: a file made there can be opened in the chat, and is gone with it.
  const place = folder === undefined ? '' : `This chat's folder: ${folder}`;
  // The model cannot see message sources, so anyone but the human must be named in the text.
  const label = role === 'context'
    ? `[Shared chat, for context only. From ${SPEAKER[message.sender]}]\n`
    : message.sender !== 'human' ? `[From ${SPEAKER[message.sender]}${place === '' ? '' : `. ${place}`}]\n`
      : `${message.audience === 'both' ? `${toBoth}\n` : ''}${place === '' ? '' : `[${place}]\n`}`;
  const files = folder !== undefined && names.length > 0 ? listed(`Files sent along, now in ${role === 'context' ? folder : 'that folder'}`, names)
    // The desktop has the copies that the chat shows, so its agent can look at them too.
    : kept === undefined ? '' : remote !== undefined ? filesHere(names.map(name => join(kept, name)))
    : message.sender === 'human' ? listed('Files sent along, now on this desktop', names.map(name => join(kept, name))) : '';
  const heard = message.heard === undefined ? '' : `${message.text === '' ? '' : '\n\n'}[Voice message, written down by the computer]\n${message.heard}`;
  const text = `${label}${message.text}${heard}${files}`;
  const content: ContentBlock[] = text === '' ? [] : [{ type: 'text', text }];
  // A picture or recording that is already in the chat's folder is opened from there. Looking at a picture takes
  // the laptop's model half a minute, and reading the text in it only seconds, so the agent decides what it needs.
  const inFolder = files !== '';
  if (message.kind === 'image' && !inFolder) {
    if (attachments === undefined || message.dataBase64 === undefined || message.mime === undefined) {
      throw new Error(`image message ${message.id} requires an attachment adapter`);
    }
    const [attachment] = await admitEncodedImages(attachments, [{
      data: message.dataBase64,
      mediaType: message.mime as ImageMediaType,
    }]);
    if (attachment === undefined) throw new Error(`image message ${message.id} produced no attachment`);
    content.push({ type: 'image', attachment });
  } else if (message.kind === 'audio' && !inFolder && heard === '') {
    if (attachments === undefined || message.dataBase64 === undefined) {
      throw new Error(`audio message ${message.id} requires an attachment adapter`);
    }
    const extension = message.mime?.split('/').at(-1) ?? 'audio';
    const attachment = await admitEncodedFile(attachments, { data: message.dataBase64, name: `${message.id}.${extension}` });
    content.push({ type: 'file', attachment });
  } else if (!['text', 'image', 'audio'].includes(message.kind)) {
    throw new Error(`message kind ${message.kind} is not model-input compatible`);
  }
  const source: UserMessage['source'] = message.sender === 'human' && role === 'prompt'
    ? { kind: 'user' }
    : {
        kind: 'conversation-bridge', form: 'notice', summary: boundContextSummary(summarize(message, role)),
        device: message.sender as Device | 'human', messageId: message.id, role,
      };
  return freezeMessage({
    id: brandString<MessageId>(attempt === undefined ? message.id : `${message.id}~${attempt}`),
    role: 'user',
    content,
    source,
  });
}

/** Context may not hold up the message it comes with, so media that is not here or cannot be read is only mentioned. */
async function toNote(message: BridgeMessage, attachments: AttachmentStore | undefined): Promise<UserMessage> {
  return await toUserMessage(message, 'context', attachments).catch(async () => await toUserMessage({
    ...message, kind: 'text', text: `${message.text}\n[It came with a ${message.kind === 'audio' ? 'recording' : 'picture'}, not shown here.]`,
  }, 'context'));
}

/** The model that wrote the session's latest answer. */
function lastModel(agent: Agent): string | undefined {
  const { data } = (agent.session.snapshotEvents() as readonly { readonly type: string; readonly data: unknown }[]).findLast(({ type }) => type === 'request/header') ?? {};
  const config = isRecord(data) && isRecord(data.header) ? data.header.config : undefined;
  return isRecord(config) && typeof config.model === 'string' ? config.model : undefined;
}

/** What the newer harness says by itself. The older one, whose requests are rerouted here, would go on naming its first model. */
function modelNotice(from: string, to: string, message: BridgeMessage): UserMessage {
  return freezeMessage({
    id: brandString<MessageId>(`${message.id}~model`),
    role: 'user',
    content: [{ type: 'text', text: `[model changed: assistant turns above this point were generated by ${from}; the session continues with ${to}]` }],
    source: {
      kind: 'conversation-bridge', form: 'notice', summary: boundContextSummary(`${from} → ${to}`), device: message.sender as Device | 'human', messageId: message.id, role: 'context',
    },
  });
}

/**
 * Newer harness releases let an agent's model be selected directly and reject
 * any other way of changing it. 0.2.1-rc.4 has no such API.
 */
function modelSelector(agent: Agent): { select(selection: ModelSelection): void } | undefined {
  return (agent as { readonly model?: { select(selection: ModelSelection): void } }).model;
}

/** Bridge message id behind a harness message id. */
const bridgeId = (id: string): string => id.split('~')[0] ?? id;

async function resolvePreset(presets: AgentPresetService, id: string | undefined): Promise<string> {
  try {
    return (await presets.resolve(id)).id;
  } catch (error: unknown) {
    if (id === undefined) throw error;
    return (await presets.resolve(undefined)).id;
  }
}

function recordedPreset(presets: AgentPresetService, agentCtx: Context, agent: Agent): string | undefined {
  const fromRegistry = typeof presets.presetForSession === 'function' ? presets.presetForSession(agent.session) : undefined;
  if (typeof fromRegistry === 'string' && fromRegistry !== '') return fromRegistry;
  const projections = agentCtx.get('sessionProjections');
  const state: unknown = projections !== undefined && typeof projections.stateOf === 'function'
    ? projections.stateOf(agent.session, 'agentPreset')
    : undefined;
  if (typeof state === 'string' && state !== '') return state;
  const header = agent.session.header.agentPreset;
  return header === undefined || header === '' ? undefined : header;
}

interface OpenTurn {
  readonly turn: number;
  readonly messageIds: string[];
  /** A turn the harness opened to continue earlier bridge work. */
  continuation: boolean;
  steps: number;
  tool: string | undefined;
  text: string;
  /** The latest text came without a tool call, so it was meant as the answer. */
  answered: boolean;
  /** Answers already delivered from this turn. */
  parts: number;
  /** The agent ended this turn to restart what it runs on, and goes on with the same task afterwards. */
  restarts: boolean;
  retrying: TurnProgress['retrying'];
}

export class SessionBinding {
  /** Files the agent wrote or presented here. Only these are handed to the person when a message names them. */
  readonly ownFiles = new Set<string>();
  /** Files the agent presented for its next message, which brings them along even if it does not name them. */
  private readonly presented = new Set<string>();
  /** When the latest turn began. */
  turnStartedAt = Date.now();
  private readonly calls = new Map<string, { readonly name: string; readonly arguments: string }>();
  private handle: AgentHandle | undefined;
  private opening: Promise<Agent> | undefined;
  /** Harness message ids handed to the agent whose turn has not been seen yet. */
  private readonly submitted = new Set<string>();
  /** Prompts that waited for a turn the person stopped in the harness, which keeps them but never starts them. */
  private readonly stranded: MessageId[] = [];
  /** Context that arrived while the agent was writing, held until its next tool call or the end of the turn. */
  private readonly parked: UserMessage[] = [];
  private current: OpenTurn | undefined;
  /** A finished turn held briefly because an active goal may continue it. */
  private held: { settled: SettledTurn; timer: NodeJS.Timeout } | undefined;
  private goalActive = false;
  /** Messages whose work goes on with the next turn, after a restart. */
  private goingOn: readonly string[] = [];
  /** The latest prompt came through the bridge, so harness continuations belong to the bridge too. */
  private bridged = false;
  private disposed = false;
  private made = 0;
  private streamReportedAt = 0;
  /** The loaded local model, which answers bridge turns. */
  private route: ModelSelection | undefined;
  private readonly adopted = new Map<Agent, () => unknown>();

  constructor(private readonly registry: HarnessAgentRegistry, private readonly options: SessionBindingOptions) {}

  /**
   * The session's id, and when it was made. The person can delete it in the
   * harness; the next one has the same id and counts its turns from 1 again.
   */
  get name(): string {
    this.made = this.live()?.session.header.createdAt ?? this.made;
    return `${this.options.sessionId}.${this.made.toString(36)}`;
  }

  /** The bound agent, when its session is loaded. */
  live(): Agent | undefined {
    return this.registry.get(this.options.sessionId);
  }

  get running(): boolean {
    return this.live()?.status === 'running';
  }

  /** Load the session, or create it on first use. */
  async ensure(): Promise<Agent> {
    // Somebody may still be handing over a message. The next harness would then share the session's log with this one.
    if (this.disposed) throw new Error('the harness is stopping');
    const live = this.live();
    if (live === undefined) this.opening ??= this.open().finally(() => { this.opening = undefined; });
    const agent = live ?? await this.opening!;
    this.adopt(agent);
    return agent;
  }

  /** Provider this session is set to use, whether chosen by the person or by its last request. */
  async provider(): Promise<string | undefined> {
    const agent = await this.ensure();
    const events = agent.session.snapshotEvents() as readonly { readonly type: string; readonly data: unknown }[];
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const { type, data } = events[index]!;
      const header = type === 'request/header' && isRecord(data) && isRecord(data.header) ? data.header.config : undefined;
      const route = type === 'model/selection' ? data : header;
      if (isRecord(route) && typeof route.provider === 'string' && route.provider !== '') return route.provider;
    }
    return agent.options.provider;
  }

  /** Hand one prompt to the agent, with any context it has not seen. */
  async submit(submission: Submission): Promise<void> {
    const { message, context, attempt, selection } = submission;
    const toBoth = this.options.device === 'desktop' ? YOU_FIRST : context.some(item => item.replyTo === message.id) ? ALREADY_ANSWERED : TO_BOTH;
    const prompt = await toUserMessage(message, 'prompt', this.options.attachments, attempt, toBoth);
    const notes = await Promise.all(context.map(item => toNote(item, this.options.attachments)));
    await this.ensure();
    await this.options.beforeTurn?.();
    const agent = await this.ensure();
    const before = this.choose(agent, selection);
    if (before !== undefined) notes.unshift(modelNotice(before, selection!.model, message));
    this.unpark();
    this.tell(agent, notes);
    this.submitted.add(prompt.id);
    if (submission.steer) agent.steer(prompt);
    else agent.followup(prompt);
  }

  /** Open the session for a message that does not come through the bridge, about work on `messageIds` that is still open. */
  async reopen(selection: ModelSelection | undefined, messageIds: readonly string[]): Promise<Agent> {
    await this.ensure();
    await this.options.beforeTurn?.();
    const agent = await this.ensure();
    this.choose(agent, selection);
    this.goingOn = messageIds;
    return agent;
  }

  /** Answer with this model from now on. Returns the one before if the session has to be told of the change. */
  private choose(agent: Agent, selection: ModelSelection | undefined): string | undefined {
    this.route = selection;
    if (selection === undefined) return undefined;
    const selector = modelSelector(agent);
    if (selector !== undefined) {
      selector.select(selection);
      return undefined;
    }
    if ((agent.options.provider ?? '') === '') {
      // A new session names no model, and the older harness puts that name in its system prompt.
      agent.options.provider = selection.provider;
      agent.options.model = selection.model;
    }
    const before = lastModel(agent);
    return before === selection.model ? undefined : before;
  }

  /** Give context to a loaded agent without starting a turn. Returns false when it is not loaded. */
  async inject(messages: readonly BridgeMessage[]): Promise<boolean> {
    const notes = await Promise.all(messages.map(item => toNote(item, this.options.attachments)));
    const agent = this.live();
    if (agent === undefined) return false;
    // While a tool runs, another step follows anyway. During the final answer, a note would make the agent take
    // one more step just to react to it.
    if (this.current === undefined || this.current.tool !== undefined) this.tell(agent, notes);
    else this.parked.push(...notes);
    return true;
  }

  private unpark(): void {
    const agent = this.live();
    if (agent !== undefined) this.tell(agent, this.parked.splice(0));
  }

  /** The harness refuses a message that already waits in the inbox, for example after a crash between two writes. */
  private tell(agent: Agent, notes: readonly UserMessage[]): void {
    for (const note of notes) if (!agent.inbox.nextStep.some(item => item.id === note.id)) agent.inject(note);
  }

  cancel(): void {
    const agent = this.live();
    if (agent === undefined) return;
    // This empties the inbox. What was said meanwhile is no work, so the agent still learns of it with its next turn.
    this.parked.push(...agent.inbox.nextStep.filter(({ source }) => source.kind === 'conversation-bridge' && source.role === 'context'));
    agent.cancel({ kind: 'user' });
  }

  /** Whether the step being prepared belongs to a bridge turn. Its message is claimed before it is logged. */
  private answeringBridge(agent: Agent): boolean {
    const current = this.current;
    return (current !== undefined && (current.messageIds.length > 0 || current.continuation)) || this.unqueued(agent).length > 0;
  }

  /** Submitted prompts that have left the inbox without having been seen in the session yet. */
  private unqueued(agent: Agent): string[] {
    const waiting = new Set<string>([...agent.inbox.nextTurn, ...agent.inbox.nextStep].map(item => item.id));
    return [...this.submitted].filter(id => !waiting.has(id));
  }

  /** Bridge messages the agent dropped without a turn, for example after a cancel cleared its inbox. */
  sweepDropped(): string[] {
    const agent = this.live();
    if (this.submitted.size === 0 || agent === undefined || agent.status !== 'idle') return [];
    for (const id of this.stranded.splice(0)) agent.inbox.remove(id);
    const dropped = this.unqueued(agent);
    for (const id of dropped) this.submitted.delete(id);
    return dropped.map(bridgeId);
  }

  observe(session: Session, event: SessionEvent): void {
    if (session.id !== this.options.sessionId) return;
    switch (event.type) {
      case 'turn/start':
        this.turnStartedAt = Date.now();
        this.presented.clear();
        this.current = { turn: event.data.turn, messageIds: [], continuation: false, steps: 0, tool: undefined, text: '', answered: false, parts: 0, restarts: false, retrying: undefined };
        return;
      case 'user/message':
        this.settleAnswered();
        this.observeInput(event.data);
        return;
      case 'step/start':
        if (this.current !== undefined) this.current.steps += 1;
        this.reportProgress();
        return;
      case 'tool/call':
        if (this.current !== undefined) this.current.tool = event.data.name;
        this.calls.set(event.data.callId, event.data);
        // The session takes no new entries while it announces one.
        queueMicrotask(() => { this.unpark(); });
        this.reportProgress();
        return;
      case 'tool/result':
        if (this.current !== undefined) {
          this.current.tool = undefined;
          // The one for OpenCode is over when it returns. The others end the turn.
          this.current.restarts = !event.data.message.isError && this.calls.get(event.data.message.toolCallId)?.name === RESTART_TOOL && textOf(event.data.message.content).includes(ENDS_TURN);
        }
        this.noteFiles(event.data.message.toolCallId, event.data.message.isError === true);
        this.reportProgress();
        return;
      case 'assistant/message':
        if (this.current !== undefined) {
          this.current.retrying = undefined;
          this.current.text = textOf(event.data.message.content).trim();
          this.current.answered = !event.data.message.content.some(block => block.type === 'tool-call');
        }
        return;
      case 'turn/end':
        this.observeEnd(event.data.turn, event.data.reason);
        setTimeout(() => { this.unpark(); }, 0).unref();
        return;
      default:
        this.observeRetry(event);
        this.observeCompaction(event);
        this.observeGoal(event);
    }
  }

  /** Output is arriving. A long answer produces no session events, and would otherwise look stalled. */
  observeStream(): void {
    const now = Date.now();
    if (now - this.streamReportedAt < 2_000) return;
    this.streamReportedAt = now;
    if (this.current !== undefined) this.current.retrying = undefined;
    this.reportProgress();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.held !== undefined) clearTimeout(this.held.timer);
    this.held = undefined;
    await this.release();
  }

  /** Let go of the session. The next message opens it again, or makes a new one if it is gone. */
  async release(): Promise<void> {
    await this.opening?.catch(() => undefined);
    const { handle } = this;
    this.handle = undefined;
    for (const release of this.adopted.values()) await release();
    this.adopted.clear();
    await handle?.dispose();
  }

  /**
   * Send bridge turns to the model that is loaded. A session remembers the
   * model it last used, and asking for that one would unload the current one.
   * Turns the person starts in the harness keep their own choice.
   */
  private adopt(agent: Agent): void {
    if (this.adopted.has(agent)) return;
    this.adopted.clear();
    if (modelSelector(agent) !== undefined) {
      this.adopted.set(agent, () => undefined);
      return;
    }
    this.adopted.set(agent, agent.ctx.on('agent/request', async (_payload, next) => {
      const request = await next();
      const route = this.route;
      if (route === undefined || !this.answeringBridge(agent) || (request.provider === route.provider && request.model === route.model)) return request;
      const { reasoningEffort: _otherModel, ...rest } = request;
      return { ...rest, ...route };
    }, { prepend: true }));
  }

  /** Remember the files a finished call wrote or presented. */
  private noteFiles(callId: string, failed: boolean): void {
    const call = this.calls.get(callId);
    this.calls.delete(callId);
    if (call === undefined || failed || !FILE_TOOLS.has(call.name)) return;
    let args: unknown;
    try {
      args = JSON.parse(call.arguments);
    } catch {
      return;
    }
    if (!isRecord(args)) return;
    const presented: readonly unknown[] = Array.isArray(args.files) ? args.files.map((file: unknown) => isRecord(file) ? file.path : file) : [];
    for (const path of [args.file_path, ...presented]) {
      if (typeof path !== 'string' || path === '') continue;
      const file = resolve(this.options.cwd, path);
      this.ownFiles.add(file);
      if (path !== args.file_path) this.presented.add(file);
    }
  }

  /** What the agent presented since its last message. */
  takePresented(): string[] {
    const files = [...this.presented];
    this.presented.clear();
    return files;
  }

  /** A turn goes on when something arrives during its answer. That answer is complete, and would otherwise be lost. */
  private settleAnswered(): void {
    const { current } = this;
    if (current === undefined || !current.answered || current.text === '') return;
    if (current.messageIds.length > 0 || current.continuation) {
      this.options.onSettled({ messageIds: current.messageIds.splice(0), turn: current.turn, part: current.parts += 1, outcome: 'completed', text: current.text });
    }
    current.answered = false;
    current.continuation = false;
    current.text = '';
  }

  private observeInput(message: UserMessage): void {
    const current = this.current;
    if (current === undefined) return;
    const before = message.source.kind === 'restart' ? this.originOf(message, Infinity) : undefined;
    if (before !== undefined) this.goingOn = [];
    if (typeof before === 'string' && this.options.isOpen?.(before) === true) {
      this.releaseHeld();
      this.bridged = true;
      current.continuation = false;
      current.messageIds.push(before);
      this.options.onStarted?.([...current.messageIds]);
      this.reportProgress();
      return;
    }
    if (this.submitted.delete(message.id)) {
      this.releaseHeld();
      this.bridged = true;
      current.continuation = false;
      current.messageIds.push(bridgeId(message.id));
      this.options.onStarted?.([...current.messageIds]);
      this.reportProgress();
      return;
    }
    if (message.source.kind === 'user') {
      // The person is working in the harness directly; that turn stays private.
      this.releaseHeld();
      if (current.messageIds.length === 0) this.bridged = false;
      return;
    }
    if (current.messageIds.length > 0 || !CONTINUATION_KINDS.has(message.source.kind)) return;
    const started = this.originOf(message, Infinity) ?? this.bridged;
    if (started === false) return;
    current.continuation = true;
    if (this.held === undefined) {
      const id = this.options.onContinued?.(current.parts === 0 ? `${current.turn}` : `${current.turn}.${current.parts}`, started === true ? undefined : started);
      if (id !== undefined) current.messageIds.push(id);
      this.reportProgress();
      return;
    }
    current.messageIds.push(...this.held.settled.messageIds);
    clearTimeout(this.held.timer);
    this.held = undefined;
  }

  /**
   * The bridge message that the work now waking the agent was started for, or false when it was started in the
   * harness. A reminder can come hours later, with other conversation or a restart in between, so the session's own
   * log decides. It says nothing when the message names no such work.
   */
  private originOf(message: UserMessage, before: number): string | boolean | undefined {
    const ids = textOf(message.content).match(WORK_ID) ?? [];
    const events = this.live()?.session.snapshotEvents() ?? [];
    const started = events.findIndex((event, index) => index < before && event.type === 'tool/result'
      && ids.some(id => textOf(event.data.message.content).includes(id)));
    for (let index = started; index >= 0; index -= 1) {
      const event = events[index]!;
      if (event.type !== 'user/message') continue;
      const { source } = event.data;
      // What the person writes in the chat is logged like what they type in the harness.
      if (source.kind === 'user') return this.options.isBridged?.(bridgeId(event.data.id)) === true && bridgeId(event.data.id);
      if (source.kind === 'conversation-bridge' && source.role === 'prompt') return source.messageId;
      // Started while following up on earlier work: then it belongs to whoever that was for.
      const origin = CONTINUATION_KINDS.has(source.kind) ? this.originOf(event.data, index) : undefined;
      if (origin !== undefined) return origin;
    }
    return undefined;
  }

  private observeEnd(turn: number, reason: Extract<SessionEvent, { type: 'turn/end' }>['data']['reason']): void {
    const current = this.current;
    this.current = undefined;
    if (current === undefined || current.turn !== turn) return;
    const agent = this.live();
    if (reason.kind === 'aborted' && agent !== undefined) this.stranded.push(...agent.inbox.nextStep.map(item => item.id).filter(id => this.submitted.has(id)));
    if (reason.kind !== 'completed' && current.messageIds.length === 0 && agent !== undefined) {
      // The turn ended before its message was logged, for example because the model could not be reached.
      for (const id of this.unqueued(agent)) {
        this.submitted.delete(id);
        current.messageIds.push(bridgeId(id));
      }
      current.messageIds.push(...this.goingOn.filter(id => this.options.isOpen?.(id) === true));
      this.goingOn = [];
    }
    if (current.messageIds.length === 0 && !current.continuation) return;
    if (current.restarts && !current.answered && reason.kind === 'completed' && current.messageIds.length > 0) {
      this.options.onRestarting?.(current.messageIds);
      return;
    }
    const base = { messageIds: current.messageIds, turn, text: current.text };
    let settled: SettledTurn;
    switch (reason.kind) {
      case 'completed':
        settled = { ...base, outcome: 'completed' };
        break;
      case 'max-tokens':
        settled = { ...base, outcome: 'completed', detail: 'The answer was cut off at the output limit.' };
        break;
      case 'aborted':
        settled = { ...base, outcome: 'cancelled', detail: 'Stopped before finishing.' };
        break;
      case 'error':
        settled = { ...base, outcome: 'failed', detail: readable(reason.error.message) };
        break;
      case 'interrupted':
      case 'forked':
        settled = { ...base, outcome: 'interrupted', detail: 'The harness restarted before finishing.' };
        break;
      default:
        settled = { ...base, outcome: 'failed', detail: 'The turn was blocked by policy.' };
    }
    if (settled.outcome === 'completed' && this.goalActive) this.hold(settled);
    else this.options.onSettled(settled);
  }

  /** The harness asks the model again and again. From outside that looks like thinking. */
  private observeRetry(event: SessionEvent): void {
    const { type, data } = event as { readonly type: string; readonly data: unknown };
    if (type !== 'llm/retry' || !isRecord(data) || typeof data.retry !== 'number' || this.current === undefined) return;
    this.current.retrying = { tries: data.retry, reason: isRecord(data.failure) && typeof data.failure.message === 'string' ? readable(data.failure.message) : 'no answer' };
    this.reportProgress();
  }

  /** The harness sums up a session that has become long. With a slow model that takes minutes without a word. */
  private observeCompaction(event: SessionEvent): void {
    const { type } = event as { readonly type: string };
    if ((type !== 'compaction/start' && type !== 'compaction/end') || this.current === undefined) return;
    this.current.tool = type === 'compaction/start' ? SUMMING_UP : undefined;
    this.reportProgress();
  }

  private observeGoal(event: SessionEvent): void {
    const { type, data } = event as { readonly type: string; readonly data: unknown };
    if (type !== 'goal/change' || !isRecord(data)) return;
    this.goalActive = isRecord(data.goal) && data.goal.phase === 'active';
  }

  /** Wait for the goal's next round, which would make this only an intermediate answer. */
  private hold(settled: SettledTurn): void {
    const timer = setTimeout(() => {
      if (this.held?.settled !== settled || this.disposed) return;
      if (this.running) this.hold(settled);
      else this.releaseHeld();
    }, this.options.goalGraceMs ?? 3_000);
    timer.unref();
    this.held = { settled, timer };
  }

  private releaseHeld(): void {
    const held = this.held;
    if (held === undefined) return;
    clearTimeout(held.timer);
    this.held = undefined;
    this.options.onSettled(held.settled);
  }

  private reportProgress(): void {
    const current = this.current;
    if (current === undefined || current.messageIds.length === 0) return;
    this.options.onProgress?.(current.messageIds, {
      steps: current.steps,
      ...(current.tool === undefined ? {} : { tool: current.tool }),
      ...(current.retrying === undefined ? {} : { retrying: current.retrying }),
      lastActivityAt: new Date().toISOString(),
    });
  }

  private async open(): Promise<Agent> {
    const { agentOptions, presets, sessionId } = this.options;
    const route = agentOptions === undefined ? {} : { agentOptions };
    try {
      this.handle = await this.registry.resume({
        resumeSessionId: sessionId,
        ...route,
        ...(presets === undefined ? {} : {
          setup: async (agentCtx: Context, agent: Agent) => {
            await presets.mount(agentCtx, await resolvePreset(presets, recordedPreset(presets, agentCtx, agent)));
          },
        }),
      });
    } catch (error: unknown) {
      // The web UI may have loaded the same session while this resume was starting.
      const live = this.live();
      if (live !== undefined) return live;
      const missing = error instanceof SessionPersistenceNotFoundError
        || (error instanceof Error && /not found|not configured|does not exist/i.test(error.message));
      if (!missing) throw error;
      const preset = presets === undefined ? undefined : await resolvePreset(presets, this.options.preset);
      this.handle = await this.registry.create({
        sessionId,
        meta: { cwd: this.options.cwd, ...(preset === undefined ? {} : { agentPreset: preset }) },
        ...route,
        ...(preset === undefined || presets === undefined ? {} : {
          setup: async (agentCtx: Context) => { await presets.mount(agentCtx, preset); },
        }),
      });
      this.options.onCreated?.(this.handle.agent);
    }
    const { agent } = this.handle;
    this.dropStale(agent);
    return agent;
  }

  /** A restarted device must not silently run prompts whose turns were already reported as interrupted. */
  dropStale(agent: Agent): void {
    const isStale = this.options.isStale;
    if (isStale === undefined) return;
    for (const item of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) {
      const context = item.source.kind === 'conversation-bridge' && item.source.role === 'context';
      if (!context && isStale(bridgeId(item.id))) agent.inbox.remove(item.id);
    }
  }
}
