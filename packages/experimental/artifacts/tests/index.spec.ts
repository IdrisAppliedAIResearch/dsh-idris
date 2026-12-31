import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { Session, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import { apply } from '../src/index.ts'

type Listener = (...args: readonly unknown[]) => unknown
let folder = ''
let warn = vi.fn()
const heard = new Map<string, Listener>()
const sessions = new Map<string, Session>()

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'artifacts-'))
  heard.clear()
  sessions.clear()
  warn = vi.fn()
  await apply({
    sessions: { get: (id: string) => sessions.get(id) },
    sessionProjections: { register: () => Promise.resolve() },
    logger: { warn },
    on: (name: string, listener: Listener) => { heard.set(name, listener) },
  } as unknown as Context)
})
afterEach(async () => { await rm(folder, { recursive: true, force: true }) })

const open = (id: string, parentSession?: string): Session => {
  const header: object = { version: 4, id, cwd: folder, createdAt: 1, isSeeded: false, ...parentSession === undefined ? {} : { parentSession, origin: 'subagent' } }
  const session = Session.create(id as SessionId, undefined, header as SessionHeader)
  sessions.set(id, session)
  return session
}
const tell = (session: Session, type: string, data: unknown): void => {
  heard.get('session/event')?.(session, { type, time: Date.now(), data })
}
const stopping = async (session: Session): Promise<void> => { await heard.get('agent/turn-stopping')?.({ agent: { session } }) }
const pause = (): Promise<void> => new Promise((done) => { setTimeout(done, 90) })
const make = async (session: Session, name: string, tool = 'bash'): Promise<void> => {
  tell(session, 'tool/call', { callId: 'c', name: tool, arguments: JSON.stringify(tool === 'write' ? { file_path: name } : { command: 'python make.py' }) })
  await writeFile(join(folder, name), 'x')
  await pause()
  tell(session, 'tool/result', { message: { source: { callId: 'c' }, content: [{ type: 'text', text: `saved ${name}` }] } })
  await pause()
}
const noted = (session: Session): readonly unknown[] => session.snapshotEvents()
  .filter(event => (event.type as string) === 'plugin:artifacts/made')
  .map((event) => {
    const { turn, files } = event.data as { turn: number; files: readonly { path: string }[] }
    return [turn, ...files.map(file => basename(file.path))]
  })

it('writes down what a program has made before the turn ends, and only that', async () => {
  const chat = open('chat')
  tell(chat, 'turn/start', { turn: 3 })
  await make(chat, 'plan.pdf')
  await make(chat, 'notes.md', 'write')
  await stopping(chat)
  expect(noted(chat)).toEqual([[3, 'plan.pdf']])
})

it('passes on what subagents make, to the conversation that people see, once', async () => {
  const [chat, helper, second] = [open('chat'), open('helper', 'chat'), open('second', 'helper')]
  tell(chat, 'turn/start', { turn: 7 })
  for (const one of [helper, second]) tell(one, 'turn/start', { turn: 1 })
  await make(helper, 'list.md', 'write')
  await make(second, 'kite.png')
  await stopping(helper)
  await stopping(second)
  expect(noted(chat)).toEqual([[7, 'list.md'], [7, 'kite.png']])
  tell(chat, 'tool/call', { callId: 'x', name: 'bash', arguments: '{"command":"dir"}' })
  tell(chat, 'tool/result', { message: { source: { callId: 'x' }, content: [{ type: 'text', text: 'list.md kite.png' }] } })
  await stopping(chat)
  expect(noted(chat)).toHaveLength(2)
})

it('finds things after a turn that was stopped, and survives a conversation that is gone', async () => {
  const [chat, helper] = [open('chat'), open('helper', 'nobody')]
  tell(chat, 'turn/start', { turn: 1 })
  await make(chat, 'half.pdf')
  tell(chat, 'turn/end', { turn: 1 })
  await vi.waitFor(() => { expect(noted(chat)).toEqual([[1, 'half.pdf']]) })
  tell(helper, 'turn/start', { turn: 1 })
  await make(helper, 'lost.pdf')
  heard.get('session/disposed')?.(chat)
  await stopping(helper)
  await stopping(chat)
  expect(warn).not.toHaveBeenCalled()
})
