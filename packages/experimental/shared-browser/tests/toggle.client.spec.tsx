// @vitest-environment jsdom
/** The button in the conversation's header that shows the browser and hides it again. */
import { cleanup, fireEvent, render, type RenderResult } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { BrowserToggle, type BrowserToggleProps } from '../src/client/header/BrowserToggle.tsx'
import { en } from '../src/client/locales.ts'
import type { SharedBrowserView } from '../src/types.ts'

const toggle = vi.fn()
const remember = vi.fn()
interface Now { joined?: boolean; used?: boolean; waiting?: boolean; shown?: boolean; tab?: boolean; known?: boolean }

function button(now: Now): { props: BrowserToggleProps } {
  const { joined = false, used = false, waiting = false, shown = false, tab = false, known = false } = now
  const past: SharedBrowserView = { used, waiting }
  const tabs = [{ sessionId: 'other', kind: 'browser' }, { sessionId: 's', kind: 'files' }, ...tab ? [{ sessionId: 's', kind: 'browser' }] : []]
  // The parts that the button uses; the framework makes the rest.
  return { props: {
    sessionId: 's', t: makeTranslate(en), kind: 'browser', toggle, remember, known: () => known,
    useJoined: (select: (value: boolean) => unknown) => select(joined),
    usePast: (select: (value: SharedBrowserView) => unknown) => select(past),
    useOpenTabs: (select: (value: typeof tabs) => unknown) => select(tabs),
    useShown: (select: (value: ReadonlyMap<string, unknown>) => unknown) => select(new Map(shown ? [['s', []]] : [])),
  } as object as BrowserToggleProps }
}
const draw = (now: Now): RenderResult => render(<BrowserToggle {...button(now).props} />)

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

it('is not there in a conversation without a browser', () => {
  expect(draw({}).container.childElementCount).toBe(0)
  expect(remember).not.toHaveBeenCalled()
})

it('is there after the agent has used the browser or somebody has opened its tab, which only this device remembers', () => {
  for (const now of [{ used: true }, { tab: true }]) {
    const { getByRole, unmount } = draw(now)
    expect(getByRole('button', { name: en.title }).getAttribute('aria-pressed')).toBe('false')
    unmount()
  }
  expect(remember).toHaveBeenCalledTimes(1)
  expect(draw({ known: true }).getByRole('button')).toBeTruthy()
})

it('leaves its place to the button for everything that the conversation has made, and still remembers', () => {
  expect(draw({ used: true, tab: true, joined: true }).container.childElementCount).toBe(0)
  expect(remember).toHaveBeenCalledTimes(1)
})

it('says what a press does, and is pressed while the browser is shown', async () => {
  const { getByRole, findByText, rerender } = draw({ used: true })
  const press = getByRole('button', { name: en.title })
  fireEvent.click(press)
  expect(toggle).toHaveBeenCalledTimes(1)
  fireEvent.focus(press)
  expect(await findByText(en['row.show'])).toBeTruthy()
  rerender(<BrowserToggle {...button({ used: true, shown: true }).props} />)
  expect(press.getAttribute('aria-pressed')).toBe('true')
  expect(await findByText(en.hide)).toBeTruthy()
})

it('carries the mark of the waiting row while the agent waits', () => {
  const { container, getByRole, rerender } = draw({ used: true, waiting: true })
  expect(container.querySelector('[data-state="warning"]')).toBeTruthy()
  expect(getByRole('button', { name: en.waitingName })).toBeTruthy()
  rerender(<BrowserToggle {...button({ used: true }).props} />)
  expect(container.querySelector('[data-state="warning"]')).toBeNull()
})
