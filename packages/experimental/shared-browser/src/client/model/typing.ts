/**
 * Follows a hidden input that the device's keyboard writes into, and says what the page has to do to end up with the
 * same text. A phone does not type letters: it replaces words, takes dictation, and turns two spaces into a full stop.
 */

/** One step for the page. `left`, `right` and `back` repeat a key. */
export type TypingStep =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'back' | 'left' | 'right'; readonly times: number }
  | { readonly type: 'enter' }

const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
/** Characters made of several parts that one press of Backspace removes as a whole. */
const WHOLE = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3]/u

/** How often a key has to be pressed to pass over a text. */
function presses(text: string, key: 'back' | 'arrow'): number {
  let count = 0
  for (const { segment } of segments.segment(text)) count += key === 'arrow' || WHOLE.test(segment) ? 1 : Array.from(segment).length
  return count
}

/** Never cut a character in two: go back to where the last whole one begins. */
function boundary(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return Math.max(0, Math.min(index, text.length))
  return segments.segment(text).containing(index)?.index ?? index
}

function repeated(type: 'back' | 'left' | 'right', times: number): TypingStep[] {
  return times > 0 ? [{ type, times }] : []
}

/** Line ends are keys, so that a page may send a message with them. */
function written(text: string): TypingStep[] {
  return text.split(/\r\n|\r|\n/).flatMap((line, index): TypingStep[] => [
    ...index > 0 ? [{ type: 'enter' as const }] : [],
    ...line === '' ? [] : [{ type: 'text' as const, text: line }],
  ])
}

/** The text that the page got from this keyboard since the cursor was set. */
export class Typing {
  private value = ''
  private caret = 0

  /** The cursor on the page is somewhere else now: start again with nothing. */
  reset(): void {
    this.value = ''
    this.caret = 0
  }

  /** The text as it was after the last change. */
  get text(): string { return this.value }

  /** @returns whether Backspace has to go to the page, because there is nothing left to delete here. */
  get atStart(): boolean { return this.caret === 0 }

  /**
   * The hidden input has changed.
   * @param value - its whole text.
   * @param caret - its cursor.
   * @returns the steps that do the same on the page.
   */
  change(value: string, caret: number = value.length): readonly TypingStep[] {
    const old = this.value
    if (value === old) return this.move(caret)
    // What stands behind the cursor has not been typed just now.
    const longestEnd = Math.min(value.length - caret, old.length)
    let end = 0
    while (end < longestEnd && old[old.length - 1 - end] === value[value.length - 1 - end]) end += 1
    const longestStart = Math.min(old.length, value.length) - end
    let start = 0
    while (start < longestStart && old[start] === value[start]) start += 1
    start = Math.min(boundary(old, start), boundary(value, start))
    const [removed, added] = [old.slice(start, old.length - end), value.slice(start, value.length - end)]
    const steps = [
      ...this.move(old.length - end),
      ...repeated('back', presses(removed, 'back')),
      ...written(added),
    ]
    this.value = value
    this.caret = value.length - end
    return [...steps, ...this.move(caret)]
  }

  /**
   * The cursor went somewhere else in the text, for example with a finger on the space bar.
   * @param caret - where it is now.
   * @returns the arrow keys that follow it.
   */
  move(caret: number): readonly TypingStep[] {
    const [from, to] = [Math.min(this.caret, caret), Math.max(this.caret, caret)]
    const times = presses(this.value.slice(from, to), 'arrow')
    const type = caret < this.caret ? 'left' : 'right'
    this.caret = caret
    return repeated(type, times)
  }
}
