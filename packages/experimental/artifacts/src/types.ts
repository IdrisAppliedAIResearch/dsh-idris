/** What a conversation has made, as the host tells it to the page. Pure types. */
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment/types'
import type {} from '@deepseek-ai/dsh-session-projection/types'

/** A file that the agent, one of its programs or one of its subagents has made or changed. It may be gone by now. */
export interface MadeFile {
  /** Where it is, complete. */
  readonly path: string
  /** When it was made or changed last. */
  readonly time: number
  /** The turn of this conversation in which that happened. */
  readonly turn: number
  /** The agent has handed it over with DSH's own tool for that. */
  readonly presented?: true
  /** A program or a subagent has made it, so what is in it may come from anywhere, such as a page from the web. */
  readonly found?: true
}

/** A picture that a tool has returned and that is no file. */
export interface MadePicture {
  readonly picture: ImageAttachmentRef
  readonly time: number
  readonly turn: number
}

/** Everything that the whole conversation has made, the oldest first. */
export interface MadeView {
  readonly files: readonly MadeFile[]
  readonly pictures: readonly MadePicture[]
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** Files that the log itself does not tell about: made by a program or by a subagent, and found on the disk. */
    'plugin:artifacts/made': { readonly turn: number; readonly files: readonly { readonly path: string; readonly time: number }[] }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** What the open conversation has made. */
    artifacts: MadeView
  }
}
