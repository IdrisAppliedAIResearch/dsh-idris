/** What the whole log tells about the browser. */
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { sharedBrowserProjection as fold, type SharedBrowserState } from '../src/projection.ts'

const event = (type: string, data?: unknown): SessionEvent => ({ type, seq: 1, time: 1, data }) as unknown as SessionEvent
const text = (answer: object): object[] => [{ type: 'text', text: JSON.stringify(answer) }]
const call = (name: string, callId: string): SessionEvent => event('tool/call', { name, callId, arguments: '{}' })
const answer = (callId: string, result: object): SessionEvent => event('tool/result', { message: { source: { callId }, content: text(result) } })
const page = (callId: string, url: string, status = 'ok'): SessionEvent[] => [call('browser_open', callId), answer(callId, { status, url })]
const empty = (): SharedBrowserState => fold.init()
const read = (events: readonly SessionEvent[], from = empty()): SharedBrowserState =>
  events.reduce<SharedBrowserState>((state, one) => fold.apply(state, one), from)

it('says nothing about a conversation without a browser, and does not even remember its calls', () => {
  const state = empty()
  expect(read([call('read', 'a'), answer('a', { status: 'ok', url: 'https://example.com/' }), event('turn/end', { turn: 1 })], state)).toBe(state)
})

it('knows the browser and its last page, whatever has happened since', () => {
  const long = Array.from({ length: 500 }, () => event('assistant/message', { message: { content: [] } }))
  expect(read([...page('a', 'https://one.example/'), ...page('b', 'https://two.example/x?y=1'), event('turn/end'), ...long]).view)
    .toEqual({ used: true, waiting: false, url: 'https://two.example/x?y=1' })
})

describe('the wait for the person', () => {
  it('lasts from the call to its answer', () => {
    const waiting = read([call('browser_wait', 'w'), call('browser_status', 's'), answer('s', { status: 'ok' })])
    expect(waiting.view).toEqual({ used: true, waiting: true })
    expect(read([answer('w', { status: 'ok' })], waiting).view.waiting).toBe(false)
  })

  it('is over with the turn, also when no answer was written', () => {
    expect(read([call('browser_wait', 'w'), event('turn/end')])).toEqual({ calls: {}, view: { used: true, waiting: false } })
  })

  it('counts as well when the agent calls the browser from a program', () => {
    const waiting = read([event('tool/ptc-dispatch-start', { name: 'browser_wait', subCallId: 'p:1' })])
    expect(waiting.view.waiting).toBe(true)
    expect(read([event('tool/ptc-dispatch', { name: 'browser_wait', subCallId: 'p:1', content: text({ status: 'ok', url: 'https://three.example/' }) })], waiting).view)
      .toEqual({ used: true, waiting: false, url: 'https://three.example/' })
  })
})

it('offers only websites that did open', () => {
  const state = read([
    ...page('a', 'https://good.example/'), ...page('b', 'about:blank'), ...page('c', 'file:///C:/secret.txt'), ...page('d', 'javascript:alert(1)'),
    ...page('e', 'https://refused.example/', 'egress-block'),
  ])
  expect(state.view.url).toBe('https://good.example/')
})

it('tells the page only what is new to it, and survives strange events', () => {
  const first = read(page('a', 'https://one.example/'))
  const second = read([call('browser_snapshot', 'b'), answer('b', { status: 'ok', url: 'https://one.example/' })], first)
  expect(fold.wire.view(second)).toBe(fold.wire.view(first))
  const strange = [event('tool/call', null), event('tool/call', { name: 'browser_open' }), event('tool/result', { message: null }), event('tool/result', { message: { source: null } }),
    call('browser_view', 'v'), event('tool/result', { message: { source: { callId: 'v' }, content: [null, 3] } }), answer('constructor', {})]
  expect(read(strange, first).view).toEqual(first.view)
  expect(fold.stateSchema.parse(JSON.parse(JSON.stringify(second)))).toEqual(second)
})
