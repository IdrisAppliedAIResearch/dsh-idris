import { useId, useState, type ComponentType } from 'react'
import { IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { Icon } from './BridgeRow.tsx'
import css from './RestartNotice.module.css'

type TriggerProps = PropsRuntime<'conversation.chat.node', 'turn-trigger'> & PropsLocale<'chat'>

/** The outcome in one line, if a message comes from a restart that the agent wanted. */
export function restartSummary(source: unknown): string | undefined {
  const { kind, summary } = (typeof source === 'object' && source !== null ? source : {}) as Record<string, unknown>
  return kind === 'restart' && typeof summary === 'string' && summary !== '' ? summary : undefined
}

function when(time: number, t: TriggerProps['t']): string {
  const [date, now] = [new Date(time), new Date()]
  const clock = [date.getHours(), date.getMinutes()].map(part => String(part).padStart(2, '0')).join(':')
  if (date.toDateString() === now.toDateString()) return clock
  const params = { y: date.getFullYear(), m: date.getMonth() + 1, d: date.getDate() }
  return `${date.getFullYear() === now.getFullYear() ? t('clock.md', params) : t('clock.ymd', params)} ${clock}`
}

/** The look of DSH's own notices, with the outcome as the title instead of "Execution requested". */
function RestartNotice({ node: { data }, summary, t }: Pick<TriggerProps, 'node' | 't'> & { summary: string }) {
  const [open, setOpen] = useState(false)
  const body = useId()
  return (
    <section className={css.root} data-turn-trigger>
      <button className={css.header} type="button" aria-expanded={open} aria-controls={body} onClick={() => { setOpen(!open) }}>
        <span className={css.icon}><Icon shape="restart" /></span>
        <span className={css.title}>{summary}</span>
        <time className={css.time} dateTime={new Date(data.time).toISOString()}>{when(data.time, t)}</time>
        <span className={css.chevron} data-open={open || undefined}><IconChevronDownOutlineRegular size={12} /></span>
      </button>
      {open && (
        <div id={body} className={css.body}>
          <p className={css.explanation}>{t('message.trigger.explanation')}</p>
          <div className={css.content}>{data.content.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n')}</div>
        </div>
      )}
    </section>
  )
}

/** Draws what woke the agent: a restart here, everything else as before. */
export function turnTrigger(original: () => unknown) {
  return function TurnTrigger(props: TriggerProps) {
    const summary = restartSummary(props.node.data.source)
    if (summary !== undefined) return <RestartNotice node={props.node} summary={summary} t={props.t} />
    const Original = original() as ComponentType<TriggerProps> | undefined
    // DSH then takes this row out and uses its own again.
    if (Original === undefined) throw new Error('the original row for what wakes an agent is gone')
    return <Original {...props} />
  }
}
