/** A phone's keyboard changes text in many ways; the page must end up with the same text. */
import { describe, expect, it } from 'vitest'
import { Typing, type TypingStep } from '../src/client/model/typing.ts'

/** A field on the page that understands the steps, as a browser does. */
class Field {
  text = ''
  caret = 0
  sent = 0

  apply(steps: readonly TypingStep[]): void {
    for (const step of steps) {
      if (step.type === 'text' || step.type === 'enter') {
        const added = step.type === 'text' ? step.text : '\n'
        this.text = this.text.slice(0, this.caret) + added + this.text.slice(this.caret)
        this.caret += added.length
        continue
      }
      for (let time = 0; time < step.times; time += 1) {
        const before = Array.from(this.text.slice(0, this.caret))
        this.sent += 1
        if (step.type === 'back') {
          const last = before.pop() ?? ''
          this.text = before.join('') + this.text.slice(this.caret)
          this.caret -= last.length
        } else if (step.type === 'left') this.caret -= (before.at(-1) ?? '').length
        else this.caret += (Array.from(this.text.slice(this.caret))[0] ?? '').length
      }
    }
  }
}

function follow(...states: (string | readonly [string, number])[]): Field {
  const [typing, field] = [new Typing(), new Field()]
  for (const state of states) {
    const [value, caret] = typeof state === 'string' ? [state, state.length] : state
    field.apply(typing.change(value, caret))
    expect(field.text).toBe(value)
    expect(field.caret).toBe(caret)
  }
  return field
}

describe('typing', () => {
  it('sends letter after letter', () => {
    expect(follow('H', 'He', 'Hel').sent).toBe(0)
  })

  it('follows deletion, one letter and a whole word at once', () => {
    follow('night train', 'night trai', 'night ', '')
  })

  it('replaces a word that the phone corrects, after the space', () => {
    follow('teh', 'teh ', 'the ', 'the c')
  })

  it('turns two spaces into a full stop', () => {
    follow('Done', 'Done ', 'Done. ')
  })

  it('takes dictation that changes its mind', () => {
    follow('Hamburg to', 'Hamburg two Oslo', 'Hamburg to Oslo tomorrow')
  })

  it('writes in the middle, where the finger on the space bar has put the cursor', () => {
    follow('Osl Sentral', ['Osl Sentral', 3], ['Oslo Sentral', 4], ['Oslo, Sentral', 5])
  })

  it('corrects a word behind which there is more text', () => {
    follow('see teh end', ['see teh end', 7], ['see the end', 7], 'see the end')
  })

  it('tells same letters apart by the cursor', () => {
    const [typing, field] = [new Typing(), new Field()]
    field.apply(typing.change('aaaa', 4))
    field.apply(typing.move(2))
    field.apply(typing.change('aaa', 1))
    expect([field.text, field.caret]).toEqual(['aaa', 1])
  })

  it('presses Enter for a new line', () => {
    expect(new Typing().change('One\nTwo')).toEqual([{ type: 'text', text: 'One' }, { type: 'enter' }, { type: 'text', text: 'Two' }])
  })
})

describe('characters made of several parts', () => {
  it('never cuts an emoji in two, and removes it with one press', () => {
    const typing = new Typing()
    typing.change('Hi 👍🏽')
    expect(typing.change('Hi 👍🏿')).toEqual([{ type: 'back', times: 1 }, { type: 'text', text: '👍🏿' }])
    typing.change('Hi 👨‍👩‍👧')
    expect(typing.change('Hi ')).toEqual([{ type: 'back', times: 1 }])
  })

  it('counts a letter with its marks as the page does', () => {
    const typing = new Typing()
    typing.change('e\u0301')
    expect(typing.change('')).toEqual([{ type: 'back', times: 2 }])
  })
})

it('knows when Backspace has to go to the page', () => {
  const typing = new Typing()
  expect(typing.atStart).toBe(true)
  typing.change('a')
  expect(typing.atStart).toBe(false)
  typing.reset()
  expect(typing.atStart).toBe(true)
})
