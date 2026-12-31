/** @vitest-environment jsdom */
/** When to look at DSH's sidebar again. */
import { afterEach, expect, it, vi } from 'vitest'
import { watchFront } from '../src/client/screen.ts'

const quiet = { getSnapshot: () => undefined, subscribe: () => () => {} }
const heard = (): Promise<void> => new Promise((done) => { setTimeout(done) })
const tabs = (front: number): string => ['a.md', 'Browser'].map((name, i) => `<button role="tab" aria-selected="${String(i === front)}">${name}</button>`).join('')

afterEach(() => { document.body.innerHTML = '' })

it('hears that another tab has come to the front, also when DSH builds the row anew', async () => {
  document.body.innerHTML = `<main></main><div id="row">${tabs(0)}</div>`
  const changed = vi.fn()
  const stop = watchFront({ mounted: quiet, openTabs: quiet } as unknown as Parameters<typeof watchFront>[0], changed)
  document.querySelector('[role=tab]')?.setAttribute('aria-selected', 'false')
  await heard()
  expect(changed).toHaveBeenCalledTimes(1)

  const row = document.createElement('div')
  row.innerHTML = tabs(1)
  document.querySelector('#row')?.replaceWith(row)
  await heard()
  expect(changed).toHaveBeenCalledTimes(2)

  // Words that arrive in the chat are no reason to look.
  document.querySelector('main')?.append(document.createElement('p'), 'more words')
  await heard()
  expect(changed).toHaveBeenCalledTimes(2)

  stop()
  document.body.innerHTML = tabs(0)
  await heard()
  expect(changed).toHaveBeenCalledTimes(2)
})
