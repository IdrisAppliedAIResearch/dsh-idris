import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { scopeTarget } from '@deepseek-ai/dsh-scope';
import { describe, expect, it } from 'vitest';
import { maxTokensResponse, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts';
import { cleanup, gateTool, inputs, makePair, pause, texts, turnCount, until, type Bridge } from './support.ts';

const clientOf = (desktop: Bridge) => (desktop.manager as unknown as { client: Record<string, (...args: unknown[]) => Promise<unknown>> }).client;
const settled = (bridge: Bridge, id = 'chat', limit = 8_000) => until(() => bridge.manager.turns(id).every(turn => turn.finishedAt !== undefined), 'all turns ended', limit);
const linkIs = (desktop: Bridge, state: string) => until(async () => (await desktop.manager.presence()).laptop.state === state, state);

describe('combinations that should work', () => {
  it.each([-2, 2])('the clock of the laptop is %i hours off', async hours => {
    const pair = await makePair({ peer: { queueTtlMinutes: 60 } });
    await pair.startLaptop([textResponse('one'), textResponse('two')]);
    const desktop = await pair.startDesktop([textResponse('thanks'), textResponse('ok')]);
    const client = clientOf(desktop);
    const sync = client.sync!.bind(client);
    client.sync = async (...args) => JSON.parse(JSON.stringify(await sync(...args)).replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, time => new Date(Date.parse(time) + hours * 3_600_000).toISOString()));
    await desktop.tool('laptop_send', { message: 'First.' });
    await until(() => texts(desktop).includes('thanks'), 'thanks');
    desktop.manager.sendHuman('chat', { text: '@laptop second' });
    await settled(desktop);
    expect(texts(desktop)).toEqual(['First.', 'one', 'thanks', 'second', 'two']);
    expect(desktop.manager.turns('chat').map(turn => turn.state)).toEqual(['completed', 'completed']);
  });

  it('the same id twice, also at the same moment', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('one'), textResponse('two')]);
    const desktop = await pair.startDesktop();
    for (let index = 0; index < 2; index += 1) desktop.manager.sendHuman('chat', { id: 'same', text: '@laptop hello' });
    await settled(desktop);
    desktop.manager.sendHuman('chat', { id: 'same', text: '@laptop hello' });
    await pause(60);
    expect([texts(desktop), turnCount(laptop.agent())]).toEqual([['hello', 'one'], 1]);
  });

  it('a question stays open while the person writes to the laptop', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('laptop here')]);
    let gate!: ReturnType<typeof gateTool>;
    const desktop = await pair.startDesktop([toolCallResponse('call', 'work', {}), textResponse('red it is')], ctx => { gate = gateTool(ctx); });
    desktop.manager.sendHuman('chat', { text: '@desktop paint it' });
    await until(() => gate.started() === 1, 'running');
    const agent = desktop.agent()!;
    const request = { agent, questions: [{ id: 'q', question: 'Which color?', options: [{ label: 'Red' }] }] };
    const answer = desktop.ctx.waterfall(scopeTarget(agent, agent), 'user-questions/request', request as never, () => Promise.reject(Object.assign(new Error('nobody'), { code: 'NO_PROVIDER' })));
    await until(() => desktop.manager.listConversations()[0]!.needs_you === true, 'question');
    desktop.manager.sendHuman('chat', { text: '@laptop Red' });
    await until(() => texts(desktop).includes('laptop here'), 'laptop');
    expect(desktop.manager.listConversations()[0]!.needs_you).toBe(true);
    desktop.manager.sendHuman('chat', { text: '@desktop red' });
    expect(await answer).toEqual({ answers: [{ id: 'q', selected: ['Red'] }] });
    gate.release();
    await settled(desktop);
    expect(turnCount(laptop.agent())).toBe(1);
    expect(inputs(desktop.agent()).join('\n')).toContain('laptop here');
  });

  it('a chat is deleted while a file of it is still being copied', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop();
    const chat = await desktop.manager.createConversation({ title: 'Files' });
    const folder = join(pair.laptopConfig.dataDir, 'files', chat.id.slice(0, 8));
    const laptop = await pair.startLaptop([textResponse('See report.md'), textResponse('still here')]);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'report.md'), '# Report');
    let downloading = false;
    let go = (): void => undefined;
    const allowed = new Promise<void>(resolve => { go = resolve; });
    cleanup(() => { go(); });
    const client = clientOf(desktop);
    const download = client.download!.bind(client);
    client.download = async (...args) => { downloading = true; await allowed; await download(...args); };
    desktop.manager.wakeLaptop();
    desktop.manager.sendHuman(chat.id, { text: '@laptop report please' });
    await until(() => downloading, 'copying');
    await desktop.manager.deleteConversation(chat.id);
    go();
    await until(() => laptop.manager.listConversations().every(item => item.id !== chat.id), 'forgotten', 6_000);
    await until(() => !existsSync(folder), 'laptop files gone');
    desktop.manager.sendHuman('chat', { text: '@laptop hello' });
    await settled(desktop);
    expect(texts(desktop)).toEqual(['hello', 'still here']);
    await desktop.stop();
    await pair.startDesktop();
    expect(await readdir(join(pair.desktopConfig.dataDir, 'files')).catch(() => [])).toEqual([]);
  }, 15_000);

  it('the laptop restarts between accepting a task and beginning it', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('never')], ctx => { ctx.on('agent/created', async () => { await pause(1_000); return undefined; }); });
    const desktop = await pair.startDesktop();
    desktop.manager.sendHuman('chat', { text: '@laptop hello' });
    await until(() => desktop.manager.turns('chat')[0]!.state === 'preparing', 'accepted');
    await laptop.stop();
    const again = await pair.startLaptop([textResponse('never')]);
    desktop.manager.wakeLaptop();
    await settled(desktop);
    expect(desktop.manager.turns('chat')[0]!.state).toBe('interrupted');
    await pause(60);
    expect(turnCount(again.agent())).toBe(0);
  });

  it('an answer cut off at the output limit while the person writes again', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop([
      () => { desktop.manager.sendHuman('chat', { text: '@desktop two' }); return maxTokensResponse('half an ans'); }, textResponse('second'),
    ]);
    desktop.manager.sendHuman('chat', { text: '@desktop one' });
    await settled(desktop);
    expect(texts(desktop)).toEqual(['one', 'two', 'half an ans', 'second']);
  });

  it('a very long text goes through, both ways', async () => {
    const long = 'x'.repeat(1_500_000);
    const pair = await makePair();
    await pair.startLaptop([textResponse(`${long} yes`)]);
    const desktop = await pair.startDesktop();
    desktop.manager.sendHuman('chat', { text: `@laptop ${long}` });
    await settled(desktop, 'chat', 28_000);
    expect(texts(desktop).map(text => text.length)).toEqual([1_500_000, 1_500_004]);
  }, 30_000);

  it('a long text for one agent is only sampled for the other', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('hi')]);
    const desktop = await pair.startDesktop();
    desktop.manager.sendHuman('chat', { text: `@desktop what is in this log? ${'x'.repeat(400_000)}` });
    await settled(desktop);
    desktop.manager.sendHuman('chat', { text: '@laptop hello' });
    await settled(desktop);
    expect(inputs(laptop.agent()).join('\n').length).toBeLessThan(20_000);
  }, 30_000);
});
