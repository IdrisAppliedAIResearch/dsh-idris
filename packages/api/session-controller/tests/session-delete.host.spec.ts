/**
 * Session deletion: the quiet path removes the stored log and drops the
 * registry bookkeeping, a busy Session is refused with its reported activity
 * unless `stopActivity` stops it first, an unknown id is not-found, and a
 * foreign write holder maps to the busy refusal.
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionActivity } from '@deepseek-ai/dsh-workspace/types'
import { SessionPersistenceRevision, SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import { installSessionReadTestServices } from './test-remote.ts'

/** One stored session the deletion command can find, stop, and remove. */
interface StoredDouble {
  readonly headers: Map<SessionId, SessionHeader>
  readonly removed: SessionId[]
  /** Failure the persistence `delete` reports, when set. */
  deleteFailure: unknown
}

function meta(id: string): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt: 1_000,
    cwd: '/proj',
    isSeeded: false,
  }
}

async function harness(id: string, opts: { deleteFailure?: unknown } = {}): Promise<{
  ctx: Context
  controller: SessionCommandController
  store: StoredDouble
  unarchive: () => Promise<void>
  unpin: () => Promise<void>
  removedEvents: SessionId[]
}> {
  const ctx = new Context()
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  installSessionReadTestServices(ctx)
  const store: StoredDouble = { headers: new Map([[SessionId(id), meta(id)]]), removed: [], deleteFailure: opts.deleteFailure }
  ctx.provide('sessionPersistence', {
    stat: (sessionId: SessionId) => Promise.resolve(
      store.headers.has(sessionId)
        ? {
          header: store.headers.get(sessionId)!,
          revision: SessionPersistenceRevision(`test:${String(sessionId)}:stat`),
        }
        : undefined,
    ),
    delete: (sessionId: SessionId) => Promise.resolve().then(() => {
      if (store.deleteFailure !== undefined) throw store.deleteFailure
      store.headers.delete(sessionId)
      store.removed.push(sessionId)
    }),
  } as never)
  const unarchive: () => Promise<void> = vi.fn(async () => {})
  const unpin: () => Promise<void> = vi.fn(async () => {})
  ctx.provide('workspaceRegistry', {
    get: () => undefined,
    list: () => [],
    archivedSessionIds: [],
    unarchiveSession: unarchive,
    unpinSession: unpin,
  } as never)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
    saveSelection: () => Promise.resolve(),
  } as never)
  const removedEvents: SessionId[] = []
  ctx.on('api-session/removed', (sessionId: SessionId) => { removedEvents.push(sessionId) })
  const agents = new ApiSessionAgentController(ctx)
  // Deletion never composes an Agent; the stub only satisfies the constructor.
  vi.spyOn(agents, 'composeAgent').mockImplementation(() => Promise.resolve({ setup: () => {} }))
  const controller = new SessionCommandController(ctx, agents, '/default')
  return { ctx, controller, store, unarchive, unpin, removedEvents }
}

describe('sessions.delete', () => {
  it('removes a quiet Session, drops the registry bookkeeping, and emits the removal', async () => {
    const { ctx, controller, store, unarchive, unpin, removedEvents } = await harness('quiet')
    const sessionId = SessionId('quiet')

    const result = await controller.delete({ sessionId })

    expect(result).toEqual({ deleted: true })
    expect(store.removed).toEqual([sessionId])
    expect(unarchive).toHaveBeenCalledWith(sessionId)
    expect(unpin).toHaveBeenCalledWith(sessionId)
    expect(removedEvents).toEqual([sessionId])
    await ctx.fiber.dispose()
  })

  it('reports not-found for an unknown Session', async () => {
    const { ctx, controller } = await harness('quiet')

    await expect(controller.delete({ sessionId: SessionId('unknown') }))
      .rejects.toMatchObject({ code: 'session/not-found' })
    await ctx.fiber.dispose()
  })

  it('refuses a busy Session as delete-busy, naming its reported work', async () => {
    const { ctx, controller, store } = await harness('busy')
    ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      const reported = String(sessionId) === 'busy' ? [{ kind: 'turn', items: [] }] satisfies SessionActivity[] : []
      return [...(await next()), ...reported]
    })

    let refusal: unknown
    try {
      await controller.delete({ sessionId: SessionId('busy') })
    } catch (reason: unknown) {
      refusal = reason
    }

    expect(refusal).toMatchObject({ code: 'session/delete-busy' })
    expect(store.removed).toEqual([])
    // The reported work rides the refusal details, so a client can render it.
    expect((refusal as { details?: { activity?: readonly unknown[] } }).details?.activity)
      .toEqual([{ kind: 'turn', items: [] }])
    await ctx.fiber.dispose()
  })

  it('stops the Session first when stopActivity asks, then deletes', async () => {
    const { ctx, controller, store } = await harness('stopping')
    const stops: SessionId[] = []
    ctx.on('workspace/session-stop', ({ sessionId }) => { stops.push(sessionId) })
    ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      const reported = String(sessionId) === 'stopping'
        ? [{ kind: 'job', items: [{ id: 'job-1', label: 'backup' }] }] satisfies SessionActivity[]
        : []
      return [...(await next()), ...reported]
    })

    const result = await controller.delete({ sessionId: SessionId('stopping'), stopActivity: true })

    expect(result).toEqual({ deleted: true })
    expect(stops).toEqual([SessionId('stopping')])
    expect(store.removed).toEqual([SessionId('stopping')])
    await ctx.fiber.dispose()
  })

  it('maps a foreign write holder onto the busy refusal', async () => {
    const { ctx, controller } = await harness('held', { deleteFailure: new SessionAlreadyOwnedError(SessionId('held')) })

    await expect(controller.delete({ sessionId: SessionId('held') }))
      .rejects.toMatchObject({ code: 'session/delete-busy' })
    await ctx.fiber.dispose()
  })
})
