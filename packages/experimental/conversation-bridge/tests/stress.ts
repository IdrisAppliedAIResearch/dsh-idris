import { createServer, request as httpRequest, type Server } from 'node:http';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import LlmRuntime, { createUserMessage, LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm';
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session';
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native';
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools';
import { textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts';
import type { Config } from '../src/config.ts';
import { PASSED_ON } from '../src/manager.ts';
import type { Device } from '../src/router.ts';
import { cleanup, freePort, makePair, pause, startBridge, type Bridge } from './support.ts';

/** Plays a random but repeatable stretch of use over two real bridges, with models that answer by themselves, and says what went wrong. */

export type Random = () => number;
export function seeded(seed: number): Random {
  let state = seed >>> 0;
  return () => { state = (state + 0x6D2B79F5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = (random: Random, max: number): number => Math.floor(random() * max);

export interface Said { device: Device; text: string; tokens: string[]; session: string }
export interface World {
  answers: Said[];
  running: Map<string, number>;
  overlaps: string[];
  tasks: number;
  steps: number;
  jobs: { token: string; device: Device; session: string; asked: string[]; delivered: boolean }[];
  /** Ends background jobs that belong to a machine that is off. */
  boot: number;
}

const flat = (message: { role: string; content: readonly { type: string; text?: string }[] }): string =>
  message.content.flatMap(block => block.type === 'text' ? [block.text ?? ''] : []).join('\n');

/** A model that takes its time, names every token it was asked about since its last answer, and now and then uses a tool. */
class Model extends LlmAdapter {
  constructor(private readonly device: Device, private readonly random: Random, private readonly world: World, private readonly tasks: boolean, private readonly jobs: boolean) { super(); }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model });
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const { random, world, device } = this;
    const messages = options.messages as unknown as { role: string; content: readonly { type: string; text?: string }[] }[];
    let from = 0;
    messages.forEach((message, index) => { if (message.role === 'assistant' && !message.content.some(block => block.type === 'tool-call')) from = index + 1; });
    const asked = messages.slice(from).filter(message => message.role === 'user').map(flat).filter(text => !text.startsWith('[Shared chat, for context only'));
    const tokens = [...new Set(asked.flatMap(text => text.includes('[Laptop task') ? ['a-report'] : text.match(/#\w+#/g) ?? []))];
    const used = messages.slice(from).filter(message => message.role === 'assistant').length;
    world.steps += 1;
    let chunks: StreamChunk[];
    const dice = random();
    if (this.tasks && used < 3 && dice < 0.25 && asked.some(text => !text.includes('[Laptop task'))) {
      world.tasks += 1;
      const mode = random();
      chunks = toolCallResponse(`c${world.steps}`, 'laptop_send', { message: `please #t${world.tasks}#`, ...(mode < 0.4 ? { mode: 'queue' } : mode < 0.6 ? { mode: 'steer' } : {}) }) as StreamChunk[];
    } else if (this.jobs && used < 3 && dice < 0.4) {
      chunks = toolCallResponse(`c${world.steps}`, 'background', { asked: tokens.join(' ') || 'nothing' }) as StreamChunk[];
    } else if (used < 3 && dice < 0.55) {
      chunks = toolCallResponse(`c${world.steps}`, 'work', {}, random() < 0.3 ? 'let me see' : undefined) as StreamChunk[];
    } else {
      // The number comes first, so that two answers differ even when both are stopped after one chunk.
      const text = `answer${world.steps} ${device} to ${tokens.join(' ') || 'nothing'}`;
      chunks = textResponse(text) as StreamChunk[];
      await pause(pick(random, 12));
      for (const [index, chunk] of chunks.entries()) {
        if (options.signal?.aborted) throw new Error('aborted');
        if (index % 9 === 0) await pause(pick(random, 5));
        if (index === chunks.length - 1) world.answers.push({ device, text, tokens, session: String(options.sessionId) });
        yield chunk;
      }
      return;
    }
    await pause(pick(random, 12));
    for (const chunk of chunks) {
      if (options.signal?.aborted) throw new Error('aborted');
      yield chunk;
    }
  }
}

export async function machine(device: Device, random: Random, world: World, root: string, tasks: boolean, jobs: boolean): Promise<Context> {
  const ctx = new Context();
  cleanup(() => ctx.fiber.dispose());
  await ctx.plugin(LlmRuntime);
  await ctx.plugin(SessionStore);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolRuntime);
  await ctx.plugin(NativeToolExecutor);
  await ctx.plugin(AgentRegistry);
  await ctx.plugin(JsonlSessionPersistence, { root });
  await ctx.plugin(AgentLoop, { agents: [] });
  ctx.llm.registerAdapter(['mock'], new Model(device, random, world, tasks, jobs));
  ctx.tools.register(defineTool({
    name: 'work', description: 'work', parameters: {},
    output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: 'done' }] },
    execute: async (_args, exec) => {
      await Promise.race([pause(pick(random, 25)), new Promise<void>((_resolve, reject) => { exec.signal.addEventListener('abort', () => { reject(new Error('aborted')); }, { once: true }); })]);
      return {};
    },
  }));
  const ids: string[] = [];
  let on = true;
  cleanup(() => { on = false; });
  ctx.tools.register(defineTool({
    name: 'background', description: 'background', parameters: { asked: { type: 'string', required: true } },
    output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: `started ${ids.at(-1)}` }] },
    execute: async (args, exec) => {
      const hex = Array.from({ length: 16 }, () => pick(random, 16).toString(16)).join('');
      const id = `pwsh-${hex}`;
      ids.push(id);
      const agent = exec.agent!;
      const job = { token: `#j${world.jobs.length}#`, device, session: agent.id as string, asked: args.asked.split(' '), delivered: false };
      world.jobs.push(job);
      const { boot } = world;
      setTimeout(() => {
        if (!on || boot !== world.boot || ctx.agents.get(agent.id) !== agent) return;
        job.delivered = true;
        // As tool-jobs does: an idle agent is woken, a busy one finds it at its next step.
        const message = createUserMessage({ content: [{ type: 'text', text: `Background job ${id} finished ${job.token}` }], source: { kind: 'tool-jobs', form: 'notice', summary: 'job' } as never });
        if (agent.status === 'idle') agent.followup(message); else agent.inject(message);
      }, pick(random, 70));
      return {};
    },
  }));
  return ctx;
}

/** Between the two machines: forwards requests, and sometimes loses the answer or the whole request. */
export async function lossy(target: number, random: Random, state: { loss: number }): Promise<{ port: number; server: Server }> {
  const port = await freePort();
  const server = createServer((request, response) => {
    const lost = random();
    if (lost < state.loss / 2) { request.socket.destroy(); return; }
    const outgoing = httpRequest({ host: '127.0.0.1', port: target, method: request.method, path: request.url, headers: { ...request.headers, host: `127.0.0.1:${target}` } }, incoming => {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => {
        if (lost < state.loss) { request.socket.destroy(); return; }
        response.writeHead(incoming.statusCode ?? 500, { 'Content-Type': incoming.headers['content-type'] ?? 'application/json' }).end(Buffer.concat(chunks));
      });
    });
    outgoing.on('error', () => { request.socket.destroy(); });
    request.pipe(outgoing);
  });
  server.on('clientError', () => undefined);
  await new Promise<void>(resolve => { server.listen(port, '127.0.0.1', resolve); });
  cleanup(() => new Promise<void>(resolve => { server.close(() => { resolve(); }); server.closeAllConnections(); }));
  return { port, server };
}

export interface Options { jobs?: boolean; typed?: boolean; stops?: boolean; restarts?: boolean; loss?: number; actions?: number; tasks?: boolean; chats?: number }

export async function play(seed: number, options: Options): Promise<{ problems: string[]; log: string[]; desktop: Bridge; laptop: Bridge }> {
  const random = seeded(seed);
  const world: World = { answers: [], running: new Map(), overlaps: [], tasks: 0, steps: 0, jobs: [], boot: 0 };
  const loss = { loss: 0 };
  const pair = await makePair();
  const { port } = await lossy(pair.laptopConfig.port, random, loss);
  const desktopConfig: Config = { ...pair.desktopConfig, peer: { ...pair.desktopConfig.peer!, baseUrl: `http://127.0.0.1:${port}`, desktopFirstMs: 40 } };
  const log: string[] = [];
  const note = (text: string): void => { log.push(`${String(Math.round(performance.now())).padStart(8)} ${text}`); };
  let switchedOn = 0;
  const startLaptop = async (): Promise<Bridge> => {
    const mine = switchedOn;
    const bridge = await startBridge(pair.laptopConfig, await machine('laptop', random, world, join(pair.root, 'laptop-sessions'), false, options.jobs === true));
    // One task at a time across chats.
    bridge.ctx.on('agent/status', ({ agent, status }) => {
      if (mine !== switchedOn) return;
      if (status === 'running') world.running.set(agent.id, 1); else world.running.delete(agent.id);
      if (world.running.size > 1) world.overlaps.push([...world.running.keys()].join(' and '));
    });
    return bridge;
  };
  const startDesktop = async (): Promise<Bridge> => await startBridge(desktopConfig, await machine('desktop', random, world, join(pair.root, 'desktop-sessions'), options.tasks !== false, options.jobs === true));
  let laptop = await startLaptop();
  let desktop = await startDesktop();
  const chats = ['chat'];
  for (let index = 1; index < (options.chats ?? 1); index += 1) chats.push((await desktop.manager.createConversation({ title: `chat ${index}` })).id);
  const sent = new Map<string, { chat: string; token: string; to: Device[]; id: string }>();
  const actions = options.actions ?? 14;
  loss.loss = options.loss ?? 0;
  for (let index = 0; index < actions; index += 1) {
    const dice = random();
    const chat = chats[pick(random, chats.length)]!;
    if (options.stops === true && dice < 0.12) {
      const text = ['stop', '@laptop stop', '@desktop stop'][pick(random, 3)]!;
      const { id } = desktop.manager.sendHuman(chat, { text });
      const turns = desktop.manager.turns(chat).filter(turn => turn.messageId === id).length;
      note(`${text} in ${chat.slice(0, 4)}${turns > 0 ? ' (as a message)' : ''}`);
    } else if (options.restarts === true && dice < 0.18) {
      note('laptop restarts');
      switchedOn += 1;
      world.boot += 1;
      await laptop.stop();
      await laptop.ctx.fiber.dispose();
      world.running.clear();
      laptop = await startLaptop();
    } else if (options.restarts === true && dice < 0.24) {
      note('desktop restarts');
      world.boot += 1;
      await desktop.stop();
      await desktop.ctx.fiber.dispose();
      desktop = await startDesktop();
    } else if (options.typed === true && dice > 0.85) {
      const agent = desktop.ctx.agents.get(SessionId(desktop.manager.conversationConfig(chat)!.sessionId));
      if (agent === undefined) { note('nothing to type in'); continue; }
      const message = createUserMessage({ content: [{ type: 'text', text: `private #p${index}#` }], source: { kind: 'user' } });
      note(`typed #p${index}# in ${chat.slice(0, 4)} while ${agent.status}`);
      if (random() < 0.5) agent.followup(message); else agent.steer(message);
    } else {
      const token = `#m${index}#`;
      const to: Device[] = [['laptop'], ['desktop'], ['desktop', 'laptop']][pick(random, 3)] as Device[];
      const message = desktop.manager.sendHuman(chat, { text: `${to.length === 1 ? `@${to[0]} ` : ''}say ${token}` });
      sent.set(message.id, { chat, token, to, id: message.id });
      note(`${to.join('+')} ${token} in ${chat.slice(0, 4)} ${message.id.slice(0, 6)}`);
    }
    await pause(random() < 0.4 ? pick(random, 6) : pick(random, 60));
  }
  loss.loss = 0;
  desktop.manager.wakeLaptop();
  // Everything comes to rest.
  const problems: string[] = [];
  const deadline = Date.now() + 9_000;
  let calm = 0;
  for (;;) {
    const open = chats.flatMap(chat => desktop.manager.turns(chat)).filter(turn => turn.finishedAt === undefined);
    const busy = [desktop, laptop].some(bridge => bridge.ctx.agents.list().some(agent => agent.status === 'running'));
    const due = chats.flatMap(chat => desktop.manager.turns(chat)).filter(turn => turn.device === 'laptop' && turn.finishedAt !== undefined && turn.notify && !turn.notified);
    calm = open.length === 0 && !busy && due.length === 0 ? calm + 1 : 0;
    if (calm > 12) break;
    if (Date.now() > deadline) {
      for (const turn of open) problems.push(`never ends: ${turn.device} ${turn.state} ${turn.detail ?? ''} ${turn.messageId.slice(0, 24)}`);
      for (const turn of due) problems.push(`never reported: ${turn.state} ${turn.messageId.slice(0, 24)}`);
      if (open.length === 0 && due.length === 0) problems.push('an agent never comes to rest');
      break;
    }
    if (calm === 0) desktop.manager.wakeLaptop();
    await pause(10);
  }
  for (const chat of chats) {
    const messages = desktop.manager.messages(chat, 500);
    const turns = desktop.manager.turns(chat);
    const counts = new Map<string, number>();
    for (const { text, sender } of messages) if (sender !== 'human') counts.set(text, (counts.get(text) ?? 0) + 1);
    for (const [text, count] of counts) if (count > 1 && text.startsWith('answer')) problems.push(`shown ${count} times: ${text}`);
    for (const { token, to, id } of [...sent.values()].filter(item => item.chat === chat)) {
      for (const device of to) {
        const turn = turns.find(item => item.messageId === id && item.device === device);
        if (turn === undefined) { problems.push(`no turn: ${device} ${token}`); continue; }
        const answers = messages.filter(message => message.sender === device && message.text.startsWith('answer') && message.text.includes(token));
        if (turn.state === 'completed' && answers.length === 0 && turn.detail !== PASSED_ON) problems.push(`completed without an answer: ${device} ${token} ${turn.settlementId ?? ''}`);
        if (answers.length > 1) problems.push(`answered ${answers.length} times: ${device} ${token}`);
        if (turn.state === 'failed') problems.push(`failed: ${device} ${token} ${turn.detail ?? ''}`);
        if (options.stops !== true && turn.state === 'cancelled') problems.push(`cancelled: ${device} ${token} ${turn.detail ?? ''}`);
        if (options.restarts !== true && turn.state === 'interrupted') problems.push(`interrupted: ${device} ${token} ${turn.detail ?? ''}`);
      }
      for (const device of ['desktop', 'laptop'] as const) {
        if (to.includes(device)) continue;
        if (messages.some(message => message.sender === device && message.text.startsWith('answer') && message.text.includes(token) && !message.text.includes('#t'))) problems.push(`answered by the wrong device: ${device} ${token}`);
      }
    }
  }
  // What a job brought is told in the chat that asked for it, once, and what was typed in the harness stays there.
  /** Started, directly or through other jobs, for something typed in the harness, or for something the model did not name. */
  const isPrivate = (token: string): boolean => token.startsWith('#p') || (token.startsWith('#j') && world.jobs.find(job => job.token === token)!.asked.some(item => item === 'nothing' || isPrivate(item)));
  const all = chats.map(chat => ({ chat, messages: desktop.manager.messages(chat, 500) }));
  for (const { token, device, session, asked, delivered } of world.jobs) {
    const told = all.flatMap(({ messages }) => messages.filter(message => message.sender === device && message.text.startsWith('answer') && message.text.includes(token)));
    if (told.length > 1) problems.push(`job told ${told.length} times: ${device} ${token}`);
    if (delivered && told.length === 0 && options.stops !== true && options.restarts !== true && asked.some(item => /#[mtj]/.test(item)) && !asked.some(isPrivate)) problems.push(`job never told: ${device} ${token} asked by ${asked.join(' ')} in ${session.slice(0, 20)}`);
  }
  if (options.stops !== true) for (const { messages } of all) for (const { text } of messages) if (text.startsWith('answer') && text.includes('#p') && !/#[mtj]\d/.test(text) && !text.includes('a-report')) problems.push(`private answer in the chat: ${text}`);
  if (options.stops !== true && options.restarts !== true) {
    // Every final answer of the model is in the chat, exactly once.
    const shown = new Set(chats.flatMap(chat => desktop.manager.messages(chat, 500).map(message => message.text)));
    for (const { text, tokens } of world.answers) if (tokens.length > 0 && !shown.has(text) && !tokens.some(isPrivate)) problems.push(`lost: ${text}`);
  }
  if (options.jobs !== true) for (const overlap of new Set(world.overlaps)) problems.push(`two chats at once on the laptop: ${overlap}`);
  // What each agent was shown.
  for (const bridge of [desktop, laptop]) {
    for (const agent of bridge.ctx.agents.list()) {
      const ids = agent.session.snapshotEvents().flatMap(event => event.type === 'user/message' ? [event.data.id as string] : []);
      const seen = new Map<string, number>();
      for (const id of ids) seen.set(id, (seen.get(id) ?? 0) + 1);
      for (const [id, count] of seen) if (count > 1) problems.push(`shown to an agent ${count} times: ${id.slice(0, 40)} (${bridge.manager.device})`);
    }
  }
  if (problems.length > 0) {
    for (const chat of chats) {
      log.push(`--- ${chat}`);
      for (const message of desktop.manager.messages(chat, 500)) log.push(`${message.sender.padEnd(8)} ${message.id.slice(0, 40)}: ${message.text}`);
      for (const turn of desktop.manager.turns(chat)) log.push(`turn ${turn.device} ${turn.messageId.slice(0, 24)} ${turn.mode} ${turn.origin} ${turn.state} ${turn.detail ?? ''} notify=${turn.notify}/${turn.notified} ${turn.settlementId ?? ''}`);
    }
    log.push(...world.jobs.map(job => `job ${job.token} ${job.device} asked by ${job.asked.join(' ')} ${job.delivered ? 'done' : 'never done'}`));
    log.push(`steps: ${world.steps}`, ...world.answers.map(answer => `model ${answer.text}`));
  }
  return { problems: [...new Set(problems)], log, desktop, laptop };
}
