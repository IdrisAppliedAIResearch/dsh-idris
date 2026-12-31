// @vitest-environment jsdom
/** The button, the list, sharing, and the tab for pictures. */
import { act, cleanup, fireEvent, render, type RenderResult } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { Extra } from '../src/client/extras.ts'
import { en } from '../src/client/locales.ts'
import type { Artifact, Artifacts } from '../src/client/model/collection.ts'
import { ArtifactList } from '../src/client/view/ArtifactList.tsx'
import { ArtifactsButton, type ArtifactsButtonProps } from '../src/client/view/ArtifactsButton.tsx'
import { FileHead, type FileHeadProps } from '../src/client/view/FileHead.tsx'
import { PictureTab, PictureTitle, type PictureTabProps, type PictureTitleProps } from '../src/client/view/PictureTab.tsx'

const t = makeTranslate(en)
const now = new Date(2026, 11, 30, 15, 0).getTime()
const file = (name: string, time = now): Artifact => ({ id: `c:/work/${name.toLowerCase()}`, name, path: `C:\\work\\${name}`, time, turn: 1 })
const picture = (id: string, name = ''): Artifact =>
  ({ id: `picture:${id}`, name, time: now, turn: 1, picture: { attachmentId: id, mediaType: 'image/png' } }) as object as Artifact
const browser = (more: { waiting?: boolean } = {}): Extra => ({
  present: true, waiting: false, detail: 'shop.example', ...more,
  source: { kind: 'browser', icon: () => <i />, title: () => 'Browser', waiting: () => 'Waiting for you' } as object as Extra['source'],
})

interface Now { results?: Artifact[]; others?: Artifact[]; extras?: Extra[]; news?: boolean; shown?: boolean }
const [open, openExtra, refresh, toggle] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()]
/** The framework's hooks, with fixed values. */
function hooks({ results = [], others = [], extras = [], news = false, shown = false }: Now) {
  const fixed = <T,>(value: T) => <S,>(select: (value: T) => S): S => select(value)
  return {
    open, openExtra, refresh, toggle, t, useArtifacts: fixed<Artifacts>({ results, others }), useExtras: fixed<readonly Extra[]>(extras),
    useNews: fixed(news), useShown: fixed(shown),
  }
}
const button = (state: Now): ReactElement => <ArtifactsButton {...hooks(state) as object as ArtifactsButtonProps} />
const list = (state: Now, current?: string): RenderResult => render(<ArtifactList {...hooks(state)} current={current} />)
const rows = (): string[] => [...document.querySelectorAll('li button')].map(row => row.textContent)

let coarse = false
beforeEach(() => {
  coarse = false
  vi.useFakeTimers({ now, toFake: ['Date'] })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: coarse, addEventListener() {}, removeEventListener() {} }))
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('the button in the header', () => {
  it('is not there as long as there is nothing to show', () => {
    expect(render(button({})).container.childElementCount).toBe(0)
  })

  it('is there for a file, for a helper file alone, and for something beside the files', () => {
    for (const state of [{ results: [file('a.pdf')] }, { others: [file('a.py')] }, { extras: [browser()] }]) {
      const { getByRole, unmount } = render(button(state))
      fireEvent.click(getByRole('button', { name: en.name }))
      unmount()
    }
    expect(toggle).toHaveBeenCalledTimes(3)
  })

  it('says to everybody what is new, and first of all who waits', () => {
    const { container, getByRole, rerender } = render(button({ results: [file('a.pdf')], news: true, shown: true }))
    expect(getByRole('button', { name: en.news }).getAttribute('aria-pressed')).toBe('true')
    rerender(button({ results: [file('a.pdf')], extras: [browser({ waiting: true })], news: true }))
    expect(getByRole('button', { name: en.waiting })).toBeTruthy()
    expect(container.querySelector('[data-state="warning"]')).toBeTruthy()
  })
})

describe('the list', () => {
  const state = {
    results: [file('Plan.pdf'), picture('p'), file('old.md', new Date(2026, 11, 3).getTime())], others: [file('make.py')], extras: [browser()],
  }

  it('counts what a person would open, and shows it with the browser on top', () => {
    const { getByRole } = list(state)
    const opener = getByRole('button', { name: en.list })
    expect(opener.textContent).toBe('4')
    fireEvent.click(opener)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(rows()).toEqual(['Browser shop.example', 'Plan.pdf 15:00', 'Picture 15:00', 'old.md Dec 3', 'Other files (1)'])
    fireEvent.click(getByRole('button', { name: 'Other files (1)' }))
    expect(rows().at(-1)).toBe('make.py 15:00')
  })

  it('opens what is chosen, and is gone', () => {
    const { getByRole } = list(state)
    for (const [name, asked] of [['Plan.pdf 15:00', open], ['Browser shop.example', openExtra]] as const) {
      fireEvent.click(getByRole('button', { name: en.list }))
      fireEvent.click(getByRole('button', { name }))
      expect(asked).toHaveBeenCalledTimes(1)
      expect(rows()).toEqual([])
    }
    expect(open.mock.calls[0]![0]).toBe(state.results[0])
  })

  it('marks what is open now, also among the helper files, and begins there with the keyboard', () => {
    const { getByRole } = list(state, 'c:/work/make.py')
    fireEvent.click(getByRole('button', { name: en.list }))
    const mine = document.querySelector('[aria-current]')!
    expect(mine.textContent).toBe('make.py 15:00')
    expect(document.activeElement).toBe(mine)
    fireEvent.keyDown(mine, { key: 'ArrowDown' })
    expect(document.activeElement?.textContent).toBe('Browser shop.example')
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(mine)
    fireEvent.keyDown(mine, { key: 'Escape' })
    expect(rows()).toEqual([])
    expect(document.activeElement).toBe(getByRole('button', { name: en.list }))
  })

  it('says that the browser waits, and that something is new', () => {
    const { getByRole } = list({ extras: [browser({ waiting: true })], news: true })
    fireEvent.click(getByRole('button', { name: en.news }))
    expect(rows()).toEqual(['Browser Waiting for you'])
  })

  it('is not there when there is nothing to choose', () => {
    expect(list({}).container.childElementCount).toBe(0)
  })
})

describe('sharing', () => {
  const read = vi.fn(async (): Promise<readonly BlobPart[]> => ['abc'])
  const head = (): RenderResult =>
    render(<FileHead {...hooks({ results: [file('Plan.pdf')] }) as object as FileHeadProps} absolutePath={'C:\\work\\Plan.pdf'} read={read} />)
  const phone = (share: (data: { files: File[] }) => Promise<void>): void => {
    coarse = true
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator) as object, { canShare: () => true, share }))
  }
  const state = (screen: RenderResult): string | null => screen.container.querySelector('[data-artifact-share]')!.getAttribute('data-state')
  const press = async (screen: RenderResult): Promise<void> => {
    await act(async () => { fireEvent.click(screen.container.querySelector('[data-artifact-share]')!) })
  }

  it('is for fingers, because the desktop has the file already', () => {
    expect(head().container.querySelector('[data-artifact-share]')).toBeNull()
  })

  it('hands the whole file to the phone, with its name and type', async () => {
    const share = vi.fn(async () => {})
    phone(share)
    const screen = head()
    await press(screen)
    const [{ files: [shared] }] = share.mock.calls[0] as unknown as [{ files: [File] }]
    expect([shared.name, shared.type, shared.size, state(screen)]).toEqual(['Plan.pdf', 'application/pdf', 3, 'idle'])
  })

  it('asks for a second touch when reading took too long, and does not read again', async () => {
    const share = vi.fn(async () => {}).mockRejectedValueOnce(new DOMException('late', 'NotAllowedError'))
    phone(share)
    const screen = head()
    await press(screen)
    expect([state(screen), screen.queryByRole('button', { name: en.shareAgain }) !== null]).toEqual(['ready', true])
    await press(screen)
    expect([read.mock.calls.length, share.mock.calls.length, state(screen)]).toEqual([1, 2, 'idle'])
  })

  it('is no failure when the person changes their mind, but one when the file cannot be read', async () => {
    phone(vi.fn(async () => {}).mockRejectedValueOnce(new DOMException('no', 'AbortError')))
    const screen = head()
    await press(screen)
    expect(state(screen)).toBe('idle')
    read.mockRejectedValueOnce(new Error('workspace-file/not-found'))
    await press(screen)
    expect(screen.getByRole('button', { name: en.shareFailed })).toBeTruthy()
  })

  it('saves the file where nothing can be shared', async () => {
    coarse = true
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }))
    await press(head())
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('Plan.pdf')
  })
})

describe('a picture that is no file', () => {
  const tab = (state: Now, load = async () => 'blob:x'): PictureTabProps => ({
    ...hooks(state), load, pictureOf: (address: string) => address, useTabInfo: () => ({ tab: { contentId: 'picture:p', title: 'Picture' } }),
  }) as object as PictureTabProps

  it('is shown with its name', async () => {
    const state = { results: [picture('p', 'Harbour')] }
    const screen = render(<PictureTab {...tab(state)} />)
    expect((await screen.findByRole('img', { name: 'Harbour' })).getAttribute('src')).toBe('blob:x')
    expect(render(<PictureTitle {...tab(state) as object as PictureTitleProps} />).container.textContent).toBe('Harbour')
    expect(render(<PictureTitle {...tab({}) as object as PictureTitleProps} />).container.textContent).toBe('Picture')
  })

  it('says when it cannot be loaded', async () => {
    const screen = render(<PictureTab {...tab({ results: [picture('p')] }, async () => { throw new Error('gone') })} />)
    expect((await screen.findByRole('alert')).textContent).toBe(en.pictureFailed)
  })
})
