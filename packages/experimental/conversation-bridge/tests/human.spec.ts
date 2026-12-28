import { join } from 'node:path';
import { Service, type Context } from '@deepseek-ai/cordis';
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createMessage } from '@deepseek-ai/dsh-llm';
import { scopeTarget } from '@deepseek-ai/dsh-scope';
import { SessionId } from '@deepseek-ai/dsh-session';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { describe, expect, it } from 'vitest';
import { textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts';
import { cleanup, gateTool, inputs, loadingDesktop, makePair, pause, texts, turnCount, until } from './support.ts';

describe('messages from the human', () => {
  it('routes a tagged message to one device and keeps the other informed without a turn', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('laptop here')]);
    const desktop = await pair.startDesktop([textResponse('desktop here')]);
    desktop.manager.sendHuman('chat', { text: '@laptop hello' });
    await until(() => texts(desktop).includes('laptop here'), 'laptop reply');
    await pause(40);
    expect(turnCount(desktop.agent())).toBe(0);

    desktop.manager.sendHuman('chat', { text: '@desktop what did it say?' });
    await until(() => texts(desktop).includes('desktop here'), 'desktop reply');
    const seen = inputs(desktop.agent()).join('\n');
    expect(seen).toContain('From the human]\nhello');
    expect(seen).toContain('From the laptop agent]\nlaptop here');
    expect(turnCount(laptop.agent())).toBe(1);
    expect(texts(desktop)).toEqual(['hello', 'laptop here', 'what did it say?', 'desktop here']);
  });

  it('gives the laptop a message for both together with the desktop\'s quick answer', async () => {
    const pair = await makePair();
    let think!: ReturnType<typeof gateTool>;
    const laptop = await pair.startLaptop([textResponse('right, and the red one is cheaper')]);
    const desktop = await pair.startDesktop([toolCallResponse('call', 'think', {}), textResponse('take the blue one')], ctx => { think = gateTool(ctx, 'think'); });
    desktop.manager.sendHuman('chat', { text: 'which one?' });
    await until(() => think.started() === 1, 'the desktop is working');
    await pause(80);
    expect(laptop.agent()).toBeUndefined();
    think.release();
    await until(() => texts(desktop).length === 3, 'both answers');
    const [context, prompt] = inputs(laptop.agent());
    expect(context).toContain('From the desktop agent]\ntake the blue one');
    expect(prompt).toMatch(/The desktop agent went first.*\nwhich one\?$/s);
    expect(inputs(desktop.agent())[0]).toMatch(/You go first.*\nwhich one\?$/s);
  });

  it('lets the desktop lead for as long as it works, while other work for the laptop goes ahead', async () => {
    const pair = await makePair({ peer: { desktopFirstMs: 40 } });
    let work!: ReturnType<typeof gateTool>;
    const laptop = await pair.startLaptop([textResponse('it runs'), textResponse('👍')]);
    const desktop = await pair.startDesktop([toolCallResponse('call', 'work', {}), textResponse('sizes added')], ctx => { work = gateTool(ctx); });
    desktop.manager.sendHuman('chat', { text: 'make it print the sizes' });
    await until(() => work.started() === 1, 'the desktop is working');
    await pause(120);
    expect(laptop.agent()).toBeUndefined();
    expect(desktop.manager.laptopWork('chat')).toEqual([]);

    desktop.manager.sendHuman('chat', { text: '@laptop run it' });
    await until(() => texts(desktop).includes('it runs'), 'the direct message is answered');
    expect(inputs(laptop.agent())).toEqual([expect.stringContaining('for context only. From the human]\nmake it print the sizes'), expect.stringMatching(/run it$/)]);

    work.release();
    await until(() => texts(desktop).includes('👍'), 'the laptop checks the answer');
    expect(desktop.manager.listConversations()[0]).toMatchObject({ last_message: 'sizes added', last_sender: 'desktop' });
    expect(inputs(laptop.agent()).slice(2)).toEqual([expect.stringContaining('sizes added'), expect.stringMatching(/The desktop agent went first.*make it print the sizes$/s)]);
    expect(desktop.manager.turns('chat').map(turn => turn.state)).toEqual(['completed', 'completed', 'completed']);
  });

  it('lets the desktop agent give the laptop a task, and wait for it, while the person\'s message to both is its own to answer', async () => {
    const pair = await makePair();
    let look!: ReturnType<typeof gateTool>;
    let meanwhile!: ReturnType<typeof gateTool>;
    const laptop = await pair.startLaptop([toolCallResponse('look', 'look', {}), textResponse('12 GB free'), textResponse('👍')], ctx => { look = gateTool(ctx, 'look'); });
    const desktop = await pair.startDesktop([
      toolCallResponse('send', 'laptop_send', { message: 'How much space is free?' }), toolCallResponse('meanwhile', 'meanwhile', {}),
      toolCallResponse('wait', 'laptop_wait', { timeout_seconds: 30 }), textResponse('The laptop has 12 GB, I have 90.'),
    ], ctx => { meanwhile = gateTool(ctx, 'meanwhile'); });
    desktop.manager.sendHuman('chat', { text: 'compare your free space' });
    await until(() => look.started() === 1 && meanwhile.started() === 1, 'both are looking');
    await until(() => desktop.manager.laptopWork('chat')[0]?.state === 'working', 'the desktop knows it');
    meanwhile.release();
    await pause(60);
    look.release();
    await until(() => texts(desktop).includes('👍'), 'everything is answered');
    await pause(80);
    expect(texts(desktop)).toEqual(['compare your free space', 'How much space is free?', '12 GB free', 'The laptop has 12 GB, I have 90.', '👍']);
    expect(turnCount(laptop.agent())).toBe(2);
    expect(turnCount(desktop.agent())).toBe(1);
  });

  it('does not answer twice when the desktop agent has passed the person\'s message on', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop([toolCallResponse('send', 'laptop_send', { message: 'How much space is free?' }), textResponse('It is waking up.'), textResponse('It has 12 GB free.')]);
    desktop.manager.sendHuman('chat', { text: 'how full is the laptop?' });
    await until(() => texts(desktop).includes('It is waking up.'), 'first answer', 15_000);
    const laptop = await pair.startLaptop([textResponse('12 GB free'), textResponse('once more: 12 GB free')]);
    await until(() => texts(desktop).includes('It has 12 GB free.'), 'result');
    await pause(80);
    expect(texts(desktop)).toEqual(['how full is the laptop?', 'How much space is free?', 'It is waking up.', '12 GB free', 'It has 12 GB free.']);
    expect(turnCount(laptop.agent())).toBe(1);
    expect(inputs(laptop.agent())[0]).toContain('for context only. From the human]\nhow full is the laptop?');
    expect(desktop.manager.turns('chat').every(turn => turn.state === 'completed')).toBe(true);
  }, 20_000);

  it('lets the laptop begin when the desktop cannot, and shows it the desktop\'s answer as soon as there is one', async () => {
    const { options, loaded } = await loadingDesktop();
    const pair = await makePair(options);
    let work!: ReturnType<typeof gateTool>;
    let think!: ReturnType<typeof gateTool>;
    const laptop = await pair.startLaptop([toolCallResponse('call', 'work', {}), textResponse('I agree, and the red one is cheaper')], ctx => { work = gateTool(ctx); });
    const desktop = await pair.startDesktop([toolCallResponse('call', 'think', {}), textResponse('take the blue one')], ctx => { think = gateTool(ctx, 'think'); });
    desktop.manager.sendHuman('chat', { text: 'which one?' });
    await until(() => work.started() === 1, 'the laptop is working');
    loaded();
    await until(() => think.started() === 1, 'the desktop is working as well');
    think.release();
    await until(() => texts(desktop).includes('take the blue one'), 'desktop answer');
    await pause(60);
    work.release();
    await until(() => texts(desktop).includes('I agree, and the red one is cheaper'), 'laptop answer');
    expect(turnCount(laptop.agent())).toBe(1);
    expect(inputs(laptop.agent()).at(-1)).toContain('From the desktop agent]\ntake the blue one');
  });

  it('gives both agents the words of a voice message, and the recording only when nobody could write them down', async () => {
    let release = (): void => undefined;
    let fail = false;
    class Speech extends Service {
      constructor(ctx: Context) { super(ctx, 'speechToText'); }
      resolve(request: object): object { return request; }
      async transcribe(): Promise<{ text: string }> {
        if (fail) throw new Error('not a WAV recording');
        await new Promise<void>(resolve => { release = resolve; });
        return { text: ' water the plants ' };
      }
    }
    const pair = await makePair();
    const store = (ctx: Context) => ctx.plugin(LocalAttachmentStore, { dshHome: join(pair.root, 'store') });
    const laptop = await pair.startLaptop([textResponse('will do'), textResponse('sorry')], store);
    const desktop = await pair.startDesktop([textResponse('reminder set')], async ctx => { await store(ctx); await ctx.plugin(Speech); });
    const recording = { kind: 'audio' as const, mime: 'audio/wav', dataBase64: 'aGVsbG8=' };
    const { id } = desktop.manager.sendHuman('chat', { text: 'note.wav', ...recording });
    await pause(60);
    expect(turnCount(laptop.agent()) + turnCount(desktop.agent())).toBe(0);
    release();
    await until(() => texts(desktop).includes('will do') && texts(desktop).includes('reminder set'), 'both answers');
    for (const bridge of [laptop, desktop]) {
      expect(inputs(bridge.agent()).join('\n')).toContain('note.wav\n\n[Voice message, written down by the computer]\nwater the plants');
      expect(bridge.agent()!.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.content.some(block => block.type === 'file'))).toBe(false);
    }
    expect(desktop.manager.messages('chat').find(message => message.id === id)?.heard).toBe('water the plants');

    fail = true;
    desktop.manager.sendHuman('chat', { text: '@laptop song.mp3', ...recording });
    await until(() => texts(desktop).includes('sorry'), 'third answer');
    expect(inputs(laptop.agent()).at(-1)).toMatch(/song\.mp3\n\n\[Files sent along, now in that folder\]\n- recording-/);
  });

  it('stops the work when the person just writes stop, and reads it as a message otherwise', async () => {
    const pair = await makePair();
    let work!: ReturnType<typeof gateTool>;
    const laptop = await pair.startLaptop([toolCallResponse('call', 'work', {}), textResponse('nothing to stop')], ctx => { work = gateTool(ctx); });
    const desktop = await pair.startDesktop();
    desktop.manager.sendHuman('chat', { text: '@laptop count everything' });
    await until(() => work.started() === 1, 'work');
    desktop.manager.sendHuman('chat', { text: '@laptop please stop it!' });
    await until(() => desktop.manager.turns('chat').every(turn => turn.state === 'cancelled'), 'stopped');
    expect(desktop.manager.turns('chat')).toHaveLength(1);
    expect(turnCount(laptop.agent())).toBe(1);
    desktop.manager.sendHuman('chat', { text: '@laptop stop' });
    await until(() => texts(desktop).includes('nothing to stop'), 'answer');
    expect(inputs(laptop.agent()).join('\n')).toContain('From the human]\nplease stop it!');
    expect(texts(desktop)).toEqual(['count everything', 'please stop it!', 'stop', 'nothing to stop']);
  });

  it('delivers a reminder in the chat it was set in, and keeps one set in the harness out of it', async () => {
    let made = 0;
    const remind = (ctx: Context): void => {
      ctx.tools.register(defineTool({
        name: 'remind', description: 'remind', parameters: {},
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: `{"id":"schedule-0a1b2c3d-000${made += 1}"}` }] },
        execute: async () => ({}),
      }));
    };
    const due = async (agent: Agent | undefined, number: number): Promise<void> => {
      agent!.followup(createMessage({
        role: 'user', content: [{ type: 'text', text: `[SCHEDULE REMINDER]\nschedule_id_json: "schedule-0a1b2c3d-000${number}"` }], source: { kind: 'schedule', form: 'notice' } as never,
      }));
      await agent!.whenIdle();
    };
    const pair = await makePair();
    const desktop = await pair.startDesktop([
      toolCallResponse('a', 'remind', {}), textResponse('I will remind you'), toolCallResponse('b', 'remind', {}), textResponse('private'),
      textResponse('the oven!'), textResponse('private reminder'),
    ], remind);
    desktop.manager.sendHuman('chat', { text: '@desktop remind me of the oven' });
    await until(() => texts(desktop).includes('I will remind you'), 'promise');
    desktop.agent()!.followup(createMessage({ role: 'user', content: [{ type: 'text', text: 'typed in the harness' }], source: { kind: 'user' } }));
    await desktop.agent()!.whenIdle();
    await due(desktop.agent(), 1);
    await due(desktop.agent(), 2);
    expect(texts(desktop)).toEqual(['remind me of the oven', 'I will remind you', 'the oven!']);
  });

  it('shows the desktop agent recent chat even when the human types in the harness instead', async () => {
    const pair = await makePair();
    await pair.startLaptop([textResponse('laptop here')]);
    const desktop = await pair.startDesktop([textResponse('private answer')]);
    desktop.manager.sendHuman('chat', { text: '@laptop hello' });
    await until(() => texts(desktop).includes('laptop here'), 'laptop reply');
    await pause(20);
    desktop.agent()!.followup(createMessage({ role: 'user', content: [{ type: 'text', text: 'typed in the harness' }], source: { kind: 'user' } }));
    await desktop.agent()!.whenIdle();
    expect(inputs(desktop.agent()).join('\n')).toContain('laptop here');
    // Harness-only turns stay out of the shared chat.
    expect(texts(desktop)).toEqual(['hello', 'laptop here']);
  });

  it('asks both devices when there is no tag', async () => {
    const pair = await makePair();
    await pair.startLaptop([textResponse('from laptop')]);
    const desktop = await pair.startDesktop([textResponse('from desktop')]);
    desktop.manager.sendHuman('chat', { text: 'Roger?' });
    await until(() => texts(desktop).length === 3, 'both replies');
    expect(texts(desktop).slice(1).sort()).toEqual(['from desktop', 'from laptop']);
  });

  it('lets the desktop agent adopt laptop work the human started', async () => {
    const pair = await makePair({ desktop: [textResponse('steering')] });
    let gate!: ReturnType<typeof gateTool>;
    await pair.startLaptop([toolCallResponse('call', 'work', {}), textResponse('audit result')], ctx => { gate = gateTool(ctx); });
    const desktop = await pair.startDesktop();
    desktop.manager.sendHuman('chat', { text: '@laptop audit yourself' });
    await until(() => gate.started() === 1, 'laptop tool call');
    const waiting = desktop.tool('laptop_wait', { timeout_seconds: 30 });
    gate.release();
    expect(await waiting).toContain('audit result');
  });

  it('shows a permission request in the chat and lets the human answer it there', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop([toolCallResponse('call', 'work', { command: 'Remove-Item old.txt' }), textResponse('ok')], ctx => { gateTool(ctx); });
    const ask = (agent: Agent, signal?: AbortSignal) => {
      const request = { agent, toolName: 'pwsh', reason: 'This removes a file.', ...(signal === undefined ? {} : { signal }) };
      const outcome = desktop.ctx.waterfall(scopeTarget(agent, agent), 'approval/request', request, () => Promise.resolve('unavailable'));
      return { request, outcome };
    };
    const agent = desktop.agent()!;
    const first = ask(agent);
    await until(() => desktop.manager.pendingApprovals('chat').length === 1, 'request shown');
    const [shown] = desktop.manager.pendingApprovals('chat');
    expect(shown).toMatchObject({ tool: 'pwsh', reason: 'This removes a file.' });
    const needsYou = () => desktop.manager.listConversations().map(chat => chat.needs_you);
    expect(needsYou()).toEqual([true]);
    await desktop.manager.answerApproval('chat', shown!.id, true);
    expect(await first.outcome).toBe('allowed-once');
    // The card in the harness is withdrawn, and a late second answer is refused.
    expect((first.request as { signal?: AbortSignal }).signal?.aborted).toBe(true);
    expect(desktop.manager.pendingApprovals('chat')).toEqual([]);
    expect(needsYou()).toEqual([false]);
    await expect(desktop.manager.answerApproval('chat', shown!.id, false)).rejects.toThrow(/already answered/);

    const stopped = new AbortController();
    const second = ask(agent, stopped.signal);
    await until(() => desktop.manager.pendingApprovals('chat').length === 1, 'second request shown');
    stopped.abort();
    expect(await second.outcome).toBe('cancelled');
    expect(desktop.manager.pendingApprovals('chat')).toEqual([]);

    // Sessions outside the chat are answered by the harness alone.
    const other = await desktop.ctx.agentLoop.create(SessionId('private'), { provider: 'mock', model: 'mock' });
    expect(await ask(other).outcome).toBe('unavailable');
  });

  it('brings a permission request of the laptop agent to the person, and the answer back', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('ready')]);
    const desktop = await pair.startDesktop();
    desktop.manager.sendHuman('chat', { text: '@laptop hello' });
    await until(() => texts(desktop).includes('ready'), 'laptop agent running');
    const agent = laptop.agent()!;
    const ask = (reason: string) => laptop.ctx.waterfall(scopeTarget(agent, agent), 'approval/request', { agent, toolName: 'pwsh', reason } as never, () => Promise.resolve('unavailable' as never));
    const outcomes = [ask('This removes a file.'), ask('Removal approval: the command below removes data. Why: It is only a test.')];
    await until(() => desktop.manager.pendingApprovals('chat').length === 2, 'shown on the desktop');
    const [first, second] = desktop.manager.pendingApprovals('chat');
    expect(first).toMatchObject({ device: 'laptop', tool: 'pwsh', reason: 'This removes a file.' });
    expect(second).toMatchObject({ reason: 'It is only a test.' });
    expect(desktop.manager.listConversations()[0]).toMatchObject({ needs_you: true });
    const answer = async (id: string, allow: boolean): Promise<number> => (await fetch(`${desktop.base}/api/conversations/chat/approvals/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allow }) })).status;
    expect([await answer(first!.id, true), await answer(second!.id, false)]).toEqual([200, 200]);
    expect(await Promise.all(outcomes)).toEqual(['allowed-once', 'rejected']);
    await until(() => desktop.manager.pendingApprovals('chat').length === 0, 'gone');
    expect(await answer(first!.id, true)).toBe(404);

    // Nobody could pass on an answer while the laptop is away.
    void ask('Later.');
    await until(() => desktop.manager.pendingApprovals('chat').length === 1, 'third request shown');
    await laptop.stop();
    await until(() => desktop.manager.pendingApprovals('chat').length === 0, 'not offered any more');
  });

  it.each(['desktop', 'laptop'] as const)('takes an "allow" that needs the owner only with a proof that the guard on the %s accepts', async device => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('ready')]);
    const desktop = await pair.startDesktop([textResponse('ready')]);
    desktop.manager.sendHuman('chat', { text: `@${device} hello` });
    await until(() => texts(desktop).includes('ready'), 'agent running');
    const asker = device === 'desktop' ? desktop : laptop;
    const agent = asker.agent()!;
    const demands = new WeakMap<object, unknown>();
    const shelf = globalThis as { [key: symbol]: unknown };
    shelf[Symbol.for('owner-lock')] = demands;
    cleanup(() => { shelf[Symbol.for('owner-lock')] = undefined; });
    const seen: unknown[] = [];
    const text = `Remove-Item 'C:\\old.txt'\n${'x'.repeat(30_000)}`;
    const check = (proof: unknown): string => {
      seen.push(proof);
      if (proof === 'broken') throw new Error('not a proof');
      return (proof as { signed?: string } | undefined)?.signed === 'by the owner' ? '' : 'wrong';
    };
    const ask = async (owner: unknown) => {
      const request = { agent, toolName: 'pwsh', reason: 'This removes a file.' };
      demands.set(request, owner);
      const outcome = asker.ctx.waterfall(scopeTarget(agent, agent), 'approval/request', request as never, () => Promise.resolve('unavailable' as never));
      await until(() => desktop.manager.pendingApprovals('chat').length === 1, 'request shown');
      return { outcome, ...desktop.manager.pendingApprovals('chat')[0]! };
    };
    const answer = async (id: string, body: object) => {
      const response = await fetch(`${desktop.base}/api/conversations/chat/approvals/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return [response.status, ((await response.json()) as { error?: string }).error];
    };
    const refused = [428, 'Only you can allow this, with Face ID or your password.'];

    const first = await ask({ request: '{"code":"7"}', text, check });
    const state = (await (await fetch(`${desktop.base}/api/state?conversation=chat`)).json()) as { approvals: unknown[] };
    // Word for word, because the proof covers it, and nothing else of the guard.
    expect(state.approvals).toMatchObject([{ device, owner: { request: '{"code":"7"}', text } }]);
    expect(Object.keys((state.approvals[0] as { owner: object }).owner)).toEqual(['request', 'text']);
    for (const proof of [undefined, { signed: 'by somebody' }, 'broken']) expect(await answer(first.id, { allow: true, proof })).toEqual(refused);
    expect(desktop.manager.pendingApprovals('chat')).toHaveLength(1);
    expect(await answer(first.id, { allow: true, proof: { signed: 'by the owner' } })).toEqual([200, undefined]);
    expect(await first.outcome).toBe('allowed-once');
    expect(seen.at(-1)).toEqual({ signed: 'by the owner' });
    await until(() => desktop.manager.pendingApprovals('chat').length === 0, 'answered');

    // A "no" needs no proof.
    const second = await ask({ request: 'r', text: 't', check });
    expect(await answer(second.id, { allow: false })).toEqual([200, undefined]);
    expect(await second.outcome).toBe('rejected');
    await until(() => desktop.manager.pendingApprovals('chat').length === 0, 'denied');

    // Nobody can meet a demand that makes no sense, so it is never taken for none.
    const third = await ask({ request: 7 });
    expect(await answer(third.id, { allow: true, proof: { signed: 'by the owner' } })).toEqual(refused);
    expect(await answer(third.id, { allow: false })).toEqual([200, undefined]);
    expect(await third.outcome).toBe('rejected');
  });

  it('names the reminder that is to be cancelled, instead of its number', async () => {
    const id = 'schedule-0a1b2c3d-1111-4222-8333-444455556666';
    const pair = await makePair();
    let deleting!: ReturnType<typeof gateTool>;
    const desktop = await pair.startDesktop([toolCallResponse('list', 'schedule_list', {}), toolCallResponse('call', 'schedule_delete', { id }), textResponse('ok')], ctx => {
      ctx.tools.register(defineTool({
        name: 'schedule_list', description: 'list', parameters: {},
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: JSON.stringify([{ id: 'schedule-0', title: 'Other' }, { id, title: 'Take your vitamins' }]) }] },
        execute: async () => ({}),
      }));
      deleting = gateTool(ctx, 'schedule_delete');
    });
    desktop.manager.sendHuman('chat', { text: '@desktop cancel it' });
    await until(() => deleting.started() === 1, 'the agent wants to delete it');
    const agent = desktop.agent()!;
    const ask = (callId: string) => desktop.ctx.waterfall(scopeTarget(agent, agent), 'approval/request', { agent, callId, toolName: 'schedule_delete', reason: 'It removes data.' } as never, () => Promise.resolve('unavailable' as never));
    void ask('call');
    void ask('unknown');
    await until(() => desktop.manager.pendingApprovals('chat').length === 2, 'requests shown');
    expect(desktop.manager.pendingApprovals('chat').map(({ reason, command }) => [reason, command])).toEqual([['Cancel the reminder “Take your vitamins”?', ''], ['It removes data.', '']]);
    for (const { id: request } of desktop.manager.pendingApprovals('chat')) await desktop.manager.answerApproval('chat', request, true);
    deleting.release();
  });

  it('asks the agent\'s question in the chat and takes any reply as the answer', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop([toolCallResponse('call', 'work', {}), textResponse('ok')], ctx => { gateTool(ctx); });
    const agent = desktop.agent()!;
    const colors = { id: 'color', question: 'Which color?', options: [{ label: 'Red' }, { label: 'Dark blue', description: 'like the sky at night' }] };
    const ask = (questions: object[], provider: (signal: AbortSignal) => Promise<never>, signal?: AbortSignal) => {
      const request = { agent, questions, ...(signal === undefined ? {} : { signal }) };
      return desktop.ctx.waterfall(scopeTarget(agent, agent), 'user-questions/request', request as never, () => provider((request as { signal?: AbortSignal }).signal!));
    };
    const nobody = () => Promise.reject(Object.assign(new Error('no answerer'), { code: 'NO_PROVIDER' }));
    const reply = (text: string) => desktop.manager.sendHuman('chat', { text });
    const needsYou = () => desktop.manager.listConversations()[0]!.needs_you;
    const waiting = () => until(() => needsYou() === true, 'question shown');

    let withdrawn = false;
    const first = ask([colors], signal => new Promise(() => { signal.addEventListener('abort', () => { withdrawn = true; }); }));
    await waiting();
    expect(desktop.manager.messages('chat').at(-1)).toMatchObject({ sender: 'desktop', audience: 'human', choices: ['Red', 'Dark blue'] });
    const answer = reply('@desktop dark blue');
    expect(await first).toEqual({ answers: [{ id: 'color', selected: ['Dark blue'] }] });
    // The reply was the answer, so it starts nothing, and the card in the harness closes.
    expect(desktop.manager.turns('chat').filter(turn => turn.messageId === answer.id)).toEqual([]);
    expect([withdrawn, needsYou()]).toEqual([true, false]);

    // With nobody at the harness page, the chat alone can still answer, in the person's own words.
    const second = ask([colors, { id: 'size', question: 'Which size?' }], nobody);
    await waiting();
    expect(desktop.manager.messages('chat').at(-1)?.choices).toBeUndefined();
    // Also without a tag it is the answer to the desktop, and nothing for the laptop to do.
    const untagged = reply('green, and small');
    expect(desktop.manager.turns('chat').filter(turn => turn.messageId === untagged.id)).toEqual([]);
    expect(await second).toEqual({ answers: [{ id: 'color', selected: [], custom: 'green, and small' }, { id: 'size', selected: [], custom: 'See my answer to the first question.' }] });

    // Once the harness stops waiting, a reply is an ordinary message again.
    const late = new AbortController();
    const third = ask([colors], nobody, late.signal);
    await waiting();
    late.abort(new Error('timed out'));
    await expect(third).rejects.toThrow('timed out');
    const ordinary = reply('@desktop 1');
    expect(desktop.manager.turns('chat').some(turn => turn.messageId === ordinary.id)).toBe(true);
  });

  it('shows the desktop agent as working in its chat when the person typed in the harness', async () => {
    const pair = await makePair();
    let gate!: ReturnType<typeof gateTool>;
    const desktop = await pair.startDesktop([toolCallResponse('call', 'work', {}), textResponse('done')], ctx => { gate = gateTool(ctx); });
    const working = () => desktop.manager.listConversations()[0]!.working;
    expect(working()).toEqual([]);
    desktop.agent()!.followup(createMessage({ role: 'user', content: [{ type: 'text', text: 'typed in the harness' }], source: { kind: 'user' } }));
    await until(() => gate.started() === 1, 'tool running');
    expect(working()).toEqual(['desktop']);
    // It can be stopped from the chat as well.
    await desktop.manager.interrupt('chat', 'desktop');
    await desktop.agent()!.whenIdle();
    expect(working()).toEqual([]);
  });
});
