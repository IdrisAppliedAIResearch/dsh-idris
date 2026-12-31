/** A browser tool's row in the chat: one line that opens the browser, with the details behind its icon. */
import type { MouseEvent, ReactNode } from 'react'
import clsx from 'clsx'
import { DisclosureRow, IconGlobeOutlineRegular, IconInspectOutlineRegular, StateDot, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsLocale, PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import { readFields } from '../../log.ts'
import type {} from '../locales.ts'
import { browserRow, readable, type RowState } from './rows.ts'
import css from './BrowserRow.module.css'

/** What the row can do. */
export interface BrowserRowInjected {
  /** Show the conversation's browser. */
  readonly openBrowser: () => void
}

/** Props of {@link BrowserRow}. */
export type BrowserRowProps = ToolCallViewProps & PropsLocale<'sharedBrowser'> & PropsRenderFactories & BrowserRowInjected

/** A picture as DSH keeps it with the conversation. */
type StoredImage = Parameters<ToolCallViewProps['loadImage']>[0]

/** What the row reads out of a call. */
interface Call {
  readonly state: RowState
  readonly args: string
  readonly result: string
  readonly images: readonly StoredImage[]
}

const measure = (value: unknown): boolean => typeof value === 'number' && value > 0

/** The log may be older than this page or changed by hand, so a picture is shown only if it says what it is. */
function isStored(image: Partial<StoredImage> | undefined): image is StoredImage {
  return typeof image?.attachmentId === 'string' && image.attachmentId !== '' && /^image\//.test(image.mediaType ?? '')
    && measure(image.width) && measure(image.height)
}

function read(props: ToolCallViewProps): Call {
  if (props.phase === 'preparing') return { state: 'preparing', args: '', result: '', images: [] }
  if (props.phase === 'start') return { state: 'running', args: props.block.argsRaw, result: '', images: [] }
  const { block } = props
  const result = block.content.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n') || (block.error?.code ?? '')
  return {
    state: block.error?.code === 'interrupted' ? 'stopped' : block.isError ? 'error' : 'ok',
    args: block.call?.argsRaw ?? '',
    result,
    // The model has a picture for one step only. What was returned stays in the log, so the chat goes on showing it.
    images: block.content.flatMap(item => item.type === 'image' && isStored(item.attachment) ? [item.attachment] : []),
  }
}

/** What the agent saw: the picture as DSH shows any picture of a tool, and below it where it is from. */
function Seen({ images, result, loadImage, renderFactorySlot }: Pick<Call, 'images' | 'result'>
  & Pick<BrowserRowProps, 'loadImage' | 'renderFactorySlot'>): ReactNode {
  const { url, file } = readFields(result)
  return (
    <div className={css.seen}>
      {renderFactorySlot('conversation.images.content', { images: images.map(attachment => ({ attachment })), loadImage, align: 'start' })}
      {[url, file].map(line => typeof line === 'string' && line !== '' && <div key={line} className={css.origin}>{line}</div>)}
    </div>
  )
}

/**
 * Render one call.
 * @param props - the call, the words, and the way to the browser.
 * @returns the row.
 */
export function BrowserRow(props: BrowserRowProps): ReactNode {
  const { toolName, useDisclosure, inspect, openBrowser, loadImage, renderFactorySlot, t } = props
  const { expanded, toggle } = useDisclosure()
  const { state, args, result, images } = read(props)
  const row = browserRow(toolName, state, args, result)
  const title = t(row.title)
  const summary = typeof row.summary === 'string' ? row.summary : t(row.summary.key, row.summary.params)
  const { waiting } = row
  const running = row.state === 'preparing' || row.state === 'running'
  // While the agent waits, the reason is there in full and all of the row leads to the browser, so there is nothing to unfold.
  const expandable = !waiting && (args !== '' || result !== '')
  const open = expanded && expandable
  const pictured = images.length > 0
  const link = waiting ? t('row.show') : summary
  const show = (event: MouseEvent): void => {
    event.stopPropagation()
    openBrowser()
  }
  return (
    <div className={css.row} data-tool={toolName} data-state={row.state} data-waiting={waiting || undefined}>
      {/* The mouse may click anywhere on the line; the keyboard has the buttons in it. Where the agent took a picture, the line
          shows that, and the name of the page leads to the browser, as the path in DSH's own rows leads to the file. */}
      <div onClick={pictured ? toggle : show}>
        <DisclosureRow icon={waiting ? <StateDot state="warning" /> : <IconGlobeOutlineRegular />} title={title} titleClassName={clsx(waiting && css.needed)}
          open={open} expandable={expandable} running={running && !waiting} keepContentWhenOpen onToggle={toggle}
          collapsedContent={<>
            {link !== '' && <span className={css.separator} data-shimmer-decoration aria-hidden="true" />}
            <button type="button" className={css.link} data-apart={pictured || waiting || undefined} onClick={show}
              aria-label={link === '' ? t('row.show') : undefined}>
              <TextShimmer>{link}</TextShimmer>
            </button>
          </>}
        />
        {waiting && summary !== '' && <p className={css.reason}>{summary}</p>}
      </div>
      {open && (
        <div className={css.details}>
          {pictured
            ? <Seen images={images} result={result} loadImage={loadImage} renderFactorySlot={renderFactorySlot} />
            : (
              <div className={css.card}>
                {args !== '' && <div className={css.section}><span className={css.label}>{t('row.input')}</span><span className={css.text}>{args}</span></div>}
                {result !== '' && (
                  <div className={css.section}>
                    <span className={css.label}>{t('row.output')}</span>
                    <span className={css.text} data-error={row.state === 'error' || undefined}>{readable(result)}</span>
                  </div>
                )}
              </div>
            )}
          {inspect !== undefined && <button type="button" className={css.inspect} onClick={inspect}><IconInspectOutlineRegular />{t('row.inspect')}</button>}
        </div>
      )}
    </div>
  )
}
