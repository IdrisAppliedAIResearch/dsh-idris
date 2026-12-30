import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Service, type Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local';
import { createMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { scopeTarget } from '@deepseek-ai/dsh-scope';
import { SessionId } from '@deepseek-ai/dsh-session';
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts';
import type { TurnRecord } from '../src/router.ts';
import {
  cleanup, directory, gateTool, inputs, listen, loadingDesktop, makeContext, makePair, pause, startBridge, StubShell, texts, turnCount, until, type Bridge,
} from './support.ts';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC';
const route = { provider: 'mock', model: 'mock' };
type Gate = ReturnType<typeof gateTool>;

const turnOf = (bridge: Bridge, device: 'desktop' | 'laptop' = 'laptop', id = 'chat'): TurnRecord | undefined =>
  bridge.manager.turns(id).filter(turn => turn.device === device).at(-1);
const states = (bridge: Bridge, id = 'chat') => bridge.manager.turns(id).map(turn => turn.state);
const settled = (bridge: Bridge, id = 'chat') => until(() => bridge.manager.turns(id).every(turn => turn.finishedAt !== undefined), 'all turns ended', 8_000);
const linkIs = (desktop: Bridge, state: string) => until(async () => (await desktop.manager.presence()).laptop.state === state, state);
const attachments = (root: string) => async (ctx: Context): Promise<void> => { await ctx.plugin(LocalAttachmentStore, { dshHome: join(root, 'store') }); };
const clientOf = (desktop: Bridge) => (desktop.manager as unknown as { client: Record<string, (...args: unknown[]) => Promise<unknown>> }).client;

/** The laptop does what it is asked, but its reply is lost on the way, once. */
function loseReply(desktop: Bridge, method: 'inform' | 'deliver'): () => boolean {
  const client = clientOf(desktop);
  const real = client[method]!.bind(client);
  let lost = false;
  client[method] = async (...args) => { await real(...args); if (!lost) { lost = true; throw new TypeError('fetch failed'); } };
  return () => lost;
}

/** Holds up files on their way to the laptop. */
function slowUpload(laptop: Bridge): { started: () => boolean; finish: () => void } {
  let started = false;
  let finish = (): void => undefined;
  const allowed = new Promise<void>(resolve => { finish = resolve; });
  const receive = laptop.manager.receiveFile.bind(laptop.manager);
  laptop.manager.receiveFile = async (...args) => { started = true; await allowed; await receive(...args); };
  return { started: () => started, finish };
}

/** A tool that leaves something running, and the harness's message when that is done. */
const JOBS = ['pwsh-0123456789abcdef', 'pwsh-fedcba9876543210'] as const;
function backgroundTool(ctx: Context): void {
  let count = 0;
  ctx.tools.register(defineTool({
    name: 'background', description: 'background', parameters: {},
    output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: `started ${JOBS[(count += 1) - 1]}` }] },
    execute: async () => ({}),
  }));
}
const jobDone = (agent: Agent, id: string): void => {
  agent.followup(createMessage({ role: 'user', content: [{ type: 'text', text: `Background job ${id} finished.` }], source: { kind: 'tool-jobs', form: 'notice', summary: 'job' } as never }));
};
const typed = (agent: Agent, text: string): void => { agent.followup(createMessage({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })); };

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('a write that Windows refuses', () => {
  it('does not leave a task "about to start" forever, with every other chat waiting behind it', async () => {
    const pair = await makePair();
    await pair.startLaptop([textResponse('first answer'), textResponse('second answer')]);
    const desktop = await pair.startDesktop();
    await linkIs(desktop, 'online');
    const file = join(pair.laptopConfig.dataDir, 'chat.json');
    await rm(file, { force: true });
    await mkdir(file); // Something holds the file.
    desktop.manager.sendHuman('chat', { text: '@laptop hello' });
    await until(() => turnOf(desktop)?.state !== 'queued', 'the laptop has it', 6_000);
    await rmdir(file); // And lets go of it again.
    const other = await desktop.manager.createConversation({ title: 'Other' });
    desktop.manager.sendHuman(other.id, { text: '@laptop are you there?' });
    await settled(desktop);
    await settled(desktop, other.id);
    expect([...texts(desktop), ...texts(desktop, other.id)]).toEqual(['hello', 'first answer', 'are you there?', 'second answer']);
  }, 25_000);
});

describe('pictures meant for one agent do not silence the other one', () => {
  it('when they are many', async () => {
    const pair = await makePair();
    await pair.startLaptop([textResponse('laptop answer')], attachments(pair.root));
    const desktop = await pair.startDesktop(Array.from({ length: 4 }, () => textResponse('nice')), attachments(pair.root));
    await linkIs(desktop, 'online');
    const photo = Buffer.alloc(4 * 1024 * 1024, 7).toString('base64');
    for (let index = 0; index < 4; index += 1) desktop.manager.sendHuman('chat', { text: '@desktop look', kind: 'image', mime: 'image/jpeg', dataBase64: photo });
    await settled(desktop);
    desktop.manager.sendHuman('chat', { text: '@laptop hello' });
    await settled(desktop);
    expect(turnOf(desktop)).toMatchObject({ state: 'completed' });
  }, 30_000);

  it.each(['desktop', 'laptop'] as const)('when one cannot be read (%s)', async silenced => {
    const other = silenced === 'desktop' ? 'laptop' : 'desktop';
    const pair = await makePair();
    await pair.startLaptop([textResponse('laptop 1'), textResponse('laptop 2')], attachments(pair.root));
    const desktop = await pair.startDesktop([textResponse('desktop 1'), textResponse('desktop 2')], attachments(pair.root));
    // Saved from the web: called .jpg, but not a JPEG. Its own recipient may refuse it; the other one has nothing to do with it.
    desktop.manager.sendHuman('chat', { text: `@${other} what is this?`, kind: 'image', mime: 'image/jpeg', dataBase64: PNG });
    await settled(desktop);
    for (const text of ['hello', 'hello again']) { desktop.manager.sendHuman('chat', { text: `@${silenced} ${text}` }); await settled(desktop); }
    expect(desktop.manager.turns('chat').filter(turn => turn.device === silenced).map(turn => turn.state)).toEqual(['completed', 'completed']);
  });

  it('and the laptop can still look at one, as far as they fit into one message', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('laptop answer')], attachments(pair.root));
    const desktop = await pair.startDesktop(Array.from({ length: 3 }, () => textResponse('nice')), attachments(pair.root));
    const large = Buffer.alloc(8 * 1024 * 1024, 7).toString('base64');
    for (const dataBase64 of [large, large, PNG]) desktop.manager.sendHuman('chat', { text: '@desktop look', kind: 'image', mime: 'image/png', dataBase64 });
    await settled(desktop);
    desktop.manager.sendHuman('chat', { text: '@laptop do you agree?' });
    await settled(desktop);
    const seen = inputs(laptop.agent()).filter(text => text.includes('From the human]\nlook'));
    const named = seen.map(text => /now in (.*)\]\n- (photo-.*\.png)/.exec(text)?.slice(1));
    expect(named.map(names => names !== undefined)).toEqual([false, true, true]);
    expect(seen[0]).toContain('not shown here');
    expect((await readFile(join(...named[2]! as [string, string]))).toString('base64')).toBe(PNG);
  }, 30_000);
});

describe('a task stopped while it is handed over', () => {
  it('does not run after all', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('I deleted everything')]);
    const desktop = await pair.startDesktop();
    await linkIs(desktop, 'online');
    await writeFile(join(pair.root, 'list.txt'), 'x');
    const upload = slowUpload(laptop);
    await desktop.manager.sendToLaptop('chat', 'Delete everything on this list.', { files: ['list.txt'] });
    await until(upload.started, 'the files are on their way');
    expect(await desktop.tool('laptop_interrupt')).toBe('Stopped.');
    upload.finish();
    await pause(200);
    expect(turnCount(laptop.agent())).toBe(0);
  });

  it('is stopped when the laptop has it already, but its reply was lost', async () => {
    const pair = await makePair();
    let gate!: Gate;
    const laptop = await pair.startLaptop([toolCallResponse('call', 'work', {}), textResponse('I deleted everything')], ctx => { gate = gateTool(ctx); });
    const desktop = await pair.startDesktop();
    await linkIs(desktop, 'online');
    const client = clientOf(desktop);
    const deliver = client.deliver!.bind(client);
    client.deliver = async (...args) => { await deliver(...args); desktop.manager.sendHuman('chat', { text: '@laptop stop' }); throw new TypeError('fetch failed'); };
    desktop.manager.sendHuman('chat', { text: '@laptop delete everything' });
    await until(() => gate.started() === 1, 'the laptop has begun');
    expect(states(desktop)).toEqual(['cancelled']);
    await until(() => laptop.agent()!.status === 'idle', 'the laptop is stopped');
    expect(texts(desktop)).toEqual(['delete everything', 'stop']);
  });
});

describe('a reply that got lost, or a crash between two writes', () => {
  /** Stops in the middle of its answer until it may go on. */
  class SlowWriter extends MockAdapter {
    writing = false;
    goOn = (): void => undefined;
    private readonly allowed = new Promise<void>(resolve => { this.goOn = resolve; });
    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      for await (const chunk of super.stream(options)) {
        if (chunk.type === 'text-delta' && !this.writing) { this.writing = true; await this.allowed; }
        yield chunk;
      }
    }
  }

  it('does not end the laptop harness with an uncaught exception', async () => {
    const fatal: unknown[] = [];
    const listener = (error: unknown): void => { fatal.push(error); };
    process.on('uncaughtException', listener);
    cleanup(() => { process.off('uncaughtException', listener); });
    const health = await listen((_request, response) => { response.writeHead(200).end(); });
    const slow = { provider: 'slow', model: 'slow', healthUrl: `${health}/health` };
    const { options, loaded } = await loadingDesktop();
    const pair = await makePair({ ...options, laptopConfig: { modelControl: { scriptPath: 'C:\\bin\\switch.ps1', routes: [slow], defaultRoute: slow } } });
    const writer = new SlowWriter([textResponse('laptop answer')]);
    await pair.startLaptop([], ctx => { ctx.llm.registerAdapter(['slow'], writer); });
    let think!: Gate;
    const desktop = await pair.startDesktop([toolCallResponse('call', 'think', {}), textResponse('desktop answer')], ctx => { think = gateTool(ctx, 'think'); });
    const lost = loseReply(desktop, 'inform');
    desktop.manager.sendHuman('chat', { text: 'which one?' });
    await until(() => writer.writing, 'the laptop is answering');
    loaded();
    await until(() => think.started() === 1, 'both at work');
    think.release();
    await until(lost, 'the laptop was told what the desktop answered');
    await pause(80);
    writer.goOn();
    await settled(desktop);
    await pause(50);
    expect(fatal).toEqual([]);
  });

  it('does not make the next message to the laptop fail', async () => {
    const pair = await makePair();
    let work!: Gate;
    const laptop = await pair.startLaptop([toolCallResponse('call', 'work', {}), textResponse('done')], ctx => { work = gateTool(ctx); });
    const desktop = await pair.startDesktop();
    desktop.manager.sendHuman('chat', { text: '@laptop build it' });
    await until(() => work.started() === 1, 'laptop at work');
    desktop.manager.sendHuman('chat', { text: '@desktop hello' });
    await until(() => texts(desktop).includes('desktop answer'), 'something the laptop has to be told');
    const lost = loseReply(desktop, 'deliver');
    desktop.manager.sendHuman('chat', { text: '@laptop use the blue one' });
    await until(() => lost() && states(desktop).every(state => state !== 'queued'), 'handed over all the same');
    desktop.manager.sendHuman('chat', { text: '@laptop and test it' });
    await pause(150);
    work.release();
    await settled(desktop);
    expect(states(desktop)).toEqual(['completed', 'completed', 'completed', 'completed']);
    expect(inputs(laptop.agent()).filter(text => text.includes('desktop answer'))).toHaveLength(1);
  });

  it('does not make every message to the desktop fail from then on', async () => {
    const pair = await makePair();
    const root = await directory();
    const start = async (name: string, dataDir: string, responses: Parameters<typeof makeContext>[0]) => {
      const ctx = await makeContext(responses);
      await ctx.plugin(JsonlSessionPersistence, { root: join(root, name) });
      return await startBridge({ ...pair.desktopConfig, dataDir }, ctx);
    };
    await pair.startLaptop([textResponse('from the laptop')]);
    const first = await start('before', pair.desktopConfig.dataDir, [textResponse('hi')]);
    first.manager.sendHuman('chat', { text: '@desktop hello' });
    await settled(first);
    first.manager.sendHuman('chat', { text: '@laptop hello' });
    await until(() => first.agent()!.inbox.nextStep.some(item => item.id.includes('settled')), 'the desktop agent has been told');
    await first.ctx.sessions.flush(first.agent()!.session);
    await pause(80);
    // Killed when the session's log was written, and the chat's file not yet.
    await cp(join(root, 'before'), join(root, 'after'), { recursive: true, filter: path => !path.endsWith('.lock') });
    const state = JSON.parse(await readFile(join(pair.desktopConfig.dataDir, 'chat.json'), 'utf8')) as { messages: { id: string }[]; pending: { desktop: unknown[] } };
    state.pending.desktop = state.messages.slice(-1);
    await mkdir(join(root, 'data'));
    await writeFile(join(root, 'data', 'chat.json'), JSON.stringify(state));
    const second = await start('after', join(root, 'data'), [textResponse('one'), textResponse('two')]);
    for (const text of ['@desktop are you back?', '@desktop hello?']) { second.manager.sendHuman('chat', { text }); await settled(second); }
    expect(states(second).slice(-2)).toEqual(['completed', 'completed']);
  }, 15_000);
});

describe('what the laptop agent does by itself when a background job has ended', () => {
  /** The laptop has started a job for the desktop agent, and now works on what came of it. */
  async function followingUp(laptopConfig: Parameters<typeof makePair>[0] = {}) {
    const pair = await makePair(laptopConfig);
    let gate!: Gate;
    let shell!: StubShell;
    const laptop = await pair.startLaptop([
      toolCallResponse('a', 'background', {}), textResponse('Started, I will report.'), toolCallResponse('b', 'work', {}), textResponse('The backup is done.'), textResponse('other answer'),
    ], async ctx => { await ctx.plugin(StubShell); shell = ctx.shell as StubShell; backgroundTool(ctx); gate = gateTool(ctx); });
    const desktop = await pair.startDesktop([textResponse('waiting'), textResponse('great')]);
    await desktop.tool('laptop_send', { message: 'Run the backup.' });
    await until(() => texts(desktop).includes('waiting') && desktop.agent()!.status === 'idle', 'told that it runs');
    jobDone(laptop.agent()!, JOBS[0]);
    await until(() => gate.started() === 1, 'the laptop agent goes on');
    return { pair, laptop, desktop, gate, shell };
  }

  it('is reported to the agent that gave the task', async () => {
    const { desktop, gate } = await followingUp();
    gate.release();
    await until(() => texts(desktop).includes('The backup is done.'), 'the result');
    await until(() => texts(desktop).includes('great'), 'the desktop agent goes on with it');
  });

  it('can be stopped', async () => {
    const { laptop, desktop } = await followingUp();
    await pause(50);
    desktop.manager.sendHuman('chat', { text: '@laptop stop' });
    await until(() => laptop.agent()!.status === 'idle', 'stopped');
  });

  it('is one task, so another chat has to wait', async () => {
    const { laptop, desktop } = await followingUp();
    await pause(50);
    const other = await desktop.manager.createConversation({ title: 'Other' });
    desktop.manager.sendHuman(other.id, { text: '@laptop hello' });
    await pause(150);
    expect(states(desktop, other.id)).toEqual(['queued']);
    expect(laptop.manager.listConversations()).toHaveLength(1);
  });

  it('is work, so the laptop does not turn its agent off meanwhile', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { shell } = await followingUp({ laptopConfig: { idle: { minutes: 40 / 60_000, stopScript: 'C:\\bin\\down.ps1' } } });
    await pause(80);
    vi.advanceTimersByTime(5_000);
    await pause(30);
    expect(shell.commands).toEqual([]);
  });

  it('and what it starts then still belongs to the chat, whatever was typed in the harness', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop([
      toolCallResponse('a', 'background', {}), textResponse('testing'), textResponse('private'),
      toolCallResponse('b', 'background', {}), textResponse('fixed one, testing again'), textResponse('all green'),
    ], backgroundTool);
    desktop.manager.sendHuman('chat', { text: '@desktop run the tests and fix what fails' });
    await until(() => texts(desktop).includes('testing'), 'first run');
    typed(desktop.agent()!, 'something else, in the harness');
    await desktop.agent()!.whenIdle();
    for (const id of JOBS) { jobDone(desktop.agent()!, id); await desktop.agent()!.whenIdle(); }
    expect(texts(desktop)).toEqual(['run the tests and fix what fails', 'testing', 'fixed one, testing again', 'all green']);
  });
});

describe('a typed stop', () => {
  it('stops the desktop agent while it works on a result of the laptop, and wakes nobody', async () => {
    const pair = await makePair();
    let gate!: Gate;
    const laptop = await pair.startLaptop([textResponse('the list'), textResponse('What should I stop?')]);
    const desktop = await pair.startDesktop([toolCallResponse('call', 'work', {}), textResponse('deleted them all')], ctx => { gate = gateTool(ctx); });
    await desktop.tool('laptop_send', { message: 'List the old files.' });
    await until(() => gate.started() === 1, 'the desktop agent works on the list');
    desktop.manager.sendHuman('chat', { text: 'stop' });
    await until(() => desktop.agent()!.status === 'idle', 'stopped');
    await pause(80);
    expect(turnCount(laptop.agent())).toBe(1);
  });

  it('stays a stop: the desktop agent does not go on because its laptop task was stopped', async () => {
    const pair = await makePair();
    let work!: Gate;
    let think!: Gate;
    await pair.startLaptop([toolCallResponse('call', 'work', {})], ctx => { work = gateTool(ctx); });
    const desktop = await pair.startDesktop([
      toolCallResponse('a', 'laptop_send', { message: 'Do it.' }), toolCallResponse('b', 'think', {}), textResponse('It was stopped, so I do it myself.'),
    ], ctx => { think = gateTool(ctx, 'think'); });
    desktop.manager.sendHuman('chat', { text: '@desktop have the laptop do it' });
    await until(() => work.started() === 1 && think.started() === 1, 'both at work');
    desktop.manager.sendHuman('chat', { text: 'stop' });
    await settled(desktop);
    await pause(100);
    expect(turnCount(desktop.agent())).toBe(1);
  });
});

it('an answer that names a file in use still arrives, and so does everything else', async () => {
  const pair = await makePair();
  const folder = join(pair.laptopConfig.dataDir, 'files', 'chat');
  await mkdir(folder, { recursive: true });
  const file = join(folder, 'disk.vhdx');
  await writeFile(file, 'x');
  const holder = spawn('powershell', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${file}','Open','ReadWrite','None'); 'held'; Start-Sleep 20`], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  cleanup(() => new Promise<void>(resolve => { holder.once('exit', () => { resolve(); }); holder.kill(); }));
  let held = false;
  holder.stdout.on('data', () => { held = true; });
  await until(() => held, 'file in use', 15_000);
  await pair.startLaptop([textResponse('It runs from disk.vhdx.')]);
  const desktop = await pair.startDesktop();
  desktop.manager.sendHuman('chat', { text: '@laptop start the virtual machine' });
  await until(() => texts(desktop).includes('It runs from disk.vhdx.'), 'answer');
}, 25_000);

it('a message written off after a restart does not run when the harness page opens the session first', async () => {
  const pair = await makePair();
  const root = await directory();
  const before = await makeContext([toolCallResponse('call', 'work', {})]);
  await before.plugin(JsonlSessionPersistence, { root: join(root, 'before') });
  const gate = gateTool(before);
  const first = await startBridge(pair.desktopConfig, before);
  first.manager.sendHuman('chat', { text: '@desktop build it' });
  await until(() => gate.started() === 1, 'working');
  first.manager.sendHuman('chat', { text: '@desktop then delete the old version' });
  await until(() => first.agent()!.inbox.nextStep.length === 1, 'the second message waits');
  // The process is killed: both logs stay as they are at this moment.
  await before.sessions.flush(first.agent()!.session);
  await pause(80);
  const copy = { recursive: true, filter: (path: string) => !path.endsWith('.lock') };
  await cp(join(root, 'before'), join(root, 'after'), copy);
  await cp(pair.desktopConfig.dataDir, join(root, 'data'), copy);
  const after = await makeContext([textResponse('yes'), textResponse('and deleted')]);
  await after.plugin(JsonlSessionPersistence, { root: join(root, 'after') });
  const second = await startBridge({ ...pair.desktopConfig, dataDir: join(root, 'data') }, after);
  expect(states(second)).toEqual(['interrupted', 'interrupted']);
  await after.agents.resume({ resumeSessionId: SessionId('desktop-session'), agentOptions: route });
  second.manager.sendHuman('chat', { text: '@desktop are you back?' });
  await until(() => texts(second).includes('yes'), 'answer');
  expect(inputs(second.agent())).not.toContain('then delete the old version');
}, 15_000);

it('a chat keeps its files when the list of chats could not be written at first', async () => {
  const pair = await makePair();
  const laptop = await pair.startLaptop([textResponse('hello')]);
  const desktop = await pair.startDesktop();
  await linkIs(desktop, 'online');
  const registry = join(pair.laptopConfig.dataDir, 'conversations.json');
  await mkdir(registry); // Something holds the file.
  const chat = await desktop.manager.createConversation({ title: 'New' });
  desktop.manager.sendHuman(chat.id, { text: '@laptop write a report' });
  await until(() => texts(desktop, chat.id).includes('hello'), 'answer', 8_000);
  await rmdir(registry);
  const report = join(pair.laptopConfig.dataDir, 'files', chat.id.slice(0, 8), 'report.md');
  await mkdir(join(report, '..'), { recursive: true });
  await writeFile(report, 'an hour of work');
  await pause(5_200); // Long enough for the housekeeping. Then the laptop agent is started again, as after every idle half hour.
  await laptop.stop();
  await pair.startLaptop();
  expect(existsSync(report)).toBe(true);
}, 25_000);

it('Stop in the harness page does not leave the next chat message waiting forever', async () => {
  const pair = await makePair();
  let gate!: Gate;
  const desktop = await pair.startDesktop([toolCallResponse('call', 'work', {}), textResponse('answer')], ctx => { gate = gateTool(ctx); });
  desktop.manager.sendHuman('chat', { text: '@desktop build it' });
  await until(() => gate.started() === 1, 'working');
  desktop.manager.sendHuman('chat', { text: '@desktop and what is the time?' });
  await until(() => desktop.agent()!.inbox.nextStep.length === 1, 'the second message waits');
  desktop.agent()!.cancel({ kind: 'user' }, { keepInbox: true }); // What the page's button does.
  await settled(desktop); // Longer than one round of housekeeping.
}, 15_000);

it('a task that waits behind a long one is not given up because the connection fails for a moment', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const pair = await makePair({ peer: { queueTtlMinutes: 300 / 60_000 } }); // The hour a task may wait takes 300 ms here.
  let gate!: Gate;
  await pair.startLaptop([toolCallResponse('call', 'work', {}), textResponse('one'), textResponse('two')], ctx => { gate = gateTool(ctx); });
  const desktop = await pair.startDesktop([textResponse('ok'), textResponse('ok')]);
  await desktop.tool('laptop_send', { message: 'A long task.' });
  await until(() => gate.started() === 1, 'working');
  await desktop.tool('laptop_send', { message: 'The next one.', mode: 'queue' });
  await pause(400);
  const client = clientOf(desktop);
  const health = client.health!.bind(client);
  let failed = false;
  client.health = async () => { if (failed) return await health(); failed = true; throw new Error('one lost packet'); };
  await linkIs(desktop, 'offline');
  await pause(20);
  vi.advanceTimersByTime(5_000); // Housekeeping.
  gate.release();
  await settled(desktop);
  expect(states(desktop)).toEqual(['completed', 'completed']);
}, 15_000);

it('an offered answer such as "Cancel" is an answer, not a stop', async () => {
  const pair = await makePair();
  const desktop = await pair.startDesktop([toolCallResponse('call', 'work', {}), textResponse('ok')], ctx => { gateTool(ctx); });
  desktop.manager.sendHuman('chat', { text: '@desktop clean up' });
  await until(() => desktop.agent()!.status === 'running', 'running');
  const agent = desktop.agent()!;
  const request = { agent, questions: [{ id: 'q', question: 'Delete the folder?', options: [{ label: 'Delete' }, { label: 'Cancel' }] }] };
  const answer = desktop.ctx.waterfall(scopeTarget(agent, agent), 'user-questions/request', request as never, () => Promise.reject(Object.assign(new Error('nobody'), { code: 'NO_PROVIDER' })));
  await until(() => desktop.manager.listConversations()[0]!.needs_you === true, 'question shown');
  desktop.manager.sendHuman('chat', { text: '@desktop Cancel' }); // What the app sends for a tap.
  expect(await Promise.race([answer, pause(300)])).toEqual({ answers: [{ id: 'q', selected: ['Cancel'] }] });
  expect(agent.status).toBe('running');
});

it('a message whose turn ends without an answer visibly fails', async () => {
  const pair = await makePair();
  await pair.startLaptop([toolCallResponse('call', 'no_such_tool', {}), textResponse('')]);
  const desktop = await pair.startDesktop();
  desktop.manager.sendHuman('chat', { text: '@laptop is the disk full?' });
  await settled(desktop);
  expect(texts(desktop)).toHaveLength(1);
  expect(turnOf(desktop)).toMatchObject({ state: 'failed' });
});

it('unless the agent wrote to the person in between', async () => {
  const pair = await makePair();
  await pair.startLaptop([toolCallResponse('call', 'message_human', { message: 'half full' }), textResponse('')]);
  const desktop = await pair.startDesktop();
  desktop.manager.sendHuman('chat', { text: '@laptop is the disk full?' });
  await settled(desktop);
  expect(texts(desktop)).toEqual(['is the disk full?', 'half full']);
  expect(turnOf(desktop)).toMatchObject({ state: 'completed' });
});

it('a task stopped while the laptop opens the chat does not run', async () => {
  const pair = await makePair();
  let go = (): void => undefined;
  let opening = false;
  const opened = new Promise<void>(resolve => { go = resolve; });
  await pair.startLaptop([textResponse('did it')], ctx => { ctx.on('agent/created', async () => { opening = true; await opened; return undefined; }); });
  const desktop = await pair.startDesktop();
  desktop.manager.sendHuman('chat', { text: '@laptop delete the old files' });
  await until(() => opening, 'the session is being opened');
  desktop.manager.sendHuman('chat', { text: '@laptop stop' });
  await until(() => turnOf(desktop)?.state === 'cancelled', 'stopped');
  go();
  await pause(150);
  expect(texts(desktop)).not.toContain('did it');
});

describe('the desktop agent is told of a laptop that disappeared in the middle of its task', () => {
  it('even if no model was loaded after exactly ten minutes', async () => {
    let running: unknown[] = [{ model: 'mock', state: 'ready' }];
    const url = await listen((_request, response) => { response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ running })); });
    const pair = await makePair({ desktopConfig: { desktopModel: { runningUrl: `${url}/running`, provider: 'mock' } } });
    let gate!: Gate;
    const laptop = await pair.startLaptop([toolCallResponse('call', 'work', {})], ctx => { gate = gateTool(ctx); });
    const desktop = await pair.startDesktop([textResponse('I told the human')]);
    await desktop.tool('laptop_send', { message: 'A long task.' });
    await until(() => gate.started() === 1 && turnOf(desktop)?.state === 'working', 'working');
    await laptop.stop();
    desktop.manager.wakeLaptop();
    await linkIs(desktop, 'offline');
    running = [];
    const real = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => real() + 11 * 60_000);
    const passes = async () => { for (let index = 0; index < 5; index += 1) { desktop.manager.wakeLaptop(); await pause(30); } };
    await passes();
    running = [{ model: 'mock', state: 'ready' }];
    await passes();
    expect(inputs(desktop.agent()).join('\n')).toContain('[Laptop notice]');
  });

  it('also when the laptop is there but its harness does not start', async () => {
    const pair = await makePair();
    const createdAt = new Date().toISOString();
    await mkdir(pair.desktopConfig.dataDir, { recursive: true });
    await writeFile(join(pair.desktopConfig.dataDir, 'chat.json'), JSON.stringify({
      messages: [{ id: 'task', sequence: 1, conversationId: 'chat', sender: 'desktop', kind: 'text', text: 'A long task.', rawText: 'A long task.', createdAt, audience: 'laptop', channel: 'peer' }],
      pending: { desktop: [], laptop: [] }, responded: { desktop: [], laptop: [] },
      turns: [{ messageId: 'task', device: 'laptop', origin: 'desktop', state: 'working', mode: 'turn', notify: true, notified: false, queuedAt: createdAt }],
    }));
    const { baseUrl: _fixed, ...peer } = pair.desktopConfig.peer!;
    const ssh = { command: 'C:\\no\\such\\ssh.exe', host: 'laptop', user: 'me', keyFile: 'C:\\key', knownHostsFile: 'C:\\hosts', remotePort: 1, startCommand: 'start' };
    Object.assign(pair.desktopConfig, { peer: { ...peer, ssh } });
    const desktop = await pair.startDesktop([textResponse('I told the human')]);
    const link = (desktop.manager as unknown as { link: { options: { probe?: () => Promise<boolean> }; tunnel: unknown; kick(): Promise<void> } }).link;
    link.options.probe = () => Promise.resolve(true);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    // The connection stands, but nobody listens behind it, and every attempt to start the harness fails.
    for (let minute = 0; minute < 15; minute += 1) {
      link.tunnel = { process: { exited: false, stop: () => undefined }, port: 9 };
      vi.setSystemTime(Date.now() + 61_000);
      await link.kick();
      await pause(10);
    }
    expect(inputs(desktop.agent()).join('\n')).toContain('[Laptop notice]');
  }, 15_000);
});

describe('a voice message', () => {
  const recording = { kind: 'audio' as const, mime: 'audio/wav', dataBase64: 'aGVsbG8=' };
  let written = (): void => undefined;
  class Speech extends Service {
    constructor(ctx: Context) { super(ctx, 'speechToText'); }
    resolve(request: object): object { return request; }
    async transcribe(): Promise<{ text: string }> { await new Promise<void>(resolve => { written = resolve; }); return { text: 'water the plants' }; }
  }
  async function voicePair() {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('laptop 1'), textResponse('laptop 2')], attachments(pair.root));
    const desktop = await pair.startDesktop([textResponse('desktop 1'), textResponse('desktop 2')], async ctx => { await attachments(pair.root)(ctx); await ctx.plugin(Speech); });
    await linkIs(desktop, 'online');
    return { laptop, desktop };
  }

  it.each(['desktop', 'laptop'] as const)('to one agent is told to the other in words as well (%s)', async other => {
    const asked = other === 'desktop' ? 'laptop' : 'desktop';
    const pair = await voicePair();
    pair.desktop.manager.sendHuman('chat', { text: `@${asked} note.wav`, ...recording });
    await pause(50);
    written();
    await settled(pair.desktop);
    pair.desktop.manager.sendHuman('chat', { text: `@${other} did you hear that?` });
    await settled(pair.desktop);
    expect(inputs(pair[other].agent()).join('\n')).toContain('water the plants');
  });

  it('is not overtaken by what is written right after it', async () => {
    const { laptop, desktop } = await voicePair();
    desktop.manager.sendHuman('chat', { text: '@laptop note.wav', ...recording });
    desktop.manager.sendHuman('chat', { text: '@laptop before noon please' });
    await pause(150);
    written();
    await settled(desktop);
    const seen = inputs(laptop.agent()).join('\n');
    expect(seen.indexOf('before noon please')).toBeGreaterThan(seen.indexOf('water the plants'));
  });
});

it('a stop does not make an agent forget what was said while it worked', async () => {
  const pair = await makePair();
  let gate!: Gate;
  await pair.startLaptop([textResponse('My address is 192.0.2.10.')]);
  const desktop = await pair.startDesktop([toolCallResponse('call', 'work', {}), textResponse('done')], ctx => { gate = gateTool(ctx); });
  desktop.manager.sendHuman('chat', { text: '@desktop build it' });
  await until(() => gate.started() === 1, 'working');
  desktop.manager.sendHuman('chat', { text: '@laptop what is your address?' });
  await until(() => desktop.agent()!.inbox.nextStep.some(item => item.id.includes('settled')), 'the desktop agent will be told');
  desktop.manager.sendHuman('chat', { text: '@desktop stop' });
  await until(() => desktop.agent()!.status === 'idle', 'stopped');
  desktop.manager.sendHuman('chat', { text: '@desktop use its address' });
  await until(() => texts(desktop).includes('done'), 'answer');
  expect(inputs(desktop.agent()).join('\n')).toContain('192.0.2.10');
});

it('an answer hands over the files it names, however full the folder is', async () => {
  const pair = await makePair();
  const folder = join(pair.laptopConfig.dataDir, 'files', 'chat');
  await mkdir(join(folder, 'photos'), { recursive: true });
  await Promise.all(Array.from({ length: 501 }, (_value, index) => writeFile(join(folder, 'photos', `${index}.txt`), 'x')));
  await writeFile(join(folder, 'report.md'), '# Report');
  await pair.startLaptop([textResponse(`Done: ${join(folder, 'report.md')}`)]);
  const desktop = await pair.startDesktop();
  desktop.manager.sendHuman('chat', { text: '@laptop sort my photos and write a report' });
  await settled(desktop);
  expect(desktop.manager.messages('chat').at(-1)?.files?.names).toEqual(['report.md']);
});

describe('smaller ones', () => {
  it('a long text for the laptop does not fill the memory of the desktop agent', async () => {
    const pair = await makePair();
    await pair.startLaptop([textResponse('two errors')]);
    const desktop = await pair.startDesktop([textResponse('hi')]);
    desktop.manager.sendHuman('chat', { text: `@laptop what is wrong in this log? ${'x'.repeat(400_000)}` });
    await settled(desktop);
    desktop.manager.sendHuman('chat', { text: '@desktop hello' });
    await settled(desktop);
    expect(inputs(desktop.agent()).join('\n').length).toBeLessThan(20_000);
  });

  it('a deleted chat does not get its history file back', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop();
    const desktop = await pair.startDesktop();
    await linkIs(desktop, 'online');
    const chat = await desktop.manager.createConversation({ title: 'Secret' });
    await writeFile(join(pair.root, 'a.txt'), 'x');
    const upload = slowUpload(laptop);
    await desktop.manager.sendToLaptop(chat.id, 'my secret', { files: ['a.txt'] });
    await until(upload.started, 'the files are on their way');
    await desktop.manager.deleteConversation(chat.id);
    upload.finish();
    await pause(300);
    expect(existsSync(join(pair.desktopConfig.dataDir, `${chat.id}.json`))).toBe(false);
  });

  it('the notice about a stop that failed does not stay for good', async () => {
    const pair = await makePair();
    let gate!: Gate;
    const laptop = await pair.startLaptop([toolCallResponse('call', 'work', {})], ctx => { gate = gateTool(ctx); });
    const desktop = await pair.startDesktop();
    desktop.manager.sendHuman('chat', { text: '@laptop work' });
    await until(() => gate.started() === 1 && turnOf(desktop)?.state === 'working', 'working');
    await laptop.stop();
    desktop.manager.wakeLaptop();
    await linkIs(desktop, 'offline');
    desktop.manager.sendHuman('chat', { text: '@laptop stop' });
    await until(() => desktop.manager.notice('chat')?.includes('could not be stopped') === true, 'notice');
    await pair.startLaptop();
    desktop.manager.wakeLaptop();
    await settled(desktop);
    desktop.manager.sendHuman('chat', { text: '@desktop hi' });
    await settled(desktop);
    expect(desktop.manager.notice('chat')).toBeUndefined();
  });
});

describe('when the laptop cannot finish its part of a message to both', () => {
  const broken = [() => { throw new Error('503: {"message":"the model is gone","type":"unavailable_error","code":503}'); }];
  const lastNotice = (desktop: Bridge): string => inputs(desktop.agent()).find(text => text.includes('[Laptop task')) ?? '';

  it('tells the desktop agent, which leads, and says what it was about', async () => {
    const pair = await makePair();
    await pair.startLaptop(broken);
    const desktop = await pair.startDesktop([textResponse('I am on it.'), textResponse('I gave it the next step.')]);
    desktop.manager.sendHuman('chat', { text: 'update both computers, and\ndesktop, watch the laptop' });
    await until(() => texts(desktop).includes('I gave it the next step.'), 'the desktop goes on');
    expect(lastNotice(desktop)).toMatch(/^\[Laptop task failed[^\]]*\]\n503: the model is gone\nIt was working on what the human wrote to both of you: "update both computers, and desktop, watch the laptop"\. .*end your turn without writing anything\.$/m);
    await pause(60);
    expect(turnCount(desktop.agent())).toBe(2);
  });

  it.each([
    ['the message was for the laptop alone', '@laptop update yourself', broken, 0],
    ['the person stopped it', 'update both computers', ['hang'] as ['hang'], 1],
  ])('but not when %s', async (_when, text, responses, answers) => {
    const pair = await makePair();
    await pair.startLaptop(responses);
    const desktop = await pair.startDesktop([textResponse('I am on it.')]);
    desktop.manager.sendHuman('chat', { text });
    await until(() => ['failed', 'working'].includes(turnOf(desktop)?.state ?? ''), 'the laptop has begun');
    if (answers === 1) await desktop.manager.interrupt('chat');
    await settled(desktop);
    await pause(80);
    expect([turnCount(desktop.agent()), lastNotice(desktop)]).toEqual([answers, '']);
  });
});

it('starts the model again when an agent has waited for it for too long', async () => {
  let frozen = 0;
  let shell!: StubShell;
  const server = await listen((request, response) => {
    if (request.url === '/slots') { frozen += 1; response.end('[{"id_task":1,"is_processing":true,"n_prompt_tokens_processed":5}]'); } else response.writeHead(shell.commands.at(-1)?.endsWith("'off'") === true ? 500 : 200).end();
  });
  const model = { provider: 'mock', model: 'mock', healthUrl: `${server}/health` };
  const pair = await makePair({ laptopConfig: { modelControl: {
    scriptPath: 'C:\\bin\\switch.ps1', args: ['muse'], releaseArgs: ['off'], routes: [model], defaultRoute: model, pollIntervalMs: 5, frozenAfterMs: 1,
  } } });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let later = 0;
  const now = Date.now.bind(Date);
  vi.spyOn(Date, 'now').mockImplementation(() => now() + later);
  const laptop = await pair.startLaptop(['hang'], async ctx => { await ctx.plugin(StubShell); shell = ctx.shell as StubShell; });
  await laptop.manager.acceptTurn({
    conversation: { id: 'chat', title: 'Chat', sessionId: 'laptop-session' }, context: [], mode: 'turn', origin: 'human',
    message: { id: 'task', conversation_id: 'chat', sender: 'human', kind: 'text', text: 'Think.' },
  });
  await until(() => laptop.manager.turns('chat')[0]?.state === 'working', 'it waits for the model');
  const pass = async (waited: number): Promise<void> => { later = waited; vi.advanceTimersByTime(5_000); await pause(60); };
  await pass(60_000);
  expect(frozen).toBe(0);
  await pass(100_000);
  expect([frozen, shell.commands.length]).toEqual([1, 0]);
  await pass(105_000);
  await until(() => shell.commands.length === 2, 'off and on again');
  expect(shell.commands.map(command => command.split("' '")[1])).toEqual(["off'", "muse'"]);
});

describe('when the laptop\'s agent has the laptop restarted', () => {
  const NOTE = 'The driver is installed. Check it, then write the final report.';
  const ask = (args = {}) => toolCallResponse('call', 'restart_laptop', { note: NOTE, ...args });
  const setUp = async (onRun: StubShell['onRun'] = () => ({ exitCode: 0 }), config = {}) => {
    const pair = await makePair({ laptopConfig: { restartScript: 'C:\\bin\\restart.ps1', ...config } });
    const file = join(pair.laptopConfig.dataDir, 'restart.json');
    let shell!: StubShell;
    const start = (...responses: Parameters<typeof pair.startLaptop>[0] & object) => pair.startLaptop(responses, async ctx => {
      await ctx.plugin(StubShell);
      shell = ctx.shell as StubShell;
      shell.onRun = onRun;
    });
    return { ...pair, file, start, ran: () => shell.commands.map(command => command.replace(/^& '.*?'\s*/, '')) };
  };

  it('it goes on afterwards with its own note, and the person gets the answer to the same task', async () => {
    const { file, start, startDesktop, ran } = await setUp();
    const laptop = await start(ask());
    const desktop = await startDesktop();
    desktop.manager.sendHuman('chat', { text: '@laptop update the driver, restart, and report' });
    await until(() => turnOf(desktop)?.detail === 'The laptop is restarting. It goes on afterwards.', 'the desktop knows');
    expect([turnOf(desktop)?.state, ran()]).toEqual(['working', ['']]);
    await laptop.stop();
    const left = JSON.parse(await readFile(file, 'utf8')) as { note: string; uptime: number };
    // The computer has been on for a shorter time than before.
    await writeFile(file, JSON.stringify({ ...left, uptime: Number.MAX_SAFE_INTEGER }));
    const back = await start(textResponse('The driver works.'));
    await until(() => turnOf(desktop)?.state === 'completed', 'done', 8_000);
    expect(inputs(back.agent()).at(-1)).toContain(`[The laptop has restarted, as you wanted. Go on in this chat where you were.]\nYour note: ${NOTE}`);
    expect(texts(desktop)).toEqual(['update the driver, restart, and report', 'The driver works.']);
    expect(desktop.manager.turns('chat')).toHaveLength(1);
    expect(existsSync(file)).toBe(false);
  });

  it('a harness that was only started again reports the task as interrupted, as always', async () => {
    const { file, start, startDesktop } = await setUp();
    const laptop = await start(ask());
    const desktop = await startDesktop();
    desktop.manager.sendHuman('chat', { text: '@laptop restart' });
    await until(() => existsSync(file) && turnOf(desktop)?.detail?.includes('restarting') === true, 'restarting');
    await laptop.stop();
    await start();
    await until(() => turnOf(desktop)?.state === 'interrupted', 'interrupted', 8_000);
    expect(existsSync(file)).toBe(false);
  });

  it('it is told when somebody sits there, or when no restart comes, and can go on at once', async () => {
    const { file, start, startDesktop, ran } = await setUp(() => ran().at(-1) === "'force'" ? { exitCode: 0 } : { exitCode: 1, stderr: 'Somebody is signed in.' }, { restartTimeoutMs: 30 });
    const laptop = await start(ask(), ask({ signed_in_ok: true }), textResponse('It did not restart.'));
    const desktop = await startDesktop();
    desktop.manager.sendHuman('chat', { text: '@laptop restart' });
    await until(() => texts(desktop).includes('It did not restart.'), 'its report');
    const results = laptop.agent()!.session.snapshotEvents().flatMap(event => event.type === 'tool/result' ? [JSON.stringify(event.data.message.content)] : []);
    expect(results[0]).toContain('Somebody is signed in.');
    expect(results[1]).toContain('the laptop has not restarted');
    expect([ran(), existsSync(file)]).toEqual([['', "'force'"], false]);
  });

  it('the person can take it back', async () => {
    const { file, start, startDesktop, ran } = await setUp();
    await start(ask());
    const desktop = await startDesktop();
    desktop.manager.sendHuman('chat', { text: '@laptop restart' });
    await until(() => turnOf(desktop)?.detail?.includes('restarting') === true, 'restarting');
    await desktop.manager.interrupt('chat');
    await until(() => ran().length === 2 && !existsSync(file), 'taken back');
    expect([turnOf(desktop)?.state, ran()]).toEqual(['cancelled', ['', "'abort'"]]);
  });
});

it('never reports a task as finished without its answer', async () => {
  const pair = await makePair();
  let gate!: ReturnType<typeof gateTool>;
  const laptop = await pair.startLaptop([toolCallResponse('call', 'work', {}), textResponse('42')], ctx => { gate = gateTool(ctx); });
  const { manager } = laptop;
  await manager.acceptTurn({
    conversation: { id: 'chat', title: 'Chat', sessionId: 'laptop-session' }, context: [], mode: 'turn', origin: 'desktop',
    message: { id: 'task', conversation_id: 'chat', sender: 'desktop', kind: 'text', text: 'Compute it.' },
  });
  await until(() => gate.started() === 1, 'working');
  manager.messageHuman('chat', 'half done');
  // The task ends while the files of that message are looked up.
  vi.spyOn(manager as unknown as { handedOver: () => Promise<undefined> }, 'handedOver').mockImplementationOnce(async () => {
    gate.release();
    await until(() => manager.turns('chat')[0]?.state === 'completed', 'finished meanwhile');
    return undefined;
  });
  const finished = async () => {
    const { messages, turns } = await manager.syncForPeer({ ack_messages: [], ack_turns: [] });
    return turns.filter(({ turn }) => turn.state === 'completed').map(({ turn }) => messages.find(message => message.id === turn.settlementId)?.text);
  };
  expect(await finished()).toEqual([]);
  expect(await finished()).toEqual(['42']);
});

describe('a chat that gets very long', () => {
  it('never fills an agent\'s memory: it gets what is new, up to a fixed size, however much there is', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('laptop here')]);
    const desktop = await pair.startDesktop([textResponse('desktop here')]);
    // Years of chat, of which this agent has seen nothing: four million characters.
    for (let index = 0; index < 400; index += 1) {
      const message = { ...desktop.manager.messageHuman('chat', `${index} ${'word '.repeat(2_000)}`) };
      expect(message.text.length).toBeGreaterThan(9_000);
    }
    desktop.manager.sendHuman('chat', { text: 'and now?' });
    await settled(desktop);
    for (const agent of [desktop.agent(), laptop.agent()]) {
      const seen = inputs(agent).join('\n');
      expect(seen).toContain('and now?');
      expect(seen.length).toBeLessThan(60_000);
    }
    expect(inputs(laptop.agent()).join('\n')).toMatch(/earlier messages are left out here/);
  });

  it('gives a message that alone would fill it as a file, with its beginning and its end', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('laptop here')]);
    const desktop = await pair.startDesktop([textResponse('desktop here')]);
    const log = `What is wrong here?\n${'2026-12-30 all is well\n'.repeat(60_000)}ERROR: the disk is full`;
    desktop.manager.sendHuman('chat', { text: log });
    await settled(desktop);
    for (const agent of [desktop.agent(), laptop.agent()]) {
      const seen = inputs(agent).findLast(text => text.includes('What is wrong here?'))!;
      expect(seen.length).toBeLessThan(60_000);
      expect(seen).toContain('ERROR: the disk is full');
      const path = /All of it is in (.+?)\. Search it/.exec(seen)![1]!;
      expect(await readFile(path, 'utf8')).toBe(log);
    }
    // The person still sees all of what they wrote.
    expect(texts(desktop)[0]).toBe(log);
  });
});
