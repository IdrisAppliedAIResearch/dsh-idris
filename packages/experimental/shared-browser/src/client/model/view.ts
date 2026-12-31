/** One open view of a conversation's browser: its connection, what the PC has said, and the newest picture. No DOM here. */
import { createSnapshotStore, type ObservableSnapshot, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { BrowserState, HostMessage, PageField, ViewMessage } from '../../protocol.ts'
import { Link, type BinarySocket, type LinkState } from './link.ts'
import type { Rect } from './lens.ts'
import { Pictures, type Picture } from './pictures.ts'
import { filePacket, readMessage, readPicture } from './wire.ts'

/** Something the browser cannot draw by itself, so that the page has to ask. */
export type Ask = Extract<HostMessage, { type: 'ask' }>

/** Where the agent has just done something. */
export interface AgentMark extends Rect { readonly action: Extract<HostMessage, { type: 'agent' }>['action'] }

/** Everything a component draws from. */
export interface ViewState {
  /** What the PC said last; nothing before the first word. */
  readonly browser?: BrowserState | undefined
  /** The connection has been gone long enough for the person to notice. */
  readonly outage?: Exclude<LinkState, 'open'> | undefined
  readonly asks: readonly Ask[]
  readonly notice?: string | undefined
  readonly cursor: string
  /** There is a picture to look at. */
  readonly pictured: boolean
  /** What the person is typing into the address line. Kept here, so that nothing that happens around it takes it away. */
  readonly draft?: string | undefined
  /** Counts the pages that were shown one after the other. A page that only rewrites its own address stays the same. */
  readonly page: number
  /** The address that the person has just asked for, until the page is there. */
  readonly wanted?: string | undefined
}

/** The place for the picture as the PC wants to know it. */
export type ViewPlace = Omit<Extract<ViewMessage, { type: 'view' }>, 'type' | 'visible' | 'dark'>

/** What draws the pictures and the agent's marks. */
export interface ViewScreen {
  readonly picture: (picture: Picture) => void
  readonly mark: (mark: AgentMark) => void
}

const RESIZE_MS = 120
const OUTAGE_MS = 1200
const NOTICE_MS = 8000
const COPY_MS = 4000
/** A view that is only out of sight for a moment, because the person looks into another tab, keeps its connection. */
const LINGER_MS = 20_000
/** After this long in the background a phone may have cut the connection without telling the page. */
const ASLEEP_MS = 10_000

/**
 * The address of the page that is shown.
 * @param browser - the browser as the PC describes it.
 * @returns the active tab's address, or words that were searched for; nothing without a page.
 */
export function addressOf(browser: BrowserState | undefined): string {
  return browser?.tabs.find(tab => tab.id === browser.tab)?.url ?? ''
}

/** An address without the part that a page changes while it stays the same. */
const placeOf = (url: string): string => url.replace(/[?#].*$/s, '')

/** The model behind one tab of the sidebar. */
export class BrowserView {
  /** What the components draw from. */
  readonly state: ObservableSnapshot<ViewState>
  /** Fields on the current picture. Read when a finger touches, never drawn. */
  fields: readonly PageField[] = []
  /** The person has the cursor in the address line. */
  editing = false
  /** The newest picture, kept so that a view that comes back has something to show at once. */
  latest: Picture | undefined

  private readonly store: SnapshotStore<ViewState>
  private readonly link: Link
  private readonly pictures: Pictures
  private screen: ViewScreen | undefined
  private place: ViewPlace | undefined
  private visible = false
  private dark = false
  private hiddenSince: number | undefined
  private address: string | undefined
  /** The link that was opened last, by the number of its click. */
  private followed: number | undefined
  /** The PC has begun to load another page, or the same one again. */
  private leaving = false
  private copied: ((text: string | undefined) => void) | undefined
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  /**
   * @param open - makes a new, signed-in WebSocket to this conversation's browser.
   * @param decode - decodes a picture away from the main path.
   */
  constructor(open: () => BinarySocket, decode: (image: Blob) => Promise<ImageBitmap> = image => createImageBitmap(image)) {
    this.state = this.store = createSnapshotStore<ViewState>({ asks: [], cursor: 'default', pictured: false, page: 0 })
    this.pictures = new Pictures(decode, (picture) => { this.draw(picture) }, (sequence) => { this.send({ type: 'shown', sequence }) })
    this.link = new Link(open, {
      changed: (state) => { this.linked(state) },
      text: (data) => { this.hear(data) },
      binary: (data) => {
        const picture = readPicture(data)
        if (picture !== undefined) this.pictures.add(picture)
      },
    })
  }

  /**
   * Connect a screen to this view.
   * @param screen - draws from now on.
   * @returns takes the screen away again.
   */
  attach(screen: ViewScreen): () => void {
    this.stop('linger')
    this.screen = screen
    this.link.start()
    if (this.latest !== undefined) screen.picture(this.latest)
    return () => {
      if (this.screen !== screen) return
      this.screen = undefined
      this.show(false)
      this.after('linger', LINGER_MS, () => { this.link.stop() })
    }
  }

  /** The tab is gone. */
  dispose(): void {
    for (const name of [...this.timers.keys()]) this.stop(name)
    this.link.stop()
    this.pictures.reset()
    this.latest?.image.close()
    this.latest = undefined
  }

  /** @param message - what the person does. Without a connection it is lost, as it would be meant for an old picture. */
  send(message: ViewMessage): void {
    this.link.send(JSON.stringify(message))
  }

  /** @param place - the size of the place for the picture. The first one is sent at once, later ones when they rest. */
  resize(place: ViewPlace): void {
    const first = this.place === undefined
    this.place = place
    if (first) this.look()
    else this.after('resize', RESIZE_MS, () => { this.look() })
  }

  /** @param visible - whether the person can see the picture. */
  show(visible: boolean): void {
    if (this.visible === visible) return
    this.visible = visible
    const asleep = this.hiddenSince !== undefined && Date.now() - this.hiddenSince > ASLEEP_MS
    this.hiddenSince = visible ? undefined : Date.now()
    if (visible && asleep) this.link.renew()
    else this.look()
  }

  /** @param dark - whether DSH is dark here, so that websites can be it too. */
  shade(dark: boolean): void {
    if (this.dark === dark) return
    this.dark = dark
    this.look()
  }

  /** Try to connect again now. */
  reconnect(): void { this.link.renew() }

  /**
   * Open what the person has typed or tapped; waits for the connection if there is none.
   * @param address - an address or words to search for.
   */
  go(address: string): void {
    this.callOff()
    this.update({ draft: undefined, wanted: address, notice: undefined })
    if (!this.link.send(JSON.stringify({ type: 'go', address } satisfies ViewMessage))) this.address = address
  }

  /**
   * Open a link from the chat, once: DSH hands it over again whenever the tab comes back, and the page has moved on by then.
   * @param address - where it leads.
   * @param click - a number that is new with every click.
   */
  follow(address: string, click: number): void {
    if (this.followed === click) return
    this.followed = click
    this.go(address)
  }

  /** @param type - where to go from the page that is shown, or `end` to close the browser. */
  steer(type: 'back' | 'forward' | 'reload' | 'stop' | 'end'): void {
    this.callOff()
    if (type === 'end') this.update({ draft: undefined, wanted: undefined, notice: undefined })
    this.send({ type })
  }

  /** @param draft - the text in the address line, or nothing when it shows the page's address again. */
  type(draft: string | undefined): void { this.update({ draft }) }

  /**
   * @param ask - the question.
   * @param values - the answer, or nothing when the person has called it off.
   */
  answer(ask: Ask, values: readonly string[] | undefined): void {
    this.send({ type: 'answer', id: ask.id, accept: values !== undefined, values: values ?? [] })
    this.forget(ask.id)
  }

  /**
   * @param ask - the question for files.
   * @param files - the chosen files, at least one.
   */
  upload(ask: Ask, files: readonly File[]): void {
    files.forEach((file, index) => {
      this.link.send(filePacket({ id: ask.id, name: file.name, mime: file.type, last: index === files.length - 1 }, file))
    })
    this.forget(ask.id)
  }

  /** @returns what is selected on the page, or nothing when no answer came. */
  copy(): Promise<string | undefined> {
    this.copied?.(undefined)
    return new Promise((resolve) => {
      this.copied = (text) => {
        this.stop('copy')
        this.copied = undefined
        resolve(text)
      }
      this.after('copy', COPY_MS, () => { this.copied?.(undefined) })
      this.send({ type: 'copy' })
    })
  }

  /** A page that waits for an answer does nothing else, not even leave. */
  private callOff(): void {
    for (const ask of this.store.getSnapshot().asks) this.answer(ask, undefined)
  }

  private look(): void {
    this.stop('resize')
    if (this.place !== undefined) this.send({ type: 'view', ...this.place, visible: this.visible, dark: this.dark })
  }

  private linked(state: LinkState): void {
    if (state !== 'open') {
      if (this.store.getSnapshot().outage !== undefined) this.update({ outage: state })
      else if (!this.timers.has('outage')) this.after('outage', OUTAGE_MS, () => { this.update({ outage: 'connecting' }) })
      return
    }
    this.stop('outage')
    this.pictures.reset()
    // Questions and fields belonged to the old connection. The PC tells again what still counts.
    this.fields = []
    this.update({ outage: undefined, asks: [] })
    this.look()
    if (this.address === undefined) return
    this.send({ type: 'go', address: this.address })
    this.address = undefined
  }

  private hear(data: string): void {
    const message = readMessage(data)
    if (message === undefined) return
    switch (message.type) {
      case 'state': {
        const gone = message.state.phase === 'none' || message.state.phase === 'failed'
        if (gone) {
          this.latest?.image.close()
          this.latest = undefined
          this.fields = []
        }
        this.arrive(message.state)
        if (gone) this.update({ pictured: false, asks: [] })
        break
      }
      case 'fields': this.fields = message.fields; break
      case 'agent': this.screen?.mark(message); break
      case 'ask': this.update({ asks: [...this.others(message.id), message] }); break
      case 'closed': this.forget(message.id); break
      case 'notice': {
        // An address that does not open goes back into the address line, so that the person can correct it.
        const { draft, wanted } = this.store.getSnapshot()
        this.update({ notice: message.text, draft: draft ?? wanted, wanted: undefined })
        this.after('notice', NOTICE_MS, () => { this.update({ notice: undefined }) })
        break
      }
      case 'cursor': this.update({ cursor: message.cursor }); break
      case 'copied': this.copied?.(message.text); break
      default: message satisfies never
    }
  }

  /** The PC has told how the browser is now, perhaps with another page in it. */
  private arrive(browser: BrowserState): void {
    const { browser: before, wanted, draft, page } = this.store.getSnapshot()
    if (browser.loading && before?.loading !== true) this.leaving = true
    const [old, now] = [addressOf(before), addressOf(browser)]
    const switched = before?.tab !== browser.tab
    const moved = switched || old !== now
    const loaded = this.leaving && (moved || !browser.loading)
    if (moved || loaded) this.leaving = false
    this.update({
      browser,
      // Many pages write what is typed, or how far they are scrolled, into the end of their address. They load nothing for it.
      page: loaded || switched || placeOf(old) !== placeOf(now) ? page + 1 : page,
      wanted: moved || loaded ? undefined : wanted,
      // Something left in the address line must not hide where one is now.
      draft: moved && !this.editing ? undefined : draft,
    })
  }

  private draw(picture: Picture): void {
    const phase = this.store.getSnapshot().browser?.phase
    // It was still being decoded when the browser was closed. The PC hears "shown" all the same, or it would wait for ever.
    if (phase === 'none' || phase === 'failed') {
      picture.image.close()
      return
    }
    const old = this.latest
    this.latest = picture
    this.screen?.picture(picture)
    old?.image.close()
    if (!this.store.getSnapshot().pictured) this.update({ pictured: true })
  }

  private others(id: string): readonly Ask[] { return this.store.getSnapshot().asks.filter(ask => ask.id !== id) }

  private forget(id: string): void { this.update({ asks: this.others(id) }) }

  private update(change: Partial<ViewState>): void { this.store.set({ ...this.store.getSnapshot(), ...change }) }

  private after(name: string, wait: number, action: () => void): void {
    this.stop(name)
    this.timers.set(name, setTimeout(() => { this.timers.delete(name); action() }, wait))
  }

  private stop(name: string): void {
    clearTimeout(this.timers.get(name))
    this.timers.delete(name)
  }
}
