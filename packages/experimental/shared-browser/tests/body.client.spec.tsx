// @vitest-environment jsdom
/** The tab as a person uses it: touch and keyboard, address line, tabs, questions, and the agent beside them. */
import { act, cleanup, fireEvent, render, type RenderResult } from '@testing-library/react'
import { useSyncExternalStore, type ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { BrowserState, PageField } from '../src/protocol.ts'
import type { SharedBrowserView } from '../src/types.ts'
import { en } from '../src/client/locales.ts'
import { BrowserView, type ViewState } from '../src/client/model/view.ts'
import { BrowserBody, type BrowserBodyProps } from '../src/client/view/BrowserBody.tsx'
import { FakeSocket } from './fake-socket.client.ts'

const page: BrowserState = {
  phase: 'open', tab: 'a', tabs: [{ id: 'a', title: 'Shop', url: 'https://www.shop.example/start?x=1' }], loading: false,
  canGoBack: true, canGoForward: false, width: 390, height: 600, agent: false,
}
const field = (kind: PageField['kind'], y: number): PageField => ({ x: 20, y, width: 350, height: 40, kind })

let coarse = false
let lastPage: { url?: string } = {}
/** The elements of the tabs that can be seen. */
const inFront = new Set<HTMLElement>()
const front = (element: HTMLElement): (() => void) => {
  inFront.add(element)
  return () => { inFront.delete(element) }
}
/** The part of the window that the phone's keyboard leaves free. */
let visual = Object.assign(new EventTarget(), { height: 600, offsetTop: 0, scale: 1 })
interface Mounted { readonly view: BrowserView; readonly screen: RenderResult; readonly place: HTMLElement; readonly socket: FakeSocket }
let mounted: Mounted

/** The tab in its sidebar, which DSH takes away and brings back while the view behind it lives on. */
function tabOf(view: BrowserView, params?: { url: string }, revision = 1, visible = true): ReactElement {
  const tab = {
    id: 'tab', visible, navigation: { params, revision, address: 'sidebar://browser' }, actions: { bindCommands: () => () => {} },
  }
  // Only the parts of the sidebar that the tab uses; the framework makes the rest.
  const props = {
    view: () => view, t: makeTranslate(en), front,
    renderSlot: (name: string, owner: object) => <span data-testid={name}>{JSON.stringify(owner)}</span>,
    usePast: (select: (past: SharedBrowserView) => unknown) => select({ used: true, waiting: false, ...lastPage }),
    useTabInfo: () => ({ tab }),
    useBrowser: (_key: string, select: (state: ViewState) => unknown) => {
      const { state: source } = view
      return select(useSyncExternalStore(listener => source.subscribe(listener), () => source.getSnapshot()))
    },
  } as object as BrowserBodyProps
  return <div data-sidebar-right-session="s"><BrowserBody {...props} /></div>
}

async function mount(
  state: Partial<BrowserState> = {},
  { params, pictured = true }: { params?: { url: string }; pictured?: boolean } = {},
): Promise<Mounted> {
  const view = new BrowserView(() => new FakeSocket(), async () => ({ close: () => {} }) as ImageBitmap)
  const screen = render(tabOf(view, params))
  const socket = FakeSocket.last
  act(() => {
    socket.opens()
    socket.says({ type: 'state', state: { ...page, ...state } })
  })
  if (pictured) {
    await act(async () => {
      socket.shows()
      await vi.waitFor(() => { expect(socket.of('shown')).toHaveLength(1) })
    })
  }
  const place = screen.container.querySelector('canvas')!.parentElement!
  mounted = { view, screen, place, socket }
  return mounted
}

const touch = (x: number, y: number) => ({ identifier: 1, clientX: x, clientY: y })
function tap(x: number, y: number): void {
  fireEvent.touchStart(mounted.place, { touches: [touch(x, y)] })
  fireEvent.touchEnd(mounted.place, { touches: [] })
}
const active = (): HTMLInputElement | HTMLTextAreaElement => document.activeElement as HTMLInputElement
/** The phone's keyboard has changed the hidden input. */
function writes(value: string, caret = value.length): void {
  const input = active()
  input.value = value
  input.setSelectionRange(caret, caret)
  fireEvent.input(input)
}
/** What the page has got, as short words. */
const typed = (): string[] => mounted.socket.sent.flatMap((message) => {
  if (message instanceof Blob) return []
  if (message.type === 'text') return [message.text]
  return message.type === 'key' && message.action === 'down' ? [`<${message.key}>`] : []
})

beforeEach(() => {
  FakeSocket.all = []
  coarse = false
  lastPage = {}
  visual = Object.assign(new EventTarget(), { height: 600, offsetTop: 0, scale: 1 })
  vi.stubGlobal('visualViewport', visual)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('coarse') ? coarse : true, addEventListener() {}, removeEventListener() {} }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 600))
})
afterEach(() => {
  mounted.screen.unmount()
  mounted.view.dispose()
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('tells the PC its size first, with at most two pixels per point', async () => {
  vi.stubGlobal('devicePixelRatio', 3)
  const { socket } = await mount()
  expect(socket.sent[0]).toMatchObject({ type: 'view', width: 390, height: 600, scale: 2, touch: false })
})

describe('a finger', () => {
  beforeEach(async () => {
    coarse = true
    await mount()
    act(() => { mounted.socket.says({ type: 'fields', fields: [field('text', 100), field('password', 200), field('multiline', 300), field('select', 400), field('code', 500)] }) })
  })

  it('opens the right keyboard within the same touch', () => {
    tap(100, 120)
    expect(mounted.socket.of('tap')).toEqual([{ type: 'tap', x: 100, y: 120, count: 1 }])
    expect(active().tagName).toBe('INPUT')
    expect([active().type, active().getAttribute('autocomplete')]).toEqual(['text', 'off'])
    tap(100, 220)
    expect(active().type).toBe('password')
    tap(100, 320)
    expect(active().tagName).toBe('TEXTAREA')
    tap(100, 520)
    expect(['inputmode', 'autocomplete'].map(name => active().getAttribute(name))).toEqual(['text', 'one-time-code'])
  })

  it('closes the keyboard beside the fields, and opens none for a list', () => {
    tap(100, 120)
    tap(100, 420)
    expect(active()).toBe(document.body)
    tap(100, 120)
    tap(100, 580)
    expect(active()).toBe(document.body)
  })

  it('sends what the keyboard writes, corrects and deletes', () => {
    tap(100, 120)
    writes('te')
    writes('teh')
    writes('the ')
    expect(typed()).toEqual(['te', 'h', '<Backspace>', '<Backspace>', 'he '])
    fireEvent.keyDown(active(), { key: 'Backspace', code: 'Backspace' })
    expect(typed()).toHaveLength(5)
  })

  it('deletes on the page when nothing is left here, and presses Enter', () => {
    tap(100, 120)
    fireEvent.keyDown(active(), { key: 'Backspace', code: 'Backspace' })
    writes('Oslo')
    fireEvent.keyDown(active(), { key: 'Enter', code: 'Enter' })
    expect(typed()).toEqual(['<Backspace>', 'Oslo', '<Enter>'])
    expect(active().value).toBe('')
    tap(100, 320)
    writes('One')
    writes('One\n')
    expect(typed().slice(3)).toEqual(['One', '<Enter>'])
  })

  it('keeps the field above the keyboard, and the size of the page as it is', () => {
    const where = (): string | undefined => {
      act(() => { mounted.socket.says({ type: 'agent', action: 'fill', ...field('code', 500), label: 'Code' }) })
      return mounted.place.querySelector<HTMLElement>('[data-shown]')?.style.top
    }
    expect(where()).toBe('496px')
    tap(100, 520)
    visual.height = 260
    visual.dispatchEvent(new Event('resize'))
    // The lower end of the field and a little air, right above the keyboard.
    expect(where()).toBe(`${260 - 24 - 40 - 4}px`)
    act(() => { active().blur() })
    visual.height = 600
    visual.dispatchEvent(new Event('resize'))
    expect(where()).toBe('496px')
    expect(mounted.socket.of('view')).toHaveLength(1)
  })

  /** Where a field of the page is drawn. */
  const drawn = (y: number): string | undefined => {
    act(() => { mounted.socket.says({ type: 'agent', action: 'fill', ...field('code', y), label: 'Code' }) })
    return mounted.place.querySelector<HTMLElement>('[data-shown]')?.style.top
  }
  const goes = (url: string, change: Partial<BrowserState> = {}): void => {
    act(() => { mounted.socket.says({ type: 'state', state: { ...page, ...change, tabs: [{ id: 'a', title: 'Shop', url }] } }) })
  }
  const covers = (height: number): void => {
    visual.height = 600 - height
    visual.dispatchEvent(new Event('resize'))
  }

  it('goes on typing in a page that writes what is typed into its address', () => {
    tap(100, 520)
    covers(340)
    const place = drawn(500)
    writes('a')
    goes('https://www.shop.example/start?q=a')
    goes('https://www.shop.example/start?q=a#results')
    expect(drawn(500)).toBe(place)
    expect(active().tagName).toBe('INPUT')
  })

  it('goes on scrolling a page that writes its position into its address', () => {
    fireEvent.touchStart(mounted.place, { touches: [touch(200, 500)] })
    for (const y of [480, 460, 440, 420]) {
      fireEvent.touchMove(mounted.place, { touches: [touch(200, y)] })
      goes(`https://www.shop.example/start?y=${y}`)
    }
    fireEvent.touchEnd(mounted.place, { touches: [] })
    const way = (): number => mounted.socket.of('scroll').reduce((sum, { dy }) => sum + dy, 0)
    return vi.waitFor(() => { expect(way()).toBeGreaterThanOrEqual(80) })
  })

  it('closes the keyboard for a new page, also when only the end of its address is new', () => {
    tap(100, 120)
    goes('https://www.shop.example/results?q=shoes')
    expect(active()).toBe(document.body)
    tap(100, 120)
    goes('https://www.shop.example/results?q=shoes', { loading: true })
    expect(active().tagName).toBe('INPUT')
    goes('https://www.shop.example/results?q=boots', { loading: true })
    expect(active()).toBe(document.body)
    // The rest of the page still loads, but this change comes from the page itself.
    tap(100, 120)
    goes('https://www.shop.example/results?q=boots&page=1', { loading: true })
    goes('https://www.shop.example/results?q=boots&page=1')
    expect(active().tagName).toBe('INPUT')
    // A form that was sent to the address it came from.
    goes('https://www.shop.example/results?q=boots&page=1', { loading: true })
    goes('https://www.shop.example/results?q=boots&page=1')
    expect(active()).toBe(document.body)
  })

  it('gets the keyboard that the field needs', () => {
    const keyboards = [
      [{ ...field('text', 100), literal: true }, ['text', 'off', 'none', 'off']],
      [field('text', 100), ['text', 'on', 'none', 'off']],
      [{ ...field('multiline', 100), literal: true }, ['text', 'off', 'none', 'off']],
      [field('multiline', 100), ['text', 'on', 'sentences', 'off']],
      [{ ...field('code', 100), literal: true }, ['text', 'off', 'none', 'one-time-code']],
      [{ ...field('code', 100), mode: 'numeric' }, ['numeric', 'off', 'none', 'one-time-code']],
      [field('number', 100), ['decimal', 'off', 'none', 'off']],
      [{ ...field('number', 100), negative: true }, ['text', 'off', 'none', 'off']],
      [{ ...field('number', 100), negative: true, mode: 'tel' }, ['tel', 'off', 'none', 'off']],
      [{ ...field('password', 100), mode: 'numeric' }, ['numeric', 'off', 'none', 'off']],
    ] as const
    for (const [place, wanted] of keyboards) {
      act(() => { mounted.socket.says({ type: 'fields', fields: [place] }) })
      const focused = vi.fn()
      mounted.place.addEventListener('focusin', focused)
      tap(100, 120)
      const input = active()
      expect(['inputmode', 'autocorrect', 'autocapitalize', 'autocomplete'].map(name => input.getAttribute(name))).toEqual(wanted)
      // A phone reads these only when the field gets the focus.
      expect(focused).toHaveBeenCalled()
      mounted.place.removeEventListener('focusin', focused)
    }
  })

  it('zooms with two touches, but not on a button', () => {
    tap(200, 50)
    tap(200, 50)
    expect(mounted.socket.of('tap')).toHaveLength(1)
    act(() => { mounted.socket.says({ type: 'cursor', cursor: 'pointer' }) })
    tap(20, 560)
    tap(20, 560)
    expect(mounted.socket.of('tap')).toHaveLength(3)
  })
})

describe('a mouse and a keyboard', () => {
  it('click where the picture is, and write into the page', async () => {
    const { place, socket } = await mount()
    fireEvent.mouseDown(place, { clientX: 30, clientY: 40, button: 0, detail: 2, ctrlKey: true })
    fireEvent.mouseUp(window, { clientX: 30, clientY: 40, button: 0, detail: 2 })
    expect(socket.of('pointer').map(({ action, count, button, modifiers }) => [action, count, button, modifiers])).toEqual([['down', 2, 'left', 2], ['up', 2, 'left', 0]])
    writes('a')
    expect(active().value).toBe('')
    fireEvent.paste(active(), { clipboardData: { getData: () => 'one\r\ntwo' } })
    expect(typed()).toEqual(['a', 'one\ntwo'])
  })

  it('keep DSH\'s shortcuts away from the page, and let go of every key', async () => {
    const { place, socket } = await mount()
    const shortcut = vi.fn()
    window.addEventListener('keydown', shortcut)
    fireEvent.mouseDown(place, { clientX: 30, clientY: 40, button: 0 })
    fireEvent.keyDown(active(), { key: 'b', code: 'KeyB', ctrlKey: true, shiftKey: true })
    expect(shortcut).not.toHaveBeenCalled()
    fireEvent.keyDown(active(), { key: 'F6', code: 'F6' })
    expect(active().getAttribute('aria-label')).toBe(en.address)
    expect(socket.of('key').map(({ action, key }) => `${action} ${key}`)).toEqual(['down b', 'up b'])
    fireEvent.keyDown(active(), { key: 'b', code: 'KeyB', ctrlKey: true, shiftKey: true })
    expect(shortcut).toHaveBeenCalledTimes(1)
    window.removeEventListener('keydown', shortcut)
  })

  it('wait for writing that is still being put together', async () => {
    const { place } = await mount()
    fireEvent.mouseDown(place, { clientX: 30, clientY: 40, button: 0 })
    fireEvent.compositionStart(active())
    writes('に')
    writes('日本')
    expect(typed()).toEqual([])
    fireEvent.compositionEnd(active())
    expect(typed()).toEqual(['日本'])
  })
})

describe('the toolbar', () => {
  it('shows the host, and the whole address to whoever changes it', async () => {
    const { screen, socket } = await mount()
    const line = screen.getByRole('textbox', { name: en.address }) as HTMLInputElement
    expect(line.value).toBe('shop.example')
    act(() => { line.focus() })
    expect(line.value).toBe('https://www.shop.example/start?x=1')
    expect([line.selectionStart, line.selectionEnd]).toEqual([0, line.value.length])
    fireEvent.change(line, { target: { value: 'half an addr' } })
    act(() => { socket.says({ type: 'state', state: { ...page, tabs: [{ id: 'a', title: 'Other', url: 'https://other.example/' }] } }) })
    expect(line.value).toBe('half an addr')
    fireEvent.submit(line)
    expect(socket.of('go')).toEqual([{ type: 'go', address: 'half an addr' }])
    expect(active().tagName).toBe('TEXTAREA')
  })

  it('gives the address back when somebody leaves something in it', async () => {
    const { screen, socket } = await mount()
    const line = screen.getByRole('textbox', { name: en.address }) as HTMLInputElement
    const next = (url: string): void => { act(() => { socket.says({ type: 'state', state: { ...page, tabs: [{ id: 'a', title: '', url }] } }) }) }
    act(() => { line.focus() })
    fireEvent.change(line, { target: { value: 'half' } })
    act(() => { line.blur() })
    expect(line.value).toBe('half')
    next('https://other.example/')
    expect(line.value).toBe('other.example')
    act(() => { line.focus() })
    fireEvent.change(line, { target: { value: ' ' } })
    act(() => { line.blur() })
    expect(line.value).toBe('other.example')
    act(() => { line.focus() })
    fireEvent.change(line, { target: { value: 'othre.example' } })
    fireEvent.submit(line)
    act(() => { socket.says({ type: 'notice', text: 'There is no website at this address.' }) })
    expect(line.value).toBe('othre.example')
    next('https://third.example/')
    expect(line.value).toBe('third.example')
  })

  it('goes back, reloads, stops, and closes the browser', async () => {
    const { screen, socket } = await mount()
    fireEvent.click(screen.getByRole('button', { name: en.back }))
    expect(screen.getByRole('button', { name: en.forward }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: en.reload }))
    act(() => { socket.says({ type: 'state', state: { ...page, loading: true } }) })
    fireEvent.click(screen.getByRole('button', { name: en.stop }))
    fireEvent.click(screen.getByRole('button', { name: en.more }))
    fireEvent.click(screen.getByRole('menuitem', { name: en.end }))
    expect(socket.sent.slice(-4)).toEqual(['back', 'reload', 'stop', 'end'].map(type => ({ type })))
  })

  it('pastes what the phone has in its clipboard', async () => {
    coarse = true
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: async () => 'from the password app' } })
    const { screen, socket } = await mount()
    fireEvent.click(screen.getByRole('button', { name: en.more }))
    fireEvent.click(screen.getByRole('menuitem', { name: en.paste }))
    await vi.waitFor(() => { expect(socket.of('text')).toEqual([{ type: 'text', text: 'from the password app' }]) })
    Reflect.deleteProperty(navigator, 'clipboard')
  })

  it('has tabs only when there is a choice', async () => {
    const { screen, socket } = await mount()
    expect(screen.queryByRole('tablist')).toBeNull()
    act(() => { socket.says({ type: 'state', state: { ...page, tabs: [...page.tabs, { id: 'b', title: '', url: 'https://map.example/' }] } }) })
    expect(screen.getAllByRole('tab').map(tab => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([['Shop', 'true'], ['map.example', 'false']])
    fireEvent.click(screen.getByRole('tab', { name: 'map.example' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close Shop' }))
    expect(socket.of('tab').map(({ action, tab }) => [action, tab])).toEqual([['show', 'b'], ['close', 'a']])
  })
})

it('has a place for the buttons of other plugins in its toolbar', async () => {
  const { screen } = await mount()
  expect(screen.getByTestId('sharedBrowser.actions').closest('form')).toBeTruthy()
})

it('tells the header while it can be seen', async () => {
  const { screen, view } = await mount()
  expect([...inFront].map(element => element.contains(mounted.place))).toEqual([true])
  screen.rerender(tabOf(view, undefined, 1, false))
  expect(inFront.size).toBe(0)
  screen.rerender(tabOf(view))
  expect(inFront.size).toBe(1)
  screen.rerender(<div />)
  expect(inFront.size).toBe(0)
})

describe('the way to the browser of this device', () => {
  const at = (url: string, more: object = {}): Partial<BrowserState> => ({ tabs: [{ id: 'a', title: 'Shop', url, ...more }] })
  const entry = (): HTMLElement => {
    fireEvent.click(mounted.screen.getByRole('button', { name: en.more }))
    return mounted.screen.getByRole('menuitem', { name: en.outside })
  }

  it('opens the page that is shown, within the same touch, and tells it nothing about DSH', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    await mount(at('https://www.shop.example/start?x=1#y'))
    fireEvent.click(entry())
    expect(open.mock.calls).toEqual([['https://www.shop.example/start?x=1#y', '_blank', 'noopener,noreferrer']])
    expect(mounted.screen.queryByRole('menuitem')).toBeNull()
  })

  it.each(['about:blank', 'javascript:alert(1)', 'file:///C:/secret.txt', 'chrome-error://chromewebdata/', 'data:text/html,x', ''])('is closed for %s', async (url) => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    await mount(at(url, { refused: true }))
    expect(mounted.screen.queryByRole('link')).toBeNull()
    expect(entry().hasAttribute('disabled')).toBe(true)
    expect(open).not.toHaveBeenCalled()
  })

  it('stands beside a page that refuses, until there is another one', async () => {
    const { screen, socket, place } = await mount(at('https://shop.example/login', { refused: true }))
    const link = screen.getByRole('link', { name: en.outside })
    expect(['href', 'target', 'rel'].map(name => link.getAttribute(name))).toEqual(['https://shop.example/login', '_blank', 'noopener noreferrer'])
    expect(link.closest('[role="status"]')?.textContent).toContain(en.refused)
    // The page can still be used: some let a person pass after a check.
    expect(place.hasAttribute('data-pictured')).toBe(true)
    expect(place.parentElement!.contains(link)).toBe(false)
    act(() => { socket.says({ type: 'state', state: { ...page, ...at('https://other.example/') } }) })
    expect(screen.queryByText(en.refused)).toBeNull()
  })

  it('counts for the tab in front only', async () => {
    const tabs = [{ id: 'a', title: 'Shop', url: 'https://shop.example/' }, { id: 'b', title: 'Closed', url: 'https://closed.example/', refused: true as const }]
    const { screen, socket } = await mount({ tabs })
    expect(screen.queryByText(en.refused)).toBeNull()
    act(() => { socket.says({ type: 'state', state: { ...page, tabs, tab: 'b' } }) })
    expect(screen.getByRole('link', { name: en.outside }).getAttribute('href')).toBe('https://closed.example/')
  })
})

describe('before there is a page', () => {
  it('puts the cursor into the address line, unless somebody writes elsewhere', async () => {
    const { screen } = await mount({ phase: 'none', tabs: [] }, { pictured: false })
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: en.address }))
    expect(screen.getByText(en.empty)).toBeTruthy()
    screen.unmount()
    const chat = document.body.appendChild(document.createElement('textarea'))
    chat.focus()
    await mount({ phase: 'none', tabs: [] }, { pictured: false })
    expect(document.activeElement).toBe(chat)
    chat.remove()
  })

  it('opens no keyboard by itself on a phone', async () => {
    coarse = true
    await mount({ phase: 'none', tabs: [] }, { pictured: false })
    expect(document.activeElement).toBe(document.body)
  })

  it('opens the address of a link from the chat', async () => {
    const { socket } = await mount({ phase: 'none', tabs: [] }, { params: { url: 'https://linked.example/' }, pictured: false })
    expect(socket.of('go')).toEqual([{ type: 'go', address: 'https://linked.example/' }])
  })

  it('opens a link once, also when its tab goes away and comes back', async () => {
    const link = { url: 'https://linked.example/' }
    const { screen, socket, view } = await mount({ phase: 'none', tabs: [] }, { params: link, pictured: false })
    screen.rerender(<div />)
    screen.rerender(tabOf(view, link))
    expect(socket.of('go')).toHaveLength(1)
    screen.rerender(tabOf(view, link, 2))
    expect(socket.of('go')).toHaveLength(2)
  })

  it('offers the last page of the conversation, and opens it only when asked', async () => {
    lastPage = { url: 'https://www.science.example/moon?x=1' }
    const { screen, socket } = await mount({ phase: 'none', tabs: [] }, { pictured: false })
    expect(screen.getByText(en.empty)).toBeTruthy()
    expect(socket.of('go')).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Open science.example again' }))
    expect(socket.of('go')).toEqual([{ type: 'go', address: 'https://www.science.example/moon?x=1' }])
    act(() => { socket.says({ type: 'state', state: { ...page, phase: 'starting', tabs: [] } }) })
    expect(screen.queryByRole('button', { name: 'Open science.example again' })).toBeNull()
  })

  it('says why the browser could not start', async () => {
    const { screen } = await mount({ phase: 'failed', tabs: [], error: 'Chromium is missing.' }, { pictured: false })
    expect(screen.getByRole('alert').textContent).toBe('Chromium is missing.')
  })
})

describe('the agent', () => {
  it('asks for help in one line and goes on when it is told to', async () => {
    const { screen, socket } = await mount({ waiting: { reason: 'Please sign in' } })
    expect(screen.getByRole('status').textContent).toContain('Please sign in')
    fireEvent.click(screen.getByRole('button', { name: en.continue }))
    expect(socket.of('continue')).toHaveLength(1)
    act(() => { socket.says({ type: 'state', state: page }) })
    expect(screen.queryByText('Please sign in')).toBeNull()
  })

  it('leaves a short mark where it is', async () => {
    const { place, socket } = await mount({ agent: true })
    act(() => { socket.says({ type: 'agent', action: 'click', x: 100, y: 200, width: 80, height: 30, label: 'Buy' }) })
    const mark = place.querySelector<HTMLElement>('[data-shown]')
    expect([mark?.style.left, mark?.style.top, mark?.style.width]).toEqual(['96px', '196px', '88px'])
  })
})

describe('questions', () => {
  const options = [
    { value: 's', label: 'Seat', selected: true, disabled: false }, { value: 'b', label: 'Bed', group: 'Night', selected: false, disabled: false },
    { value: 'x', label: 'Suite', group: 'Night', selected: false, disabled: true },
  ]

  it.each([['a mouse', false, 'menuitem'], ['a finger', true, 'option']] as const)('offers a list for %s', async (_who, finger, role) => {
    coarse = finger
    const { screen, socket } = await mount()
    act(() => { socket.says({ type: 'ask', id: 'q', kind: 'select', field: field('select', 100), multiple: false, options }) })
    expect(screen.getByRole(role, { name: 'Suite' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole(role, { name: 'Bed' }))
    expect(socket.of('answer')).toEqual([{ type: 'answer', id: 'q', accept: true, values: ['b'] }])
    expect(screen.queryByRole(role)).toBeNull()
  })

  it('collects several entries until the person is done', async () => {
    coarse = true
    const { screen, socket } = await mount()
    act(() => { socket.says({ type: 'ask', id: 'q', kind: 'select', field: field('select', 100), multiple: true, options }) })
    fireEvent.click(screen.getByRole('option', { name: 'Bed' }))
    fireEvent.click(screen.getByRole('button', { name: en.done }))
    expect(socket.of('answer')[0]?.values).toEqual(['s', 'b'])
  })

  it('asks what the page asks, and takes Escape for no', async () => {
    const { screen, socket } = await mount()
    act(() => { socket.says({ type: 'ask', id: 'p', kind: 'prompt', message: 'Your name', value: 'Ada', site: 'https://www.asks.example/x' }) })
    expect(screen.getByRole('dialog', { name: 'asks.example says' })).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Your name' }), { target: { value: 'Grace' } })
    fireEvent.click(screen.getByRole('button', { name: en.ok }))
    act(() => { socket.says({ type: 'ask', id: 'l', kind: 'leave', message: '', value: '', site: 'https://shop.example/' }) })
    fireEvent.keyDown(screen.getByRole('dialog', { name: en.leaveTitle }), { key: 'Escape' })
    expect(socket.of('answer').map(({ id, accept, values }) => [id, accept, values])).toEqual([['p', true, ['Grace']], ['l', false, []]])
  })

  it('takes a date and a file from the device', async () => {
    coarse = true
    const { screen, socket } = await mount()
    act(() => { socket.says({ type: 'ask', id: 'd', kind: 'value', field: field('date', 100), value: '2027-01-14' }) })
    fireEvent.change(screen.getByLabelText(en.chooseDate, { selector: 'input' }), { target: { value: '2027-02-01' } })
    fireEvent.click(screen.getByRole('button', { name: en.done }))
    expect(socket.of('answer')[0]?.values).toEqual(['2027-02-01'])
    act(() => { socket.says({ type: 'ask', id: 'f', kind: 'file', multiple: false, accept: 'image/*' }) })
    const input = screen.container.querySelector<HTMLInputElement>('input[type="file"]')!
    expect(input.accept).toBe('image/*')
    fireEvent.change(input, { target: { files: [new File(['x'], 'photo.png')] } })
    expect(socket.sent.some(message => message instanceof Blob)).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('names nobody when it is not a website that asks', async () => {
    const { screen, socket } = await mount()
    for (const site of ['', 'about:blank', 'data:text/html,shop.example', 'javascript:1']) {
      act(() => { socket.says({ type: 'ask', id: 'q', kind: 'alert', message: 'Hello', value: '', site }) })
      expect(screen.getByRole('dialog').getAttribute('aria-labelledby')).toBeTruthy()
      expect(screen.getByRole('dialog', { name: `${en.thisPage} says` })).toBeTruthy()
      act(() => { socket.says({ type: 'closed', id: 'q' }) })
    }
  })

  it('give the keyboard back to the page, however they end', async () => {
    const { screen, place, socket } = await mount()
    const back = async (end: () => void): Promise<void> => {
      fireEvent.mouseDown(place, { clientX: 30, clientY: 40, button: 0 })
      end()
      await vi.waitFor(() => { expect(active().tagName).toBe('TEXTAREA') })
    }
    const asks = { type: 'ask', id: 'q', message: 'Sure?', value: '', site: 'https://shop.example/' } as const
    await back(() => {
      act(() => { socket.says({ ...asks, kind: 'confirm' }) })
      expect(active().tagName).toBe('BUTTON')
      fireEvent.click(screen.getByRole('button', { name: en.ok }))
    })
    await back(() => {
      act(() => { socket.says({ type: 'ask', id: 'l', kind: 'select', field: field('select', 100), multiple: false, options }) })
      fireEvent.click(screen.getByRole('menuitem', { name: 'Bed' }))
    })
    await back(() => {
      act(() => { socket.says({ ...asks, id: 'p', kind: 'prompt' }) })
      act(() => { socket.says({ type: 'closed', id: 'p' }) })
    })
  })

  it('leaves somebody who writes in the chat alone', async () => {
    const { socket } = await mount()
    const chat = document.body.appendChild(document.createElement('textarea'))
    chat.focus()
    act(() => { socket.says({ type: 'ask', id: 'a', kind: 'alert', message: 'Hello', value: '', site: 'https://shop.example/' }) })
    expect(document.activeElement).toBe(chat)
    act(() => { socket.says({ type: 'closed', id: 'a' }) })
    await new Promise((resolve) => { requestAnimationFrame(resolve) })
    expect(document.activeElement).toBe(chat)
    chat.remove()
  })
})
