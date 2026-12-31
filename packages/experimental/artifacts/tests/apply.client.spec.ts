// @vitest-environment jsdom
/** What opens by itself and what does not, the dot, and the way through the window. */
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply, inject, type ArtifactsService } from '../src/client/index.ts'
import type { ButtonInjected } from '../src/client/view/ArtifactsButton.tsx'
import type { FileHeadInjected } from '../src/client/view/FileHead.tsx'
import type { PictureInjected } from '../src/client/view/PictureTab.tsx'
import type { MadeView } from '../src/types.ts'

const [one, two] = ['one' as SessionId, 'two' as SessionId]
const cwd = 'C:/work'
const addressOf = (name: string): string => `dsh-resource://file/session/one/${name}`
interface Tab { id: string; kind: string; contentId: string }
interface Entry { readonly name: string; readonly key?: string; readonly inject: (session: SessionId) => unknown }

let coarse = false
let stops: (() => Promise<void>)[] = []

/** DSH's right sidebar, as far as it matters here: tabs, the one in front, and open or not. */
function sidebar() {
  const mounted = createSnapshotStore<SessionId | undefined>(one)
  const openTabs = createSnapshotStore<readonly Tab[]>([])
  const panel = document.body.appendChild(document.createElement('div'))
  panel.setAttribute('data-sidebar-right-session', one)
  let count = 0
  const all = new Map<SessionId, { tabs: Tab[]; active?: string | undefined; expanded: boolean }>()
  const mine = (session = mounted.getSnapshot()!) => {
    const known = all.get(session) ?? { tabs: [], expanded: false }
    all.set(session, known)
    return known
  }
  const expand = (value: boolean): void => {
    mine().expanded = value
    panel.toggleAttribute('data-sidebar-right-open', value)
  }
  const show = (kind: string, contentId: string, replaceTab?: string): void => {
    const surface = mine()
    let tab = surface.tabs.find(other => other.contentId === contentId)
    if (tab === undefined) {
      tab = { id: `t${++count}`, kind, contentId }
      surface.tabs = replaceTab === undefined ? [...surface.tabs, tab] : surface.tabs.map(old => old.id === replaceTab ? tab! : old)
    }
    surface.active = tab.id
    expand(true)
    openTabs.set([...surface.tabs])
  }
  return {
    panel, mine, show,
    service: {
      mounted, openTabs, isExpanded: () => mine().expanded, tabsIn: (session: SessionId) => mine(session).tabs,
      active: () => mine().tabs.find(tab => tab.id === mine().active),
      openResource: vi.fn((address: string, { replaceTab }: { replaceTab?: string } = {}) => {
        show(address.includes('artifact-picture') ? 'artifact-picture' : 'text', address, replaceTab)
      }),
      toggleExpanded: vi.fn(() => { expand(!mine().expanded) }),
      close: vi.fn((id: string) => {
        mine().tabs = mine().tabs.filter(tab => tab.id !== id)
        openTabs.set([...mine().tabs])
      }),
    },
  }
}

/** The host's word about one conversation, and its live log. */
function conversation() {
  const made = createSnapshotStore<MadeView | undefined>(undefined)
  const log = createSnapshotStore<object>({ change: { kind: 'replace', entries: [] } })
  const event = (type: string, turn: number, kind = 'append'): void => { log.set({ change: { kind, entries: [{ event: { type, data: { turn } } }] } }) }
  const view = (): MadeView => made.getSnapshot() ?? { files: [], pictures: [] }
  return {
    made, log, event,
    file: (name: string, time: number, turn = 1, more: object = {}) => {
      made.set({ ...view(), files: [...view().files, { path: `${cwd}/${name}`, time, turn, ...more }] })
    },
    picture: (id: string, time: number, turn = 1) => {
      made.set({ ...view(), pictures: [...view().pictures, { picture: { attachmentId: id, mediaType: 'image/png' }, time, turn }] } as object as MadeView)
    },
  }
}

async function start(before: (talk: ReturnType<typeof conversation>) => void = (talk) => { talk.made.set({ files: [], pictures: [] }) }) {
  const ctx = new Context()
  const side = sidebar()
  const talks = new Map([[one, conversation()], [two, conversation()]])
  const talk = talks.get(one)!
  before(talk)
  const entries: Entry[] = []
  const gone = new Set<string>()
  const stat = vi.fn(async (_session: SessionId, path: string) => gone.has(path)
    ? { ok: false, error: { code: 'workspace-file/not-found' } } : { ok: true, value: { absolutePath: path } })
  const readBytes = vi.fn()
  ctx.provide('sidebarRight', side.service as never)
  ctx.provide('sidebarRightTabs', { register: () => () => {} } as never)
  ctx.provide('uiConversation', { imageUrl: async () => 'blob:x' } as never)
  ctx.provide('remote', { workspaceFiles: { stat, readBytes } } as never)
  ctx.provide('remote.workspaceFiles' as never, {} as never)
  ctx.provide('sessions', {
    list: createSnapshotStore({ byId: { one: { cwd }, two: { cwd } } }),
    binding: (session: SessionId) => {
      const { log, made } = talks.get(session)!
      return { eventSource: log, session: { projections: { faceOf: () => made } } }
    },
  } as never)
  ctx.provide('locale', { bind: () => (key: string) => key, register: () => () => {} } as never)
  ctx.provide('slots', {
    inject: (_name: string, register: () => () => void) => register(),
    register: (entry: Entry) => {
      entries.push(entry)
      return () => { entries.splice(entries.indexOf(entry), 1) }
    },
  } as never)
  const fiber = await ctx.plugin({ inject, apply })
  const from = (name: string, session = one): unknown => entries.find(entry => entry.name === name)!.inject(session)
  const button = from('conversation.session.header.utilities') as ButtonInjected
  const head = from('sidebar.right.tab.document.actions') as FileHeadInjected
  const stop = async (): Promise<void> => {
    await fiber.dispose()
    side.panel.remove()
  }
  stops.push(stop)
  await settled()
  return {
    ctx, side, talk, talks, entries, gone, stat, readBytes, button, head, from, stop,
    /** What the tabs show, the one in front marked, or nothing while the sidebar is closed. */
    tabs: () => {
      const { tabs, active, expanded } = side.mine()
      return expanded ? tabs.map(tab => `${tab.id === active ? '*' : ''}${tab.contentId.slice(tab.contentId.lastIndexOf('/') + 1)}`) : []
    },
    news: () => button.hooks.news.getSnapshot(), shown: () => button.hooks.shown.getSnapshot(),
    names: () => button.hooks.artifacts.getSnapshot().results.map(artifact => artifact.name),
    pick: async (name: string) => {
      head.refresh()
      head.open(head.hooks.artifacts.getSnapshot().results.find(artifact => artifact.name === name)!)
      await settled()
    },
  }
}

/** Everything that waits for something else is done. */
const settled = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve() }
/** The agent works for one turn and makes a file. */
async function turn(dsh: Awaited<ReturnType<typeof start>>, number: number, ...files: [name: string, time: number][]): Promise<void> {
  dsh.talk.event('turn/start', number)
  await settled()
  for (const [name, time] of files) dsh.talk.file(name, time, number)
  dsh.talk.event('turn/end', number)
  await settled()
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  coarse = false
  stops = []
  localStorage.clear()
  vi.stubGlobal('CSS', { escape: (text: string) => text })
  vi.stubGlobal('matchMedia', () => ({ matches: coarse }))
  vi.stubGlobal('innerWidth', 1200)
})
afterEach(async () => {
  for (const stop of stops) await stop()
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('at the end of a turn', () => {
  it('opens the newest result of this turn, and later ones take its place', async () => {
    const dsh = await start()
    await turn(dsh, 1, ['plan.pdf', 10], ['make.py', 20])
    expect(dsh.tabs()).toEqual(['*plan.pdf'])
    await turn(dsh, 2, ['chart.png', 30])
    expect(dsh.tabs()).toEqual(['*chart.png'])
    await turn(dsh, 3)
    expect(dsh.side.service.openResource).toHaveBeenCalledTimes(2)
    expect(dsh.news()).toBe(false)
  })

  it('opens also what the host finds a moment later, but not much later', async () => {
    const dsh = await start()
    await turn(dsh, 1)
    vi.advanceTimersByTime(3000)
    dsh.talk.file('late.pdf', 10)
    await settled()
    expect(dsh.tabs()).toEqual(['*late.pdf'])
    vi.advanceTimersByTime(9000)
    dsh.talk.file('later.pdf', 20)
    await settled()
    expect(dsh.tabs()).toEqual(['*late.pdf'])
    expect(dsh.news()).toBe(true)
  })

  it('replaces only what it has opened itself', async () => {
    const dsh = await start()
    await turn(dsh, 1, ['a.pdf', 10], ['b.pdf', 20])
    expect(dsh.tabs()).toEqual(['*b.pdf'])
    await dsh.pick('a.pdf')
    dsh.talk.file('late.pdf', 30)
    await settled()
    expect(dsh.tabs()).toEqual(['*a.pdf'])
  })

  it('does not take the place of what the person has brought to the front with the tabs or a link', async () => {
    const dsh = await start()
    await turn(dsh, 1, ['a.pdf', 10], ['b.pdf', 20])
    dsh.side.show('text', addressOf('a.pdf'))
    await settled()
    dsh.talk.file('late.pdf', 30)
    await settled()
    expect(dsh.tabs()).toEqual(['b.pdf', '*a.pdf'])
  })

  it('opens nothing when this turn has made nothing, although there is something older', async () => {
    const dsh = await start((talk) => { talk.file('old.pdf', 5) })
    await turn(dsh, 2)
    expect(dsh.tabs()).toEqual([])
  })

  it('never opens a web page that a program has made or loaded, nor something older in its place', async () => {
    const dsh = await start()
    for (const [name, more] of [['saved.html', { found: true }], ['HANDED.HTM', { found: true, presented: true }]] as const) {
      dsh.talk.event('turn/start', 1)
      dsh.talk.file('plan.pdf', 10)
      dsh.talk.file(name, 20, 1, more)
      dsh.talk.event('turn/end', 1)
      await settled()
      expect([dsh.tabs(), dsh.news()]).toEqual([[], true])
    }
    dsh.button.toggle()
    await settled()
    expect(dsh.tabs()).toEqual(['*HANDED.HTM'])
  })

  it('opens a web page that the agent has written itself, and every other file of a program', async () => {
    const dsh = await start()
    await turn(dsh, 1, ['page.html', 10])
    expect(dsh.tabs()).toEqual(['*page.html'])
    dsh.talk.event('turn/start', 2)
    dsh.talk.file('chart.png', 20, 2, { found: true })
    dsh.talk.event('turn/end', 2)
    await settled()
    expect(dsh.tabs()).toEqual(['*chart.png'])
    // Found a moment later, it does not push away what has opened.
    dsh.talk.file('late.html', 30, 2, { found: true })
    await settled()
    expect(dsh.tabs()).toEqual(['*chart.png'])
  })

  it('opens nothing for what was loaded from the past', async () => {
    const dsh = await start((talk) => { talk.file('old.pdf', 5) })
    dsh.talk.event('turn/end', 1, 'replace')
    await settled()
    expect([dsh.tabs(), dsh.news(), dsh.names()]).toEqual([[], false, ['old.pdf']])
  })

  it('stays closed when the person has closed the window meanwhile, and opens again in the next turn', async () => {
    const dsh = await start()
    await turn(dsh, 1, ['a.pdf', 10])
    dsh.talk.event('turn/start', 2)
    dsh.button.toggle()
    await settled()
    dsh.talk.file('b.pdf', 20, 2)
    dsh.talk.event('turn/end', 2)
    await settled()
    expect([dsh.tabs(), dsh.news()]).toEqual([[], true])
    await turn(dsh, 3, ['c.pdf', 30])
    expect(dsh.tabs()).toEqual(['*c.pdf'])
  })

  it('leaves the person alone who looks at something else there, or works in it', async () => {
    const dsh = await start()
    dsh.side.show('files', 'sidebar://files')
    await turn(dsh, 1, ['a.pdf', 10])
    expect([dsh.tabs(), dsh.news()]).toEqual([['*files'], true])
    dsh.button.toggle()
    await settled()
    expect(dsh.tabs()).toEqual(['files', '*a.pdf'])
    dsh.side.panel.appendChild(document.createElement('input')).focus()
    await turn(dsh, 2, ['b.pdf', 20])
    expect([dsh.tabs(), dsh.news()]).toEqual([['files', '*a.pdf'], true])
    dsh.side.panel.innerHTML = '<button data-artifact-list aria-expanded="true"></button>'
    await turn(dsh, 3, ['c.pdf', 30])
    expect(dsh.tabs()).toEqual(['files', '*a.pdf'])
    // The list is closed again. That its button still has the focus means nothing.
    const button = dsh.side.panel.querySelector('button')!
    button.setAttribute('aria-expanded', 'false')
    button.focus()
    await turn(dsh, 4, ['d.pdf', 40])
    expect(dsh.tabs()).toEqual(['files', '*d.pdf'])
  })

  it.each([['on a phone', true, 390], ['where the window would cover the chat', false, 700]])('only shows a dot %s', async (_where, finger, width) => {
    coarse = finger
    vi.stubGlobal('innerWidth', width)
    const dsh = await start()
    await turn(dsh, 1, ['a.pdf', 10])
    expect([dsh.tabs(), dsh.news()]).toEqual([[], true])
    dsh.button.toggle()
    await settled()
    expect([dsh.tabs(), dsh.news(), dsh.shown()]).toEqual([['*a.pdf'], false, true])
  })
})

describe('the dot', () => {
  it('is there again after a reload, for what was made meanwhile', async () => {
    coarse = true
    const dsh = await start((talk) => { talk.file('old.pdf', 5) })
    expect(dsh.news()).toBe(false)
    await dsh.stop()
    const again = await start((talk) => { talk.file('old.pdf', 5); talk.file('new.pdf', 9, 2) })
    expect(again.news()).toBe(true)
    again.head.refresh()
    expect(again.news()).toBe(false)
    await again.stop()
    expect((await start((talk) => { talk.file('new.pdf', 9, 2) })).news()).toBe(false)
  })

  it('does not come for helper files', async () => {
    coarse = true
    const dsh = await start()
    await turn(dsh, 1, ['make.py', 10])
    expect([dsh.news(), dsh.button.hooks.artifacts.getSnapshot().others.length]).toEqual([false, 1])
  })

  it('belongs to the conversation on the screen', async () => {
    coarse = true
    const dsh = await start()
    await turn(dsh, 1, ['a.pdf', 10])
    dsh.side.service.mounted.set(two)
    await settled()
    expect(dsh.news()).toBe(false)
    dsh.side.service.mounted.set(one)
    await settled()
    expect(dsh.news()).toBe(true)
  })
})

describe('the button', () => {
  it('closes the window, and opens it where it was', async () => {
    const dsh = await start()
    await turn(dsh, 1, ['a.pdf', 10], ['b.pdf', 20])
    await dsh.pick('a.pdf')
    dsh.button.toggle()
    await settled()
    expect([dsh.tabs(), dsh.shown()]).toEqual([[], false])
    dsh.button.toggle()
    await settled()
    expect(dsh.tabs()).toEqual(['*a.pdf'])
  })

  it('closes the window also when its file has just been deleted, and goes on with the newest', async () => {
    const dsh = await start()
    await turn(dsh, 1, ['a.pdf', 10], ['b.pdf', 20])
    dsh.gone.add(`${cwd}/b.pdf`)
    dsh.head.refresh()
    await settled()
    expect([dsh.names(), dsh.shown()]).toEqual([['a.pdf'], true])
    dsh.button.toggle()
    await settled()
    expect(dsh.tabs()).toEqual([])
    dsh.button.toggle()
    await settled()
    expect(dsh.tabs()).toEqual(['*a.pdf'])
  })

  it('closes a file that floats over the chat, and leaves the sidebar alone', async () => {
    const dsh = await start()
    await turn(dsh, 1, ['a.pdf', 10])
    const { id } = dsh.side.service.active()!
    document.body.insertAdjacentHTML('beforeend', `<div data-dockkit-float><div data-sidebar-right-tab="${id}"></div></div>`)
    dsh.side.service.toggleExpanded()
    await settled()
    expect(dsh.shown()).toBe(true)
    dsh.button.toggle()
    expect(dsh.side.service.close).toHaveBeenCalledWith(id)
  })

  it('leads to a helper file when there is nothing else', async () => {
    const dsh = await start((talk) => { talk.file('make.py', 1) })
    dsh.button.toggle()
    await settled()
    expect(dsh.tabs()).toEqual(['*make.py'])
  })
})

describe('what stands beside the files', () => {
  async function withBrowser(files: [string, number][] = [['a.pdf', 10]]) {
    const dsh = await start((talk) => { for (const [name, time] of files) talk.file(name, time) })
    const state = createSnapshotStore({ present: false, waiting: false })
    const open = vi.fn(() => { dsh.side.show('browser', 'sidebar://browser') })
    const leave = (dsh.ctx.get('artifacts') as ArtifactsService).add({
      kind: 'browser', icon: () => null, title: () => 'Browser', waiting: () => 'Waiting', state: () => state, open,
    })
    return { ...dsh, state, open, leave, extras: () => dsh.button.hooks.extras.getSnapshot().map(extra => extra.source.kind) }
  }

  it('is there as long as there is something to show', async () => {
    const dsh = await withBrowser()
    const told = vi.fn()
    const stop = dsh.button.hooks.extras.subscribe(told)
    expect(dsh.extras()).toEqual([])
    dsh.state.set({ present: true, waiting: false })
    expect([dsh.extras(), told.mock.calls.length]).toEqual([['browser'], 1])
    expect(dsh.button.hooks.extras.getSnapshot()).toBe(dsh.button.hooks.extras.getSnapshot())
    dsh.leave()
    expect(dsh.extras()).toEqual([])
    stop()
    dsh.state.set({ present: true, waiting: true })
    expect(told).toHaveBeenCalledTimes(2)
  })

  it('comes first when it waits for the person, and otherwise when there is nothing else', async () => {
    const dsh = await withBrowser()
    dsh.state.set({ present: true, waiting: false })
    dsh.button.toggle()
    await settled()
    expect(dsh.tabs()).toEqual(['*a.pdf'])
    dsh.button.toggle()
    await settled()
    dsh.state.set({ present: true, waiting: true })
    dsh.button.toggle()
    await settled()
    expect(dsh.tabs()).toEqual(['a.pdf', '*browser'])
    const empty = await withBrowser([])
    empty.state.set({ present: true, waiting: false })
    empty.button.toggle()
    expect(empty.open).toHaveBeenCalledTimes(1)
  })

  it('keeps its tab when a file is chosen, and the other way round', async () => {
    const dsh = await withBrowser([['a.pdf', 10], ['b.pdf', 20]])
    dsh.state.set({ present: true, waiting: false })
    dsh.head.openExtra(dsh.head.hooks.extras.getSnapshot()[0]!.source)
    await settled()
    await dsh.pick('a.pdf')
    await dsh.pick('b.pdf')
    expect(dsh.tabs()).toEqual(['browser', '*b.pdf'])
  })
})

it('changes quickly between conversations without mixing them up', async () => {
  const dsh = await start((talk) => { talk.file('a.pdf', 10) })
  dsh.talks.get(two)!.file('b.pdf', 10)
  const slow: ((answer: object) => void)[] = []
  dsh.stat.mockImplementation(() => new Promise((done) => { slow.push(done as never) }))
  for (const session of [two, one, two]) {
    dsh.side.service.mounted.set(session)
    dsh.talks.get(session)!.event('turn/start', 5)
  }
  // The turn of the conversation that has been left ends now.
  dsh.talk.file('c.pdf', 20, 5)
  dsh.talk.event('turn/end', 5)
  for (const done of slow) done({ ok: true, value: {} })
  await settled()
  expect(dsh.tabs()).toEqual([])
  const other = dsh.from('conversation.session.header.utilities', two) as ButtonInjected
  expect(other.hooks.artifacts.getSnapshot().results.map(made => made.name)).toEqual(['b.pdf'])
})

it('does not open in one conversation what belongs to another, even if both have ended the same turn', async () => {
  const dsh = await start()
  let answer = (_there: object): void => {}
  dsh.stat.mockImplementationOnce(() => new Promise((done) => { answer = done as never }))
  dsh.talk.file('a.pdf', 10, 5)
  dsh.side.service.mounted.set(two)
  await settled()
  dsh.talks.get(two)!.event('turn/end', 5)
  answer({ ok: true, value: {} })
  await settled()
  expect(dsh.side.service.openResource).not.toHaveBeenCalled()
})

it('takes a lost connection for no sign that a file is gone', async () => {
  const dsh = await start()
  dsh.stat.mockResolvedValue({ ok: false, error: { code: 'gateway/closed' } })
  await turn(dsh, 1, ['a.pdf', 10])
  expect(dsh.names()).toEqual(['a.pdf'])
})

it('reads a large file piece by piece, and does not mix two versions of it', async () => {
  const dsh = await start()
  const piece = (text: string, eof: boolean, version = 'v1') => ({ ok: true, value: { data: new TextEncoder().encode(text), eof, version } })
  dsh.readBytes.mockResolvedValueOnce(piece('ab', false)).mockResolvedValueOnce(piece('c', true))
  const { signal } = new AbortController()
  expect(await new Blob([...await dsh.head.read!('x', signal)]).text()).toBe('abc')
  expect(dsh.readBytes.mock.calls.map(call => (call[2] as { range: object }).range)).toEqual([{ offset: 0 }, { offset: 2 }])
  dsh.readBytes.mockResolvedValueOnce(piece('ab', false)).mockResolvedValueOnce(piece('c', true, 'v2'))
  await expect(dsh.head.read!('x', signal)).rejects.toThrow('changed')
  dsh.readBytes.mockResolvedValueOnce({ ok: false, error: { code: 'workspace-file/not-found' } })
  await expect(dsh.head.read!('x', signal)).rejects.toThrow('not-found')
})

it('gives a picture that is no file a tab of its own', async () => {
  const dsh = await start()
  dsh.talk.event('turn/start', 1)
  dsh.talk.picture('p1', 10)
  dsh.talk.event('turn/end', 1)
  await settled()
  const { contentId } = dsh.side.service.active()!
  expect(contentId).toBe('dsh-resource://artifact-picture/session/one/p1')
  expect((dsh.from('sidebar.right.pane.tab') as PictureInjected).pictureOf(contentId)).toBe('picture:p1')
  expect(dsh.shown()).toBe(true)
})

it('leaves nothing behind', async () => {
  const dsh = await start()
  expect(dsh.entries).toHaveLength(5)
  await dsh.stop()
  expect(dsh.entries).toEqual([])
})
