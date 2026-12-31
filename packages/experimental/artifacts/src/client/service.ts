/** `ctx.artifacts`: other plugins add things here that are no file, such as the agent's browser. */
import type { ComponentType } from 'react'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** How such a thing stands in one conversation. */
export interface SourceState {
  /** There is something to show. */
  readonly present: boolean
  /** It needs the person right now. */
  readonly waiting: boolean
  /** One line about it, such as the address of a page. */
  readonly detail?: string
}

/** One thing beside the files. It lives in a tab of its own in the right sidebar. */
export interface ArtifactSource {
  /** The kind of its tab. */
  readonly kind: string
  readonly icon: ComponentType<IconProps>
  readonly title: () => string
  /** What the line says while it needs the person. */
  readonly waiting: () => string
  readonly state: (session: SessionId) => ObservableSnapshot<SourceState>
  readonly open: (session: SessionId) => void
}

/** The public face. */
export interface ArtifactsService {
  /** @param source - something to show beside the files. @returns takes it away again. */
  add(source: ArtifactSource): () => void
}
