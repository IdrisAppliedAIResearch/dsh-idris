/** What the log of a conversation tells about its browser. */
import { describe, expect, it, vi } from 'vitest'
import { traceOf, type LogEntry, type LogWindow } from '../src/client/model/trace.ts'

const call = (name: string, callId: string): LogEntry => ({ event: { type: 'tool/call', data: { name, callId, arguments: '{}' } } })
const text = (answer: object): object[] => [{ type: 'text', text: JSON.stringify(answer) }]
const result = (callId: string, answer: object): LogEntry =>
  ({ event: { type: 'tool/result', data: { message: { source: { callId }, content: text(answer) } } } })
const page = (callId: string, url: string, status = 'ok'): LogEntry[] => [call('browser_open', callId), result(callId, { status, url })]
const turnEnd: LogEntry = { event: { type: 'turn/end', data: { turn: 1 } } }

/** The part of the log that DSH has loaded, as DSH changes it. */
function log(loaded: readonly LogEntry[] = []) {
  let entries = [...loaded]
  let revision = 0
  const listeners = new Set<() => void>()
  const whole = vi.fn(() => entries)
  const make = (change: LogWindow['change']): LogWindow => ({ get entries() { return whole() }, revision, change })
  let now = make({ kind: 'replace', entries })
  const publish = (kind: string, added: readonly LogEntry[]): void => {
    revision += 1
    now = make({ kind, entries: added })
    for (const listener of listeners) listener()
  }
  return {
    whole,
    source: {
      getSnapshot: () => now,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    append: (...added: LogEntry[]) => { for (const entry of added) { entries = [...entries, entry]; publish('append', [entry]) } },
    prepend: (...added: LogEntry[]) => { entries = [...added, ...entries]; publish('prepend', added) },
  }
}

it('knows nothing about a conversation without a browser', () => {
  const { source } = log([call('read_file', 'a'), result('a', { status: 'ok', url: 'https://example.com/' })])
  expect(traceOf(source).getSnapshot()).toEqual({ used: false, waiting: false })
})

it('finds the browser and its last page in what is loaded, and in older parts that follow', () => {
  const old = log([...page('a', 'https://one.example/'), ...page('b', 'https://two.example/x?y=1'), turnEnd])
  expect(traceOf(old.source).getSnapshot()).toEqual({ used: true, waiting: false, page: 'https://two.example/x?y=1' })
  const long = log([{ event: { type: 'user/message', data: {} } }])
  const trace = traceOf(long.source)
  expect(trace.getSnapshot().used).toBe(false)
  long.prepend(...page('a', 'https://one.example/'))
  expect(trace.getSnapshot()).toEqual({ used: true, waiting: false, page: 'https://one.example/' })
})

describe('the wait for the person', () => {
  it('lasts from the call to its answer', () => {
    const { source, append } = log()
    const trace = traceOf(source)
    append(call('browser_wait', 'w'))
    expect(trace.getSnapshot()).toMatchObject({ used: true, waiting: true })
    append(call('browser_status', 's'), result('s', { status: 'ok' }))
    expect(trace.getSnapshot().waiting).toBe(true)
    append(result('w', { status: 'ok' }))
    expect(trace.getSnapshot().waiting).toBe(false)
  })

  it('is over with the turn, also when no answer was written', () => {
    const { source, append } = log([call('browser_wait', 'w')])
    const trace = traceOf(source)
    expect(trace.getSnapshot().waiting).toBe(true)
    append(turnEnd)
    expect(trace.getSnapshot().waiting).toBe(false)
  })

  it('counts as well when the agent calls the browser from a program', () => {
    const { source, append } = log()
    const trace = traceOf(source)
    append({ event: { type: 'tool/ptc-dispatch-start', data: { name: 'browser_wait', subCallId: 'p:1' } } })
    expect(trace.getSnapshot()).toMatchObject({ used: true, waiting: true })
    append({ event: { type: 'tool/ptc-dispatch', data: { name: 'browser_wait', subCallId: 'p:1', content: text({ status: 'ok', url: 'https://three.example/' }) } } })
    expect(trace.getSnapshot()).toEqual({ used: true, waiting: false, page: 'https://three.example/' })
  })
})

it('offers only websites that did open', () => {
  const { source, append } = log(page('a', 'https://good.example/'))
  const trace = traceOf(source)
  append(...page('b', 'about:blank'), ...page('c', 'file:///C:/secret.txt'), ...page('d', 'javascript:alert(1)'), ...page('e', 'https://refused.example/', 'egress-block'))
  append(call('browser_read_nothing', 'x'), call('browser_view', 'v'), { event: { type: 'tool/result' } })
  expect(trace.getSnapshot().page).toBe('https://good.example/')
})

it('reads the whole log once and then only what is new, and keeps quiet when nothing has changed', () => {
  const { source, append, whole } = log(page('a', 'https://one.example/'))
  const trace = traceOf(source)
  const before = trace.getSnapshot()
  append({ event: { type: 'assistant/live-chunk', data: {} } }, { event: { type: 'assistant/message', data: {} } })
  expect(trace.getSnapshot()).toBe(before)
  whole.mockClear()
  for (let i = 0; i < 5; i++) {
    append({ event: { type: 'assistant/live-chunk', data: {} } })
    expect(trace.getSnapshot()).toBe(before)
  }
  expect(whole).not.toHaveBeenCalled()
})
