/** Pictures are decoded one after the other, and only the newest one counts. */
import { describe, expect, it, vi } from 'vitest'
import { Pictures } from '../src/client/model/pictures.ts'
import { filePacket, readMessage, readPicture, type EncodedPicture } from '../src/client/model/wire.ts'

const encoded = (sequence: number): EncodedPicture => ({
  head: { sequence, width: 10, height: 10, sharp: false }, image: new Blob([String(sequence)]),
})

function studio() {
  const waiting: { readonly name: string; readonly done: () => void; readonly fail: () => void }[] = []
  const closed: string[] = []
  const decode = async (image: Blob): Promise<{ close: () => void }> => {
    const name = await image.text()
    await new Promise<void>((resolve, reject) => { waiting.push({ name, done: resolve, fail: () => { reject(new Error('damaged')) } }) })
    return { close: () => { closed.push(name) } }
  }
  const [show, shown] = [vi.fn(), vi.fn()]
  const pictures = new Pictures(decode, show, shown)
  const next = async (): Promise<typeof waiting[number]> => {
    await vi.waitFor(() => { expect(waiting.length).toBeGreaterThan(0) })
    return waiting.shift()!
  }
  return { pictures, show, shown, closed, next, waiting }
}

describe('drawing', () => {
  it('draws, then tells, and leaves out what is outdated by then', async () => {
    const { pictures, show, shown, next } = studio()
    for (const sequence of [1, 2, 3]) pictures.add(encoded(sequence))
    ;(await next()).done()
    const second = await next()
    expect(second.name).toBe('3')
    expect(shown).toHaveBeenCalledWith(1)
    second.done()
    await vi.waitFor(() => { expect(shown).toHaveBeenCalledWith(3) })
    expect(show.mock.calls.map(([picture]) => (picture as EncodedPicture).head.sequence)).toEqual([1, 3])
    expect(show.mock.invocationCallOrder[1]).toBeLessThan(shown.mock.invocationCallOrder[1]!)
  })

  it('asks for the next picture also after a damaged one', async () => {
    const { pictures, show, shown, next } = studio()
    pictures.add(encoded(7))
    ;(await next()).fail()
    await vi.waitFor(() => { expect(shown).toHaveBeenCalledWith(7) })
    expect(show).not.toHaveBeenCalled()
  })

  it('throws away a picture of the old connection, and takes the first one of the new', async () => {
    const { pictures, show, shown, closed, next } = studio()
    pictures.add(encoded(50))
    const old = await next()
    pictures.reset()
    pictures.add(encoded(1))
    const fresh = await next()
    old.done()
    fresh.done()
    await vi.waitFor(() => { expect(shown).toHaveBeenCalledWith(1) })
    expect(closed).toEqual(['50'])
    expect(show).toHaveBeenCalledTimes(1)
  })
})

describe('messages', () => {
  const packet = async (head: object, content: string): Promise<ArrayBuffer> => filePacket(head as never, new Blob([content])).arrayBuffer()

  it('reads a picture and refuses a damaged one', async () => {
    const data = await packet({ sequence: 4, width: 390, height: 600, sharp: true }, 'JPEG')
    const picture = readPicture(data)
    expect(picture?.head).toEqual({ sequence: 4, width: 390, height: 600, sharp: true })
    expect(await picture?.image.text()).toBe('JPEG')
    expect(readPicture(data.slice(0, 20))).toBeUndefined()
    expect(readPicture(new ArrayBuffer(2))).toBeUndefined()
    expect(readPicture(await packet({ sequence: 4 }, 'JPEG'))).toBeUndefined()
  })

  it('leaves out messages that it does not know', () => {
    expect(readMessage('{"type":"notice","text":"Hello"}')).toEqual({ type: 'notice', text: 'Hello' })
    for (const text of ['{"type":"something-new"}', '{', 'null', '[]', '{"type":5}']) expect(readMessage(text)).toBeUndefined()
  })
})
