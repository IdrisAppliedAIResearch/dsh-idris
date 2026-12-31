/**
 * Runs the shared conversations on one device.
 *
 * The desktop is the hub. It owns the turn ledger, queues work for the laptop,
 * delivers it when the link is up, and wakes the desktop agent with results.
 * The laptop accepts one delivery at a time, answers it, and reports back
 * through the desktop's sync requests. Nothing is lost when either side stops:
 * every obligation is on disk before it is acted on.
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir, uptime } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { Context, Events } from '@deepseek-ai/cordis';
import { brandString } from '@deepseek-ai/dsh-brand';
import type {} from '@deepseek-ai/dsh-agent-preset-registry';
import type {} from '@deepseek-ai/dsh-experimental-speech-to-text';
import type {} from '@deepseek-ai/dsh-jobs';
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval';
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions';
import { validateConfig, type Config, type ConversationConfig, type IdleConfig } from './config.ts';
import { RequestError } from './errors.ts';
import {
  describeFile, inside, inspectFile, isBelow, keepCopies, listFiles, namedIn, pathsIn, PRIVATE, removeFolder, repositoriesOf, requireWritable, safeName, storeFile, type FileEntry, type WritePolicy,
} from './files.ts';
import { filesHere, SessionBinding, type SettledTurn } from './harness.ts';
import { PeerLink, type LinkStatus } from './link.ts';
import { DesktopModelGate, runScript, ScriptModelGate, type ModelGate, type ModelStatus } from './model.ts';
import { answerFrom, questionMessage } from './questions.ts';
import {
  approvalsFrom, browserWaitsFrom, handoverFrom, isOwnerRequest, PeerClient, PeerRejectedError, PROTOCOL, toWire,
  type BrowserWait, type Handover, type SyncRequest, type SyncResponse, type TurnDelivery, type OwnerRequest, type WireApproval, type WireMessage,
} from './remote.ts';
import {
  ConversationRouter, isGuest, isOpen, otherDevice, parseAudience, DEVICES, PREPARING_MODEL,
  type Attachment, type BridgeMessage, type Device, type Guest, type MessageKind, type SentFiles,
  type TurnRecord,
} from './router.ts';
import { RESTART_TOOL, Restarts, type RestartsOptions } from './restart.ts';
import { isRecord, JsonFile, JsonRouterStore, moveFile, readJson } from './store.ts';

interface Managed {
  readonly config: ConversationConfig;
  readonly router: ConversationRouter;
  readonly store: JsonRouterStore;
  readonly binding: SessionBinding;
  /** Serializes prompt submission so messages reach the agent in order. */
  chain: Promise<void>;
  /** Tasks the desktop agent has sent since the person last spoke. */
  unattendedTasks: number;
  /** Tool calls currently collecting laptop results for this conversation. */
  waiters: number;
  notice?: string;
  /** Files of the desktop agent's latest answer are still being copied. */
  attaching?: Promise<void>;
  /** What the laptop already has of the desktop agent's projects, by folder. */
  readonly sentProjects: Map<string, string>;
  /** Who the latest bridge turn answers, for follow-up turns the harness starts itself. */
  lastOrigin: Pick<TurnRecord, 'origin' | 'notify'>;
}

export interface HumanInput {
  readonly id?: string;
  readonly text: string;
  readonly kind?: MessageKind;
  readonly mime?: string;
  readonly dataBase64?: string;
  readonly replyTo?: string;
  readonly files?: SentFiles;
  /** Address of the device it was written on, if that is not this computer. */
  readonly via?: string;
}

/** What a guest does in its chat, each part on its own or together. */
export interface GuestInput {
  readonly text?: string;
  /** Files and folders on this computer, handed over as they are now. */
  readonly files?: readonly string[];
  readonly choices?: readonly string[];
  readonly replyTo?: string;
  /** Messages of the person it has seen. */
  readonly read?: readonly string[];
  /** Shown as typing for as long as it is set. */
  readonly working?: boolean;
}

export interface CreateConversationInput {
  readonly title: string;
  readonly cwd?: string;
  /** For tests and scripts: notifiers do not follow this chat. */
  readonly quiet?: boolean;
  /** The person's chat with a guest alone. There is one, so asking again gives the same. */
  readonly with?: Guest;
}

export interface LaptopReport {
  readonly messageId: string;
  readonly outcome: TurnRecord['state'];
  readonly text: string;
  readonly detail?: string;
  /** What the person wrote to both, if this was the laptop's part of it and it did not get done. */
  readonly asked?: string;
  readonly steps?: number;
  readonly seconds?: number;
  /** Copies on this desktop of the files the answer hands over. */
  readonly files?: readonly string[];
}

type ApprovalRequestEvent = Parameters<Events['approval/request']>[0];
type QuestionRequestEvent = Parameters<Events['user-questions/request']>[0];

/** A harness permission request that is holding up an agent. */
export interface PendingApproval {
  readonly id: string;
  /** Whose agent asks. */
  readonly device: Device;
  readonly tool: string;
  readonly reason: string;
  /** Exactly what would run, so the person can judge it. */
  readonly command: string;
  readonly askedAt: string;
  /** Set if an "allow" needs a proof that it comes from the owner: what the app has to have signed. */
  readonly owner?: OwnerRequest;
}

export interface Presence {
  /** `browser`: where that computer's agent waits for a person in its browser, while nobody looks. */
  readonly desktop: { readonly model: ModelStatus; readonly working: boolean; readonly browser: readonly BrowserWait[] };
  readonly laptop: LinkStatus & { readonly model: ModelStatus; readonly working: boolean; readonly browser: readonly BrowserWait[] };
  /** Whether Claude listens on its chat right now. */
  readonly claude: { readonly state: 'online' | 'away'; readonly working: boolean };
}

export type SendResult =
  | { readonly accepted: true; readonly turn: TurnRecord }
  | { readonly accepted: false; readonly reason: 'busy'; readonly turn: TurnRecord }
  | { readonly accepted: false; readonly reason: 'unattended'; readonly tasks: number };

export type WaitResult =
  | { readonly status: 'finished'; readonly reports: LaptopReport[] }
  | { readonly status: 'nothing_running' | 'still_working' | 'new_message' };

const LOST_AFTER_MS = 10 * 60_000;
const MAX_CONTEXT_CHARS = 16_000;
/**
 * The harness sums up the older part of a conversation when it gets too long, but never the message that is being answered.
 * One that fills the model's memory by itself could neither be answered nor summed up, again and again.
 */
const MAX_PROMPT_CHARS = 60_000;
const DELETED_KEPT_MS = 7 * 24 * 3_600_000;
/** A guest asks for news at least every half minute. */
const GUEST_AWAY_MS = 90_000;
/** One that works may be silent for longer than that, but not for ever. */
const GUEST_WORKS_MS = 20 * 60_000;
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

async function readToken(path: string): Promise<string> {
  try {
    return (await readFile(path, 'utf8')).replace(/^\uFEFF/, '').trim();
  } catch {
    return '';
  }
}

function isConversationConfig(value: unknown): value is ConversationConfig {
  if (!isRecord(value)) return false;
  const text = (key: string): boolean => typeof value[key] === 'string' && value[key] !== '';
  return text('id') && text('sessionId') && text('title') && text('cwd')
    && (value.peerSessionId === undefined || text('peerSessionId'))
    && (value.with === undefined || isGuest(value.with))
    && (value.provider === undefined || typeof value.provider === 'string')
    && (value.model === undefined || typeof value.model === 'string')
    && (value.maxTokens === undefined || (Number.isSafeInteger(value.maxTokens) && Number(value.maxTokens) > 0));
}

/** The whole chat as a file, for an agent that needs what was left out of its context. */
const TRANSCRIPT = 'whole-chat.txt';

/**
 * The newest context that fits, because a slow model should not re-read a
 * long backlog. An agent that does not know of the rest would deny that it was
 * ever said, so it is told how much is missing and in which file it is.
 */
function recentContext(messages: readonly BridgeMessage[], transcript: string | undefined, limit = MAX_CONTEXT_CHARS): { told: BridgeMessage[]; cut: boolean } {
  const told: BridgeMessage[] = [];
  const where = transcript === undefined ? '' : ` The whole chat is in ${transcript}`;
  let size = 0;
  let cut = false;
  for (const message of [...messages].reverse()) {
    size += message.text.length;
    if (told.length > 0 && size > limit) break;
    // The newest one is always told, but not a whole log file that is meant for the other agent.
    const fits = message.text.length <= limit;
    cut ||= !fits;
    told.unshift(fits ? message : { ...message, text: `${message.text.slice(0, limit)}\n[Shortened here.${where}]` });
  }
  const left = messages.length - told.length;
  if (left > 0) told[0] = { ...told[0]!, text: `[${left === 1 ? '1 earlier message is' : `${left} earlier messages are`} left out here.${where}]\n${told[0]!.text}` };
  return { told, cut: cut || left > 0 };
}

/** What one request to the laptop carries in pictures and recordings, as base64. It accepts 20 MB in all. */
const MAX_MEDIA_CHARS = 16 * 1024 * 1024;

/** Files the desktop's answers name go along with the next message to the laptop, up to this size together. */
const MAX_ALONG_BYTES = 10 * 1024 * 1024;
const MAX_PROJECT_FILES = 300;

/**
 * Pictures that were meant for the other agent go along while there is room for them, the newest first, because the
 * next question may well be about them. The words of a recording are enough.
 */
function limitMedia(messages: readonly BridgeMessage[], room: number): BridgeMessage[] {
  let left = room;
  return [...messages].reverse().map(({ dataBase64, ...message }) => {
    if (dataBase64 === undefined || message.heard !== undefined) return message;
    left -= dataBase64.length;
    return left < 0 ? message : { ...message, dataBase64 };
  }).reverse();
}

/** Two minutes of speech take a few seconds, plus loading the recognizer the first time. */
const LISTENING_MS = 90_000;

/** So long an agent may wait for its model without a word before somebody looks whether the model still computes. */
const SILENT_MODEL_MS = 90_000;

/** So long a restart may take to begin. After that the agent is told that it has not come. */
const RESTART_MS = 90_000;

/** What the agent of a chat left behind when it had this computer restarted. */
interface Restart {
  readonly conversation: string;
  /** Its open task, which goes on afterwards. */
  readonly task: string;
  readonly note: string;
  /** How long the computer had been on. It counts from zero after a restart. */
  readonly uptime: number;
}

/** How long the desktop may work on a message to both before the laptop answers without it, for example because it waits for a permission. */
const LEAD_MS = 10 * 60_000;

/** Why a message to both is not with the laptop yet. */
export const AFTER_DESKTOP = 'After the desktop, to check and complete its answer.';

/** An agent that has nothing to add to the other one's answer only says so. The chat app shows that as a mark on that answer. */
const isReaction = (message: BridgeMessage, messages: readonly BridgeMessage[]): boolean => message.channel === 'settlement' && /^\s*👍\p{Emoji_Modifier}?\s*$/u.test(message.text)
  && messages.some(other => other.channel === 'settlement' && other.replyTo === message.replyTo && other.sender !== message.sender && other.text !== message.text);

/** Why a message to both got no answer from the laptop. */
export const PASSED_ON = 'The desktop passed it on.';

/** What a person types to stop work, and nothing else. */
const STOP = /^\s*(?:please\s+)?(?:stop|cancel|abort|halt)(?:\s+(?:it|that|this|now|please|everything))*[\s.!]*$/i;

export class BridgeManager {
  private readonly conversations = new Map<string, Managed>();
  /** Deleted chats the laptop still has to forget, or that the static configuration would bring back. */
  private readonly deleted = new Set<string>();
  private readonly disposers: Array<() => unknown> = [];
  private readonly gate: ModelGate | undefined;
  private readonly client: PeerClient | undefined;
  private readonly link: PeerLink | undefined;
  private readonly activityWaiters = new Set<() => void>();
  private activityVersion = 1;
  private peerModel: ModelStatus = { state: 'none' };
  private peerBrowser: readonly BrowserWait[] = [];
  private localModel: { status: ModelStatus; readAt: number } = { status: { state: 'none' }, readAt: 0 };
  /** Acknowledgements the laptop has not received yet. */
  private ackMessages: string[] = [];
  private ackTurns: Array<{ conversation_id: string; message_id: string }> = [];
  /** Load the laptop model as soon as the link is up, without a task. */
  private prewarmUntil = 0;
  /** When an agent on this device last had something to do. */
  private usedAt = Date.now();
  /** This harness is about to stop because it was idle. */
  private retiring = false;
  private thawing = false;
  /** When the laptop last answered. The link's own state starts over whenever it changes. */
  private laptopSeenAt: number | undefined;
  private readonly startedAt = Date.now();
  private readonly lostNotified = new Set<string>();
  private readonly missing = new Map<string, number>();
  private readonly notifying = new Set<string>();
  /** For agents that restart what they run on, if this device is set up for it. */
  readonly restarts: Restarts | undefined;
  private guestSeenAt = 0;
  private guestWorksIn: string | undefined;
  /** Recordings that are being listened to. Their turns wait for the words. */
  private readonly hearing = new Map<string, Promise<void>>();
  private readonly questions = new Map<string, { items: readonly AskUserQuestionItem[]; answer: (answer: AskUserQuestionAnswer) => void }>();
  private readonly approvals = new Map<string, Omit<PendingApproval, 'device'> & { conversationId: string; proves: (proof: unknown) => boolean; answer: (outcome: ApprovalOutcome) => void }>();
  /** What the laptop agent asked for at the last exchange. */
  private peerApprovals: readonly WireApproval[] = [];
  private disposed = false;
  /** The list of chats, and the deleted ones that the laptop does not know of yet. */
  private readonly registry: JsonFile<readonly ConversationConfig[]>;
  private readonly tombstones: JsonFile<readonly string[]>;

  constructor(private readonly ctx: Context, private readonly config: Config, restarting: Omit<RestartsOptions, 'folder' | 'open'> = {}) {
    this.registry = new JsonFile(join(config.dataDir, 'conversations.json'));
    this.tombstones = new JsonFile(join(config.dataDir, 'deleted.json'));
    validateConfig(config);
    if (config.modelControl !== undefined) this.gate = new ScriptModelGate(config.modelControl, () => ctx.get('shell'), join(config.dataDir, 'model-loaded-here'));
    else if (config.desktopModel !== undefined) this.gate = new DesktopModelGate(config.desktopModel);
    this.restarts = config.restarts === undefined ? undefined
      : new Restarts(ctx, config.restarts, { folder: join(config.dataDir, 'restarts'), open: session => this.openSession(session), ...restarting });
    const peer = config.peer;
    if (peer !== undefined && config.device === 'desktop') {
      this.client = new PeerClient(() => this.link?.baseUrl(), () => readToken(peer.tokenFile));
      this.link = new PeerLink({
        config: peer,
        client: this.client,
        demanded: () => this.laptopNeeded(),
        exchange: () => this.exchange(),
        sweep: () => { this.sweep(); },
        onChange: () => { this.touch(); },
        log: message => { this.ctx.logger.warn(message); },
      });
    }
  }

  get device(): Device {
    return this.config.device;
  }

  get version(): number {
    return this.activityVersion;
  }

  async init(): Promise<void> {
    await mkdir(this.config.dataDir, { recursive: true });
    const deleted = await readJson(this.tombstones.filePath);
    if (Array.isArray(deleted)) for (const id of deleted) if (typeof id === 'string') this.deleted.add(id);
    const restart = await this.takeRestart();
    await this.restarts?.init();
    const listed = await this.readRegistry();
    for (const conversation of [...listed ?? [], ...this.config.conversations]) {
      if (this.conversations.has(conversation.id) || this.deleted.has(conversation.id)) continue;
      await this.addConversation(conversation, restart?.conversation === conversation.id ? restart : undefined);
    }
    await this.purgeDeleted();
    // Without the list nobody knows which chats are gone.
    if (listed !== undefined) await this.removeOrphans();
    this.restarts?.resume();
    this.disposers.push(
      this.ctx.on('session/event', (session, event) => {
        // The person may be using this harness too, for something else.
        this.usedAt = Date.now();
        const managed = this.bySession(session.id);
        if (managed === undefined) return;
        if (event.type === 'user/message' && event.data.source.kind === 'user') this.resetAttendance(managed);
        managed.binding.observe(session, event);
      }),
      // The person stops, archives, or deletes a session in the harness, which can only delete what nobody holds.
      (this.ctx as unknown as { on(name: string, listener: (event: { readonly sessionId: SessionId }) => Promise<void>): () => void })
        .on('workspace/session-stop', async ({ sessionId }) => {
          const managed = this.bySession(sessionId);
          if (managed === undefined) return;
          this.cancelLocal(managed);
          await managed.binding.release();
        }),
      this.ctx.on('approval/request', (request, next) => this.shareApproval(request, next), { prepend: true }),
      this.ctx.on('user-questions/request', (request, next) => this.shareQuestion(request, next), { prepend: true }),
      this.ctx.on('agent/assistant-stream', ({ agent }) => { this.bySession(agent.id)?.binding.observeStream(); }),
      this.ctx.on('agent/created', ({ agent }) => {
        const managed = this.bySession(agent.id);
        if (managed === undefined) return undefined;
        // The harness page may open the session before the bridge does.
        managed.binding.dropStale(agent);
        void this.flushDesktopContext(managed);
        return undefined;
      }),
      this.ctx.on('agent/status', ({ agent, status }) => {
        const managed = this.bySession(agent.id);
        if (managed === undefined) return;
        if (status === 'idle') this.sweepDropped(managed);
        this.touch();
      }),
    );
    const timer = setInterval(() => { this.localPass(); }, 5_000);
    timer.unref();
    this.disposers.push(() => { clearInterval(timer); });
    this.link?.start();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.restarts?.dispose();
    this.link?.stop();
    for (const dispose of this.disposers.splice(0)) await dispose();
    for (const waiter of [...this.activityWaiters]) waiter();
    await Promise.allSettled([...this.conversations.values()].map(async managed => {
      await managed.binding.dispose();
      // Whatever still finishes late must not overwrite what the next instance has saved.
      await managed.store.close();
    }));
    await Promise.allSettled([this.registry.close(), this.tombstones.close()]);
  }

  // ---- conversations ----

  async createConversation(input: CreateConversationInput): Promise<ConversationConfig> {
    if (input.with !== undefined) {
      const known = [...this.conversations.values()].find(({ config }) => config.with === input.with);
      if (known !== undefined) return known.config;
    }
    const config: ConversationConfig = {
      id: randomUUID(),
      // The harness names main sessions this way, and tools that follow them, such as notifiers, look for it.
      sessionId: input.quiet === true ? randomUUID() : `session-${randomUUID()}`,
      peerSessionId: randomUUID(),
      title: input.title.trim() || 'New conversation',
      cwd: input.cwd ?? this.defaultCwd(),
      appCreated: true,
      ...(input.with === undefined ? {} : { with: input.with }),
      createdAt: new Date().toISOString(),
    };
    await this.addConversation(config);
    await this.saveRegistry();
    this.touch();
    return config;
  }

  /** The chat bound to an agent's own session. The first use from a new session opens one. */
  async conversationForAgent(agent: Agent): Promise<string> {
    const existing = this.bySession(agent.id);
    if (existing !== undefined) return existing.config.id;
    if (this.config.device !== 'desktop') throw new Error('this session is not part of a shared conversation');
    let title = '';
    for (const event of agent.session.snapshotEvents() as readonly { readonly type: string; readonly data: unknown }[]) {
      if (event.type === 'session/title' && isRecord(event.data) && typeof event.data.title === 'string') title = event.data.title;
    }
    const config: ConversationConfig = {
      id: randomUUID(),
      sessionId: agent.id,
      peerSessionId: randomUUID(),
      title: title.trim() || 'Laptop work',
      cwd: agent.session.header.cwd ?? this.defaultCwd(),
      createdAt: new Date().toISOString(),
    };
    await this.addConversation(config);
    await this.saveRegistry();
    this.touch();
    return config.id;
  }

  /**
   * Delete a chat on both devices. Its history file stays recoverable for a
   * week. A desktop session the person opened themselves is left alone; one the
   * chat app created is archived.
   */
  async deleteConversation(id: string): Promise<void> {
    const managed = this.require(id);
    await this.interrupt(id).catch(() => undefined);
    this.conversations.delete(id);
    this.deleted.add(id);
    // For the person the chat is gone from here on. What cannot be cleared away now, for example because another
    // program has a file open, is cleared away at the next start.
    const clear = async (what: string, step: () => Promise<unknown>): Promise<void> => {
      await step().catch((error: unknown) => { this.ctx.logger.warn(`a chat was deleted, but not ${what} yet: ${errorText(error)}`); });
    };
    await clear('on the laptop', () => this.saveDeleted());
    await clear('from the list', () => this.saveRegistry());
    await clear('its history', async () => { await managed.store.close(); await this.putAway(managed.store.filePath); });
    await clear('its files', () => removeFolder(this.filesFolder(id)));
    if (managed.config.appCreated === true) {
      const workspaces = (this.ctx as { get(name: string): unknown }).get('workspaceRegistry') as {
        archiveSession(id: SessionId, options?: { stopActivity?: boolean }): Promise<void>;
      } | undefined;
      await workspaces?.archiveSession(brandString<SessionId>(managed.config.sessionId), { stopActivity: true })
        .catch(error => { this.ctx.logger.warn(`could not archive the chat's session: ${errorText(error)}`); });
      // Nobody needs it any more, and the harness can delete it for good only when nobody holds it.
      await managed.binding.dispose().catch((error: unknown) => { this.ctx.logger.warn(`could not let go of the chat's session: ${errorText(error)}`); });
    }
    void this.link?.kick();
    this.touch();
  }

  /** Remove the laptop's half of a deleted chat, including the session made for it. */
  async forgetConversation(id: string): Promise<void> {
    const managed = this.conversations.get(id);
    if (managed === undefined) return;
    this.cancelLocal(managed);
    this.conversations.delete(id);
    await this.saveRegistry();
    await managed.binding.dispose();
    await managed.store.close();
    await rm(managed.store.filePath, { force: true });
    await removeFolder(this.filesFolder(id));
    // Not every harness release can delete sessions, and a chat that never got an answer has none.
    const sessions = this.ctx.get('sessionPersistence') as { delete?(id: string): Promise<void> } | undefined;
    await sessions?.delete?.(managed.config.sessionId)
      .catch((error: unknown) => { this.ctx.logger.warn(`could not delete the chat's session: ${errorText(error)}`); });
    this.touch();
  }

  listConversations(): Array<Record<string, unknown>> {
    return [...this.conversations.values()].map(({ config, router, binding }) => {
      const messages = router.messages(500);
      const first = messages[0];
      const last = messages.at(-1);
      const shown = messages.findLast(message => !isReaction(message, messages)) ?? last;
      return {
        id: config.id,
        title: config.title,
        created_at: first?.createdAt ?? config.createdAt ?? null,
        updated_at: last?.createdAt ?? config.createdAt ?? null,
        // A picture or a file without words still says what it is.
        last_message: shown === undefined ? '' : shown.text || shown.heard || shown.files?.names[0] || { image: 'Photo', audio: 'Voice message' }[shown.kind as string] || '',
        last_sender: shown?.sender ?? null,
        requires_laptop: 1,
        status: 'active',
        // The desktop agent may also be working on something the person typed in the harness.
        working: config.with !== undefined ? (this.guestWorks(config.id) ? [config.with] : [])
          : DEVICES.filter(device => router.openTurns(device).length > 0 || (device === this.config.device && binding.running)),
        with: config.with ?? null,
        needs_you: this.pendingApprovals(config.id).length > 0 || this.questions.has(config.id) || waitsForPerson(messages),
        // A chat of a test or script, see CreateConversationInput.
        quiet: !config.sessionId.startsWith('session-'),
      };
    }).sort((left, right) => String(right.updated_at ?? '9').localeCompare(String(left.updated_at ?? '9')));
  }

  conversationConfig(id: string): ConversationConfig | undefined {
    return this.conversations.get(id)?.config;
  }

  messages(id: string, limit?: number): BridgeMessage[] {
    return this.require(id).router.messages(limit);
  }

  turns(id: string): TurnRecord[] {
    return this.require(id).router.turns();
  }

  notice(id: string): string | undefined {
    return this.require(id).notice;
  }

  messageById(id: string): BridgeMessage | undefined {
    for (const { router } of this.conversations.values()) {
      const message = router.message(id);
      if (message !== undefined) return message;
    }
    return undefined;
  }

  // ---- the person ----

  /** Record a chat message and start the turns it asks for. Returns as soon as it is stored. */
  sendHuman(id: string, input: HumanInput): BridgeMessage {
    const managed = this.require(id);
    const known = input.id === undefined ? undefined : managed.router.message(input.id);
    if (known !== undefined) return known;
    const { with: guest } = managed.config;
    if (guest !== undefined) {
      const message = managed.router.add({ ...input, conversationId: id, sender: 'human', rawText: input.text, audience: guest, channel: 'human' });
      this.listen(managed, message);
      this.touch();
      return message;
    }
    const parsed = parseAudience(input.text);
    const attached = input.dataBase64 !== undefined || input.files !== undefined;
    if (parsed.text.trim() === '' && !attached) {
      throw new RequestError(400, 'a message needs text after the device tag');
    }
    const message = managed.router.add({
      ...input, conversationId: id, sender: 'human', text: parsed.text, rawText: input.text, audience: parsed.audience, channel: 'human',
    });
    this.resetAttendance(managed);
    this.listen(managed, message);
    const targets = parsed.audience === 'both' ? DEVICES : [parsed.audience];
    const question = !attached && targets.includes(this.config.device) ? this.questions.get(id) : undefined;
    const busy = targets.filter(device => managed.router.openTurns(device).length > 0 || (device === this.config.device && managed.binding.running));
    const offered = question?.items.some(({ options = [] }) => options.some(({ label }) => label.toLowerCase() === message.text.trim().toLowerCase())) === true;
    if (STOP.test(message.text) && busy.length > 0 && !offered) {
      // Queued as a message, it would only be read when the work is done. The agents still learn of it afterwards.
      for (const device of DEVICES) managed.router.addPending(device, message);
      // An agent that was stopped too is not woken to hear that its task was.
      if (parsed.audience === 'both') for (const turn of managed.router.openTurns('laptop')) managed.router.updateTurn(turn.messageId, 'laptop', { notify: false });
      for (const device of busy) void this.interrupt(id, device).catch((error: unknown) => { this.setNotice(managed, errorText(error)); });
      this.touch();
      return message;
    }
    for (const device of DEVICES) {
      // An agent that waits for an answer cannot read messages, so this one is the answer, and nothing for the other agent to do.
      if (question !== undefined && device === this.config.device) question.answer(answerFrom(question.items, message.text));
      else if (question === undefined && targets.includes(device)) this.requestTurn(managed, message, device, 'human', false);
      else managed.router.addPending(device, message);
    }
    if (!targets.includes('desktop')) void this.flushDesktopContext(managed);
    this.touch();
    return message;
  }

  /** What a guest says or does in its chat with the person. */
  async guestActs(id: string, { text = '', files = [], choices, replyTo, read = [], working }: GuestInput): Promise<BridgeMessage | undefined> {
    const managed = this.require(id);
    const { with: guest } = managed.config;
    if (guest === undefined) throw new RequestError(409, 'this chat belongs to the agents');
    this.guestSeenAt = Date.now();
    managed.router.markRead(read);
    let message: BridgeMessage | undefined;
    if (text.trim() !== '' || files.length > 0) {
      const messageId = randomUUID();
      const kept = inside(join(this.filesFolder(id), `from-${guest}`), messageId);
      const copies = files.length === 0 ? undefined : await keepCopies(files, kept);
      message = managed.router.add({
        id: messageId, conversationId: id, sender: guest, text: text.trim(), audience: 'human', channel: 'peer',
        ...(replyTo === undefined ? {} : { replyTo }), ...(choices === undefined ? {} : { choices }),
        ...(copies === undefined ? {} : { files: { ...copies, names: copies.items.map(item => item.name), kept } }),
      });
    }
    if (working !== undefined) this.guestWorksIn = working ? id : undefined;
    this.touch();
    return message;
  }

  /** A guest looks at its chat. It counts as there for as long as it keeps doing that. */
  guestSeen(): void {
    const away = Date.now() - this.guestSeenAt > GUEST_AWAY_MS;
    this.guestSeenAt = Date.now();
    if (away) this.touch();
  }

  /** One that has left without a word is not at work any more. */
  private guestWorks(id: string): boolean {
    return this.guestWorksIn === id && Date.now() - this.guestSeenAt < GUEST_WORKS_MS;
  }

  /** Ask again for a turn that failed, expired, or was stopped. */
  retry(id: string, messageId: string, device: Device): TurnRecord {
    const managed = this.require(id);
    const turn = managed.router.turn(messageId, device);
    if (turn === undefined) throw new RequestError(404, 'there is nothing to retry');
    // A second tap must not send the task twice.
    if (turn.retriedAs !== undefined) return managed.router.turn(turn.retriedAs, device) ?? turn;
    if (isOpen(turn.state)) return turn;
    const message = managed.router.message(messageId);
    if (message === undefined) throw new RequestError(404, 'message not found');
    // A new id lets the laptop tell a retry from a duplicate delivery.
    const copy = managed.router.add({
      ...message, id: randomUUID(), channel: message.channel ?? 'human', createdAt: new Date().toISOString(), audience: device,
    });
    managed.router.updateTurn(messageId, device, { retriedAs: copy.id });
    this.requestTurn(managed, copy, device, turn.origin, turn.notify);
    this.touch();
    return managed.router.turn(copy.id, device)!;
  }

  /** Stop queued and running work. The desktop agent keeps what the person wrote to both and the laptop has yet to see. */
  async interrupt(id: string, only?: Device, keepWaiting = false): Promise<void> {
    const managed = this.require(id);
    if (only !== 'laptop' && this.config.device === 'desktop' && (managed.binding.running || managed.router.openTurns('desktop').length > 0)) {
      this.cancelLocal(managed);
    }
    if (only === 'desktop') return;
    if (this.config.device === 'laptop') {
      this.cancelLocal(managed);
      return;
    }
    const open = managed.router.openTurns('laptop');
    for (const turn of open.filter(item => item.state === 'queued' && !(keepWaiting && this.waitsForDesktop(managed, item)))) {
      managed.router.updateTurn(turn.messageId, 'laptop', { state: 'cancelled', notified: true, detail: 'Stopped before it reached the laptop.' });
    }
    if (open.some(turn => turn.state !== 'queued')) {
      if (this.client === undefined || this.link?.online !== true) throw new RequestError(409, 'The laptop is not connected, so its work could not be stopped.');
      await this.client.interrupt(id);
      void this.link.kick();
    }
    this.touch();
  }

  /** Bring the laptop up without giving it work. */
  wakeLaptop(): void {
    this.prewarmUntil = Date.now() + 10 * 60_000;
    void this.link?.kick();
    this.touch();
  }

  /** Free the laptop: stop its work, unload its model, and stop its bridge. */
  async releaseLaptop(): Promise<void> {
    this.prewarmUntil = 0;
    for (const managed of this.conversations.values()) {
      for (const turn of managed.router.openTurns('laptop').filter(item => item.state === 'queued')) {
        managed.router.updateTurn(turn.messageId, 'laptop', { state: 'cancelled', notified: true, detail: 'The laptop was released.' });
      }
    }
    if (this.client === undefined || this.link?.online !== true) throw new RequestError(409, 'The laptop is not connected.');
    await this.client.release();
    await this.link.kick();
    await this.link.stopRemote();
    this.peerModel = { state: 'none' };
    this.touch();
  }

  // ---- permission requests ----

  pendingApprovals(id: string): PendingApproval[] {
    const own = [...this.approvals.values()].filter(item => item.conversationId === id)
      .map(({ id: requestId, tool, reason, command, askedAt, owner }) => ({ id: requestId, device: this.config.device, tool, reason, command, askedAt, ...(owner === undefined ? {} : { owner }) }));
    // Nobody could pass on an answer while the laptop is away.
    const peer = this.link?.online === true ? this.peerApprovals.filter(item => item.conversation_id === id) : [];
    return [...own, ...peer.map(({ id: requestId, tool, reason, command, asked_at: askedAt, owner }) => ({ id: requestId, device: 'laptop' as const, tool, reason, command, askedAt, ...(owner === undefined ? {} : { owner }) }))];
  }

  /** A "no" is always taken. A "yes" may need a proof, which the guard that asked checks itself; without one the question stays open. */
  async answerApproval(id: string, requestId: string, allow: boolean, proof?: unknown): Promise<void> {
    const pending = this.approvals.get(requestId);
    if (pending?.conversationId === id) {
      if (allow && !pending.proves(proof)) throw new RequestError(428, ONLY_THE_OWNER);
      pending.answer(allow ? 'allowed-once' : 'rejected');
      return;
    }
    if (this.client === undefined || !this.peerApprovals.some(item => item.id === requestId && item.conversation_id === id)) throw new RequestError(404, 'this request was already answered');
    await this.client.answerApproval(id, requestId, allow, proof).catch((error: unknown) => {
      if (error instanceof PeerRejectedError && error.status === 428) throw new RequestError(428, ONLY_THE_OWNER);
      if (error instanceof PeerRejectedError && error.status === 404) throw new RequestError(404, 'this request was already answered');
      throw error;
    });
    this.peerApprovals = this.peerApprovals.filter(item => item.id !== requestId);
    this.touch();
    void this.link?.kick();
  }

  /**
   * Offer a permission request in the chat as well as in the harness. Whoever
   * answers first decides. Without this, an agent waiting for permission looks
   * the same as one that is working.
   */
  private async shareApproval(request: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>): Promise<ApprovalOutcome> {
    const managed = this.bySession(request.agent.id);
    if (managed === undefined) return await next();
    const id = randomUUID();
    const answered = new AbortController();
    const withdraw = request.signal === undefined ? answered.signal : AbortSignal.any([request.signal, answered.signal]);
    // Closes the harness card when the chat answers first.
    Reflect.set(request, 'signal', withdraw);
    try {
      return await new Promise<ApprovalOutcome>((resolve, reject) => {
        const reminder = reminderOf(request);
        this.approvals.set(id, {
          ...ownerOf(request),
          id, conversationId: managed.config.id, tool: request.toolName, reason: reminder === undefined ? reasonOf(request) : `Cancel the reminder “${reminder}”?`,
          command: reminder === undefined ? describeCall(request) : '', askedAt: new Date().toISOString(), answer: resolve,
        });
        this.touch();
        next().then(outcome => {
          // Nobody can answer in the harness right now, so leave it to the chat.
          if (outcome !== 'unavailable') resolve(outcome);
        }, reject);
        withdraw.addEventListener('abort', () => { resolve('cancelled'); }, { once: true });
      });
    } finally {
      this.approvals.delete(id);
      answered.abort();
      this.touch();
    }
  }

  /**
   * Put a harness question in the chat too, as a message the person can simply
   * reply to. The first answer wins. When the harness stops waiting, later
   * replies are ordinary messages, which the agent reads next.
   */
  private async shareQuestion(request: QuestionRequestEvent, next: () => Promise<AskUserQuestionAnswer>): Promise<AskUserQuestionAnswer> {
    const managed = request.agent === undefined ? undefined : this.bySession(request.agent.id);
    if (managed === undefined) return await next();
    const { id } = managed.config;
    const { device } = this.config;
    managed.router.add({ conversationId: id, sender: device, audience: 'human', channel: 'peer', ...questionMessage(request.questions) });
    const answered = new AbortController();
    const { signal } = request;
    // Closes the harness card when the chat answers first.
    Reflect.set(request, 'signal', signal === undefined ? answered.signal : AbortSignal.any([signal, answered.signal]));
    try {
      return await new Promise<AskUserQuestionAnswer>((resolve, reject) => {
        this.questions.set(id, { items: request.questions, answer: resolve });
        this.touch();
        signal?.addEventListener('abort', () => { reject(signal.reason as Error); }, { once: true });
        next().then(resolve, (error: unknown) => {
          // Nobody can answer in the harness right now, so leave it to the chat.
          if ((error as { code?: unknown } | undefined)?.code !== 'NO_PROVIDER') reject(error as Error);
        });
      });
    } finally {
      this.questions.delete(id);
      answered.abort();
      this.touch();
    }
  }

  // ---- the desktop agent ----

  /**
   * A document from the person. It is kept like the files that agents hand
   * over: it opens in the chat, and travels to the laptop with its message.
   */
  async sendDocument(id: string, input: HumanInput, name: string, data: Buffer): Promise<BridgeMessage> {
    const { router } = this.require(id);
    const messageId = input.id ?? randomUUID();
    const known = router.message(messageId);
    if (known !== undefined) return known;
    const kept = inside(join(this.filesFolder(id), 'from-human'), messageId);
    const file = safeName(name);
    const path = inside(kept, file);
    try {
      await mkdir(kept, { recursive: true });
      await writeFile(path, data);
      return this.sendHuman(id, { ...input, id: messageId, files: { sources: [path], names: [file], items: [await describeFile(path, file)], kept } });
    } catch (error: unknown) {
      // Also when the chat was deleted meanwhile: its folder must not come back.
      await rm(this.conversations.has(id) ? kept : this.filesFolder(id), { recursive: true, force: true });
      throw error;
    }
  }

  /** Give the laptop work on the desktop agent's behalf, unless it is already busy with this chat. */
  async sendToLaptop(id: string, text: string, options: { mode?: 'steer' | 'queue' | undefined; files?: readonly string[] | undefined } = {}): Promise<SendResult> {
    const { mode } = options;
    const managed = this.require(id);
    const body = parseAudience(text).text.trim();
    if (body === '') throw new Error('the message is empty');
    const [active] = this.laptopWork(id);
    if (active !== undefined && mode === undefined) return { accepted: false, reason: 'busy', turn: active };
    const limit = this.config.peer?.maxUnattendedTasks ?? 40;
    if (managed.unattendedTasks >= limit) {
      this.setNotice(managed, `Paused: the desktop agent gave the laptop ${limit} tasks without hearing from you. Send a message to continue.`);
      return { accepted: false, reason: 'unattended', tasks: limit };
    }
    const sources = (options.files ?? []).map(path => resolve(managed.config.cwd, path));
    // Copied now: the laptop gets what the agent meant to send, however late it answers, and the person can open it.
    const messageId = randomUUID();
    const kept = join(this.filesFolder(id), 'sent', messageId);
    const files = sources.length === 0 ? undefined : await keepCopies(sources, kept);
    // Another task may have been handed over while the files were copied.
    const [running] = this.laptopWork(id);
    if (running !== undefined && mode === undefined) {
      await rm(kept, { recursive: true, force: true });
      return { accepted: false, reason: 'busy', turn: running };
    }
    managed.unattendedTasks += 1;
    const message = managed.router.add({
      id: messageId, conversationId: id, sender: 'desktop', text: body, audience: 'laptop', channel: 'peer',
      ...(files === undefined ? {} : { files: { ...files, names: files.items.map(item => item.name), kept } }),
    });
    this.requestTurn(managed, message, 'laptop', 'desktop', true, mode === 'steer' && running !== undefined ? 'steer' : 'turn');
    this.touch();
    return { accepted: true, turn: managed.router.turn(message.id, 'laptop')! };
  }

  /** Let the link make one pass, bounded, so a caller can report what happened to its message. */
  async settleDelivery(id: string, messageId: string, timeoutMs = 8_000): Promise<TurnRecord> {
    const managed = this.require(id);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.link?.kick(),
      new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    clearTimeout(timer);
    return managed.router.turn(messageId, 'laptop')!;
  }

  /**
   * Wait for the laptop to finish work in this chat. Work the person asked for
   * is adopted, so its result reaches the desktop agent even if this wait ends first.
   */
  async waitForLaptop(id: string, options: { timeoutMs: number; signal?: AbortSignal; agent?: Agent }): Promise<WaitResult> {
    const managed = this.require(id);
    for (const turn of this.laptopWork(id)) {
      if (!turn.notify) managed.router.updateTurn(turn.messageId, 'laptop', { notify: true });
    }
    const deadline = Date.now() + options.timeoutMs;
    let interrupted = false;
    const unwatch = options.agent === undefined ? undefined : this.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (agent.id !== options.agent?.id) return;
      if (message.source.kind !== 'user') return;
      interrupted = true;
      this.touch();
    });
    managed.waiters += 1;
    try {
      for (;;) {
        const seen = this.activityVersion;
        const due = this.dueResults(managed);
        if (due.length > 0) {
          const reports = due.map(turn => this.report(managed, turn));
          for (const turn of due) managed.router.updateTurn(turn.messageId, 'laptop', { notified: true });
          return { status: 'finished', reports };
        }
        if (this.laptopWork(id).length === 0) return { status: 'nothing_running' };
        if (interrupted) return { status: 'new_message' };
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { status: 'still_working' };
        await this.waitForActivity(seen, remaining, options.signal);
      }
    } finally {
      managed.waiters -= 1;
      unwatch?.();
    }
  }

  /** Copy a file or folder from the laptop into the calling session's workspace. */
  async fetchFromLaptop(id: string, path: string, options: { to?: string | undefined; replace?: boolean | undefined; policy: WritePolicy | undefined }): Promise<FileEntry[]> {
    const managed = this.require(id);
    const { config } = managed;
    if (!isAbsolute(path)) throw new Error('give the full path on the laptop');
    if (this.client === undefined || this.link?.online !== true) throw new Error('the laptop is not connected');
    const found = await this.client.list(path);
    // Without a destination it is a working copy: it lives in the chat's own folder and goes away with the chat.
    const own = join(this.filesFolder(id), 'from-laptop');
    const parent = options.to === undefined ? own : dirname(resolve(config.cwd, options.to));
    const policy = options.policy && { ...options.policy, additionalWritableRoots: [...options.policy.additionalWritableRoots ?? [], own] };
    const name = options.to === undefined ? undefined : basename(resolve(config.cwd, options.to));
    const copies = found.map(file => {
      // The names come from the laptop. Whatever they say, everything stays in the one place that was asked for.
      const [first, ...rest] = file.name.split('/');
      const place = inside(parent, name ?? first!);
      return { file, target: rest.length === 0 ? place : inside(place, rest.join('/')) };
    });
    for (const { target } of copies) {
      await requireWritable(target, policy);
      if (options.to !== undefined && options.replace !== true && await stat(target).then(() => true, () => false)) {
        throw new Error(`${target} already exists. Choose another destination, or set replace to overwrite it.`);
      }
    }
    for (const { file, target } of copies) await this.client.download(file.path, target);
    if (options.to !== undefined) for (const { target } of copies) managed.binding.ownFiles.add(target);
    return copies.map(({ file, target }) => ({ ...file, path: target }));
  }

  /** Files of this chat that an answer of the laptop agent names. What was sent to it is no news, unless it was changed. */
  private async handedOver(managed: Managed, message: BridgeMessage): Promise<Handover | undefined> {
    if (message.sender !== 'laptop' || message.kind !== 'text') return undefined;
    const folder = this.filesFolder(managed.config.id);
    const arrived = new Map<string, string>();
    let queuedAt = '';
    for (const item of [...managed.router.messages(500)].reverse()) {
      if (item.sender === 'laptop') continue;
      // What came along as context arrived together with the message after it.
      queuedAt = managed.router.turn(item.id, 'laptop')?.queuedAt ?? queuedAt;
      for (const name of item.files?.names ?? []) if (!arrived.has(name.toLowerCase())) arrived.set(name.toLowerCase(), queuedAt);
    }
    const own: FileEntry[] = [];
    for (const file of await listFiles(folder, false).catch(() => [])) {
      const name = file.name.slice(file.name.indexOf('/') + 1);
      if (name === TRANSCRIPT) continue;
      const since = arrived.get(name.toLowerCase());
      // File times and the clock differ by some milliseconds, and no agent changes a file within a second.
      if (since === undefined || (await stat(file.path)).mtimeMs > Date.parse(since) + 1_000) own.push({ ...file, name });
    }
    const files = namedIn(message.text, own);
    if (files.length === 0) return undefined;
    return { folder, items: await Promise.all(files.map(({ path, name }) => describeFile(path, name))) };
  }

  /** Copy what the laptop agent handed over, so it opens at once and stays while the laptop is off. */
  private async pull(client: PeerClient, message: BridgeMessage): Promise<void> {
    const { kept, remote, items = [] } = message.files ?? {};
    if (kept === undefined || remote === undefined) return;
    for (const { name } of items) {
      const target = inside(kept, name);
      if (!this.conversations.has(message.conversationId)) return;
      if (!existsSync(target)) await client.download(join(remote, name), target);
    }
  }

  /**
   * Keep a copy of the desktop agent's own files that it presented or that its
   * message names, for the person to open: those it wrote with a tool, and those in its workspace
   * or among the temporary files that changed during this turn, whatever made
   * them. So a picture that only the chat needs leaves nothing behind.
   */
  private async attachOwnFiles(managed: Managed, message: BridgeMessage): Promise<void> {
    if (this.config.device !== 'desktop') return; // The laptop's files travel with its messages.
    try {
      const { binding, config: { cwd } } = managed;
      const places = [cwd, tmpdir()].map(place => `${resolve(place).toLowerCase()}${sep}`);
      const text = [message.text, ...binding.takePresented()].join('\n');
      const named = pathsIn(message.text).map(path => resolve(path)).filter(path => places.some(place => path.toLowerCase().startsWith(place)));
      const found = (await Promise.all([...new Set([...binding.ownFiles, ...named])].map(async path => {
        const info = await stat(path).catch(() => undefined);
        const own = info?.isFile() === true && (binding.ownFiles.has(path) || info.mtimeMs >= binding.turnStartedAt - 1_000);
        return own ? [{ path, name: basename(path), size: info.size }] : [];
      }))).flat();
      const files = namedIn(text, found).filter((file, index, all) => all.findIndex(other => other.name.toLowerCase() === file.name.toLowerCase()) === index);
      const projects = await this.ownProjects(binding, cwd, named);
      if (files.length === 0 && projects.length === 0) return;
      const kept = join(this.filesFolder(managed.config.id), 'from-desktop', message.id);
      const { items } = files.length === 0 ? { items: [] } : await keepCopies(files.map(file => file.path), kept);
      managed.router.attach(message.id, {
        sources: [], names: items.map(item => item.name), ...(items.length === 0 ? {} : { items, kept }), ...(projects.length === 0 ? {} : { projects }),
      });
      this.touch();
    } catch (error: unknown) {
      this.ctx.logger.warn(`could not attach a file to the chat: ${errorText(error)}`);
    }
  }

  /**
   * The folders that hold work of the desktop agent: of those that its answer
   * names, the ones with files it wrote or that changed during this turn, and
   * the repositories that it wrote in, whatever the answer calls them.
   */
  private async ownProjects(binding: SessionBinding, cwd: string, paths: readonly string[]): Promise<string[]> {
    const own = await Promise.all([...new Set(paths)].map(async folder => {
      if ((await stat(folder).catch(() => undefined))?.isDirectory() !== true) return [];
      if ([...binding.ownFiles].some(file => isBelow(file, folder))) return [folder];
      const times = await Promise.all((await listFiles(folder).catch(() => [])).map(async ({ path }) => (await stat(path)).mtimeMs));
      return times.some(time => time >= binding.turnStartedAt - 1_000) ? [folder] : [];
    }));
    return [...new Set([...own.flat(), ...repositoriesOf(binding.ownFiles, resolve(cwd))])];
  }

  /**
   * What the desktop agent has built in this chat, as it is now, so that "try
   * it on the laptop" needs no messenger. Only what changed since last time,
   * and only what is small enough to come along unasked.
   */
  private async sendProjects(client: PeerClient, { config, router, sentProjects }: Managed): Promise<string[]> {
    const sent: string[] = [];
    let left = MAX_ALONG_BYTES;
    const folders = [...new Set(router.history().flatMap(({ files }) => files?.projects ?? []).reverse())];
    const projects = (await Promise.all(folders.map(async folder => {
      const files = (await listFiles(folder).catch(() => [])).filter(({ path }) => !PRIVATE.test(basename(path)));
      return { folder, files, size: files.reduce((sum, file) => sum + file.size, 0) };
    }))).filter(({ files, size }) => files.length > 0 && files.length <= MAX_PROJECT_FILES && size <= MAX_ALONG_BYTES);
    for (const { folder, files, size } of projects) {
      // One inside another comes along with that one.
      if (size > left || projects.some(other => isBelow(folder, other.folder))) continue;
      const state = JSON.stringify(await Promise.all(files.map(async file => [file.name, file.size, (await stat(file.path)).mtimeMs])));
      if (sentProjects.get(folder) === state) continue;
      left -= size;
      const names = files.map(({ name }) => `from-desktop/${name}`);
      // The old copy goes first, or files that no longer exist would stay in it.
      for (const [index, file] of files.entries()) await client.upload(config.id, { ...file, name: names[index]! }, index === 0 ? `from-desktop/${basename(folder)}` : undefined);
      sentProjects.set(folder, state);
      sent.push(...names);
    }
    return sent;
  }

  /** One file of a message, for the person to open. */
  async attachment(messageId: string, index: number): Promise<Attachment & { path: string; mime: string }> {
    const message = this.messageById(messageId);
    const files = message?.files;
    const item = files?.items?.[index];
    if (files?.kept === undefined || item === undefined) throw new RequestError(404, 'file not found');
    const path = inside(files.kept, item.name);
    // Not copied yet, for example because the connection broke.
    if (files.remote !== undefined && this.client !== undefined && this.link?.online === true) await this.pull(this.client, message!).catch(() => undefined);
    const { size } = await stat(path).catch(() => { throw new RequestError(404, 'this file is no longer there'); });
    return { ...item, path, size, mime: (await inspectFile(path)).mime };
  }

  /** The file policy of an agent's session, when this harness confines files. */
  writePolicy(agent: Agent): WritePolicy | undefined {
    const service = (this.ctx as { get(name: string): unknown }).get('sandboxPolicy') as { resolve(input: { session: Agent['session'] }): WritePolicy } | undefined;
    return service?.resolve({ session: agent.session });
  }

  lastReport(id: string): LaptopReport | undefined {
    const managed = this.require(id);
    const turn = managed.router.turns('laptop').filter(item => !isOpen(item.state)).at(-1);
    return turn === undefined ? undefined : this.report(managed, turn);
  }

  /** Mark finished laptop turns as already known to the desktop agent. */
  acknowledgeResults(id: string): LaptopReport[] {
    const managed = this.require(id);
    return this.dueResults(managed).map(turn => {
      managed.router.updateTurn(turn.messageId, 'laptop', { notified: true });
      return this.report(managed, turn);
    });
  }

  // ---- either agent, to the person ----

  /**
   * Post to the person in the chat. It never starts a turn on the other
   * device, which only keeps it as context for its own next turn, exactly as
   * it does with a message the person aimed at someone else.
   */
  messageHuman(id: string, text: string, needsYou = false): BridgeMessage {
    const { device } = this.config;
    const managed = this.require(id);
    const message = managed.router.add({ conversationId: id, sender: device, text, audience: 'human', channel: 'peer', needsYou });
    managed.router.addPending(otherDevice(device), message);
    void this.attachOwnFiles(managed, message);
    this.touch();
    return message;
  }

  // ---- presence and activity ----

  async presence(): Promise<Presence> {
    if (this.config.device === 'desktop' && this.gate !== undefined && Date.now() - this.localModel.readAt > 3_000) {
      this.localModel = { status: this.localModel.status, readAt: Date.now() };
      this.localModel.status = await this.gate.status();
    }
    const all = [...this.conversations.values()];
    const link: LinkStatus = this.link?.status
      ?? { state: 'offline', since: new Date(0).toISOString(), detail: 'No laptop is configured.' };
    return {
      desktop: {
        model: this.localModel.status,
        working: all.some(({ binding, router }) => binding.running || router.openTurns('desktop').length > 0),
        browser: this.browserWaits(),
      },
      laptop: {
        ...link,
        model: link.state === 'online' ? this.peerModel : { state: 'none' },
        working: link.state === 'online' && all.some(({ router }) => router.openTurns('laptop').some(turn => turn.state !== 'queued')),
        browser: link.state === 'online' ? this.peerBrowser : [],
      },
      claude: { state: Date.now() - this.guestSeenAt < GUEST_AWAY_MS ? 'online' : 'away', working: all.some(({ config }) => this.guestWorks(config.id)) },
    };
  }

  /** From the shared browser, if this harness has one. */
  private browserWaits(): readonly BrowserWait[] {
    const browser = this.ctx.get('agentBrowser') as { waiting?: () => unknown } | undefined;
    return browserWaitsFrom(browser?.waiting?.());
  }

  /** Resolve when something changes after `since`, or on timeout or cancellation. */
  async waitForActivity(since: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.activityVersion !== since || this.disposed) return;
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.activityWaiters.delete(finish);
        signal?.removeEventListener('abort', abort);
        resolve();
      };
      const abort = (): void => {
        finish();
        reject(signal?.reason instanceof Error ? signal.reason : new Error('wait aborted'));
      };
      const timer = setTimeout(finish, Math.min(timeoutMs, 2 ** 31 - 1));
      this.activityWaiters.add(finish);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  // ---- peer endpoints, served by the laptop ----

  /** Durably accept one delivery and answer it in the background. Safe to repeat. */
  async acceptTurn(delivery: TurnDelivery): Promise<TurnRecord> {
    if (this.config.device !== 'laptop') throw new Error('only the laptop accepts turns');
    // The desktop keeps the task and starts this harness again for it.
    if (this.retiring) throw new RequestError(503, 'the laptop agent is stopping');
    const managed = await this.ensurePeerConversation(delivery.conversation);
    const { router } = managed;
    const known = router.turn(delivery.message.id, 'laptop');
    if (known !== undefined) return known;
    const { id } = delivery.conversation;
    const folder = this.filesFolder(id);
    for (const item of delivery.context) {
      // What is here already is only repeated because a reply got lost.
      if (router.message(item.id) !== undefined) continue;
      const { dataBase64: _media, ...context } = this.fromWire(item);
      const names = [...delivery.context_files?.[item.id] ?? [], ...await this.saveMedia(id, item)];
      router.addPending('laptop', router.add({ ...context, ...(names.length === 0 ? {} : { files: { sources: [], names, folder } }) }));
    }
    const media = await this.saveMedia(id, delivery.message);
    const message = router.add({ ...this.fromWire(delivery.message), files: { sources: [], names: [...delivery.files ?? [], ...media], folder } });
    const turn = router.openTurn({
      messageId: message.id, device: 'laptop', origin: delivery.origin, mode: delivery.mode,
      notify: delivery.origin === 'desktop', state: 'preparing',
    });
    // The desktop hears of this task from now on and never sends it again, so it starts even when the disk refuses it
    // for the moment. The housekeeping repeats the write.
    await managed.store.flush().catch((error: unknown) => { this.ctx.logger.warn(`a task is not saved yet: ${errorText(error)}`); });
    this.startLocalTurn(managed, message);
    this.touch();
    return turn;
  }

  /** Tell the running agent what was said meanwhile. This never starts a turn. */
  async inform(conversationId: string, messages: readonly WireMessage[]): Promise<void> {
    const managed = this.conversations.get(conversationId);
    if (managed === undefined) throw new RequestError(404, 'unknown conversation');
    const context = messages.filter(({ id }) => managed.router.message(id) === undefined).map(message => managed.router.add(this.fromWire(message)));
    if (!await managed.binding.inject(context)) for (const message of context) managed.router.addPending('laptop', message);
  }

  /** Store one uploaded file in its chat's folder. */
  async receiveFile(conversationId: string, name: string, body: IncomingMessage, instead?: string): Promise<void> {
    if (!/^[A-Za-z0-9._-]+$/.test(conversationId)) throw new RequestError(400, 'conversation is required');
    const folder = this.filesFolder(conversationId);
    // Something may still run in the old copy. Then its files are replaced one by one.
    if (instead !== undefined) await rm(inside(folder, instead), { recursive: true, force: true }).catch(() => undefined);
    await storeFile(body, inside(folder, name));
  }

  /** A picture or recording as a file too: this device's model may not see or hear, but its tools can read files. */
  private async saveMedia(conversationId: string, message: WireMessage): Promise<string[]> {
    if (message.data_base64 === undefined || (message.kind !== 'image' && message.kind !== 'audio')) return [];
    const type = /^[a-z]+\/(?:x-)?([a-z0-9]{2,5})\b/i.exec(message.mime ?? '')?.[1]?.toLowerCase() ?? 'bin';
    const name = `${message.kind === 'image' ? 'photo' : 'recording'}-${message.id.replaceAll(/[^\w-]/g, '').slice(0, 8)}.${type === 'jpeg' ? 'jpg' : type}`;
    const folder = this.filesFolder(conversationId);
    await mkdir(folder, { recursive: true });
    await writeFile(inside(folder, name), Buffer.from(message.data_base64, 'base64'));
    return [name];
  }

  private filesFolder(conversationId: string): string {
    return join(this.config.receivedFilesDir ?? join(this.config.dataDir, 'files'), conversationId.slice(0, 8));
  }

  async syncForPeer(request: SyncRequest): Promise<SyncResponse> {
    for (const { conversation_id, message_id } of request.ack_turns) {
      this.conversations.get(conversation_id)?.router.updateTurn(message_id, 'laptop', { notified: true });
    }
    const messages: WireMessage[] = [];
    const turns: Array<{ conversation_id: string; turn: TurnRecord }> = [];
    for (const [id, managed] of this.conversations) {
      const { router } = managed;
      router.acknowledge('desktop', request.ack_messages);
      // First the turns, then the messages: a task that ends while files are looked up must not arrive without its answer.
      turns.push(...router.turns('laptop')
        .filter(turn => isOpen(turn.state) || !turn.notified)
        .map(turn => ({ conversation_id: id, turn })));
      for (const message of router.pending('desktop')) {
        // A file that is in use or just vanished must not hold up the answer, and with it everything else.
        const files = await this.handedOver(managed, message).catch(() => undefined);
        messages.push({ ...toWire(message), ...(files === undefined ? {} : { files }) });
      }
    }
    const approvals = [...this.approvals.values()].map(({ id, conversationId, tool, reason, command, askedAt, owner }) => ({
      conversation_id: conversationId, id, tool, reason, command, asked_at: askedAt, ...(owner === undefined ? {} : { owner }),
    }));
    return { protocol: PROTOCOL, model: await this.gate?.status() ?? { state: 'ready' }, messages, turns, approvals, browser: this.browserWaits() };
  }

  prepareModel(): void {
    // Nobody would be left to unload it.
    if (this.retiring) throw new RequestError(503, 'the laptop agent is stopping');
    void this.gate?.ensure().then(() => { this.touch(); }, error => { this.ctx.logger.warn(`model preload failed: ${errorText(error)}`); });
  }

  async releaseModel(): Promise<void> {
    for (const managed of this.conversations.values()) this.cancelLocal(managed);
    await this.gate?.release?.();
    this.touch();
  }

  // ---- turns on this device ----

  private requestTurn(
    managed: Managed, message: BridgeMessage, device: Device, origin: TurnRecord['origin'], notify: boolean, mode?: TurnRecord['mode'],
  ): void {
    // A person's message mid-task is usually a correction, so it joins the running turn.
    const joins = managed.router.openTurns(device).length > 0;
    managed.router.openTurn({ messageId: message.id, device, origin, notify, mode: mode ?? (joins ? 'steer' : 'turn') });
    if (device === this.config.device) this.startLocalTurn(managed, message);
    else void this.link?.kick();
  }

  /** Write down what a recording says, when this harness can listen. The agents cannot. */
  private listen(managed: Managed, { id, kind, dataBase64 }: BridgeMessage): void {
    const speech = this.ctx.get('speechToText');
    if (kind !== 'audio' || dataBase64 === undefined || speech === undefined) return;
    const work = async (): Promise<void> => {
      const { text } = await speech.transcribe(speech.resolve({ audio: Buffer.from(dataBase64, 'base64') }), AbortSignal.timeout(LISTENING_MS));
      if (text.trim() !== '') managed.router.hear(id, text.trim());
    };
    // Without the words the agent gets the recording itself.
    this.hearing.set(id, work().catch((error: unknown) => { this.ctx.logger.warn(`could not write down a recording: ${errorText(error)}`); }).finally(() => {
      this.hearing.delete(id);
      this.touch();
      void this.flushDesktopContext(managed);
      void this.link?.kick();
    }));
  }

  /** What this device's own agent is told of messages that were not for it. */
  private async ownContext(managed: Managed, messages: readonly BridgeMessage[]): Promise<BridgeMessage[]> {
    const path = join(this.filesFolder(managed.config.id), TRANSCRIPT);
    // What the desktop sends to the laptop is already short enough, and it sends this file along if something is missing.
    const laptop = this.config.device === 'laptop';
    const { told, cut } = recentContext(messages, path, laptop ? MAX_CONTEXT_CHARS * 1.5 : MAX_CONTEXT_CHARS);
    if (cut && !(laptop && existsSync(path))) await this.writeTranscript(managed);
    return told;
  }

  /** A very long message as the agent gets it: how it begins and ends, and where all of it is. */
  private async readable({ config }: Managed, message: BridgeMessage): Promise<BridgeMessage> {
    const { text } = message;
    if (text.length <= MAX_PROMPT_CHARS) return message;
    const folder = this.filesFolder(config.id);
    const path = inside(folder, `long-message-${message.id.replaceAll(/[^\w-]/g, '').slice(0, 8)}.txt`);
    await mkdir(folder, { recursive: true });
    await writeFile(path, text);
    const [start, end] = [text.slice(0, MAX_PROMPT_CHARS / 4), text.slice(-MAX_PROMPT_CHARS / 8)];
    return { ...message, text: `${start}\n\n[... ${text.length - start.length - end.length} characters are left out here, because the message is too long to be read at once. All of it is in ${path}. Search it or read it in parts ...]\n\n${end}` };
  }

  private async writeTranscript({ config, router }: Managed): Promise<FileEntry> {
    const path = join(this.filesFolder(config.id), TRANSCRIPT);
    const chat = router.history().map(({ createdAt, sender, audience, text, heard = '', files }) => [
      `--- ${new Date(createdAt).toLocaleString('sv-SE')}, ${sender} to ${audience}`, text, heard, (files?.names ?? []).map(name => `[File: ${name}]`).join('\n'),
    ].filter(Boolean).join('\n')).join('\n\n');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, chat);
    return { path, name: TRANSCRIPT, size: Buffer.byteLength(chat) };
  }

  /** What a device has not been told yet. A recording waits for its words. */
  private toTell(router: ConversationRouter, device: Device): BridgeMessage[] {
    return router.pending(device).filter(message => !this.hearing.has(message.id));
  }

  /** `instead`: the agent gets this text instead of the message that the turn is about. */
  private startLocalTurn(managed: Managed, message: BridgeMessage, instead = false): void {
    managed.chain = managed.chain
      .then(() => this.runLocalTurn(managed, message, instead))
      .catch(error => { this.ctx.logger.warn(`turn failed: ${errorText(error)}`); });
  }

  private async runLocalTurn(managed: Managed, message: BridgeMessage, instead: boolean): Promise<void> {
    const { device } = this.config;
    const { router, binding } = managed;
    const open = (): boolean => !this.disposed && isOpen(router.turn(message.id, device)?.state ?? 'cancelled');
    if (!open()) return;
    const loading = this.gate !== undefined && (await this.gate.status()).state !== 'ready';
    if (!open()) return;
    router.updateTurn(message.id, device, { state: 'preparing', detail: loading ? PREPARING_MODEL : '' });
    this.touch();
    try {
      const selection = await this.selectModel(managed);
      await this.hearing.get(message.id);
      await binding.ensure();
      const context = this.toTell(router, device);
      const told = await this.ownContext(managed, context);
      // The turn may have been stopped while the model was loading or the session was being opened.
      if (!open()) return;
      const turn = router.turn(message.id, device)!;
      managed.lastOrigin = { origin: turn.origin, notify: turn.notify };
      await binding.submit({
        ...(instead ? { message, attempt: 'restart' } : { message: await this.readable(managed, router.message(message.id) ?? message) }),
        context: told, selection, steer: message.sender === 'human' || turn.mode === 'steer',
      });
      router.acknowledge(device, context.map(item => item.id));
      router.updateTurn(message.id, device, { detail: 'Waiting for the agent.' });
    } catch (error: unknown) {
      // When the harness is stopping, the next one reports the turn as interrupted.
      if (this.disposed) return;
      this.finishLocalTurn(managed, [message.id], { state: 'failed', detail: errorText(error) });
    }
    this.touch();
  }

  /** The local model to answer with, or undefined when this session runs on another provider. */
  private async selectModel(managed: Managed): Promise<ModelSelection | undefined> {
    if (this.gate === undefined || await this.usesOtherProvider(managed)) return undefined;
    return await this.gate.ensure();
  }

  /** Whether the person pointed this desktop session at a provider the bridge does not manage. */
  private async usesOtherProvider(managed: Managed): Promise<boolean> {
    const local = this.config.desktopModel?.provider;
    if (local === undefined) return false;
    const chosen = await managed.binding.provider();
    return chosen !== undefined && chosen !== '' && chosen !== local;
  }

  private cancelLocal(managed: Managed): void {
    const { device } = this.config;
    // Turns still loading a model have no harness turn to abort.
    const waiting = managed.router.openTurns(device).filter(turn => turn.state === 'preparing' || turn.state === 'queued');
    managed.binding.cancel();
    this.finishLocalTurn(managed, waiting.map(turn => turn.messageId), { state: 'cancelled', detail: 'Stopped before finishing.' });
    this.touch();
  }

  private finishLocalTurn(
    managed: Managed, messageIds: readonly string[], patch: Pick<TurnRecord, 'state'> & Partial<Pick<TurnRecord, 'detail' | 'settlementId'>>,
  ): void {
    const { device } = this.config;
    for (const id of messageIds) {
      // The laptop's outcome still has to reach the desktop; the desktop's own needs no messenger.
      managed.router.updateTurn(id, device, { detail: '', ...patch, notified: device === 'desktop' });
    }
  }

  /**
   * The laptop's agent goes on by itself, for example because a background job ended. That is work like any other: the
   * desktop must not give it another chat's task meanwhile, the person can stop it, and it may not turn itself off.
   */
  private openFollowUp({ binding, router, lastOrigin }: Managed, turn: string, startedBy: string | undefined): string | undefined {
    const { device } = this.config;
    if (device !== 'laptop') return undefined;
    const { origin, notify } = (startedBy === undefined ? undefined : router.turn(startedBy, device)) ?? lastOrigin;
    const messageId = `${binding.name}.followup.${turn}`;
    router.openTurn({ messageId, device, origin, notify, state: 'working', ...(startedBy === undefined ? {} : { follows: startedBy }) });
    this.touch();
    return messageId;
  }

  private onSettled(managed: Managed, settled: SettledTurn): void {
    const { device } = this.config;
    const { router, config } = managed;
    const { messageIds } = settled;
    if (messageIds.length === 0 && settled.text === '') return;
    let settlementId: string | undefined;
    if (settled.text !== '') {
      const asked = settled.messageIds.at(-1);
      const message = router.add({
        id: `${managed.binding.name}.settled.${settled.turn}${settled.part === undefined ? '' : `.${settled.part}`}`,
        conversationId: config.id,
        sender: device,
        text: settled.text,
        channel: 'settlement',
        ...(asked === undefined ? {} : { replyTo: asked }),
      });
      settlementId = message.id;
      router.addPending(otherDevice(device), message);
      managed.attaching = this.attachOwnFiles(managed, message);
    }
    // An agent is told that an answer was empty. A person would see nothing at all, unless the agent wrote to them meanwhile.
    const silent = settled.outcome !== 'completed' || settlementId !== undefined ? [] : messageIds.filter(id => router.message(id)?.sender === 'human'
      && !router.messages(50).some(item => item.sender === device && item.audience === 'human' && item.createdAt >= (router.turn(id, device)?.startedAt ?? '')));
    this.finishLocalTurn(managed, silent, { state: 'failed', detail: 'It finished without an answer.' });
    this.finishLocalTurn(managed, messageIds.filter(id => !silent.includes(id)), {
      state: settled.outcome,
      ...(settled.detail === undefined ? {} : { detail: settled.detail }),
      ...(settlementId === undefined ? {} : { settlementId }),
    });
    this.touch();
    // The laptop may have waited for this answer.
    if (this.laptopNeeded()) void this.link?.kick();
  }

  // ---- restarting this computer ----

  get canRestart(): boolean { return this.config.restartScript !== undefined; }

  /**
   * Have this computer restarted for the agent of a chat, which goes on afterwards: its task stays open, so the desktop
   * waits for this computer and starts the harness on it again. This returns only if the restart does not come.
   */
  async restartDevice(id: string, note: string, force: boolean, signal: AbortSignal): Promise<never> {
    const { device, restartScript } = this.config;
    const { router } = this.require(id);
    const tasks = router.openTurns(device).filter(turn => turn.state === 'working');
    const task = tasks.at(-1);
    if (restartScript === undefined || task === undefined) throw new Error('there is no task of the shared chat to go on with');
    const run = (...args: string[]): Promise<void> => runScript(this.ctx.get('shell'), restartScript, args, 60_000, 'restart');
    const left: Restart = { conversation: id, task: task.messageId, note, uptime: uptime() };
    await writeFile(this.restartFile, JSON.stringify(left));
    try {
      await run(...force ? ['force'] : []);
      for (const turn of tasks) router.updateTurn(turn.messageId, device, { detail: `The ${device} is restarting. It goes on afterwards.` });
      this.touch();
      await new Promise<void>((done, stopped) => {
        const timer = setTimeout(done, this.config.restartTimeoutMs ?? RESTART_MS);
        signal.addEventListener('abort', () => { clearTimeout(timer); stopped(new Error('stopped')); }, { once: true });
      });
    } catch (error: unknown) {
      if (signal.aborted) await run('abort').catch((problem: unknown) => { this.ctx.logger.warn(`could not take the restart back: ${errorText(problem)}`); });
      if (!this.disposed) await rm(this.restartFile, { force: true });
      throw error;
    }
    await rm(this.restartFile, { force: true });
    throw new Error(`the ${device} has not restarted. Something on it may have prevented that`);
  }

  /** The agent of any session here, opened the way the harness's own page does it if it is no chat's. */
  private async openSession(session: SessionId): Promise<Agent> {
    const managed = this.bySession(session);
    if (managed !== undefined) return await managed.binding.reopen(await this.selectModel(managed), managed.router.openTurns(this.config.device).map(turn => turn.messageId));
    const live = this.ctx.agents.get(session);
    if (live !== undefined) return live;
    const { lookups } = (this.ctx as unknown as { get(name: string): { readonly lookups?: { get(key: string): { resolve(id: string): Promise<unknown> } | undefined } } | undefined }).get('typert') ?? {};
    const page = lookups?.get('agent');
    if (page === undefined) throw new Error('the harness cannot open sessions yet');
    return await page.resolve(session) as Agent;
  }

  private get restartFile(): string { return join(this.config.dataDir, 'restart.json'); }

  /** What an agent left for the time after a restart, if there has been one. It counts once. */
  private async takeRestart(): Promise<Restart | undefined> {
    const left = await readJson(this.restartFile).catch(() => undefined);
    await rm(this.restartFile, { force: true });
    return isRecord(left) && typeof left.conversation === 'string' && typeof left.task === 'string' && typeof left.note === 'string'
      && typeof left.uptime === 'number' && uptime() < left.uptime ? left as unknown as Restart : undefined;
  }

  private sweepDropped(managed: Managed): void {
    const dropped = managed.binding.sweepDropped()
      .filter(id => isOpen(managed.router.turn(id, this.config.device)?.state ?? 'cancelled'));
    if (dropped.length === 0) return;
    this.finishLocalTurn(managed, dropped, { state: 'cancelled', detail: 'Dropped when the agent was stopped.' });
    this.touch();
  }

  private localPass(): void {
    for (const managed of this.conversations.values()) {
      this.sweepDropped(managed);
      // Normally nothing is owed; this catches up after a write that Windows refused.
      managed.store.flush().catch((error: unknown) => { this.ctx.logger.warn(`a chat is not saved yet: ${errorText(error)}`); });
    }
    for (const file of [this.registry, this.tombstones]) {
      file.flush().catch((error: unknown) => { this.ctx.logger.warn(`the list of chats is not saved yet: ${errorText(error)}`); });
    }
    if (this.config.device === 'desktop') this.sweep();
    if (this.config.idle !== undefined && !this.retiring) void this.retireWhenIdle(this.config.idle);
    void this.thawModel();
  }

  /** An agent that has heard nothing from its model for a while, although no tool is at work: perhaps the model is frozen. */
  private async thawModel(): Promise<void> {
    const { device } = this.config;
    const waits = [...this.conversations.values()].some(({ router }) => router.openTurns(device).some(({ progress }) =>
      progress !== undefined && progress.tool === undefined && Date.now() - Date.parse(progress.lastActivityAt) > SILENT_MODEL_MS));
    if (!waits || this.thawing || this.gate?.thaw === undefined) return;
    this.thawing = true;
    try {
      if (await this.gate.thaw()) this.ctx.logger.warn('the model was frozen and has been started again');
    } catch (error: unknown) {
      this.ctx.logger.warn(`the model may be frozen, and could not be started again: ${errorText(error)}`);
    } finally {
      this.thawing = false;
    }
  }

  /** Whether an agent here has something left to do, such as a reminder that waits in the background. The person's own chats count as well. */
  private hasWork(): boolean {
    const jobs = this.ctx.get('jobs');
    const busy = (id: SessionId): boolean => jobs?.list(id).some(job => job.finishedAt === undefined) === true;
    return this.ctx.agents.list().some(agent => agent.status === 'running' || busy(agent.id))
      || [...this.conversations.values()].some(({ config, router }) => router.openTurns(this.config.device).length > 0 || busy(brandString<SessionId>(config.sessionId)));
  }

  /** Make this an ordinary computer again after a quiet while. The desktop starts the agent when it is needed. */
  private async retireWhenIdle({ minutes, stopScript, keepModelWhile = [], onlyWhile }: IdleConfig): Promise<void> {
    if (this.hasWork() || (onlyWhile !== undefined && !existsSync(onlyWhile))) this.usedAt = Date.now();
    if (Date.now() - this.usedAt < minutes * 60_000) return;
    this.retiring = true;
    try {
      await this.gate?.releaseOwn?.(keepModelWhile);
      await Promise.all([...this.conversations.values()].map(managed => managed.store.flush()));
      this.ctx.logger.info(`stopping after ${minutes} minutes without work`);
      await runScript(this.ctx.get('shell'), stopScript, [], 60_000, 'stop script');
    } catch (error: unknown) {
      this.ctx.logger.warn(`could not stop while idle: ${errorText(error)}`);
    } finally {
      this.retiring = false;
      this.usedAt = Date.now();
    }
  }

  // ---- desktop side of the link ----

  private laptopNeeded(): boolean {
    if (Date.now() < this.prewarmUntil) return true;
    return [...this.conversations.values()].some(({ router }) => router.openTurns('laptop').length > 0);
  }

  private async exchange(): Promise<void> {
    const client = this.client!;
    const ackMessages = this.ackMessages;
    const ackTurns = this.ackTurns;
    const response = await client.sync({ ack_messages: ackMessages, ack_turns: ackTurns });
    this.laptopSeenAt = Date.now();
    this.ackMessages = [];
    this.ackTurns = [];
    if (JSON.stringify(this.peerModel) !== JSON.stringify(response.model)) {
      this.peerModel = response.model;
      this.touch();
    }
    this.peerBrowser = browserWaitsFrom(response.browser);
    const asked = approvalsFrom(response.approvals).filter(item => this.conversations.has(item.conversation_id));
    if (JSON.stringify(asked) !== JSON.stringify(this.peerApprovals)) {
      this.peerApprovals = asked;
      this.touch();
    }
    // Answers first: a finished turn refers to its answer.
    const pulls: Array<Promise<void>> = [];
    for (const wire of response.messages) {
      const message = this.applyPeerMessage(wire);
      if (message?.files !== undefined) pulls.push(this.pull(client, message));
      this.ackMessages.push(wire.id);
    }
    // Usually done in a moment, and then the desktop agent can read them at once. Large ones keep copying.
    if (pulls.length > 0) {
      const copied = Promise.all(pulls).catch((error: unknown) => { this.ctx.logger.warn(`could not copy a file the laptop handed over: ${errorText(error)}`); });
      await Promise.race([copied, new Promise<void>(resolve => { setTimeout(resolve, 3_000).unref(); })]);
    }
    const reported = new Set<string>();
    let stopping = false;
    for (const { conversation_id, turn } of response.turns) {
      reported.add(turn.messageId);
      // Stopped or given up here while it was being handed over, so nobody has told the laptop yet.
      const known = this.conversations.get(conversation_id)?.router.turn(turn.messageId, 'laptop');
      if (isOpen(turn.state) && known !== undefined && !isOpen(known.state)) {
        await client.interrupt(conversation_id);
        stopping = true;
      }
      this.applyPeerTurn(conversation_id, turn);
      if (!isOpen(turn.state)) this.ackTurns.push({ conversation_id, message_id: turn.messageId });
    }
    await this.forgetDeleted(client);
    this.failForgottenTurns(reported);
    await this.informLaptop(client);
    // Results must be on disk before the laptop is told it can forget them.
    await Promise.all([...this.conversations.values()].map(managed => managed.store.flush()));
    // A message that waits for the desktop's answer should not wait for the model afterwards.
    const waiting = [...this.conversations.values()].some(({ router }) => router.openTurns('laptop').some(turn => turn.state === 'queued'));
    if ((waiting || Date.now() < this.prewarmUntil) && response.model.state === 'none') await client.prepare();
    if (response.model.state === 'ready') this.prewarmUntil = 0;
    // The laptop does one thing at a time, so what it was just told to stop ends first.
    if (!stopping) await this.deliverQueued(client);
  }

  /** The desktop has answered a message to both, and the laptop is still working on it. So that it need not say the same. */
  private async informLaptop(client: PeerClient): Promise<void> {
    for (const { config, router } of this.conversations.values()) {
      const working = new Set(router.openTurns('laptop').filter(turn => turn.state === 'working').map(turn => turn.messageId));
      const answers = router.pending('laptop').filter(message => message.sender === 'desktop' && message.replyTo !== undefined
        && working.has(message.replyTo) && router.message(message.replyTo)?.audience === 'both');
      if (answers.length === 0) continue;
      try {
        await client.inform(config.id, answers);
      } catch (error: unknown) {
        // Then it is told with its next task, as always.
        if (!(error instanceof PeerRejectedError)) throw error;
        continue;
      }
      router.acknowledge('laptop', answers.map(message => message.id));
    }
  }

  private async forgetDeleted(client: PeerClient): Promise<void> {
    for (const id of [...this.deleted]) {
      if (this.config.conversations.some(conversation => conversation.id === id)) continue;
      try {
        await client.forget(id);
      } catch (error: unknown) {
        // A laptop that refuses will refuse again; one that dropped off is asked again later.
        if (!(error instanceof PeerRejectedError)) throw error;
      }
      this.deleted.delete(id);
      // A refused write is still owed, and no reason to stop the exchange.
      await this.saveDeleted().catch((error: unknown) => { this.ctx.logger.warn(`the list of deleted chats is not saved yet: ${errorText(error)}`); });
    }
  }

  private applyPeerMessage(wire: WireMessage): BridgeMessage | undefined {
    const managed = this.conversations.get(wire.conversation_id);
    if (managed === undefined) return undefined;
    const { router } = managed;
    // The laptop may never speak as somebody else, or send anything but messages and answers.
    if (wire.sender !== 'laptop' || !(wire.channel === 'peer' || wire.channel === 'settlement')) {
      this.ctx.logger.warn(`rejected unsafe laptop message ${wire.id}`);
      return undefined;
    }
    if (router.message(wire.id) !== undefined) return undefined;
    const handover = handoverFrom(wire);
    const message = router.add({
      ...this.fromWire(wire),
      ...(handover === undefined ? {} : { files: {
        sources: [], names: handover.items.map(item => item.name), items: handover.items,
        kept: join(this.filesFolder(managed.config.id), 'from-laptop', wire.id), remote: handover.folder,
      } }),
    });
    // A result the desktop agent is waiting for arrives through its own notice instead.
    const asked = wire.channel === 'settlement' && wire.reply_to !== undefined ? router.turn(wire.reply_to, 'laptop') : undefined;
    if (asked?.notify !== true) router.addPending('desktop', message);
    void this.flushDesktopContext(managed);
    this.touch();
    return message;
  }

  private applyPeerTurn(conversationId: string, incoming: TurnRecord): void {
    const router = this.conversations.get(conversationId)?.router;
    if (router === undefined) return;
    const known = router.turn(incoming.messageId, 'laptop')
      ?? router.openTurn({
        // It may only wake the desktop agent when it completes a task of that agent, whatever the laptop says.
        messageId: incoming.messageId, device: 'laptop', origin: incoming.origin, mode: incoming.mode, state: 'working',
        notify: typeof incoming.follows === 'string' && router.turn(incoming.follows, 'laptop')?.notify === true,
      });
    // Already closed here, for example written off as lost or stopped by the person.
    if (!isOpen(known.state) && (known.notified || isOpen(incoming.state))) return;
    const { state, detail, startedAt, finishedAt, settlementId, progress } = incoming;
    const changed = known.state !== state || known.detail !== detail
      || known.progress?.steps !== progress?.steps || known.progress?.tool !== progress?.tool
      || known.progress?.lastActivityAt !== progress?.lastActivityAt;
    if (!changed) return;
    router.updateTurn(incoming.messageId, 'laptop', {
      ...(known.state === state && known.detail === detail ? {} : { state, detail: detail ?? '' }),
      ...(this.concernsLead(router, known, state) ? { notify: true } : {}),
      ...(startedAt === undefined || known.startedAt === startedAt ? {} : { startedAt }),
      ...(finishedAt === undefined ? {} : { finishedAt }),
      ...(settlementId === undefined ? {} : { settlementId }),
      ...(progress === undefined ? {} : { progress }),
    });
    this.touch();
  }

  /**
   * The desktop agent leads when a message goes to both. If the laptop cannot finish its part, for example because it
   * was restarted, that agent has to know, or the work just stands still until the person looks.
   */
  private concernsLead(router: ConversationRouter, turn: TurnRecord, state: TurnRecord['state']): boolean {
    return (state === 'failed' || state === 'interrupted') && turn.origin === 'human' && router.turn(turn.messageId, 'desktop') !== undefined;
  }

  /** The laptop no longer knows a turn it accepted, so its state was reset. Two passes rule out a race. */
  private failForgottenTurns(reported: ReadonlySet<string>): void {
    for (const { router } of this.conversations.values()) {
      for (const turn of router.openTurns('laptop')) {
        if (turn.state === 'queued' || reported.has(turn.messageId)) {
          this.missing.delete(turn.messageId);
          continue;
        }
        const passes = (this.missing.get(turn.messageId) ?? 0) + 1;
        this.missing.set(turn.messageId, passes);
        if (passes < 3) continue;
        this.missing.delete(turn.messageId);
        router.updateTurn(turn.messageId, 'laptop', {
          state: 'interrupted', detail: 'The laptop has no record of this task.', ...(this.concernsLead(router, turn, 'interrupted') ? { notify: true } : {}),
        });
        this.touch();
      }
    }
  }

  /** What the laptop is doing in a chat, or will do next. A message that waits for the desktop's own answer is not among it. */
  laptopWork(id: string): TurnRecord[] {
    const managed = this.require(id);
    return managed.router.openTurns('laptop').filter(turn => !this.waitsForDesktop(managed, turn));
  }

  /** The desktop leads: a message to both reaches the laptop together with that answer, so that the two never do the same work. */
  private waitsForDesktop({ router, binding }: Managed, turn: TurnRecord): boolean {
    const own = router.turn(turn.messageId, 'desktop');
    if (turn.state !== 'queued' || own === undefined || !isOpen(own.state)) return false;
    // A correction of what the laptop was already doing by itself reaches it at once.
    if (router.openTurns('laptop').some(item => item.state !== 'queued' && item.queuedAt < turn.queuedAt && router.message(item.messageId)?.audience !== 'both')) return false;
    return Date.now() - Date.parse(turn.queuedAt) < (binding.running ? LEAD_MS : this.config.peer?.desktopFirstMs ?? 20_000);
  }

  /**
   * While answering a message to both, the desktop agent gave the laptop a task that is not done yet. Its answer so far
   * only says so, and the person gets the result from it. A second answer from the laptop would repeat that.
   */
  private passedOn(router: ConversationRouter, turn: TurnRecord): boolean {
    const own = router.turn(turn.messageId, 'desktop');
    return own?.state === 'completed' && own.startedAt !== undefined && own.finishedAt !== undefined
      && router.openTurns('laptop').some(item => item.origin === 'desktop' && item.queuedAt >= own.startedAt! && item.queuedAt <= own.finishedAt!);
  }

  /** The laptop has one model, so it gets one task at a time. Corrections may join the task they belong to. */
  private async deliverQueued(client: PeerClient): Promise<void> {
    const turns = [...this.conversations.values()].flatMap(managed => managed.router.openTurns('laptop').map(turn => ({ managed, turn })));
    let active = turns.find(item => item.turn.state !== 'queued')?.managed;
    const queued = turns.filter(item => item.turn.state === 'queued')
      .sort((left, right) => left.turn.queuedAt.localeCompare(right.turn.queuedAt));
    /** Chats whose next message is still being listened to. What was written after it waits for it. */
    const listening = new Set<Managed>();
    /** Messages to both that the desktop is still answering. What was written after them goes ahead, but knows of them. */
    const waiting: BridgeMessage[] = [];
    for (const { managed, turn } of queued) {
      if (this.hearing.has(turn.messageId)) listening.add(managed);
      if (listening.has(managed) || (active !== undefined && !(turn.mode === 'steer' && active === managed))) continue;
      const { router, config } = managed;
      const message = router.message(turn.messageId);
      if (message === undefined) {
        router.updateTurn(turn.messageId, 'laptop', { state: 'failed', detail: 'The message no longer exists.' });
        continue;
      }
      if (this.waitsForDesktop(managed, turn)) {
        waiting.push({ ...message, id: `${message.id}.ahead` });
        if (turn.detail === AFTER_DESKTOP) continue;
        router.updateTurn(turn.messageId, 'laptop', { detail: AFTER_DESKTOP });
        this.touch();
        continue;
      }
      if (message.audience === 'both' && this.passedOn(router, turn)) {
        // It still learns what the person wrote, together with that task.
        router.addPending('laptop', message);
        router.updateTurn(turn.messageId, 'laptop', { state: 'completed', notified: true, detail: PASSED_ON });
        this.touch();
        continue;
      }
      await managed.attaching;
      const pending = this.toTell(router, 'laptop');
      const { told: context, cut } = recentContext(
        [...pending, ...waiting.filter(item => item.conversationId === config.id)].sort((left, right) => left.sequence - right.sequence), `${TRANSCRIPT}, in this chat's folder`,
      );
      let names: string[] | undefined;
      const sent = pending.map(item => item.id);
      try {
        if (message.files !== undefined) names = await this.uploadFiles(client, config.id, message.files.sources);
        // For its own tasks the desktop agent chooses the files, and a correction must not pull them from under running work.
        if (turn.origin === 'human' && turn.mode !== 'steer') names = [...names ?? [], ...await this.sendProjects(client, managed)];
        const along = await this.sendAlong(client, config.id, context);
        if (cut) await client.upload(config.id, await this.writeTranscript(managed));
        // Stopped, or its chat deleted, while the files were copied.
        if (!isOpen(router.turn(turn.messageId, 'laptop')!.state)) continue;
        await client.deliver({
          conversation: { id: config.id, title: config.title, sessionId: config.peerSessionId ?? `${config.id}-laptop` },
          message: toWire(message), context: limitMedia(context, MAX_MEDIA_CHARS - (message.dataBase64?.length ?? 0)).map(toWire),
          mode: turn.mode, origin: turn.origin, context_files: along,
          ...(names === undefined || names.length === 0 ? {} : { files: names }),
        });
      } catch (error: unknown) {
        // A missing local file or a refusal will not get better by trying again; a lost connection may.
        if (!(error instanceof PeerRejectedError || error instanceof RequestError)) throw error;
        router.updateTurn(turn.messageId, 'laptop', { state: 'failed', detail: error.message });
        this.touch();
        continue;
      }
      router.acknowledge('laptop', sent);
      if (isOpen(router.turn(turn.messageId, 'laptop')!.state)) router.updateTurn(turn.messageId, 'laptop', { state: 'delivered', detail: 'The laptop has the task.' });
      active = managed;
      this.touch();
    }
  }

  /**
   * To check an answer of the desktop, or to go on with it, the laptop needs the files it names, and also what the
   * person sent to the desktop. They get folders of their own there, so that they never replace what the laptop has made.
   */
  private async sendAlong(client: PeerClient, conversationId: string, context: readonly BridgeMessage[]): Promise<Record<string, string[]>> {
    const names: Record<string, string[]> = {};
    let left = MAX_ALONG_BYTES;
    for (const { id, sender, files } of [...context].reverse()) {
      if (sender === 'laptop' || files?.kept === undefined) continue;
      for (const { name, size } of files.items ?? []) {
        const path = inside(files.kept, name);
        if (size > left || !existsSync(path)) continue;
        left -= size;
        const target = `from-${sender}/${name}`;
        // The newest version is the one to look at.
        if (Object.values(names).flat().includes(target)) continue;
        await client.upload(conversationId, { path, name: target, size });
        (names[id] ??= []).push(target);
      }
    }
    return names;
  }

  private async uploadFiles(client: PeerClient, conversationId: string, sources: readonly string[]): Promise<string[]> {
    const files = (await Promise.all(sources.map(source => listFiles(source)))).flat();
    for (const file of files) await client.upload(conversationId, file);
    return files.map(file => file.name);
  }

  /** Time-based work that must happen whether or not the laptop is reachable. */
  private sweep(): void {
    const ttl = (this.config.peer?.queueTtlMinutes ?? 60) * 60_000;
    const away = this.link !== undefined && !this.link.online;
    const goneFor = away ? Date.now() - (this.laptopSeenAt ?? this.startedAt) : 0;
    for (const managed of this.conversations.values()) {
      for (const turn of managed.router.openTurns('laptop')) {
        // Waiting behind other work while the laptop is there does not count.
        if (turn.state === 'queued' && away && Date.now() - Math.max(Date.parse(turn.queuedAt), this.laptopSeenAt ?? 0) > ttl) {
          managed.router.updateTurn(turn.messageId, 'laptop', {
            state: 'expired', detail: 'Not delivered: the laptop was unavailable for too long. Nothing was run.',
          });
          this.touch();
        }
      }
      void this.notifyDesktop(managed);
      if (goneFor > LOST_AFTER_MS) void this.reportLost(managed, goneFor);
    }
  }

  // ---- telling the desktop agent ----

  private dueResults(managed: Managed): TurnRecord[] {
    return managed.router.turns('laptop').filter(turn => !isOpen(turn.state) && turn.notify && !turn.notified);
  }

  private report(managed: Managed, turn: TurnRecord): LaptopReport {
    const answer = turn.settlementId === undefined ? undefined : managed.router.message(turn.settlementId);
    const started = turn.startedAt ?? turn.queuedAt;
    const { kept, items = [] } = answer?.files ?? {};
    const files = kept === undefined ? [] : items.map(item => join(kept, item.name)).filter(path => existsSync(path));
    return {
      messageId: turn.messageId,
      outcome: turn.state,
      text: answer?.text ?? '',
      ...(turn.detail === undefined || turn.detail === '' ? {} : { detail: turn.detail }),
      ...(this.concernsLead(managed.router, turn, turn.state) ? { asked: managed.router.message(turn.messageId)?.text ?? '' } : {}),
      ...(turn.progress === undefined ? {} : { steps: turn.progress.steps }),
      ...(files.length === 0 ? {} : { files }),
      ...(turn.finishedAt === undefined ? {} : { seconds: Math.max(0, Math.round((Date.parse(turn.finishedAt) - Date.parse(started)) / 1_000)) }),
    };
  }

  /** Wake the desktop agent with finished laptop work, unless a tool call is already collecting it. */
  private async notifyDesktop(managed: Managed): Promise<void> {
    const { router, config } = managed;
    if (this.disposed || managed.waiters > 0 || this.notifying.has(config.id) || this.dueResults(managed).length === 0) return;
    this.notifying.add(config.id);
    try {
      // Never load a desktop model just to deliver a result; it keeps until one is running.
      const local = this.gate === undefined || await this.usesOtherProvider(managed) ? undefined : await this.gate.status();
      if (local !== undefined && local.state !== 'ready') {
        this.setNotice(managed, 'The laptop is done. The desktop agent will pick it up once a desktop model is loaded.');
        return;
      }
      const due = managed.waiters > 0 ? [] : this.dueResults(managed);
      if (due.length === 0) return;
      const reports = due.map(turn => this.report(managed, turn));
      const text = describeReports(reports);
      const notice: BridgeMessage = {
        id: `${due[0]!.messageId}.result`, sequence: 0, conversationId: config.id, sender: 'laptop', kind: 'text',
        text, rawText: text, createdAt: new Date().toISOString(), audience: 'desktop', channel: 'internal',
      };
      this.setNotice(managed, undefined);
      await managed.binding.submit({
        message: notice, context: [], steer: true, attempt: String(Date.now()),
        selection: local === undefined ? undefined : { provider: local.provider!, model: local.model! },
      });
      for (const turn of due) router.updateTurn(turn.messageId, 'laptop', { notified: true });
      this.touch();
    } catch (error: unknown) {
      this.ctx.logger.warn(`could not wake the desktop agent: ${errorText(error)}`);
    } finally {
      this.notifying.delete(config.id);
    }
  }

  /** Tell the desktop agent once when the laptop disappears mid-task. The task stays open in case it returns. */
  private async reportLost(managed: Managed, goneFor: number): Promise<void> {
    const turn = managed.router.openTurns('laptop').find(item => item.notify && item.state !== 'queued');
    if (turn === undefined || this.lostNotified.has(turn.messageId) || managed.waiters > 0) return;
    try {
      const local = this.gate === undefined || await this.usesOtherProvider(managed) ? undefined : await this.gate.status();
      // Without a model it is told later, like a result. Another pass may have told it meanwhile.
      if ((local !== undefined && local.state !== 'ready') || this.lostNotified.has(turn.messageId)) return;
      this.lostNotified.add(turn.messageId);
      const text = `[Laptop notice] The laptop has been unreachable for ${Math.round(goneFor / 60_000)} minutes while working on your task. `
        + 'If it comes back you will get the result automatically. Tell the human, and do not resend the task.';
      await managed.binding.submit({
        message: {
          id: `${turn.messageId}.lost`, sequence: 0, conversationId: managed.config.id, sender: 'laptop', kind: 'text',
          text, rawText: text, createdAt: new Date().toISOString(), audience: 'desktop', channel: 'internal',
        },
        context: [], steer: true, selection: local === undefined ? undefined : { provider: local.provider!, model: local.model! },
      });
    } catch (error: unknown) {
      this.ctx.logger.warn(`could not report the lost laptop: ${errorText(error)}`);
    }
  }

  /** Give a loaded desktop session what it missed, so typing in the harness also has the latest chat. */
  private async flushDesktopContext(managed: Managed): Promise<void> {
    // While its session is not loaded, nobody would hear it. The next turn brings everything along.
    if (this.config.device !== 'desktop' || managed.binding.live() === undefined || this.toTell(managed.router, 'desktop').length === 0) return;
    // An imminent bridge turn carries the same context itself.
    if (managed.router.openTurns('desktop').some(turn => turn.state === 'preparing' || turn.state === 'queued')) return;
    const context = this.toTell(managed.router, 'desktop');
    managed.router.acknowledge('desktop', context.map(message => message.id));
    try {
      if (await managed.binding.inject(await this.ownContext(managed, context))) return;
    } catch (error: unknown) {
      this.ctx.logger.warn(`could not add chat context: ${errorText(error)}`);
    }
    for (const message of context) managed.router.addPending('desktop', message);
  }

  private resetAttendance(managed: Managed): void {
    managed.unattendedTasks = 0;
    this.setNotice(managed, undefined);
  }

  private setNotice(managed: Managed, notice: string | undefined): void {
    if (managed.notice === notice) return;
    if (notice === undefined) delete managed.notice;
    else managed.notice = notice;
    this.touch();
  }

  // ---- plumbing ----

  private async addConversation(config: ConversationConfig, restart?: Restart): Promise<Managed> {
    const { device } = this.config;
    const store = new JsonRouterStore(join(this.config.dataDir, `${config.id}.json`));
    const state = await store.load();
    const router = new ConversationRouter({
      ...(state === undefined ? {} : { state }),
      onChange: next => { void store.save(next).catch(error => { this.ctx.logger.warn(`state save failed: ${errorText(error)}`); }); },
    });
    const presets = this.ctx.get('agentPresets');
    const binding: SessionBinding = new SessionBinding(this.ctx.agents, {
      device,
      sessionId: brandString<SessionId>(config.sessionId),
      cwd: config.cwd,
      ...(config.provider === undefined || config.model === undefined ? {} : {
        agentOptions: { provider: config.provider, model: config.model, ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }) },
      }),
      ...(presets === undefined ? {} : { presets }),
      ...(this.config.preset === undefined ? {} : { preset: this.config.preset }),
      attachments: this.ctx.attachments,
      beforeTurn: () => this.unarchive(config),
      onCreated: agent => {
        this.remember(managed);
        void this.fileSession(agent, config);
      },
      onStarted: ids => {
        for (const id of ids) router.updateTurn(id, device, { state: 'working', detail: '' });
        this.touch();
      },
      onProgress: (ids, progress) => {
        for (const id of ids) router.updateTurn(id, device, { progress });
        this.touch();
      },
      onContinued: (turn, startedBy) => this.openFollowUp(managed, turn, startedBy),
      onSettled: settled => { this.onSettled(managed, settled); },
      onRestarting: ids => {
        for (const id of ids) {
          const steps = router.turn(id, device)?.progress?.steps ?? 0;
          router.updateTurn(id, device, { progress: { steps, tool: RESTART_TOOL, lastActivityAt: new Date().toISOString() }, detail: 'Restarting what it runs on. It goes on afterwards.' });
        }
        this.touch();
      },
      isBridged: id => router.message(id) !== undefined,
      isOpen: id => isOpen(router.turn(id, device)?.state ?? 'cancelled'),
      isStale: id => router.message(id) !== undefined && !isOpen(router.turn(id, device)?.state ?? 'cancelled'),
    });
    const managed: Managed = {
      config, router, store, binding, sentProjects: new Map(), chain: Promise.resolve(), unattendedTasks: 0, waiters: 0, lastOrigin: { origin: 'human', notify: false },
    };
    // Whatever was running here died with the previous process. Report it instead of silently rerunning it.
    // Unless its agent wanted the restart: then its session is told that it can go on, and with it what it was working on.
    const open = this.restarts?.pending(config.sessionId) === true ? [] : router.openTurns(device).map(turn => turn.messageId);
    const back = restart !== undefined && open.includes(restart.task) ? router.message(restart.task) : undefined;
    this.finishLocalTurn(managed, open.filter(id => id !== back?.id), back !== undefined ? { state: 'completed' } : {
      state: 'interrupted', detail: `The ${device} harness restarted before finishing.`,
    });
    this.conversations.set(config.id, managed);
    if (back !== undefined) {
      const text = `[The ${device} has restarted, as you wanted. Go on in this chat where you were.]\nYour note: ${restart!.note}`;
      this.startLocalTurn(managed, { ...back, sender: otherDevice(device), kind: 'text', text, rawText: text, audience: device, channel: 'internal' }, true);
    }
    return managed;
  }

  /**
   * A session was made for this chat. If the person has deleted an earlier one
   * in the harness, the agent is told what was said before, like one that joins late.
   */
  private remember({ router }: Managed): void {
    const { device } = this.config;
    for (const message of router.history()) {
      // What still waits for an answer reaches the agent by itself.
      if (!isOpen(router.turn(message.id, device)?.state ?? 'cancelled')) router.addPending(device, message);
    }
  }

  /** List a session the chat app created next to the person's own, so they can continue it in the harness. */
  private async fileSession(agent: Agent, config: ConversationConfig): Promise<void> {
    // Both services belong to the web app and are absent in other deployments.
    const services = this.ctx as { get(name: string): unknown };
    const workspaces = services.get('workspaceRegistry') as {
      resolveByPath(path: string): Promise<{ attachSession(id: SessionId): Promise<void> } | undefined>;
    } | undefined;
    const titles = services.get('sessionTitle') as { rename(session: Agent['session'], title: string): unknown } | undefined;
    try {
      titles?.rename(agent.session, config.title);
      await (await workspaces?.resolveByPath(config.cwd))?.attachSession(agent.id);
    } catch (error: unknown) {
      this.ctx.logger.warn(`could not list the chat's session in the harness: ${errorText(error)}`);
    }
  }

  /**
   * A chat's session that the person has archived in the harness returns to its
   * list when the chat goes on, as in any messenger. The harness starts no turn in an archived one.
   */
  private async unarchive({ sessionId }: ConversationConfig): Promise<void> {
    const workspaces = (this.ctx as { get(name: string): unknown }).get('workspaceRegistry') as {
      readonly archivedSessionIds: readonly string[];
      unarchiveSession(id: SessionId): Promise<void>;
    } | undefined;
    try {
      if (workspaces?.archivedSessionIds.includes(sessionId) === true) await workspaces.unarchiveSession(brandString<SessionId>(sessionId));
    } catch (error: unknown) {
      this.ctx.logger.warn(`could not bring back the chat's session: ${errorText(error)}`);
    }
  }

  private async ensurePeerConversation(peer: TurnDelivery['conversation']): Promise<Managed> {
    const known = this.conversations.get(peer.id);
    if (known !== undefined) return known;
    if (this.bySession(peer.sessionId) !== undefined) throw new RequestError(409, `session already assigned to a conversation: ${peer.sessionId}`);
    const managed = await this.addConversation({ id: peer.id, sessionId: peer.sessionId, title: peer.title || 'Shared chat', cwd: this.defaultCwd() });
    await this.saveRegistry();
    return managed;
  }

  private fromWire(wire: WireMessage): Omit<BridgeMessage, 'sequence' | 'status'> {
    return {
      id: wire.id,
      conversationId: wire.conversation_id,
      sender: wire.sender,
      kind: wire.kind,
      text: wire.text,
      rawText: wire.raw_text ?? wire.text,
      createdAt: wire.created_at ?? new Date().toISOString(),
      audience: wire.audience ?? 'both',
      ...(wire.channel === undefined ? {} : { channel: wire.channel }),
      ...(wire.mime === undefined ? {} : { mime: wire.mime }),
      ...(wire.data_base64 === undefined ? {} : { dataBase64: wire.data_base64 }),
      ...(wire.heard === undefined ? {} : { heard: wire.heard }),
      ...(wire.reply_to === undefined ? {} : { replyTo: wire.reply_to }),
      ...(wire.needs_you === true ? { needsYou: true } : {}),
    };
  }

  private bySession(sessionId: string): Managed | undefined {
    for (const managed of this.conversations.values()) if (managed.config.sessionId === sessionId) return managed;
    return undefined;
  }

  private require(id: string): Managed {
    const managed = this.conversations.get(id);
    if (managed === undefined) throw new RequestError(404, `conversation not found: ${id}`);
    return managed;
  }

  private defaultCwd(): string {
    return this.config.defaultCwd ?? this.config.conversations[0]?.cwd ?? process.cwd();
  }

  private touch(): void {
    this.activityVersion += 1;
    for (const waiter of [...this.activityWaiters]) waiter();
  }

  private async readRegistry(): Promise<ConversationConfig[] | undefined> {
    const value = await readJson(this.registry.filePath);
    if (value === undefined) return undefined;
    const entries = Array.isArray(value) ? value : [value];
    if (!entries.every(isConversationConfig)) throw new Error('invalid conversation registry');
    return entries;
  }

  private saveDeleted(): Promise<void> {
    return this.tombstones.save([...this.deleted]);
  }

  private saveRegistry(): Promise<void> {
    return this.registry.save([...this.conversations.values()].map(managed => managed.config));
  }

  /** Put a chat's history into the bin, where it stays for a week from now. */
  private async putAway(path: string): Promise<void> {
    const bin = join(this.config.dataDir, 'deleted');
    const now = new Date();
    try {
      await utimes(path, now, now);
    } catch (error: unknown) {
      // A chat without messages has no history.
      if (isRecord(error) && error.code === 'ENOENT') return;
      throw error;
    }
    await mkdir(bin, { recursive: true });
    await moveFile(path, join(bin, basename(path)));
  }

  /** Clear away what is left of chats that are gone: their deletion was cut off, a copy was still running, or a file was in use. */
  private async removeOrphans(): Promise<void> {
    const warn = (error: unknown): void => { this.ctx.logger.warn(`could not clear away what is left of a deleted chat: ${errorText(error)}`); };
    const root = dirname(this.filesFolder('any'));
    const known = new Set([...this.conversations.keys()].map(id => basename(this.filesFolder(id))));
    for (const item of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      // Only names this bridge gives: the first eight characters of a chat's id.
      if (!item.isDirectory() || !/^[0-9a-f]{8}$/.test(item.name) || known.has(item.name)) continue;
      await rm(join(root, item.name), { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }).catch(warn);
    }
    for (const name of await readdir(this.config.dataDir)) {
      const id = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/.exec(name)?.[1];
      if (id !== undefined && !this.conversations.has(id)) await this.putAway(join(this.config.dataDir, name)).catch(warn);
    }
  }

  /** Empty the bin of chats deleted more than a week ago. */
  private async purgeDeleted(): Promise<void> {
    const archive = join(this.config.dataDir, 'deleted');
    const files = await readdir(archive).catch(() => []);
    for (const file of files) {
      const path = join(archive, file);
      const { mtimeMs } = await stat(path);
      if (Date.now() - mtimeMs > DELETED_KEPT_MS) await rm(path, { force: true });
    }
  }
}

/** Whether somebody has asked the person for something since they last wrote. */
function waitsForPerson(messages: readonly BridgeMessage[]): boolean {
  const since = messages.slice(messages.findLastIndex(({ sender }) => sender === 'human') + 1);
  return since.some(({ sender, needsYou, choices }) => needsYou === true || (isGuest(sender) && choices !== undefined));
}

const ONLY_THE_OWNER = 'Only you can allow this, with Face ID or your password.';

/**
 * A guard can demand a proof that an "allow" comes from the owner and not from
 * a program on the same computer. It says what has to be signed, and checks
 * the answer itself. A demand that nobody can understand can never be met.
 * It lies in a map of its own, because the harness refuses a request that
 * carries anything but plain data.
 */
function ownerOf(request: ApprovalRequestEvent): { readonly owner?: OwnerRequest; readonly proves: (proof: unknown) => boolean } {
  const demands = (globalThis as { readonly [key: symbol]: unknown })[Symbol.for('owner-lock')];
  const owner: unknown = demands instanceof WeakMap ? demands.get(request) : undefined;
  if (owner === undefined) return { proves: () => true };
  const demand = isOwnerRequest(owner) ? { request: owner.request, text: owner.text } : { request: '', text: '' };
  const check = isRecord(owner) && isOwnerRequest(owner) && typeof owner.check === 'function' ? owner.check as (proof: unknown) => unknown : undefined;
  return { owner: demand, proves: proof => {
    try {
      return check?.call(owner, proof) === '';
    } catch {
      return false;
    }
  } };
}

/**
 * The title of the reminder that a request to delete one is about, as the harness itself gave it when it was made or
 * listed. Nobody can judge a number like `schedule-0a1b2c3d…`.
 */
function reminderOf(request: ApprovalRequestEvent): string | undefined {
  if (request.toolName !== 'schedule_delete') return undefined;
  const id = /schedule-[0-9a-f-]+/.exec(describeCall(request))?.[0];
  if (id === undefined) return undefined;
  const events = [...request.agent.session.snapshotEvents()].reverse();
  const calls = new Set(events.flatMap(event => event.type === 'tool/call' && event.data.name.startsWith('schedule_') ? [event.data.callId] : []));
  for (const event of events) {
    if (event.type !== 'tool/result' || !calls.has(event.data.message.toolCallId)) continue;
    const text = event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('');
    if (!text.includes(id)) continue;
    try {
      const reminder = [JSON.parse(text) as unknown].flat().find(item => isRecord(item) && item.id === id);
      if (isRecord(reminder) && typeof reminder.title === 'string' && reminder.title.trim() !== '') return reminder.title.trim();
    } catch { /* written for people, not as data */ }
  }
  return undefined;
}

/** Why the agent wants it, for a small screen. The command itself is shown below, always in full. */
function reasonOf(request: ApprovalRequestEvent): string {
  const reason = (request.reason ?? '').replace(describeCall(request), '').trim();
  return /\bWhy: (.+)/s.exec(reason)?.[1]?.trim() ?? reason;
}

/** The command or arguments of the tool call a request is about. */
function describeCall(request: ApprovalRequestEvent): string {
  const events = request.agent.session.snapshotEvents();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type !== 'tool/call' || event.data.callId !== request.callId) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data.arguments);
    } catch {
      return event.data.arguments;
    }
    return isRecord(parsed) && typeof parsed.command === 'string' ? parsed.command : JSON.stringify(parsed, null, 2);
  }
  return '';
}

const OUTCOME_TEXT: Partial<Record<TurnRecord['state'], string>> = {
  completed: 'finished',
  failed: 'failed',
  interrupted: 'was interrupted',
  cancelled: 'was stopped',
  expired: 'was never delivered',
};

/** One model-facing account of finished laptop work. */
export function describeReports(reports: readonly LaptopReport[]): string {
  // Several messages can be answered by one turn, for example a task and a correction to it.
  const seen = new Set<string>();
  return reports.flatMap(report => {
    const key = `${report.outcome}\n${report.text}\n${report.detail ?? ''}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const facts = [
      report.seconds === undefined ? '' : `${report.seconds}s`,
      report.steps === undefined ? '' : `${report.steps} steps`,
    ].filter(Boolean).join(', ');
    return [[
      `[Laptop task ${OUTCOME_TEXT[report.outcome] ?? report.outcome}${facts === '' ? '' : ` (${facts})`}]`,
      report.detail,
      report.asked === undefined ? undefined : `It was working on what the human wrote to both of you: "${report.asked.replace(/\s+/g, ' ').slice(0, 200)}". Its session still has everything it did. `
        + 'If the human still needs that work, give it the next step with laptop_send, or finish it yourself. If not, end your turn without writing anything.',
      report.text === '' && report.outcome === 'completed' ? 'It ended without a final message. Ask it for a summary if you need one.' : report.text,
      report.files === undefined ? '' : filesHere(report.files).slice(1),
    ].filter(Boolean).join('\n')];
  }).join('\n\n');
}
