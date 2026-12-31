/** Which keys belong to the page, which write, and which lead out of it. */
import { expect, it } from 'vitest'
import { meaningOf, modifiersOf, type KeyFacts } from '../src/client/model/keys.ts'

const key = (name: string, held: Partial<KeyFacts> = {}): KeyFacts => ({
  key: name, code: '', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, altGraph: false, ...held,
})
const [control, command, option] = [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]

it('lets characters be written, also those with AltGr and Option, and dead keys', () => {
  for (const [facts, mac] of [
    [key('a'), false], [key('A', { shiftKey: true }), false], [key(' '), false], [key('Dead'), false],
    [key('@', { ...control, ...option, altGraph: true }), false], [key('@', option), true],
  ] as const) expect(meaningOf(facts, mac)).toBe('write')
})

it('does what a browser does with its own keys', () => {
  expect(meaningOf(key('F6'), false)).toBe('leave')
  expect(meaningOf(key('l', control), false)).toBe('leave')
  expect(meaningOf(key('l', command), true)).toBe('leave')
  expect(meaningOf(key('F5'), false)).toBe('reload')
  expect(meaningOf(key('ArrowLeft', option), false)).toBe('back')
  expect(meaningOf(key(']', command), true)).toBe('forward')
})

it('uses the clipboard of the device', () => {
  expect(['c', 'x', 'v'].map(letter => meaningOf(key(letter, control), false))).toEqual(['copy', 'cut', 'paste'])
  expect(['c', 'x', 'v'].map(letter => meaningOf(key(letter, command), true))).toEqual(['copy', 'cut', 'paste'])
})

it('gives everything else to the page, and nothing for a held key alone', () => {
  for (const facts of [key('Enter'), key('Tab'), key('Escape'), key('a', control), key('ArrowLeft'), key('F7')]) expect(meaningOf(facts, false)).toBe('press')
  expect(meaningOf(key('Shift', { shiftKey: true }), false)).toBe('none')
})

it('turns Command into Control for the PC', () => {
  expect(modifiersOf(key('a', command), true)).toBe(2)
  expect(modifiersOf(key('a', command), false)).toBe(4)
  expect(modifiersOf(key('a', { altKey: true, shiftKey: true }), false)).toBe(9)
})
