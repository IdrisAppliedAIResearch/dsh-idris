import { mkdir, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm';
import { describe, expect, it } from 'vitest';
import { textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts';
import type { TurnRecord } from '../src/router.ts';
import { listen, makePair, texts, type Bridge, until } from './support.ts';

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
    await until(async () => (await readFile(join(pair.desktopConfig.dataDir, 'deleted.json'), 'utf8')).trim() === '[]', 'deletion settled');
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
