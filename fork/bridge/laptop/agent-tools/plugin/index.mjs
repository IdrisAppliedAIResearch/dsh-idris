// DSH plugin of the laptop agent: where its programs are, and a web search that works without a key.
// Loaded by cordis.patch.yml straight from C:\agent-tools\plugin. It has no dependencies.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const name = 'agent-tools'
export const inject = ['web']

const ROOT = 'C:\\agent-tools'
const TEMP = join(ROOT, 'tmp')

/** Every command the agent runs inherits this. The user's own PATH and settings stay as they are. */
function prepareEnvironment() {
  const env = process.env
  const own = ['bin', 'python', 'python\\Scripts', 'pwsh'].map(folder => join(ROOT, folder))
  env.PATH = [...own, ...(env.PATH ?? '').split(';').filter(entry => entry && !own.includes(entry))].join(';')
  env.PYTHONUTF8 = '1'                      // otherwise Python stops at the first character outside cp1252
  // Caches of its programs, which would otherwise appear in the home folder.
  env.MPLCONFIGDIR = join(ROOT, 'python', '.matplotlib')
  env.PIP_CACHE_DIR = join(TEMP, 'pip')
  env.UV_CACHE_DIR = join(TEMP, 'uv')
  env.UV_PYTHON_INSTALL_DIR = join(TEMP, 'uv-python')
  // A temporary folder outside the home folder: installers started from inside it run with Low
  // integrity and hang. Only while the harness is unconfined, because DSH's sandbox refuses to mark
  // the home folder as long as the temporary folder is inside it, and that refusal is worth keeping.
  if (env.DSH_PERMISSION_MODE !== 'danger-full-access') return
  mkdirSync(TEMP, { recursive: true })
  env.TEMP = env.TMP = TEMP
  emptyTemp()
  return emptyTemp
}

const CACHES = new Set(['pip', 'uv', 'uv-python', 'node-compile-cache'])

/** Nobody else uses this folder, so whatever a run left there goes when it ends, and at the latest when the next one starts. Caches may stay for two days. */
function emptyTemp() {
  const old = Date.now() - 2 * 24 * 3600 * 1000
  for (const entry of readdirSync(TEMP)) {
    const path = join(TEMP, entry)
    try { if (!CACHES.has(entry) || statSync(path).mtimeMs < old) rmSync(path, { recursive: true, force: true }) } catch { /* in use */ }
  }
}

const AGENT = 'agent-search/1.0'
/** The source does not want to answer now, as opposed to a network problem. It is left alone for a while. */
class Refused extends Error {}
const clean = text => text.replace(/<[^>]+>/g, '').replace(/&#(x?)([0-9a-f]+);/gi, (_, hex, code) => String.fromCodePoint(parseInt(code, hex ? 16 : 10)))
  .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()

const shorten = text => text.length > 500 ? `${text.slice(0, 499)}…` : text

/**
 * Exa's public endpoint. Without a key it allows only a few searches in a row. With the key of a
 * free account in KEY_FILE the account's own allowance counts; the file is read for every search.
 */
const KEY_FILE = '__LAPTOP_HOME_SLASH__/.dsh-bridge/exa.key'
async function exa(query, count, signal) {
  let key = ''
  try { key = readFileSync(KEY_FILE, 'utf8').trim() } catch { /* no account */ }
  const response = await fetch('https://mcp.exa.ai/mcp', {
    method: 'POST', signal,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': AGENT, ...key ? { 'x-api-key': key } : {} },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'web_search_exa', arguments: { query, numResults: count } } }),
  })
  const body = await response.text()
  if ([401, 402, 403, 429].includes(response.status)) throw new Refused(`Exa answered ${response.status}`)
  if (!response.ok) throw new Error(`Exa answered ${response.status}`)
  const json = body.trimStart().startsWith('{') ? body : body.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5)).find(line => /"(result|error)"/.test(line))
  const { result, error } = JSON.parse(json ?? '{}')
  const text = result?.content?.map(part => part.text ?? '').join('\n') ?? ''
  if (error || result?.isError) {
    const reason = error?.message ?? text
    if (/rate.?limit|quota|credits/i.test(reason)) throw new Refused(key ? 'the Exa account has no searches left' : "Exa's free searches are used up for now")
    throw new Error(`Exa: ${reason.slice(0, 150)}`)
  }
  return text.split(/\n+---\n+(?=Title: )/).flatMap((block) => {
    const field = label => block.match(new RegExp(`^${label}: (.*)$`, 'm'))?.[1]?.trim()
    const url = field('URL')
    if (!url || !/^https?:/.test(url)) return []
    const published = field('Published')
    return [{ url, title: field('Title'), snippet: shorten(clean(block.split(/^(?:Highlights|Text):\s*$/m)[1] ?? '')), ...published && published !== 'N/A' ? { publishedAt: published } : {} }]
  })
}

/** DuckDuckGo's page for browsers without scripts. It asks for a human after a few searches; that is respected. */
async function duckDuckGo(query, count, signal) {
  const response = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, { signal, headers: { 'user-agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${AGENT}` } })
  const body = await response.text()
  const found = [...body.matchAll(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=class="result__a"|$)/g)].flatMap(([, link, title, rest]) => {
    let url = new URL(link.replace(/&amp;/g, '&'), 'https://duckduckgo.com')
    if (url.searchParams.has('uddg')) url = new URL(url.searchParams.get('uddg'))
    if (/(^|\.)duckduckgo\.com$/.test(url.hostname)) return []
    return [{ url: url.href, title: clean(title), snippet: clean(rest.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/)?.[1] ?? '') }]
  })
  if (!found.length && /anomaly|challenge/i.test(body)) throw new Refused('DuckDuckGo asks for a human')
  if (!response.ok) throw new Error(`DuckDuckGo answered ${response.status}`)
  return found.slice(0, count)
}

const sources = [{ name: 'Exa', search: exa, pausedUntil: 0 }, { name: 'DuckDuckGo', search: duckDuckGo, pausedUntil: 0 }]
const answers = new Map()
let turn = Promise.resolve()

const provider = {
  id: 'keyless',
  available: () => true,
  /** One search at a time, so that several queries in one call do not look like a flood. */
  search(request, signal) {
    const mine = turn.then(async () => {
      const count = Math.min(request.maxResults ?? 8, 10)
      const key = `${count} ${request.query.trim().toLowerCase()}`
      const kept = answers.get(key)
      if (kept && kept.until > Date.now()) return kept.answer
      const problems = []
      for (const source of sources) {
        signal?.throwIfAborted()
        if (source.pausedUntil > Date.now()) { problems.push(`${source.name} refused earlier`); continue }
        try {
          const limit = AbortSignal.timeout(20000)
          const found = await source.search(request.query, count, signal ? AbortSignal.any([signal, limit]) : limit)
          const answer = { sources: found, truncated: false }
          answers.set(key, { answer, until: Date.now() + 15 * 60000 })
          if (answers.size > 64) answers.delete(answers.keys().next().value)
          return answer
        } catch (error) {
          signal?.throwIfAborted()
          problems.push(error.message)
          if (error instanceof Refused) source.pausedUntil = Date.now() + 20 * 60000
        }
      }
      throw new Error(`No search source answered (${problems.join('; ')}). Do not repeat this search now. Open likely pages directly with web_fetch or browser_open, or say that the desktop agent should search.`)
    })
    turn = mine.catch(() => {})
    return mine
  },
}

export function apply(ctx) {
  const tidy = prepareEnvironment()
  if (tidy) ctx.effect(() => tidy)
  ctx.web.registerSearchProvider(provider)
}
