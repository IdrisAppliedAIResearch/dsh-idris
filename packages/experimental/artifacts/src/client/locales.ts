/** The words of the artifacts. Languages without their own words show the English ones. */
import type {} from '@deepseek-ai/dsh-client-ui-slots'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The button in the header and the list of results. */
    artifacts: ArtifactsKey
  }
}

/** Namespace of these words. */
export const NAMESPACE = 'artifacts'

/** English words. */
export const en = {
  name: 'Artifacts',
  news: 'Artifacts, something new',
  waiting: 'Artifacts, the browser waits for you',
  show: 'Show artifacts',
  hide: 'Hide artifacts',
  list: 'All artifacts',
  others: 'Other files ({count})',
  picture: 'Picture',
  share: 'Share or save',
  shareAgain: 'Ready. Tap again to share',
  shareFailed: 'Could not read the file',
  pictureFailed: 'Could not load the picture',
} satisfies Record<string, string>

/** Key of one text. */
export type ArtifactsKey = keyof typeof en
