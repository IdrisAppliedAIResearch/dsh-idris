/** One place for everything that a conversation has made: one button in its header, and one list in the head of the window. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-workspace-files/remote'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import type { TabRecord } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { fileAddressFor } from '@deepseek-ai/dsh-util-workspace-path'
import type { MadeView } from '../types.ts'
import { byFinger } from './device.ts'
import { extrasOf } from './extras.ts'
import { NAMESPACE, en } from './locales.ts'
import { Collection, pictureId, type Artifact } from './model/collection.ts'
import { Seen } from './model/seen.ts'
import { frontOf, watchFront, worksThere } from './screen.ts'
import type { ArtifactSource, ArtifactsService } from './service.ts'
import type { ListInjected } from './view/ArtifactList.tsx'
import { ArtifactsButton, type ButtonInjected } from './view/ArtifactsButton.tsx'
import { FileHead, type FileHeadInjected } from './view/FileHead.tsx'
import { PictureTab, PictureTitle, type PictureInjected, type TitleInjected } from './view/PictureTab.tsx'

export type { ArtifactSource, ArtifactsService, SourceState } from './service.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Adds things beside the files. */
    artifacts: ArtifactsService
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** The place for buttons in the browser's toolbar, as dsh-shared-browser declares it. It is there only with that package. */
    'sharedBrowser.actions': {
      kind: 'list'
      scope: 'session'
      owner: {
        /** The kind of the browser's tab. */
        readonly kind: string
      }
    }
  }
}

/** Services that the page half needs. */
export const inject = ['slots', 'locale', 'sessions', 'sidebarRight', 'sidebarRightTabs', 'uiConversation', 'remote', 'remote.workspaceFiles']

const ID = '@deepseek-ai/dsh-artifacts'
const PICTURE = 'artifact-picture'
const PICTURE_ADDRESS = 'dsh-resource://artifact-picture/session/'
/** The kind of DSH's own tab for files. */
const FILE = 'text'
/** Below this width the sidebar covers the chat, so nothing opens by itself. The same number as in ui-sidebar-right. */
const BESIDE_THE_CHAT = 768
/** What a program has made may be found a moment after the agent is done. Later than this, nothing opens by itself any more. */
const LATE_MS = 8000

/** What the person has done in one conversation, as long as the page is open. */
interface Doings {
  /** What was on the screen last: the id of an artifact, or the kind of something beside the files. */
  last?: string
  /** The person has closed the window since the agent began to work. */
  closed: boolean
}

/** What of ours is on the screen: the id of an artifact, or the kind of something beside the files. */
interface OnScreen {
  readonly session: SessionId | undefined
  readonly shown: string | undefined
  readonly expanded: boolean
}

/** A turn of the agent that has just ended. */
interface Ended {
  readonly turn: number
  readonly until: number
  /** What has opened by itself since. */
  opened?: string
}

/** The part of an event that is read. */
interface Live { readonly event: { readonly type: string; readonly data?: unknown } }

/** Private windows of some browsers refuse. */
function storage(): Storage | undefined {
  try {
    return window.localStorage
  } catch (_refused) {
    return undefined
  }
}

/**
 * Register the button, the list and the tab for pictures.
 * @param ctx - the page's root context.
 */
export function apply(ctx: Context): void {
  const { sidebarRight, sessions } = ctx
  const t = ctx.locale.bind(NAMESPACE)
  // The untyped form takes a single language; all others fall back to it.
  ctx.effect(() => ctx.locale.register(NAMESPACE, 'en', en), 'artifacts: words')

  const sources = createSnapshotStore<readonly ArtifactSource[]>([])
  ctx.provide('artifacts', {
    add(source) {
      sources.set([...sources.getSnapshot(), source])
      return () => { sources.set(sources.getSnapshot().filter(other => other !== source)) }
    },
  })

  // What there is

  const cwdOf = (session: SessionId): string | undefined =>
    (sessions.list.getSnapshot().byId as Partial<Record<SessionId, { readonly cwd?: string }>>)[session]?.cwd
  const madeBy = (session: SessionId): MadeView | undefined =>
    sessions.binding(session)?.session.projections.faceOf('artifacts').getSnapshot() as MadeView | undefined
  const collections = new Map<SessionId, Collection>()
  const collection = (session: SessionId): Collection => {
    const known = collections.get(session)
    if (known !== undefined) return known
    const made = new Collection(() => madeBy(session), () => cwdOf(session), async (path) => {
      const answer = await ctx.remote.workspaceFiles.stat(session, path)
      // Anything else, such as a lost connection, says nothing about the file.
      return answer.ok || !/not-(?:found|regular-file)$/.test(answer.error.code)
    })
    collections.set(session, made)
    return made
  }
  const newest = (session: SessionId): Artifact | undefined => collection(session).state.getSnapshot().results.at(0)
  const addressOf = (session: SessionId, { path, picture }: Artifact): string =>
    path === undefined ? `${PICTURE_ADDRESS}${session}/${picture?.attachmentId ?? ''}` : fileAddressFor(session, cwdOf(session), path)
  /** What a tab shows: the id of an artifact, the kind of something beside the files, or nothing of ours. */
  const shownBy = (session: SessionId, tab: Pick<TabRecord, 'kind' | 'contentId'> | undefined): string | undefined => {
    if (tab === undefined) return undefined
    if (sources.getSnapshot().some(source => source.kind === tab.kind)) return tab.kind
    if (tab.kind !== FILE && tab.kind !== PICTURE) return undefined
    return collection(session).find(one => addressOf(session, one) === tab.contentId)?.id
  }

  // What is on the screen, and what the person knows already

  const doings = new Map<SessionId, Doings>()
  const doingsIn = (session: SessionId): Doings => {
    const known = doings.get(session) ?? { closed: false }
    doings.set(session, known)
    return known
  }
  const seen = new Seen(storage())
  const screen = createSnapshotStore<OnScreen>({ session: undefined, shown: undefined, expanded: false })
  const news = createSnapshotStore(false)
  const lookAtScreen = (): void => {
    const { session, expanded, tab } = frontOf(sidebarRight)
    const shown = session === undefined ? undefined : shownBy(session, tab)
    const old = screen.getSnapshot()
    if (session !== undefined) {
      const mine = doingsIn(session)
      if (shown !== undefined) mine.last = shown
      else if (old.session === session && old.expanded && !expanded) mine.closed = true
      const latest = newest(session)
      if (latest !== undefined && latest.id === shown) seen.set(session, latest.time)
      news.set(latest !== undefined && latest.time > (seen.get(session) ?? Infinity))
    } else news.set(false)
    if (old.session !== session || old.shown !== shown || old.expanded !== expanded) screen.set({ session, shown, expanded })
  }

  // Opening

  /** The end of the agent's turn, while something may still open by itself. */
  let ended: Ended | undefined
  const open = (session: SessionId, artifact: Artifact): void => {
    const address = addressOf(session, artifact)
    const tabs = sidebarRight.tabsIn(session)
    // One file takes the place of the other, so that a long list does not leave a long row of tabs behind.
    const place = tabs.some(tab => tab.contentId === address) ? undefined
      : tabs.filter(tab => (tab.kind === FILE || tab.kind === PICTURE) && shownBy(session, tab) !== undefined).at(-1)
    sidebarRight.openResource(address, place === undefined ? {} : { replaceTab: place.id })
  }
  const choose = (session: SessionId, artifact: Artifact): void => {
    ended = undefined
    open(session, artifact)
  }
  const chooseExtra = (session: SessionId, source: ArtifactSource): void => {
    ended = undefined
    source.open(session)
  }
  const toggle = (session: SessionId): void => {
    ended = undefined
    const { shown, expanded } = screen.getSnapshot()
    if (shown !== undefined) {
      const tab = sidebarRight.active()
      if (expanded) sidebarRight.toggleExpanded()
      else if (tab !== undefined) sidebarRight.close(tab.id)
      return
    }
    const { results, others } = collection(session).state.getSnapshot()
    const extras = extrasOf(sources, session).getSnapshot()
    // What is new comes first, then what was there before.
    const last = news.getSnapshot() ? undefined : doingsIn(session).last
    const extra = extras.find(one => one.waiting) ?? extras.find(one => one.source.kind === last)
    const artifact = [...results, ...others].find(one => one.id === last) ?? results.at(0)
    const beside = extra ?? (artifact === undefined ? extras.at(0) : undefined)
    const file = artifact ?? others.at(0)
    if (beside !== undefined) beside.source.open(session)
    else if (file !== undefined) open(session, file)
  }

  /** The newest result of a turn that has just ended comes to the front, unless the person is busy or has had enough. */
  const openByItself = (session: SessionId): void => {
    if (ended === undefined || Date.now() > ended.until || byFinger() || window.innerWidth < BESIDE_THE_CHAT) return
    const { turn, opened } = ended
    const artifact = collection(session).state.getSnapshot().results.find(one => one.turn === turn)
    const { expanded, shown } = screen.getSnapshot()
    // A page from who knows where waits for the person, and nothing older takes its place, because that is not what is new.
    if (artifact === undefined || artifact.foreignPage === true || artifact.id === shown || artifact.id === opened) return
    // Something else is there: not ours, or chosen by the person after ours had opened.
    const other = expanded && (shown === undefined || (opened !== undefined && shown !== opened))
    if (other || doingsIn(session).closed || worksThere()) return
    ended.opened = artifact.id
    open(session, artifact)
  }

  ctx.effect(() => {
    let leave = (): void => {}
    let current: SessionId | undefined
    const follow = (): void => {
      const session = sidebarRight.mounted.getSnapshot()
      const binding = session === undefined ? undefined : sessions.binding(session)
      if (session === current && binding !== undefined) return
      leave()
      leave = () => {}
      ended = undefined
      current = undefined
      if (session === undefined || binding === undefined) return
      current = session
      const mine = collection(session)
      const settle = (): void => {
        // What was made before this device knew the conversation is no news.
        if (mine.told && seen.get(session) === undefined) seen.set(session, newest(session)?.time ?? 0)
        if (current !== session) return
        lookAtScreen()
        openByItself(session)
      }
      const look = (): void => { void mine.look().then(settle) }
      const log = binding.eventSource
      const stops = [binding.session.projections.faceOf('artifacts').subscribe(look), log.subscribe(() => {
        const { change } = log.getSnapshot()
        // Only what happens now counts, not what is loaded from the past.
        const live: readonly Live[] = change.kind === 'append' ? change.entries : []
        for (const { event } of live) {
          if (event.type === 'turn/start') {
            ended = undefined
            doingsIn(session).closed = false
          } else if (event.type === 'turn/end') {
            ended = { turn: Number((event.data as { readonly turn?: unknown }).turn), until: Date.now() + LATE_MS }
            look()
          }
        }
      })]
      leave = () => { for (const stop of stops) stop() }
      look()
    }
    const look = (): void => {
      follow()
      lookAtScreen()
    }
    const stops = [watchFront(sidebarRight, look), sources.subscribe(look)]
    look()
    return () => {
      for (const stop of stops) stop()
      leave()
    }
  }, 'artifacts: follows the conversation on the screen')

  // Where all this can be seen

  const listFor = (session: SessionId): ListInjected => ({
    open: (artifact) => { choose(session, artifact) },
    openExtra: (source) => { chooseExtra(session, source) },
    refresh: () => {
      const latest = newest(session)
      if (latest !== undefined) seen.set(session, latest.time)
      lookAtScreen()
      void collection(session).look(true).then(lookAtScreen)
    },
    hooks: { artifacts: collection(session).state, extras: extrasOf(sources, session), news },
  })
  ctx.effect(() => ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    // Behind all others, so that it stands beside DSH's symbol for the sidebar.
    name: 'conversation.session.header.utilities', id: 'artifacts', order: 101, locale: NAMESPACE,
    inject: (session): ButtonInjected => ({
      toggle: () => { toggle(session) },
      hooks: {
        artifacts: collection(session).state, extras: extrasOf(sources, session), news,
        shown: {
          getSnapshot: () => screen.getSnapshot().session === session && screen.getSnapshot().shown !== undefined,
          subscribe: listener => screen.subscribe(listener),
        },
      },
    }),
  }, ArtifactsButton)), 'artifacts: button in the header')

  ctx.effect(() => ctx.slots.inject('sidebar.right.tab.document.actions', () => ctx.slots.register({
    name: 'sidebar.right.tab.document.actions', id: 'artifacts', order: 100, locale: NAMESPACE,
    inject: (session): FileHeadInjected => ({
      ...listFor(session),
      read: async (path, signal) => {
        const parts: Uint8Array<ArrayBuffer>[] = []
        // Piece by piece, because DSH refuses to send a very large file at once.
        for (let offset = 0, eof = false, version: string | undefined; !eof;) {
          const answer = await ctx.remote.workspaceFiles.readBytes(session, path, { range: { offset } }, signal)
          if (!answer.ok) throw new Error(answer.error.code)
          const { data } = answer.value
          if (version !== undefined && version !== answer.value.version) throw new Error('The file has changed')
          version = answer.value.version
          parts.push(data)
          offset += data.length
          eof = answer.value.eof || data.length === 0
        }
        return parts
      },
    }),
  }, FileHead)), 'artifacts: list above a file')

  // The browser (dsh-shared-browser) has a place for buttons of others in its toolbar.
  ctx.effect(() => ctx.slots.inject('sharedBrowser.actions', () => ctx.slots.register({
    name: 'sharedBrowser.actions', id: 'artifacts', locale: NAMESPACE, inject: listFor,
  }, FileHead)), 'artifacts: list above the browser')

  const pictureOf = (address: string): string => pictureId(address.slice(address.lastIndexOf('/') + 1))
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: ID, kind: PICTURE, priority: 'extension', patterns: [`${PICTURE_ADDRESS}**`], title: () => t('picture'),
  }), 'artifacts: tab for pictures')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: ID, locale: NAMESPACE,
    inject: (session): PictureInjected => ({
      ...listFor(session), pictureOf, load: picture => ctx.uiConversation.imageUrl(session, picture),
    }),
  }, PictureTab)), 'artifacts: a picture')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title', key: ID,
    inject: (session): TitleInjected => ({ pictureOf, hooks: { artifacts: collection(session).state } }),
  }, PictureTitle)), 'artifacts: the name of a picture')
}
