import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm';
import { describe, expect, it } from 'vitest';
import { textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts';
import type { TurnRecord } from '../src/router.ts';
import { JsonFile } from '../src/store.ts';
import { gateTool, inputs, listen, makePair, pause, texts, turnCount, type Bridge, until } from './support.ts';

/** The laptop knows of every deletion. Looks with pauses, because Windows does not replace a file while somebody is reading it. */
const deletionsSettled = (dataDir: string): Promise<void> => until(async () => {
  await pause(200);
  return (await readFile(join(dataDir, 'deleted.json'), 'utf8')).trim() === '[]';
}, 'deletions settled');

const turnOf = (bridge: Bridge, device: 'desktop' | 'laptop' = 'laptop', id = 'chat'): TurnRecord | undefined =>
  bridge.manager.turns(id).filter(turn => turn.device === device).at(-1);

describe('keeping chats', () => {
  it('restores chats and their history after a restart', async () => {
    const pair = await makePair();
    const first = await pair.startDesktop([textResponse('hi')]);
    const created = await first.manager.createConversation({ title: 'Second' });
    first.manager.sendHuman(created.id, { text: '@desktop hello' });
    await until(() => texts(first, created.id).includes('hi'), 'reply');
    await first.stop();
    const second = await pair.startDesktop();
    expect(second.manager.conversationConfig(created.id)).toEqual(created);
    expect(texts(second, created.id)).toEqual(['hello', 'hi']);
  });

  it('removes a chat from the app, keeps its history file, and does not resurrect it', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop([textResponse('hi')]);
    desktop.manager.sendHuman('chat', { text: '@desktop hello' });
    await until(() => texts(desktop).includes('hi'), 'reply');
    await desktop.manager.deleteConversation('chat');
    expect(desktop.manager.listConversations()).toEqual([]);
    expect(await readdir(join(pair.desktopConfig.dataDir, 'deleted'))).toEqual(['chat.json']);
    await desktop.stop();
    // The chat is also listed in the static configuration, which must not bring it back.
    expect((await pair.startDesktop()).manager.listConversations()).toEqual([]);
  });

  it('goes on with a chat whose sessions the person has deleted in the harness', async () => {
    const pair = await makePair();
    const [laptop, desktop] = [await pair.startLaptop([textResponse('noted')]), await pair.startDesktop([textResponse('nice name')])];
    const { id, sessionId } = await desktop.manager.createConversation({ title: 'Dog' });
    const ask = async (bridge: Bridge, text: string): Promise<void> => {
      bridge.manager.sendHuman(id, { text });
      await until(() => bridge.manager.turns(id).every(turn => turn.finishedAt !== undefined), text);
    };
    await ask(desktop, '@laptop my dog is called Bo');
    await ask(desktop, '@desktop what do you think of the name?');
    const laptopSession = laptop.manager.conversationConfig(id).sessionId;
    // These harnesses keep sessions in memory only, so a restart loses them, while the chat is on the disk.
    await Promise.all([laptop.stop(), desktop.stop()]);
    const newLaptop = await pair.startLaptop([textResponse('Bo'), textResponse('Yes, Bo')]);
    const newDesktop = await pair.startDesktop([textResponse('nice, as I said')]);
    await ask(newDesktop, '@laptop what is my dog called?');
    await ask(newDesktop, '@desktop and what did you think of it?');
    const told = (from: string, text: string): string => `[Shared chat, for context only. From ${from}]\n${text}`;
    const before = [told('the human', 'my dog is called Bo'), told('the laptop agent', 'noted'), told('the human', 'what do you think of the name?'), told('the desktop agent', 'nice name')];
    expect(inputs(newLaptop.agent(laptopSession))).toEqual([...before, expect.stringMatching(/what is my dog called\?$/)]);
    expect(inputs(newDesktop.agent(sessionId))).toEqual([
      ...before, told('the human', 'what is my dog called?'), told('the laptop agent', 'Bo'), expect.stringMatching(/and what did you think of it\?$/),
    ]);
    // It is told only once: from here on the new session remembers by itself.
    await ask(newDesktop, '@laptop sure?');
    expect(inputs(newLaptop.agent(laptopSession)).filter(text => text.includes('my dog is called Bo'))).toHaveLength(1);
    // Both sessions count their turns from 1 again, and still no answer is taken for an old one.
    expect(texts(newDesktop, id).filter((_text, index) => index % 2 === 1)).toEqual(['noted', 'nice name', 'Bo', 'nice, as I said', 'Yes, Bo']);
  });

  it('lets go of a session that the person deletes in the harness, even in the middle of its work', async () => {
    const pair = await makePair();
    const work: { gate?: ReturnType<typeof gateTool> } = {};
    const laptop = await pair.startLaptop([textResponse('noted'), toolCallResponse('1', 'work', {}), textResponse('Bo')], ctx => { work.gate = gateTool(ctx); });
    const desktop = await pair.startDesktop([]);
    const { id } = await desktop.manager.createConversation({ title: 'Dog' });
    const settled = (count: number) => until(() => desktop.manager.turns(id).filter(turn => turn.finishedAt !== undefined).length === count, `${count} turns`);
    desktop.manager.sendHuman(id, { text: '@laptop my dog is called Bo' });
    await settled(1);
    const { sessionId } = laptop.manager.conversationConfig(id);
    const first = laptop.agent(sessionId);
    desktop.manager.sendHuman(id, { text: '@laptop count my photos' });
    await until(() => work.gate!.started() === 1, 'work');
    // What the harness does before it deletes a session.
    await (laptop.ctx as unknown as { parallel(name: string, event: object): Promise<void> }).parallel('workspace/session-stop', { sessionId });
    expect(laptop.agent(sessionId)).toBeUndefined();
    await settled(2);
    expect(turnOf(desktop, 'laptop', id)?.state).toBe('cancelled');
    desktop.manager.sendHuman(id, { text: '@laptop what is my dog called?' });
    await settled(3);
    expect(texts(desktop, id).at(-1)).toBe('Bo');
    expect(laptop.agent(sessionId)).not.toBe(first);
    expect(inputs(laptop.agent(sessionId))[0]).toContain('my dog is called Bo');
  });

  it('brings a session that the person has archived in the harness back into its list when the chat goes on', async () => {
    const pair = await makePair();
    const archived: string[] = [];
    const calls: Array<[id: string, turns: number]> = [];
    const workspaceRegistry = {
      get archivedSessionIds() { return archived; },
      resolveByPath: () => Promise.resolve(undefined),
      unarchiveSession: (id: string) => { calls.push([id, turnCount(laptop.agent())]); archived.splice(archived.indexOf(id), 1); return Promise.resolve(); },
    };
    const laptop: Bridge = await pair.startLaptop([textResponse('one'), textResponse('two'), textResponse('three')], ctx => { ctx.provide('workspaceRegistry', workspaceRegistry); });
    const desktop = await pair.startDesktop([]);
    const ask = async (text: string, answer: string): Promise<void> => {
      desktop.manager.sendHuman('chat', { text: `@laptop ${text}` });
      await until(() => texts(desktop).includes(answer), answer);
    };
    await ask('hello', 'one');
    expect(calls).toEqual([]);
    archived.push('somebody-elses', laptop.manager.conversationConfig('chat').sessionId);
    await ask('and now?', 'two');
    await ask('once more', 'three');
    // Before the second turn begins, because the harness blocks every turn of an archived session.
    expect([calls, archived]).toEqual([[[laptop.manager.conversationConfig('chat').sessionId, 1]], ['somebody-elses']]);
  });

  it('opens no session any more once the harness stops, although a message is just being handed over', async () => {
    const pair = await makePair();
    let handingOver = false;
    let goOn = (): void => undefined;
    const workspaceRegistry = {
      get archivedSessionIds() { return ['laptop-session']; },
      resolveByPath: () => Promise.resolve(undefined),
      unarchiveSession: () => { handingOver = true; return new Promise<void>(resolve => { goOn = resolve; }); },
    };
    const laptop = await pair.startLaptop([textResponse('too late')], ctx => { ctx.provide('workspaceRegistry', workspaceRegistry); });
    const desktop = await pair.startDesktop([]);
    desktop.manager.sendHuman('chat', { text: '@laptop hello' });
    await until(() => handingOver, 'handing over');
    await laptop.stop();
    goOn();
    await pause(50);
    // The next harness opens the same session, and two would write into its log.
    expect(laptop.agent()).toBeUndefined();
  });

  it('deletes the laptop half of a chat too, as soon as the laptop is reachable', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('laptop here')]);
    const desktop = await pair.startDesktop([]);
    const chat = await desktop.manager.createConversation({ title: 'Temporary' });
    // A chat without messages still has a time to show.
    expect(desktop.manager.listConversations().find(item => item.id === chat.id)?.updated_at).toBe(chat.createdAt);
    desktop.manager.sendHuman(chat.id, { text: '@laptop hello' });
    await until(() => texts(desktop, chat.id).includes('laptop here'), 'reply');
    await laptop.stop();
    await desktop.manager.deleteConversation(chat.id);
    const again = await pair.startLaptop();
    expect(again.manager.listConversations()).toHaveLength(2);
    desktop.manager.wakeLaptop();
    await until(() => again.manager.listConversations().length === 1, 'laptop forgot the chat');
    await until(async () => !(await readdir(pair.laptopConfig.dataDir)).includes(`${chat.id}.json`), 'laptop file removed');
    // Nothing is left to ask for, so the list of deletions does not grow forever.
    await deletionsSettled(pair.desktopConfig.dataDir);
  });

  it('has the newest state on the disk when a save is done, however many come at once', async () => {
    const pair = await makePair();
    const file = new JsonFile<{ value: number }>(join(pair.root, 'state.json'));
    let value = 0;
    for (let round = 0; round < 40; round += 1) {
      // Changes arrive with whatever else has just finished on the disk.
      await Promise.all(Array.from({ length: 12 }, async () => {
        for (let step = 0; step < 4; step += 1) {
          await stat(pair.root);
          value += 1;
          await file.save({ value });
        }
      }));
      expect(JSON.parse(await readFile(file.filePath, 'utf8'))).toEqual({ value });
    }
  });

  it('deletes many chats in quick succession, on both devices, and leaves nothing behind', async () => {
    const pair = await makePair();
    const names = Array.from({ length: 12 }, (_value, index) => `Chat ${index}`);
    const laptop = await pair.startLaptop(names.map(name => textResponse(`answer to ${name}`)));
    const desktop = await pair.startDesktop([]);
    const chats = await Promise.all(names.map(title => desktop.manager.createConversation({ title })));
    for (const chat of chats) desktop.manager.sendHuman(chat.id, { text: '@laptop hello' });
    await until(() => chats.every(chat => texts(desktop, chat.id).length === 2), 'all answers');
    // As a person tidies up: some one after the other, some at once.
    for (const chat of chats.slice(0, 6)) await desktop.manager.deleteConversation(chat.id);
    await Promise.all(chats.slice(6).map(chat => desktop.manager.deleteConversation(chat.id)));
    const histories = async (folder: string): Promise<string[]> => (await readdir(folder)).filter(name => chats.some(chat => name.startsWith(chat.id))).sort();
    const all = chats.map(chat => `${chat.id}.json`).sort();
    expect([await histories(pair.desktopConfig.dataDir), await histories(join(pair.desktopConfig.dataDir, 'deleted'))]).toEqual([[], all]);
    await until(() => laptop.manager.listConversations().length === 1, 'laptop forgot the chats');
    await until(async () => (await histories(pair.laptopConfig.dataDir)).length === 0, 'laptop files removed');
    await deletionsSettled(pair.desktopConfig.dataDir);
    expect(JSON.parse(await readFile(join(pair.desktopConfig.dataDir, 'conversations.json'), 'utf8'))).toMatchObject([{ id: 'chat' }]);
  });

  it('keeps a deleted chat for a week from its deletion, however old it is', async () => {
    const pair = await makePair();
    const first = await pair.startDesktop();
    const old = await first.manager.createConversation({ title: 'Last summer' });
    first.manager.sendHuman(old.id, { text: '@desktop hello' });
    await until(() => texts(first, old.id).length === 2, 'reply');
    await first.stop();
    const lastSummer = new Date(Date.now() - 180 * 24 * 3_600_000);
    await utimes(join(pair.desktopConfig.dataDir, `${old.id}.json`), lastSummer, lastSummer);
    const second = await pair.startDesktop();
    await second.manager.deleteConversation(old.id);
    await second.stop();
    await pair.startDesktop();
    expect(await readdir(join(pair.desktopConfig.dataDir, 'deleted'))).toEqual([`${old.id}.json`]);
  });

  it('finishes a deletion that a crash has cut off, but never on the word of a missing list', async () => {
    const pair = await makePair();
    const { dataDir } = pair.desktopConfig;
    const first = await pair.startDesktop([textResponse('one'), textResponse('two')]);
    const [gone, kept] = [await first.manager.createConversation({ title: 'Gone' }), await first.manager.createConversation({ title: 'Kept' })];
    for (const { id } of [gone, kept]) {
      first.manager.sendHuman(id, { text: '@desktop hello' });
      await until(() => texts(first, id).length === 2, 'reply');
    }
    await first.stop();
    const list = join(dataDir, 'conversations.json');
    const registry = JSON.parse(await readFile(list, 'utf8')) as Array<{ id: string }>;
    await writeFile(join(dataDir, `${kept.id}.json.backup`), 'made by the person');
    await rm(list);
    await (await pair.startDesktop()).stop();
    expect(await readdir(dataDir)).toEqual(expect.arrayContaining([`${gone.id}.json`, `${kept.id}.json`]));
    await writeFile(list, JSON.stringify(registry.filter(({ id }) => id === kept.id)));
    await pair.startDesktop();
    expect(await readdir(join(dataDir, 'deleted'))).toEqual([`${gone.id}.json`]);
    expect(await readdir(dataDir)).toEqual(expect.arrayContaining([`${kept.id}.json`, `${kept.id}.json.backup`]));
  });

  it('lets go of the session of a deleted chat, but not of one that the person opened themselves', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop([textResponse('one'), textResponse('two')]);
    const { id, sessionId } = await desktop.manager.createConversation({ title: 'Made in the app' });
    for (const chat of [id, 'chat']) {
      desktop.manager.sendHuman(chat, { text: '@desktop hello' });
      await until(() => texts(desktop, chat).length === 2, 'reply');
    }
    expect(desktop.agent(sessionId)).toBeDefined();
    await desktop.manager.deleteConversation(id);
    await desktop.manager.deleteConversation('chat');
    expect([desktop.agent(sessionId), desktop.agent() === undefined]).toEqual([undefined, false]);
  });

  it('empties the bin after a week', async () => {
    const pair = await makePair();
    const bin = join(pair.desktopConfig.dataDir, 'deleted');
    await mkdir(bin, { recursive: true });
    for (const name of ['old', 'recent']) await writeFile(join(bin, `${name}.json`), '{}');
    const lastWeek = new Date(Date.now() - 8 * 24 * 3_600_000);
    await utimes(join(bin, 'old.json'), lastWeek, lastWeek);
    await pair.startDesktop();
    expect(await readdir(bin)).toEqual(['recent.json']);
  });

  it('creates a chat while no model is loaded and the laptop is off', async () => {
    const pair = await makePair({ desktopConfig: { desktopModel: { runningUrl: 'http://127.0.0.1:9/running', provider: 'mock' } } });
    const desktop = await pair.startDesktop();
    const created = await desktop.manager.createConversation({ title: '  ' });
    expect(created.title).toBe('New conversation');
    expect(created.sessionId).toMatch(/^session-[0-9a-f-]{36}$/);
    expect((await desktop.manager.createConversation({ title: 'Test', quiet: true })).sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(desktop.manager.listConversations().filter(chat => chat.title !== 'Chat').map(({ title, quiet }) => [title, quiet])).toEqual(expect.arrayContaining([['New conversation', false], ['Test', true]]));
    desktop.manager.sendHuman(created.id, { text: '@desktop hello' });
    await until(() => turnOf(desktop, 'desktop', created.id)?.state === 'failed', 'clear failure');
    expect(turnOf(desktop, 'desktop', created.id)?.detail).toContain('no ready model');
  });

  it('leaves a session on the provider the human chose for it', async () => {
    const pair = await makePair({ desktopConfig: { desktopModel: { runningUrl: 'http://127.0.0.1:9/running', provider: 'local' } } });
    const desktop = await pair.startDesktop([textResponse('from the cloud model')]);
    desktop.manager.sendHuman('chat', { text: '@desktop hello' });
    await until(() => texts(desktop).includes('from the cloud model'), 'reply without a local model');
  });

  it('answers with the loaded model even when the session last used another one', async () => {
    const used: string[] = [];
    const spy = (options: GenerateOptions) => { used.push(options.model); return textResponse(`answer ${used.length}`); };
    let model = 'glimmer';
    const url = await listen((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ running: [{ model, state: 'ready' }] }));
    });
    const pair = await makePair({ desktopConfig: { desktopModel: { runningUrl: url, provider: 'mock' } } });
    const desktop = await pair.startDesktop([spy, spy, spy]);
    desktop.manager.sendHuman('chat', { text: '@desktop one' });
    await until(() => texts(desktop).includes('answer 1'), 'first');
    model = 'nano';
    desktop.manager.sendHuman('chat', { text: '@desktop two' });
    await until(() => texts(desktop).includes('answer 2'), 'second');
    // Typing in the harness keeps whatever the person has selected there.
    desktop.agent()!.followup(createMessage({ role: 'user', content: [{ type: 'text', text: 'direct' }], source: { kind: 'user' } }));
    await desktop.agent()!.whenIdle();
    expect(used).toEqual(['glimmer', 'nano', 'nano']);
  });
});
