/**
 * An agent restarts what it runs on, and goes on afterwards in the same session.
 *
 * The harness cannot restart itself and still say how that went. So the call only leaves a job and ends the turn. When the
 * session is at rest, a small program outside the harness does it, and writes down the outcome. Whoever runs then, this
 * harness or the next one, tells the session. Without that the restart works and the work stands still until a person writes
 * "continue".
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import { isRecord, readJson } from './store.ts';

export const RESTART_TOOL = 'restart_service';
/** In the result of a call that ends the turn. */
export const ENDS_TURN = 'as soon as this turn is over';
/** `computer` is this whole PC. Only where nothing else brings its agent back. */
export const RESTART_SERVICES = ['dsh', 'opencode', 'model', 'computer'] as const;
export type RestartService = (typeof RESTART_SERVICES)[number];

export interface RestartConfig {
  /** The program that restarts from outside, `restart.mjs`. The steps for each service are in the script beside it. */
  readonly program: string;
  readonly services: readonly RestartService[];
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    restart: { readonly kind: 'restart'; readonly form: 'notice'; readonly summary: string };
  }
}

/** What the outside program is given, and what this harness needs to go on. */
interface Job {
  readonly id: string;
  readonly service: RestartService;
  /** What the script needs to know, such as which model runs now. */
  readonly detail: string;
  readonly note: string;
  readonly session: string;
  readonly askedAt: number;
  readonly result: string;
  /** The human has agreed that others at work here are cut off. Otherwise it waits for them. */
  readonly othersMayStop?: boolean;
}

interface Outcome {
  readonly state: 'running' | 'done' | 'failed' | 'unknown';
  readonly pid?: number;
  readonly stoppedAt?: number;
  readonly readyAt?: number;
  readonly said?: string;
  readonly problem?: string;
}

/** The parts of `restart.mjs` that are used here as well. */
export interface RestartProgram {
  step(verb: 'check', service: RestartService, detail?: string): Promise<{ readonly ok: boolean; readonly said: string }>;
  report(job: Pick<Job, 'id' | 'service' | 'note'>, outcome: Outcome): string;
  readonly NAMES: Readonly<Record<RestartService, string>>;
}

/** So long a restart waits for others that are at work here. */
const OTHERS_MS = 45 * 60_000;
/** Longer than any model takes to load. */
const PATIENCE_MS = 25 * 60_000;
/** A note from the day before is about something nobody waits for any more. */
const TOO_OLD_MS = 12 * 3_600_000;
/** So many restarts by one session in this time are not work but a circle. */
const CIRCLE = { restarts: 4, withinMs: 30 * 60_000 };

const isService = (value: unknown): value is RestartService => (RESTART_SERVICES as readonly unknown[]).includes(value);
const isJob = (value: unknown): value is Job => isRecord(value) && isService(value.service)
  && ['id', 'detail', 'note', 'session', 'result'].every(key => typeof value[key] === 'string') && typeof value.askedAt === 'number';
const isOutcome = (value: unknown): value is Outcome => isRecord(value) && ['running', 'done', 'failed'].includes(String(value.state));
const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms).unref(); });
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return isRecord(error) && error.code === 'EPERM';
  }
}

/** Start a program that belongs to nobody here: Windows ends everything that a stopped harness has started itself. */
function startOutside(program: string, job: string): Promise<void> {
  const quote = (text: string): string => `'${text.replaceAll("'", "''")}'`;
  const line = [process.execPath, program, job].map(part => `"${part}"`).join(' ');
  const script = `$made = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${quote(line)} }; exit [int]$made.ReturnValue`;
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 60_000 }, error => {
      if (error === null) resolve();
      else reject(new Error(`Windows did not start the program that restarts (${String(error.code ?? error.message)})`));
    });
  });
}

export interface RestartsOptions {
  readonly folder: string;
  /** Load a session and give its agent, whether it belongs to a chat or not. */
  readonly open: (session: SessionId) => Promise<Agent>;
  readonly program?: RestartProgram;
  readonly start?: (program: string, job: string) => Promise<void>;
  readonly pollMs?: number;
}

export class Restarts {
  /** Jobs whose session has not been told yet, by session. */
  private readonly jobs = new Map<string, Job>();
  private readonly launched = new Set<string>();
  private readonly waiting = new Set<string>();
  private program: RestartProgram | undefined;
  private disposed = false;
  private stopListening: (() => unknown) | undefined;

  constructor(private readonly ctx: Context, private readonly config: RestartConfig, private readonly options: RestartsOptions) {
    this.program = options.program;
  }

  get services(): readonly RestartService[] { return this.config.services; }

  /** Whether a session goes on by itself as soon as something is back. */
  pending(session: string): boolean { return this.jobs.has(session); }

  /** Read what was asked for before this harness started. */
  async init(): Promise<void> {
    await mkdir(this.options.folder, { recursive: true });
    const files = await readdir(this.options.folder);
    for (const file of files) {
      if (!/^restart-[0-9a-f]{8}\.json$/.test(file)) continue;
      const job = await readJson(join(this.options.folder, file)).catch(() => undefined);
      if (isJob(job) && Date.now() - job.askedAt < TOO_OLD_MS) this.jobs.set(job.session, job);
      else await rm(join(this.options.folder, file), { force: true });
    }
    const wanted = new Set([...this.jobs.values()].map(job => job.id));
    for (const file of files) if (file.includes('.result') && !wanted.has(file.split('.')[0]!)) await rm(join(this.options.folder, file), { force: true });
    this.stopListening = this.ctx.on('agent/status', ({ agent, status }) => { if (status === 'idle') void this.launch(agent); });
  }

  /** Go on with what was found, once the chats are there. */
  resume(): void {
    for (const job of this.jobs.values()) {
      this.launched.add(job.id);
      void this.follow(job, true);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopListening?.();
  }

  /** What the tool does. Returns the text for the agent; `conclude` ends its turn. */
  async request(agent: Agent, service: RestartService, note: string, agreed: { readonly othersMayStop: boolean; readonly signedIn: boolean }, conclude: () => void, signal: AbortSignal): Promise<string> {
    if (!this.config.services.includes(service)) throw new Error(`${service} cannot be restarted here`);
    const program = await this.load();
    const other = [...this.jobs.values()][0];
    if (other !== undefined) throw new Error(`${program.NAMES[other.service]} is being restarted right now${other.session === agent.id ? ', as you wanted' : ' for another session'}. One at a time.`);
    this.refuseCircle(agent, program.NAMES[service]);
    const { othersMayStop } = agreed;
    const busy = service === 'opencode' ? [] : this.othersAtWork(agent);
    const check = await program.step('check', service, service === 'computer' && agreed.signedIn ? 'force' : undefined);
    if (!check.ok) throw new Error(check.said || 'it may not be restarted right now');
    signal.throwIfAborted();
    const id = `restart-${randomBytes(4).toString('hex')}`;
    const job: Job = { id, service, detail: check.said, note, session: agent.id, askedAt: Date.now(), result: join(this.options.folder, `${id}.result`), othersMayStop };
    await writeFile(this.file(job), JSON.stringify(job, null, 2));
    if (service === 'opencode') {
      // The agent does not run on it, so it can simply wait.
      try {
        await this.start(job);
        const outcome = await this.outcome(job);
        const said = program.report(job, outcome).split('\n')[0]!.replace(/^\[/, '').replace(/ This message is automatic.*$/, '');
        if (outcome.state !== 'done') throw new Error(said);
        return `${said} (${id})`;
      } finally {
        await this.forget(job);
      }
    }
    this.jobs.set(agent.id, job);
    conclude();
    const others = busy.length === 0 || othersMayStop ? '' : ` and ${busy.length === 1 ? 'the other session' : `the ${busy.length} other sessions`} at work here ${busy.length === 1 ? 'is' : 'are'} finished (${busy.join(', ')})`;
    return `${capital(program.NAMES[service])} restarts ${ENDS_TURN}${others}. When it is back, you get a message here with the outcome and your note, and go on. (${id})`;
  }

  /** The agent has come to rest: now nothing of its work is lost. */
  private async launch(agent: Agent): Promise<void> {
    const job = this.jobs.get(agent.id);
    if (job === undefined || this.launched.has(job.id) || this.waiting.has(job.id)) return;
    this.waiting.add(job.id);
    let busy: string[] = [];
    try {
      do {
        // A message that waited may start the next turn at once. Then this comes again when that is over.
        await sleep(busy.length === 0 ? this.options.pollMs ?? 500 : (this.options.pollMs ?? 500) * 4);
        if (this.disposed || agent.status !== 'idle' || this.jobs.get(agent.id) !== job) return;
        busy = job.othersMayStop === true ? [] : this.othersAtWork(agent);
      } while (busy.length > 0 && Date.now() - job.askedAt < OTHERS_MS);
    } finally {
      this.waiting.delete(job.id);
    }
    this.launched.add(job.id);
    if (busy.length > 0) {
      await this.tell(job, { state: 'failed', problem: `others were at work here for ${OTHERS_MS / 60_000} minutes (${busy.join(', ')}), so nothing was restarted. Ask the human whether they may be cut off.` });
      return;
    }
    const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end');
    if (end?.type === 'turn/end' && end.data.reason.kind === 'aborted') {
      // The person pressed stop.
      await this.forget(job);
      return;
    }
    try {
      await this.start(job);
    } catch (error: unknown) {
      await this.tell(job, { state: 'failed', problem: `${errorText(error)}.` });
      return;
    }
    void this.follow(job, false);
  }

  private async start(job: Job): Promise<void> {
    await (this.options.start ?? startOutside)(this.config.program, this.file(job));
  }

  private async follow(job: Job, afterwards: boolean): Promise<void> {
    try {
      await this.tell(job, await this.outcome(job, afterwards));
    } catch (error: unknown) {
      if (!this.disposed) this.ctx.logger.warn(`a session was not told about its restart: ${errorText(error)}`);
    }
  }

  /** Wait for the outside program. One that has ended, or never began, has nothing to say. */
  private async outcome(job: Job, afterwards = false): Promise<Outcome> {
    const pause = this.options.pollMs ?? 500;
    let silent = 0;
    for (const end = Date.now() + PATIENCE_MS; Date.now() < end && !this.disposed; await sleep(pause)) {
      const read = await readJson(job.result).catch(() => undefined);
      if (!isOutcome(read)) {
        // This harness was restarted by somebody else before the turn was over. For the agent that comes to the same.
        if (afterwards && (job.service === 'dsh' || job.service === 'computer')) return { state: 'done' };
        if ((silent += pause) > (afterwards ? 5_000 : 90_000)) return { state: 'unknown', problem: 'the program that should do it never began' };
        continue;
      }
      if (read.state !== 'running') return read;
      if (!alive(read.pid)) {
        // The one from before the restart of the PC is gone. The one that goes on begins in the first minutes.
        if (job.service === 'computer' && (silent += pause) < 3 * 60_000) continue;
        // Its last word may have come in this moment.
        const last = await readJson(job.result).catch(() => undefined);
        return isOutcome(last) && last.state !== 'running' ? last : { state: 'unknown' };
      }
    }
    if (this.disposed) throw new Error('the harness is stopping');
    return { state: 'unknown', problem: 'it has taken more than 25 minutes' };
  }

  private async tell(job: Job, outcome: Outcome): Promise<void> {
    const program = await this.load();
    const name = capital(program.NAMES[job.service]);
    const summary = outcome.state === 'done' ? `${name} has restarted` : outcome.state === 'failed' ? `${name} did not restart` : `${name}: outcome unknown`;
    // Right after a start not everything is there yet that opens a session.
    for (let tries = 0; ; tries += 1) {
      try {
        const agent = await this.options.open(job.session as SessionId);
        agent.followup(createUserMessage({ content: [{ type: 'text', text: program.report(job, outcome) }], source: { kind: 'restart', form: 'notice', summary } }));
        break;
      } catch (error: unknown) {
        if (this.disposed) return;
        if (tries >= 20) { await this.forget(job); throw error; }
        await sleep((this.options.pollMs ?? 500) * 6);
      }
    }
    await this.forget(job);
  }

  private async forget(job: Job): Promise<void> {
    this.jobs.delete(job.session);
    this.launched.delete(job.id);
    await rm(this.file(job), { force: true });
    await rm(job.result, { force: true });
  }

  private file(job: Job): string { return join(this.options.folder, `${job.id}.json`); }

  private async load(): Promise<RestartProgram> {
    return this.program ??= await import(new URL(`file:///${this.config.program.replaceAll('\\', '/')}`).href) as RestartProgram;
  }

  /** Titles of the sessions that a restart would cut off. An agent's own helpers count: it can wait for them. */
  private othersAtWork(own: Agent): string[] {
    return this.ctx.agents.list().filter(agent => agent.id !== own.id && agent.status === 'running').map(agent => {
      const title = agent.session.snapshotEvents().findLast(event => (event.type as string) === 'session/title') as { readonly data?: { readonly title?: unknown } } | undefined;
      return typeof title?.data?.title === 'string' && title.data.title !== '' ? `“${title.data.title}”` : agent.session.header.origin === 'subagent' ? 'a subagent' : 'one without a title';
    });
  }

  private refuseCircle(agent: Agent, name: string): void {
    const since = Date.now() - CIRCLE.withinMs;
    const recent = (agent.session.snapshotEvents() as readonly { readonly type: string; readonly time: number; readonly data: unknown }[])
      .filter(event => event.type === 'user/message' && isRecord(event.data) && isRecord(event.data.source) && event.data.source.kind === 'restart' && event.time > since);
    if (recent.length >= CIRCLE.restarts) throw new Error(`This session has restarted something ${recent.length} times in half an hour. Another restart of ${name} will hardly help: find the cause, or tell the human what you see.`);
  }
}
