import { useState, type KeyboardEvent, type ReactNode } from 'react'
import { IconChevronDownOutlineRegular, IconInspectOutlineRegular, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import { bridgeRow, type BridgeIcon, type RowState } from './rows.ts'
import css from './BridgeRow.module.css'

const SHAPES: Record<BridgeIcon, ReactNode> = {
  laptop: <><rect x="4" y="5" width="16" height="11" rx="2" /><path d="M2 20h20" /></>,
  person: <><circle cx="12" cy="8" r="4" /><path d="M5 21a7 7 0 0 1 14 0" /></>,
  restart: <><path d="M21 12a9 9 0 1 1-9-9c2.5 0 4.9 1 6.7 2.7L21 8" /><path d="M21 3v5h-5" /></>,
}

export const Icon = ({ shape }: { shape: BridgeIcon }) => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{SHAPES[shape]}</svg>
)

function read(props: ToolCallViewProps): { state: RowState; args: string; result: string } {
  if (props.phase === 'preparing') return { state: 'preparing', args: '', result: '' }
  const { block } = props
  if (!('kind' in block)) return { state: 'running', args: block.argsRaw, result: '' }
  const result = block.content.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n') || (block.error?.code ?? '')
  const state = block.error?.code === 'interrupted' ? 'stopped' : block.isError ? 'error' : 'ok'
  return { state, args: block.call?.argsRaw ?? '', result }
}

/** One line in the look of the built-in rows, which opens to the full message or answer. */
export function BridgeRow(props: ToolCallViewProps) {
  const [expanded, setExpanded] = useState(false)
  const { state, args, result } = read(props)
  const { title, summary, body, icon } = bridgeRow(props.toolName, state, args, result)
  const busy = state === 'preparing' || state === 'running'
  const expandable = body !== '' && body !== summary
  const open = expanded && expandable
  const toggle = () => { setExpanded(value => !value) }
  const disclosure = expandable
    ? {
        role: 'button',
        tabIndex: 0,
        'aria-expanded': open,
        onClick: toggle,
        onKeyDown: (event: KeyboardEvent) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          toggle()
        },
      }
    : {}
  return (
    <div className={css.card} data-tool={props.toolName} data-state={state}>
      <div className={css.row} data-expandable={expandable || undefined} {...disclosure}>
        <span className={css.leading}>
          {open ? <IconChevronDownOutlineRegular /> : <span className={css.idle}><Icon shape={icon} /></span>}
          {expandable && !open && <span className={css.hover}><IconChevronDownOutlineRegular /></span>}
        </span>
        <TextShimmer active={busy}>
          <span className={css.title}><TextShimmer>{title}</TextShimmer></span>
          {summary !== '' && <span className={css.separator} data-shimmer-decoration aria-hidden />}
          <span className={css.summary} data-state={state}><TextShimmer>{summary}</TextShimmer></span>
        </TextShimmer>
      </div>
      {open && (
        <>
          <pre className={css.body} data-state={state}>{body}</pre>
          {props.inspect !== undefined && (
            <button type="button" className={css.inspect} onClick={props.inspect}><IconInspectOutlineRegular />Inspect</button>
          )}
        </>
      )}
    </div>
  )
}
