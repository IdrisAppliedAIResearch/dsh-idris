/** One open view: its connection, what it remembers, and what gets lost with a connection. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserState, HostMessage } from '../src/protocol.ts'
import { BrowserView, type ViewScreen } from '../src/client/model/view.ts'
import { FakeSocket } from './fake-socket.client.ts'

const state = (change: Partial<BrowserState> = {}): HostMessage => ({
  type: 'state',
  state: {
    phase: 'open', tab: 'a', tabs: [{ id: 'a', title: 'Shop', url: 'https://shop.example/' }], loading: false, canGoBack: false, canGoForward: false,
    width: 390, height: 600, agent: false, ...change,
  },
})
const screen: ViewScreen = { picture: vi.fn(), mark: vi.fn() }
const place = { width: 390, height: 600, scale: 2, touch: true }
const socket = (): FakeSocket => FakeSocket.last
let view: BrowserView
let detach: () => void

beforeEach(() => {
  vi.useFakeTimers()
  FakeSocket.all = []
  view = new BrowserView(() => new FakeSocket(), async () => ({ close: vi.fn() }) as unknown as ImageBitmap)
  detach = view.attach(screen)
  view.show(true)
})
afterEach(() => {
  view.dispose()
  vi.useRealTimers()
})

describe('the first words', () => {
  it('are the size of the place, whichever comes first', () => {
    socket().opens()
    expect(socket().sent).toEqual([])
    view.resize(place)
    expect(socket().sent).toEqual([{ type: 'view', ...place, visible: true, dark: false }])
    expect(socket().binaryType).toBe('arraybuffer')
  })

  it('are followed by an address that was already asked for', () => {
    view.resize(place)
    view.go('shop.example')
    socket().opens()
    expect(socket().sent).toEqual([{ type: 'view', ...place, visible: true, dark: false }, { type: 'go', address: 'shop.example' }])
  })
})

it('says in the first words whether DSH is dark, and again only when that changes', () => {
  view.resize(place)
  view.shade(true)
  socket().opens()
  expect(socket().sent).toEqual([{ type: 'view', ...place, visible: true, dark: true }])
  view.shade(true)
  expect(socket().sent).toHaveLength(1)
  view.shade(false)
  expect(socket().sent.slice(1)).toEqual([{ type: 'view', ...place, visible: true, dark: false }])
})

it('waits until the place stops changing its size', () => {
  view.resize(place)
  socket().opens()
  for (const width of [400, 410, 420]) view.resize({ ...place, width })
  expect(socket().sent).toHaveLength(1)
  vi.advanceTimersByTime(200)
  expect(socket().sent.at(-1)).toEqual({ type: 'view', ...place, width: 420, visible: true, dark: false })
  expect(socket().sent).toHaveLength(2)
})

describe('a lost connection', () => {
  beforeEach(() => {
    view.resize(place)
    socket().opens()
    socket().says(state())
  })

  it('comes back by itself, ever more slowly, and at once when somebody asks', () => {
    socket().breaks()
    vi.advanceTimersByTime(300)
    expect(FakeSocket.all).toHaveLength(2)
    socket().breaks()
    vi.advanceTimersByTime(300)
    expect(FakeSocket.all).toHaveLength(2)
    vi.advanceTimersByTime(300)
    expect(FakeSocket.all).toHaveLength(3)
    view.reconnect()
    expect(FakeSocket.all).toHaveLength(4)
  })

  it('is mentioned only when it lasts', () => {
    socket().breaks()
    vi.advanceTimersByTime(300)
    socket().opens()
    vi.advanceTimersByTime(5000)
    expect(view.state.getSnapshot().outage).toBeUndefined()
    socket().breaks()
    vi.advanceTimersByTime(1300)
    expect(view.state.getSnapshot().outage).toBeDefined()
    socket().opens()
    expect(view.state.getSnapshot().outage).toBeUndefined()
  })

  it('takes neither the page nor what somebody is typing, but the questions', () => {
    view.type('half an addr')
    socket().says({ type: 'ask', id: 'q', kind: 'alert', message: 'Hello', value: '', site: 'https://shop.example/' })
    socket().breaks()
    vi.advanceTimersByTime(300)
    socket().opens()
    const { draft, browser, asks } = view.state.getSnapshot()
    expect([draft, browser?.phase, asks]).toEqual(['half an addr', 'open', []])
    expect(socket().sent).toEqual([{ type: 'view', ...place, visible: true, dark: false }])
  })

  it('does not listen to the old connection any more', () => {
    const old = socket()
    view.reconnect()
    old.says(state({ phase: 'none', tabs: [] }))
    old.breaks()
    expect(view.state.getSnapshot().browser?.phase).toBe('open')
    expect(FakeSocket.all).toHaveLength(2)
  })
})

describe('out of sight', () => {
  beforeEach(() => {
    view.resize(place)
    socket().opens()
  })

  it('tells the PC, and connects anew after a long sleep', () => {
    view.show(false)
    expect(socket().sent.at(-1)).toMatchObject({ type: 'view', visible: false })
    vi.advanceTimersByTime(5000)
    view.show(true)
    expect(FakeSocket.all).toHaveLength(1)
    view.show(false)
    vi.advanceTimersByTime(60_000)
    view.show(true)
    expect(FakeSocket.all).toHaveLength(2)
  })

  it('keeps the connection for a moment when its tab is left', () => {
    detach()
    expect(socket().sent.at(-1)).toMatchObject({ visible: false })
    vi.advanceTimersByTime(10_000)
    expect(socket().readyState).toBe(1)
    vi.advanceTimersByTime(15_000)
    expect(socket().readyState).toBe(3)
  })
})

describe('the address line', () => {
  beforeEach(() => {
    view.resize(place)
    socket().opens()
    socket().says(state())
  })

  it('shows what was asked for until the page is there', () => {
    view.go('other.example')
    socket().says(state({ loading: true }))
    expect(view.state.getSnapshot().wanted).toBe('other.example')
    socket().says(state({ tabs: [{ id: 'a', title: '', url: 'https://other.example/' }] }))
    expect(view.state.getSnapshot().wanted).toBeUndefined()
  })

  it('gives an address back that did not open', () => {
    view.go('othre.example')
    socket().says({ type: 'notice', text: 'There is no website at this address.' })
    expect(view.state.getSnapshot()).toMatchObject({ draft: 'othre.example', notice: 'There is no website at this address.' })
    vi.advanceTimersByTime(10_000)
    expect(view.state.getSnapshot().notice).toBeUndefined()
  })
})

describe('questions', () => {
  const ask = { type: 'ask', id: 'q1', kind: 'confirm', message: 'Sure?', value: '', site: 'https://shop.example/' } as const

  beforeEach(() => {
    view.resize(place)
    socket().opens()
    socket().says(ask)
  })

  it('go away with the answer, or when the PC says so', () => {
    socket().says({ ...ask, id: 'q2' })
    view.answer(ask, [])
    expect(socket().sent.at(-1)).toEqual({ type: 'answer', id: 'q1', accept: true, values: [] })
    expect(view.state.getSnapshot().asks.map(({ id }) => id)).toEqual(['q2'])
    socket().says({ type: 'closed', id: 'q2' })
    expect(view.state.getSnapshot().asks).toEqual([])
  })

  it('are called off before the page is left, because it waits for them', () => {
    view.go('other.example')
    expect(socket().sent.slice(-2)).toEqual([{ type: 'answer', id: 'q1', accept: false, values: [] }, { type: 'go', address: 'other.example' }])
    socket().says({ ...ask, id: 'q3' })
    view.steer('end')
    expect(socket().sent.slice(-2)).toEqual([{ type: 'answer', id: 'q3', accept: false, values: [] }, { type: 'end' }])
  })

  it('get their files, the last one marked', async () => {
    view.upload({ type: 'ask', id: 'f', kind: 'file', multiple: true, accept: '' }, [new File(['one'], 'a.txt', { type: 'text/plain' }), new File(['two'], 'b.txt')])
    const packets = socket().sent.filter(message => message instanceof Blob)
    const texts = await Promise.all(packets.map(packet => packet.slice(4).text()))
    expect(texts).toEqual([
      '{"id":"f","name":"a.txt","mime":"text/plain","last":false}one',
      '{"id":"f","name":"b.txt","mime":"","last":true}two',
    ])
  })
})

describe('copying', () => {
  beforeEach(() => { socket().opens() })

  it('waits for the text, but not for ever', async () => {
    const first = view.copy()
    socket().says({ type: 'copied', text: 'Night train' })
    await expect(first).resolves.toBe('Night train')
    const second = view.copy()
    vi.advanceTimersByTime(5000)
    await expect(second).resolves.toBeUndefined()
  })
})

it('does not draw the last picture of a browser that was closed meanwhile, but lets the PC go on', async () => {
  vi.useRealTimers()
  const closed = vi.fn()
  let decoded = (): void => {}
  const waiting = new Promise<void>((resolve) => { decoded = resolve })
  const slow = new BrowserView(() => new FakeSocket(), async () => {
    await waiting
    return { close: closed } as unknown as ImageBitmap
  })
  const picture = vi.fn()
  slow.attach({ picture, mark: () => {} })
  socket().opens()
  socket().says(state())
  socket().shows({ sequence: 9 })
  socket().says(state({ phase: 'none', tabs: [] }))
  decoded()
  await vi.waitFor(() => { expect(socket().of('shown')).toEqual([{ type: 'shown', sequence: 9 }]) })
  expect([picture.mock.calls.length, closed.mock.calls.length]).toEqual([0, 1])
  expect(slow.state.getSnapshot().pictured).toBe(false)
  expect(slow.latest).toBeUndefined()
  slow.dispose()
})

it('hands on where the agent is, and forgets the picture of a closed browser', () => {
  socket().opens()
  const mark = { type: 'agent', action: 'click', x: 1, y: 2, width: 3, height: 4, label: 'Sign in' } as const
  socket().says(mark)
  expect(screen.mark).toHaveBeenCalledWith(mark)
  socket().says(state({ phase: 'none', tabs: [] }))
  expect(view.state.getSnapshot()).toMatchObject({ pictured: false, asks: [] })
  expect(view.latest).toBeUndefined()
})
