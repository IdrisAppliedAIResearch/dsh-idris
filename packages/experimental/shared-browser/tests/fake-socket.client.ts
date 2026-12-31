/** A socket whose other end is the test. */
import type { CopiedMessage, HostMessage, PictureHead, ViewMessage } from '../src/protocol.ts'
import type { BinarySocket } from '../src/client/model/link.ts'

/** Remembers every socket that was opened; the last one is the current one. */
export class FakeSocket implements BinarySocket {
  static all: FakeSocket[] = []

  /** @returns the socket that was opened last. */
  static get last(): FakeSocket {
    const socket = FakeSocket.all.at(-1)
    if (socket === undefined) throw new Error('no socket was opened')
    return socket
  }

  binaryType: BinaryType = 'blob'
  readyState = 0
  readonly sent: (ViewMessage | Blob)[] = []
  private readonly listeners = new Map<string, ((event: { data: unknown }) => void)[]>()

  constructor() { FakeSocket.all.push(this) }

  send(data: string | Blob): void { this.sent.push(typeof data === 'string' ? JSON.parse(data) as ViewMessage : data) }

  addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    this.listeners.set(type, [...this.listeners.get(type) ?? [], listener])
  }

  close(): void { this.readyState = 3 }

  /** The connection stands. */
  opens(): void {
    this.readyState = 1
    this.fire('open')
  }

  /** The connection is lost. */
  breaks(): void {
    this.readyState = 3
    this.fire('close')
  }

  /** @param message - what the PC says. */
  says(message: HostMessage | CopiedMessage): void { this.fire('message', JSON.stringify(message)) }

  /** @param head - a picture without content; the test decides what decoding makes of it. */
  shows(head: Partial<PictureHead> = {}): void {
    const text = new TextEncoder().encode(JSON.stringify({ sequence: 1, width: 390, height: 600, sharp: false, ...head }))
    const data = new Uint8Array(4 + text.byteLength)
    new DataView(data.buffer).setUint32(0, text.byteLength)
    data.set(text, 4)
    this.fire('message', data.buffer)
  }

  /** @param type - the type of a message. @returns all messages of this type. */
  of<K extends ViewMessage['type']>(type: K): Extract<ViewMessage, { type: K }>[] {
    return this.sent.filter((message): message is Extract<ViewMessage, { type: K }> => !(message instanceof Blob) && message.type === type)
  }

  private fire(type: string, data?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ data })
  }
}
