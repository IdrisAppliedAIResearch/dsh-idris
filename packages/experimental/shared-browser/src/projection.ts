/** Folds the whole log of a conversation into what a page needs to know about its browser, without opening a connection for it. */
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import { BROWSER_TOOLS, websiteOf } from './log.ts'
import type { SharedBrowserView } from './types.ts'

const TOOLS: ReadonlySet<unknown> = new Set(BROWSER_TOOLS)

const viewSchema = z.object({ used: z.boolean(), waiting: z.boolean(), url: z.string().optional() })
const stateSchema = z.object({ calls: z.record(z.string(), z.string()), view: viewSchema })

/** What the fold remembers. The page gets the view only. */
export interface SharedBrowserState {
  /** The browser tools that have been called in this turn and have not answered yet, by the id of the call. */
  readonly calls: Readonly<Record<string, string>>
  readonly view: SharedBrowserView
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  /** Versions of DSH up to 0.2.1-rc.4 want to know the state as well. */
  interface SessionProjectionStateMap {
    sharedBrowser: SharedBrowserState
  }
}

/** The page of the open conversation gets this. Newer versions of DSH leave it out of the chat list. */
const wire = {
  summary: false,
  viewSchema: viewSchema as unknown as z.ZodType<SharedBrowserView>,
  view: (state: SharedBrowserState): SharedBrowserView => state.view,
}

/** The parts of an event that are read. Other plugins and older versions write what they like, so nothing in it is certain. */
interface Data {
  readonly name?: unknown
  readonly callId?: unknown
  /** Takes the place of `callId` where the agent calls a tool from a program of its own. */
  readonly subCallId?: unknown
  readonly content?: unknown
  readonly message?: { readonly source?: { readonly callId?: unknown } | null; readonly content?: unknown } | null
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content.map((part: { readonly text?: unknown } | null) => typeof part?.text === 'string' ? part.text : '').join('\n')
}

/** The same view as long as nothing has changed for the page, so that it is not told again. */
function next(calls: SharedBrowserState['calls'], { view }: SharedBrowserState, url = view.url): SharedBrowserState {
  const waiting = Object.values(calls).includes('browser_wait')
  const same = view.used && view.waiting === waiting && view.url === url
  return { calls, view: same ? view : { used: true, waiting, ...url === undefined ? {} : { url } } }
}

/** The fold. It never throws over a strange event, because that would close the whole conversation. */
export const sharedBrowserProjection = {
  key: 'sharedBrowser', stateVersion: 1, stateSchema: stateSchema as unknown as z.ZodType<SharedBrowserState>,
  init: () => ({ calls: {}, view: { used: false, waiting: false } }),
  apply(state, event) {
    // Other plugins own some of these types.
    const { type, data }: { readonly type: string; readonly data: unknown } = event
    const { name, callId, subCallId, content, message } = (data ?? {}) as Data
    switch (type) {
      case 'tool/call': case 'tool/ptc-dispatch-start': {
        const id = callId ?? subCallId
        return TOOLS.has(name) && typeof id === 'string' ? next({ ...state.calls, [id]: name as string }, state) : state
      }
      case 'tool/result': case 'tool/ptc-dispatch': {
        const id = type === 'tool/result' ? message?.source?.callId : subCallId
        if (typeof id !== 'string' || !Object.hasOwn(state.calls, id)) return state
        const calls = Object.fromEntries(Object.entries(state.calls).filter(([other]) => other !== id))
        return next(calls, state, websiteOf(textOf(type === 'tool/result' ? message?.content : content)))
      }
      // A turn that was stopped leaves calls behind that nobody answers any more.
      case 'turn/end': return Object.keys(state.calls).length === 0 ? state : next({}, state)
      default: return state
    }
  },
  wire,
} satisfies ProjectionDefinition<'sharedBrowser', SharedBrowserState>
