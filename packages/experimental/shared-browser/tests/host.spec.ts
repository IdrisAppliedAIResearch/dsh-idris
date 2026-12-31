/** The PC's side of the connection: who gets in, and what broken messages do. */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import WebSocket from 'ws'
import { apply, pack, unpack } from '../src/index.ts'

type Handler = (request: unknown, socket: unknown, head: Buffer) => void
interface Seen {
  view: { send: (message: object) => void; picture: (head: object, jpeg: Uint8Array) => void }
  messages: unknown[]
  files: unknown[]
  left: boolean
}

let server: Server
let admission: unknown
let stop: () => void
const browsers = new Map<string, Seen[]>()

beforeEach(async () => {
  admission = { peer: { principal: { kind: 'owner' } } }
  browsers.clear()
  let handler: Handler | undefined
  const live = (session: string) => ({
    attach: (view: Seen['view']) => {
      const seen: Seen = { view, messages: [], files: [], left: false }
      browsers.set(session, [...browsers.get(session) ?? [], seen])
      return () => { seen.left = true }
    },
    receive: (view: Seen['view'], message: { type: string; values?: string[] }) => {
      if (message.type === 'answer') message.values!.map(String)
      browsers.get(session)!.find(one => one.view === view)!.messages.push(message)
    },
    file: (head: object, content: Buffer) => { browsers.get(session)!.at(-1)!.files.push([head, content.length]) },
  })
  const context = {
    effect: (start: () => () => void) => { stop = start() },
    inject: vi.fn(),
    logger: { warn: vi.fn() },
    webServer: {
      registerUpgrade: (route: { path: string; handler: Handler }) => { handler = route.handler; return () => { handler = undefined } },
    },
    connection: { admit: () => admission },
    agentBrowser: { live: (session: string) => session === 'broken' ? Promise.reject(new Error('no browser')) : Promise.resolve(live(session)) },
  }
  apply(context as unknown as Context)
  server = createServer().on('upgrade', (request, socket, head) => { handler!(request, socket, head) }).listen(0, '127.0.0.1')
  await new Promise(done => server.once('listening', done))
})
afterEach(() => { stop(); server.close(); server.closeAllConnections() })

const open = (query: string) => new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/shared-browser${query}`)
const opened = async (query = '?session=one') => { const socket = open(query); await new Promise((done, failed) => { socket.once('open', done); socket.once('error', failed) }); await vi.waitFor(() => { expect(browsers.size).toBeGreaterThan(0) }); return socket }
const refused = (query: string) => new Promise((done) => { const socket = open(query); socket.once('unexpected-response', (_request, answer) => { done(answer.statusCode); socket.terminate() }); socket.once('error', () => { done('error') }); socket.once('open', () => { done('open'); socket.terminate() }) })

test('only the owner gets in, and only with a proper conversation', async () => {
  for (const no of ['', '?session=', '?session=../x', '?session=a%20b', `?session=${'a'.repeat(129)}`]) expect(await refused(no)).toBe(400)
  admission = { rejection: 401 }
  expect(await refused('?session=one')).toBe(401)
  admission = { rejection: 403 }
  expect(await refused('?session=one')).toBe(403)
  admission = { peer: { principal: { kind: 'guest' } } }
  expect(await refused('?session=one')).toBe(403)
  expect(browsers.size).toBe(0)
})

test('messages, pictures and files arrive, and leaving is noticed', async () => {
  const socket = await opened()
  const [seen] = browsers.get('one')!
  const got: Array<[Buffer, boolean]> = []
  socket.on('message', (data, binary) => { got.push([data as Buffer, binary]) })
  socket.send(JSON.stringify({ type: 'tap', x: 1, y: 2, count: 1 }))
  socket.send(pack({ id: 'q1', name: 'a.txt', mime: 'text/plain', last: true }, Buffer.from('hello')))
  await vi.waitFor(() => { expect(seen!.messages).toEqual([{ type: 'tap', x: 1, y: 2, count: 1 }]); expect(seen!.files).toEqual([[{ id: 'q1', name: 'a.txt', mime: 'text/plain', last: true }, 5]]) })
  seen!.view.send({ type: 'notice', text: 'hi' })
  seen!.view.picture({ sequence: 1 }, Buffer.from([1, 2, 3]))
  await vi.waitFor(() => { expect(got).toHaveLength(2) })
  expect(JSON.parse(got[0]![0].toString())).toEqual({ type: 'notice', text: 'hi' })
  expect(unpack(got[1]![0])).toEqual({ head: { sequence: 1 }, content: Buffer.from([1, 2, 3]) })
  socket.close()
  await vi.waitFor(() => { expect(seen!.left).toBe(true) })
})

test('broken messages end at most their own connection', async () => {
  const other = await opened('?session=two')
  const socket = await opened()
  const [seen] = browsers.get('one')!
  for (const odd of ['', 'x', '[]', 'null', '7', '{"type":7}', '{"a":1}', JSON.stringify({ type: 'text', text: 'a'.repeat(200_000) })]) socket.send(odd)
  for (const odd of [Buffer.alloc(0), Buffer.from([0]), Buffer.from([0, 0, 0, 0, 1, 2]), Buffer.from([255, 255, 255, 255, 1, 2, 3]), pack([], Buffer.alloc(2)), Buffer.concat([Buffer.from([0, 0, 0, 3]), Buffer.from('{{{')])]) socket.send(odd)
  socket.send('{"type":"continue"}')
  await vi.waitFor(() => { expect(seen!.messages).toEqual([{ type: 'continue' }]) })
  expect(seen!.files).toEqual([])
  const code = new Promise(done => socket.once('close', done))
  socket.send('{"type":"answer","id":"q1","accept":true}')
  expect(await code).toBe(1007)
  other.send('{"type":"continue"}')
  await vi.waitFor(() => { expect(browsers.get('two')![0]!.messages).toHaveLength(1) })
  other.close()
})

test('a browser that does not start closes the connection, and too many views are turned away', async () => {
  const socket = open('?session=broken')
  expect(await new Promise(done => socket.once('close', done))).toBe(1011)
  const many = await Promise.all(Array.from({ length: 12 }, () => opened('?session=one')))
  expect(await refused('?session=one')).toBe(503)
  for (const one of many) one.close()
})
