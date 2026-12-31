/** The tab "Browser": the picture of the page that the agent and the person use together, and what belongs around it. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Button, ConnectionIndicator, ShortcutKeys, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { byFinger, isMac } from '../device.ts'
import type {} from '../locales.ts'
import { outsideOf, siteOf } from './address.ts'
import { AskPanel } from './AskPanel.tsx'
import type { BrowserInjected } from './face.ts'
import { PageTabs } from './PageTabs.tsx'
import { Stage } from './stage.ts'
import { Toolbar } from './Toolbar.tsx'
import css from './Browser.module.css'

/** Props of {@link BrowserBody}. */
export type BrowserBodyProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsLocale<'sharedBrowser'> & InjectFace<BrowserInjected>
  & PropsRenderSlots<'sharedBrowser.actions'>

/**
 * Render the browser.
 * @param props - the sidebar tab, its view and the words.
 * @returns toolbar, tabs, notices and the picture.
 */
export function BrowserBody({ useTabInfo, useBrowser, usePast, view, front, renderSlot, t }: BrowserBodyProps): ReactNode {
  const { tab } = useTabInfo()
  const model = view(tab.id)
  const state = useBrowser(tab.id, value => value) ?? model.state.getSnapshot()
  const { browser, outage, notice, pictured, cursor, page: count } = state
  const last = usePast(past => past.url)
  const [touch] = useState(byFinger)
  const root = useRef<HTMLDivElement>(null)
  const address = useRef<HTMLInputElement>(null)
  const place = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const mark = useRef<HTMLDivElement>(null)
  const line = useRef<HTMLInputElement>(null)
  const area = useRef<HTMLTextAreaElement>(null)
  const stage = useRef<Stage>()
  const page = browser?.tabs.find(candidate => candidate.id === browser.tab)
  const ask = state.asks.at(0)

  useLayoutEffect(() => {
    const elements = { place: place.current, canvas: canvas.current, mark: mark.current, line: line.current, area: area.current }
    /* v8 ignore next -- React has attached every element before this effect runs. */
    if (!elements.place || !elements.canvas || !elements.mark || !elements.line || !elements.area) return
    const mounted = new Stage(elements as Required<{ [K in keyof typeof elements]: NonNullable<typeof elements[K]> }>, model, {
      touch, mac: isMac(), leave: () => { address.current?.focus() },
    })
    stage.current = mounted
    return () => {
      mounted.dispose()
      stage.current = undefined
    }
  }, [model, touch])

  useEffect(() => {
    const look = (): void => { model.show(tab.visible && !document.hidden) }
    look()
    document.addEventListener('visibilitychange', look)
    return () => { document.removeEventListener('visibilitychange', look) }
  }, [model, tab.visible])

  useLayoutEffect(() => tab.visible && root.current !== null ? front(root.current) : undefined, [front, tab.visible])

  useEffect(() => { stage.current?.cursor(cursor) }, [cursor])
  const follow = useRef(false)
  useEffect(() => {
    if (!pictured) stage.current?.clear()
    else if (follow.current && document.activeElement === address.current) stage.current?.focus()
    follow.current = false
  }, [pictured])
  // Zoom and keyboard belong to the page they were meant for.
  useEffect(() => {
    stage.current?.home()
    if (touch) stage.current?.blur()
  }, [count, touch])

  useEffect(() => tab.actions.bindCommands({ refresh: () => { model.steer('reload') } }), [tab.actions, model])

  const { params, revision } = tab.navigation
  const url = params !== undefined && 'url' in params ? params.url : undefined
  useEffect(() => { if (url !== undefined) model.follow(url, revision) }, [model, url, revision])

  const empty = browser?.phase === 'none' && url === undefined
  useEffect(() => {
    if (!empty || touch || !tab.visible) return
    const { activeElement } = document
    // Whoever is typing somewhere else goes on there.
    if (activeElement === null || activeElement === document.body || activeElement.closest('[data-sidebar-right-session]') !== null) address.current?.focus()
  }, [empty, touch, tab.visible])

  const leaveAddress = useCallback((opened: boolean) => {
    if (touch || (!opened && !pictured)) address.current?.blur()
    else if (pictured) stage.current?.focus()
    // The keyboard goes to the page as soon as there is one.
    else follow.current = true
  }, [touch, pictured])

  // A question or a list has taken the keyboard. When it is gone, the page gets it back, as in any browser.
  const asked = ask?.id
  useEffect(() => {
    if (asked === undefined || touch) return undefined
    return () => {
      requestAnimationFrame(() => {
        const { activeElement } = document
        if (activeElement === null || activeElement === document.body) stage.current?.focus()
      })
    }
  }, [asked, touch])

  const waiting = browser?.waiting
  const outside = page?.refused === true ? outsideOf(page.url) : undefined
  return (
    <div ref={root} className={css.root} data-touch={touch || undefined}>
      <Toolbar view={model} state={state} address={address} touch={touch} onLeave={leaveAddress} actions={renderSlot('sharedBrowser.actions', { kind: tab.kind })} t={t} />
      {browser !== undefined && browser.tabs.length > 1 && <PageTabs browser={browser} view={model} t={t} />}
      {waiting !== undefined && (
        <div className={css.waiting} role="status">
          <StateDot state="warning" />
          <span className={css.waitingReason}>{waiting.reason}</span>
          <Button variant="outline" size="sm" onClick={() => { model.send({ type: 'continue' }) }}>{t('continue')}</Button>
        </div>
      )}
      {outside !== undefined && (
        <div className={css.refused} role="status">
          <span className={css.refusedText}>{t('refused')}</span>
          <a className={css.outside} href={outside} target="_blank" rel="noopener noreferrer">{t('outside')}</a>
        </div>
      )}
      {notice !== undefined && <div className={css.notice} role="status">{notice}</div>}
      <div className={css.content} aria-busy={browser?.loading ?? true}>
        <div ref={place} className={css.place} data-agent={browser?.agent || undefined} data-pictured={pictured || undefined}>
          <canvas ref={canvas} className={css.canvas} role="img" aria-label={page?.title || t('page')} />
          <div ref={mark} className={css.mark} aria-hidden="true" />
          <input ref={line} className={css.typing} type="text" tabIndex={-1} aria-label={t('page')} autoComplete="off" spellCheck={false} />
          <textarea ref={area} className={css.typing} tabIndex={touch || !pictured ? -1 : 0} aria-label={t('page')} aria-keyshortcuts="F6" autoComplete="off" spellCheck={false} />
          <span className={css.way} aria-hidden="true">{t('leaveHint')} <ShortcutKeys keys={['F6']} /></span>
        </div>
        {!pictured && (
          <div className={css.start}>
            {browser?.phase === 'failed' ? <p className={css.message} role="alert">{browser.error || t('failed')}</p>
              : browser?.phase === 'none' ? (
                <>
                  <p className={css.message}>{t('empty')}</p>
                  {last !== undefined && <button type="button" className={css.again} onClick={() => { model.go(last) }}>{t('again', { site: siteOf(last) })}</button>}
                </>
              )
                : outage === undefined && <StateDot state="ongoing" size={20} />}
          </div>
        )}
        {browser?.agent === true && <span className={css.unseen}>{t('working')}</span>}
        <div className={css.outage}>
          <ConnectionIndicator
            state={outage === undefined ? undefined : outage === 'lost' ? 'disconnected' : 'connecting'}
            disconnectedLabel={t('lost')} connectingLabel={t('connecting')} recoveredLabel={t('recovered')}
            reconnectActionLabel={t('reconnect')} restartActionLabel={t('reconnect')}
            onReconnect={() => { model.reconnect() }}
          />
        </div>
        {ask !== undefined && (
          <AskPanel
            key={ask.id} ask={ask} touch={touch} t={t}
            near={field => stage.current?.onScreen(field) ?? null}
            onAnswer={(values) => { model.answer(ask, values) }}
            onFiles={(files) => { model.upload(ask, files) }}
          />
        )}
      </div>
    </div>
  )
}
