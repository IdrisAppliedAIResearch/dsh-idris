/** Page half of the shared browser: the tab "Browser" in the right sidebar and the browser tools' rows in the chat. */
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TabId } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { GuideArtworkBrowser, IconGlobeOutlineRegular, type IconProps } from '@deepseek-ai/dsh-client-ui-primitives'
import { BROWSER_TOOLS } from '../log.ts'
import { SHARED_BROWSER_PATH } from '../protocol.ts'
import type { SharedBrowserView } from '../types.ts'
import { whenPageOpens } from './auto-open.ts'
import { BrowserRow, type BrowserRowInjected } from './chat/BrowserRow.tsx'
import { byFinger } from './device.ts'
import { BrowserToggle, type BrowserToggleInjected } from './header/BrowserToggle.tsx'
import { readLink, type Link } from './link-in.ts'
import { NAMESPACE, en } from './locales.ts'
import { BrowserView } from './model/view.ts'
import { Remembered } from './remembered.ts'
import { siteOf } from './view/address.ts'
import { BrowserBody } from './view/BrowserBody.tsx'
import { BrowserTitle } from './view/BrowserTitle.tsx'
import type { BrowserInjected } from './view/face.ts'

/** Services that the page half needs. */
export const inject = ['slots', 'locale', 'connection', 'sessions', 'sidebarRight', 'sidebarRightTabs', 'shortcuts', 'theme']

const ID = '@deepseek-ai/dsh-shared-browser'
/**
 * The kind of DSH's own browser tab. As an extension this one takes its place,
 * so links from the chat open here and there is only one "Browser".
 */
const KIND = 'browser'
const SHORTCUT = 'browser.new' as ShortcutCommandId
/** Below this width the sidebar covers the chat, so it does not open by itself. The same number as in ui-sidebar-right. */
const BESIDE_THE_CHAT = 768
const UNUSED: SharedBrowserView = { used: false, waiting: false }

/**
 * Register the tab, its shortcut and the rows.
 * @param ctx - the page's root context.
 */
export function apply(ctx: Context): void {
  const t = ctx.locale.bind(NAMESPACE)
  const connection = ctx.get('connection') as ConnectionHandle
  // The untyped form takes a single language; all others fall back to it.
  ctx.effect(() => ctx.locale.register(NAMESPACE, 'en', en), 'shared-browser: words')

  const views = new Map<string, BrowserView>()
  ctx.effect(() => () => {
    for (const view of views.values()) view.dispose()
    views.clear()
  }, 'shared-browser: views')
  // What DSH shows, which may be another theme than the device's own.
  ctx.on('theme/change', (theme) => { for (const view of views.values()) view.shade(isDark(theme)) })
  const viewOf = (session: SessionId, key: string): BrowserView => {
    const name = JSON.stringify([session, key])
    const known = views.get(name)
    if (known !== undefined) return known
    const path = `${SHARED_BROWSER_PATH}?session=${encodeURIComponent(session)}`
    // The type of DSH's socket knows text only. What it returns in a page is the browser's own WebSocket, which takes both.
    const view = new BrowserView(() => connection.openWebSocket(path) as WebSocket)
    view.shade(isDark(ctx.theme.getTheme()))
    views.set(name, view)
    ctx.sidebarRight.tabDomain.occurrence(session, { id: key as TabId }).signal.addEventListener('abort', () => {
      view.dispose()
      views.delete(name)
    }, { once: true })
    return view
  }
  /** What the whole log of a conversation tells about its browser. The host reads it; a page has loaded a part of it only. */
  const past = (session: SessionId): ObservableSnapshot<SharedBrowserView> => {
    const face = ctx.sessions.binding(session)?.session.projections.faceOf('sharedBrowser')
    return {
      getSnapshot: () => face?.getSnapshot() as SharedBrowserView | undefined ?? UNUSED,
      subscribe: listener => face?.subscribe(listener) ?? (() => {}),
    }
  }
  /** The conversations whose browser can be seen, with the elements of its tabs. */
  const inFront = createSnapshotStore<ReadonlyMap<SessionId, readonly HTMLElement[]>>(new Map())
  const setFront = (session: SessionId, change: (elements: readonly HTMLElement[]) => readonly HTMLElement[]): void => {
    const next = new Map(inFront.getSnapshot())
    const elements = change(next.get(session) ?? [])
    if (elements.length === 0) next.delete(session)
    else next.set(session, elements)
    inFront.set(next)
  }
  const injected = (session: SessionId): BrowserInjected => ({
    view: key => viewOf(session, key),
    front: (element) => {
      setFront(session, elements => [...elements, element])
      return () => { setFront(session, elements => elements.filter(other => other !== element)) }
    },
    hooks: { past: past(session) },
    keyedHooks: { browser: key => viewOf(session, key).state },
  })

  /** The way to a conversation that is not on the screen yet. A new one takes the place of the last. */
  let leaveWay = (): void => {}
  ctx.effect(() => () => { leaveWay() }, 'shared-browser: on the way to a conversation')
  const goTo = (target: SessionId | SubagentAddress, arrived: () => void): void => {
    const navigation = ctx.get('uiWorkspace') as Navigation | undefined
    if (navigation === undefined) return
    const session = typeof target === 'string' ? target : target.childSessionId
    const { mounted } = ctx.sidebarRight
    leaveWay()
    let timer: ReturnType<typeof setTimeout> | undefined
    const look = (): void => {
      if (mounted.getSnapshot() !== session) return
      unsubscribe()
      // The sidebar gets its state in the same round in which it is told about the conversation.
      timer = setTimeout(arrived, 0)
    }
    const unsubscribe = mounted.subscribe(look)
    leaveWay = () => {
      unsubscribe()
      clearTimeout(timer)
    }
    navigation.openSession(target)
    look()
  }

  const show = (session: SessionId): void => {
    const { sidebarRight, sessions } = ctx
    const front = sidebarRight.mounted.getSnapshot()
    if (front !== undefined && front !== session) {
      // A subagent's conversation beside the one it belongs to. Its browser needs a sidebar of its own.
      goTo(sessions.subagentAddress(session) ?? { parentSessionId: front, childSessionId: session, mode: 'unknown' }, () => { show(session) })
      return
    }
    const open = sidebarRight.tabsIn(session).find(tab => tab.kind === KIND)
    if (open === undefined) {
      sidebarRight.openTabIn(session, KIND)
      return
    }
    sidebarRight.focus(open.id)
    if (!sidebarRight.isExpanded()) sidebarRight.toggleExpanded()
  }

  const toggle = (session: SessionId): void => {
    const { sidebarRight } = ctx
    const places = (inFront.getSnapshot().get(session) ?? []).map(element => sidebarRight.focusedTarget(element))
    if (places.length === 0) {
      show(session)
      return
    }
    // One that floats over the chat has nothing to do with the sidebar.
    for (const place of places) if (place?.host === 'float' && place.tabId !== undefined) sidebarRight.close(place.tabId)
    if (places.some(place => place?.host !== 'float') && sidebarRight.isExpanded()) sidebarRight.toggleExpanded()
  }

  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: ID, kind: KIND, priority: 'extension', title: () => t('title'),
    guide: [{ id: 'new', commandId: SHORTCUT, order: 30, title: () => t('title'), description: () => t('description'), icon: GuideArtworkBrowser }],
  }), 'shared-browser: tab type')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: ID, locale: NAMESPACE, inject: injected,
    children: { 'sharedBrowser.actions': { kind: 'list', scope: 'session' } },
  }, BrowserBody)), 'shared-browser: tab')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title', key: ID, locale: NAMESPACE, inject: injected,
  }, BrowserTitle)), 'shared-browser: title')

  const kept = storage()
  const known = new Remembered(kept, 'dsh.shared-browser.known.v1')
  const joined = createSnapshotStore(false)
  ctx.inject(['artifacts' as never], (scope) => {
    // There, the browser is one entry among the files of the conversation.
    scope.effect(() => (scope as object as { readonly artifacts: Artifacts }).artifacts.add({
      kind: KIND, icon: IconGlobeOutlineRegular, title: () => t('title'), waiting: () => t('row.wait.running'), open: show,
      state: session => presence(past(session), ctx.sidebarRight.openTabs, tabs => known.has(session)
        || tabs.some(tab => tab.sessionId === session && tab.kind === KIND)),
    }), 'shared-browser: one of the artifacts')
    joined.set(true)
    scope.effect(() => () => { joined.set(false) }, 'shared-browser: alone again')
  })
  ctx.effect(() => ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    // Behind all others, so that it stands beside DSH's symbol for the sidebar.
    name: 'conversation.session.header.utilities', id: 'shared-browser', order: 100, locale: NAMESPACE,
    inject: (session): BrowserToggleInjected => ({
      kind: KIND,
      toggle: () => { toggle(session) },
      known: () => known.has(session),
      remember: () => { known.add(session) },
      hooks: { past: past(session), openTabs: ctx.sidebarRight.openTabs, shown: inFront, joined },
    }),
  }, BrowserToggle)), 'shared-browser: button in the header')

  // DSH's own tab brings this shortcut along where it is switched on; it opens whatever holds the kind.
  if (!ctx.shortcuts.catalog.getSnapshot().some(entry => entry.id === SHORTCUT)) {
    ctx.effect(() => ctx.shortcuts.register({
      id: SHORTCUT, label: () => t('title'), aliases: ['browser'],
      defaults: {
        'web:macos': { code: 'KeyT', modifiers: ['primary', 'alt'] },
        'web:windows': { code: 'KeyT', modifiers: ['primary', 'alt'] },
      },
      regions: ['page', 'editable', 'terminal'], modals: [],
      resolve: ({ target: element }) => {
        const target = ctx.sidebarRight.commandTarget(element)
        if (target === undefined) return { status: 'blocked', reason: t('noSession') }
        return { status: 'handled', run: () => { ctx.sidebarRight.openTabFromTarget(KIND, target) } }
      },
    }), 'shared-browser: shortcut')
  }

  for (const key of BROWSER_TOOLS) {
    ctx.effect(() => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
      name: 'tool.call.toolview', key, locale: NAMESPACE,
      inject: (session): BrowserRowInjected => ({ openBrowser: () => { show(session) } }),
    }, BrowserRow)), `shared-browser: row ${key}`)
  }

  const shown = new Remembered(kept, 'dsh.shared-browser.shown.v1')
  ctx.effect(() => ctx.sidebarRight.registerCloseHandler(KIND, (session) => { shown.add(session) }), 'shared-browser: closed by the person')
  ctx.effect(() => {
    let stop: (() => void) | undefined
    const follow = (): void => {
      stop?.()
      const session = ctx.sidebarRight.mounted.getSnapshot()
      const events = session === undefined ? undefined : ctx.sessions.binding(session)?.eventSource
      stop = session === undefined || events === undefined ? undefined : whenPageOpens(events, () => {
        if (window.innerWidth >= BESIDE_THE_CHAT && !byFinger() && shown.add(session)) show(session)
      })
    }
    const unsubscribe = ctx.sidebarRight.mounted.subscribe(follow)
    follow()
    return () => {
      unsubscribe()
      stop?.()
    }
  }, 'shared-browser: opens by itself')

  const link = readLink(window.location.href)
  if (link !== undefined) ctx.inject(['uiWorkspace'], (scope) => { followLink(scope, link, (target) => { goTo(target, () => { show(link.session) }) }) })
}

const isDark = ({ active }: ThemeSnapshot): boolean => active.colorScheme === 'dark'

/** Where a subagent's conversation is found, as DSH's navigation wants to know it. */
interface SubagentAddress {
  readonly parentSessionId: SessionId
  readonly childSessionId: SessionId
  readonly mode: 'one-shot' | 'continuable' | 'unknown'
}

/** The part of DSH's navigation (ui-workspace) that is used here. */
interface Navigation { openSession(target: SessionId | SubagentAddress): void }

/** The part of `ctx.artifacts` (dsh-artifacts) that is used here. */
interface Artifacts {
  add(source: {
    readonly kind: string
    readonly icon: ComponentType<IconProps>
    readonly title: () => string
    readonly waiting: () => string
    readonly state: (session: SessionId) => ObservableSnapshot<Presence>
    readonly open: (session: SessionId) => void
  }): () => void
}

/** How the browser stands in one conversation. */
interface Presence { readonly present: boolean; readonly waiting: boolean; readonly detail?: string }

function presence<T>(
  past: ObservableSnapshot<SharedBrowserView>, tabs: ObservableSnapshot<T>, has: (tabs: T) => boolean,
): ObservableSnapshot<Presence> {
  let last: Presence = { present: false, waiting: false }
  return {
    getSnapshot() {
      const { used, waiting, url } = past.getSnapshot()
      const present = used || has(tabs.getSnapshot())
      const detail = url === undefined ? undefined : siteOf(url)
      if (last.present !== present || last.waiting !== waiting || last.detail !== detail) {
        last = { present, waiting, ...detail === undefined ? {} : { detail } }
      }
      return last
    },
    subscribe(listener) {
      const stops = [past.subscribe(listener), tabs.subscribe(listener)]
      return () => { for (const stop of stops) stop() }
    },
  }
}

/** Private windows of some browsers refuse. */
function storage(): Storage | undefined {
  try {
    return window.localStorage
  } catch (_refused) {
    return undefined
  }
}

/** Show the conversation of a link as soon as DSH knows it. An unknown one leaves DSH as it is. */
function followLink(ctx: Context, link: Link, goTo: (target: SessionId | SubagentAddress) => void): void {
  const { session, parent, rest } = link
  const { sessions } = ctx
  ctx.effect(() => {
    let over = false
    const done = (): void => {
      over = true
      unsubscribe()
      window.history.replaceState(window.history.state, '', rest)
    }
    const look = (): void => {
      if (over) return
      const { byId, phase } = sessions.list.getSnapshot()
      if (Object.hasOwn(byId, session)) {
        done()
        goTo(session)
      } else if (parent !== undefined && Object.hasOwn(byId, parent)) {
        done()
        const go = (): void => { goTo(sessions.subagentAddress(session) ?? { parentSessionId: parent, childSessionId: session, mode: 'unknown' }) }
        // DSH lists subagents only with the conversation they belong to, and only when it is asked.
        void sessions.refreshProjections(parent).then(go, go)
      } else if (phase === 'ready') done()
    }
    const unsubscribe = sessions.list.subscribe(look)
    look()
    return () => {
      over = true
      unsubscribe()
    }
  }, 'shared-browser: link from outside')
}
