/** What fingers mean: tap, double tap, drag, momentum, two fingers. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Gestures, type Finger } from '../src/client/model/gestures.ts'

const finger = (x: number, y: number, id = 1): Finger => ({ id, x, y })
let still = false
let frames: ((time: number) => void)[] = []
const events = { tap: vi.fn(), tapAgain: vi.fn(), drag: vi.fn(), pinch: vi.fn() }
let gestures: Gestures

/** Let the screen draw until nothing moves any more. */
function run(from: number, limit = 1000): number {
  let time = from
  let count = 0
  while (frames.length > 0 && count < limit) {
    time += 16
    count += 1
    for (const callback of frames.splice(0)) callback(time)
  }
  return count
}

function flick(speed: number): void {
  gestures.down([finger(100, 400)], 0)
  for (let step = 1; step <= 6; step += 1) gestures.move([finger(100, 400 - step * 16 * speed)], step * 16)
  gestures.up([], 98)
}

const way = (): number => events.drag.mock.calls.reduce((sum, [by]) => sum + (by as { y: number }).y, 0)

beforeEach(() => {
  vi.clearAllMocks()
  still = false
  frames = []
  gestures = new Gestures(events, {
    frame: (callback) => {
      frames.push(callback)
      return () => { frames = frames.filter(candidate => candidate !== callback) }
    },
    still: () => still,
  })
})

describe('taps', () => {
  it('takes a short touch for a tap, also when the finger trembles', () => {
    gestures.down([finger(50, 60)], 0)
    gestures.move([finger(54, 63)], 20)
    gestures.up([], 90)
    expect(events.tap).toHaveBeenCalledWith(expect.objectContaining({ x: 50, y: 60 }))
    expect(events.drag).not.toHaveBeenCalled()
  })

  it('tells a second touch at the same place apart, and starts again after it', () => {
    for (const time of [0, 200, 400]) {
      gestures.down([finger(50, 60)], time)
      gestures.up([], time + 50)
    }
    expect(events.tap).toHaveBeenCalledTimes(2)
    expect(events.tapAgain).toHaveBeenCalledTimes(1)
  })

  it('does not pair touches that are far apart in time or place', () => {
    for (const [time, x] of [[0, 50], [400, 50], [500, 200]] as const) {
      gestures.down([finger(x, 60)], time)
      gestures.up([], time + 40)
    }
    expect(events.tapAgain).not.toHaveBeenCalled()
  })

  it('leaves a finger that only rests alone', () => {
    gestures.down([finger(50, 60)], 0)
    gestures.up([], 900)
    expect(events.tap).not.toHaveBeenCalled()
  })
})

describe('dragging', () => {
  it('moves the content with the finger, without losing the first pixels', () => {
    gestures.down([finger(100, 400)], 0)
    gestures.move([finger(100, 380)], 16)
    gestures.move([finger(100, 350)], 32)
    expect(way()).toBe(50)
  })

  it('does not tremble sideways while it goes upright', () => {
    gestures.down([finger(100, 400)], 0)
    gestures.move([finger(103, 370)], 16)
    gestures.move([finger(110, 340)], 32)
    expect(events.drag.mock.calls.every(([by]) => (by as { x: number }).x === 0)).toBe(true)
  })

  it('goes on after a flick, ever more slowly, and comes to rest', () => {
    flick(2)
    const before = way()
    const count = run(98)
    expect(way() - before).toBeGreaterThan(600)
    expect(way() - before).toBeLessThan(1000)
    expect(count).toBeLessThan(200)
    const [last, earlier] = [events.drag.mock.calls.at(-1), events.drag.mock.calls.at(-60)]
    expect((last![0] as { y: number }).y).toBeLessThan((earlier![0] as { y: number }).y)
  })

  it('stops where the finger stops', () => {
    gestures.down([finger(100, 400)], 0)
    gestures.move([finger(100, 300)], 40)
    gestures.move([finger(100, 299)], 60)
    gestures.up([], 400)
    expect(frames).toHaveLength(0)
  })

  it('does not push on when the page is at its end', () => {
    flick(2)
    still = true
    expect(run(98)).toBe(1)
  })
})

describe('a touch while the content moves', () => {
  it('stops it and is no tap', () => {
    flick(2)
    gestures.down([finger(50, 60)], 110)
    gestures.up([], 150)
    expect(frames).toHaveLength(0)
    expect(events.tap).not.toHaveBeenCalled()
  })

  it('is a tap when nothing moves any more for the eye', () => {
    flick(2)
    run(98, 150)
    gestures.down([finger(50, 60)], 4000)
    gestures.up([], 4040)
    expect(events.tap).toHaveBeenCalledTimes(1)
  })
})

describe('two fingers', () => {
  it('zoom around the point between them and move it', () => {
    gestures.down([finger(100, 100), finger(200, 100, 2)], 0)
    gestures.move([finger(60, 110), finger(260, 110, 2)], 16)
    expect(events.pinch).toHaveBeenCalledWith(2, { x: 160, y: 110 }, { x: -10, y: -10 })
  })

  it('never end in a tap, also when one finger stays longer', () => {
    gestures.down([finger(100, 100)], 0)
    gestures.down([finger(100, 100), finger(200, 100, 2)], 20)
    gestures.up([finger(100, 100)], 60)
    gestures.up([], 80)
    expect(events.tap).not.toHaveBeenCalled()
  })
})
