import { isAbsolute } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { RESTART_SERVICES, type RestartConfig } from './restart.ts';
import type { Device, Guest } from './router.ts';

export interface ConversationConfig {
  readonly id: string;
  /** The local device's DSH harness conversation/session. */
  readonly sessionId: string;
  /** The peer device's harness conversation/session for a linked chat. */
  readonly peerSessionId?: string;
  readonly title: string;
  readonly cwd: string;
  /** The chat app created the desktop session, so deleting the chat also puts that session away. */
  readonly appCreated?: boolean;
  /** The person's chat with a guest alone. No harness takes part, and nothing said here reaches an agent. */
  readonly with?: Guest;
  readonly createdAt?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly maxTokens?: number;
}

export interface ModelRouteConfig {
  readonly provider: string;
  readonly model: string;
  readonly healthUrl: string;
}

export interface ModelControlConfig {
  /** Fixed, deployment-owned model-control script; message text is never interpolated. */
  readonly scriptPath: string;
  /** Fixed arguments that start the default model, such as `muse`. */
  readonly args?: readonly string[];
  /** Fixed arguments that unload every model, such as `off`. */
  readonly releaseArgs?: readonly string[];
  /** Live routes used to select a healthy model without switching it. */
  readonly routes: readonly ModelRouteConfig[];
  /** Route started when no configured route is healthy. */
  readonly defaultRoute: ModelRouteConfig;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  /** So long a model may stand still over a request before it is started again. A minute if not given. */
  readonly frozenAfterMs?: number;
}

export interface DesktopModelConfig {
  /** Loopback endpoint listing the loaded models. */
  readonly runningUrl: string;
  /** Provider route that serves those models. */
  readonly provider: string;
  /** How to load a model when a person writes to the desktop and none is loaded. */
  readonly start?: { readonly controlUrl: string; readonly model: string };
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}

export interface SshConfig {
  readonly command: string;
  readonly host: string;
  /** Second address to try, such as the LAN address while the tailnet is still coming up. */
  readonly fallbackHost?: string;
  readonly user: string;
  readonly keyFile: string;
  readonly knownHostsFile: string;
  /** Loopback port of the peer bridge on the remote device. */
  readonly remotePort: number;
  /** Fixed remote commands. Message text is never interpolated. */
  readonly startCommand: string;
  readonly stopCommand?: string;
}

export interface WakeConfig {
  readonly mac: string;
  readonly broadcast: string;
  readonly interface?: string;
}

export interface PeerConfig {
  /** Fixed peer address. Omit it when `ssh` supervises the connection. */
  readonly baseUrl?: string;
  readonly tokenFile: string;
  readonly ssh?: SshConfig;
  readonly wake?: WakeConfig;
  /** How often to exchange state while the peer is online. */
  readonly pollIntervalMs?: number;
  /** An undelivered request is dropped after this long, so an old task never starts by surprise. */
  readonly queueTtlMinutes?: number;
  /** Tasks the desktop agent may give the laptop before it must hear from the person again. */
  readonly maxUnattendedTasks?: number;
  /** The desktop answers a message to both first. If it cannot even begin for this long, the laptop answers without it. */
  readonly desktopFirstMs?: number;
}

/** What makes this device an ordinary computer again once the agents are done with it. */
export interface IdleConfig {
  /** Minutes without work. */
  readonly minutes: number;
  /** Fixed, deployment-owned script that stops this harness. */
  readonly stopScript: string;
  /** Services the human runs by hand. While one of them answers, the model is left loaded for it. */
  readonly keepModelWhile?: readonly string[];
  /** Stop only while this file exists. It says that a chat has started this harness, and not the human. */
  readonly onlyWhile?: string;
}

export interface ServeConfig {
  readonly command: string;
  readonly httpsPort: number;
  /**
   * A file of a sign-in that can stand in front of the chat: `{ "on": true,
   * "doors": { "chat": 4122 } }`. While it is on, the address leads to that port.
   */
  readonly signInFile?: string;
}

export interface Config {
  readonly device: Device;
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly conversations: ConversationConfig[];
  /** Working directory for sessions this device creates. */
  readonly defaultCwd?: string;
  /** Where files from the other device arrive, in one folder per chat. */
  readonly receivedFilesDir?: string;
  readonly groupUiDir?: string;
  /** Host headers accepted besides loopback, such as the tailnet name and port. */
  readonly allowedHosts?: readonly string[];
  readonly desktopModel?: DesktopModelConfig;
  readonly modelControl?: ModelControlConfig;
  readonly idle?: IdleConfig;
  /**
   * Fixed script that restarts this computer. With it, the agent of a chat can have it restarted and goes on afterwards. It is
   * called with `force` if the person has agreed although somebody is signed in, and with `abort` to take it back.
   */
  readonly restartScript?: string;
  /** So long the restart may take to begin, for tests. */
  readonly restartTimeoutMs?: number;
  /** With it, every agent of this harness can restart what it runs on, and goes on afterwards. */
  readonly restarts?: RestartConfig;
  /** Agent preset for the chats' sessions on this device, if not the harness's default. */
  readonly preset?: string;
  readonly peer?: PeerConfig;
  /** Publish the chat on the tailnet for as long as this process runs. */
  readonly serve?: ServeConfig;
  readonly auth?: {
    readonly tokenFile: string;
    readonly noAuthFile: string;
  };
}

const optional = <T>(schema: z<T>): z<T | undefined> => z.union([schema, z.const(undefined)]) as z<T | undefined>;
const text = (): z<string> => z.string().min(1);
const positive = (): z<number> => z.number().step(1).min(1);
const absent = undefined as never;

const conversationSchema = z.object({
  id: text(),
  sessionId: text(),
  peerSessionId: optional(text()),
  title: text(),
  cwd: text(),
  appCreated: optional(z.boolean()),
  provider: z.string(),
  model: z.string(),
  maxTokens: positive(),
});

const modelRouteSchema = z.object({ provider: text(), model: text(), healthUrl: text() });

export const Config: z<Config> = z.object({
  device: z.string(),
  dataDir: text(),
  host: text(),
  port: z.number().step(1).min(0).max(65535),
  conversations: z.array(conversationSchema).default([]),
  defaultCwd: optional(text()),
  receivedFilesDir: optional(text()),
  groupUiDir: text(),
  allowedHosts: z.array(text()).default([]),
  desktopModel: z.object({
    runningUrl: text(),
    provider: text(),
    start: z.object({ controlUrl: text(), model: text() }).default(absent),
    timeoutMs: optional(positive()),
    pollIntervalMs: optional(positive()),
  }).default(absent),
  modelControl: z.object({
    scriptPath: text(),
    args: z.array(text()).default([]),
    releaseArgs: z.array(text()).default(absent),
    routes: z.array(modelRouteSchema).min(1),
    defaultRoute: modelRouteSchema,
    timeoutMs: optional(positive()),
    pollIntervalMs: optional(positive()),
    frozenAfterMs: optional(positive()),
  }).default(absent),
  idle: z.object({ minutes: positive(), stopScript: text(), keepModelWhile: z.array(text()).default([]), onlyWhile: optional(text()) }).default(absent),
  restartScript: optional(text()),
  restartTimeoutMs: optional(positive()),
  restarts: z.object({ program: text(), services: z.array(z.union([...RESTART_SERVICES])).default(['dsh', 'opencode', 'model']) }).default(absent),
  preset: optional(text()),
  peer: z.object({
    baseUrl: optional(text()),
    tokenFile: text(),
    ssh: z.object({
      command: text(),
      host: text(),
      fallbackHost: optional(text()),
      user: text(),
      keyFile: text(),
      knownHostsFile: text(),
      remotePort: positive(),
      startCommand: text(),
      stopCommand: optional(text()),
    }).default(absent),
    wake: z.object({ mac: text(), broadcast: text(), interface: optional(text()) }).default(absent),
    pollIntervalMs: optional(positive()),
    queueTtlMinutes: optional(positive()),
    maxUnattendedTasks: optional(positive()),
    desktopFirstMs: optional(positive()),
  }).default(absent),
  serve: z.object({ command: text(), httpsPort: positive(), signInFile: optional(text()) }).default(absent),
  auth: z.object({ tokenFile: text(), noAuthFile: text() }).default(absent),
}) as unknown as z<Config>;

function requireUrl(value: string, label: string, loopback: boolean): void {
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${label} must use HTTP(S)`);
  if (loopback && !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname)) {
    throw new Error(`${label} must use a loopback address`);
  }
}

/** Validate deployment facts that schemas cannot express. */
export function validateConfig(config: Config): void {
  if (config.device !== 'desktop' && config.device !== 'laptop') {
    throw new Error('device must be desktop or laptop');
  }
  if (config.host !== '127.0.0.1' && config.host !== '::1') {
    throw new Error('conversation bridge must bind a loopback address');
  }
  const { peer, modelControl: control, desktopModel } = config;
  for (const path of [
    config.dataDir, config.defaultCwd, config.receivedFilesDir, config.groupUiDir, control?.scriptPath, config.idle?.stopScript, config.restartScript, config.restarts?.program, config.idle?.onlyWhile, config.serve?.command, config.serve?.signInFile,
    peer?.tokenFile, peer?.ssh?.command, peer?.ssh?.keyFile, peer?.ssh?.knownHostsFile,
    config.auth?.tokenFile, config.auth?.noAuthFile,
  ]) {
    if (path !== undefined && !isAbsolute(path)) throw new Error(`path must be absolute: ${path}`);
  }
  if (peer !== undefined) {
    if ((peer.baseUrl === undefined) === (peer.ssh === undefined)) {
      throw new Error('peer needs exactly one of baseUrl and ssh');
    }
    if (peer.baseUrl !== undefined) requireUrl(peer.baseUrl, 'peer baseUrl', false);
    if (peer.wake !== undefined && !/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(peer.wake.mac)) {
      throw new Error('peer wake mac is not a MAC address');
    }
  }
  if (desktopModel !== undefined) {
    requireUrl(desktopModel.runningUrl, 'desktopModel runningUrl', true);
    if (desktopModel.start !== undefined) requireUrl(desktopModel.start.controlUrl, 'desktopModel controlUrl', true);
  }
  if (control !== undefined) {
    if (!control.scriptPath.toLowerCase().endsWith('.ps1')) {
      throw new Error('modelControl scriptPath must be a PowerShell script');
    }
    for (const arg of [...control.args ?? [], ...control.releaseArgs ?? []]) {
      if (!/^[A-Za-z0-9_.-]+$/.test(arg)) throw new Error(`invalid modelControl argument: ${arg}`);
    }
    if (control.routes.length === 0) throw new Error('modelControl requires at least one route');
    const routeKeys = new Set<string>();
    for (const route of control.routes) {
      const key = `${route.provider}/${route.model}`;
      if (routeKeys.has(key)) throw new Error(`duplicate modelControl route: ${key}`);
      routeKeys.add(key);
      requireUrl(route.healthUrl, 'modelControl health URLs', true);
    }
    if (!control.routes.some(route => route.provider === control.defaultRoute.provider
      && route.model === control.defaultRoute.model
      && route.healthUrl === control.defaultRoute.healthUrl)) {
      throw new Error('modelControl defaultRoute must match one configured route');
    }
  }
  const conversationIds = new Set<string>();
  const sessionIds = new Set<string>();
  for (const conversation of config.conversations) {
    if (conversationIds.has(conversation.id) || sessionIds.has(conversation.sessionId)) {
      throw new Error(`duplicate conversation or session id: ${conversation.id}`);
    }
    conversationIds.add(conversation.id);
    sessionIds.add(conversation.sessionId);
    if (!isAbsolute(conversation.cwd)) throw new Error(`conversation cwd must be absolute: ${conversation.cwd}`);
    if ((conversation.provider === undefined) !== (conversation.model === undefined)) {
      throw new Error(`conversation ${conversation.id} must configure provider and model together`);
    }
  }
}
