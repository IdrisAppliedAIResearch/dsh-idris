/** One WebSocket that comes back by itself after it was lost. */

/** The parts of the browser's WebSocket that are used here. */
export interface BinarySocket {
  binaryType: BinaryType
  readonly readyState: number
  send(data: string | Blob): void
  close(): void
  addEventListener(type: 'open' | 'close', listener: () => void): void
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void
}

/** `lost`: there was a connection or an attempt, and the next attempt is still to come. */
export type LinkState = 'connecting' | 'open' | 'lost'

/** What the owner of a link wants to know. */
export interface LinkEvents {
  readonly changed: (state: LinkState) => void
  readonly text: (data: string) => void
  readonly binary: (data: ArrayBuffer) => void
}

const FIRST_WAIT_MS = 300
const LONGEST_WAIT_MS = 8000
/** An attempt that hangs is no better than one that failed. */
const ATTEMPT_MS = 10_000
const OPEN = 1

/** Opens, watches and reopens the connection until it is stopped. */
export class Link {
  private socket: BinarySocket | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private failures = 0
  private running = false

  /**
   * @param open - makes a new socket; may throw while the page is offline.
   * @param events - receives messages and changes of the connection.
   */
  constructor(private readonly open: () => BinarySocket, private readonly events: LinkEvents) {}

  /** Connect, and stay connected. */
  start(): void {
    if (this.running) return
    this.running = true
    this.failures = 0
    this.connect()
  }

  /** End the connection for good. */
  stop(): void {
    this.running = false
    this.drop()
  }

  /** Replace the connection now, for example when the phone wakes up and cannot tell whether the old one still lives. */
  renew(): void {
    if (!this.running) return
    this.failures = 0
    this.connect()
  }

  /**
   * Send one message; without a connection it is gone.
   * @param data - text or a binary message.
   * @returns whether it was handed to the connection.
   */
  send(data: string | Blob): boolean {
    if (this.socket?.readyState !== OPEN) return false
    this.socket.send(data)
    return true
  }

  private drop(): void {
    clearTimeout(this.timer)
    const { socket } = this
    this.socket = undefined
    socket?.close()
  }

  private connect(): void {
    this.drop()
    this.events.changed('connecting')
    let socket: BinarySocket
    try {
      socket = this.open()
    } catch (_offline) {
      this.failed()
      return
    }
    socket.binaryType = 'arraybuffer'
    this.socket = socket
    this.timer = setTimeout(() => { if (this.socket === socket) { this.drop(); this.failed() } }, ATTEMPT_MS)
    socket.addEventListener('open', () => {
      if (this.socket !== socket) return
      clearTimeout(this.timer)
      this.failures = 0
      this.events.changed('open')
    })
    socket.addEventListener('close', () => {
      if (this.socket !== socket) return
      this.drop()
      this.failed()
    })
    socket.addEventListener('message', ({ data }) => {
      if (this.socket !== socket) return
      if (typeof data === 'string') this.events.text(data)
      else if (data instanceof ArrayBuffer) this.events.binary(data)
    })
  }

  private failed(): void {
    this.events.changed('lost')
    const wait = Math.min(FIRST_WAIT_MS * 2 ** this.failures, LONGEST_WAIT_MS)
    this.failures += 1
    this.timer = setTimeout(() => { this.connect() }, wait)
  }
}
