/**
 * Input-attention signal: the title badge, chime, and notification fire only
 * while at least one user input is pending and the user is not looking at the
 * page; the capability assembly (chime synthesis, notification gating)
 * degrades cleanly on unsupported platforms.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  type AttentionDeps,
  browserAttentionDeps,
  createAttentionChime,
  createBrowserNotificationDep,
  createInputAttention,
  type LiveNotification,
  platformAttentionDeps,
} from '../src/client/attention.ts'

interface State {
  title: string
  looking: boolean
  soundCalls: number
  closed: number
  notifications: string[]
  visibilitySubs: Array<() => void>
  visibilityDisposed: boolean
  soundThrows: boolean
  notifyThrows: boolean
}

function fakeDeps(state: State): AttentionDeps {
  return {
    title: () => state.title,
    setTitle: (title) => { state.title = title },
    isLooking: () => state.looking,
    onVisibility: (callback) => {
      state.visibilitySubs.push(callback)
      return () => { state.visibilityDisposed = true }
    },
    playSound: () => {
      if (state.soundThrows) throw new Error('no audio')
      state.soundCalls += 1
    },
    notify: (title) => {
      if (state.notifyThrows) throw new Error('no notifications')
      state.notifications.push(title)
      return { close: () => { state.closed += 1 } } satisfies LiveNotification
    },
  }
}

function fresh(initialTitle = 'Base'): State {
  return {
    title: initialTitle,
    looking: true,
    soundCalls: 0,
    closed: 0,
    notifications: [],
    visibilitySubs: [],
    visibilityDisposed: false,
    soundThrows: false,
    notifyThrows: false,
  }
}

describe('createInputAttention', () => {
  it('stays silent while the user is looking at the page', () => {
    const state = fresh()
    const attention = createInputAttention(fakeDeps(state))
    attention.begin()
    expect(state.title).toBe('Base')
    expect(state.soundCalls).toBe(0)
    expect(state.notifications).toEqual([])
    attention.end()
    expect(state.title).toBe('Base')
  })

  it('raises the badge, chime, and notification while the user is away', () => {
    const state = fresh()
    state.looking = false
    const attention = createInputAttention(fakeDeps(state))
    attention.begin()
    expect(state.title).toBe('\u23F3 Base')
    expect(state.soundCalls).toBe(1)
    expect(state.notifications).toEqual(['Base'])
    attention.end()
    expect(state.title).toBe('Base')
    expect(state.closed).toBe(1)
  })

  it('shares one live signal across concurrent inputs', () => {
    const state = fresh()
    state.looking = false
    const attention = createInputAttention(fakeDeps(state))
    attention.begin()
    attention.begin()
    expect(state.soundCalls).toBe(1)
    expect(state.notifications).toHaveLength(1)
    attention.end()
    expect(state.title).toBe('\u23F3 Base')
    attention.end()
    expect(state.title).toBe('Base')
    expect(state.closed).toBe(1)
  })

  it('re-evaluates on visibility transitions and re-raises on a new episode', () => {
    const state = fresh()
    const attention = createInputAttention(fakeDeps(state))
    attention.begin()
    // The user leaves: the visibility callback shows the signal.
    state.looking = false
    for (const subscribe of state.visibilitySubs) subscribe()
    expect(state.title).toBe('\u23F3 Base')
    expect(state.soundCalls).toBe(1)
    // The user returns: the badge lifts and the notification closes.
    state.looking = true
    for (const subscribe of state.visibilitySubs) subscribe()
    expect(state.title).toBe('Base')
    expect(state.closed).toBe(1)
    // A new input while away raises the signal again; both begins must end
    // before the shared signal clears.
    state.looking = false
    attention.begin()
    expect(state.soundCalls).toBe(2)
    attention.end()
    expect(state.title).toBe('\u23F3 Base')
    attention.end()
    expect(state.title).toBe('Base')
  })

  it('restores the captured title, not a title changed while badged', () => {
    const state = fresh()
    state.looking = false
    const attention = createInputAttention(fakeDeps(state))
    attention.begin()
    state.title = 'Changed'
    attention.end()
    expect(state.title).toBe('Base')
  })

  it('tolerates a chime or notification capability that throws', () => {
    const state = fresh()
    state.looking = false
    state.soundThrows = true
    state.notifyThrows = true
    const attention = createInputAttention(fakeDeps(state))
    expect(() => {
      attention.begin()
      attention.end()
    }).not.toThrow()
    expect(state.title).toBe('Base')
  })

  it('never counts below zero and teardown unsubscribes the visibility source', () => {
    const state = fresh()
    state.looking = false
    const attention = createInputAttention(fakeDeps(state))
    expect(() => { attention.end() }).not.toThrow()
    attention.begin()
    attention.dispose()
    expect(state.title).toBe('Base')
    expect(state.closed).toBe(1)
    expect(state.visibilityDisposed).toBe(true)
    // Teardown unsubscribes: later visibility callbacks no longer re-arm.
    for (const subscribe of state.visibilitySubs) subscribe()
    expect(state.soundCalls).toBe(1)
    expect(state.title).toBe('Base')
  })
})

describe('createBrowserNotificationDep', () => {
  function makeCtor(permission: 'default' | 'granted' | 'denied') {
    const live: string[] = []
    const ctor = class {
      constructor(title: string) {
        if (permission === 'granted') live.push(title)
        if (permission === 'granted' && title === 'boom') throw new Error('no notifications')
      }
      close = (): void => undefined
    }
    Object.defineProperty(ctor, 'permission', { value: permission })
    Object.defineProperty(ctor, 'requestPermission', { value: vi.fn().mockResolvedValue('granted') })
    return { ctor: ctor as unknown as Parameters<typeof createBrowserNotificationDep>[0]['ctor'], live }
  }

  it('is absent without the constructor or outside a secure context', () => {
    expect(createBrowserNotificationDep({ isSecureContext: true, ctor: undefined })).toBeUndefined()
    expect(createBrowserNotificationDep({ isSecureContext: false, ctor: makeCtor('granted').ctor })).toBeUndefined()
  })

  it('requests permission once for the default state and keeps the chime-only path', () => {
    const { ctor: c } = makeCtor('default')
    expect(createBrowserNotificationDep({ isSecureContext: true, ctor: c })).toBeUndefined()
    expect((c as unknown as { requestPermission: ReturnType<typeof vi.fn> }).requestPermission).toHaveBeenCalledTimes(1)
  })

  it('returns nothing when the permission was denied', () => {
    const { ctor: c } = makeCtor('denied')
    expect(createBrowserNotificationDep({ isSecureContext: true, ctor: c })).toBeUndefined()
  })

  it('hands back a notification when granted and survives a throwing constructor', () => {
    const { ctor: c, live } = makeCtor('granted')
    const dep = createBrowserNotificationDep({ isSecureContext: true, ctor: c })
    expect(dep?.('Base')).toBeDefined()
    expect(live).toEqual(['Base'])
    expect(dep?.('boom')).toBeUndefined()
  })
})

describe('createAttentionChime', () => {
  function fakeAudioContext(resume: () => unknown) {
    const calls: string[] = []
    return {
      calls,
      audio: {
        state: 'suspended',
        resume,
        currentTime: 0,
        destination: {},
        createOscillator: () => ({
          type: '',
          frequency: { value: 0 },
          connect: () => { calls.push('osc.connect') },
          start: () => { calls.push('osc.start') },
          stop: () => { calls.push('osc.stop') },
        }),
        createGain: () => ({
          gain: {
            value: 0,
            setValueAtTime: () => { calls.push('gain.set') },
            exponentialRampToValueAtTime: () => { calls.push('gain.ramp') },
          },
          connect: () => { calls.push('gain.connect') },
        }),
      } as unknown as AudioContext,
    }
  }

  it('is absent without an AudioContext', () => {
    expect(createAttentionChime(undefined)).toBeUndefined()
  })

  it('plays two tones and contains a rejecting resume', () => {
    const { calls, audio } = fakeAudioContext(() => Promise.reject(new Error('x')))
    const chime = createAttentionChime(audio)
    expect(chime).toBeInstanceOf(Function)
    expect(() => chime!()).not.toThrow()
    expect(calls.filter(call => call === 'osc.start')).toHaveLength(2)
    expect(calls.filter(call => call === 'osc.stop')).toHaveLength(2)
    // A void resume takes the non-Promise branch.
    const voidResume = fakeAudioContext(() => undefined)
    const voidChime = createAttentionChime(voidResume.audio)
    expect(() => voidChime!()).not.toThrow()
  })
})

describe('platformAttentionDeps', () => {
  function fakeDocument(title = 'App') {
    const events = new Map<string, Set<() => void>>()
    return {
      events,
      doc: {
        title,
        visibilityState: 'visible',
        hasFocus: () => true,
        addEventListener: (type: string, callback: () => void) => {
          events.set(type, new Set([...(events.get(type) ?? []), callback]))
        },
        removeEventListener: (type: string, callback: () => void) => {
          events.get(type)?.delete(callback)
        },
      } as unknown as Document,
    }
  }

  function fakeWindow(overrides: Record<string, unknown> = {}): Window & { events: Map<string, Set<() => void>> } {
    const events = new Map<string, Set<() => void>>()
    return {
      isSecureContext: false,
      addEventListener: (type: string, callback: () => void) => {
        events.set(type, new Set([...(events.get(type) ?? []), callback]))
      },
      removeEventListener: (type: string, callback: () => void) => {
        events.get(type)?.delete(callback)
      },
      ...overrides,
      events,
    } as unknown as Window & { events: Map<string, Set<() => void>> }
  }

  it('omits the chime and notification on a bare platform and wires the badge and visibility', () => {
    const { doc, events } = fakeDocument()
    const win = fakeWindow()
    const deps = platformAttentionDeps(doc, win)
    expect(deps.playSound).toBeUndefined()
    expect(deps.notify).toBeUndefined()
    expect(deps.title()).toBe('App')
    deps.setTitle('New')
    expect((doc as { title: string }).title).toBe('New')
    expect(deps.isLooking()).toBe(true)
    const dispose = deps.onVisibility(() => undefined)
    expect(events.get('visibilitychange')?.size).toBe(1)
    expect(win.events.get('focus')?.size).toBe(1)
    expect(win.events.get('blur')?.size).toBe(1)
    dispose()
    expect(events.get('visibilitychange')?.size).toBe(0)
    expect(win.events.get('focus')?.size).toBe(0)
    expect(win.events.get('blur')?.size).toBe(0)
  })

  it('reports not-looking when the page is hidden or unfocused', () => {
    const { doc } = fakeDocument()
    const deps = platformAttentionDeps(doc, fakeWindow())
    ;(doc as { visibilityState: string }).visibilityState = 'hidden'
    expect(deps.isLooking()).toBe(false)
    ;(doc as { visibilityState: string }).visibilityState = 'visible'
    ;(doc as { hasFocus(): boolean }).hasFocus = () => false
    expect(deps.isLooking()).toBe(false)
  })

  it('adds a chime when a webkit AudioContext constructor is offered', () => {
    const instance: unknown = {}
    const webkitAudioContext = vi.fn(function () { return instance })
    const { doc } = fakeDocument()
    const deps = platformAttentionDeps(doc, fakeWindow({ webkitAudioContext }))
    expect(webkitAudioContext).toHaveBeenCalledTimes(1)
    expect(typeof deps.playSound).toBe('function')
  })

  it('adds a notification capability for a granted secure context', () => {
    const live: string[] = []
    const Notification = class {
      constructor(title: string) {
        live.push(title)
      }
      close = (): void => undefined
    }
    Object.defineProperty(Notification, 'permission', { value: 'granted' })
    const { doc } = fakeDocument()
    const deps = platformAttentionDeps(doc, fakeWindow({ isSecureContext: true, Notification }))
    expect(deps.notify?.('Base')).toBeDefined()
    expect(live).toEqual(['Base'])
  })
})

describe('browserAttentionDeps', () => {
  it('degrades to inert no-op deps outside a browser', () => {
    const deps = browserAttentionDeps()
    expect(deps.title()).toBe('')
    expect(deps.isLooking()).toBe(false)
    const attention = createInputAttention(deps)
    expect(() => {
      attention.begin()
      attention.end()
      attention.dispose()
    }).not.toThrow()
  })
})
