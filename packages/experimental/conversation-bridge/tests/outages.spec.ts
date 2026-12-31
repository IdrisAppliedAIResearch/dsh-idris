import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { describe, expect, it } from 'vitest';
import { textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts';
import type { TurnRecord } from '../src/router.ts';
import { gateTool, inputs, listen, makePair, pause, StubShell, texts, turnCount, until, type Bridge } from './support.ts';

const turnOf = (bridge: Bridge, device: 'desktop' | 'laptop' = 'laptop', id = 'chat'): TurnRecord | undefined =>
  bridge.manager.turns(id).filter(turn => turn.device === device).at(-1);

describe('when something is not available', () => {
  it('tells on the desktop where either agent waits for a person in its browser', async () => {
    let waits: unknown = [];
    const browser = (list: () => unknown) => (ctx: Context) => { ctx.provide('agentBrowser', { waiting: list }); };
    const one = { session: 's-1', reason: 'Please sign in', since: 1 };
    const pair = await makePair();
    await pair.startLaptop(undefined, browser(() => waits));
    const desktop = await pair.startDesktop(undefined, browser(() => [{ ...one, session: 'd-1' }]));
    const seen = async (): Promise<unknown> => (await desktop.manager.presence()).laptop.browser;
    await until(async () => (await desktop.manager.presence()).laptop.state === 'online', 'online');
    expect((await desktop.manager.presence()).desktop.browser).toEqual([{ ...one, session: 'd-1' }]);
    expect(await seen()).toEqual([]);
    waits = [{ ...one, parent: 'p-1', extra: 'x' }, null, 7, { session: 1 }, { ...one, reason: 'a'.repeat(900) }];
    await until(async () => (await seen() as unknown[]).length === 2, 'the waits');
    expect(await seen()).toEqual([{ ...one, parent: 'p-1' }, { ...one, reason: 'a'.repeat(300) }]);
    waits = 'nonsense';
    await until(async () => (await seen() as unknown[]).length === 0, 'nothing any more');
  });

  it('queues for a laptop that is off and delivers when it comes back', async () => {
    const pair = await makePair({ desktop: [textResponse('got it')] });
    const desktop = await pair.startDesktop();
    await until(async () => (await desktop.manager.presence()).laptop.state === 'offline', 'offline');
    const sent = JSON.parse(await desktop.tool('laptop_send', { message: 'Do this later.' })) as Record<string, string>;
    expect(sent.accepted).toBe(true);
    expect(sent.next).toContain('does not answer yet');
    expect(sent.task).toContain('queued');
    await pair.startLaptop([textResponse('done late')]);
    void desktop.tool('laptop_status');
    desktop.manager.wakeLaptop();
    await until(() => texts(desktop).includes('got it'), 'late result');
  });

  it('never runs a task that waited too long, and says so', async () => {
    const pair = await makePair({ desktop: [textResponse('told the human')] });
    const desktop = await pair.startDesktop();
    await until(async () => (await desktop.manager.presence()).laptop.state === 'offline', 'offline');
    await desktop.tool('laptop_send', { message: 'Stale task.' });
    await desktop.stop();
    // Age the queued task on disk, as if the laptop had been off overnight.
    const file = join(pair.desktopConfig.dataDir, 'chat.json');
    const state = JSON.parse(await readFile(file, 'utf8')) as { turns: Array<{ queuedAt: string }> };
    state.turns[0]!.queuedAt = new Date(Date.now() - 12 * 3_600_000).toISOString();
    await writeFile(file, JSON.stringify(state));
    const restarted = await pair.startDesktop();
    await until(() => texts(restarted).includes('told the human'), 'expiry notice');
    expect(turnOf(restarted)?.state).toBe('expired');
    expect(inputs(restarted.agent()).join('\n')).toMatch(/was never delivered.*\n.*Nothing was run/s);
    const laptop = await pair.startLaptop();
    restarted.manager.wakeLaptop();
    await until(async () => (await restarted.manager.presence()).laptop.state === 'online', 'online');
    await pause(60);
    expect(turnCount(laptop.agent())).toBe(0);
  });

  it('starts the laptop model when none is loaded, and reports a model that will not start', async () => {
    let healthy = false;
    const health = await listen((_request, response) => { response.writeHead(healthy ? 200 : 503).end(); });
    const closed = 'http://127.0.0.1:9/health';
    let url = closed;
    const route = () => ({ provider: 'mock', model: 'mock', healthUrl: url });
    const control = () => ({
      scriptPath: 'C:\\bin\\switch.ps1', args: ['muse'], routes: [route()], defaultRoute: route(), timeoutMs: 2_000, pollIntervalMs: 5,
    });
    const pair = await makePair({ desktop: [textResponse('explained'), textResponse('worked')] });
    let shell!: StubShell;
    const useShell = async (ctx: Context) => { await ctx.plugin(StubShell); shell = ctx.shell as StubShell; };

    Object.assign(pair.laptopConfig, { modelControl: control() });
    const broken = await pair.startLaptop([textResponse('never')], async ctx => {
      await useShell(ctx);
      shell.onRun = () => ({ exitCode: 1, stderr: 'VRAM not freed (used 8000 MiB)' });
    });
    const desktop = await pair.startDesktop();
    await desktop.tool('laptop_send', { message: 'Try.' });
    await until(() => texts(desktop).includes('explained'), 'failure notice');
    expect(turnOf(desktop)).toMatchObject({ state: 'failed' });
    expect(inputs(desktop.agent()).join('\n')).toContain('VRAM not freed');
    expect(turnCount(broken.agent())).toBe(0);
    await broken.stop();

    url = `${health}/health`;
    healthy = true;
    Object.assign(pair.laptopConfig, { modelControl: control() });
    await pair.startLaptop([textResponse('fine now')], useShell);
    desktop.manager.wakeLaptop();
    const failed = turnOf(desktop)!.messageId;
    const again = desktop.manager.retry('chat', failed, 'laptop');
    // A second tap returns the same retry.
    expect(desktop.manager.retry('chat', failed, 'laptop').messageId).toBe(again.messageId);
    expect(desktop.manager.turns('chat')).toHaveLength(2);
    await until(() => texts(desktop).includes('worked'), 'retry result');
  });

  it('reports work lost to a laptop restart instead of silently rerunning it', async () => {
    const pair = await makePair({ desktop: [textResponse('will ask again')] });
    let gate!: ReturnType<typeof gateTool>;
    const laptop = await pair.startLaptop([toolCallResponse('call', 'work', {})], ctx => { gate = gateTool(ctx); });
    const desktop = await pair.startDesktop();
    await desktop.tool('laptop_send', { message: 'Fragile task.' });
    await until(() => gate.started() === 1, 'laptop tool call');
    // A power cut: the process vanishes without settling anything.
    const file = join(pair.laptopConfig.dataDir, 'chat.json');
    await pause(30);
    const crashed = await readFile(file, 'utf8');
    await laptop.stop();
    await writeFile(file, crashed);
    const restarted = await pair.startLaptop([textResponse('must not run')]);
    desktop.manager.wakeLaptop();
    await until(() => texts(desktop).includes('will ask again'), 'interruption notice');
    expect(turnOf(desktop)).toMatchObject({ state: 'interrupted' });
    expect(turnCount(restarted.agent())).toBe(0);
  });

  it('delivers a result that finished while the desktop harness was down', async () => {
    const pair = await makePair();
    let gate!: ReturnType<typeof gateTool>;
    const laptop = await pair.startLaptop([toolCallResponse('call', 'work', {}), textResponse('finished alone')], ctx => { gate = gateTool(ctx); });
    const first = await pair.startDesktop();
    await first.tool('laptop_send', { message: 'Keep going without me.' });
    await until(() => gate.started() === 1, 'laptop tool call');
    await first.stop();
    gate.release();
    await until(() => texts(laptop).includes('finished alone'), 'laptop finished');
    const second = await pair.startDesktop([textResponse('caught up')]);
    await until(() => texts(second).includes('caught up'), 'result after restart');
    expect(texts(second)).toEqual(['Keep going without me.', 'finished alone', 'caught up']);
  });

  it('holds a result until a desktop model is loaded rather than loading one', async () => {
    let running: unknown[] = [];
    const url = await listen((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ running }));
    });
    const pair = await makePair({ desktopConfig: { desktopModel: { runningUrl: `${url}/running`, provider: 'mock' } } });
    await pair.startLaptop([textResponse('ready for you')]);
    const desktop = await pair.startDesktop([textResponse('picked up')]);
    await desktop.tool('laptop_send', { message: 'Work.' });
    await until(() => desktop.manager.notice('chat')?.includes('once a desktop model is loaded') === true, 'waiting notice');
    expect(turnCount(desktop.agent())).toBe(0);
    running = [{ model: 'mock', state: 'ready' }];
    await until(() => texts(desktop).includes('picked up'), 'picked up');
    expect(desktop.manager.notice('chat')).toBeUndefined();
  });

  it('fails a task the laptop has forgotten', async () => {
    const pair = await makePair({ desktop: [textResponse('noticed')] });
    let gate!: ReturnType<typeof gateTool>;
    const laptop = await pair.startLaptop([toolCallResponse('call', 'work', {})], ctx => { gate = gateTool(ctx); });
    const desktop = await pair.startDesktop();
    await desktop.tool('laptop_send', { message: 'Remember me.' });
    await until(() => gate.started() === 1, 'laptop tool call');
    await laptop.stop();
    Object.assign(pair.laptopConfig, { dataDir: await mkdtemp(join(pair.root, 'wiped-')) });
    await pair.startLaptop();
    desktop.manager.wakeLaptop();
    await until(() => texts(desktop).includes('noticed'), 'forgotten task');
    expect(turnOf(desktop)).toMatchObject({ state: 'interrupted', detail: 'The laptop has no record of this task.' });
  });

  it('refuses to talk to a laptop bridge from another version', async () => {
    const pair = await makePair();
    await listen((_request, response) => { response.writeHead(200).end('{"ok":true}'); }, pair.laptopConfig.port);
    const desktop = await pair.startDesktop();
    await until(async () => (await desktop.manager.presence()).laptop.state === 'incompatible', 'incompatible');
    const sent = JSON.parse(await desktop.tool('laptop_send', { message: 'Hello?' })) as Record<string, string>;
    expect(sent.laptop).toContain('Redeploy');
    expect(sent.task).toContain('queued');
  });
});
