/** Draws what the browser cannot draw by itself: lists, dates, files and the page's own questions. */
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import clsx from 'clsx'
import { Button, IconCheckOutlineRegular, Input, Menu, focusWithoutRing, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { PageField } from '../../protocol.ts'
import type {} from '../locales.ts'
import type { Ask } from '../model/view.ts'
import { siteOf } from './address.ts'
import css from './Ask.module.css'

/** Props of {@link AskPanel}. */
export interface AskPanelProps {
  readonly ask: Ask
  /** Come from below instead of next to the field. */
  readonly touch: boolean
  /** @param field - a field on the page. @returns where it is in the window. */
  readonly near: (field: PageField) => DOMRect | null
  /** @param values - the answer, or nothing when the person calls it off. */
  readonly onAnswer: (values: readonly string[] | undefined) => void
  readonly onFiles: (files: readonly File[]) => void
  readonly t: TranslateNS<'sharedBrowser'>
}

type AskOf<K extends Ask['kind']> = Extract<Ask, { kind: K }>
type Shared<K extends Ask['kind']> = Omit<AskPanelProps, 'ask'> & { readonly ask: AskOf<K> }

const DONE = '\u0000done'

/**
 * A surface over the picture: a sheet from below for fingers, a small card for a mouse.
 * It takes the keyboard only if nobody is typing elsewhere.
 */
function Surface({ title, body, touch, near, onCancel, onSubmit, children, actions }: {
  readonly title: string
  readonly body?: string | undefined
  readonly touch: boolean
  readonly near?: DOMRect | null | undefined
  readonly onCancel: () => void
  readonly onSubmit: () => void
  readonly children?: ReactNode
  readonly actions?: ReactNode
}): ReactNode {
  const heading = useId()
  const surface = useRef<HTMLFormElement>(null)
  const [at, setAt] = useState<CSSProperties>()
  useEffect(() => {
    const element = surface.current
    /* v8 ignore next -- React has attached the element before this effect runs. */
    if (element === null) return
    const { activeElement } = document
    const free = activeElement === null || activeElement === document.body || activeElement.closest('[data-sidebar-right-session]') !== null
    if (!free) return
    const first = touch ? null : element.querySelector<HTMLElement>('input, [data-first]')
    focusWithoutRing(first ?? element)
    // As in any browser, what the page suggests is there to be replaced.
    if (first instanceof HTMLInputElement && first.type === 'text') first.select()
  }, [touch])
  useEffect(() => {
    const element = surface.current
    const box = element?.parentElement?.getBoundingClientRect()
    if (touch || near === undefined || near === null || element === null || box === undefined) return
    const { offsetWidth: width, offsetHeight: height } = element
    const below = near.bottom - box.top + 6
    setAt({
      left: Math.max(8, Math.min(near.left - box.left, box.width - width - 8)),
      top: below + height + 8 <= box.height ? below : Math.max(8, near.top - box.top - height - 6),
    })
  // The place is chosen once, when the question appears.
  }, [])
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    onSubmit()
  }
  const escape = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
    event.stopPropagation()
    onCancel()
  }
  return (
    <div className={css.layer} data-touch={touch || undefined}>
      {touch && <div className={css.mask} aria-hidden="true" onClick={onCancel} />}
      <form ref={surface} className={css.surface} style={at} data-near={at !== undefined || undefined}
        role="dialog" aria-labelledby={heading} tabIndex={-1} onSubmit={submit} onKeyDown={escape}>
        <h2 id={heading} className={css.title}>{title}</h2>
        {body !== undefined && body !== '' && <p className={css.body}>{body}</p>}
        {children}
        {actions !== undefined && <div className={css.actions}>{actions}</div>}
      </form>
    </div>
  )
}

function List({ ask, touch, near, onAnswer, t }: Shared<'select'>): ReactNode {
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() =>
    new Set(ask.options.filter(option => option.selected).map(option => option.value)))
  const answer = (): void => { onAnswer(ask.options.filter(option => chosen.has(option.value)).map(option => option.value)) }
  const choose = (value: string): void => {
    if (!ask.multiple) { onAnswer([value]); return }
    const next = new Set(chosen)
    if (!next.delete(value)) next.add(value)
    setChosen(next)
  }
  const entries = useMemo(() => {
    const all: MenuEntry[] = []
    let group: string | undefined
    for (const option of ask.options) {
      if (option.group !== undefined && option.group !== group) all.push({ type: 'label', id: `group ${all.length}`, text: option.group })
      group = option.group
      all.push({ id: option.value, label: option.label, disabled: option.disabled })
    }
    return all
  }, [ask.options])
  if (!touch) {
    const field = near(ask.field)
    const above = field !== null && window.innerHeight - field.bottom < 240 && field.top > window.innerHeight - field.bottom
    return (
      <Menu
        open portal autoFocus minWidthFromAnchor dense side={above ? 'top' : 'bottom'} items={entries} selectedIds={[...chosen]} anchor={null} listClassName={css.menu}
        {...ask.multiple ? { footer: [{ id: DONE, label: t('done') }] } : {}}
        getAnchorRect={() => near(ask.field)}
        onSelect={(id) => { if (id === DONE) answer(); else choose(id) }}
        onClose={() => { if (ask.multiple) answer(); else onAnswer(undefined) }}
      />
    )
  }
  return (
    <Surface title={t('choose')} touch onCancel={() => { onAnswer(undefined) }} onSubmit={answer}
      actions={ask.multiple ? <Button variant="primary" type="submit">{t('done')}</Button> : undefined}>
      <div className={css.list} role="listbox" aria-label={t('choose')} aria-multiselectable={ask.multiple || undefined}>
        {entries.map(entry => 'type' in entry
          ? <div key={entry.id} className={css.group} role="presentation">{'text' in entry ? entry.text : ''}</div>
          : (
            <button key={entry.id} type="button" role="option" className={css.option} disabled={entry.disabled}
              aria-selected={chosen.has(entry.id)} onClick={() => { choose(entry.id) }}>
              <span className={css.optionLabel}>{entry.label}</span>
              {chosen.has(entry.id) && <IconCheckOutlineRegular />}
            </button>
          ))}
      </div>
    </Surface>
  )
}

function Value({ ask, touch, near, onAnswer, t }: Shared<'value'>): ReactNode {
  const { kind } = ask.field
  const [value, setValue] = useState(ask.value)
  const title = t(kind === 'time' ? 'chooseTime' : kind === 'color' ? 'chooseColor' : 'chooseDate')
  const cancel = (): void => { onAnswer(undefined) }
  return (
    <Surface title={title} touch={touch} near={near(ask.field)} onCancel={cancel} onSubmit={() => { onAnswer([value]) }} actions={<>
      <Button variant="outline" onClick={cancel}>{t('cancel')}</Button>
      <Button variant="primary" type="submit">{t('done')}</Button>
    </>}>
      <Input type={kind} className={clsx(css.input)} data-kind={kind} value={value} min={ask.min} max={ask.max} step={kind === 'time' ? 'any' : undefined}
        aria-label={title} onChange={(event) => { setValue(event.currentTarget.value) }} />
    </Surface>
  )
}

function Files({ ask, touch, onAnswer, onFiles, t }: Shared<'file'>): ReactNode {
  const input = useRef<HTMLInputElement>(null)
  const cancel = (): void => { onAnswer(undefined) }
  // A browser opens its file dialog only for a touch or a click of the person, so there is a button.
  const pick = (): void => { input.current?.click() }
  return (
    <Surface title={t(ask.multiple ? 'chooseFiles' : 'chooseFile')} touch={touch} onCancel={cancel} onSubmit={pick} actions={<>
      <Button variant="outline" onClick={cancel}>{t('cancel')}</Button>
      <Button variant="primary" type="submit" data-first>{t(ask.multiple ? 'pickFiles' : 'pickFile')}</Button>
    </>}>
      <input ref={input} type="file" hidden multiple={ask.multiple} accept={ask.accept}
        onChange={(event) => {
          const files = [...event.currentTarget.files ?? []]
          if (files.length > 0) onFiles(files)
        }} />
    </Surface>
  )
}

function Question({ ask, touch, onAnswer, t }: Shared<'alert' | 'confirm' | 'prompt' | 'leave'>): ReactNode {
  const [text, setText] = useState(ask.value)
  const { kind } = ask
  // The page that asks may be another one than the one in front, so only its own address counts.
  const title = kind === 'leave' ? t('leaveTitle') : t('says', { site: siteOf(ask.site) || t('thisPage') })
  // An alert has nothing to call off.
  const cancel = (): void => { onAnswer(kind === 'alert' ? [] : undefined) }
  return (
    <Surface title={title} body={kind === 'leave' ? ask.message || t('leaveBody') : ask.message} touch={touch} onCancel={cancel}
      onSubmit={() => { onAnswer(kind === 'prompt' ? [text] : []) }} actions={<>
        {kind !== 'alert' && <Button variant="outline" onClick={cancel}>{t(kind === 'leave' ? 'stay' : 'cancel')}</Button>}
        <Button variant="primary" type="submit" data-first>{t(kind === 'leave' ? 'leave' : 'ok')}</Button>
      </>}>
      {kind === 'prompt' && <Input type="text" className={clsx(css.input)} value={text} aria-label={ask.message || t('answer')}
        onChange={(event) => { setText(event.currentTarget.value) }} />}
    </Surface>
  )
}

/**
 * Render one question of the browser.
 * @param props - the question, where its field is, and who receives the answer.
 * @returns a list, a small card or a sheet.
 */
export function AskPanel({ ask, ...rest }: AskPanelProps): ReactNode {
  switch (ask.kind) {
    case 'select': return <List ask={ask} {...rest} />
    case 'value': return <Value ask={ask} {...rest} />
    case 'file': return <Files ask={ask} {...rest} />
    default: return <Question ask={ask} {...rest} />
  }
}
