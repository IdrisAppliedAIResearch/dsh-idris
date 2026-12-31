/** Reads and writes the messages of `protocol.ts` on the page's side. */
import type { CopiedMessage, FileHead, HostMessage, PictureHead } from '../../protocol.ts'

/** Everything the PC may say in a text message. */
export type IncomingMessage = HostMessage | CopiedMessage

/** A picture as it arrives: its description and the encoded image. */
export interface EncodedPicture {
  readonly head: PictureHead
  readonly image: Blob
}

const KNOWN: ReadonlySet<string> = new Set<IncomingMessage['type']>([
  'state', 'fields', 'agent', 'ask', 'closed', 'notice', 'cursor', 'copied',
])

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (_notJson) {
    return undefined
  }
}

/**
 * Read one text message. A message this page does not know comes from a newer PC and is left out.
 * @param text - the message as it arrived.
 * @returns the message, or nothing when it is unknown or damaged.
 */
export function readMessage(text: string): IncomingMessage | undefined {
  const value = parse(text)
  if (typeof value !== 'object' || value === null || !('type' in value)) return undefined
  return typeof value.type === 'string' && KNOWN.has(value.type) ? value as IncomingMessage : undefined
}

/**
 * Split a binary message into the picture's description and its image.
 * @param data - 4 bytes with the length of the description, the description, the JPEG.
 * @returns the picture, or nothing when the message is damaged.
 */
export function readPicture(data: ArrayBuffer): EncodedPicture | undefined {
  if (data.byteLength < 4) return undefined
  const length = new DataView(data).getUint32(0)
  if (4 + length > data.byteLength) return undefined
  const head = parse(new TextDecoder().decode(new Uint8Array(data, 4, length))) as PictureHead | undefined
  if (typeof head?.sequence !== 'number' || !(head.width > 0) || !(head.height > 0)) return undefined
  return { head, image: new Blob([new Uint8Array(data, 4 + length)], { type: 'image/jpeg' }) }
}

/**
 * Put a file and its description into one binary message.
 * @param head - what the PC has to know about the file.
 * @param content - the file, or nothing for an answer without a file.
 * @returns the message.
 */
export function filePacket(head: FileHead, content: Blob): Blob {
  const text = new TextEncoder().encode(JSON.stringify(head))
  const length = new Uint8Array(4)
  new DataView(length.buffer).setUint32(0, text.byteLength)
  return new Blob([length, text, content])
}
