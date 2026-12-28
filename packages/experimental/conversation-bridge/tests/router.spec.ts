import { mkdir, readFile, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConversationRouter, parseAudience, type BridgeMessage } from '../src/router.ts';
import { JsonRouterStore } from '../src/store.ts';
import { directory } from './support.ts';

const human = { conversationId: 'chat', sender: 'human' as const, channel: 'human' as const };

describe('device tags', () => {
  it.each([
    ['@laptop hello', 'laptop', 'hello'],
    ['  @Desktop: status?', 'desktop', 'status?'],
    ['@laptop, stop', 'laptop', 'stop'],
    ['ask @laptop later', 'both', 'ask @laptop later'],
    ['@laptops are slow', 'both', '@laptops are slow'],
  ])('%s', (input, audience, text) => { expect(parseAudience(input)).toEqual({ audience, text }); });
});

describe('ConversationRouter', () => {
  it('keeps order, ignores duplicates, and hides internal records', () => {
    const router = new ConversationRouter();
    const first = router.add({ ...human, id: 'one', text: 'one' });
    expect(router.add({ ...human, id: 'one', text: 'changed' })).toBe(first);
    router.add({ ...human, id: 'hidden', text: 'thinking', channel: 'internal' });
    router.add({ ...human, id: 'two', text: 'two' });
    expect(router.messages().map(message => message.id)).toEqual(['one', 'two']);
    expect(router.messages().map(message => message.sequence)).toEqual([1, 3]);
    expect(router.messages(1).map(message => message.id)).toEqual(['two']);
  });

  it('gives a finished turn one outcome', () => {
    const router = new ConversationRouter();
    router.openTurn({ messageId: 'one', device: 'laptop', origin: 'desktop' });
    router.updateTurn('one', 'laptop', { state: 'working' });
    router.updateTurn('one', 'laptop', { state: 'cancelled' });
    router.updateTurn('one', 'laptop', { state: 'completed', notified: true });
    expect(router.turn('one', 'laptop')).toMatchObject({ state: 'cancelled', notified: true });
    expect(router.openTurns()).toEqual([]);
  });

  it('never puts internal records in a context queue', () => {
    const router = new ConversationRouter();
    router.addPending('laptop', router.add({ ...human, text: 'x', channel: 'internal' }));
    expect(router.pending('laptop')).toEqual([]);
  });
});

describe('JsonRouterStore', () => {
  it('keeps context in the order of the chat when some of it is put back later', () => {
    const router = new ConversationRouter();
    const [first, second, third] = ['one', 'two', 'three'].map(text => router.add({ ...human, text })) as [BridgeMessage, BridgeMessage, BridgeMessage];
    for (const message of [first, second]) router.addPending('desktop', message);
    router.acknowledge('desktop', [first.id, second.id]);
    for (const message of [third, second, first]) router.addPending('desktop', message);
    expect(router.pending('desktop').map(item => item.text)).toEqual(['one', 'two', 'three']);
  });

  it('reads state written before the turn ledger, with or without a BOM', async () => {
    const file = join(await directory(), 'chat.json');
    const message = {
      id: 'old', sequence: 4, conversationId: 'chat', sender: 'human', kind: 'text', text: 'hi', rawText: 'hi',
      createdAt: '2026-01-01T00:00:00Z', audience: 'both',
    };
    await writeFile(file, `\uFEFF${JSON.stringify({ messages: [message], pending: { desktop: [], laptop: [message] }, responded: { desktop: ['old'], laptop: [] } })}`);
    const router = new ConversationRouter({ state: (await new JsonRouterStore(file).load())! });
    expect(router.pending('laptop').map(item => item.id)).toEqual(['old']);
    expect(router.turns()).toEqual([]);
    expect(router.add({ ...human, text: 'next' }).sequence).toBe(5);
  });

  it('leaves out the commands that an earlier version could store', async () => {
    const file = join(await directory(), 'chat.json');
    const message = { id: 'old', sequence: 1, conversationId: 'chat', sender: 'human', kind: 'text', text: 'hi', rawText: 'hi', createdAt: '2026-01-01T00:00:00Z', audience: 'both' };
    const command = { ...message, id: 'command', sequence: 2, sender: 'desktop', kind: 'command', channel: 'command', command: { command: 'hostname', approval: 'approved' } };
    await writeFile(file, JSON.stringify({ messages: [message, command], pending: { desktop: [], laptop: [] }, responded: { desktop: [], laptop: ['command'] } }));
    expect((await new JsonRouterStore(file).load())!.messages!.map(item => item.id)).toEqual(['old']);
  });

  it('writes the newest state after a burst of changes', async () => {
    const file = join(await directory(), 'chat.json');
    const store = new JsonRouterStore(file);
    const router = new ConversationRouter({ onChange: state => { void store.save(state); } });
    for (let index = 0; index < 200; index += 1) router.add({ ...human, text: `message ${index}` });
    await store.flush();
    const saved = JSON.parse(await readFile(file, 'utf8')) as { messages: unknown[] };
    expect(saved.messages).toHaveLength(200);
  });

  it('still owes a write that failed, and saves it as soon as it can', async () => {
    const file = join(await directory(), 'chat.json');
    const store = new JsonRouterStore(file);
    const failures: unknown[] = [];
    const router = new ConversationRouter({ onChange: state => { store.save(state).catch((error: unknown) => { failures.push(error); }); } });
    // Something in the way, as when another program holds the file.
    await mkdir(file);
    router.add({ ...human, text: 'important' });
    await expect(store.flush()).rejects.toThrow();
    expect(failures).toHaveLength(1);
    await rmdir(file);
    await store.flush();
    expect(await readFile(file, 'utf8')).toContain('important');
  });

  it('refuses a damaged file instead of starting empty over it', async () => {
    const file = join(await directory(), 'chat.json');
    await writeFile(file, '{"messages":"lost"}');
    await expect(new JsonRouterStore(file).load()).rejects.toThrow(/invalid conversation bridge state/);
  });
});
