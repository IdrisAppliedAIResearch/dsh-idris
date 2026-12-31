/** The browser's own tabs. Drawn only when there is a choice. */
import type { KeyboardEvent, ReactNode } from 'react'
import { IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { BrowserState } from '../../protocol.ts'
import type {} from '../locales.ts'
import type { BrowserView } from '../model/view.ts'
import { shortAddress } from './address.ts'
import css from './Browser.module.css'

/**
 * Render one chip per page.
 * @param props - the browser as the PC describes it, and the model that receives the choice.
 * @returns the strip.
 */
export function PageTabs({ browser, view, t }: {
  readonly browser: BrowserState
  readonly view: BrowserView
  readonly t: TranslateNS<'sharedBrowser'>
}): ReactNode {
  const { tabs, tab: active } = browser
  const walk = (event: KeyboardEvent<HTMLElement>, index: number): void => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key]
    if (step === undefined) return
    event.preventDefault()
    const next = (index + step + tabs.length) % tabs.length
    event.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus()
  }
  return (
    <div className={css.tabs} role="tablist" aria-label={t('tabs')}>
      {tabs.map((tab, index) => {
        const title = tab.title || shortAddress(tab.url) || t('untitled')
        return (
          <span key={tab.id} className={css.chip} data-active={tab.id === active || undefined} role="presentation">
            <button type="button" role="tab" className={css.chipTitle} aria-selected={tab.id === active} tabIndex={tab.id === active ? 0 : -1}
              onKeyDown={(event) => { walk(event, index) }}
              onClick={() => { view.send({ type: 'tab', action: 'show', tab: tab.id }) }}
            >{title}</button>
            <button type="button" className={css.chipClose} aria-label={t('closeTab', { title })}
              onClick={() => { view.send({ type: 'tab', action: 'close', tab: tab.id }) }}
            ><IconCloseOutlineRegular size={12} /></button>
          </span>
        )
      })}
    </div>
  )
}
