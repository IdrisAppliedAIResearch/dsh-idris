/** Shows the browser by itself when the agent opens its first page: once per conversation, and never on a phone. */

/** One event of the log. */
export interface LogEntry { readonly event: { readonly type: string; readonly data?: unknown } }

/** The part of a session's event window that tells what has just happened. */
export interface LiveEvents {
  getSnapshot(): { readonly change: { readonly kind: string; readonly entries?: readonly LogEntry[] } }
  subscribe(listener: () => void): () => void
}

/**
 * Listen for the agent opening a page right now. History that is loaded or scrolled into view does not count.
 * @param events - the events of one conversation.
 * @param opened - called with every page that the agent opens.
 * @returns stops listening.
 */
export function whenPageOpens(events: LiveEvents, opened: () => void): () => void {
  return events.subscribe(() => {
    const { change } = events.getSnapshot()
    if (change.kind !== 'append') return
    for (const { event } of change.entries ?? []) {
      if (event.type === 'tool/call' && (event.data as { readonly name?: unknown } | undefined)?.name === 'browser_open') opened()
    }
  })
}
