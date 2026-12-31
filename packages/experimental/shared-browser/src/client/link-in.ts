/**
 * A link from outside, such as a push message: `?browser=<conversation>` shows that conversation with its browser.
 * A subagent's conversation is found only through the one it belongs to, so it comes with `&parent=<conversation>`.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Where a link leads. */
export interface Link {
  readonly session: SessionId
  /** The conversation that a subagent belongs to. */
  readonly parent?: SessionId
  /** The page's address without the link. */
  readonly rest: string
}

/**
 * Read the conversation that the page's address asks for.
 * @param href - the page's address.
 * @returns the conversation, and the address without the parameters; nothing when there is no such wish.
 */
export function readLink(href: string): Link | undefined {
  const url = new URL(href)
  const [session, parent] = [url.searchParams.get('browser'), url.searchParams.get('parent')]
  if (session === null) return undefined
  for (const name of ['browser', 'parent']) url.searchParams.delete(name)
  const rest = url.pathname + url.search + url.hash
  return { session: session as SessionId, ...parent === null ? {} : { parent: parent as SessionId }, rest }
}
