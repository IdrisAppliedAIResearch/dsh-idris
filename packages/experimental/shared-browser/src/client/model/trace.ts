/** What the log of a conversation tells about its browser, as far as DSH has loaded it. No DOM here. */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { BROWSER_TOOLS, websiteOf } from '../chat/rows.ts'

/** One event of the log. */
export interface LogEntry { readonly event: { readonly type: string; readonly data?: unknown } }

/** The loaded part of the log, and what has just been added to it. */
export interface LogWindow {
  readonly entries: readonly LogEntry[]
  /** Grows by one with every change. */
  readonly revision: number
  readonly change: { readonly kind: string; readonly entries?: readonly LogEntry[] }
}

/** What there is to know about the browser. */
export interface BrowserTrace {
  /** The agent has used it. */
  readonly used: boolean
  /** The agent waits for the person right now. */
  readonly waiting: boolean
  /** The website that a tool has answered with last. */
  readonly page?: string
}

/** The parts of a call or an answer that are read. The log may be older than this page, so nothing in it is certain. */
interface Data {
  readonly name?: unknown
  readonly callId?: unknown
  /** Takes the place of `callId` where the agent calls a tool from a program of its own. */
  readonly subCallId?: unknown
  readonly content?: unknown
  readonly message?: { readonly source?: { readonly callId?: unknown }; readonly content?: unknown }
}

const TOOLS: ReadonlySet<unknown> = new Set(BROWSER_TOOLS)

function textOf(content: unknown): string {
  return Array.isArray(content) ? content.map((part: { readonly text?: unknown } | null) => typeof part?.text === 'string' ? part.text : '').join('\n') : ''
}

/** Reads the log from its beginning, event by event. */
class Reader {
  private used = false
  private page: string | undefined
  /** The browser's calls that have no answer yet. */
  private readonly open = new Map<unknown, unknown>()

  read(entries: readonly LogEntry[]): void {
    for (const { event } of entries) {
      const { name, callId, subCallId, content, message } = (event.data ?? {}) as Data
      if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
        if (!TOOLS.has(name)) continue
        this.used = true
        this.open.set(callId ?? subCallId, name)
      } else if (event.type === 'tool/result') this.answer(message?.source?.callId, message?.content)
      else if (event.type === 'tool/ptc-dispatch') this.answer(subCallId, content)
      else if (event.type === 'turn/end') this.open.clear()
    }
  }

  trace(): BrowserTrace {
    const { used, page } = this
    return { used, waiting: [...this.open.values()].includes('browser_wait'), ...page === undefined ? {} : { page } }
  }

  private answer(call: unknown, content: unknown): void {
    if (this.open.delete(call)) this.page = websiteOf(textOf(content)) ?? this.page
  }
}

/**
 * Follow the log of one conversation.
 * @param log - what DSH has loaded of it.
 * @returns what it tells about the browser.
 */
export function traceOf(log: ObservableSnapshot<LogWindow>): ObservableSnapshot<BrowserTrace> {
  let reader = new Reader()
  let seen: LogWindow | undefined
  let trace = reader.trace()
  return {
    subscribe: listener => log.subscribe(listener),
    getSnapshot() {
      const now = log.getSnapshot()
      if (now === seen) return trace
      const { change, revision } = now
      // While an answer is written, there are many changes in a second, and a long log takes a while to read.
      if (seen !== undefined && revision === seen.revision + 1 && change.kind === 'append') reader.read(change.entries ?? [])
      // Here only the words of the agent have taken their final form.
      else if (seen === undefined || revision !== seen.revision + 1 || change.kind !== 'settle-assistant') {
        reader = new Reader()
        reader.read(now.entries)
      }
      seen = now
      const next = reader.trace()
      if (next.used !== trace.used || next.waiting !== trace.waiting || next.page !== trace.page) trace = next
      return trace
    },
  }
}
