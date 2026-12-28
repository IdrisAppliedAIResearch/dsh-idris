/** Puts the chat on the tailnet, or the sign-in that stands in front of it. */

import { readFile } from 'node:fs/promises';
import type { ServeConfig } from './config.ts';
import { GuardedProcess } from './link.ts';
import { isRecord } from './store.ts';

const isPort = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0 && Number(value) < 65_536;

/**
 * The port that the tailnet address may lead to. Without a sign-in that is the
 * chat's own. If one is there and it cannot be told where, it is none: nobody
 * gets in rather than everybody.
 */
export async function publicPort(signInFile: string | undefined, port: number): Promise<number | undefined> {
  if (signInFile === undefined) return port;
  try {
    const value = JSON.parse((await readFile(signInFile, 'utf8')).replace(/^\uFEFF/, '')) as unknown;
    if (!isRecord(value) || typeof value.on !== 'boolean') return undefined;
    if (!value.on) return port;
    const door = isRecord(value.doors) ? value.doors.chat : undefined;
    return isPort(door) && door !== port ? door : undefined;
  } catch (error: unknown) {
    return isRecord(error) && error.code === 'ENOENT' ? port : undefined;
  }
}

interface Published { stop(): void }

export interface PublishOptions {
  /** Makes the address lead to a port of this computer, until it is stopped. Replaced in tests. */
  readonly share?: (port: number, onExit: (output: string) => void) => Published;
  /** The port that the address may lead to. Replaced in tests. */
  readonly target?: () => Promise<number | undefined>;
  readonly lookMs?: number;
  readonly retryMs?: number;
}

/** Tailscale may still hold the address for the previous port. */
const SWITCHING_MS = 15_000;

/**
 * Publish the chat on the tailnet while this process runs, and follow the
 * sign-in when it is switched on or off. Running it as the signed-in user
 * matters: a serve session owned by SYSTEM locks everyone else out of the
 * Tailscale CLI.
 */
export function publish(serve: ServeConfig, port: number, warn: (message: string) => void, options: PublishOptions = {}): () => void {
  const { lookMs = 2_500, retryMs = 30_000, target: ask = () => publicPort(serve.signInFile, port) } = options;
  const share = options.share
    ?? ((target, onExit) => new GuardedProcess(serve.command, ['serve', `--https=${serve.httpsPort}`, `http://127.0.0.1:${target}`], onExit));
  /** Where the address leads: nowhere if undefined, and null before the first look. */
  let current: number | undefined | null = null;
  let published: Published | undefined;
  let switchedAt = 0;
  let retryAt = 0;
  let looking = false;
  let stopped = false;
  let mayOpen = false;

  const start = (target: number): void => {
    const mine = share(target, output => {
      if (stopped || published !== mine) return;
      published = undefined;
      retryAt = Date.now() + (Date.now() - switchedAt < SWITCHING_MS ? lookMs : retryMs);
      warn(`tailnet publishing stopped: ${output.slice(-300)}`);
    });
    published = mine;
  };

  const look = async (): Promise<void> => {
    if (looking || stopped) return;
    looking = true;
    try {
      const target = await ask();
      if (stopped) return;
      // A file that is just being replaced looks missing for a moment, and that must not open the chat.
      if (target === port && current !== port && current !== null && !mayOpen) {
        mayOpen = true;
        return;
      }
      mayOpen = false;
      if (target !== current) {
        const old = published;
        published = undefined;
        old?.stop();
        current = target;
        switchedAt = Date.now();
        retryAt = 0;
        if (target === undefined) warn('the chat is not on the tailnet, because its sign-in does not say where it is');
      }
      if (published === undefined && target !== undefined && Date.now() >= retryAt) start(target);
    } finally {
      looking = false;
    }
  };

  void look();
  const timer = setInterval(() => { void look(); }, lookMs);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
    published?.stop();
  };
}
