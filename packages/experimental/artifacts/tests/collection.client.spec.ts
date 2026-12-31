/** What is listed, and what is not. */
import { describe, expect, it, vi } from 'vitest'
import type { MadeView } from '../src/types.ts'
import { Collection, idOf, pictureId } from '../src/client/model/collection.ts'
import { Seen } from '../src/client/model/seen.ts'

const cwd = 'C:\\work'
const file = (name: string, time: number, more: object = {}): MadeView['files'][number] => ({ path: `${cwd}\\${name}`, time, turn: 1, ...more })
const picture = (id: string, time: number, name?: string): MadeView['pictures'][number] =>
  ({ picture: { attachmentId: id, mediaType: 'image/png', bytes: 1, width: 1, height: 1, name }, time, turn: 1 }) as object as MadeView['pictures'][number]

function made(view: MadeView | undefined, gone: readonly string[] = []) {
  const now = { view, gone: new Set(gone.map(name => `${cwd}\\${name}`)) }
  const exists = vi.fn(async (path: string) => !now.gone.has(path))
  const collection = new Collection(() => now.view, () => cwd, exists)
  const names = () => {
    const { results, others } = collection.state.getSnapshot()
    return [results.map(one => one.name), others.map(one => one.name)]
  }
  return { now, exists, collection, names }
}

it('lists files and pictures together, the newest first, and helper files apart', async () => {
  const { collection, names } = made({
    files: [file('plan.md', 10), file('make.py', 20), file('chart.png', 30), file('.cache\\x.pdf', 35)], pictures: [picture('p', 25, 'Harbour')],
  })
  await collection.look()
  expect(names()).toEqual([['chart.png', 'Harbour', 'plan.md'], ['x.pdf', 'make.py']])
})

it('counts what was handed over as a result, whatever it is', async () => {
  const { collection, names } = made({ files: [file('settings.json', 1, { presented: true }), file('other.json', 2)], pictures: [] })
  await collection.look()
  expect(names()).toEqual([['settings.json'], ['other.json']])
})

it('leaves out what is gone, asks for each change only once, and for everything again when somebody looks', async () => {
  const { now, exists, collection, names } = made({ files: [file('a.pdf', 1), file('b.pdf', 2)], pictures: [] }, ['a.pdf'])
  await collection.look()
  expect(names()).toEqual([['b.pdf'], []])
  now.view = { files: [file('a.pdf', 1), file('b.pdf', 3)], pictures: [] }
  await collection.look()
  expect(exists.mock.calls.map(([path]) => path.slice(-5))).toEqual(['a.pdf', 'b.pdf', 'b.pdf'])
  now.gone = new Set([`${cwd}\\b.pdf`])
  await collection.look(true)
  expect(names()).toEqual([['a.pdf'], []])
  // It is still known what a tab shows whose file has just gone.
  expect(collection.find(one => one.name === 'b.pdf')?.id).toBe('c:/work/b.pdf')
})

it('does not tell anybody when nothing has changed', async () => {
  const { now, collection } = made({ files: [file('a.pdf', 1)], pictures: [] })
  const told = vi.fn()
  collection.state.subscribe(told)
  await collection.look()
  await collection.look(true)
  now.view = { files: [file('a.pdf', 1)], pictures: [] }
  expect(told).toHaveBeenCalledTimes(1)
})

it('misses nothing that comes while the PC is still being asked', async () => {
  const { now, exists, collection, names } = made({ files: [file('a.pdf', 1)], pictures: [] })
  let answer = (_there: boolean): void => {}
  exists.mockImplementationOnce(() => new Promise((done) => { answer = done }))
  const first = collection.look()
  now.view = { files: [file('a.pdf', 1), file('b.pdf', 2)], pictures: [] }
  const second = collection.look()
  answer(true)
  await Promise.all([first, second])
  expect(names()[0]).toEqual(['b.pdf', 'a.pdf'])
})

it('asks for a few files at a time', async () => {
  let open = 0
  let most = 0
  const files = Array.from({ length: 50 }, (_, i) => file(`${i}.md`, i))
  const collection = new Collection(() => ({ files, pictures: [] }), () => cwd, async () => {
    most = Math.max(most, ++open)
    await new Promise((done) => { setTimeout(done, 1) })
    open -= 1
    return true
  })
  await collection.look()
  expect(collection.state.getSnapshot().results).toHaveLength(50)
  expect(most).toBe(6)
})

it('knows the same file however it is written, where the system does not care', () => {
  expect([idOf('C:\\Work\\Plan.md'), idOf('/data/Plan.md'), pictureId('x')]).toEqual(['c:/work/plan.md', '/data/Plan.md', 'picture:x'])
})

it('shows no name that turns itself around or hides something', async () => {
  const { collection, names } = made({ files: [file('invoice\u202egpj.pdf', 1), file('Bericht\u200b f\u00fcr m\u00e4rz.pdf', 2), file('\u05e9\u05dc\u05d5\u05dd.pdf', 3)], pictures: [] })
  await collection.look()
  expect(names()[0]).toEqual(['\u05e9\u05dc\u05d5\u05dd.pdf', 'Bericht f\u00fcr m\u00e4rz.pdf', 'invoicegpj.pdf'])
})

describe('what this device has seen', () => {
  function store(first?: string) {
    const kept = new Map<string, string>(first === undefined ? [] : [['dsh.artifacts.seen.v1', first]])
    const setItem = (key: string, value: string): void => { kept.set(key, value) }
    return { storage: { getItem: (key: string) => kept.get(key) ?? null, setItem } }
  }

  it('is there after a reload, and old conversations go', () => {
    const { storage } = store()
    const seen = new Seen(storage)
    for (let i = 0; i < 210; i++) seen.set(`s${i}`, i)
    seen.set('s15', 99)
    const again = new Seen(storage)
    expect([again.get('s0'), again.get('s15'), again.get('s209'), again.get('new')]).toEqual([undefined, 99, 209, undefined])
  })

  it('works without a place to remember, with a full and with a damaged one', () => {
    const full = { getItem: () => null, setItem: () => { throw new Error('full') } }
    for (const storage of [undefined, full, store('{').storage, store('[["a"],3,null,["b","c"]]').storage]) {
      const seen = new Seen(storage)
      seen.set('one', 5)
      expect([seen.get('one'), seen.get('a')]).toEqual([5, undefined])
    }
  })
})
