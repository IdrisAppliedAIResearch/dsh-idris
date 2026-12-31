/** Remembers on this device what has been seen of a conversation, so that a phone that loads the page anew knows what is new. */

const PLACE = 'dsh.artifacts.seen.v1'
/** Conversations beyond this many are so old that nobody misses their dot. */
const REMEMBERED = 200

/** One time for each conversation. */
export class Seen {
  private readonly times: Map<string, number>

  /** @param storage - where to remember; without it only this page remembers. */
  constructor(private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | undefined) {
    this.times = new Map(this.read())
  }

  /**
   * @param session - a conversation.
   * @returns the time of the newest result that has been seen; nothing if this device does not know the conversation.
   */
  get(session: string): number | undefined { return this.times.get(session) }

  /**
   * @param session - a conversation.
   * @param time - the time of the newest result that has been seen.
   */
  set(session: string, time: number): void {
    if (this.times.get(session) === time) return
    // The one that was looked at last is the last one, and the first ones go.
    this.times.delete(session)
    this.times.set(session, time)
    try {
      this.storage?.setItem(PLACE, JSON.stringify([...this.times].slice(-REMEMBERED)))
    } catch (_full) {
      // This page still remembers.
    }
  }

  private read(): (readonly [string, number])[] {
    try {
      const value: unknown = JSON.parse(this.storage?.getItem(PLACE) ?? '[]')
      const pair = (one: unknown): one is [string, number] => Array.isArray(one) && typeof one[0] === 'string' && typeof one[1] === 'number'
      return Array.isArray(value) ? value.filter(pair) : []
    } catch (_damaged) {
      return []
    }
  }
}
