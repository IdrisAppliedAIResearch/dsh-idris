import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts';
import { describeTurn } from '../src/tools.ts';
import { directory, makePair, pause, texts, turnCount, until, type Bridge } from './support.ts';

const PHONE = { 'x-forwarded-for': '192.0.2.10' };

async function call(bridge: Bridge, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(new URL(path, bridge.base), {
    method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}
const open = async (bridge: Bridge): Promise<string> => (await call(bridge, 'POST', '/api/conversations', { title: 'Claude', with: 'claude' })).body.conversation.id as string;

describe('the chat with a guest', () => {
  it('reaches no agent, whatever is written there', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('laptop here')]);
    const desktop = await pair.startDesktop([textResponse('desktop here')]);
    const id = await open(desktop);
    expect(await open(desktop)).toBe(id);
    for (const text of ['hello', '@laptop hello', '@desktop hello', 'stop']) await call(desktop, 'POST', `/api/conversations/${id}/messages`, { text }, PHONE);
    await call(desktop, 'POST', `/api/conversations/${id}/guest`, { text: 'Hi, **I** am here.' });
    await pause(150);
    const { body } = await call(desktop, 'GET', `/api/state?conversation=${id}`);
    expect(body.messages.map((item: any) => [item.sender, item.text, item.deliver_to, item.status, item.via])).toEqual([
      ...['hello', '@laptop hello', '@desktop hello', 'stop'].map(text => ['human', text, ['claude'], 'received', '192.0.2.10']),
      ['claude', 'Hi, **I** am here.', ['human'], 'received', undefined],
    ]);
    expect(body.turns).toEqual([]);
    expect(body.conversations.find((item: any) => item.id === id)).toMatchObject({ with: 'claude', working: [], last_sender: 'claude', needs_you: false });
    // Also when the agents have something to do elsewhere afterwards.
    desktop.manager.sendHuman('chat', { text: '@laptop hello' });
    await until(() => texts(desktop).includes('laptop here'), 'laptop reply');
    expect(laptop.manager.listConversations().map(item => item.id)).not.toContain(id);
    expect(turnCount(desktop.agent())).toBe(0);
    expect((await call(desktop, 'GET', '/api/state')).body.conversations.find((item: any) => item.id === 'chat').with).toBeNull();
  });

  it('shows whether the guest is there, at work, and has seen a message', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop();
    const id = await open(desktop);
    const state = async () => (await call(desktop, 'GET', `/api/state?conversation=${id}`)).body;
    expect((await state()).presence.claude).toEqual({ state: 'away', working: false });
    // Only a program on this computer is the guest; the phone's own requests do not count.
    await call(desktop, 'GET', '/api/state?as=claude', undefined, PHONE);
    expect((await state()).presence.claude.state).toBe('away');
    await call(desktop, 'GET', '/api/state?as=claude');
    expect((await state()).presence.claude.state).toBe('online');
    const { body: { message } } = await call(desktop, 'POST', `/api/conversations/${id}/messages`, { text: 'are you there?' }, PHONE);
    await call(desktop, 'POST', `/api/conversations/${id}/guest`, { read: [message.id], working: true });
    let now = await state();
    expect([now.messages[0].status, now.conversations.find((item: any) => item.id === id).working, now.presence.claude.working]).toEqual(['read', ['claude'], true]);
    await call(desktop, 'POST', `/api/conversations/${id}/guest`, { text: 'Yes. Which one?', choices: ['A', 'B'], reply_to: message.id, working: false });
    now = await state();
    expect(now.messages[1]).toMatchObject({ choices: ['A', 'B'], metadata: { reply_to: message.id } });
    expect(now.presence.claude.working).toBe(false);
  });

  it('refuses anybody else as the guest, and a guest in the agents\' chats', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop();
    const id = await open(desktop);
    expect((await call(desktop, 'POST', `/api/conversations/${id}/guest`, { text: 'I am Claude' }, PHONE)).status).toBe(403);
    expect((await call(desktop, 'POST', '/api/conversations/chat/guest', { text: 'hello' })).status).toBe(409);
    expect((await call(desktop, 'POST', `/api/conversations/${id}/guest`, { files: ['relative.txt'] })).status).toBe(400);
    expect((await call(desktop, 'POST', '/api/conversations', { title: 'x', with: 'somebody' })).body.conversation.with).toBeNull();
    expect(texts(desktop)).toEqual([]);
  });

  it('hands files over both ways, and all of it is still there after a restart', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop();
    const id = await open(desktop);
    const folder = await directory();
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'plan.md'), '# Plan');
    const { body: { message } } = await call(desktop, 'POST', `/api/conversations/${id}/guest`, { text: 'The plan', files: [join(folder, 'plan.md')] });
    expect(message.attachments).toMatchObject([{ name: 'plan.md', type: 'markdown' }]);
    expect(await (await fetch(new URL(message.attachments[0].url, desktop.base))).text()).toBe('# Plan');
    await call(desktop, 'POST', `/api/conversations/${id}/messages`, { text: 'mine', kind: 'file', name: 'notes.txt', data_base64: Buffer.from('from me').toString('base64') }, PHONE);
    const [, mine] = desktop.manager.messages(id);
    expect(await readFile(mine!.files!.sources[0]!, 'utf8')).toBe('from me');
    await desktop.stop();
    const again = await pair.startDesktop();
    const { body } = await call(again, 'GET', `/api/state?conversation=${id}`);
    expect(body.messages.map((item: any) => [item.sender, item.text])).toEqual([['claude', 'The plan'], ['human', 'mine']]);
    expect(await open(again)).toBe(id);
  });
});

describe('what an agent says about itself and to the person', () => {
  it('rings for a message without which the work stands still, until the person has answered', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop();
    const desktop = await pair.startDesktop();
    const chat = async () => (await call(desktop, 'GET', '/api/state?conversation=chat')).body;
    await desktop.tool('message_human', { message: 'Half done.' });
    expect((await chat()).conversations[0].needs_you).toBe(false);
    await desktop.tool('message_human', { message: 'Please plug in the laptop.', needs_you: true });
    const { conversations, messages } = await chat();
    expect([conversations[0].needs_you, messages.map((item: any) => item.metadata.needs_you === true)]).toEqual([true, [false, true]]);
    desktop.manager.sendHuman('chat', { text: '@desktop done' });
    expect((await chat()).conversations[0].needs_you).toBe(false);
    await until(async () => (await chat()).messages.length === 4, 'the desktop goes on');
    // The laptop's own words arrive with the flag as well.
    desktop.manager.sendHuman('chat', { text: '@laptop hello' });
    await until(() => laptop.agent() !== undefined && texts(desktop).includes('laptop answer'), 'the laptop is there');
    await laptop.tool('message_human', { message: 'I need your yes.', needs_you: true });
    await until(async () => (await chat()).conversations[0].needs_you === true, 'it has arrived');
  });

  it('says that a model does not answer instead of calling it thinking', () => {
    const turn = { messageId: 'm', device: 'laptop', origin: 'desktop', state: 'working', mode: 'turn', notify: true, notified: false, queuedAt: new Date().toISOString() } as const;
    const progress = { steps: 3, lastActivityAt: new Date().toISOString() };
    expect(describeTurn({ ...turn, progress })).toContain('thinking or writing');
    expect(describeTurn({ ...turn, progress: { ...progress, tool: 'compaction' } })).toContain('summing up its long session');
    expect(describeTurn({ ...turn, progress: { ...progress, retrying: { tries: 7, reason: 'Connection error.' } } })).toContain('waiting for its model, which has not answered 7 times now (Connection error.)');
  });
});
