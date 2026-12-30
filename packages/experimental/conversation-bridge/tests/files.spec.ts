import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts';
import { inside, listFiles, namedIn, pathsIn, pictureSize, requireWritable, safeName, storeFile } from '../src/files.ts';
import { toUserMessage } from '../src/harness.ts';
import { handoverFrom } from '../src/remote.ts';
import { directory, inputs, makePair, pause, texts, until, type Bridge } from './support.ts';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC';

const exists = async (path: string): Promise<boolean> => await readFile(path).then(() => true, () => false);

describe('handing files to the laptop', () => {
  it('copies them before the task, keeps folders, and replaces an earlier copy', async () => {
    const pair = await makePair({ desktop: [textResponse('ok'), textResponse('ok')] });
    const laptop = await pair.startLaptop([textResponse('one'), textResponse('two')]);
    const desktop = await pair.startDesktop();
    const project = join(pair.root, 'dupes');
    await mkdir(join(project, 'tests'), { recursive: true });
    await mkdir(join(project, 'node_modules'));
    await writeFile(join(project, 'dupes.py'), 'version = 1');
    await writeFile(join(project, 'tests', 'data.bin'), Buffer.from([0, 255, 10, 13]));
    await writeFile(join(project, 'node_modules', 'junk.js'), 'x');

    // Relative paths are relative to the session's working directory.
    await desktop.tool('laptop_send', { message: 'Test this.', files: ['dupes'] });
    await until(() => texts(desktop).includes('one'), 'first answer');
    const folder = join(pair.laptopConfig.dataDir, 'files', 'chat');
    expect(await readFile(join(folder, 'dupes', 'dupes.py'), 'utf8')).toBe('version = 1');
    expect(await readFile(join(folder, 'dupes', 'tests', 'data.bin'))).toEqual(Buffer.from([0, 255, 10, 13]));
    expect(await readdir(join(folder, 'dupes'))).toEqual(['dupes.py', 'tests']);
    expect(inputs(laptop.agent()).join('\n')).toMatch(/^\[From the desktop agent\. This chat's folder: .*files.chat\]\n[^]*\n\n\[Files sent along, now in that folder\]\n- dupes\/dupes\.py\n- dupes\/tests\/data\.bin$/m);

    await until(() => desktop.agent()?.status === 'idle' && desktop.manager.acknowledgeResults('chat').length === 0, 'desktop idle');
    await writeFile(join(project, 'dupes.py'), 'version = 2');
    await desktop.tool('laptop_send', { message: 'Again.', files: [join(project, 'dupes.py')] });
    await until(() => texts(desktop).includes('two'), 'second answer');
    expect(await readFile(join(folder, 'dupes.py'), 'utf8')).toBe('version = 2');

    // The person can open what each message carried, exactly as it was then.
    const sent = desktop.manager.messages('chat').filter(message => message.files !== undefined);
    expect(sent[0]?.files?.items).toEqual([
      { name: 'dupes/dupes.py', size: 11, type: 'text' }, { name: 'dupes/tests/data.bin', size: 4, type: 'other' },
    ]);
    const opened = await Promise.all(sent.map(async message => await (await fetch(`${desktop.base}/api/files/${message.id}/0`)).text()));
    expect(opened).toEqual(['version = 1', 'version = 2']);
  });

  it('shows files as text, pictures or documents, and never as a page', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop();
    const contents: Record<string, Buffer> = {
      'page.html': Buffer.from('<script>alert(1)</script>'), 'notes.md': Buffer.from('# Hi'), 'out.txt': Buffer.from('\ufeffg\u00fcn', 'utf16le'),
      'shot.txt': Buffer.from('\x89PNG\r\n\x1a\n\0', 'latin1'), 'paper.pdf': Buffer.from('%PDF-1.7'), 'tool (1).bin': Buffer.from([1, 0, 2]),
    };
    for (const [name, data] of Object.entries(contents)) await writeFile(join(pair.root, name), data);
    await desktop.tool('laptop_send', { message: 'Look.', files: Object.keys(contents) });
    const { id, files } = desktop.manager.messages('chat')[0]!;
    expect(files?.items?.map(item => item.type)).toEqual(['text', 'markdown', 'text', 'image', 'pdf', 'other']);
    const open = async (index: number, query = '') => await fetch(`${desktop.base}/api/files/${id}/${index}${query}`);
    const types = await Promise.all(files!.items!.map(async (_item, index) => (await open(index)).headers.get('content-type')));
    expect(types).toEqual(['text/plain; charset=utf-8', 'text/plain; charset=utf-8', 'text/plain; charset=utf-8', 'image/png', 'application/pdf', 'application/octet-stream']);
    expect((await open(0)).headers.get('content-security-policy')).toContain('sandbox');
    expect(await (await open(2)).text()).toBe('g\u00fcn');
    const download = await open(5, '?download=1');
    expect(download.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''tool%20%281%29.bin");
    expect(Buffer.from(await download.arrayBuffer())).toEqual(contents['tool (1).bin']);
    expect((await open(6)).status).toBe(404);
    await rm(files!.kept!, { recursive: true });
    expect((await open(0)).status).toBe(404);
  });

  it('lets a phone add an appointment or a contact, whichever computer made the file', async () => {
    const contents = { 'dentist.ics': 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n', 'ann.vcf': '\ufeffBEGIN:VCARD\nVERSION:3.0\nEND:VCARD\n', 'about.txt': 'A file begins with BEGIN:VCALENDAR' };
    const pair = await makePair();
    const folder = join(pair.laptopConfig.dataDir, 'files', 'chat');
    const write = (place: string): string[] => {
      mkdirSync(place, { recursive: true });
      return Object.entries(contents).map(([name, data]) => { writeFileSync(join(place, name), data); return join(place, name); });
    };
    await pair.startLaptop([() => textResponse(`Here: ${write(join(folder, 'out')).join(', ')}.`)]);
    const desktop = await pair.startDesktop([textResponse('ok')]);
    write(pair.root);
    await desktop.tool('laptop_send', { message: 'Look.', files: Object.keys(contents) });
    await until(() => desktop.manager.messages('chat').filter(message => message.files?.items?.length === 3).length === 2, 'files both ways');
    for (const { id, files } of desktop.manager.messages('chat').filter(message => message.files !== undefined)) {
      const shown = await Promise.all(files!.items!.map(async ({ name, type, opens }, index) => {
        const { headers } = await fetch(`${desktop.base}/api/files/${id}/${index}`);
        return [name.split('/').at(-1), type, opens, headers.get('content-type'), headers.get('content-disposition')?.split(';')[0]];
      }));
      expect(shown.sort()).toEqual([
        ['about.txt', 'text', undefined, 'text/plain; charset=utf-8', 'inline'],
        ['ann.vcf', 'text', 'contact', 'text/vcard; charset=utf-8', 'inline'],
        ['dentist.ics', 'text', 'calendar', 'text/calendar; charset=utf-8', 'inline'],
      ]);
    }
  });

  it('accepts one of two tasks handed over in the same instant, and keeps nothing of the other', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop();
    await writeFile(join(pair.root, 'a.txt'), 'a');
    const sent = await Promise.all(['One.', 'Two.'].map(text => desktop.manager.sendToLaptop('chat', text, { files: ['a.txt'] })));
    expect(sent.map(result => result.accepted).sort()).toEqual([false, true]);
    expect(await readdir(join(pair.desktopConfig.dataDir, 'files', 'chat', 'sent'))).toHaveLength(1);
  });

  it('clears the folders of chats that are gone when it starts, and touches nothing else', async () => {
    const pair = await makePair();
    const files = join(pair.desktopConfig.dataDir, 'files');
    for (const name of ['deadbeef', 'chat', 'not-ours']) {
      await mkdir(join(files, name), { recursive: true });
      await writeFile(join(files, name, 'x.txt'), 'x');
    }
    // Without a list of chats nobody knows which ones are gone.
    await (await pair.startDesktop()).stop();
    expect((await readdir(files)).sort()).toEqual(['chat', 'deadbeef', 'not-ours']);
    await writeFile(join(pair.desktopConfig.dataDir, 'conversations.json'), '[]');
    await pair.startDesktop();
    expect((await readdir(files)).sort()).toEqual(['chat', 'not-ours']);
  });

  it('refuses two files of the same name and keeps nothing of the attempt', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop();
    for (const folder of ['one', 'two']) {
      await mkdir(join(pair.root, folder));
      await writeFile(join(pair.root, folder, 'same.txt'), folder);
    }
    expect(await desktop.tool('laptop_send', { message: 'Both.', files: ['one/same.txt', 'two/Same.txt'] })).toContain('two of the files are called');
    expect(desktop.manager.messages('chat')).toEqual([]);
    expect(await readdir(join(pair.desktopConfig.dataDir, 'files')).catch(() => [])).toEqual([]);
  });

  it('tells the agent at once about a path that does not exist, without sending anything', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop();
    expect(await desktop.tool('laptop_send', { message: 'Look.', files: ['missing.txt'] })).toMatch(/not found: .*missing\.txt/);
    expect(desktop.manager.turns('chat')).toEqual([]);
  });

  it('delivers what was sent, even when the original changed or vanished before the laptop was back', async () => {
    const pair = await makePair({ desktop: [textResponse('ok'), textResponse('noted')] });
    const desktop = await pair.startDesktop();
    const [changed, lost] = [join(pair.root, 'changed.txt'), join(pair.root, 'lost.txt')];
    await writeFile(changed, 'as sent');
    await writeFile(lost, 'as sent too');
    await desktop.tool('laptop_send', { message: 'First.', files: [changed] });
    await desktop.tool('laptop_send', { message: 'Second.', files: [lost], mode: 'queue' });
    await writeFile(changed, 'edited later');
    await rm(lost);
    await pair.startLaptop([textResponse('got it'), textResponse('that too')]);
    desktop.manager.wakeLaptop();
    await until(() => desktop.manager.turns('chat').every(turn => turn.finishedAt !== undefined), 'both settled');
    expect(desktop.manager.turns('chat').map(turn => turn.state)).toEqual(['completed', 'completed']);
    const arrived = join(pair.laptopConfig.dataDir, 'files', 'chat');
    expect(await Promise.all(['changed.txt', 'lost.txt'].map(name => readFile(join(arrived, name), 'utf8')))).toEqual(['as sent', 'as sent too']);
  });

  it('removes a chat\'s files when the chat is deleted', async () => {
    const pair = await makePair({ desktop: [textResponse('ok')] });
    await pair.startLaptop([textResponse('done')]);
    const desktop = await pair.startDesktop();
    await writeFile(join(pair.root, 'a.txt'), 'a');
    const chat = await desktop.manager.createConversation({ title: 'Files' });
    await desktop.manager.sendToLaptop(chat.id, 'Take this.', { files: [join(pair.root, 'a.txt')] });
    await until(() => texts(desktop, chat.id).includes('done'), 'answer');
    const both = [pair.laptopConfig, pair.desktopConfig].map(config => join(config.dataDir, 'files'));
    for (const files of both) expect(await readdir(files)).toHaveLength(1);
    await desktop.manager.deleteConversation(chat.id);
    await until(async () => (await Promise.all(both.map(files => readdir(files).then(() => false, () => true)))).every(Boolean), 'files removed');
  });
});

describe('fetching from the laptop', () => {
  it('keeps a working copy with the chat, and puts files into the workspace only where asked', async () => {
    const pair = await makePair();
    await pair.startLaptop();
    const desktop = await pair.startDesktop();
    await until(async () => (await desktop.manager.presence()).laptop.state === 'online', 'online');
    const remote = join(pair.root, 'on-laptop', 'report');
    await mkdir(remote, { recursive: true });
    await writeFile(join(remote, 'result.json'), 'first');

    // Nothing lands in the workspace unasked, and fetching again brings the newer version.
    const copy = join(pair.desktopConfig.dataDir, 'files', 'chat', 'from-laptop', 'report', 'result.json');
    expect(await desktop.tool('laptop_fetch', { path: remote })).toContain(copy);
    await writeFile(join(remote, 'result.json'), 'second');
    await desktop.tool('laptop_fetch', { path: remote });
    expect(await readFile(copy, 'utf8')).toBe('second');

    const kept = join(pair.root, 'kept.json');
    const keep = { path: join(remote, 'result.json'), to: 'kept.json' };
    await desktop.tool('laptop_fetch', keep);
    await writeFile(kept, 'edited here');
    expect(await desktop.tool('laptop_fetch', keep)).toContain('already exists');
    expect(await readFile(kept, 'utf8')).toBe('edited here');
    await desktop.tool('laptop_fetch', { ...keep, replace: true });
    expect(await readFile(kept, 'utf8')).toBe('second');
    expect(await desktop.tool('laptop_fetch', { path: join(pair.root, 'nope') })).toContain('not found');
    expect(await desktop.tool('laptop_fetch', { path: 'relative.txt' })).toContain('full path');

    // A confined session gets its working copy, but still nothing outside its workspace, and a read-only one gets nothing.
    const confined = { mode: 'workspace-write', workspaceRoot: join(pair.root, 'elsewhere') };
    await expect(desktop.manager.fetchFromLaptop('chat', remote, { policy: confined })).resolves.toHaveLength(1);
    await expect(desktop.manager.fetchFromLaptop('chat', remote, { to: 'new', policy: confined })).rejects.toThrow(/outside this session's workspace/);
    await expect(desktop.manager.fetchFromLaptop('chat', remote, { policy: { ...confined, mode: 'read-only' } })).rejects.toThrow(/read-only/);

    await desktop.manager.deleteConversation('chat');
    expect([await exists(copy), await exists(kept)]).toEqual([false, true]);
  });

  it('obeys the session\'s file policy, including through links', async () => {
    const root = await directory();
    const [workspace, outside] = [join(root, 'workspace'), join(root, 'outside')];
    await mkdir(workspace);
    await mkdir(outside);
    // A junction needs no privilege on Windows and is what an escape would use.
    await symlink(outside, join(workspace, 'link'), 'junction');
    const policy = { mode: 'workspace-write', workspaceRoot: workspace };
    await expect(requireWritable(join(workspace, 'new', 'file.txt'), policy)).resolves.toBeUndefined();
    await expect(requireWritable(join(outside, 'file.txt'), policy)).rejects.toThrow(/outside this session's workspace/);
    await expect(requireWritable(join(workspace, '..', 'file.txt'), policy)).rejects.toThrow(/outside/);
    await expect(requireWritable(join(workspace, 'link', 'file.txt'), policy)).rejects.toThrow(/outside/);
    await expect(requireWritable(join(workspace, 'file.txt'), { ...policy, mode: 'read-only' })).rejects.toThrow(/read-only/);
    await expect(requireWritable(join(outside, 'file.txt'), { ...policy, additionalWritableRoots: [outside] })).resolves.toBeUndefined();
    await expect(requireWritable(join(outside, 'file.txt'), { ...policy, mode: 'danger-full-access' })).resolves.toBeUndefined();
  });
});

describe('documents from the person', () => {
  const send = async (bridge: Bridge, body: object): Promise<{ status: number; message?: { id: string; text: string; attachments: { name: string; type: string; url: string }[] }; error?: string }> => {
    const response = await fetch(`${bridge.base}/api/conversations/chat/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, ...await response.json() as object };
  };
  const document = (name: string, content: string | Buffer, text = '') => ({ kind: 'file', name, text, data_base64: Buffer.from(content).toString('base64') });

  it('opens in the chat, and reaches whoever is asked', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop([textResponse('nine')]);
    const desktop = await pair.startDesktop([textResponse('three pages')]);
    const { message } = await send(desktop, { ...document('Plan (1).pdf', '%PDF-1.7 plan', '@desktop how long is it?'), id: 'first' });
    expect(message).toMatchObject({ text: 'how long is it?', attachments: [{ name: 'Plan (1).pdf', type: 'pdf', size: 13 }] });
    expect(await (await fetch(`${desktop.base}${message!.attachments[0]!.url}`)).text()).toBe('%PDF-1.7 plan');
    await until(() => texts(desktop).includes('three pages'), 'first answer');
    const seen = inputs(desktop.agent()).find(text => text.includes('how long is it?'))!;
    const path = /^how long is it\?\n\n\[Files sent along, now on this desktop\]\n- (.+)$/.exec(seen)![1]!;
    expect(await readFile(path, 'utf8')).toBe('%PDF-1.7 plan');
    // The app repeats a message when it did not hear back.
    expect((await send(desktop, { ...document('Plan (1).pdf', 'again'), id: 'first' })).message!.id).toBe('first');
    expect(desktop.manager.messages('chat')).toHaveLength(2);

    // Without a word, and for the laptop. It gets the earlier one as well, because the question may be about both.
    await send(desktop, document('rows.csv', '1;2', '@laptop'));
    await until(() => texts(desktop).includes('nine'), 'second answer');
    const folder = join(pair.laptopConfig.dataDir, 'files', 'chat');
    expect(await readFile(join(folder, 'rows.csv'), 'utf8')).toBe('1;2');
    expect(await readFile(join(folder, 'from-human', 'Plan (1).pdf'), 'utf8')).toBe('%PDF-1.7 plan');
    expect(inputs(laptop.agent()).at(-1)).toContain('[Files sent along, now in that folder]\n- rows.csv');
    expect(inputs(laptop.agent()).some(text => text.includes('how long is it?\n\n[Files sent along, now in ') && text.endsWith(']\n- from-human/Plan (1).pdf'))).toBe(true);
    await desktop.manager.deleteConversation('chat');
    expect(existsSync(path)).toBe(false);
  });

  it('refuses what is empty, too large or incomplete, and says why', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop();
    expect(await send(desktop, document('a.txt', ''))).toMatchObject({ status: 400, error: 'the file is empty' });
    expect(await send(desktop, { kind: 'file', text: 'look', data_base64: 'eA==' })).toMatchObject({ status: 400 });
    expect(await send(desktop, document('film.mov', Buffer.alloc(26 * 1024 * 1024)))).toMatchObject({ status: 413, error: 'the file is larger than 25 MB' });
    expect(await send(desktop, { kind: 'image', mime: 'image/png', text: '', data_base64: 'A'.repeat(21 * 1024 * 1024) })).toMatchObject({ status: 413, error: 'the picture is too large' });
    expect(desktop.manager.messages('chat')).toEqual([]);
    // Nor may a chat that does not exist cost another one its files, whose folder has a shortened name.
    const real = await desktop.manager.createConversation({ title: 'Real' });
    const { files } = await desktop.manager.sendDocument(real.id, { text: '' }, 'mine.txt', Buffer.from('1'));
    await expect(desktop.manager.sendDocument(`${real.id.slice(0, 8)}-other`, { text: '' }, 'a.txt', Buffer.from('1'))).rejects.toThrow(/not found/);
    expect(existsSync(files!.sources[0]!)).toBe(true);
  });

  it('keeps names that people give, as far as Windows can', () => {
    const names = { 'Scan 12.12.pdf': 'Scan 12.12.pdf', '../../a.txt': 'a.txt', 'C:\\x\\b.txt': 'b.txt', 'what?: a <plan>.md': 'what__ a _plan_.md', 'Über 🐌.csv': 'Über 🐌.csv', 'con.txt': '_con.txt', ' . ': 'file', '': 'file', 'dots...': 'dots' };
    for (const [given, kept] of Object.entries(names)) expect(safeName(given)).toBe(kept);
    expect(safeName(`${'x'.repeat(300)}.pdf`)).toBe(`${'x'.repeat(100)}.pdf`);
  });
});

describe('files an agent hands over', () => {
  const opened = async (bridge: Bridge, name: string): Promise<string | number | undefined> => {
    const message = bridge.manager.messages('chat').findLast(item => item.files?.items?.some(file => file.name === name));
    if (message === undefined) return undefined;
    const response = await fetch(`${bridge.base}/api/files/${message.id}/${message.files!.items!.findIndex(file => file.name === name)}`);
    return response.ok ? await response.text() : response.status;
  };

  it('copies the laptop\'s own files that its answer names, so they open even when it is off', async () => {
    const pair = await makePair();
    const folder = join(pair.laptopConfig.dataDir, 'files', 'chat');
    const outside = join(pair.root, 'private.txt');
    const laptop = await pair.startLaptop([() => {
      // What the agent does during its turn: a report, a change to a file it was sent, scratch, and a key.
      mkdirSync(join(folder, 'out'), { recursive: true });
      const written: Record<string, string> = {
        [join(folder, 'out', 'report.md')]: '# All good', [join(folder, 'fixed.py')]: 'fixed = True',
        [join(folder, 'scratch.txt')]: 'nobody asked', [join(folder, 'server.key')]: 'secret', [outside]: 'not part of this chat',
      };
      for (const [path, content] of Object.entries(written)) writeFileSync(path, content);
      const later = new Date(Date.now() + 5_000); // A model takes seconds to get this far.
      utimesSync(join(folder, 'fixed.py'), later, later);
      return textResponse(`Done: ${join(folder, 'out', 'report.md')}. I read same.py, repaired fixed.py, used server.key and saw ${outside}.`);
    }]);
    const desktop = await pair.startDesktop([textResponse('thanks')]);
    for (const name of ['same.py', 'fixed.py']) await writeFile(join(pair.root, name), 'as sent');
    await desktop.tool('laptop_send', { message: 'Check these.', files: ['same.py', 'fixed.py'] });
    await until(() => texts(desktop).some(text => text.startsWith('Done:')), 'answer');
    const answer = desktop.manager.messages('chat').find(message => message.sender === 'laptop')!;
    expect(answer.files?.items).toEqual([{ name: 'fixed.py', size: 12, type: 'text' }, { name: 'out/report.md', size: 10, type: 'markdown' }]);
    // The desktop agent is told where they are, so it need not fetch them.
    await until(() => inputs(desktop.agent()).some(text => text.includes('[Files it names, already copied to this desktop]')), 'desktop agent told');
    await laptop.stop();
    expect([await opened(desktop, 'out/report.md'), await opened(desktop, 'fixed.py')]).toEqual(['# All good', 'fixed = True']);
  });

  it('tells the desktop agent where the laptop\'s files are when the person asks about them', async () => {
    const pair = await makePair();
    const folder = join(pair.laptopConfig.dataDir, 'files', 'chat');
    await pair.startLaptop([() => {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'shot.txt'), 'a page');
      return textResponse('Here is shot.txt.');
    }]);
    const desktop = await pair.startDesktop([textResponse('It shows a page.')]);
    desktop.manager.sendHuman('chat', { text: '@laptop take a picture' });
    await until(() => texts(desktop).includes('Here is shot.txt.'), 'picture');
    await until(async () => await opened(desktop, 'shot.txt') === 'a page', 'copied');
    desktop.manager.sendHuman('chat', { text: '@desktop what is in it?' });
    await until(() => texts(desktop).includes('It shows a page.'), 'answer');
    const note = inputs(desktop.agent()).find(text => text.includes('Here is shot.txt.'))!;
    const path = /\[Files it names, already copied to this desktop\]\n- (.+)$/.exec(note)![1]!;
    expect(await readFile(path, 'utf8')).toBe('a page');
  });

  it('names the chat\'s folder in the person\'s own messages, and puts a picture there as a file', async () => {
    const pair = await makePair();
    const attachments = join(pair.root, 'store');
    const laptop = await pair.startLaptop([textResponse('hello'), textResponse('$20')], ctx => ctx.plugin(LocalAttachmentStore, { dshHome: attachments }));
    const desktop = await pair.startDesktop();
    const folder = join(pair.laptopConfig.dataDir, 'files', 'chat');
    desktop.manager.sendHuman('chat', { text: '@laptop hi' });
    await until(() => texts(desktop).includes('hello'), 'first answer');
    expect(inputs(laptop.agent())).toContain(`[This chat's folder: ${folder}]\nhi`);
    const picture = desktop.manager.sendHuman('chat', { text: '@laptop what did I spend?', kind: 'image', mime: 'image/png', dataBase64: PNG });
    await until(() => texts(desktop).includes('$20'), 'second answer');
    const name = `photo-${picture.id.slice(0, 8)}.png`;
    expect(inputs(laptop.agent()).at(-1)).toContain(`what did I spend?\n\n[Files sent along, now in that folder]\n- ${name}`);
    expect((await readFile(join(folder, name))).toString('base64')).toBe(PNG);
    // The agent opens it when it needs to see it. Attaching it as well would make the model look twice.
    const blocks = laptop.agent()!.session.snapshotEvents().flatMap(event => event.type === 'user/message' ? event.data.content.map(block => block.type as string) : []);
    expect(blocks).not.toContain('image');
  });

  const writeTool = (ctx: Context): void => {
    ctx.tools.register(defineTool({
      name: 'write', description: 'write', parameters: { file_path: { type: 'string', required: true }, content: { type: 'string', required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: 'ok' }] },
      execute: async args => { await writeFile(args.file_path, args.content); return {}; },
    }));
  };

  it('gives the laptop the files that the desktop\'s answers name, to check them and to go on with them', async () => {
    const pair = await makePair();
    const [script, large] = [join(pair.root, 'tool.py'), join(pair.root, 'film.mp4')];
    const laptop = await pair.startLaptop([textResponse('👍'), textResponse('tool.py runs')]);
    const desktop = await pair.startDesktop([
      toolCallResponse('call-1', 'write', { file_path: script, content: 'first' }), textResponse('Here is tool.py.'),
      toolCallResponse('call-2', 'write', { file_path: script, content: 'second' }), textResponse('tool.py sorts now.'),
      toolCallResponse('call-3', 'write', { file_path: script, content: 'third' }), toolCallResponse('call-4', 'write', { file_path: large, content: 'x'.repeat(11 * 1024 * 1024) }),
      textResponse('tool.py is faster, and film.mp4 shows it.'),
    ], writeTool);
    const answered = async (count: number): Promise<void> => {
      await until(() => desktop.manager.turns('chat').filter(turn => turn.finishedAt !== undefined).length === count, `answer ${count}`);
    };
    const folder = join(pair.root, 'laptop', 'files', 'chat');
    desktop.manager.sendHuman('chat', { text: 'write a tool' });
    await answered(2);
    expect(await readFile(join(folder, 'from-desktop', 'tool.py'), 'utf8')).toBe('first');
    // The laptop's own file of that name stays, and is still handed over.
    await writeFile(join(folder, 'tool.py'), 'mine');
    desktop.manager.sendHuman('chat', { text: '@desktop sort' });
    await answered(3);
    desktop.manager.sendHuman('chat', { text: '@desktop faster' });
    await answered(4);
    desktop.manager.sendHuman('chat', { text: '@laptop run the new version' });
    await answered(5);
    expect(await readFile(join(folder, 'from-desktop', 'tool.py'), 'utf8')).toBe('third');
    expect(existsSync(join(folder, 'from-desktop', 'film.mp4'))).toBe(false);
    const seen = inputs(laptop.agent()).filter(text => text.includes('Files sent along'));
    expect(seen.map(text => text.split('\n')[1])).toEqual(['Here is tool.py.', 'tool.py is faster, and film.mp4 shows it.']);
    expect(seen.at(-1)).toMatch(/now in .*\]\n- from-desktop\/tool\.py$/);
    expect(desktop.manager.messages('chat').at(-1)?.files?.items?.map(item => item.size)).toEqual([4]);
  });

  it('gives the laptop the project that the desktop has built, always as it is now', async () => {
    const pair = await makePair();
    const project = join(pair.root, 'finder');
    const [app, test, env, photos] = [join(project, 'src', 'app.py'), join(project, 'tests', 'test_app.py'), join(project, '.env'), join(pair.root, 'photos')];
    const write = (id: string, path: string, content: string) => toolCallResponse(id, 'write', { file_path: path, content });
    const laptop = await pair.startLaptop([textResponse('it runs'), textResponse('still runs'), textResponse('nothing new')]);
    const desktop = await pair.startDesktop([
      write('1', app, 'version = 1'), write('2', test, 'old test'), write('3', env, 'KEY=1'),
      textResponse(`Built in [finder](${project.replaceAll('\\', '/')}), your [photos](${photos}) are untouched.`),
      write('4', app, 'version = 2'), textResponse('Faster now.'),
    ], ctx => {
      ctx.tools.register(defineTool({
        name: 'write', description: 'write', parameters: { file_path: { type: 'string', required: true }, content: { type: 'string', required: true } },
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: 'ok' }] },
        execute: async args => { await mkdir(dirname(args.file_path), { recursive: true }); await writeFile(args.file_path, args.content); return {}; },
      }));
    });
    // The person's own folder is named as well, but nobody worked in it.
    await mkdir(photos);
    await writeFile(join(photos, 'beach.jpg'), 'private');
    const lastWeek = new Date(Date.now() - 7 * 24 * 3_600_000);
    await utimes(join(photos, 'beach.jpg'), lastWeek, lastWeek);
    const ask = async (text: string): Promise<void> => {
      const answered = (): number => desktop.manager.turns('chat').filter(turn => turn.finishedAt !== undefined).length;
      const before = answered();
      desktop.manager.sendHuman('chat', { text });
      await until(() => answered() === before + 1, text);
    };
    const copy = join(pair.laptopConfig.dataDir, 'files', 'chat', 'from-desktop');
    const has = async (): Promise<string[]> => (await readdir(copy, { recursive: true, withFileTypes: true })).filter(item => item.isFile()).map(item => item.name).sort();
    await ask('@desktop build a finder');
    await ask('@laptop try it');
    expect(await has()).toEqual(['app.py', 'test_app.py']);
    expect(inputs(laptop.agent()).at(-1)).toContain('try it\n\n[Files sent along, now in that folder]\n- from-desktop/finder/src/app.py\n- from-desktop/finder/tests/test_app.py');

    // The next answer does not name the folder again, and a file is gone.
    await rm(test);
    await ask('@desktop faster please');
    await ask('@laptop again');
    expect([await has(), await readFile(join(copy, 'finder', 'src', 'app.py'), 'utf8')]).toEqual([['app.py'], 'version = 2']);
    await ask('@laptop and?');
    expect(inputs(laptop.agent()).at(-1)).toMatch(/\nand\?$/);
  });

  it('gives the laptop the repository that the desktop wrote in, also if its answer gets the name wrong', async () => {
    const pair = await makePair();
    const project = join(pair.root, 'tools', 'twins');
    const write = (id: string, path: string, content: string) => toolCallResponse(id, 'write', { file_path: path, content });
    const laptop = await pair.startLaptop([textResponse('it runs')]);
    const desktop = await pair.startDesktop([
      write('1', join(project, 'README.md'), 'Twins'), write('2', join(project, 'src', 'main.py'), 'print()'), write('3', join(pair.root, 'notes.txt'), 'todo'),
      // The model read the path "tools\\twins" as a tab and "wins". It also names a folder inside the project.
      textResponse(`Built in [tools/wins](tools/wins), sources in ${join(project, 'src')}.`),
    ], ctx => {
      ctx.tools.register(defineTool({
        name: 'write', description: 'write', parameters: { file_path: { type: 'string', required: true }, content: { type: 'string', required: true } },
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: 'ok' }] },
        execute: async args => { await mkdir(dirname(args.file_path), { recursive: true }); await writeFile(args.file_path, args.content); return {}; },
      }));
    });
    await mkdir(join(project, '.git'), { recursive: true });
    await writeFile(join(project, '.git', 'HEAD'), 'ref: refs/heads/main');
    await mkdir(join(project, 'pytest-cache-files-x1'));
    await writeFile(join(project, 'pytest-cache-files-x1', 'README.md'), 'left behind');
    for (const text of ['@desktop build a finder', '@laptop try it']) {
      desktop.manager.sendHuman('chat', { text });
      await until(() => desktop.manager.turns('chat').at(-1)?.finishedAt !== undefined, text);
    }
    expect(inputs(laptop.agent()).at(-1)).toMatch(/try it\n\n\[Files sent along, now in that folder\]\n- from-desktop\/twins\/README\.md\n- from-desktop\/twins\/src\/main\.py$/);
  });

  it('names a folder with many files in one line', async () => {
    const files = { folder: 'C:\\chat', sources: [], names: [...Array.from({ length: 6 }, (_value, index) => `logs/${index}.txt`), 'from-desktop/tool.py', 'from-desktop/app/a.py'] };
    const { content } = await toUserMessage({ id: 'm', sequence: 1, conversationId: 'chat', sender: 'human', kind: 'text', text: 'look', rawText: 'look', createdAt: '', audience: 'laptop', files }, 'prompt');
    expect(content).toEqual([{ type: 'text', text: '[This chat\'s folder: C:\\chat]\nlook\n\n[Files sent along, now in that folder]\n- logs/ (6 files)\n- from-desktop/tool.py\n- from-desktop/app/a.py' }]);
  });

  it('attaches what the desktop agent wrote and names, as it was at that moment', async () => {
    const pair = await makePair();
    const letter = join(pair.root, 'letter.md');
    const desktop = await pair.startDesktop([
      toolCallResponse('call-1', 'write', { file_path: letter, content: 'Dear neighbor' }), textResponse('I wrote letter.md for you, and left notes.txt alone.'),
    ], writeTool);
    await writeFile(join(pair.root, 'notes.txt'), 'the person\'s own');
    desktop.manager.sendHuman('chat', { text: '@desktop write a letter' });
    await until(() => desktop.manager.messages('chat').some(message => message.files !== undefined), 'letter attached');
    await writeFile(letter, 'changed later');
    expect(await opened(desktop, 'letter.md')).toBe('Dear neighbor');
    expect(desktop.manager.messages('chat').at(-1)?.files?.names).toEqual(['letter.md']);
  });

  it('brings along what the agent presented, once, whether or not its message names it', async () => {
    const pair = await makePair();
    const [plan, key] = [join(pair.root, 'plan.pdf'), join(pair.root, 'server.key')];
    const present = (id: string, ...paths: string[]) => toolCallResponse(id, 'present', { files: paths.map(path => ({ path })) });
    const desktop = await pair.startDesktop([present('call-1', plan, key), textResponse('Here it is.'), textResponse('You are welcome.')], ctx => {
      ctx.tools.register(defineTool({
        name: 'present', description: 'present', parameters: { files: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { path: { type: 'string', required: true } } } } },
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: 'ok' }] },
        execute: async () => ({}),
      }));
    });
    for (const path of [plan, key]) await writeFile(path, '%PDF-1.7');
    desktop.manager.sendHuman('chat', { text: '@desktop the plan please' });
    await until(() => desktop.manager.messages('chat').some(message => message.files !== undefined), 'plan attached');
    expect(desktop.manager.messages('chat').at(-1)).toMatchObject({ text: 'Here it is.', files: { names: ['plan.pdf'] } });
    desktop.manager.sendHuman('chat', { text: '@desktop thank you so much' });
    await until(() => texts(desktop).includes('You are welcome.'), 'second answer');
    await pause(50);
    expect(desktop.manager.messages('chat').at(-1)?.files).toBeUndefined();
  });

  it('attaches what a script made during the turn, but nothing older and nothing from elsewhere', async () => {
    const pair = await makePair();
    const temporary = await directory();
    const [chart, older, outside, picture] = [join(pair.root, 'my charts', 'fans.csv'), join(pair.root, 'older.csv'), join(await directory(), 'outside.csv'), join(temporary, 'fans.png')];
    for (const name of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(name, temporary);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const desktop = await pair.startDesktop([
      toolCallResponse('call-1', 'script', {}), textResponse(`See [the chart](<${chart}>) and ![it](<${picture}>), not \`${older}\` or ${outside}.`),
    ], ctx => {
      ctx.tools.register(defineTool({
        name: 'script', description: 'script', parameters: {},
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: 'ok' }] },
        execute: async () => {
          await mkdir(join(pair.root, 'my charts'));
          for (const path of [chart, outside, picture]) await writeFile(path, '1;2');
          return {};
        },
      }));
    });
    await writeFile(older, 'from last week');
    const lastWeek = new Date(Date.now() - 7 * 24 * 3_600_000);
    await utimes(older, lastWeek, lastWeek);
    desktop.manager.sendHuman('chat', { text: '@desktop chart please' });
    await until(() => desktop.manager.messages('chat').some(message => message.files !== undefined), 'chart attached');
    expect(desktop.manager.messages('chat').at(-1)?.files?.names).toEqual(['fans.csv', 'fans.png']);
    await rm(picture);
    expect(await opened(desktop, 'fans.png')).toBe('1;2');
  });

  it('finds full paths in a text, with spaces where they are marked', () => {
    expect(pathsIn('Saved [here](<C:\\My Files\\a.txt>), (D:/x y/b.txt), `C:\\c d.md` and C:\\plain\\e.log. Not http://x.de/a or C: alone.')).toEqual([
      'C:\\My Files\\a.txt', 'D:/x y/b.txt', 'C:\\c d.md', 'C:\\plain\\e.log',
    ]);
  });

  it('recognizes a file only by its whole name, and never hands over a key', () => {
    const file = (path: string, size = 1) => ({ path, name: path, size });
    const names = (text: string, ...paths: string[]) => namedIn(text, paths.map(path => file(path))).map(item => item.path);
    expect(names('See C:/Work/Report.md.', 'C:\\work\\report.md', 'C:\\work\\port.md')).toEqual(['C:\\work\\report.md']);
    expect(names('old-report.md and report.md5 and report.md.bak', 'C:\\report.md')).toEqual([]);
    expect(names('[x](a/readme.md)', 'C:\\a\\readme.md', 'C:\\b\\readme.md')).toEqual(['C:\\a\\readme.md']);
    expect(names('in C:\\b\\readme.md', 'C:\\a\\readme.md', 'C:\\b\\readme.md')).toEqual(['C:\\b\\readme.md']);
    expect(names('.env id_rsa a.pem .npmrc', 'C:\\.env', 'C:\\id_rsa', 'C:\\a.pem', 'C:\\.npmrc')).toEqual([]);
    expect(namedIn('big.zip small.txt', [file('C:\\big.zip', 26 * 1024 * 1024), file('C:\\small.txt')]).map(item => item.path)).toEqual(['C:\\small.txt']);
  });

  it('tells the size of a picture from its first bytes, or nothing', () => {
    const bytes = (length: number, write: (data: Buffer) => void): Buffer => { const data = Buffer.alloc(length); write(data); return data; };
    const webp = (kind: string, write: (data: Buffer) => void): Buffer => bytes(40, data => { data.write(`RIFF\0\0\0\0WEBP${kind}`, 'latin1'); write(data); });
    const jpeg = (...segments: Buffer[]): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments, Buffer.alloc(40)]);
    const segment = (marker: number, content: Buffer): Buffer => Buffer.concat([Buffer.from([0xff, marker, 0, content.length + 2]), content]);
    const frame = segment(0xc2, Buffer.from([8, 0x03, 0x00, 0x04, 0x00, 3, 0, 0, 0, 0]));
    expect(pictureSize(Buffer.from(PNG, 'base64'))).toEqual({ width: 1, height: 1 });
    expect(pictureSize(bytes(40, data => { data.write('GIF89a', 'latin1'); data.writeUInt16LE(320, 6); data.writeUInt16LE(200, 8); }))).toEqual({ width: 320, height: 200 });
    expect(pictureSize(webp('VP8X', data => { data.writeUIntLE(799, 24, 3); data.writeUIntLE(599, 27, 3); }))).toEqual({ width: 800, height: 600 });
    expect(pictureSize(webp('VP8L', data => { data.writeUInt32LE(799 | (599 << 14), 21); }))).toEqual({ width: 800, height: 600 });
    expect(pictureSize(webp('VP8 ', data => { data.writeUInt16LE(800, 26); data.writeUInt16LE(600, 28); }))).toEqual({ width: 800, height: 600 });
    expect(pictureSize(jpeg(segment(0xe0, Buffer.from('JFIF\0')), segment(0xc4, Buffer.alloc(20)), frame))).toEqual({ width: 1024, height: 768 });
    // Turned by the camera, cut off, or not a picture at all.
    expect(pictureSize(jpeg(segment(0xe1, Buffer.from('Exif\0\0')), frame))).toBeUndefined();
    expect(pictureSize(Buffer.from([0xff, 0xd8, 0xff]))).toBeUndefined();
    expect(pictureSize(Buffer.alloc(100, 'text'))).toBeUndefined();
    const wire = (pixels: object) => ({ id: 'm', conversation_id: 'chat', sender: 'laptop' as const, kind: 'text' as const, text: '', files: { folder: 'C:\\x', items: [{ name: 'a.png', size: 1, type: 'image', ...pixels }] } });
    expect(handoverFrom(wire({ width: 8, height: 6 }))?.items[0]).toMatchObject({ width: 8, height: 6 });
    expect(handoverFrom(wire({ width: 'url(x)', height: 6 }))?.items[0]).toEqual({ name: 'a.png', size: 1, type: 'image' });
  });

  it('ignores files from the laptop that are not described properly', () => {
    const wire = (files: unknown, id = 'm.settled.1') => ({ id, conversation_id: 'chat', sender: 'laptop' as const, kind: 'text' as const, text: '', files });
    const good = { name: 'out/a.txt', size: 1, type: 'text' };
    expect(handoverFrom(wire({ folder: 'C:\\x', items: [good] }))?.items).toEqual([good]);
    for (const bad of [{ ...good, name: '../a' }, { ...good, name: 'C:\\a' }, { ...good, name: '' }, { ...good, type: 'html' }, { ...good, size: '1' }, null]) {
      expect(handoverFrom(wire({ folder: 'C:\\x', items: [good, bad] }))).toBeUndefined();
    }
    expect(handoverFrom(wire({ folder: 'C:\\x', items: [good] }, '../../m'))).toBeUndefined();
    expect(handoverFrom(wire({ folder: 'C:\\x', items: Array(21).fill(good) }))).toBeUndefined();
    expect(handoverFrom(wire(undefined))).toBeUndefined();
  });
});

describe('file names and streams', () => {
  it.each(['../up.txt', 'a/../../up.txt', 'C:\\Windows\\x', '/etc/x', '', '..\\up.txt'])('refuses %j', name => {
    expect(() => inside('C:\\base', name)).toThrow(/unsafe/);
  });

  it('does not follow links or take a whole drive', async () => {
    const root = await directory();
    await mkdir(join(root, 'real'));
    await writeFile(join(root, 'real', 'a.txt'), 'a');
    await mkdir(join(root, 'folder'));
    await symlink(join(root, 'real'), join(root, 'folder', 'link'), 'junction');
    expect(await listFiles(join(root, 'folder'))).toEqual([]);
    await expect(listFiles('C:\\')).rejects.toThrow(/whole drive/);
  });

  it('leaves the old file, and no fragment, when a transfer breaks off', async () => {
    const root = await directory();
    const target = join(root, 'data.txt');
    await writeFile(target, 'old');
    const broken = Readable.from((async function* chunks() { yield Buffer.from('new'); throw new Error('connection lost'); })());
    await expect(storeFile(broken, target)).rejects.toThrow('connection lost');
    expect(await readFile(target, 'utf8')).toBe('old');
    expect(await readdir(root)).toEqual(['data.txt']);
  });
});
