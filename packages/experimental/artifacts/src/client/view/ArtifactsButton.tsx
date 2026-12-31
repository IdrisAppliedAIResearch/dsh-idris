/** The one button in the conversation's header: shows what the conversation has made, and hides it again. */
import type { ReactNode } from 'react'
import { Button, IconDeliverDocRegular, StateDot, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { Extra } from '../extras.ts'
import type {} from '../locales.ts'
import type { Artifacts } from '../model/collection.ts'
import css from './Artifacts.module.css'

/** What the button gets from the plugin. */
export interface ButtonInjected {
  readonly toggle: () => void
  readonly hooks: {
    readonly artifacts: HostObservable<Artifacts>
    readonly extras: HostObservable<readonly Extra[]>
    /** One of the artifacts is on the screen. */
    readonly shown: HostObservable<boolean>
    /** Something was made that the person has not seen. */
    readonly news: HostObservable<boolean>
  }
}

/** Props of {@link ArtifactsButton}. */
export type ArtifactsButtonProps = PropsRuntime<'conversation.session.header.utilities'> & PropsLocale<'artifacts'> & InjectFace<ButtonInjected>

/**
 * Render the button.
 * @param props - what there is, and whether it is shown.
 * @returns the button, or nothing as long as there is nothing to show.
 */
export function ArtifactsButton({ toggle, useArtifacts, useExtras, useShown, useNews, t }: ArtifactsButtonProps): ReactNode {
  const some = useArtifacts(({ results, others }) => results.length + others.length > 0)
  const present = useExtras(extras => extras.length > 0)
  const waiting = useExtras(extras => extras.some(extra => extra.waiting))
  const shown = useShown(value => value)
  const news = useNews(value => value)
  if (!some && !present) return null
  return (
    <Tooltip label={t(shown ? 'hide' : 'show')} side="bottom" delayMs={500}>
      <Button size="sm" className={css.button} aria-label={t(waiting ? 'waiting' : news ? 'news' : 'name')} aria-pressed={shown}
        data-artifacts-button onClick={toggle}>
        <IconDeliverDocRegular />
        {waiting ? <StateDot state="warning" className={css.dot} /> : news && <span className={css.news} aria-hidden="true" />}
      </Button>
    </Tooltip>
  )
}
