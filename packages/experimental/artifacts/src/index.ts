/**
 * Everything that a conversation has made, in one place.
 *
 * This half runs in the host. It folds the whole log into the projection `artifacts`, so that a page knows about files
 * from long ago as well. What programs and subagents have made is not in the log of the conversation: it is looked up
 * on the disk and written down as a plugin record, which every reader without this plugin skips.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { appendPluginRecord, type Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import { Programs, type Found } from './programs.ts'
import { MADE, artifactsProjection } from './projection.ts'

export type * from './types.ts'

export const name = 'artifacts'
export const inject = ['sessions', 'sessionProjections']

/** The end of a turn does not wait longer than this for the disk. What is found later is written down later. */
const PATIENCE_MS = 2000

/**
 * Follow every conversation.
 * @param ctx - the host's context.
 */
export async function apply(ctx: Context): Promise<void> {
  await ctx.sessionProjections.register(artifactsProjection)
  const watched = new Map<Session, { readonly programs: Programs; readonly passed: Found[] }>()

  /** The conversation that people see. A subagent works for it, perhaps through another subagent. */
  const topOf = (session: Session): Session | undefined => {
    let top: Session | undefined = session
    while (top?.header.origin === 'subagent') top = top.header.parentSession === undefined ? undefined : ctx.sessions.get(top.header.parentSession)
    return top
  }
  const write = (session: Session, turn: number, files: readonly Found[]): void => {
    try {
      appendPluginRecord(session, MADE, { turn, files })
    } catch (error) {
      ctx.logger.warn(`artifacts: ${files.length} files could not be written down: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const watch = (session: Session): { readonly programs: Programs; readonly passed: Found[] } => {
    const passed: Found[] = []
    const programs = new Programs(session.header.cwd, (turn, files, logged) => {
      if (!logged) write(session, turn, files)
      if (session.header.origin === 'subagent') passed.push(...files)
    })
    const mine = { programs, passed }
    watched.set(session, mine)
    return mine
  }
  const finish = async (session: Session): Promise<void> => {
    const mine = watched.get(session)
    if (mine === undefined) return
    await mine.programs.settle()
    const files = [...new Map(mine.passed.splice(0).map(file => [file.path, file])).values()]
    const top = files.length === 0 ? undefined : topOf(session)
    if (top === undefined || top === session) return
    const above = watched.get(top)?.programs
    above?.knows(files)
    write(top, above?.turn ?? 0, files)
  }

  ctx.on('session/event', (session, event) => {
    const type: string = event.type
    const mine = watched.get(session) ?? (type === 'turn/start' ? watch(session) : undefined)
    mine?.programs.event(type, event.time, event.data)
    if (type === 'turn/end') void finish(session)
  })
  ctx.on('session/disposed', (session) => { watched.delete(session) })
  // Written down before the turn ends, the files are there when the page hears that the agent is done.
  ctx.on('agent/turn-stopping', async ({ agent }) => {
    let timer: NodeJS.Timeout | undefined
    await Promise.race([finish(agent.session), new Promise<void>((done) => { timer = setTimeout(done, PATIENCE_MS) })])
    clearTimeout(timer)
  })
}
