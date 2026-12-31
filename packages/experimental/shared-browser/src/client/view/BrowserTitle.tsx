/** The sidebar tab's own title: a globe and the name of the page. */
import type { ReactNode } from 'react'
import { IconGlobeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '../locales.ts'
import type { BrowserInjected } from './face.ts'
import css from './Browser.module.css'

/** Props of {@link BrowserTitle}. */
export type BrowserTitleProps = PropsRuntime<'sidebar.right.pane.tab.title'> & PropsLocale<'sharedBrowser'> & InjectFace<BrowserInjected>

/**
 * Render the title.
 * @param props - the sidebar tab, its view and the words.
 * @returns the globe and the page's name, or "Browser" while there is no page.
 */
export function BrowserTitle({ useTabInfo, useBrowser, t }: BrowserTitleProps): ReactNode {
  const { tab } = useTabInfo()
  const title = useBrowser(tab.id, state => state?.browser?.tabs.find(page => page.id === state.browser?.tab)?.title)
  return <><IconGlobeOutlineRegular className={css.titleIcon} />{title || t('title')}</>
}
