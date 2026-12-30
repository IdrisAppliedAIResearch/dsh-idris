import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import LlmRuntime, { ToolCallId } from '@deepseek-ai/dsh-llm';
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools';
import { ShellExecutor, type ShellExecRequest, type ShellExecSpec, type ShellExecution, type ShellProcessRead } from '@deepseek-ai/dsh-shell';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect } from 'vitest';
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts';
import type { Config } from '../src/config.ts';
import { BridgeHttpServer } from '../src/http.ts';
import { BridgeManager } from '../src/manager.ts';
import { registerTools } from '../src/tools.ts';

export type Responses = ConstructorParameters<typeof MockAdapter>[0];

const cleanups: Array<() => unknown> = [];
export const cleanup = (task: () => unknown): void => { cleanups.push(task); };

afterEach(async () => {
  for (const task of cleanups.splice(0).reverse()) await task();
});

export async function makeContext(responses: Responses = [textResponse('answer')]): Promise<Context> {
  const ctx = new Context();
  cleanup(() => ctx.fiber.dispose());
  await ctx.plugin(LlmRuntime);
  await ctx.plugin(SessionStore);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolRuntime);
  await ctx.plugin(NativeToolExecutor);
  await ctx.plugin(AgentRegistry);
  await ctx.plugin(AgentLoop, { agents: [] });
  ctx.llm.registerAdapter(['mock'], new MockAdapter(responses));
  return ctx;
}

/** A scratch folder that is gone when the test ends. */
export async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'conversation-bridge-'));
  cleanup(() => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return path;
}

export async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void, port = 0): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => { server.once('error', reject).listen(port, '127.0.0.1', resolve); });
  cleanup(() => new Promise<void>(resolve => { server.close(() => { resolve(); }); server.closeAllConnections(); }));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no address');
  return `http://127.0.0.1:${address.port}`;
}

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  await new Promise<void>(resolve => { server.close(() => { resolve(); }); });
  if (address === null || typeof address === 'string') throw new Error('no address');
  return address.port;
}

/** Poll until a condition holds; the bridges run on their own timers. */
export async function until(condition: () => boolean | Promise<boolean>, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await new Promise<void>(resolve => { setTimeout(resolve, 5); });
  }
}

export const pause = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms); });

const silent = { readFrom: (fromByte: number) => ({ text: '', nextOffset: fromByte, lossy: false }) };

export class StubShell extends ShellExecutor {
  readonly commands: string[] = [];
  onRun: () => { exitCode: number; stderr?: string } | Promise<{ exitCode: number; stderr?: string }> = () => ({ exitCode: 0 });

  resolve(request: ShellExecRequest): ShellExecSpec {
    return {
      command: request.command,
      workdir: request.workdir ?? 'C:\\Temp',
      timeoutMs: request.timeoutMs ?? 1_000,
      onExpiry: request.onExpiry ?? 'kill',
      stdoutMaxBytes: request.stdoutMaxBytes ?? 64_000,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      sandboxPolicy: request.sandboxPolicy,
    };
  }

  async execute(spec: ShellExecSpec): Promise<ShellExecution> {
    this.commands.push(spec.command);
    const { exitCode, stderr = '' } = await this.onRun();
    return {
      status: 'running', exitCode: null, signal: null, done: Promise.resolve(),
      readOutput: (): ShellProcessRead => ({ delta: '', lossy: false }),
      observed: { stdout: silent, stderr: silent },
      kill: () => false,
      result: () => Promise.resolve({
        exitCode, signal: null, timedOut: false, aborted: false, timeoutMs: spec.timeoutMs,
        stdout: { text: exitCode === 0 ? 'ok' : '', truncated: false }, stderr: { text: stderr, truncated: false },
      }),
    };
  }
}

/** A tool that blocks until released, to hold a turn open. */
export function gateTool(ctx: Context, name = 'work'): { started: () => number; release: () => void } {
  let started = 0;
  let release = (): void => undefined;
  const opened = new Promise<void>(resolve => { release = resolve; });
  cleanup(() => { release(); });
  ctx.tools.register(defineTool({
    name,
    description: name,
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: 'done' }] },
    execute: async (_args, exec) => {
      started += 1;
      await Promise.race([opened, new Promise<void>((_resolve, reject) => {
        exec.signal.addEventListener('abort', () => { reject(new Error('aborted')); }, { once: true });
      })]);
      return {};
    },
  }));
  return { started: () => started, release };
}

export interface Bridge {
  readonly ctx: Context;
  readonly manager: BridgeManager;
  readonly base: string;
  readonly stop: () => Promise<void>;
  agent(sessionId?: string): Agent | undefined;
  tool(name: string, args?: object, sessionId?: string): Promise<string>;
}

const equipped = new WeakSet<Context>();

export async function startBridge(config: Config, ctx: Context, restarting?: ConstructorParameters<typeof BridgeManager>[2]): Promise<Bridge> {
  const manager = new BridgeManager(ctx, config, restarting);
  await manager.init();
  const http = new BridgeHttpServer(manager, config);
  await http.start();
  // A second bridge in the same harness stands for the next one: its agents have their tools already.
  if (!equipped.has(ctx)) registerTools(ctx, manager);
  equipped.add(ctx);
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await http.stop();
    await manager.dispose();
  };
  cleanup(stop);
  const agent = (sessionId = `${config.device}-session`): Agent | undefined => ctx.agents.get(SessionId(sessionId));
  let calls = 0;
  return {
    ctx, manager, stop, agent,
    base: `http://127.0.0.1:${http.port}`,
    tool: async (name, args = {}, sessionId) => {
      const caller = agent(sessionId);
      if (caller === undefined) throw new Error('agent is not loaded');
      const signal = new AbortController().signal;
      const toolSet = await ctx.tools.resolve({ agent: caller, modelSelection: { provider: 'mock', model: 'mock' }, signal });
      calls += 1;
      const batch = await ctx.tools.execute({
        agent: caller, signal, toolSet,
        calls: [{ type: 'tool-call', id: ToolCallId(`call-${calls}`), name, arguments: JSON.stringify(args) }],
      });
      const result = batch.results[0]!.result;
      return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('');
    },
  };
}

export interface PairOptions {
  readonly laptop?: Responses;
  readonly desktop?: Responses;
  readonly desktopConfig?: Partial<Config>;
  readonly laptopConfig?: Partial<Config>;
  readonly peer?: Partial<NonNullable<Config['peer']>>;
}

/** Two real bridges over HTTP. The laptop can be started late, stopped, and restarted. */
export async function makePair(options: PairOptions = {}) {
  const root = await directory();
  const tokenFile = join(root, 'token');
  const noAuthFile = join(root, 'no-auth');
  await writeFile(tokenFile, 'secret');
  await writeFile(noAuthFile, '1');
  const auth = { tokenFile, noAuthFile };
  const laptopPort = await freePort();
  const route = { provider: 'mock', model: 'mock' };
  const models = await listen((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ running: [{ model: 'mock', state: 'ready' }] }));
  });
  const loaded = { ...route, healthUrl: `${models}/health` };
  const laptopConfig: Config = {
    device: 'laptop', dataDir: join(root, 'laptop'), host: '127.0.0.1', port: laptopPort, defaultCwd: root, auth,
    conversations: [{ id: 'chat', sessionId: 'laptop-session', title: 'Chat', cwd: root }],
    modelControl: { scriptPath: 'C:\\bin\\switch.ps1', routes: [loaded], defaultRoute: loaded },
    ...options.laptopConfig,
  };
  const desktopConfig: Config = {
    device: 'desktop', dataDir: join(root, 'desktop'), host: '127.0.0.1', port: 0, defaultCwd: root, auth,
    conversations: [{ id: 'chat', sessionId: 'desktop-session', peerSessionId: 'laptop-session', title: 'Chat', cwd: root }],
    desktopModel: { runningUrl: `${models}/running`, provider: 'mock' },
    peer: { baseUrl: `http://127.0.0.1:${laptopPort}`, tokenFile, pollIntervalMs: 10, ...options.peer },
    ...options.desktopConfig,
  };
  return {
    root, tokenFile, laptopConfig, desktopConfig,
    startLaptop: async (responses: Responses = options.laptop ?? [textResponse('laptop answer')], prepare?: (ctx: Context) => unknown) => {
      const ctx = await makeContext(responses);
      await prepare?.(ctx);
      return await startBridge(laptopConfig, ctx);
    },
    startDesktop: async (responses: Responses = options.desktop ?? [textResponse('desktop answer')], prepare?: (ctx: Context) => unknown) => {
      const ctx = await makeContext(responses);
      await prepare?.(ctx);
      const bridge = await startBridge(desktopConfig, ctx);
      // The person's own session is already open in the harness.
      if (bridge.agent() === undefined) await ctx.agentLoop.create(SessionId('desktop-session'), route);
      return bridge;
    },
  };
}

/** A desktop whose model is still loading, so that the laptop begins without it. */
export async function loadingDesktop(): Promise<{ options: PairOptions; loaded: () => void }> {
  let state = 'starting';
  const models = await listen((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ running: [{ model: 'mock', state }] }));
  });
  return {
    options: { peer: { desktopFirstMs: 60 }, desktopConfig: { desktopModel: { runningUrl: `${models}/running`, provider: 'mock', pollIntervalMs: 10 } } },
    loaded: () => { state = 'ready'; },
  };
}

export const texts = (bridge: Bridge, id = 'chat'): string[] => bridge.manager.messages(id).map(message => message.text);

/** Everything an agent has been shown as input, in order. */
export function inputs(agent: Agent | undefined): string[] {
  expect(agent).toBeDefined();
  return agent!.session.snapshotEvents()
    .filter(event => event.type === 'user/message')
    .flatMap(event => event.data.content)
    .flatMap(block => block.type === 'text' ? [block.text] : []);
}

export const turnCount = (agent: Agent | undefined): number =>
  agent?.session.snapshotEvents().filter(event => event.type === 'turn/start').length ?? 0;
