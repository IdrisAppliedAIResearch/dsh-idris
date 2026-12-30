/** Finds, waits for, and starts the model behind one device's agent. */

import { randomUUID } from 'node:crypto';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ModelSelection } from '@deepseek-ai/dsh-agent';
import type { ShellExecutor } from '@deepseek-ai/dsh-shell';
import type { DesktopModelConfig, ModelControlConfig, ModelRouteConfig } from './config.ts';
import { isRecord } from './store.ts';

export interface ModelStatus {
  readonly state: 'none' | 'loading' | 'ready';
  readonly provider?: string;
  readonly model?: string;
}

export interface ModelGate {
  status(): Promise<ModelStatus>;
  /** Return a ready model, starting one when none is loaded. */
  ensure(): Promise<ModelSelection>;
  /** Unload the model, when this device supports it. */
  release?(): Promise<void>;
  /** Unload it only if this gate loaded it and none of these addresses, whose services may be using it, answers. */
  releaseOwn?(sharedWith: readonly string[]): Promise<void>;
  /** Start a frozen model again, for an agent that has waited for it for a while. True if it was. One that is gone stays off: the person may have stopped it. */
  thaw?(): Promise<boolean>;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms); });
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** So long a model that was frozen is not started again a second time. */
const ONE_THAW_MS = 30 * 60_000;

/** Share one in-flight start between every caller. */
class SingleFlight<T> {
  private current: Promise<T> | undefined;

  run(task: () => Promise<T>): Promise<T> {
    this.current ??= task().finally(() => { this.current = undefined; });
    return this.current;
  }
}

/** Run one fixed, deployment-owned script, and fail with what it says. */
export async function runScript(shell: ShellExecutor | undefined, path: string, args: readonly string[], timeoutMs: number, label: string): Promise<void> {
  if (shell === undefined) throw new Error(`the shell for the ${label} is unavailable`);
  const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`;
  const execution = await shell.execute(shell.resolve({ command: ['&', quote(path), ...args.map(quote)].join(' '), timeoutMs, workdir: dirname(path) }));
  const result = await execution.result();
  if (result.exitCode === 0) return;
  const output = (result.stderr.text || result.stdout.text).replace(/\s+/g, ' ').trim().slice(0, 400);
  throw new Error(`the ${label} failed (${result.exitCode ?? 'timeout'}): ${output}`);
}

/** Laptop models: one fixed script switches the single resident model. */
export class ScriptModelGate implements ModelGate {
  private readonly starting = new SingleFlight<ModelSelection>();
  private launching = false;
  /** What the server said about its work when it was last asked for a waiting agent, and since when it says that. */
  private standstill: { readonly work: string; readonly since: number } | undefined;
  private thawedAt = 0;

  /** `marker` is a file that exists while the loaded model is one this gate loaded, and not the human. A restarted harness still sees it. */
  constructor(private readonly control: ModelControlConfig, private readonly shell: () => ShellExecutor | undefined, private readonly marker: string) {}

  private get own(): boolean { return existsSync(this.marker); }

  private set own(value: boolean) {
    if (value) writeFileSync(this.marker, '');
    else rmSync(this.marker, { force: true });
  }

  async status(): Promise<ModelStatus> {
    const states = await Promise.all(this.control.routes.map(async route => ({ route, state: await probe(route) })));
    const same = (route: ModelRouteConfig): boolean => route.healthUrl === this.control.defaultRoute.healthUrl;
    const ready = states.filter(item => item.state === 'ready').map(item => item.route);
    const chosen = ready.find(same) ?? ready[0];
    if (chosen !== undefined) return { state: 'ready', provider: chosen.provider, model: chosen.model };
    const loading = states.find(item => item.state === 'loading')?.route;
    if (loading !== undefined) {
      if (!this.launching) this.own = false;
      return { state: 'loading', provider: loading.provider, model: loading.model };
    }
    return this.launching
      ? { state: 'loading', provider: this.control.defaultRoute.provider, model: this.control.defaultRoute.model }
      : { state: 'none' };
  }

  ensure(): Promise<ModelSelection> {
    return this.starting.run(async () => {
      const deadline = Date.now() + (this.control.timeoutMs ?? 240_000);
      let current = await this.status();
      // A loading model must be waited for: running the switch script would tear it down.
      const absent = current.state === 'none';
      if (absent) {
        this.launching = true;
        try {
          await this.switchModel(this.control.args ?? []);
        } finally {
          this.launching = false;
        }
        current = await this.status();
      }
      while (current.state !== 'ready') {
        if (Date.now() >= deadline) throw new Error('the local model did not become healthy in time');
        await sleep(this.control.pollIntervalMs ?? 2_000);
        current = await this.status();
      }
      if (absent) this.own = true;
      return { provider: current.provider!, model: current.model! };
    });
  }

  async release(): Promise<void> {
    if (this.control.releaseArgs === undefined) return;
    await this.switchModel(this.control.releaseArgs);
    this.own = false;
  }

  async releaseOwn(sharedWith: readonly string[]): Promise<void> {
    if (!this.own || (await Promise.all(sharedWith.map(answers))).includes(true)) return;
    await this.release();
  }

  /**
   * After an update of the graphics driver, a model server still calls itself healthy and takes requests, but computes
   * nothing any more. The harness repeats the request that ends with it, so the agent goes on where it was.
   */
  async thaw(): Promise<boolean> {
    const { state, provider } = await this.status();
    const route = this.control.routes.find(item => item.provider === provider);
    const work = state !== 'ready' || route === undefined ? undefined : await workOf(route);
    if (work === undefined || work !== this.standstill?.work) {
      this.standstill = work === undefined ? undefined : { work, since: Date.now() };
      return false;
    }
    if (Date.now() - this.standstill.since < (this.control.frozenAfterMs ?? 60_000) || this.control.releaseArgs === undefined) return false;
    // If that did not help, once more would not either, and every time the model loses what it has read so far.
    if (Date.now() - this.thawedAt < ONE_THAW_MS) return false;
    this.standstill = undefined;
    this.thawedAt = Date.now();
    const { own } = this;
    await this.release();
    await this.ensure();
    this.own = own;
    return true;
  }

  private async switchModel(args: readonly string[]): Promise<void> {
    await runScript(this.shell(), this.control.scriptPath, args, this.control.timeoutMs ?? 240_000, 'model script');
  }
}

/** Whether anything responds at an address, whatever it says. */
async function answers(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_500) });
    await response.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

/**
 * How far a llama-server is with what it computes, or undefined when it is idle or does not say. While it computes, it
 * answers within seconds. One that never does stands still as well.
 */
async function workOf(route: ModelRouteConfig): Promise<string | undefined> {
  try {
    const response = await fetch(new URL('/slots', route.healthUrl), { signal: AbortSignal.timeout(4_000) });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const slots: unknown = await response.json();
    const busy = Array.isArray(slots) ? slots.filter(slot => isRecord(slot) && slot.is_processing === true) as Record<string, unknown>[] : [];
    const work = busy.map(slot => [slot.id_task, slot.n_prompt_tokens_processed, slot.next_token]);
    // Strata only says that it is busy, not how far it is. That looks the same all the time, also in the middle of good work.
    return work.length === 0 || work.some(([, read, next]) => read === undefined && next === undefined) ? undefined : JSON.stringify(work);
  } catch (error: unknown) {
    return error instanceof Error && error.name === 'TimeoutError' ? 'no answer' : undefined;
  }
}

/** A 503 from llama-server means "loading", which is not the same as stopped. */
async function probe(route: ModelRouteConfig): Promise<ModelStatus['state']> {
  try {
    const response = await fetch(route.healthUrl, { signal: AbortSignal.timeout(1_500) });
    await response.body?.cancel();
    if (response.ok) return 'ready';
    return response.status === 503 ? 'loading' : 'none';
  } catch {
    return 'none';
  }
}

/** Desktop models: whatever Desktop Controls has loaded, or its default when nothing is. */
export class DesktopModelGate implements ModelGate {
  private readonly starting = new SingleFlight<ModelSelection>();

  constructor(private readonly config: DesktopModelConfig) {}

  async status(): Promise<ModelStatus> {
    let value: unknown;
    try {
      const response = await fetch(this.config.runningUrl, { signal: AbortSignal.timeout(2_000) });
      if (!response.ok) return { state: 'none' };
      value = await response.json();
    } catch {
      return { state: 'none' };
    }
    const running = isRecord(value) && Array.isArray(value.running) ? value.running.filter(isRecord) : [];
    const named = running.filter(item => typeof item.model === 'string' && item.model !== '');
    const ready = named.find(item => item.state === undefined || item.state === 'ready');
    if (ready !== undefined) return { state: 'ready', provider: this.config.provider, model: ready.model as string };
    const loading = named[0];
    return loading === undefined
      ? { state: 'none' }
      : { state: 'loading', provider: this.config.provider, model: loading.model as string };
  }

  ensure(): Promise<ModelSelection> {
    return this.starting.run(async () => {
      const deadline = Date.now() + (this.config.timeoutMs ?? 900_000);
      const start = this.config.start;
      let requested = false;
      for (;;) {
        const current = await this.status();
        if (current.state === 'ready') return { provider: current.provider!, model: current.model! };
        if (current.state === 'none') {
          if (start === undefined) throw new Error('no ready model is loaded on desktop');
          if (!requested) requested = await this.requestStart(start.controlUrl, start.model);
          else await this.throwIfStartFailed(start.controlUrl);
        }
        if (Date.now() >= deadline) throw new Error('the desktop model did not become ready in time');
        await sleep(this.config.pollIntervalMs ?? 3_000);
      }
    });
  }

  /** Returns false when Desktop Controls is busy with another action, so the caller retries. */
  private async requestStart(controlUrl: string, model: string): Promise<boolean> {
    const status = await this.controlStatus(controlUrl);
    const response = await fetch(`${controlUrl}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Origin': controlUrl, 'X-Control-Token': String(status.csrf ?? '') },
      body: JSON.stringify({ action: 'start', model, request_id: randomUUID() }),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 409) return false;
    if (!response.ok) throw new Error(`Desktop Controls refused to start the model (${response.status})`);
    return true;
  }

  private async throwIfStartFailed(controlUrl: string): Promise<void> {
    const { job } = await this.controlStatus(controlUrl);
    if (isRecord(job) && job.action === 'start' && job.state === 'error') {
      throw new Error(`the desktop model failed to start: ${String(job.message ?? 'unknown error')}`);
    }
  }

  private async controlStatus(controlUrl: string): Promise<Record<string, unknown>> {
    try {
      const response = await fetch(`${controlUrl}/api/status`, { signal: AbortSignal.timeout(10_000) });
      const value: unknown = await response.json();
      return isRecord(value) ? value : {};
    } catch (error: unknown) {
      throw new Error(`Desktop Controls is not reachable: ${errorText(error)}`);
    }
  }
}
