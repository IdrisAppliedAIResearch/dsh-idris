/** What is on the screen in DSH's right sidebar. DSH tells it only when it is asked, but its elements show when to ask. */
import type { Context } from '@deepseek-ai/cordis'
import type { TabRecord } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

type Sidebar = Context['sidebarRight']

/** The conversation on the screen, and the tab beside it that can be seen. */
export interface Front {
  readonly session: SessionId | undefined
  /** The sidebar is open. A tab may also float over the chat without it. */
  readonly expanded: boolean
  readonly tab: TabRecord | undefined
}

/** The attributes by which DSH's sidebar shows that it has been opened, and which of its tabs is in front. */
const SIGNS = ['data-sidebar-right-open', 'aria-selected']
const TAB = '[role="tab"]'

/** DSH also builds its whole row of tabs anew when another one comes to the front, and then no attribute changes. */
const hasTabs = (node: Node): boolean => node instanceof Element && (node.matches(TAB) || node.querySelector(TAB) !== null)

/**
 * Look at the sidebar now.
 * @param sidebar - DSH's own service.
 * @returns what can be seen.
 */
export function frontOf(sidebar: Pick<Sidebar, 'mounted' | 'isExpanded' | 'active'>): Front {
  const session = sidebar.mounted.getSnapshot()
  if (session === undefined) return { session, expanded: false, tab: undefined }
  const [expanded, active] = [sidebar.isExpanded(), sidebar.active()]
  const floats = active !== undefined && document.querySelector(`[data-dockkit-float] [data-sidebar-right-tab="${CSS.escape(active.id)}"]`) !== null
  return { session, expanded, tab: expanded || floats ? active : undefined }
}

/**
 * Hear of every change.
 * @param sidebar - DSH's own service.
 * @param changed - called whenever something may be different.
 * @returns stops listening.
 */
export function watchFront(sidebar: Pick<Sidebar, 'mounted' | 'openTabs'>, changed: () => void): () => void {
  const stops = [sidebar.mounted.subscribe(changed), sidebar.openTabs.subscribe(changed)]
  const observer = new MutationObserver((all) => {
    if (all.some(({ type, addedNodes }) => type === 'attributes' || [...addedNodes].some(hasTabs))) changed()
  })
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: SIGNS })
  return () => {
    for (const stop of stops) stop()
    observer.disconnect()
  }
}

/** What takes the keyboard. A button that was pressed a while ago keeps the focus as well, but nobody works with it any more. */
const WRITES = 'input, textarea, select, iframe, [contenteditable]'

/** @returns whether the person writes in the sidebar, for example into a page in the browser, or chooses from the list right now. */
export function worksThere(): boolean {
  const { activeElement } = document
  if (document.querySelector('[data-artifact-list][aria-expanded="true"]') !== null) return true
  return activeElement?.closest('[data-sidebar-right-session]') != null && activeElement.matches(WRITES)
}
