/** Shows the conversation's browser and hides it again, from beside DSH's symbol for the sidebar. */
import { useEffect, type ReactNode } from 'react'
import { Button, IconGlobeOutlineRegular, StateDot, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SidebarRightOpenTab } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '../locales.ts'
import type { BrowserTrace } from '../model/trace.ts'
import css from './BrowserToggle.module.css'

/** What the button gets from the plugin. */
export interface BrowserToggleInjected {
  /** The kind of the browser's tab in the sidebar. */
  readonly kind: string
  readonly toggle: () => void
  /** Whether this conversation has had a browser before. DSH may not have loaded the part of the log that says so. */
  readonly known: () => boolean
  readonly remember: () => void
  readonly hooks: {
    readonly trace: HostObservable<BrowserTrace>
    readonly openTabs: HostObservable<readonly SidebarRightOpenTab[]>
    /** The conversations whose browser can be seen right now, with the elements of its tabs. */
    readonly shown: HostObservable<ReadonlyMap<SessionId, readonly HTMLElement[]>>
  }
}

/** Props of {@link BrowserToggle}. */
export type BrowserToggleProps = PropsRuntime<'conversation.session.header.utilities'> & PropsLocale<'sharedBrowser'>
  & InjectFace<BrowserToggleInjected>

/**
 * Render the button.
 * @param props - the conversation, what is known about its browser, and the words.
 * @returns the button, or nothing in a conversation without a browser.
 */
export function BrowserToggle(props: BrowserToggleProps): ReactNode {
  const { sessionId, kind, toggle, known, remember, useTrace, useOpenTabs, useShown, t } = props
  const { used, waiting } = useTrace(trace => trace)
  const tab = useOpenTabs(tabs => tabs.some(open => open.sessionId === sessionId && open.kind === kind))
  const shown = useShown(sessions => sessions.has(sessionId))
  const found = used || tab
  useEffect(() => { if (found) remember() }, [found, remember])
  if (!found && !known()) return null
  return (
    <Tooltip label={t(shown ? 'hide' : 'row.show')} side="bottom" delayMs={500}>
      <Button size="sm" className={css.toggle} aria-label={t(waiting ? 'waitingName' : 'title')} aria-pressed={shown} data-shared-browser-toggle onClick={toggle}>
        <IconGlobeOutlineRegular />
        {waiting && <StateDot state="warning" className={css.dot} />}
      </Button>
    </Tooltip>
  )
}
