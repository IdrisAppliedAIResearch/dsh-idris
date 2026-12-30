/**
 * Session deletion: the quiet path removes the stored log and drops the
 * registry bookkeeping, a busy Session is refused with its reported activity
 * unless `stopActivity` stops it first, an unknown id is not-found, and a
 * foreign write holder maps to the busy refusal. The second half runs real
 * Agents over real storage: a Session that is open here is closed first.
 */
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionActivity } from '@deepseek-ai/dsh-workspace/types'
import { SessionPersistenceRevision, SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import { createSessionTestController, installSessionReadTestServices } from './test-remote.ts'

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
    open: () => Promise.resolve({ close: () => Promise.resolve() }),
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

const hosts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(hosts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** A Host with the production Agent loop, JSONL storage, and Session Controller. */
async function host(script: ConstructorParameters<typeof MockAdapter>[0] = []) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-delete-'))
  roots.push(root)
  const ctx = new Context()
  hosts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'logs'), compression: 'none' })
  await mountAgentLoopTestHarness(ctx)
  ctx.llm.registerAdapter(['mock'], new MockAdapter(script))
  ctx.provide('workspaceRegistry', {
    get: () => undefined, list: () => [], archivedSessionIds: [],
    unarchiveSession: async () => {}, unpinSession: async () => {},
  } as never)
  const controller = createSessionTestController(ctx, {
    defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }), cwd: root,
  })
  const removed: SessionId[] = []
  ctx.on('api-session/removed', (sessionId: SessionId) => { removed.push(sessionId) })
  const open = async (): Promise<Agent> => {
    const { sessionId } = await controller.create({ cwd: join(root, 'work') })
    return ctx.agents.get(sessionId)!
  }
  return { ctx, root, controller, removed, open }
}

async function say(agent: Agent, text: string): Promise<void> {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await agent.whenIdle()
}

/** A second Host over the same storage; the kernel lock excludes it as it excludes a second process. */
async function otherProcess(root: string): Promise<Context> {
  const ctx = new Context()
  hosts.push(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'logs'), compression: 'none' })
  return ctx
}

/** Everything stored for one Session. */
async function folderOf(root: string, id: SessionId): Promise<string[]> {
  const names = await readdir(join(root, 'logs'), { recursive: true }).catch(() => [])
  return names.filter(name => name.includes(id))
}

describe('sessions.delete of an open Session', () => {
  it('closes the idle Agent with its last state on disk, then deletes and announces it once', async () => {
    const { ctx, root, controller, removed, open } = await host([textResponse('reply')])
    const agent = await open()
    await say(agent, 'hello')
    const last = agent.session.snapshotEvents().at(-1)!
    let stored: unknown
    const remove = ctx.sessionPersistence.delete.bind(ctx.sessionPersistence)
    vi.spyOn(ctx.sessionPersistence, 'delete').mockImplementation(async (id) => {
      await using reader = await ctx.sessionPersistence.open(id, 'read')
      stored = (await reader.read()).events.at(-1)
      expect(ctx.agents.get(id)).toBeUndefined()
      await remove(id)
    })

    await expect(controller.delete({ sessionId: agent.id })).resolves.toEqual({ deleted: true })

    expect(stored).toMatchObject({ type: last.type, seq: last.seq })
    expect(ctx.agents.get(agent.id)).toBeUndefined()
    expect(ctx.sessions.get(agent.id)).toBeUndefined()
    expect(await ctx.sessionPersistence.stat(agent.id)).toBeUndefined()
    expect(await folderOf(root, agent.id)).toEqual([])
    expect(removed).toEqual([agent.id])
  })

  it('works over storage that refuses while a writer is open in this process', async () => {
    const { ctx, controller, open } = await host([textResponse('reply')])
    const agent = await open()
    await say(agent, 'hello')
    const remove = ctx.sessionPersistence.delete.bind(ctx.sessionPersistence)
    vi.spyOn(ctx.sessionPersistence, 'delete').mockImplementation(async (id) => {
      await (await ctx.sessionPersistence.open(id, 'write')).close()
      await remove(id)
    })

    await expect(controller.delete({ sessionId: agent.id })).resolves.toEqual({ deleted: true })
  })

  it('deletes a Session opened again from storage, one never used, and a fork', async () => {
    const { ctx, root, controller, removed, open } = await host([textResponse('reply')])
    const used = await open()
    await say(used, 'hello')
    const fork = await controller.fork({ sessionId: used.id })
    const unused = await open()
    // Written by an earlier run of this Host, opened by the resume path.
    const cold = await otherProcess(root)
    await (await cold.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION, id: SessionId('earlier'), createdAt: 1, cwd: root, isSeeded: false,
    })).flush()
    await cold.fiber.dispose()
    expect(await controller.resolveAgent(SessionId('earlier'))).toHaveProperty('agent')

    const ids = [used.id, fork.sessionId, unused.id, SessionId('earlier')]
    for (const sessionId of ids) await expect(controller.delete({ sessionId })).resolves.toEqual({ deleted: true })

    expect(removed).toEqual(ids)
    expect(ctx.agents.list()).toEqual([])
    for (const id of ids) expect(await folderOf(root, id)).toEqual([])
  })

  it('refuses while a turn runs and leaves the turn alone, unless it is asked to stop it', async () => {
    const { ctx, controller, removed, open } = await host(['hang'])
    const agent = await open()
    void say(agent, 'hello')
    await vi.waitFor(() => { expect(agent.status).toBe('running') })

    await expect(controller.delete({ sessionId: agent.id })).rejects.toMatchObject({
      code: 'session/delete-busy', details: { activity: [{ kind: 'turn' }] },
    })
    expect(ctx.agents.get(agent.id)).toBe(agent)
    expect(agent.status).toBe('running')
    expect(removed).toEqual([])

    await expect(controller.delete({ sessionId: agent.id, stopActivity: true })).resolves.toEqual({ deleted: true })
    expect(agent.status).toBe('idle')
    expect(await ctx.sessionPersistence.stat(agent.id)).toBeUndefined()
    expect(removed).toEqual([agent.id])
  })

  it('refuses a turn that starts after the question for running work was answered', async () => {
    const { ctx, controller, open } = await host(['hang'])
    const agent = await open()
    ctx.on('workspace/session-activity', async (_request, next) => {
      const activity = await next()
      void say(agent, 'just in time')
      await vi.waitFor(() => { expect(agent.status).toBe('running') })
      return activity
    }, { prepend: true })

    await expect(controller.delete({ sessionId: agent.id })).rejects.toMatchObject({
      code: 'session/delete-busy', details: { activity: [{ kind: 'turn' }] },
    })
    expect(ctx.agents.get(agent.id)).toBe(agent)
    expect(agent.status).toBe('running')
  })

  it('keeps nothing open after many Sessions were opened and deleted', async () => {
    const { ctx, root, controller, open } = await host()
    const agents = await Promise.all(Array.from({ length: 30 }, () => open()))
    await Promise.all(agents.map(agent => controller.delete({ sessionId: agent.id })))

    expect(ctx.agents.list()).toEqual([])
    expect(ctx.sessions.list()).toEqual([])
    expect(await ctx.sessionPersistence.list()).toEqual([])
    // Every write lock is free again, also for another process.
    const other = await otherProcess(root)
    for (const { session } of agents) await (await other.sessionPersistence.create(session.header)).flush()
  })

  it('refuses a Session that is open in another process, before anything is removed', async () => {
    const { ctx, root, controller, removed } = await host()
    const sessionId = SessionId('elsewhere')
    const other = await otherProcess(root)
    const holder = await other.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1, cwd: root, isSeeded: false,
    })
    await holder.flush()
    const before = await folderOf(root, sessionId)
    const remove = vi.spyOn(ctx.sessionPersistence, 'delete')

    await expect(controller.delete({ sessionId })).rejects.toMatchObject({
      code: 'session/delete-busy', details: { activity: [] },
    })
    // The storage's own check is not relied on: it is not even asked.
    expect(remove).not.toHaveBeenCalled()
    expect(await folderOf(root, sessionId)).toEqual(before)
    expect(removed).toEqual([])

    await holder.close()
    await expect(controller.delete({ sessionId })).resolves.toEqual({ deleted: true })
  })

  it('refuses a Session whose Agent another part of this process opened', async () => {
    const { ctx, root, controller } = await host([textResponse('reply')])
    const { agent } = await ctx.agents.create({
      sessionId: SessionId('not-ours'), meta: { cwd: root }, agentOptions: { provider: 'mock', model: 'mock' },
    })

    await expect(controller.delete({ sessionId: agent.id })).rejects.toMatchObject({
      code: 'session/delete-busy', message: expect.stringContaining('another part of this DSH') as string,
    })
    await say(agent, 'still here')
    expect(agent.session.snapshotEvents().at(-1)?.type).toBe('turn/end')
  })

  it('opens the Session again when the deletion fails, without announcing a removal', async () => {
    const { ctx, root, controller, removed, open } = await host([textResponse('one'), textResponse('two')])
    const agent = await open()
    await say(agent, 'first')
    const remove = vi.spyOn(ctx.sessionPersistence, 'delete').mockRejectedValueOnce(new Error('EBUSY: file in use'))

    await expect(controller.delete({ sessionId: agent.id }))
      .rejects.toMatchObject({ code: 'gateway/internal', message: expect.stringContaining('EBUSY') as string })

    expect(remove).toHaveBeenCalledOnce()
    // An open page drops the Session for good on this event, so it must not see one.
    expect(removed).toEqual([])
    const again = ctx.agents.get(agent.id)!
    expect(again).not.toBe(agent)
    await say(again, 'second')
    expect(JSON.stringify(again.session.deriveMessages())).toMatch(/first.*one.*second.*two/)

    await expect(controller.delete({ sessionId: agent.id })).resolves.toEqual({ deleted: true })
    expect(removed).toEqual([agent.id])
    expect(await folderOf(root, agent.id)).toEqual([])
  })

  it('lets a page that opens the Session meanwhile wait, and then says that it is gone', async () => {
    const { ctx, controller, open } = await host([textResponse('reply')])
    const agent = await open()
    await say(agent, 'hello')
    const remove = ctx.sessionPersistence.delete.bind(ctx.sessionPersistence)
    let opening: ReturnType<typeof controller.resolveAgent> | undefined
    vi.spyOn(ctx.sessionPersistence, 'delete').mockImplementation(async (id) => {
      opening = controller.resolveAgent(id)
      await new Promise(done => setTimeout(done, 20))
      expect(ctx.agents.get(id)).toBeUndefined()
      await remove(id)
    })

    await expect(controller.delete({ sessionId: agent.id })).resolves.toEqual({ deleted: true })
    await expect(opening).resolves.toMatchObject({ error: { code: 'session/not-found' } })
    expect(ctx.agents.list()).toEqual([])
  })
})
