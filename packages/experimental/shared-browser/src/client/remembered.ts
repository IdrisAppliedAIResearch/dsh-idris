/** Remembers conversations on this device, also after a reload. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Conversations beyond this many are so old that nobody misses them. */
const REMEMBERED = 200

/** A list of conversations. */
export class Remembered {
  private readonly sessions: Set<string>

  /**
   * @param storage - where to remember; without it only this page remembers.
   * @param key - the name of the list there.
   */
  constructor(private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | undefined, private readonly key: string) {
    this.sessions = new Set(this.read())
  }

  /** @param session - a conversation. @returns whether it is on the list. */
  has(session: SessionId): boolean { return this.sessions.has(session) }

  /** @param session - a conversation. @returns whether it is new on the list. */
  add(session: SessionId): boolean {
    if (this.sessions.has(session)) return false
    this.sessions.add(session)
    try {
      this.storage?.setItem(this.key, JSON.stringify([...this.sessions].slice(-REMEMBERED)))
    } catch (_full) {
      // This page still remembers.
    }
    return true
  }

  private read(): string[] {
    try {
      const value: unknown = JSON.parse(this.storage?.getItem(this.key) ?? '[]')
      return Array.isArray(value) ? value.filter(item => typeof item === 'string') : []
    } catch (_damaged) {
      return []
    }
  }
}
