/** The view and a pretend PC over a real connection: both sides of the contract, with real binary messages. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WebSocket as NodeSocket } from 'ws'
import type { BinarySocket } from '../src/client/model/link.ts'
import { BrowserView, type Ask } from '../src/client/model/view.ts'
import { mockHost } from './mock-host.mjs'

let host: Awaited<ReturnType<typeof mockHost>>
let view: BrowserView
const pictures: string[] = []

const state = () => view.state.getSnapshot()
const field = (kind: string): { x: number; y: number } => {
  const found = view.fields.find(candidate => candidate.kind === kind)
  if (found === undefined) throw new Error(`the page has no field "${kind}"`)
  return { x: found.x + 10, y: found.y + 10 }
}

beforeEach(async () => {
  host = await mockHost()
  pictures.length = 0
  view = new BrowserView(
    () => new NodeSocket(`ws://127.0.0.1:${host.port}/api/shared-browser?session=s`) as BinarySocket,
    async (image) => {
      pictures.push(new TextDecoder('latin1').decode(await image.slice(1, 4).arrayBuffer()))
      return { close: () => {} } as ImageBitmap
    },
  )
  view.attach({ picture: () => {}, mark: () => {} })
  view.show(true)
  view.resize({ width: 390, height: 1400, scale: 1, touch: true })
  await vi.waitFor(() => { expect(state().browser?.phase).toBe('none') })
  view.go('shop.example')
  await vi.waitFor(() => { expect(state().pictured).toBe(true) })
})
afterEach(async () => {
  view.dispose()
  await host.stop()
})

it('gets one picture after the other, each only after the one before was shown', async () => {
  expect(state().browser?.tabs[0]?.url).toBe('https://shop.example/')
  view.send({ type: 'tap', ...field('text'), count: 1 })
  for (const text of 'abc') view.send({ type: 'text', text })
  await vi.waitFor(() => { expect(pictures.length).toBeGreaterThan(2) })
  expect(new Set(pictures)).toEqual(new Set(['PNG']))
  await expect(view.copy()).resolves.toBe('abc')
})

it('answers a list and sends files', async () => {
  const asked = async (kind: Ask['kind']): Promise<Ask> => vi.waitFor(() => {
    const ask = state().asks.find(candidate => candidate.kind === kind)
    if (ask === undefined) throw new Error(`nobody asked for "${kind}"`)
    return ask
  })
  view.send({ type: 'tap', ...field('select'), count: 1 })
  view.answer(await asked('select'), ['Two'])
  view.send({ type: 'tap', ...field('file'), count: 1 })
  view.upload(await asked('file'), [new File(['12345'], 'a.txt'), new File(['1'], 'b.txt')])
  await vi.waitFor(() => { expect(host.heard.filter(({ type }) => type === 'file')).toHaveLength(2) })
  expect(host.heard.filter(({ type }) => type === 'file').map(({ name, size, last }) => [name, size, last])).toEqual([['a.txt', 5, false], ['b.txt', 1, true]])
  expect(host.heard.find(({ type }) => type === 'answer')).toMatchObject({ accept: true, values: ['Two'] })
  await vi.waitFor(() => { expect(state().asks).toEqual([]) })
})

it('hears that the agent waits, and tells it to go on', async () => {
  host.state({ waiting: { reason: 'Please sign in' } })
  await vi.waitFor(() => { expect(state().browser?.waiting?.reason).toBe('Please sign in') })
  view.send({ type: 'continue' })
  await vi.waitFor(() => { expect(state().browser?.waiting).toBeUndefined() })
  view.steer('end')
  await vi.waitFor(() => { expect(state()).toMatchObject({ pictured: false, browser: { phase: 'none' } }) })
})
