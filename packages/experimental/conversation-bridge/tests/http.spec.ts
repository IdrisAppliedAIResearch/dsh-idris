import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local';
import { describe, expect, it } from 'vitest';
import { textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts';
import { directory, makePair, StubShell, texts, until, type Bridge } from './support.ts';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC';

/** fetch cannot forge Host or Origin, so speak HTTP directly. */
async function send(bridge: Bridge, method: string, path: string, options: { headers?: Record<string, string>; body?: unknown } = {}) {
  const url = new URL(path, bridge.base);
  return await new Promise<{ status: number; body: Record<string, unknown>; raw: Buffer; headers: Record<string, unknown> }>((resolve, reject) => {
    const outgoing = httpRequest(url, {
      method, headers: { ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }), ...options.headers },
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => {
        const raw = Buffer.concat(chunks);
        let body: Record<string, unknown> = {};
        try { body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>; } catch { /* not JSON */ }
        resolve({ status: response.statusCode ?? 0, body, raw, headers: response.headers });
      });
    }).on('error', reject);
    outgoing.end(options.body === undefined ? undefined : JSON.stringify(options.body));
  });
}

const chat = '/api/conversations/chat/messages';

describe('requests from other sites', () => {
  it('refuses anything a web page could send, even without a login', async () => {
    const pair = await makePair({ desktopConfig: { allowedHosts: ['desktop-1.example.ts.net:8446'] } });
    const desktop = await pair.startDesktop();
    const body = { text: '@desktop rm -rf' };
    const port = new URL(desktop.base).port;
    const refused = [
      { headers: { Origin: 'https://evil.example' }, body },
      { headers: { Origin: 'null' }, body },
      { headers: { Host: 'evil.example' }, body },
      { headers: { Origin: 'http://127.0.0.1:9999' }, body },
      { headers: { 'Sec-Fetch-Site': 'cross-site' }, body },
      { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' }, body },
    ];
    for (const options of refused) expect((await send(desktop, 'POST', chat, options)).status).toBe(403);
    // The form encoding a page may post without asking first.
    expect((await send(desktop, 'POST', chat, { headers: { 'Content-Type': 'text/plain' }, body })).status).toBe(415);
    expect(texts(desktop)).toEqual([]);

    expect((await send(desktop, 'GET', '/api/status', { headers: { Host: 'desktop-1.example.ts.net:8446', Origin: 'https://desktop-1.example.ts.net:8446' } })).status).toBe(200);
    expect((await send(desktop, 'GET', '/api/status', { headers: { Origin: `http://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(200);
  });

  it('requires the token when login is on, and always for the other device', async () => {
    const pair = await makePair();
    const laptop = await pair.startLaptop();
    const desktop = await pair.startDesktop();
    expect((await send(laptop, 'POST', '/v1/sync', { body: { ack_messages: [], ack_turns: [] } })).status).toBe(401);
    // Peer endpoints that change the laptop do not exist on the desktop.
    expect((await send(desktop, 'POST', '/v1/turns', { headers: { 'X-Agent-Token': 'secret' }, body: {} })).status).toBe(404);
    await writeFile(join(pair.root, 'no-auth'), '0');
    expect((await send(desktop, 'GET', '/api/state')).status).toBe(401);
    expect((await send(desktop, 'POST', '/api/login', { body: { token: 'wrong' } })).status).toBe(401);
    const login = await send(desktop, 'POST', '/api/login', { body: { token: 'secret' } });
    const cookie = String((login.headers['set-cookie'] as string[])[0]).split(';')[0]!;
    expect((await send(desktop, 'GET', '/api/state', { headers: { Cookie: cookie } })).status).toBe(200);
  });
});

describe('chat app API', () => {
  it('returns state at once when it changed, and holds the request until it does', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop();
    await until(async () => (await desktop.manager.presence()).laptop.state === 'offline', 'offline');
    const first = await send(desktop, 'GET', '/api/state?conversation=chat');
    expect(first.body).toMatchObject({ conversation_id: 'chat', messages: [], turns: [], notice: null, presence: { laptop: { state: 'offline' } } });
    const started = Date.now();
    const held = send(desktop, 'GET', `/api/state?conversation=chat&wait=20&since=${String(first.body.version)}`);
    setTimeout(() => { desktop.manager.sendHuman('chat', { text: '@laptop hello' }); }, 60);
    const next = await held;
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect(next.body.messages).toMatchObject([{ text: 'hello', sender: 'human' }]);
    expect(next.body.turns).toMatchObject([{ device: 'laptop', state: 'queued', origin: 'human' }]);
    // A deleted or unknown chat still returns the list, so the app can move on.
    expect((await send(desktop, 'GET', '/api/state?conversation=gone')).body.messages).toBeUndefined();
  });

  it('answers a message immediately, even while the laptop is off', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop();
    const started = Date.now();
    expect((await send(desktop, 'POST', chat, { body: { text: '@laptop hi' } })).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('uses status codes that say what went wrong', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop();
    const status = async (method: string, path: string, body?: unknown) => (await send(desktop, method, path, body === undefined ? {} : { body })).status;
    expect(await status('GET', '/api/conversations/missing/messages')).toBe(404);
    expect(await status('DELETE', '/api/conversations/missing')).toBe(404);
    expect(await status('POST', chat, { text: '   ' })).toBe(400);
    expect(await status('POST', chat, { text: '@laptop' })).toBe(400);
    expect(await status('POST', chat, { text: 'x', kind: 'command' })).toBe(400);
    expect(await status('POST', '/api/conversations/chat/retry', { message_id: 'none', device: 'laptop' })).toBe(404);
    expect(await status('POST', '/api/laptop/release', {})).toBe(409);
    expect(await status('GET', '/group/..%2f..%2ftoken')).toBe(404);
  });

  it('answers where Safari looks for the picture of the site, without a login', async () => {
    const pair = await makePair();
    const ui = await directory();
    await mkdir(join(ui, 'icons'));
    await Promise.all(['apple-touch-icon.png', 'favicon.ico'].map(name => writeFile(join(ui, 'icons', name), name)));
    Object.assign(pair.desktopConfig, { groupUiDir: ui });
    const desktop = await pair.startDesktop();
    for (const [path, file, type] of [
      ['/apple-touch-icon.png', 'apple-touch-icon.png', 'image/png'],
      ['/apple-touch-icon-precomposed.png', 'apple-touch-icon.png', 'image/png'],
      ['/favicon.ico', 'favicon.ico', 'image/x-icon'],
    ] as const) {
      const { status, headers, raw } = await send(desktop, 'GET', path);
      expect([status, headers['content-type'], raw.toString()]).toEqual([200, type, file]);
    }
  });

  it('stores media, serves it back, and hands it to both agents', async () => {
    const pair = await makePair();
    const attachments = (dshHome: string) => (ctx: Parameters<NonNullable<Parameters<typeof pair.startLaptop>[1]>>[0]) => ctx.plugin(LocalAttachmentStore, { dshHome });
    await mkdir(join(pair.root, 'a'));
    await mkdir(join(pair.root, 'b'));
    await pair.startLaptop([textResponse('laptop saw it')], attachments(join(pair.root, 'a')));
    const desktop = await pair.startDesktop([textResponse('desktop saw it')], attachments(join(pair.root, 'b')));
    const sent = await send(desktop, 'POST', chat, { body: { kind: 'image', mime: 'image/png', data_base64: PNG, text: 'pixel' } });
    const { id } = sent.body.message as { id: string };
    const media = await send(desktop, 'GET', `/api/media/${id}`);
    expect(media.raw.toString('base64')).toBe(PNG);
    await until(() => texts(desktop).length === 3, 'both answers');
    expect(texts(desktop).slice(1).sort()).toEqual(['desktop saw it', 'laptop saw it']);
    await send(desktop, 'POST', chat, { body: { kind: 'image', mime: 'image/png', data_base64: PNG, text: '@desktop' } });
    expect(desktop.manager.listConversations()[0]?.last_message).toBe('Photo');
    const page = await send(desktop, 'POST', chat, { body: { kind: 'image', mime: 'text/html', data_base64: 'PGgxPg==', text: '@desktop x' } });
    const stored = await send(desktop, 'GET', `/api/media/${(page.body.message as { id: string }).id}`);
    expect(stored.headers['content-type']).toBe('application/octet-stream');
  });

  it('survives phones that drop out in the middle of anything, and keeps nothing half', async () => {
    const pair = await makePair();
    const desktop = await pair.startDesktop([textResponse('seen')]);
    const sent = await send(desktop, 'POST', chat, { body: { kind: 'file', text: '@desktop look', name: 'holiday.bin', data_base64: Buffer.alloc(4 * 1024 * 1024, 7).toString('base64') } });
    expect(sent.status).toBe(200);
    await until(() => texts(desktop).includes('seen'), 'answer');
    const before = texts(desktop);
    const { hostname, port, host } = new URL(desktop.base);
    const file = `/api/files/${desktop.manager.messages('chat')[0]!.id}/0`;
    const message = JSON.stringify({ text: '@desktop this never arrives as a whole' });
    const upload = JSON.stringify({ kind: 'file', text: '@desktop nor does this', name: 'x.bin', data_base64: 'QUJD'.repeat(400_000) });
    const post = (body: string, part: number): string => `POST ${chat} HTTP/1.1\r\nHost: ${host}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, part)}`;
    const requests = [
      `GET /api/state?conversation=chat&wait=20&since=${desktop.manager.version} HTTP/1.1\r\nHost: ${host}\r\n\r\n`, `GET ${file} HTTP/1.1\r\nHost: ${host}\r\n\r\n`, `GET ${file}?download=1 HTTP/1.1\r\nHost: ${host}\r\n\r\n`,
      `GET ${chat} HTTP/1.1\r\nHost: ${host}\r\n`, post(message, message.length - 5), post(upload, 900_000),
    ];
    for (let round = 0; round < 90; round += 1) {
      await new Promise<void>(resolve => {
        const socket = connect(Number(port), hostname, () => {
          socket.write(requests[round % requests.length]!);
          setTimeout(() => { socket.resetAndDestroy(); }, round % 7);
        });
        socket.on('error', () => undefined).on('close', () => { resolve(); });
      });
    }
    expect((await send(desktop, 'GET', '/api/status')).status).toBe(200);
    expect(texts(desktop)).toEqual(before);
    expect((await send(desktop, 'GET', file)).raw).toHaveLength(4 * 1024 * 1024);
  });

  it('runs a command only after approval, once, and never a denied one', async () => {
    const pair = await makePair({ laptopConfig: { allowElevated: false } });
    let shell!: StubShell;
    await pair.startLaptop([], async ctx => { await ctx.plugin(StubShell); shell = ctx.shell as StubShell; });
    const desktop = await pair.startDesktop();
    await until(async () => (await desktop.manager.presence()).laptop.state === 'online', 'online');
    const create = async (tier: string) => ((await send(desktop, 'POST', '/api/commands', {
      body: { conversation_id: 'chat', command: 'hostname', tier, shell: 'powershell' },
    })).body.message as { id: string; status: string });
    const decide = (id: string, verb: string) => send(desktop, 'POST', `/api/approvals/${id}/${verb}`, { body: { conversation_id: 'chat' } });

    const command = await create('user');
    expect(command.status).toBe('approval_pending');
    expect(shell.commands).toEqual([]);
    await decide(command.id, 'approve');
    await decide(command.id, 'approve');
    await until(() => desktop.manager.messageById(command.id)?.status === 'completed', 'result');
    expect(shell.commands).toEqual(['hostname']);
    // Tapping again when it is done changes nothing.
    await decide(command.id, 'approve');
    expect(desktop.manager.messageById(command.id)?.status).toBe('completed');

    const denied = await create('user');
    await decide(denied.id, 'deny');
    expect((await decide(denied.id, 'approve')).status).toBe(500);
    const elevated = await create('elevated');
    await decide(elevated.id, 'approve');
    await until(() => desktop.manager.messageById(elevated.id)?.status === 'failed', 'refusal');
    expect(desktop.manager.messageById(elevated.id)?.result?.error).toContain('deployment authorization');
    expect(shell.commands).toEqual(['hostname']);
  });
});
