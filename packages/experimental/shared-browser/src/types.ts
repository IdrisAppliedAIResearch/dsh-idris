/** What the host tells a page about the browser of a conversation. Pure types. */
import type {} from '@deepseek-ai/dsh-session-projection/types'

/** What the whole log says, however long ago it was. */
export interface SharedBrowserView {
  /** The agent has used a browser here. */
  readonly used: boolean
  /** The agent waits for the person right now. */
  readonly waiting: boolean
  /** The last website that the agent has been to. The browser itself may be gone by now. */
  readonly url?: string
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** The agent's browser in the open conversation. */
    sharedBrowser: SharedBrowserView
  }
}
