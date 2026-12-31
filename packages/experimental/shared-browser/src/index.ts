/**
 * The agent's browser as a live tab in DSH, for people and agent at the same time.
 *
 * This half runs in the host: it lets a signed-in page open a WebSocket for one conversation and connects it with that
 * conversation's browser. The browser itself, and every rule about where it may go, belongs to the plugin that offers
 * the agent's browser tools and provides the service `agentBrowser`. `protocol.ts` describes the messages.
 */
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-session-projection'
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import { sharedBrowserProjection } from './projection.ts'
import { SHARED_BROWSER_PATH } from './protocol.ts'
import type { CopiedMessage, FileHead, HostMessage, PictureHead, ViewMessage } from './protocol.ts'

export type * from './protocol.ts'
export type * from './types.ts'
export { SHARED_BROWSER_PATH } from './protocol.ts'

/** One open view, as the browser sees it. */
export interface BrowserView {
  /** @param message - state, fields and everything else that is no picture. */
  send(message: HostMessage | CopiedMessage): void
  /** @param head - its number and size. @param jpeg - the picture. */
  picture(head: PictureHead, jpeg: Uint8Array): void
}

/** One conversation's browser for people. */
export interface LiveBrowser {
  /** @param view - told everything from now on. @returns ends it. */
  attach(view: BrowserView): () => void
  /** @param view - who has sent it. @param message - what a person did. */
  receive(view: BrowserView, message: ViewMessage): void
  /** @param head - which question of the page it answers. @param content - the whole file. */
  file(head: FileHead, content: Uint8Array): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The browsers that agents use, one for each conversation. */
    agentBrowser: { live(sessionId: string): Promise<LiveBrowser> }
  }
}

export const name = 'shared-browser'
export const inject = ['connection', 'webServer', 'agentBrowser']

const MAX_FILE_BYTES = 50 * 1024 * 1024, MAX_TEXT_BYTES = 128 * 1024, HEARTBEAT_MS = 15_000, MAX_VIEWS = 12

/**
 * One binary message: the length of a JSON head, the head, and the content.
 * @param head - what the content is.
 * @param content - a picture.
 * @returns the message.
 */
export function pack(head: object, content: Uint8Array): Buffer {
  const text = Buffer.from(JSON.stringify(head)), length = Buffer.allocUnsafe(4)
  length.writeUInt32BE(text.length)
  return Buffer.concat([length, text, content])
}

/**
 * The opposite of {@link pack}.
 * @param data - a binary message from a page.
 * @returns head and content, or nothing if it is not one.
 */
export function unpack(data: Buffer): { head: unknown; content: Buffer } | undefined {
  if (data.length < 6) return undefined
  const length = data.readUInt32BE(0)
  if (length < 2 || length > 4096 || data.length < 4 + length) return undefined
  try { return { head: JSON.parse(data.toString('utf8', 4, 4 + length)) as unknown, content: data.subarray(4 + length) } } catch { return undefined }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Connect one socket with one browser until the socket ends. */
export async function connect(socket: WebSocket, browser: Promise<LiveBrowser>): Promise<void> {
  const early: Array<[RawData, boolean]> = []
  let take = (data: RawData, binary: boolean): void => { if (early.length < 50) early.push([data, binary]) }
  socket.on('message', (data, binary) => { take(data, binary) })
  const live = await browser
  if (socket.readyState !== socket.OPEN) return
  const view: BrowserView = {
    send: (message) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message)) },
    picture: (head, jpeg) => { if (socket.readyState === socket.OPEN) socket.send(pack(head, jpeg)) },
  }
  const leave = live.attach(view)
  socket.once('close', leave)
  take = (data, binary) => {
    const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)
    if (binary) {
      const file = unpack(bytes)
      if (file !== undefined && isObject(file.head) && typeof file.head['id'] === 'string') live.file(file.head as unknown as FileHead, file.content)
      return
    }
    if (bytes.length > MAX_TEXT_BYTES) return
    let message: unknown
    try { message = JSON.parse(bytes.toString('utf8')) } catch { return }
    if (isObject(message) && typeof message['type'] === 'string') live.receive(view, message as unknown as ViewMessage)
  }
  // Whatever a message holds: it may fail, but an error here would end the whole host.
  const strict = take
  take = (data, binary) => { try { strict(data, binary) } catch { socket.close(1007, 'Not understood') } }
  for (const [data, binary] of early.splice(0)) take(data, binary)
}

/**
 * Offer the route while the web server, the sign-in and the agents' browser are there.
 * @param ctx - the host's context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => {
    const server = new WebSocketServer({ noServer: true, maxPayload: MAX_FILE_BYTES, perMessageDeflate: false })
    const alive = new WeakSet<WebSocket>()
    // A phone that has lost its connection does not say so.
    const heartbeat = setInterval(() => {
      for (const socket of server.clients) if (alive.delete(socket)) socket.ping(); else socket.terminate()
    }, HEARTBEAT_MS)
    const release = ctx.webServer.registerUpgrade({
      path: SHARED_BROWSER_PATH,
      handler: (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        const refuse = (status: string): void => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`) }
        // The same sign-in as for the rest of DSH.
        const admission = ctx.connection.admit(request)
        if ('rejection' in admission) { refuse(admission.rejection === 401 ? '401 Unauthorized' : '403 Forbidden'); return }
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- only owners exist today; whoever comes later stays out
        if (admission.peer.principal.kind !== 'owner') { refuse('403 Forbidden'); return }
        const session = new URL(request.url ?? '/', 'http://host').searchParams.get('session') ?? ''
        if (!/^[\w-]{1,128}$/u.test(session)) { refuse('400 Bad Request'); return }
        if (server.clients.size >= MAX_VIEWS) { refuse('503 Service Unavailable'); return }
        server.handleUpgrade(request, socket, head, (opened) => {
          alive.add(opened)
          opened.on('pong', () => { alive.add(opened) })
          opened.on('error', () => { opened.terminate() })
          connect(opened, ctx.agentBrowser.live(session)).catch((error: unknown) => {
            ctx.logger.warn(`shared browser: ${String(error)}`)
            opened.close(1011, 'The browser is not available')
          })
        })
      },
    })
    return () => {
      release()
      clearInterval(heartbeat)
      for (const socket of server.clients) socket.terminate()
      server.close()
    }
  }, 'shared-browser: route')
  // Without it, a page knows about a browser only while it is open.
  ctx.inject(['sessionProjections'], async (scope) => { await scope.sessionProjections.register(sharedBrowserProjection) })
}
