import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type GenerateOptions } from '@deepseek-ai/dsh-llm';
import { createMessage } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { describe, expect, it } from 'vitest';
import { textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts';
import type { TurnRecord } from '../src/router.ts';
import { gateTool, inputs, makePair, pause, texts, turnCount, until, type Bridge } from './support.ts';

const turnOf = (bridge: Bridge, device: 'desktop' | 'laptop' = 'laptop', id = 'chat'): TurnRecord | undefined =>
  bridge.manager.turns(id).filter(turn => turn.device === device).at(-1);

describe('desktop agent working with the laptop agent', () => {
  it('delivers a task and wakes the desktop agent with the answer, without a cascade', async () => {
    const pair = await makePair({ desktop: [textResponse('All done, human.')] });
    const laptop = await pair.startLaptop([textResponse('Disk has 700 GB free.')]);
    const desktop = await pair.startDesktop();

    const sent = JSON.parse(await desktop.tool('laptop_send', { message: '@laptop How much disk is free?' })) as Record<string, unknown>;
    expect(sent).toMatchObject({ accepted: true });
    expect(String(sent.laptop)).toContain('online');
    await until(() => texts(desktop).includes('All done, human.'), 'desktop summary');

    // The laptop is told who is speaking; the desktop is told what came back.
    const folder = join(pair.laptopConfig.dataDir, 'files', 'chat');
    expect(inputs(laptop.agent())).toContain(`[From the desktop agent. This chat's folder: ${folder}]\nHow much disk is free?`);
    expect(inputs(desktop.agent()).join('\n')).toMatch(/\[Laptop task finished[^\]]*\]\nDisk has 700 GB free\./);
    expect(texts(desktop)).toEqual(['How much disk is free?', 'Disk has 700 GB free.', 'All done, human.']);
    await pause(60);
    expect(turnCount(laptop.agent())).toBe(1);
    expect(turnCount(desktop.agent())).toBe(1);
  });

  it('tells an agent that joins late how much it missed, and gives it the whole chat as a file', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('ok'), textResponse('ok'), textResponse('ok'), textResponse('Blue Lantern')]);
    const desktop = await pair.startDesktop([textResponse('Blue Lantern'), textResponse('noted')]);
    // Its session begins with the first message for it. Until then nobody is there to listen.
    const { id, sessionId } = await desktop.manager.createConversation({ title: 'Diary' });
    const seen = (): string => inputs(desktop.agent(sessionId)).join('\n');
    const ask = async (text: string): Promise<void> => {
      const answered = (): number => desktop.manager.turns(id).filter(turn => turn.finishedAt !== undefined).length;
      const before = answered();
      desktop.manager.sendHuman(id, { text });
      await until(() => answered() === before + 1, text.slice(0, 40));
    };
    const diary = ['The hotel was the Blue Lantern.', 'It rained.', 'We went home.'].map(line => `${line} ${'We walked. '.repeat(900)}`.trim());
    for (const page of diary) await ask(`@laptop ${page}`);
    await ask('@desktop what was the hotel called?');
    expect(seen()).not.toContain('The hotel was');
    const [, count, path] = /\[(\d) earlier messages are left out here\. The whole chat is in (.+?)\]\n/.exec(seen())!;
    const whole = await readFile(path!, 'utf8');
    expect([count, diary.every(page => whole.includes(page))]).toEqual(['3', true]);
    expect(whole).toMatch(/^--- \d{4}-\d\d-\d\d \d\d:\d\d:\d\d, human to laptop\nThe hotel was/);

    // The other way round: the laptop finds it in the chat's folder, and does not hand it to the person as its own work.
    const log = 'A log line. '.repeat(1_600).trim();
    await ask(`@desktop ${log}`);
    await ask('@laptop see whole-chat.txt');
    const folder = join(pair.laptopConfig.dataDir, 'files', id.slice(0, 8));
    expect(inputs(laptop.agent(desktop.manager.conversationConfig(id)!.peerSessionId)).join('\n')).toContain('[3 earlier messages are left out here. The whole chat is in whole-chat.txt, in this chat\'s folder]');
    expect(await readFile(join(folder, 'whole-chat.txt'), 'utf8')).toContain(log);
    expect(desktop.manager.messages(id).at(-1)?.files).toBeUndefined();
  });

  it('returns the answer through laptop_wait and does not wake the agent a second time', async () => {
    const pair = await makePair();
    let gate!: ReturnType<typeof gateTool>;
    await pair.startLaptop([toolCallResponse('call', 'work', {}), textResponse('42')], ctx => { gate = gateTool(ctx); });
    const desktop = await pair.startDesktop();
    await desktop.tool('laptop_send', { message: 'Compute it.' });
    const waiting = desktop.tool('laptop_wait', { timeout_seconds: 10 });
    await until(() => gate.started() === 1, 'laptop tool call');
    gate.release();
    expect(await waiting).toMatch(/^\[Laptop task finished.*\]\n42$/s);
    await pause(60);
    expect(turnCount(desktop.agent())).toBe(0);
    expect(await desktop.tool('laptop_wait', { timeout_seconds: 10 })).toContain('no work in this chat');
  });

  it('refuses to pile messages onto a busy laptop, but lets a correction reach the running task', async () => {
    const pair = await makePair({ desktop: [textResponse('ok')] });
    let gate!: ReturnType<typeof gateTool>;
    const laptop = await pair.startLaptop(
      [toolCallResponse('call', 'work', {}), textResponse('Audit only. Nothing changed.')],
      ctx => { gate = gateTool(ctx); },
    );
    const desktop = await pair.startDesktop();
    await desktop.tool('laptop_send', { message: 'Audit the laptop.' });
    await until(() => gate.started() === 1, 'laptop tool call');

    const refused = JSON.parse(await desktop.tool('laptop_send', { message: 'Are you done yet?' })) as Record<string, string>;
    expect(refused.accepted).toBe(false);
    expect(refused.task).toMatch(/working for .*step 1/);
    expect(texts(desktop)).toEqual(['Audit the laptop.']);
    expect(await desktop.tool('laptop_status')).toMatch(/online, working.*\n.*running work/s);

    await desktop.tool('laptop_send', { message: 'Do not install anything.', mode: 'steer' });
    await until(() => laptop.agent()!.inbox.nextStep.length === 1, 'correction in the running turn');
    gate.release();
    await until(() => texts(desktop).includes('ok'), 'desktop woken');
    expect(inputs(laptop.agent()).some(text => text.includes('Do not install anything.'))).toBe(true);
    // One laptop turn answered both messages, so the desktop is told once.
    expect(turnCount(laptop.agent())).toBe(1);
    expect(turnCount(desktop.agent())).toBe(1);
    expect(inputs(desktop.agent()).join('\n').match(/Audit only/g)).toHaveLength(1);
  });

  it('stops running work and reports it to the tool instead of waking the agent', async () => {
    const pair = await makePair();
    let gate!: ReturnType<typeof gateTool>;
    const laptop = await pair.startLaptop([toolCallResponse('call', 'work', {})], ctx => { gate = gateTool(ctx); });
    const desktop = await pair.startDesktop();
    await desktop.tool('laptop_send', { message: 'Uninstall everything.' });
    await until(() => gate.started() === 1, 'laptop tool call');
    expect(await desktop.tool('laptop_interrupt')).toContain('was stopped');
    await until(() => laptop.agent()?.status === 'idle', 'laptop idle');
    expect(turnOf(desktop)?.state).toBe('cancelled');
    await pause(60);
    expect(turnCount(desktop.agent())).toBe(0);
  });

  it('ends a wait early when the human writes, then still delivers the result', async () => {
    const pair = await makePair({ desktop: [textResponse('noted'), textResponse('and finished')] });
    let gate!: ReturnType<typeof gateTool>;
    await pair.startLaptop([toolCallResponse('call', 'work', {}), textResponse('result')], ctx => { gate = gateTool(ctx); });
    const desktop = await pair.startDesktop();
    await desktop.tool('laptop_send', { message: 'Long task.' });
    await until(() => gate.started() === 1, 'laptop tool call');
    const waiting = desktop.tool('laptop_wait', { timeout_seconds: 60 });
    await pause(20);
    desktop.manager.sendHuman('chat', { text: '@desktop how is it going?' });
    expect(await waiting).toContain('The human wrote to you');
    gate.release();
    await until(() => texts(desktop).includes('and finished'), 'result delivered later');
    expect(inputs(desktop.agent()).join('\n')).toContain('result');
  });

  it('opens a shared chat the first time a new harness session uses the laptop', async () => {
    const pair = await makePair({ laptop: [textResponse('hi')], desktop: [textResponse('ok')] });
    const laptop = await pair.startLaptop();
    const desktop = await pair.startDesktop();
    await desktop.ctx.agentLoop.create(SessionId('fresh-session'), { provider: 'mock', model: 'mock' });
    await desktop.tool('laptop_send', { message: 'Hello from a new session.' }, 'fresh-session');
    const created = desktop.manager.listConversations().find(item => item.id !== 'chat');
    expect(created?.title).toBe('Laptop work');
    await until(() => laptop.manager.listConversations().some(item => item.id === created?.id), 'laptop half of the chat');
    await until(() => texts(desktop, String(created?.id)).includes('ok'), 'new session woken');
    expect(texts(desktop, String(created?.id))).toEqual(['Hello from a new session.', 'hi', 'ok']);
    // The laptop uses its own folder; the desktop path may not exist there.
    expect(laptop.manager.conversationConfig(String(created?.id))?.cwd).toBe(pair.laptopConfig.defaultCwd);
    expect(turnCount(desktop.agent())).toBe(0);
  });

  it('gives the laptop one task at a time across chats', async () => {
    const pair = await makePair({ desktop: [textResponse('a'), textResponse('b')] });
    let gate!: ReturnType<typeof gateTool>;
    const laptop = await pair.startLaptop(
      [toolCallResponse('call', 'work', {}), textResponse('first'), textResponse('second')], ctx => { gate = gateTool(ctx); },
    );
    const desktop = await pair.startDesktop();
    const other = await desktop.manager.createConversation({ title: 'Other' });
    await desktop.tool('laptop_send', { message: 'one' });
    await until(() => gate.started() === 1, 'first task');
    desktop.manager.sendHuman(other.id, { text: '@laptop two' });
    await pause(60);
    expect(turnOf(desktop, 'laptop', other.id)?.state).toBe('queued');
    expect(laptop.manager.listConversations()).toHaveLength(1);
    gate.release();
    await until(() => texts(desktop, other.id).includes('second'), 'second task');
  });

  it('makes the desktop agent check in with the human after too many tasks', async () => {
    const pair = await makePair({ peer: { maxUnattendedTasks: 2 }, desktop: Array.from({ length: 6 }, () => textResponse('ok')) });
    await pair.startLaptop([1, 2, 3].map(index => textResponse(`answer ${index}`)));
    const desktop = await pair.startDesktop();
    for (const index of [1, 2]) {
      await desktop.tool('laptop_send', { message: `task ${index}` });
      await until(() => texts(desktop).includes(`answer ${index}`), `answer ${index}`);
      await until(() => desktop.agent()?.status === 'idle' && desktop.manager.acknowledgeResults('chat').length === 0, 'desktop idle');
    }
    const refused = JSON.parse(await desktop.tool('laptop_send', { message: 'task 3' })) as Record<string, string>;
    expect(refused).toMatchObject({ accepted: false });
    expect(refused.next).toContain('wait for their reply');
    expect(desktop.manager.notice('chat')).toMatch(/^Paused/);
    // Typing in the harness counts as hearing from the human, just like the chat app.
    desktop.agent()!.followup(createMessage({ role: 'user', content: [{ type: 'text', text: 'go on' }], source: { kind: 'user' } }));
    await until(() => desktop.manager.notice('chat') === undefined, 'resumed');
    await desktop.tool('laptop_send', { message: 'task 3' });
    await until(() => texts(desktop).includes('answer 3'), 'answer 3');
  });

  it('lets either agent write to the human without starting the other one', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('task done'), textResponse('unexpected')]);
    const desktop = await pair.startDesktop([textResponse('woken by the result'), textResponse('unexpected')]);
    await until(async () => (await desktop.manager.presence()).laptop.state === 'online', 'online');

    await desktop.tool('message_human', { message: 'Starting now.' });
    await pause(80);
    expect(texts(desktop)).toContain('Starting now.');
    expect(turnCount(laptop.agent())).toBe(0);
    expect(turnCount(desktop.agent())).toBe(0);
    expect(desktop.manager.turns('chat')).toEqual([]);
    expect(desktop.manager.messages('chat').every(message => message.audience === 'human')).toBe(true);

    // The other device still sees it as context the next time it has work.
    await desktop.tool('laptop_send', { message: 'A task.' });
    await until(() => texts(desktop).includes('woken by the result'), 'result');
    expect(inputs(laptop.agent()).join('\n')).toContain('[Shared chat, for context only. From the desktop agent]\nStarting now.');
  });

  it('posts a laptop message to the human while the laptop is working', async () => {
    const pair = await makePair({ desktop: [textResponse('summary')] });
    await pair.startLaptop([toolCallResponse('call', 'message_human', { message: 'Halfway there.' }), textResponse('finished')]);
    const desktop = await pair.startDesktop();
    await desktop.tool('laptop_send', { message: 'Long task.' });
    await until(() => texts(desktop).includes('summary'), 'summary');
    expect(texts(desktop)).toEqual(['Long task.', 'Halfway there.', 'finished', 'summary']);
    // Woken once, by the result and not by the note.
    expect(turnCount(desktop.agent())).toBe(1);
  });
});
