import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SessionId } from '@deepseek-ai/dsh-session';
import { describe, expect, it } from 'vitest';
import { textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts';
import type { Config } from '../src/config.ts';
import type { RestartProgram } from '../src/restart.ts';
import { gateTool, inputs, makeContext, makePair, pause, startBridge, texts, turnCount, until, type Bridge, type Responses } from './support.ts';

const NOTE = 'I have changed the settings. Check that the page answers, then report.';
const ask = (service = 'dsh', more: object = {}) => toolCallResponse('call', 'restart_service', { service, note: NOTE, ...more });
const route = { provider: 'mock', model: 'mock' };

/** The outside program, as far as the plugin sees it. Its real file is tested beside it, in llm-control/restart. */
const program = (check = { ok: true, said: '' }): RestartProgram => ({
  NAMES: { dsh: 'DSH', opencode: 'OpenCode', model: 'the model', computer: 'the computer' },
  step: async () => check,
  report: ({ id, service, note }, { state, problem }) => `[${service} ${state}${problem === undefined ? '' : `: ${problem}`} (${id})]\nYour note: ${note}`,
});

async function setUp(responses: Responses, check?: { ok: boolean; said: string }) {
  const pair = await makePair({ desktopConfig: { restarts: { program: 'C:\\restart.mjs', services: ['dsh', 'opencode', 'model', 'computer'] } } as Partial<Config> });
  const ctx = await makeContext(responses);
  const started: string[] = [];
  const options = { program: program(check), pollMs: 10, start: async (_program: string, job: string) => { started.push(job); } };
  await ctx.agentLoop.create(SessionId('desktop-session'), route);
  const start = async (): Promise<Bridge> => await startBridge(pair.desktopConfig, ctx, options);
  const folder = join(pair.desktopConfig.dataDir, 'restarts');
  const says = async (outcome: object): Promise<void> => { await writeFile((JSON.parse(await readFile(started.at(-1)!, 'utf8')) as { result: string }).result, JSON.stringify(outcome)); };
  return { ctx, start, started, says, files: () => readdir(folder) };
}

describe('an agent that restarts what it runs on', () => {
  it('ends its turn first, and goes on afterwards with the same task in the next harness', async () => {
    const { start, started, says, files } = await setUp([ask(), textResponse('The page answers. All done.')]);
    const before = await start();
    before.manager.sendHuman('chat', { id: 'm1', text: '@desktop change the settings' });
    await until(() => started.length === 1, 'the restart begins');
    // The turn is over and saved before anything stops, and the person sees a task that goes on, not one that failed.
    expect(before.agent()!.status).toBe('idle');
    expect(before.agent()!.session.snapshotEvents().findLast(event => event.type === 'turn/end')).toMatchObject({ data: { reason: { kind: 'completed' } } });
    expect(before.manager.turns('chat')[0]).toMatchObject({ state: 'working', detail: expect.stringContaining('goes on afterwards'), progress: { tool: 'restart_service' } });
    expect(JSON.parse(await readFile(started[0]!, 'utf8'))).toMatchObject({ service: 'dsh', note: NOTE, session: 'desktop-session' });

    await says({ state: 'running', pid: process.pid });
    await before.stop();
    const after = await start();
    await pause(60);
    // Whoever restarts is not finished yet.
    expect(turnCount(after.agent())).toBe(1);
    expect(after.manager.turns('chat')[0]!.state).toBe('working');
    await says({ state: 'done', readyAt: 1 });
    await until(() => texts(after).includes('The page answers. All done.'), 'the agent goes on');
    expect(inputs(after.agent()).at(-1)).toMatch(/^\[dsh done \(restart-[0-9a-f]{8}\)\]\nYour note: I have changed/);
    await until(() => after.manager.turns('chat')[0]!.state === 'completed', 'the task is done');
    expect(after.manager.turns('chat')).toHaveLength(1);
    expect(after.manager.messages('chat').map(({ sender, replyTo }) => [sender, replyTo])).toEqual([['human', undefined], ['desktop', 'm1']]);
    await until(async () => (await files()).length === 0, 'nothing is left behind');
  });

  it('restarts its model without a restart of the harness, also in a session that is no chat', async () => {
    const { ctx, start, started, says } = await setUp([ask('model'), textResponse('It thinks again.')]);
    const bridge = await start();
    const agent = await ctx.agentLoop.create(SessionId('private'), route);
    agent.followup({ id: 'typed' as never, role: 'user', content: [{ type: 'text', text: 'restart the model' }], source: { kind: 'user' } });
    await until(() => started.length === 1, 'the restart begins');
    await pause(50);
    expect(turnCount(agent)).toBe(1);
    await says({ state: 'failed', problem: 'it did not start' });
    await until(() => turnCount(agent) === 2 && agent.status === 'idle', 'the agent hears of it');
    expect(inputs(agent).at(-1)).toMatch(/^\[model failed: it did not start/);
    // Nothing of it is anybody else's business.
    expect(texts(bridge)).toEqual([]);
  });

  it('waits for OpenCode in the same turn, because it does not run on it', async () => {
    const { start, started, says } = await setUp([ask('opencode'), textResponse('OpenCode is back.')]);
    const bridge = await start();
    bridge.manager.sendHuman('chat', { text: '@desktop restart opencode' });
    await until(() => started.length === 1, 'the restart begins');
    expect(bridge.agent()!.status).toBe('running');
    await says({ state: 'done' });
    await until(() => texts(bridge).includes('OpenCode is back.'), 'the answer');
    expect(turnCount(bridge.agent())).toBe(1);
    const failed = bridge.tool('restart_service', { service: 'opencode', note: NOTE });
    await until(() => started.length === 2, 'another one');
    await says({ state: 'failed', problem: 'port 4096 is taken' });
    expect(await failed).toMatch(/^Error: .*port 4096 is taken/);
  });

  it('waits for others at work, and refuses what the script forbids and an empty note', async () => {
    const { ctx, start, started, says } = await setUp([toolCallResponse('call', 'work', {}), ask(), textResponse('worked'), textResponse('Back again.')]);
    const bridge = await start();
    const work = gateTool(ctx);
    const other = await ctx.agentLoop.create(SessionId('other'), route);
    other.followup({ id: 'typed' as never, role: 'user', content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } });
    await until(() => work.started() === 1, 'the other one works');
    expect(await bridge.tool('restart_service', { service: 'dsh', note: 'later' })).toContain('write a note');
    bridge.manager.sendHuman('chat', { text: '@desktop restart yourself' });
    await until(() => bridge.manager.turns('chat')[0]?.progress?.tool === 'restart_service' && bridge.agent()!.status === 'idle', 'the turn is over');
    await pause(80);
    expect(started).toEqual([]);
    work.release();
    await until(() => started.length === 1, 'the other one is finished');
    expect(other.status).toBe('idle');
    await says({ state: 'done' });
    await until(() => texts(bridge).includes('Back again.'), 'it goes on');
    const closed = await setUp([], { ok: false, said: 'One of the scheduled tasks is running.' });
    expect(await (await closed.start()).tool('restart_service', { service: 'dsh', note: NOTE })).toContain('One of the scheduled tasks is running.');
    expect(closed.started).toEqual([]);
  });

  it('does nothing if the person stops the agent, and one at a time otherwise', async () => {
    const { start, started, files } = await setUp([ask(), textResponse('x')]);
    const bridge = await start();
    expect(await bridge.tool('restart_service', { service: 'dsh', note: NOTE })).toContain('as soon as this turn is over');
    expect(await bridge.tool('restart_service', { service: 'model', note: NOTE })).toContain('DSH is being restarted right now, as you wanted');
    expect(started).toEqual([]);
    expect(await files()).toHaveLength(1);
  });

  it('tells the agent when nobody knows how it went, instead of leaving it alone', async () => {
    const { start, started, says } = await setUp([ask('model'), textResponse('I look myself.')]);
    const bridge = await start();
    bridge.manager.sendHuman('chat', { text: '@desktop restart the model' });
    await until(() => started.length === 1, 'the restart begins');
    // The outside program has ended without a last word.
    await says({ state: 'running', pid: 999_999_9 });
    await until(() => texts(bridge).includes('I look myself.'), 'the agent goes on');
    expect(inputs(bridge.agent()).at(-1)).toMatch(/^\[model unknown/);
  });

  it('goes on after a restart of the whole PC, when the program from before is long gone', async () => {
    const { start, started, says } = await setUp([ask('computer', { signed_in_ok: true }), textResponse('The driver is in.')]);
    const before = await start();
    before.manager.sendHuman('chat', { text: '@desktop restart the PC' });
    await until(() => started.length === 1, 'the restart begins');
    await says({ state: 'running', pid: 999_999_9, stoppedAt: 1 });
    await before.stop();
    const after = await start();
    await pause(80);
    expect(turnCount(after.agent())).toBe(1);
    await says({ state: 'running', pid: process.pid });
    await pause(40);
    await says({ state: 'done', stoppedAt: 1, readyAt: 2 });
    await until(() => texts(after).includes('The driver is in.'), 'it goes on');
    expect(after.manager.turns('chat')[0]!.state).toBe('completed');
  });

  it('says so in the chat if the agent cannot go on', async () => {
    const { ctx, start, started, says } = await setUp([ask(), textResponse('x')]);
    const before = await start();
    before.manager.sendHuman('chat', { text: '@desktop restart yourself' });
    await until(() => started.length === 1, 'the restart begins');
    await before.stop();
    const after = await start();
    ctx.on('agent/request', async () => { throw new Error('no model'); }, { prepend: true });
    await says({ state: 'done' });
    await until(() => after.manager.turns('chat')[0]!.state === 'failed', 'the task has failed');
    expect(after.manager.turns('chat')[0]!.detail).toContain('no model');
  });

  it('keeps what the person writes meanwhile, and answers both', async () => {
    const { start, started, says } = await setUp([ask(), textResponse('Back, all fine.'), textResponse('Blue.')]);
    const before = await start();
    before.manager.sendHuman('chat', { id: 'm1', text: '@desktop restart yourself' });
    await until(() => started.length === 1, 'the restart begins');
    await before.stop();
    const after = await start();
    await says({ state: 'done' });
    after.manager.sendHuman('chat', { id: 'm2', text: '@desktop and which color?' });
    await until(() => after.manager.turns('chat').every(({ state }) => state === 'completed'), 'both are answered');
    expect(texts(after).filter(text => ['Back, all fine.', 'Blue.'].includes(text)).length).toBeGreaterThan(0);
  });
});
