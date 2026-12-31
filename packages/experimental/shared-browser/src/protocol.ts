/**
 * What the PC and the page say to each other about one shared browser.
 *
 * One browser belongs to one conversation. The agent and the people who look at it use the same page at the same time:
 * nobody takes control away from anybody, and there is no mode to switch. The PC runs the browser and sends pictures;
 * the page draws them and sends back what a person does.
 *
 * Carrier: one WebSocket per open view, at `SHARED_BROWSER_PATH?session=<id>`, behind DSH's own sign-in.
 *  - Text messages are JSON: `HostMessage` to the page, `ViewMessage` to the PC.
 *  - Binary messages to the page are pictures: 4 bytes big-endian length of a JSON `PictureHead`, that JSON, then a JPEG.
 *  - Binary messages to the PC are files: 4 bytes big-endian length of a JSON `FileHead`, that JSON, then the content.
 * All positions and sizes are CSS pixels of the browser's page, from its top left corner.
 */

/** The route of the WebSocket on DSH's web server. */
export const SHARED_BROWSER_PATH = '/api/shared-browser'

/** One tab of the shared browser. Links that open a new window open a tab. */
export interface BrowserTab {
  readonly id: string
  readonly title: string
  readonly url: string
  /**
   * The website has turned this browser away (403, 429 or a check by Cloudflare), whoever sits in front of it. The page
   * is shown all the same, because some let a person pass after a check. Gone with the next page.
   */
  readonly refused?: true
}

/** Everything around the picture. Sent when a view opens and after every change. */
export interface BrowserState {
  /** `none`: this conversation has no browser yet, or it has been closed. `failed`: it could not be started. */
  readonly phase: 'none' | 'starting' | 'open' | 'failed'
  readonly error?: string
  /** The active tab, which agent and people share. */
  readonly tab?: string
  readonly tabs: readonly BrowserTab[]
  readonly loading: boolean
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  /** Size of the browser's page. It follows the view that was used last. */
  readonly width: number
  readonly height: number
  /** The agent is doing something in the page right now. */
  readonly agent: boolean
  /** The agent cannot get any further by itself and says what it needs. It goes on by itself after somebody has helped. */
  readonly waiting?: { readonly reason: string }
}

/** Precedes a picture. */
export interface PictureHead {
  readonly sequence: number
  readonly width: number
  readonly height: number
  /** A better picture of a page that stands still, after quick ones while it moved. */
  readonly sharp: boolean
}

/** A place where a tap needs something from the device: its keyboard, a list, or a file. */
export interface PageField {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly kind: 'text' | 'multiline' | 'password' | 'email' | 'number' | 'tel' | 'url' | 'search' | 'code'
    | 'select' | 'date' | 'time' | 'datetime-local' | 'month' | 'week' | 'color' | 'file'
  /** The page's own `inputmode`. If it is there, it decides which keyboard opens. */
  readonly mode?: 'none' | 'text' | 'decimal' | 'numeric' | 'tel' | 'search' | 'email' | 'url'
  /** What is typed here has to stay as it is: no correction and no capital letter at the start. */
  readonly literal?: true
  /** A number that may be negative, so its keyboard needs a minus. */
  readonly negative?: true
}

/** One entry of a list on the page. */
export interface PageOption {
  readonly value: string
  readonly label: string
  readonly group?: string
  readonly selected: boolean
  readonly disabled: boolean
}

/** From the PC to a view. */
export type HostMessage =
  | { readonly type: 'state'; readonly state: BrowserState }
  /** What is where on the picture, so that a phone can open its keyboard in the same tap. */
  | { readonly type: 'fields'; readonly fields: readonly PageField[] }
  /** Where the agent does something, shown for a moment. */
  | { readonly type: 'agent'; readonly action: 'click' | 'fill' | 'select' | 'press' | 'scroll'; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly label: string }
  /** The browser cannot draw these itself: the view asks and sends `answer`. Gone when `closed` with the same id arrives. */
  | { readonly type: 'ask'; readonly id: string; readonly kind: 'select'; readonly field: PageField; readonly multiple: boolean; readonly options: readonly PageOption[] }
  | { readonly type: 'ask'; readonly id: string; readonly kind: 'value'; readonly field: PageField; readonly value: string; readonly min?: string; readonly max?: string }
  | { readonly type: 'ask'; readonly id: string; readonly kind: 'file'; readonly multiple: boolean; readonly accept: string }
  /** `site`: the address of the page that asks. Not always the one in front by now, so only this may be named as the asker. */
  | { readonly type: 'ask'; readonly id: string; readonly kind: 'alert' | 'confirm' | 'prompt' | 'leave'; readonly message: string; readonly value: string; readonly site: string }
  | { readonly type: 'closed'; readonly id: string }
  /** One line for the person, for example why an address does not open. */
  | { readonly type: 'notice'; readonly text: string }
  /** The CSS cursor under the pointer, for a mouse. */
  | { readonly type: 'cursor'; readonly cursor: string }

/** Keys held down: 1 Alt, 2 Control, 4 Meta, 8 Shift, added up. */
export type Modifiers = number

/** From a view to the PC. */
export type ViewMessage =
  /**
   * First message, and whenever the place for the picture or DSH's theme changes. `scale`: device pixels per CSS pixel.
   * `dark`: DSH is dark here, so websites that have a dark look show it.
   */
  | { readonly type: 'view'; readonly width: number; readonly height: number; readonly scale: number; readonly touch: boolean; readonly visible: boolean; readonly dark?: boolean }
  /** The picture is on the screen. The next one comes only after this. */
  | { readonly type: 'shown'; readonly sequence: number }
  | { readonly type: 'pointer'; readonly action: 'move' | 'down' | 'up'; readonly x: number; readonly y: number; readonly button: 'none' | 'left' | 'middle' | 'right'; readonly count: number; readonly modifiers: Modifiers }
  /** A finger's tap: one whole click. */
  | { readonly type: 'tap'; readonly x: number; readonly y: number; readonly count: number }
  | { readonly type: 'scroll'; readonly x: number; readonly y: number; readonly dx: number; readonly dy: number }
  /** Finished text, also from autocorrect, dictation and the clipboard. */
  | { readonly type: 'text'; readonly text: string }
  /** Keys that are no text: Enter, Backspace, arrows, shortcuts. `key` and `code` as in a KeyboardEvent. */
  | { readonly type: 'key'; readonly action: 'down' | 'up'; readonly key: string; readonly code: string; readonly modifiers: Modifiers; readonly repeat: boolean }
  /** What a person has typed into the address line. Words without an address are searched for. */
  | { readonly type: 'go'; readonly address: string }
  | { readonly type: 'back' | 'forward' | 'reload' | 'stop' }
  | { readonly type: 'tab'; readonly action: 'show' | 'close'; readonly tab: string }
  | { readonly type: 'answer'; readonly id: string; readonly accept: boolean; readonly values: readonly string[] }
  /** Copy what is selected on the page. Answered with `copied`. */
  | { readonly type: 'copy' }
  /** "I am finished": the agent goes on at once instead of after a quiet moment. */
  | { readonly type: 'continue' }
  /** Close this conversation's browser and forget everything in it. */
  | { readonly type: 'end' }

/** Precedes a file for an `ask` of the kind `file`. Several files are several messages; `last` ends them. */
export interface FileHead {
  readonly id: string
  readonly name: string
  readonly mime: string
  readonly last: boolean
}

/** Answers `copy`. */
export interface CopiedMessage { readonly type: 'copied'; readonly text: string }
