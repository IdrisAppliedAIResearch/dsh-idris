// @vitest-environment jsdom
/** A row in the chat: the line opens the browser, its icon the details. */
import { cleanup, fireEvent, render, type RenderResult } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { BrowserRow, type BrowserRowProps } from '../src/client/chat/BrowserRow.tsx'
import { en } from '../src/client/locales.ts'

const openBrowser = vi.fn()
const inspect = vi.fn()

const picture = { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/jpeg', bytes: 5000, width: 390, height: 600, name: 'Browser view of Shop' } }

function row(toolName: string, args: object, result?: object, error?: { code: string }, more: readonly object[] = []): RenderResult {
  const argsRaw = JSON.stringify(args)
  const block = result === undefined && error === undefined
    ? { phase: 'start', argsRaw }
    : { kind: 'tool-result', call: { name: toolName, argsRaw }, content: [{ type: 'text', text: JSON.stringify(result) }, ...more], isError: error !== undefined, error }
  // The parts of a call that the row reads; the chat supplies the rest.
  const props = {
    loadImage: async () => 'blob:x',
    // DSH's own gallery, which the attachment plugin brings along.
    renderFactorySlot: (name: string, { images }: { images: readonly { attachment: { attachmentId: string } }[] }) =>
      <div data-testid={name}>{images.map(({ attachment }) => attachment.attachmentId).join()}</div>,
    toolName, phase: result === undefined && error === undefined ? 'start' : 'result', block, inspect, openBrowser, t: makeTranslate(en),
    useDisclosure: () => {
      const [expanded, setExpanded] = useState(false)
      return { expanded, setExpanded, toggle: () => { setExpanded(value => !value) } }
    },
  } as object as BrowserRowProps
  return render(<BrowserRow {...props} />)
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

it('opens the browser from anywhere on the line, and only once per click', () => {
  const { getByText, getByRole } = row('browser_open', { url: 'https://example.com' }, { status: 'ok', url: 'https://example.com/' })
  fireEvent.click(getByText('Opened'))
  fireEvent.click(getByRole('button', { name: 'example.com' }))
  expect(openBrowser).toHaveBeenCalledTimes(2)
})

it('shows arguments and answer behind the icon, without opening the browser', () => {
  const { getByRole, getByText, queryByText } = row('browser_act', { ref: '@e1' }, { status: 'ok', label: 'Sign in', snapshot: 'URL: x' })
  expect(queryByText('URL: x')).toBeNull()
  fireEvent.click(getByRole('button', { name: 'Clicked' }))
  expect(getByText('URL: x')).toBeTruthy()
  fireEvent.click(getByRole('button', { name: en['row.inspect'] }))
  expect(inspect).toHaveBeenCalledTimes(1)
  expect(openBrowser).not.toHaveBeenCalled()
})

describe('a look at the page', () => {
  const seen = { status: 'ok', url: 'https://shop.example/a?b=1', title: 'Garden chairs' }

  it('shows the picture in the details, which the whole line opens, and the browser behind the name of the page', () => {
    const { getByText, getByRole, getByTestId, queryByTestId, queryByText } = row('browser_view', {}, seen, undefined, [picture])
    expect(queryByTestId('conversation.images.content')).toBeNull()
    fireEvent.click(getByText(en['row.look.ok']))
    expect(getByTestId('conversation.images.content').textContent).toBe('a1')
    expect(getByText('https://shop.example/a?b=1')).toBeTruthy()
    expect(queryByText(en['row.input'])).toBeNull()
    expect(openBrowser).not.toHaveBeenCalled()
    fireEvent.click(getByRole('button', { name: 'Garden chairs' }))
    expect(openBrowser).toHaveBeenCalledTimes(1)
  })

  it('goes on showing it when the model has it no more, and says where a copy is kept', () => {
    const { getByText, getByTestId } = row('browser_view', { keep: true }, { ...seen, file: 'C:/shots/view.png' }, undefined, [{ ...picture, offloaded: true }])
    fireEvent.click(getByText(en['row.look.ok']))
    expect(getByTestId('conversation.images.content').textContent).toBe('a1')
    expect(getByText('C:/shots/view.png')).toBeTruthy()
  })

  it('falls back to the text without a picture that can be shown', () => {
    for (const broken of [[], [{ type: 'image' }], [{ type: 'image', attachment: { ...picture.attachment, width: 0 } }]]) {
      const { container, getByText, queryByTestId, unmount } = row('browser_view', {}, seen, undefined, broken)
      fireEvent.click(container.querySelector('[data-disclosure-row] button')!)
      expect(queryByTestId('conversation.images.content')).toBeNull()
      expect(getByText(en['row.output'])).toBeTruthy()
      unmount()
    }
  })
})

it('says the whole reason while the agent waits, and leads to the browser from everywhere in it', () => {
  const { container, getAllByRole, getByRole, getByText } = row('browser_wait', { reason: 'Please sign in' })
  expect(getByText('Please sign in').tagName).toBe('P')
  // DSH's mark for what needs the person, in the place of the icon that would unfold the details.
  const mark = container.querySelector('[data-state="warning"]')!
  expect(getAllByRole('button')).toHaveLength(1)
  for (const part of [mark, getByText(en['row.wait.running']), getByText('Please sign in'), getByRole('button', { name: en['row.show'] })]) fireEvent.click(part)
  expect(openBrowser).toHaveBeenCalledTimes(4)
})

it('is a row like any other as soon as the wait is over', () => {
  const { container, getByRole, getByText } = row('browser_wait', { reason: 'Please sign in' }, { status: 'ok' })
  expect(container.querySelector('[data-state="warning"], [data-waiting]')).toBeNull()
  fireEvent.click(getByRole('button', { name: en['row.wait.ok'] }))
  expect(getByText(en['row.input'])).toBeTruthy()
})

it('says that the person has stopped it', () => {
  expect(row('browser_wait', { reason: 'Please sign in' }, undefined, { code: 'interrupted' }).getByText(en['row.stopped'])).toBeTruthy()
})
