/** Back, forward, reload, the address line and a small menu. */
import { useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from 'react'
import {
  Button, IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular, IconCloseOutlineRegular, IconEllipsisOutlineRegular,
  IconRefreshOutlineRegular, Menu, Tooltip, type MenuItem,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '../locales.ts'
import { addressOf, type BrowserView, type ViewState } from '../model/view.ts'
import { outsideOf, shortAddress } from './address.ts'
import css from './Browser.module.css'

/** One round button of the toolbar. */
function Tool({ label, disabled, onClick, children }: {
  readonly label: string
  readonly disabled: boolean
  readonly onClick: () => void
  readonly children: ReactNode
}): ReactNode {
  return (
    <Tooltip label={label} side="bottom" delayMs={500} disabled={disabled}>
      <Button className={css.tool} aria-label={label} disabled={disabled} onClick={onClick}>{children}</Button>
    </Tooltip>
  )
}

/** Props of {@link Toolbar}. */
export interface ToolbarProps {
  readonly view: BrowserView
  readonly state: ViewState
  readonly address: RefObject<HTMLInputElement>
  readonly touch: boolean
  /** The person has entered an address, or has had enough of the address line. */
  readonly onLeave: (opened: boolean) => void
  /** What other plugins add at the end. */
  readonly actions: ReactNode
  readonly t: TranslateNS<'sharedBrowser'>
}

/**
 * Render the toolbar.
 * @param props - the model, what it says, and the address line's element.
 * @returns one row of controls.
 */
export function Toolbar({ view, state, address, touch, onLeave, actions, t }: ToolbarProps): ReactNode {
  const { browser, draft, wanted } = state
  const [editing, setEditing] = useState(false)
  const [menu, setMenu] = useState(false)
  const url = addressOf(browser)
  const full = shortAddress(url) === '' ? '' : url
  const open = browser?.phase === 'open'
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    const text = (draft ?? full).trim()
    if (text === '') return
    view.go(text)
    onLeave(true)
  }
  /** The address line has just got the focus: `drawn` once the full address in it is selected, until the mouse button is up. */
  const fresh = useRef<'focused' | 'drawn'>()
  useLayoutEffect(() => {
    if (fresh.current !== 'focused') return
    address.current?.select()
    fresh.current = 'drawn'
  })
  const begin = (): void => {
    setEditing(true)
    view.editing = true
    if (draft !== undefined) return
    fresh.current = 'focused'
    view.type(wanted ?? full)
  }
  const lift = (event: MouseEvent): void => {
    // Some browsers put the cursor where the mouse is, and lose the selection.
    if (fresh.current === 'drawn') event.preventDefault()
    fresh.current = undefined
  }
  const end = (): void => {
    setEditing(false)
    view.editing = false
    fresh.current = undefined
    if (draft === full || draft?.trim() === '') view.type(undefined)
  }
  const escape = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
    event.stopPropagation()
    view.type(undefined)
    onLeave(false)
  }
  const outside = outsideOf(url)
  const items: MenuItem[] = [
    { id: 'outside', label: t('outside'), disabled: outside === undefined },
    ...touch ? [{ id: 'paste', label: t('paste'), disabled: !open }] : [],
    { id: 'end', label: t('end'), danger: true, disabled: browser === undefined || browser.phase === 'none' },
  ]
  const choose = (id: string): void => {
    setMenu(false)
    if (id === 'end') view.steer('end')
    // Browsers allow this only while the touch or click is going on.
    else if (id === 'outside') window.open(outside, '_blank', 'noopener,noreferrer')
    else void navigator.clipboard.readText().then((text) => { if (text !== '') view.send({ type: 'text', text }) }, () => { /* The person said no. */ })
  }
  return (
    <form className={css.toolbar} onSubmit={submit}>
      <Tool label={t('back')} disabled={!open || !browser.canGoBack} onClick={() => { view.steer('back') }}><IconChevronLeftOutlineRegular /></Tool>
      <Tool label={t('forward')} disabled={!open || !browser.canGoForward} onClick={() => { view.steer('forward') }}><IconChevronRightOutlineRegular /></Tool>
      {open && browser.loading
        ? <Tool label={t('stop')} disabled={false} onClick={() => { view.steer('stop') }}><IconCloseOutlineRegular /></Tool>
        : <Tool label={t('reload')} disabled={!open} onClick={() => { view.steer('reload') }}><IconRefreshOutlineRegular /></Tool>}
      <input
        ref={address}
        className={css.address}
        value={draft ?? wanted ?? (editing ? full : shortAddress(url))}
        aria-label={t('address')}
        placeholder={t('address')}
        type="text"
        inputMode="url"
        enterKeyHint="go"
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        data-editing={editing || undefined}
        onFocus={begin}
        onBlur={end}
        onMouseUp={lift}
        onKeyDown={escape}
        onChange={(event) => { view.type(event.currentTarget.value) }}
      />
      <Menu
        open={menu} portal autoFocus align="end" items={items} onSelect={choose} onClose={() => { setMenu(false) }}
        anchor={(
          <Button className={css.tool} aria-label={t('more')} aria-haspopup="menu" aria-expanded={menu} onClick={() => { setMenu(value => !value) }}>
            <IconEllipsisOutlineRegular />
          </Button>
        )}
      />
      {actions}
    </form>
  )
}
