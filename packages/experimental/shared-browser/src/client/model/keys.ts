/** What a key on a real keyboard means while the picture has the focus. */
import type { Modifiers } from '../../protocol.ts'

/** The parts of a KeyboardEvent that decide. */
export interface KeyFacts {
  readonly key: string
  readonly code: string
  readonly altKey: boolean
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly shiftKey: boolean
  /** The AltGr key writes characters although it reports Control and Alt. */
  readonly altGraph: boolean
}

/**
 * `write`: the key writes a character, which arrives as text. `paste`: the browser hands over the clipboard.
 * `leave`: to the address line, as in any browser. `press`: the page gets the key itself.
 */
export type KeyMeaning = 'write' | 'paste' | 'copy' | 'cut' | 'leave' | 'back' | 'forward' | 'reload' | 'press' | 'none'

const ALONE: ReadonlySet<string> = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'Unidentified', 'Process'])

/**
 * The held keys as the PC wants them. The PC runs Windows, so Command on a Mac counts as Control.
 * @param event - the keys that are held down.
 * @param mac - whether the person sits at a Mac.
 * @returns the sum for the protocol.
 */
export function modifiersOf(event: Pick<KeyFacts, 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>, mac: boolean): Modifiers {
  const control = event.ctrlKey || (mac && event.metaKey)
  return (event.altKey ? 1 : 0) + (control ? 2 : 0) + (event.metaKey && !mac ? 4 : 0) + (event.shiftKey ? 8 : 0)
}

/**
 * Decide what one key does.
 * @param event - the key and what is held with it.
 * @param mac - whether the person sits at a Mac.
 * @returns its meaning.
 */
export function meaningOf(event: KeyFacts, mac: boolean): KeyMeaning {
  const { key, altKey, shiftKey, altGraph } = event
  const [command, other] = mac ? [event.metaKey, event.ctrlKey] : [event.ctrlKey, event.metaKey]
  if (ALONE.has(key)) return 'none'
  if (key === 'Dead') return 'write'
  // On a Mac Option writes characters too.
  if (key.length === 1 && (altGraph || (!command && !other && (!altKey || mac)))) return 'write'
  if (key === 'F6') return 'leave'
  if (key === 'F5') return 'reload'
  if (command && !other && !altKey) {
    const letter = key.toLowerCase()
    if (letter === 'l') return 'leave'
    if (letter === 'r') return 'reload'
    if (letter === 'v') return 'paste'
    if (letter === 'c' && !shiftKey) return 'copy'
    if (letter === 'x' && !shiftKey) return 'cut'
    if (mac && key === '[') return 'back'
    if (mac && key === ']') return 'forward'
  }
  if (!mac && altKey && !command && !other && !shiftKey) {
    if (key === 'ArrowLeft') return 'back'
    if (key === 'ArrowRight') return 'forward'
  }
  return 'press'
}
