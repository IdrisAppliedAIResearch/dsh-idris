/** Opening by itself, and links from outside. */
import { describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { whenPageOpens, type LiveEvents } from '../src/client/auto-open.ts'
import { readLink } from '../src/client/link-in.ts'
import { Remembered } from '../src/client/remembered.ts'

const [one, two] = ['one' as SessionId, 'two' as SessionId]

describe('opening by itself', () => {
  function source() {
    let listener = (): void => {}
    let change: ReturnType<LiveEvents['getSnapshot']>['change'] = { kind: 'replace', entries: [] }
    const events: LiveEvents = {
      getSnapshot: () => ({ change }),
      subscribe: (added) => {
        listener = added
        return () => { listener = () => {} }
      },
    }
    const call = (name: string) => ({ event: { type: 'tool/call', data: { name } } })
    return { events, tell: (kind: string, name: string) => { change = { kind, entries: [call(name)] }; listener() } }
  }

  it('follows what happens now, not what is loaded from the past', () => {
    const { events, tell } = source()
    const opened = vi.fn()
    const stop = whenPageOpens(events, opened)
    for (const kind of ['replace', 'prepend']) tell(kind, 'browser_open')
    tell('append', 'browser_find')
    expect(opened).not.toHaveBeenCalled()
    tell('append', 'browser_open')
    expect(opened).toHaveBeenCalledTimes(1)
    stop()
    tell('append', 'browser_open')
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it('happens once per conversation, also after a reload', () => {
    const kept = new Map<string, string>()
    const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value) } }
    const shown = new Remembered(storage, 'shown')
    expect([shown.add(one), shown.add(one), shown.add(two)]).toEqual([true, false, true])
    expect(new Remembered(storage, 'shown').add(one)).toBe(false)
    expect([new Remembered(storage, 'shown').has(two), new Remembered(storage, 'other').has(two)]).toEqual([true, false])
  })

  it('works without a place to remember, and with a damaged one', () => {
    const full = { getItem: () => '{', setItem: () => { throw new Error('full') } }
    for (const storage of [undefined, full]) {
      const shown = new Remembered(storage, 'shown')
      expect([shown.add(one), shown.add(one)]).toEqual([true, false])
    }
  })
})

describe('a link from outside', () => {
  it('names the conversation and leaves the rest of the address', () => {
    expect(readLink('https://pc.example/dsh/?a=1&browser=session-7#x')).toEqual({ session: 'session-7', rest: '/dsh/?a=1#x' })
    expect(readLink('https://pc.example/?browser=child&parent=boss')).toEqual({ session: 'child', parent: 'boss', rest: '/' })
    // A parameter of this name that belongs to something else stays.
    expect(readLink('https://pc.example/dsh/?a=1&parent=boss')).toBeUndefined()
  })
})
