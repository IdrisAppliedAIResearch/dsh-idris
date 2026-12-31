/** What stands beside the files of one conversation, such as its browser. */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ArtifactSource, SourceState } from './service.ts'

/** Something beside the files, as it stands right now. */
export interface Extra extends SourceState { readonly source: ArtifactSource }

const alike = (a: Extra, b: Extra | undefined): boolean =>
  a.source === b?.source && a.present === b.present && a.waiting === b.waiting && a.detail === b.detail

/**
 * Follow all of them.
 * @param sources - what other plugins have added.
 * @param session - the conversation.
 * @returns the ones that there are, in the order in which they were added.
 */
export function extrasOf(sources: ObservableSnapshot<readonly ArtifactSource[]>, session: SessionId): ObservableSnapshot<readonly Extra[]> {
  let extras: readonly Extra[] = []
  return {
    getSnapshot() {
      const next = sources.getSnapshot().map(source => ({ ...source.state(session).getSnapshot(), source })).filter(extra => extra.present)
      if (next.length !== extras.length || !next.every((extra, i) => alike(extra, extras.at(i)))) extras = next
      return extras
    },
    subscribe(listener) {
      let stops: (() => void)[] = []
      const follow = (): void => {
        for (const stop of stops) stop()
        stops = sources.getSnapshot().map(source => source.state(session).subscribe(listener))
      }
      follow()
      const stop = sources.subscribe(() => {
        follow()
        listener()
      })
      return () => { for (const end of [stop, ...stops]) end() }
    },
  }
}
