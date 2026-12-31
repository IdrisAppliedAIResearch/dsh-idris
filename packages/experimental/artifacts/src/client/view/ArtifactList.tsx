/** The list behind the button in the window: everything that the conversation has made, the newest first. */
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import {
  FileTypeIcon, IconChevronDownOutlineRegular, IconFlatListOutlineRegular, MenuSurface, StateDot, Tooltip, useAnchoredPosition,
  useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { Extra } from '../extras.ts'
import type {} from '../locales.ts'
import type { Artifact, Artifacts } from '../model/collection.ts'
import type { ArtifactSource } from '../service.ts'
import css from './Artifacts.module.css'

/** What the button and the list get from the plugin. */
export interface ListInjected {
  readonly open: (artifact: Artifact) => void
  readonly openExtra: (source: ArtifactSource) => void
  /** The person looks at the list. Everything in it is known now, and the PC is asked which files are still there. */
  readonly refresh: () => void
  readonly hooks: {
    readonly artifacts: HostObservable<Artifacts>
    readonly extras: HostObservable<readonly Extra[]>
    /** Something was made that the person has not seen. */
    readonly news: HostObservable<boolean>
  }
}

type ListProps = InjectFace<ListInjected> & PropsLocale<'artifacts'> & {
  /** The id of what is shown below this list, or its kind if it is no file. */
  readonly current?: string | undefined
}

const HIDDEN: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }

/** The time of today, and the day of everything before. */
function when(time: number): string {
  const date = new Date(time)
  const today = date.toDateString() === new Date().toDateString()
  return date.toLocaleString(undefined, today ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : { day: 'numeric', month: 'short' })
}

/**
 * Render the button and its list.
 * @param props - what there is, what is shown, and the way to the rest.
 * @returns a button for the head of the window, or nothing as long as there is nothing to choose.
 */
export function ArtifactList(props: ListProps): ReactNode {
  const { refresh, useArtifacts, useExtras, useNews, t } = props
  const { results, others } = useArtifacts(value => value)
  const extras = useExtras(value => value)
  const news = useNews(value => value)
  const [shown, setShown] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  useDismissOnOutsidePointer(root, shown, setShown, menu)
  const count = results.length + extras.length
  if (count === 0 && others.length === 0) return null
  return (
    <div ref={root} className={css.anchor}>
      <Tooltip label={t('list')} side="bottom" delayMs={500}>
        <button ref={button} type="button" className={css.list} aria-label={t(news ? 'news' : 'list')} aria-expanded={shown} data-artifact-list
          onClick={() => {
            if (!shown) refresh()
            setShown(!shown)
          }}>
          <IconFlatListOutlineRegular size={15} />
          <span>{count}</span>
          {news && <span className={css.news} aria-hidden="true" />}
        </button>
      </Tooltip>
      {shown && createPortal(<List {...props} results={results} others={others} extras={extras} button={button} menu={menu} close={() => {
        setShown(false)
        button.current?.focus()
      }} />, document.body)}
    </div>
  )
}

type OpenListProps = ListProps & Artifacts & {
  readonly extras: readonly Extra[]
  readonly button: RefObject<HTMLButtonElement>
  readonly menu: RefObject<HTMLDivElement>
  readonly close: () => void
}

function List({ current, results, others, extras, button, menu, close, open, openExtra, t }: OpenListProps): ReactNode {
  const [more, setMore] = useState(() => others.some(one => one.id === current))
  const place = useAnchoredPosition({ open: true, anchorRef: button, panelRef: menu, align: 'end', gap: 5, margin: 8 })
  const placed = place !== null
  useEffect(() => {
    if (!placed) return
    // The keyboard goes on from what is open now, and that is in sight also in a long list.
    const row = menu.current?.querySelector<HTMLElement>('[aria-current]') ?? menu.current?.querySelector('button')
    row?.focus({ preventScroll: true })
    row?.scrollIntoView({ block: 'nearest' })
  }, [placed, menu])
  const keyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      close()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const rows = [...event.currentTarget.querySelectorAll('button')]
    const at = rows.findIndex(row => row === document.activeElement) + (event.key === 'ArrowDown' ? 1 : -1)
    rows.at(at % rows.length)?.focus()
  }
  const row = (one: Artifact): ReactNode => (
    <Row key={one.id} current={one.id === current} title={one.path} icon={<FileTypeIcon path={one.path ?? 'picture.png'} size={24} />}
      name={one.name || t('picture')} onChoose={() => {
        close()
        open(one)
      }}>{when(one.time)}</Row>
  )
  return (
    <MenuSurface ref={menu} className={css.menu} style={place ?? HIDDEN} onKeyDown={keyDown}>
      <ul className={css.rows} aria-label={t('list')}>
        {extras.map(({ source, waiting, detail }) => (
          <Row key={source.kind} current={source.kind === current} waiting={waiting} name={source.title()}
            icon={<><source.icon size={18} />{waiting && <StateDot state="warning" className={css.dot} />}</>} onChoose={() => {
              close()
              openExtra(source)
            }}>{waiting ? source.waiting() : detail}</Row>
        ))}
        {results.map(row)}
        {others.length > 0 && (
          <li>
            <button type="button" className={css.others} aria-expanded={more} onClick={() => { setMore(!more) }}>
              {t('others', { count: String(others.length) })}
              <IconChevronDownOutlineRegular size={12} />
            </button>
          </li>
        )}
        {more && others.map(row)}
      </ul>
    </MenuSurface>
  )
}

function Row({ current, waiting = false, title, icon, name, onChoose, children }: {
  readonly current: boolean
  readonly waiting?: boolean
  readonly title?: string | undefined
  readonly icon: ReactNode
  readonly name: string
  readonly onChoose: () => void
  readonly children: ReactNode
}): ReactNode {
  return (
    <li>
      <button type="button" className={css.row} aria-current={current || undefined} title={title} onClick={onChoose}>
        <span className={css.icon}>{icon}</span>
        <span className={css.name}>{name}</span>{' '}
        <span className={css.time} data-waiting={waiting || undefined}>{children}</span>
      </button>
    </li>
  )
}
