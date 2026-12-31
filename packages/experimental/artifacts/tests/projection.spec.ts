import { describe, expect, it } from 'vitest'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { artifactsProjection as fold, type MadeState } from '../src/projection.ts'
import { isResult } from '../src/kinds.ts'

let seq = 0
const event = (type: string, data: unknown, more: object = {}): SessionEvent =>
  ({ type, seq: seq++, time: 1000 + seq, data, ...more }) as unknown as SessionEvent
const call = (id: string, name: string, args: object): SessionEvent => event('tool/call', { callId: id, name, arguments: JSON.stringify(args) })
const answer = (id: string, more: { isError?: boolean; content?: unknown; meta?: object } = {}): SessionEvent =>
  event('tool/result', { message: { source: { callId: id }, isError: more.isError, content: more.content ?? [] }, meta: more.meta })
const begin = (cwd = 'C:\\work'): MadeState => fold.init({ cwd } as SessionHeader)
const read = (events: readonly SessionEvent[], from = begin()): MadeState =>
  events.reduce<MadeState>((state, one) => fold.apply(state, one), from)
const paths = (state: MadeState): readonly string[] => state.view.files.map(file => file.path)

describe('what the log tells', () => {
  it('lists a written file once, by its last change, wherever the agent has written it from', () => {
    const state = read([
      event('turn/start', { turn: 1 }), call('a', 'write', { file_path: 'plan.md' }), answer('a'), call('b', 'write', { file_path: 'costs.csv' }), answer('b'),
      event('turn/start', { turn: 2 }), call('c', 'edit', { file_path: 'C:/WORK/Plan.md' }), answer('c', { meta: { path: 'C:\\work\\plan.md' } }),
    ])
    expect(paths(state)).toEqual(['C:\\work\\costs.csv', 'C:\\work\\plan.md'])
    expect(state.view.files.map(file => file.turn)).toEqual([1, 2])
  })

  it('leaves out what has failed, and what the agent has only looked at', () => {
    const state = read([
      event('turn/start', { turn: 1 }), call('a', 'write', { file_path: 'no.md' }), answer('a', { isError: true }),
      call('b', 'str_replace_editor', { command: 'view', path: 'seen.md' }), answer('b'), call('c', 'read', { file_path: 'seen.md' }), answer('c'),
      call('d', 'browser_view', {}), answer('d', { content: [{ type: 'image', attachment: { attachmentId: 'x', mediaType: 'image/png' } }] }),
    ])
    expect(state.view).toEqual({ files: [], pictures: [] })
  })

  it('keeps the pictures that a tool has returned', () => {
    const picture = { attachmentId: 'p1', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
    const state = read([event('turn/start', { turn: 1 }), call('a', 'draw', {}), answer('a', { content: [{ type: 'image', attachment: picture }] })])
    expect(state.view.pictures).toEqual([{ picture, time: expect.any(Number) as number, turn: 1 }])
  })

  it('follows calls from code, a change of the folder, and what was handed over', () => {
    const state = read([
      event('turn/start', { turn: 1 }), event('working-directory/change', { cwd: 'C:\\other' }),
      event('tool/ptc-dispatch-start', { subCallId: 's', name: 'write', arguments: { file_path: 'a.md' } }), event('tool/ptc-dispatch', { subCallId: 's', content: [] }),
      event('deliverables/presented', { files: [{ path: 'C:\\other\\a.md' }] }),
      call('b', 'edit', { file_path: 'a.md' }), answer('b'),
    ])
    expect(state.view.files).toEqual([{ path: 'C:\\other\\a.md', time: expect.any(Number) as number, turn: 1, presented: true }])
  })

  it('takes the first of several files that were handed over as the newest', () => {
    const files = [{ path: 'invitation.png' }, { path: 'list.md' }]
    expect(paths(read([event('turn/start', { turn: 1 }), event('deliverables/presented', { files })]))).toEqual(['C:\\work\\list.md', 'C:\\work\\invitation.png'])
  })

  it('reads the record of what was found, and skips a strange one', () => {
    const files = [{ path: 'C:\\work\\plan.pdf', time: 5 }]
    const state = read([
      event('plugin:artifacts/made', { turn: 3, files }, { ignorable: true }), event('plugin:artifacts/made', { files: 'odd' }, { ignorable: true }),
      event('plugin:artifacts/made', { turn: 4, files: [{ path: 'C:\\work\\no.pdf', time: 5 }] }), event('something/else', null),
    ])
    expect(state.view.files).toEqual([{ path: 'C:\\work\\plan.pdf', time: 5, turn: 3, found: true }])
    const changed = read([call('a', 'edit', { file_path: 'plan.pdf' }), answer('a')], state)
    expect(changed.view.files).toEqual([{ path: 'C:\\work\\plan.pdf', time: expect.any(Number) as number, turn: 0, found: true }])
  })

  it('returns the same view when nothing was made, and stays small', () => {
    const state = begin()
    const later = read([event('turn/start', { turn: 1 }), call('a', 'bash', { command: 'dir' }), answer('a'), event('user/message', { content: [] })], state)
    expect(fold.wire.view(later)).toBe(fold.wire.view(state))
    const many = read(Array.from({ length: 600 }, (_none, i) => [call(`${i}`, 'write', { file_path: `${i}.md` }), answer(`${i}`)]).flat())
    expect(many.view.files).toHaveLength(200)
    expect(paths(many).at(-1)).toBe('C:\\work\\599.md')
  })

  it('takes a turn without a real number as none', () => {
    const odd = [null, 'x', 1.5, -1, { toString: () => { throw new Error('odd') } }]
    for (const turn of odd) expect(read([event('turn/start', { turn })]).turn).toBe(0)
  })

  it('can be stored and read again', () => {
    const state = read([event('turn/start', { turn: 1 }), call('a', 'write', { file_path: 'plan.md' }), answer('a'), call('b', 'write', { file_path: 'b.md' })])
    const again = fold.stateSchema.parse(JSON.parse(JSON.stringify(state)))
    expect(paths(read([answer('b')], again))).toEqual(['C:\\work\\plan.md', 'C:\\work\\b.md'])
  })
})

describe('what a person would open', () => {
  it('tells results from helper files', () => {
    const cwd = 'C:\\Users\\Public\\Temp\\work'
    for (const name of ['plan.pdf', 'Photo.JPG', 'sub\\table.xlsx', 'song.mp3', 'page.html']) expect(isResult(`${cwd}\\${name}`, cwd), name).toBe(true)
    for (const name of ['make.py', 'package.json', '.cache\\a.png', 'node_modules\\x\\readme.md', 'temp\\a.pdf', 'pdf']) expect(isResult(`${cwd}\\${name}`, cwd), name).toBe(false)
  })
})
