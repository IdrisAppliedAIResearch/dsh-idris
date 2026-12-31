/** Reads fingers: tap, double tap, drag with momentum, and two fingers that zoom and move the picture. No DOM here. */
import type { Point } from './lens.ts'

/** One finger on the glass, from the top left corner of the picture's place. */
export interface Finger extends Point { readonly id: number }

/** What the fingers mean. */
export interface GestureEvents {
  /** A short touch. Called within the `touchend` event, because only there an iPhone opens its keyboard. */
  readonly tap: (at: Point) => void
  /** A second touch at the same place, soon after the first. */
  readonly tapAgain: (at: Point) => void
  /** The content follows a finger, or goes on by itself. `by`: to the left and up. `at`: where the finger went down. */
  readonly drag: (by: Point, at: Point) => void
  /** Two fingers: `factor` larger around `at`, and moved by `by`. */
  readonly pinch: (factor: number, at: Point, by: Point) => void
}

/** The clock and the screen's rhythm; tests bring their own. */
export interface Rhythm {
  /** Call back before the next picture of the screen. Returns a way to cancel. */
  readonly frame: (callback: (time: number) => void) => () => void
  /** Whether the content has not followed for a while, because it is at its end. */
  readonly still: () => boolean
}

/** A finger may tremble this far and still tap. */
const SLOP = 10
/** A finger that rests longer than this did not mean to tap. */
const LONGEST_TAP_MS = 700
const AGAIN_MS = 300
const AGAIN_DISTANCE = 32
/** What is left of the speed after each millisecond, as iOS does it. */
const FRICTION = 0.998
/** Slower than this, in pixels per millisecond, the content stands still. */
const SLOWEST = 0.02
/** A finger must leave the glass at least this fast for the content to go on. */
const SLOWEST_START = 0.15
/** Content that moves slower than this looks like it stands still, so a touch may tap on it. */
const SEEMS_STILL = 0.12
/** Only the last moment before the finger leaves the glass tells its speed. */
const SPEED_WINDOW_MS = 90

interface Sample extends Point { readonly time: number }
interface Press {
  readonly id: number
  readonly start: Sample
  readonly path: Sample[]
  readonly mayTap: boolean
  /** Which way the finger went when it began to move. A drag that is clearly upright does not tremble sideways. */
  way?: 'both' | 'across' | 'upright'
}

function wayOf(from: Point, to: Point): 'both' | 'across' | 'upright' {
  const [across, upright] = [Math.abs(to.x - from.x), Math.abs(to.y - from.y)]
  return upright > across * 2 ? 'upright' : across > upright * 2 ? 'across' : 'both'
}

const middle = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y)

/** Follows the fingers of one place. */
export class Gestures {
  private press: Press | undefined
  private pair: readonly [Finger, Finger] | undefined
  private lastTap: Sample | undefined
  private stopMoving: (() => void) | undefined
  private speed = 0

  /**
   * @param events - receives what the fingers mean.
   * @param rhythm - drives the momentum.
   */
  constructor(private readonly events: GestureEvents, private readonly rhythm: Rhythm) {}

  /** Stop the momentum. */
  halt(): void {
    this.stopMoving?.()
    this.stopMoving = undefined
  }

  /** The system took the fingers away. */
  cancel(): void {
    this.halt()
    this.press = undefined
    this.pair = undefined
  }

  /**
   * @param fingers - all fingers on the glass now.
   * @param time - when, in milliseconds.
   */
  down(fingers: readonly Finger[], time: number): void {
    // A touch that stops moving content is not a tap on what happens to be there.
    const wasMoving = this.stopMoving !== undefined && this.speed > SEEMS_STILL && !this.rhythm.still()
    this.halt()
    const [first, second] = [fingers.at(0), fingers.at(1)]
    if (first === undefined) return
    if (second !== undefined) {
      this.press = undefined
      this.pair = [first, second]
      return
    }
    this.begin(first, time, !wasMoving)
  }

  /**
   * @param fingers - all fingers on the glass now.
   * @param time - when, in milliseconds.
   */
  move(fingers: readonly Finger[], time: number): void {
    if (this.pair !== undefined) {
      const [a, b] = this.pair
      const [nextA, nextB] = [fingers.find(finger => finger.id === a.id), fingers.find(finger => finger.id === b.id)]
      if (nextA === undefined || nextB === undefined) return
      const [from, to] = [middle(a, b), middle(nextA, nextB)]
      this.pair = [nextA, nextB]
      this.events.pinch(distance(nextA, nextB) / Math.max(1, distance(a, b)), to, { x: from.x - to.x, y: from.y - to.y })
      return
    }
    const { press } = this
    const finger = fingers.find(candidate => candidate.id === press?.id)
    if (press === undefined || finger === undefined) return
    if (press.way === undefined && distance(press.start, finger) < SLOP) return
    press.way ??= wayOf(press.start, finger)
    const before = press.path.at(-1) ?? press.start
    const next = {
      x: press.way === 'upright' ? press.start.x : finger.x,
      y: press.way === 'across' ? press.start.y : finger.y,
      time,
    }
    press.path.push(next)
    this.events.drag({ x: before.x - next.x, y: before.y - next.y }, press.start)
  }

  /**
   * @param fingers - the fingers that are still on the glass.
   * @param time - when, in milliseconds.
   */
  up(fingers: readonly Finger[], time: number): void {
    const rest = fingers.at(0)
    if (this.pair !== undefined) {
      this.pair = undefined
      this.lastTap = undefined
      // The finger that stays may go on moving the picture, but it does not tap.
      if (rest !== undefined) this.begin(rest, time, false)
      return
    }
    const { press } = this
    if (press === undefined || fingers.some(finger => finger.id === press.id)) return
    this.press = undefined
    if (press.way !== undefined) {
      this.lastTap = undefined
      this.release(press, time)
    } else if (press.mayTap && time - press.start.time <= LONGEST_TAP_MS) this.touch({ ...press.start, time })
  }

  private begin(finger: Finger, time: number, mayTap: boolean): void {
    const start = { x: finger.x, y: finger.y, time }
    this.press = { id: finger.id, start, path: [start], mayTap }
    this.pair = undefined
  }

  private touch(at: Sample): void {
    const again = this.lastTap !== undefined && at.time - this.lastTap.time <= AGAIN_MS && distance(at, this.lastTap) <= AGAIN_DISTANCE
    this.lastTap = again ? undefined : at
    if (again) this.events.tapAgain(at)
    else this.events.tap(at)
  }

  private release(press: Press, time: number): void {
    const recent = press.path.filter(sample => time - sample.time <= SPEED_WINDOW_MS)
    const [first, last] = [recent.at(0), recent.at(-1)]
    if (first === undefined || last === undefined || last.time === first.time) return
    const span = last.time - first.time
    const speed = { x: (first.x - last.x) / span, y: (first.y - last.y) / span }
    const fastest = Math.hypot(speed.x, speed.y)
    if (fastest < SLOWEST_START) return
    let previous = time
    const step = (now: number): void => {
      this.stopMoving = undefined
      if (this.rhythm.still()) return
      const passed = Math.min(64, Math.max(0, now - previous))
      previous = now
      const kept = FRICTION ** passed
      // The way travelled while the speed fell, not the speed at one end of it.
      const way = (1 - kept) / -Math.log(FRICTION)
      this.events.drag({ x: speed.x * way, y: speed.y * way }, press.start)
      speed.x *= kept
      speed.y *= kept
      this.speed = Math.hypot(speed.x, speed.y)
      if (this.speed > SLOWEST) this.stopMoving = this.rhythm.frame(step)
    }
    this.speed = fastest
    this.stopMoving = this.rhythm.frame(step)
  }
}
