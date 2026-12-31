/** What the browser tools say in the chat. */
import { describe, expect, it } from 'vitest'
import { en } from '../src/client/locales.ts'
import { browserRow, readable, type RowState } from '../src/client/chat/rows.ts'
import { shortAddress } from '../src/client/view/address.ts'

/** The row as it can be read. */
function line(tool: string, state: RowState, args: object, result: object | string = ''): string {
  const { title, summary } = browserRow(tool, state, JSON.stringify(args), typeof result === 'string' ? result : JSON.stringify(result))
  const text = typeof summary === 'string' ? summary
    : Object.entries(summary.params ?? {}).reduce<string>((words, [name, value]) => words.replace(`{${name}}`, value), en[summary.key])
  return [en[title], text].filter(Boolean).join(': ')
}

describe('rows', () => {
  it('name what the agent did, in the words of the page', () => {
    expect(line('browser_open', 'ok', { url: 'http://example.com' }, { status: 'ok', url: 'https://www.example.com/start' })).toBe('Opened: example.com')
    expect(line('browser_act', 'ok', { ref: '@e3' }, { status: 'ok', label: 'Sign in' })).toBe('Clicked: Sign in')
    expect(line('browser_act', 'ok', { ref: '@e3', action: 'fill', value: 'secret' }, { status: 'ok', label: 'Password' })).toBe('Filled in: Password')
    expect(line('browser_act', 'ok', { ref: '@e3', action: 'press' }, { status: 'ok', label: 'Search' })).toBe('Pressed: Enter, Search')
    expect(line('browser_find', 'ok', { query: 'price' }, { status: 'ok', matches: [{}, {}] })).toBe('Searched the page: price (2)')
    expect(line('browser_snapshot', 'ok', {}, { status: 'ok', url: 'https://example.com/' })).toBe('Read the page: example.com')
  })

  it('say nothing wrong while the arguments still arrive', () => {
    expect(browserRow('browser_open', 'running', '{"url":"https://exa', '')).toMatchObject({ title: 'row.open.running', summary: '' })
    expect(line('browser_act', 'preparing', {})).toBe('Clicking')
    expect(line('browser_act', 'running', { action: 'something new' })).toBe('Clicking')
  })

  it('never show what was typed', () => {
    expect(line('browser_act', 'running', { action: 'fill', value: 'secret' })).toBe('Filling in')
  })

  it('take a failure from the answer, and leave its technical words to the details', () => {
    const failed = { status: 'error', code: 'navigation-failed', message: 'page.goto: net::ERR_NAME_NOT_RESOLVED' }
    expect(line('browser_open', 'ok', { url: 'https://exmple.com' }, failed)).toBe('Could not open: exmple.com')
    expect(line('browser_act', 'ok', { ref: '@e9' }, { status: 'stale-ref' })).toBe('Could not click')
    expect(line('browser_open', 'stopped', { url: 'https://example.com' })).toBe('Opening: Stopped')
  })

  it('tell the person that the agent waits, only as long as it does', () => {
    const args = { reason: 'Please sign in to the shop' }
    expect(browserRow('browser_wait', 'running', JSON.stringify(args), '').waiting).toBe(true)
    expect(line('browser_wait', 'running', args)).toBe('Waiting for you: Please sign in to the shop')
    expect(browserRow('browser_wait', 'ok', JSON.stringify(args), '{"status":"ok"}').waiting).toBe(false)
    expect(line('browser_wait', 'ok', args, { status: 'nobody-came' })).toBe('Waited for you: Nobody came')
  })
})

describe('answers that DSH has shortened', () => {
  const note = '(Omitted 17464 bytes. Full formatted result stored at: D:\\Browser\\new\\e72.txt. Use read with offset/limit.)'
  const shortened = String.raw`{"status":"stale-ref","message":"@e999 no longer exists","ref":"@e999","label":"Garden \"chair\"",`
    + String.raw`"url":"https://shop.example/list","snapshot":"URL: https://shop.example/list\nTitle: \"Shop\" \u00e9\n[@e1] li`
    + '\n\n[...]\n\n'
    + String.raw`e40] link: \"Last\"\nEnd","person":"clicked"}` + `\n\n${note}`

  it('still tell a failure from a success', () => {
    expect(browserRow('browser_act', 'ok', '{"ref":"@e999"}', shortened)).toMatchObject({ title: 'row.click.error', state: 'error', summary: 'Garden "chair"' })
    expect(line('browser_open', 'ok', { url: 'http://shop.example' }, shortened.replace('stale-ref', 'ok'))).toBe('Opened: shop.example')
    expect(line('browser_extract', 'ok', {}, '{"status":"ok","url":"https://shop.example/","data":{"links":[{"text":"A')).toBe('Read the page: shop.example')
  })

  it('show the page as text and not as code, and where the rest of it is', () => {
    expect(readable(shortened)).toBe([
      '@e999 no longer exists', 'URL: https://shop.example/list\nTitle: "Shop" é\n[@e1] li', '[...]', 'e40] link: "Last"\nEnd', note,
    ].join('\n\n'))
    const data = `{"links":[{"text":"A\n\n${note}`
    expect(readable(`{"status":"ok","data":${data}`)).toBe(data)
  })

  it('cannot be mistaken for by the words of a page', () => {
    const trick = JSON.stringify({ status: 'error', message: 'x","snapshot":"y', snapshot: 'z' }).slice(0, -2)
    expect(browserRow('browser_act', 'ok', '{}', trick).state).toBe('error')
  })
})

describe('looking at the page', () => {
  it('names the page, by its title or its address', () => {
    expect(line('browser_view', 'running', { reason: 'the chart' })).toBe('Looking at the page')
    expect(line('browser_view', 'ok', {}, { status: 'ok', url: 'https://shop.example/a', title: 'Garden chairs' })).toBe('Looked at the page: Garden chairs')
    expect(line('browser_view', 'ok', {}, { status: 'ok', url: 'https://shop.example/a', title: '' })).toBe('Looked at the page: shop.example')
    expect(browserRow('browser_view', 'ok', '{}', '{"status":"error","code":"no-eyes","message":"x"}').state).toBe('error')
  })

  it('still knows the old way', () => {
    expect(line('browser_screenshot', 'ok', { reason: 'x' }, { status: 'ok', file: 'C:/x.png' })).toBe('Looked at the page')
  })
})

it('takes a question of the page and a closed browser for what they are, not for failures', () => {
  expect(line('browser_act', 'ok', { ref: '@e1' }, { status: 'page-asks', pageAsks: 'x', url: 'https://shop.example/' })).toBe('Clicked: The page asks something')
  expect(browserRow('browser_open', 'ok', '{}', '{"status":"page-asks"}').state).toBe('ok')
  expect(line('browser_wait', 'ok', { reason: 'Please sign in' }, { status: 'closed', message: 'x' })).toBe('Waited for you: Browser closed')
})

it('shows the page behind an answer as text', () => {
  expect(readable('{"status":"ok","snapshot":"URL: x\\nTitle: y"}')).toBe('URL: x\nTitle: y')
  expect(readable('{"status":"ok"}')).toBe('{\n  "status": "ok"\n}')
  expect(readable('interrupted')).toBe('interrupted')
})

it('shortens addresses, and leaves words that were searched for as they are', () => {
  expect(shortAddress('https://www.example.com:8080/a?b')).toBe('example.com:8080')
  expect(shortAddress('weather lima')).toBe('weather lima')
  for (const url of ['', 'about:blank', 'chrome-error://chromewebdata/']) expect(shortAddress(url)).toBe('')
})
