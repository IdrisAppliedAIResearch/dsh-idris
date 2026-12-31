/** What the tab's body and title get from the plugin. */
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type { SharedBrowserView } from '../../types.ts'
import type { BrowserView, ViewState } from '../model/view.ts'

/** The view behind a sidebar tab, found by the tab's own key. */
export interface BrowserInjected {
  /** @param key - the sidebar tab. @returns its model. */
  readonly view: (key: string) => BrowserView
  /** @param element - a tab that can be seen from now on. @returns says that it cannot be seen any more. */
  readonly front: (element: HTMLElement) => () => void
  readonly hooks: { readonly past: HostObservable<SharedBrowserView> }
  readonly keyedHooks: { readonly browser: (key: string) => HostObservable<ViewState> }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** Buttons of other plugins at the end of the browser's toolbar. */
    'sharedBrowser.actions': {
      kind: 'list'
      scope: 'session'
      owner: {
        /** The kind of the browser's tab. */
        readonly kind: string
      }
    }
  }
}

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    /** An address to open, for example from a link in the chat. */
    browser: { readonly url?: string }
  }
}
