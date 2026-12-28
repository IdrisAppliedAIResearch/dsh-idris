import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { basename, extname, isAbsolute, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Config } from './config.ts';
import { RequestError } from './errors.ts';
import { listFiles, MAX_HANDOVER_BYTES, readFileStream } from './files.ts';
import type { BridgeManager, CommandRequestInput, HumanInput } from './manager.ts';
import { isTurnDelivery, isWireMessage, PROTOCOL, type SyncRequest } from './remote.ts';
import type { BridgeMessage, Device, TurnRecord } from './router.ts';
import { isRecord } from './store.ts';

const MAX_BODY = 20 * 1024 * 1024;
/** A document in base64, and what is said about it. */
const MAX_DOCUMENT_BODY = Math.ceil(MAX_HANDOVER_BYTES * 4 / 3) + 1024 * 1024;
const TOO_LARGE = `the file is larger than ${MAX_HANDOVER_BYTES / 1024 / 1024} MB`;
/** Longest a state request is held open waiting for something to change. */
const MAX_POLL_MS = 25_000;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

type JsonObject = Record<string, unknown>;

function publicTurn(turn: TurnRecord): JsonObject {
  return {
    message_id: turn.messageId,
    device: turn.device,
    origin: turn.origin,
    state: turn.state,
    detail: turn.detail ?? '',
    retried: turn.retriedAs !== undefined,
    queued_at: turn.queuedAt,
    started_at: turn.startedAt ?? null,
    finished_at: turn.finishedAt ?? null,
    progress: turn.progress === undefined ? null : {
      steps: turn.progress.steps, tool: turn.progress.tool ?? null, last_activity_at: turn.progress.lastActivityAt,
    },
  };
}

function publicMessage(message: BridgeMessage): JsonObject {
  return {
    id: message.id,
    sequence: message.sequence,
    kind: message.kind,
    sender: message.sender,
    created_at: message.createdAt,
    status: message.status ?? 'received',
    text: message.text,
    heard: message.heard ?? null,
    mime: message.mime ?? null,
    media_url: message.dataBase64 === undefined ? null : `/api/media/${message.id}`,
    metadata: {
      audience: message.audience,
      ...(message.channel === undefined ? {} : { channel: message.channel }),
      ...(message.replyTo === undefined ? {} : { reply_to: message.replyTo }),
      ...(message.command === undefined ? {} : { ...message.command }),
    },
    ...(message.result === undefined ? {} : { result: message.result }),
    files: message.files?.names ?? [],
    attachments: (message.files?.items ?? []).map((item, index) => ({ ...item, url: `/api/files/${message.id}/${index}` })),
    choices: message.choices ?? [],
    conversation_id: message.conversationId,
    deliver_to: message.audience === 'both' ? ['desktop', 'laptop'] : [message.audience],
  };
}

async function readText(path: string | undefined): Promise<string> {
  if (path === undefined) return '';
  try {
    return (await readFile(path, 'utf8')).replace(/^\uFEFF/, '').trim();
  } catch {
    return '';
  }
}

function equalSecret(left: string, right: string): boolean {
  if (left === '' || right === '') return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function header(request: IncomingMessage, name: string): string {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

function cookieToken(request: IncomingMessage): string {
  for (const cookie of header(request, 'cookie').split(';')) {
    const [name, ...rest] = cookie.trim().split('=');
    if (name === 'agent_ui') return rest.join('=');
  }
  return '';
}

/** What a message brings along that is neither a picture nor a recording. */
function documentOf(body: JsonObject): { name: string; data: Buffer } | undefined {
  if (body.kind !== 'file') return undefined;
  if (typeof body.name !== 'string' || typeof body.data_base64 !== 'string') throw new RequestError(400, 'a file message needs name and data_base64');
  const data = Buffer.from(body.data_base64, 'base64');
  if (data.length === 0) throw new RequestError(400, 'the file is empty');
  if (data.length > MAX_HANDOVER_BYTES) throw new RequestError(413, TOO_LARGE);
  return { name: body.name, data };
}

function humanInput(body: JsonObject): HumanInput {
  if (typeof body.text !== 'string') throw new RequestError(400, 'text must be a string');
  const kind = body.kind === 'file' ? 'text' : body.kind ?? 'text';
  if (kind !== 'text' && kind !== 'image' && kind !== 'audio') {
    throw new RequestError(400, 'human messages may only be text, image, audio, or file');
  }
  const media = kind !== 'text' && typeof body.data_base64 === 'string' && body.data_base64 !== '';
  if (kind !== 'text' && !media) throw new RequestError(400, `an ${kind} message needs data_base64`);
  // The laptop would refuse it. As a document it may be larger.
  if (media && (body.data_base64 as string).length > MAX_BODY) throw new RequestError(413, `the ${kind === 'image' ? 'picture' : 'recording'} is too large`);
  if (kind === 'text' && body.kind !== 'file' && body.text.trim() === '') throw new RequestError(400, 'the message is empty');
  return {
    ...(typeof body.id === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(body.id) ? { id: body.id } : {}),
    text: body.text,
    kind,
    ...(typeof body.mime === 'string' ? { mime: body.mime } : {}),
    ...(media ? { dataBase64: body.data_base64 as string } : {}),
    ...(typeof body.reply_to === 'string' ? { replyTo: body.reply_to } : {}),
  };
}

function commandInput(body: JsonObject): CommandRequestInput {
  if (typeof body.command !== 'string' || body.command.trim() === '') throw new RequestError(400, 'command is required');
  if (body.tier !== 'read' && body.tier !== 'user' && body.tier !== 'elevated' && body.tier !== 'destructive') {
    throw new RequestError(400, 'invalid command tier');
  }
  if (body.shell !== 'powershell' && body.shell !== 'cmd') throw new RequestError(400, 'invalid command shell');
  const timeout = body.timeout ?? 120;
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0 || timeout > 600) {
    throw new RequestError(400, 'invalid command timeout');
  }
  return {
    ...(typeof body.id === 'string' ? { id: body.id } : {}),
    command: body.command, tier: body.tier, shell: body.shell, timeout,
  };
}

function syncInput(body: JsonObject): SyncRequest {
  const messages = body.ack_messages;
  const turns = body.ack_turns;
  if (!Array.isArray(messages) || !messages.every(id => typeof id === 'string')
    || !Array.isArray(turns) || !turns.every(item => isRecord(item)
      && typeof item.conversation_id === 'string' && typeof item.message_id === 'string')) {
    throw new RequestError(400, 'invalid sync request');
  }
  return { ack_messages: messages, ack_turns: turns as SyncRequest['ack_turns'] };
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

type Handler = (match: RegExpExecArray, request: IncomingMessage, url: URL, response: ServerResponse) => Promise<JsonObject | undefined>;

/** Loopback HTTP adapter: the chat app on `/api`, the other device on `/v1`. */
export class BridgeHttpServer {
  private server: Server | undefined;
  private readonly routes: ReadonlyArray<readonly [method: string, path: RegExp, handler: Handler]>;

  constructor(private readonly manager: BridgeManager, private readonly config: Config) {
    this.routes = [...this.appRoutes(), ...this.peerRoutes()];
  }

  get port(): number {
    const address = this.server?.address();
    if (address === null || address === undefined || typeof address === 'string') throw new Error('HTTP server is not listening');
    return address.port;
  }

  async start(): Promise<void> {
    const server = createServer((request, response) => {
      this.handle(request, response).catch((error: unknown) => { this.sendError(response, error); });
    });
    await new Promise<void>((done, reject) => {
      server.once('error', reject);
      server.listen(this.config.port, this.config.host, () => { done(); });
    });
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server === undefined) return;
    await new Promise<void>(done => {
      server.close(() => { done(); });
      // Held state requests would otherwise keep the server open.
      server.closeAllConnections();
    });
  }

  private appRoutes(): Array<readonly [string, RegExp, Handler]> {
    const { manager } = this;
    const id = (match: RegExpExecArray, index = 1): string => match[index] ?? '';
    const conversation = '([A-Za-z0-9._-]+)';
    const turnsOf = (value: string): JsonObject[] => manager.turns(value).map(publicTurn);
    return [
      ['GET', /^\/api\/status$/, async () => ({
        device: this.config.device, authenticated: true, no_auth: await readText(this.config.auth?.noAuthFile) === '1',
        conversations: manager.listConversations(),
      })],
      ['GET', /^\/api\/state$/, async (_match, request, url) => {
        const since = Number(url.searchParams.get('since') ?? 0);
        const wait = Math.min(MAX_POLL_MS, Math.max(0, Number(url.searchParams.get('wait') ?? 0) * 1_000 || 0));
        if (wait > 0 && since === manager.version) {
          const gone = new AbortController();
          request.once('close', () => { gone.abort(); });
          await manager.waitForActivity(since, wait, gone.signal).catch(() => undefined);
          if (gone.signal.aborted) return undefined;
        }
        // Read the version first: a change while this is assembled is then reported by the next request.
        const version = manager.version;
        const selected = url.searchParams.get('conversation');
        const known = selected !== null && manager.conversationConfig(selected) !== undefined;
        return {
          version,
          presence: await manager.presence(),
          conversations: manager.listConversations(),
          ...(known ? {
            conversation_id: selected,
            messages: manager.messages(selected, Number(url.searchParams.get('limit') ?? 200)).map(publicMessage),
            turns: turnsOf(selected),
            notice: manager.notice(selected) ?? null,
            approvals: manager.pendingApprovals(selected).map(({ askedAt, ...item }) => ({ ...item, asked_at: askedAt })),
          } : {}),
        };
      }],
      ['GET', /^\/api\/conversations$/, async () => ({ conversations: manager.listConversations() })],
      ['POST', /^\/api\/conversations$/, async (_match, request) => {
        const body = await this.body(request);
        if (body.cwd !== undefined && (typeof body.cwd !== 'string' || !isAbsolute(body.cwd))) throw new RequestError(400, 'cwd must be absolute');
        const created = await manager.createConversation({
          title: typeof body.title === 'string' ? body.title : '', quiet: body.quiet === true, ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
        });
        return { conversation: manager.listConversations().find(item => item.id === created.id) };
      }],
      ['DELETE', new RegExp(`^/api/conversations/${conversation}$`), async match => {
        await manager.deleteConversation(id(match));
        return {};
      }],
      ['GET', new RegExp(`^/api/conversations/${conversation}/messages$`), async (match, _request, url) => ({
        messages: manager.messages(id(match), Number(url.searchParams.get('limit') ?? 200)).map(publicMessage),
        turns: turnsOf(id(match)),
      })],
      ['POST', new RegExp(`^/api/conversations/${conversation}/messages$`), async (match, request) => {
        const body = await this.body(request, MAX_DOCUMENT_BODY);
        const [input, document] = [humanInput(body), documentOf(body)];
        return { message: publicMessage(document === undefined ? manager.sendHuman(id(match), input) : await manager.sendDocument(id(match), input, document.name, document.data)) };
      }],
      ['POST', new RegExp(`^/api/conversations/${conversation}/interrupt$`), async (match, request) => {
        const { device } = await this.body(request);
        await manager.interrupt(id(match), device === undefined ? undefined : this.deviceFrom(device));
        return {};
      }],
      ['POST', new RegExp(`^/api/conversations/${conversation}/retry$`), async (match, request) => {
        const body = await this.body(request);
        if (typeof body.message_id !== 'string') throw new RequestError(400, 'message_id is required');
        return { turn: publicTurn(manager.retry(id(match), body.message_id, this.deviceFrom(body.device))) };
      }],
      ['POST', new RegExp(`^/api/conversations/${conversation}/approvals/${conversation}$`), async (match, request) => {
        const { allow, proof } = await this.body(request);
        if (typeof allow !== 'boolean') throw new RequestError(400, 'allow must be true or false');
        await manager.answerApproval(id(match), id(match, 2), allow, proof);
        return {};
      }],
      ['POST', /^\/api\/laptop\/wake$/, async () => { manager.wakeLaptop(); return {}; }],
      ['POST', /^\/api\/laptop\/release$/, async () => { await manager.releaseLaptop(); return {}; }],
      ['POST', /^\/api\/commands$/, async (_match, request) => {
        const body = await this.body(request);
        if (typeof body.conversation_id !== 'string') throw new RequestError(400, 'conversation_id is required');
        return { message: publicMessage(manager.createCommand(body.conversation_id, commandInput(body))) };
      }],
      ['POST', new RegExp(`^/api/approvals/${conversation}/(approve|deny)$`), async (match, request) => {
        const body = await this.body(request);
        if (typeof body.conversation_id !== 'string') throw new RequestError(400, 'conversation_id is required');
        return {
          message: publicMessage(id(match, 2) === 'approve'
            ? await manager.approveCommand(body.conversation_id, id(match))
            : manager.denyCommand(body.conversation_id, id(match))),
        };
      }],
      ['GET', new RegExp(`^/api/media/${conversation}$`), async (match, _request, _url, response) => {
        const message = manager.messageById(id(match));
        if (message?.dataBase64 === undefined || message.mime === undefined) throw new RequestError(404, 'media not found');
        const data = Buffer.from(message.dataBase64, 'base64');
        // Only ever rendered as media: a stored file must not become a page on this origin.
        const safe = /^(image|audio)\/[a-z0-9.+-]+$/i.test(message.mime) && !/svg/i.test(message.mime);
        response.writeHead(200, {
          'Content-Type': safe ? message.mime : 'application/octet-stream',
          'Content-Length': data.length,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(data);
        return undefined;
      }],
      ['GET', new RegExp(`^/api/files/${conversation}/(\\d{1,3})$`), async (match, _request, url, response) => {
        const file = await manager.attachment(id(match), Number(match[2]));
        const download = url.searchParams.get('download') === '1';
        const name = encodeURIComponent(basename(file.name)).replaceAll(/['()*]/g, character => `%${character.charCodeAt(0).toString(16)}`);
        // Pages always read text as UTF-8.
        const text = !download && file.mime.endsWith('utf-16le') ? Buffer.from(await readFile(file.path, 'utf16le')) : undefined;
        response.writeHead(200, {
          'Content-Type': text === undefined ? file.mime : 'text/plain; charset=utf-8',
          'Content-Length': text?.length ?? file.size,
          'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${name}`,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          // Browsers do not show a PDF from a sandboxed response; it cannot reach this origin anyway.
          ...(file.type === 'pdf' ? {} : { 'Content-Security-Policy': "sandbox; default-src 'none'" }),
        });
        if (text === undefined) await pipeline(readFileStream(file.path), response);
        else response.end(text);
        return undefined;
      }],
    ];
  }

  private peerRoutes(): Array<readonly [string, RegExp, Handler]> {
    const { manager } = this;
    if (this.config.device !== 'laptop') return [];
    return [
      ['POST', /^\/v1\/sync$/, async (_match, request) => ({ ...await manager.syncForPeer(syncInput(await this.body(request))) })],
      ['POST', /^\/v1\/turns$/, async (_match, request) => {
        const body = await this.body(request);
        if (!isTurnDelivery(body)) throw new RequestError(400, 'invalid turn delivery');
        return { turn: await manager.acceptTurn(body) };
      }],
      ['POST', /^\/v1\/approvals$/, async (_match, request) => {
        const body = await this.body(request);
        if (typeof body.conversation_id !== 'string' || typeof body.id !== 'string' || typeof body.allow !== 'boolean') throw new RequestError(400, 'conversation_id, id and allow are required');
        await manager.answerApproval(body.conversation_id, body.id, body.allow, body.proof);
        return {};
      }],
      ['POST', /^\/v1\/interrupt$/, async (_match, request) => {
        const body = await this.body(request);
        if (typeof body.conversation_id !== 'string') throw new RequestError(400, 'conversation_id is required');
        await manager.interrupt(body.conversation_id);
        return {};
      }],
      ['PUT', /^\/v1\/files$/, async (_match, request, url) => {
        await manager.receiveFile(url.searchParams.get('conversation') ?? '', url.searchParams.get('name') ?? '', request, url.searchParams.get('instead') ?? undefined);
        return {};
      }],
      ['GET', /^\/v1\/files$/, async (_match, _request, url) => ({ files: await listFiles(this.absolute(url)) })],
      ['GET', /^\/v1\/file$/, async (_match, _request, url, response) => {
        const [file, ...others] = await listFiles(this.absolute(url));
        if (file === undefined || others.length > 0) throw new RequestError(400, 'not a single file');
        response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': file.size });
        await pipeline(readFileStream(file.path), response);
        return undefined;
      }],
      ['POST', /^\/v1\/context$/, async (_match, request) => {
        const { conversation_id: id, messages } = await this.body(request);
        if (typeof id !== 'string' || !Array.isArray(messages) || !messages.every(isWireMessage)) throw new RequestError(400, 'invalid context');
        await manager.inform(id, messages);
        return {};
      }],
      ['POST', /^\/v1\/forget$/, async (_match, request) => {
        const body = await this.body(request);
        if (typeof body.conversation_id !== 'string') throw new RequestError(400, 'conversation_id is required');
        await manager.forgetConversation(body.conversation_id);
        return {};
      }],
      ['POST', /^\/v1\/prepare$/, async () => { manager.prepareModel(); return {}; }],
      ['POST', /^\/v1\/release$/, async () => { await manager.releaseModel(); return {}; }],
      ['POST', /^\/v1\/commands$/, async (_match, request) => {
        const body = await this.body(request);
        if (!isWireMessage(body) || body.kind !== 'command') throw new RequestError(400, 'invalid command');
        const { conversation_id, sender, command, text } = body;
        const details = commandInput({ command: command?.command, tier: command?.tier, shell: command?.shell, timeout: command?.timeout });
        if (command?.approval !== 'approved') throw new RequestError(400, 'command is not approved');
        const result = await manager.executeCommand({
          id: body.id, conversation_id, sender, kind: 'command', text,
          command: { command: details.command, tier: details.tier, shell: details.shell, timeout: details.timeout ?? 120, approval: 'approved' },
        });
        return { message: publicMessage(result) };
      }],
    ];
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = request.method ?? 'GET';
    this.requireOwnOrigin(request);
    if (path === '/api/health' || path === '/v1/health') {
      this.json(response, 200, { ok: true, protocol: PROTOCOL, device: this.config.device });
      return;
    }
    if (path === '/api/login' && method === 'POST') { await this.login(request, response); return; }
    if (path === '/api/logout' && method === 'POST') {
      response.setHeader('Set-Cookie', 'agent_ui=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      this.json(response, 200, { ok: true });
      return;
    }
    if (path === '/' || path === '/group') {
      response.writeHead(302, { Location: '/group/' }).end();
      return;
    }
    if (path.startsWith('/group/')) { await this.serveStatic(response, path); return; }
    // Safari looks for the site's picture here, whatever the page says.
    const icon = /^\/(apple-touch-icon|favicon)(?:-precomposed)?\.(png|ico)$/.exec(path);
    if (icon !== null) { await this.serveStatic(response, `/group/icons/${icon[1]}.${icon[2]}`); return; }
    if (!await this.authorized(request, path)) throw new RequestError(401, 'authentication required');
    for (const [routeMethod, pattern, handler] of this.routes) {
      const match = routeMethod === method ? pattern.exec(path) : null;
      if (match === null) continue;
      const result = await handler(match, request, url, response);
      if (result !== undefined) this.json(response, 200, { ok: true, ...result });
      return;
    }
    throw new RequestError(404, 'not found');
  }

  /**
   * Refuse requests a web page on another site could cause. The bridge can run
   * without a login, and a message to it reaches agents that can run commands.
   */
  private requireOwnOrigin(request: IncomingMessage): void {
    const host = header(request, 'host').toLowerCase();
    const name = host.replace(/:\d+$/, '');
    if (!LOOPBACK.has(name) && !(this.config.allowedHosts ?? []).some(item => item.toLowerCase() === host)) {
      throw new RequestError(403, 'unknown host');
    }
    const origin = header(request, 'origin');
    if (origin !== '' && !URL.canParse(origin)) throw new RequestError(403, 'cross-site request refused');
    if (origin !== '' && new URL(origin).host.toLowerCase() !== host) throw new RequestError(403, 'cross-site request refused');
    const site = header(request, 'sec-fetch-site');
    const navigation = header(request, 'sec-fetch-mode') === 'navigate' && request.method === 'GET';
    if (site !== '' && site !== 'same-origin' && site !== 'none' && !navigation) throw new RequestError(403, 'cross-site request refused');
  }

  private absolute(url: URL): string {
    const path = url.searchParams.get('path') ?? '';
    if (!isAbsolute(path)) throw new RequestError(400, 'path must be absolute');
    return path;
  }

  private deviceFrom(value: unknown): Device {
    if (value === 'laptop' || value === 'desktop') return value;
    throw new RequestError(400, 'device must be desktop or laptop');
  }

  private async authorized(request: IncomingMessage, path: string): Promise<boolean> {
    const auth = this.config.auth;
    if (auth === undefined) return true;
    const expected = await readText(auth.tokenFile);
    if (path.startsWith('/v1/')) return equalSecret(expected, header(request, 'x-agent-token'));
    if (await readText(auth.noAuthFile) === '1') return true;
    return equalSecret(expected, header(request, 'x-ui-token') || cookieToken(request));
  }

  private async login(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await this.body(request);
    const expected = await readText(this.config.auth?.tokenFile);
    if (!equalSecret(expected, typeof body.token === 'string' ? body.token : '')) throw new RequestError(401, 'invalid UI token');
    response.setHeader('Set-Cookie', `agent_ui=${expected}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`);
    this.json(response, 200, { ok: true });
  }

  private async body(request: IncomingMessage, limit = MAX_BODY): Promise<JsonObject> {
    if (!/^application\/json\b/i.test(header(request, 'content-type'))) throw new RequestError(415, 'send JSON');
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      size += buffer.length;
      if (size > limit) throw new RequestError(413, limit === MAX_BODY ? 'request body is too large' : TOO_LARGE);
      chunks.push(buffer);
    }
    let value: unknown;
    try {
      value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new RequestError(400, 'invalid JSON body');
    }
    if (!isRecord(value)) throw new RequestError(400, 'JSON body must be an object');
    return value;
  }

  private async serveStatic(response: ServerResponse, path: string): Promise<void> {
    const root = this.config.groupUiDir;
    if (root === undefined) throw new RequestError(404, 'not found');
    let relative: string;
    try {
      relative = decodeURIComponent(path.slice('/group/'.length)) || 'index.html';
    } catch {
      throw new RequestError(400, 'invalid path');
    }
    const base = resolve(root);
    const candidate = resolve(base, relative);
    if (!candidate.startsWith(`${base}${sep}`)) throw new RequestError(404, 'not found');
    const data = await readFile(candidate).catch(() => { throw new RequestError(404, 'not found'); });
    const extension = extname(candidate);
    response.writeHead(200, {
      'Content-Type': CONTENT_TYPES[extension] ?? 'application/octet-stream',
      'Content-Length': data.length,
      // Hashed assets never change; everything else must pick up a new deployment.
      'Cache-Control': relative.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      ...(extension === '.html' ? {
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'self'; worker-src 'self'; frame-ancestors 'none'",
      } : {}),
    });
    response.end(data);
  }

  private json(response: ServerResponse, status: number, value: unknown): void {
    if (response.headersSent || response.destroyed) return;
    const data = Buffer.from(JSON.stringify(value));
    response.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(data);
  }

  private sendError(response: ServerResponse, error: unknown): void {
    const status = error instanceof RequestError ? error.status : 500;
    this.json(response, status, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}
