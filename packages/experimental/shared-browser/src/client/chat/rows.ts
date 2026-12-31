/** What a call of a browser tool says in one line. No DOM here. */
import type { SharedBrowserKey } from '../locales.ts'
import { shortAddress } from '../view/address.ts'

/** The browser tools that get a row of their own. */
export const BROWSER_TOOLS = [
  'browser_open', 'browser_act', 'browser_snapshot', 'browser_find', 'browser_extract', 'browser_view', 'browser_status', 'browser_wait',
  // Before there was `browser_view`; old conversations still have it.
  'browser_screenshot',
] as const

/** Where a call stands. `stopped`: the person has stopped the agent. */
export type RowState = 'preparing' | 'running' | 'ok' | 'error' | 'stopped'

/** One row. */
export interface BrowserRowModel {
  readonly title: SharedBrowserKey
  /** What the call was about, in the words of the page; or a text of ours. */
  readonly summary: string | { readonly key: SharedBrowserKey; readonly params?: Record<string, string> }
  readonly state: RowState
  /** The agent waits for the person right now. */
  readonly waiting: boolean
}

type Fields = Record<string, unknown>
type Verb = 'open' | 'click' | 'fill' | 'select' | 'press' | 'scroll' | 'read' | 'find' | 'look' | 'status' | 'wait'

const VERBS: Record<string, Verb> = {
  browser_open: 'open', browser_snapshot: 'read', browser_extract: 'read', browser_find: 'find',
  browser_view: 'look', browser_screenshot: 'look', browser_status: 'status', browser_wait: 'wait',
}
const ACTIONS: ReadonlySet<string> = new Set<Verb>(['click', 'fill', 'select', 'press', 'scroll'])
/** Results that are no failure although they are not "ok". */
const FINE: ReadonlySet<string> = new Set(['ok', 'nobody-came', 'page-asks', 'closed'])
/** The long part of an answer. The engine writes everything that a row needs before it. */
const LONG_PART = /,"(?:snapshot|data)":/

/**
 * Read JSON whose end or middle is missing, up to the long part.
 * A page cannot fake that mark: in its words every quotation mark is escaped.
 */
function readBeginning(text: string): Fields {
  const mark = LONG_PART.exec(text)
  if (mark === null) return {}
  try {
    return JSON.parse(`${text.slice(0, mark.index)}}`) as Fields
  } catch (_noAnswer) {
    return {}
  }
}

/**
 * Read a JSON object.
 * @param text - arguments, which arrive piece by piece, or a result, of which DSH takes out the middle when it is very long.
 * @returns its fields, as far as they can be read.
 */
export function readFields(text: string): Fields {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null ? value as Fields : {}
  } catch (_incomplete) {
    return readBeginning(text)
  }
}

const words = (value: unknown): string => typeof value === 'string' ? value.replaceAll(/\s+/g, ' ').trim() : ''

/**
 * Describe one call.
 * @param tool - the tool's name.
 * @param state - where the call stands, as the harness sees it.
 * @param argsRaw - its arguments as JSON.
 * @param result - what the tool has answered, as text.
 * @returns the row.
 */
export function browserRow(tool: string, state: RowState, argsRaw: string, result: string): BrowserRowModel {
  const [args, answer] = [readFields(argsRaw), readFields(result)]
  const action = words(args.action).toLowerCase()
  const verb = tool === 'browser_act' ? (ACTIONS.has(action) ? action as Verb : 'click') : VERBS[tool] ?? 'status'
  const status = words(answer.status)
  // The tools report their own failures as an ordinary answer.
  const settled: RowState = state === 'ok' && status !== '' && !FINE.has(status) ? 'error' : state
  const tense = settled === 'error' ? 'error' : settled === 'ok' ? 'ok' : 'running'
  const row = { title: `row.${verb}.${tense}` as const, state: settled, waiting: verb === 'wait' && settled === 'running' }
  if (settled === 'stopped') return { ...row, summary: { key: 'row.stopped' } }
  if (status === 'page-asks') return { ...row, summary: { key: 'row.asks' } }
  if (status === 'closed') return { ...row, summary: { key: 'row.closed' } }
  // What went wrong is written for the agent. The person reads here what it was about, and the rest in the details.
  switch (verb) {
    case 'open': return { ...row, summary: shortAddress(words(settled === 'ok' ? answer.url : args.url) || words(args.url)) }
    case 'press': return { ...row, summary: [words(args.value) || 'Enter', words(answer.label)].filter(Boolean).join(', ') }
    case 'find': {
      const query = words(args.query)
      return { ...row, summary: Array.isArray(answer.matches) ? { key: 'row.matches', params: { query, count: String(answer.matches.length) } } : query }
    }
    case 'wait': return { ...row, summary: status === 'nobody-came' ? { key: 'row.nobody' } : words(args.reason) }
    case 'look': return { ...row, summary: words(answer.title) || shortAddress(words(answer.url)) }
    case 'read': case 'status': return { ...row, summary: shortAddress(words(answer.url)) }
    default: return { ...row, summary: words(answer.label) }
  }
}

/**
 * The website that a tool has answered with.
 * @param result - what the tool has answered.
 * @returns its address, or nothing when something went wrong or when it is no website.
 */
export function websiteOf(result: string): string | undefined {
  const { status, url } = readFields(result)
  return typeof url === 'string' && /^https?:\/\/[^\s/?#]/i.test(url) && (status === undefined || FINE.has(words(status))) ? url : undefined
}

/** One of the pieces that DSH leaves of a long text in JSON: its beginning, its end, and between and behind them words of its own. */
function unwrap(piece: string): string {
  if (/^(?:\[\.\.\.\]$|\(Omitted )/.test(piece)) return piece
  // Behind the closing quotation mark come fields that are not for people.
  const text = /^(?:[^"\\]|\\.)*/.exec(piece)?.[0] ?? ''
  return text.replaceAll(/\\(?:u[\da-fA-F]{4}|["\\/bfnrt])/g, sign => JSON.parse(`"${sign}"`) as string)
}

/**
 * The answer as a person can read it: the page as text, without the wrapping.
 * @param result - what the tool has answered.
 * @returns readable text.
 */
export function readable(result: string): string {
  const answer = readFields(result)
  if (Object.keys(answer).length === 0) return result
  const { snapshot, ...rest } = answer
  const mark = LONG_PART.exec(result)
  if (mark !== null && !('snapshot' in answer || 'data' in answer)) {
    const long = result.slice(mark.index + mark[0].length)
    return long.startsWith('"') ? [words(rest.message), ...long.slice(1).split(/\n+/).map(unwrap)].filter(Boolean).join('\n\n') : long
  }
  return typeof snapshot === 'string' ? [words(rest.message), snapshot].filter(Boolean).join('\n\n') : JSON.stringify(answer, null, 2)
}
