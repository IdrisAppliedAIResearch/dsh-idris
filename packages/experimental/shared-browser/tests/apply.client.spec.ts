// @vitest-environment jsdom
/** What the plugin adds to DSH, and that all of it goes away again. */
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ShortcutCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { SidebarRightCloseHandler } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { SidebarRightTabRegistry } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/tab-registry.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserRowInjected } from '../src/client/chat/BrowserRow.tsx'
import { apply, inject } from '../src/client/index.ts'
import { BROWSER_TOOLS } from '../src/log.ts'
import { BrowserView } from '../src/client/model/view.ts'
import type { BrowserToggleInjected } from '../src/client/header/BrowserToggle.tsx'
import type { BrowserInjected } from '../src/client/view/face.ts'

const session = 'session' as SessionId
let coarse = false

async function start({ builtIn = false, dark = false } = {}) {
  const ctx = new Context()
  const tabs = new SidebarRightTabRegistry(ctx)
  const entries: { name: string; key: string; inject: (session: SessionId) => unknown }[] = []
  const commands: ShortcutCommand[] = []
  const words: string[] = []
  const events = createSnapshotStore<object>({ entries: [], revision: 0, change: { kind: 'replace', entries: [] } })
  /** What the host says about the browser; nothing before it has. */
  const past = createSnapshotStore<object | undefined>(undefined)
  const mounted = createSnapshotStore<SessionId | undefined>(session)
  const list = createSnapshotStore<object>({ byId: {}, phase: 'pending' })
  const lifetime = new AbortController()
  let open: { id: string; kind: string }[] = []
  let closed: SidebarRightCloseHandler | undefined
  const sidebarRight = {
    mounted, openTabs: createSnapshotStore<object>([]), focusedTarget: vi.fn((): unknown => undefined), close: vi.fn(),
    tabsIn: () => open, openTabIn: vi.fn(), focus: vi.fn(), isExpanded: vi.fn(() => false),
    toggleExpanded: vi.fn(), commandTarget: vi.fn(), openTabFromTarget: vi.fn(),
    tabDomain: { occurrence: () => ({ signal: lifetime.signal }) },
    registerCloseHandler: (_kind: string, handler: SidebarRightCloseHandler) => { closed = handler; return () => { closed = undefined } },
  }
  const connection = { openWebSocket: vi.fn(() => ({ readyState: 0, addEventListener: () => {}, close: () => {}, send: () => {} })) }
  const uiWorkspace = {
    openSession: vi.fn((next: SessionId | { readonly childSessionId: SessionId }) => { mounted.set(typeof next === 'string' ? next : next.childSessionId) }),
  }
  const children = new Map<string, object>()
  let scheme = dark ? 'dark' : 'light'
  const remove = <T>(from: T[], value: T): void => { from.splice(from.indexOf(value), 1) }
  ctx.provide('sidebarRightTabs', tabs)
  ctx.provide('sidebarRight', sidebarRight as never)
  ctx.provide('connection', connection as never)
  ctx.provide('uiWorkspace' as never, uiWorkspace as never)
  ctx.provide('sessions', {
    binding: () => ({ eventSource: events, session: { projections: { faceOf: (key: string) => key === 'sharedBrowser' ? past : undefined } } }), list,
    // The parent's list of its subagents arrives only when it is asked for.
    refreshProjections: vi.fn(async (parent: SessionId) => { children.set('child', { parentSessionId: parent, childSessionId: 'child', mode: 'continuable' }) }),
    subagentAddress: (id: SessionId) => children.get(id),
  } as never)
  ctx.provide('theme', { getTheme: () => ({ active: { colorScheme: scheme } }) } as never)
  ctx.provide('locale', { bind: () => (key: string) => key, register: (name: string) => { words.push(name); return () => { remove(words, name) } } } as never)
  ctx.provide('slots', {
    inject: (_name: string, register: () => () => void) => register(),
    register: (entry: typeof entries[number]) => { entries.push(entry); return () => { remove(entries, entry) } },
  } as never)
  ctx.provide('shortcuts', {
    catalog: { getSnapshot: () => builtIn ? [{ id: 'browser.new' }] : [] },
    register: (command: ShortcutCommand) => { commands.push(command); return () => { remove(commands, command) } },
  } as never)
  const fiber = await ctx.plugin({ inject, apply })
  return {
    ctx, past, tabs, entries, commands, words, sidebarRight, connection, uiWorkspace, mounted, list, lifetime,
    entry: (name: string, key?: string) => entries.find(entry => entry.name === name && (key === undefined || entry.key === key))!,
    opens: () => { events.set({ change: { kind: 'append', entries: [{ event: { type: 'tool/call', data: { name: 'browser_open' } } }] } }) },
    turns: (next: 'light' | 'dark') => {
      scheme = next
      ctx.emit('theme/change', ctx.theme.getTheme())
    },
    has: (tab: typeof open) => { open = tab },
    closes: () => { closed?.(session, open[0] as never) },
    stop: async () => { await fiber.dispose() },
  }
}

beforeEach(() => {
  coarse = false
  localStorage.clear()
  vi.stubGlobal('matchMedia', () => ({ matches: coarse }))
})
afterEach(() => {
  window.history.replaceState(null, '', '/')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('is the only "Browser" in the sidebar, also beside DSH\'s own, and leaves nothing behind', async () => {
  const dsh = await start()
  dsh.tabs.register({ id: 'built-in', kind: 'browser', priority: 'builtin', title: () => 'Browser', guide: [{ id: 'new', order: 30, title: () => 'Browser' }] })
  expect(dsh.tabs.guide().map(entry => entry.providerId)).toEqual(['@deepseek-ai/dsh-shared-browser'])
  expect(dsh.tabs.get('browser')?.multiple).toBeUndefined()
  expect(dsh.entries.map(({ name }) => name)).toEqual(['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title', 'conversation.session.header.utilities', ...BROWSER_TOOLS.map(() => 'tool.call.toolview')])
  expect([dsh.commands.length, dsh.words]).toEqual([1, ['sharedBrowser']])
  await dsh.stop()
  expect(dsh.tabs.get('browser')?.id).toBe('built-in')
  expect([dsh.entries, dsh.commands, dsh.words]).toEqual([[], [], []])
})

it('uses the shortcut that DSH already has', async () => {
  const dsh = await start({ builtIn: true })
  expect(dsh.commands).toEqual([])
  await dsh.stop()
})

it('gives body and title of a tab the same view, until the tab is gone', async () => {
  const dsh = await start()
  const [body, title] = ['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title'].map(name => dsh.entry(name).inject(session) as BrowserInjected)
  const view = body!.view('tab')
  expect(title!.keyedHooks.browser('tab')).toBe(view.state)
  view.attach({ picture: () => {}, mark: () => {} })
  expect(dsh.connection.openWebSocket).toHaveBeenCalledWith('/api/shared-browser?session=session')
  dsh.lifetime.abort()
  expect(body!.view('tab')).not.toBe(view)
  await dsh.stop()
})

it('tells every view the theme that DSH shows, at first and after each change', async () => {
  const dsh = await start({ dark: true })
  const { view } = dsh.entry('sidebar.right.pane.tab').inject(session) as BrowserInjected
  const shade = vi.spyOn(BrowserView.prototype, 'shade')
  const [one, two] = [view('one'), view('two')]
  expect(shade.mock.calls).toEqual([[true], [true]])
  dsh.turns('light')
  expect(shade.mock.contexts.slice(2)).toEqual([one, two])
  expect(shade.mock.calls.slice(2)).toEqual([[false], [false]])
  await dsh.stop()
  dsh.turns('dark')
  expect(shade).toHaveBeenCalledTimes(4)
})

it('opens by itself once, and never again after the person has closed it', async () => {
  const dsh = await start()
  dsh.opens()
  dsh.opens()
  expect(dsh.sidebarRight.openTabIn).toHaveBeenCalledTimes(1)
  await dsh.stop()
  localStorage.clear()
  const again = await start()
  again.closes()
  again.opens()
  expect(again.sidebarRight.openTabIn).not.toHaveBeenCalled()
  await again.stop()
})

it('does not open by itself for a finger or where it would cover the chat', async () => {
  coarse = true
  const phone = await start()
  phone.opens()
  expect(phone.sidebarRight.openTabIn).not.toHaveBeenCalled()
  await phone.stop()
  coarse = false
  vi.stubGlobal('innerWidth', 700)
  const narrow = await start()
  narrow.opens()
  expect(narrow.sidebarRight.openTabIn).not.toHaveBeenCalled()
  await narrow.stop()
})

it('comes to the front from a row, wherever its tab is', async () => {
  const dsh = await start()
  const { openBrowser } = dsh.entry('tool.call.toolview', 'browser_wait').inject(session) as BrowserRowInjected
  openBrowser()
  expect(dsh.sidebarRight.openTabIn).toHaveBeenCalledWith(session, 'browser')
  dsh.has([{ id: 'tab', kind: 'browser' }])
  openBrowser()
  expect(dsh.sidebarRight.focus).toHaveBeenCalledWith('tab')
  expect(dsh.sidebarRight.toggleExpanded).toHaveBeenCalledTimes(1)
  await dsh.stop()
})

describe('the button in the header', () => {
  const withButton = async () => {
    const dsh = await start()
    const button = dsh.entry('conversation.session.header.utilities').inject(session) as BrowserToggleInjected
    const { front } = dsh.entry('sidebar.right.pane.tab').inject(session) as BrowserInjected
    return { dsh, button, front, shown: () => button.hooks.shown.getSnapshot().has(session) }
  }

  it('opens the browser, and hides the sidebar when the browser is in front there', async () => {
    const { dsh, button, front, shown } = await withButton()
    button.toggle()
    expect(dsh.sidebarRight.openTabIn).toHaveBeenCalledWith(session, 'browser')
    const [first, second] = [front(document.createElement('div')), front(document.createElement('div'))]
    dsh.sidebarRight.focusedTarget.mockReturnValue({ host: 'dock', tabId: 'tab' })
    first()
    expect(shown()).toBe(true)
    dsh.sidebarRight.isExpanded.mockReturnValue(true)
    button.toggle()
    expect(dsh.sidebarRight.toggleExpanded).toHaveBeenCalledTimes(1)
    expect(dsh.sidebarRight.openTabIn).toHaveBeenCalledTimes(1)
    second()
    expect(shown()).toBe(false)
    await dsh.stop()
  })

  it('closes a browser that floats over the chat, and leaves the sidebar as it is', async () => {
    const { dsh, button, front } = await withButton()
    front(document.createElement('div'))
    dsh.sidebarRight.focusedTarget.mockReturnValue({ host: 'float', tabId: 'tab' })
    button.toggle()
    expect(dsh.sidebarRight.close).toHaveBeenCalledWith('tab')
    expect(dsh.sidebarRight.toggleExpanded).not.toHaveBeenCalled()
    await dsh.stop()
  })

  it('knows the conversation again after a reload', async () => {
    const { dsh, button } = await withButton()
    expect(button.known()).toBe(false)
    button.remember()
    await dsh.stop()
    const again = await withButton()
    expect(again.button.known()).toBe(true)
    await again.dsh.stop()
  })
})

it('is one of the artifacts where there is a place for them, and stands alone again without it', async () => {
  const dsh = await start()
  const joined = () => (dsh.entry('conversation.session.header.utilities').inject(session) as BrowserToggleInjected).hooks.joined.getSnapshot()
  expect(joined()).toBe(false)
  const added: { kind: string; state: (session: SessionId) => { getSnapshot: () => object } }[] = []
  const away = vi.fn()
  const place = await dsh.ctx.plugin({
    apply: (ctx: Context) => {
      ctx.provide('artifacts' as never, { add: (source: typeof added[number]) => { added.push(source); return away } } as never)
    },
  })
  await vi.waitFor(() => { expect(joined()).toBe(true) })
  const state = added[0]!.state(session)
  expect([added.length, added[0]!.kind, state.getSnapshot()]).toEqual([1, 'browser', { present: false, waiting: false }])
  dsh.past.set({ used: true, waiting: true, url: 'https://www.shop.example/a' })
  expect(state.getSnapshot()).toEqual({ present: true, waiting: true, detail: 'shop.example' })
  expect(state.getSnapshot()).toBe(state.getSnapshot())
  await place.dispose()
  await vi.waitFor(() => { expect(joined()).toBe(false) })
  expect(away).toHaveBeenCalledTimes(1)
  await dsh.stop()
})

it('leads from a row of a subagent beside the chat to the subagent and its browser', async () => {
  const dsh = await start()
  const { openBrowser } = dsh.entry('tool.call.toolview', 'browser_wait').inject('child' as SessionId) as BrowserRowInjected
  openBrowser()
  expect(dsh.uiWorkspace.openSession).toHaveBeenCalledWith({ parentSessionId: session, childSessionId: 'child', mode: 'unknown' })
  await vi.waitFor(() => { expect(dsh.sidebarRight.openTabIn).toHaveBeenCalledWith('child', 'browser') })
  await dsh.stop()
})

it('follows a link to the browser of a subagent, which DSH does not list', async () => {
  window.history.replaceState(null, '', '/?browser=child&parent=boss&a=1')
  const dsh = await start()
  dsh.list.set({ byId: { boss: {} }, phase: 'ready' })
  await vi.waitFor(() => { expect(dsh.sidebarRight.openTabIn).toHaveBeenCalledWith('child', 'browser') })
  expect(dsh.uiWorkspace.openSession.mock.calls).toEqual([[{ parentSessionId: 'boss', childSessionId: 'child', mode: 'continuable' }]])
  expect(window.location.search).toBe('?a=1')
  await dsh.stop()
})

it('shows DSH as usual when the parent in a link does not exist', async () => {
  window.history.replaceState(null, '', '/?browser=child&parent=gone')
  const dsh = await start()
  dsh.list.set({ byId: {}, phase: 'ready' })
  await vi.waitFor(() => { expect(window.location.search).toBe('') })
  expect(dsh.uiWorkspace.openSession).not.toHaveBeenCalled()
  await dsh.stop()
})

it('follows a link from outside as soon as DSH knows the conversation', async () => {
  window.history.replaceState(null, '', '/?a=1&browser=other')
  const dsh = await start()
  expect(dsh.uiWorkspace.openSession).not.toHaveBeenCalled()
  dsh.list.set({ byId: { other: {} }, phase: 'ready' })
  expect(dsh.uiWorkspace.openSession).toHaveBeenCalledWith('other')
  await vi.waitFor(() => { expect(dsh.sidebarRight.openTabIn).toHaveBeenCalledWith('other', 'browser') })
  expect(window.location.search).toBe('?a=1')
  await dsh.stop()
})

it('shows DSH as usual when the conversation of a link does not exist', async () => {
  window.history.replaceState(null, '', '/?browser=gone')
  const dsh = await start()
  dsh.list.set({ byId: {}, phase: 'ready' })
  expect(dsh.uiWorkspace.openSession).not.toHaveBeenCalled()
  expect(window.location.search).toBe('')
  await dsh.stop()
})
