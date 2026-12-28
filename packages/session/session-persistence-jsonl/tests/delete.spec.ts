/**
 * Storage deletion behavior: the session directory goes (current and
 * historical generations included), the in-process writer is closed before
 * the removal, a foreign lock holder keeps the artifact, and unknown ids
 * report not-found. A second backend instance over the same root stands in
 * for a second process: kernel lock exclusion is the same either way.
 */
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import {
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  SessionPersistenceNotFoundError,
  type SessionPersistence,
} from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '../src/index.ts'
import { sessionDir } from '../src/format.ts'

const dirs: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function meta(id: string, cwd = '/work'): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id: SessionId(id), createdAt: 1_000, cwd, isSeeded: false }
}

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-delete-'))
  dirs.push(root)
  return root
}

async function mount(root: string): Promise<SessionPersistence> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  return ctx.sessionPersistence
}

const EVENTS = [
  { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
  { type: 'turn/end', seq: SessionSeq(1), time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
] as const

const FOLLOWUP = [
  { type: 'turn/start', seq: SessionSeq(2), time: 3, data: { turn: 2 } },
] as const

describe('session storage deletion', () => {
  it('removes the session directory and its listing visibility', async () => {
    const root = await freshRoot()
    const backend = await mount(root)
    const writer = await backend.create(meta('gone'))
    await writer.append([...EVENTS])
    await writer.close()
    const dir = sessionDir(root, '/work', SessionId('gone'))
    expect(existsSync(dir)).toBe(true)

    await backend.delete(SessionId('gone'))

    expect(existsSync(dir)).toBe(false)
    expect(await backend.stat(SessionId('gone'))).toBeUndefined()
    expect((await backend.list()).map(snapshot => snapshot.header.id)).not.toContain(SessionId('gone'))
  })

  it('closes this process\'s writer, whose buffered events drain durably before the removal', async () => {
    const root = await freshRoot()
    const backend = await mount(root)
    const writer = await backend.create(meta('live-writer'))
    await writer.append([...EVENTS])

    // The writer is still held: its drain flushes the remaining buffer, the
    // lock is released, and the artifact directory goes.
    await backend.delete(SessionId('live-writer'))

    await expect(writer.append([...FOLLOWUP])).rejects.toBeInstanceOf(SessionHandleClosedError)
    expect(existsSync(sessionDir(root, '/work', SessionId('live-writer')))).toBe(false)
  })

  it('refuses while a foreign holder keeps the write lock, and admits after its close', async () => {
    const root = await freshRoot()
    const first = await mount(root)
    const second = await mount(root)
    const holder = await first.create(meta('foreign'))
    await holder.append([...EVENTS])

    // The other instance keeps the kernel lock: the directory cannot go
    // while its writer lives.
    await expect(second.delete(SessionId('foreign'))).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    expect(existsSync(sessionDir(root, '/work', SessionId('foreign')))).toBe(true)

    await holder.close()
    await second.delete(SessionId('foreign'))
    expect(existsSync(sessionDir(root, '/work', SessionId('foreign')))).toBe(false)
    expect(await second.stat(SessionId('foreign'))).toBeUndefined()
  })

  it('deletes a created-but-unmaterialized session without touching disk', async () => {
    const root = await freshRoot()
    const backend = await mount(root)
    await backend.create(meta('pending'))

    await backend.delete(SessionId('pending'))

    expect(await backend.stat(SessionId('pending'))).toBeUndefined()
    expect(await backend.list()).toEqual([])
    // The writer never materialized, so nothing reached the root.
    expect(existsSync(sessionDir(root, '/work', SessionId('pending')))).toBe(false)
  })

  it('reports not-found for an unknown id', async () => {
    const backend = await mount(await freshRoot())
    await expect(backend.delete(SessionId('unknown'))).rejects.toBeInstanceOf(SessionPersistenceNotFoundError)
  })
})
