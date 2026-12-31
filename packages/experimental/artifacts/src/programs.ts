/**
 * Finds the files that programs have made. A program does not tell the log what it writes, but its command, its output
 * and the agent's words name the files, and the disk says whether they are newer than the program.
 */
import { lstat, readdir, readlink, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { ENDING } from './kinds.ts'
import { LOOKS, RUNS, list, record, toolStep, turnOf, words, written } from './log.ts'
import { keyOf } from './projection.ts'

/** A file that is on the disk, and when it was made or changed. */
export interface Found { readonly path: string; readonly time: number }

const MOST_TEXT = 40_000, MOST_NAMES = 400, MOST_FOLDERS = 5, MOST_ENTRIES = 3000, AT_ONCE = 16
/** The clock of the file system and the one of this program differ by some milliseconds, in both directions. */
const SLACK_MS = 30
/** A file that ends up in such a folder belongs to a program, even if the agent speaks of it. */
const NEVER = /[/\\](?:node_modules|\.git|__pycache__|site-packages)[/\\]/i
const NAMES = [
  `["'\`]([^"'\`\\n]{1,300}?${ENDING})["'\`]`, // in quotation or code marks
  `\\]\\(<?([^)>\\n]{1,300}?${ENDING})>?\\)`, // the goal of a link
  `([A-Za-z]:[\\\\/][^"'\`<>|*?:\\n]{1,300}?${ENDING})`, // a whole path, which may contain spaces
  `([^\\s"'\`<>|*?:;,()[\\]{}=]{1,300}${ENDING})`, // a single word
].map(pattern => new RegExp(pattern, 'gi'))
const GOES_TO = new RegExp('(?:^|[\\s;&|(])(?:cd|chdir|pushd|set-location|sl)\\s+(?:/d\\s+|-(?:literal)?path\\s+)?'
  + '(?:"([^"\\n]+)"|\'([^\'\\n]+)\'|([^\\s;&|)]+))', 'gi')

/** @param text - words of the agent, a command or an output. @returns the names of files in it that a person would open. */
export function namesIn(text: string): readonly string[] {
  const part = text.length <= MOST_TEXT ? text : `${text.slice(0, MOST_TEXT / 2)}\n${text.slice(-MOST_TEXT / 2)}`
  const downloads: string[] = []
  const plain = part.replaceAll('\\\\', '\\').replace(/\bfile:\/{2,3}/gi, ' ').replace(/\b[a-z][\w+.-]+:\/\/[^\s"'`<>)]+/gi, (address) => {
    // A program that loads a page's file often keeps its name.
    downloads.push(basename(address.replace(/[?#].*$/, '')))
    return ' '
  })
  const found = NAMES.flatMap(pattern => [...plain.matchAll(pattern)].map(match => match[1] ?? ''))
  const ending = new RegExp(`${ENDING}$`, 'i')
  return [...new Set([...found, ...downloads.filter(name => ending.test(name))].map(name => name.trim()))].slice(0, MOST_NAMES)
}

/** @param command - what the agent runs. @returns the folders to which it goes. */
export function foldersIn(command: string): readonly string[] {
  return [...command.replaceAll('\\\\', '\\').matchAll(GOES_TO)].map(([, double, single, bare]) => double ?? single ?? bare ?? '')
    .filter(folder => folder !== '' && folder !== '-')
}

/**
 * A folder on another computer. Windows signs in there on its own, so a name that comes from a web page must never lead
 * to one.
 */
const elsewhere = (path: string): boolean => /^[/\\]{2}/.test(path)

/** Finds out where a path leads without going there, because an unpacked archive may contain a link to another computer. */
class Ways {
  private readonly known = new Map<string, Promise<string | undefined>>()

  /**
   * @param path - a complete path.
   * @param links - how many links may still follow.
   * @returns the same place without links; nothing if it is on another computer, or if the links never end.
   */
  real(path: string, links = 16): Promise<string | undefined> {
    // Two links may lead to each other, so each step of the way has an answer of its own.
    const step = `${links} ${path}`
    const known = this.known.get(step)
    if (known !== undefined) return known
    const found = this.follow(path, links)
    this.known.set(step, found)
    return found
  }

  private async follow(path: string, links: number): Promise<string | undefined> {
    if (elsewhere(path) || links === 0) return undefined
    const parent = dirname(path)
    if (parent === path) return path
    const folder = await this.real(parent, links)
    if (folder === undefined) return undefined
    const place = join(folder, basename(path))
    const info = await lstat(place).catch(() => undefined)
    if (info?.isSymbolicLink() !== true) return place
    const goal = await readlink(place).catch(() => undefined)
    // Windows writes a goal on this computer as \\?\C:\… now and then.
    return goal === undefined ? undefined : this.real(resolve(folder, goal.replace(/^\\\\\?\\(?=[a-z]:)/i, '')), links - 1)
  }
}

/** A path as this system writes it, although the agent may have written it for another shell. */
function native(path: string): string {
  const home = path.replace(/^(?:~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|%USERPROFILE%)(?=[/\\]|$)/i, () => homedir())
  return process.platform === 'win32' ? home.replace(/^\/(?:mnt\/)?([a-z])(?=\/|$)/i, (_all, drive: string) => `${drive.toUpperCase()}:`) : home
}

const texts = (value: unknown): string => typeof value === 'string' ? value
  : typeof value === 'object' && value !== null ? Object.values(value).map(texts).join('\n') : ''

async function each<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const open = [...items]
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, open.length) }, async () => {
    for (let item = open.shift(); item !== undefined; item = open.shift()) await work(item)
  }))
}

/** What to look for on the disk, and since when it counts. */
interface Look { readonly names: readonly string[]; readonly folders: readonly string[]; readonly since: number; readonly until?: number }

/** Follows the live events of one conversation. */
export class Programs {
  /** The turn in which the conversation is. */
  turn = 0
  private cwd: string | undefined
  /** When the first program of this turn began. */
  private since: number | undefined
  private folders: readonly string[] = []
  private said = ''
  private readonly calls = new Map<string, {
    readonly runs: boolean
    readonly path: string
    readonly text: string
    readonly since: number
  }>()
  /** Which state of a file is known already, from the log or from the disk. */
  private readonly known = new Map<string, number>()
  private work: Promise<void> = Promise.resolve()

  /**
   * @param cwd - the folder in which the agent begins.
   * @param tell - gets every file that was found, or that the agent has written itself, and whether the log has it.
   */
  constructor(cwd: string | undefined, private readonly tell: (turn: number, files: readonly Found[], logged: boolean) => void) {
    this.cwd = cwd
  }

  /**
   * One more event.
   * @param type - its type.
   * @param time - when it happened.
   * @param raw - its data.
   */
  event(type: string, time: number, raw: unknown): void {
    const step = toolStep(type, raw)
    if (step?.kind === 'call') {
      if (LOOKS.test(step.tool)) return
      const [runs, path, text] = [RUNS.test(step.tool), written(step.tool, step.args), texts(step.args)]
      if (path === '') this.since ??= time
      if (runs) this.folders = [...new Set([...this.folders, ...foldersIn(text)])].slice(-MOST_FOLDERS)
      this.calls.set(step.id, { runs, path, text, since: time })
      return
    }
    if (step?.kind === 'answer') {
      const call = this.calls.get(step.id)
      this.calls.delete(step.id)
      if (call === undefined) return
      if (call.path === '') {
        const names = namesIn(`${call.text}\n${list(step.content).map(part => words(part.text)).join('\n')}`)
        this.look({ names, folders: call.runs ? [this.cwd ?? '', ...foldersIn(call.text)] : [], since: call.since, until: time })
      } else if (!step.failed && this.cwd !== undefined) {
        const path = resolve(this.cwd, words(step.meta.path) || call.path)
        this.known.set(keyOf(path), time)
        this.tell(this.turn, [{ path, time }], true)
      }
      return
    }
    const data = record(raw)
    if (type === 'turn/start') {
      this.turn = turnOf(data)
      this.since = undefined
      this.folders = []
      this.said = ''
      this.calls.clear()
    } else if (type === 'working-directory/change') this.cwd = words(data.cwd) || this.cwd
    else if (type === 'assistant/message') this.said += `\n${list(record(data.message).content).map(part => words(part.text)).join('\n')}`
  }

  /** @param files - what the log has from somewhere else, such as a subagent. It is not found again until it changes. */
  knows(files: readonly Found[]): void {
    for (const { path, time } of files) this.known.set(keyOf(path), time)
  }

  /**
   * Look for what the agent has named in its own words. A program may still have been writing when its call returned.
   * @returns when everything is found.
   */
  settle(): Promise<void> {
    if (this.since !== undefined && this.said.trim() !== '') this.look({ names: namesIn(this.said), folders: [], since: this.since })
    this.said = ''
    return this.work
  }

  private look(look: Look): void {
    const { turn, cwd, folders } = this
    this.work = this.work.then(async () => {
      const found = (await this.search(look, cwd, folders)).toSorted((a, b) => a.time - b.time)
      if (found.length > 0) this.tell(turn, found, false)
    }).catch(() => {})
  }

  private async search(
    { names, folders, since, until }: Look, cwd: string | undefined, visited: readonly string[],
  ): Promise<readonly Found[]> {
    if (cwd === undefined) return []
    const found = new Map<string, Found>()
    const ways = new Ways()
    const check = async (path: string, named: boolean): Promise<void> => {
      const place = await ways.real(path)
      const info = place === undefined ? undefined : await stat(place).catch(() => undefined)
      if (info?.isFile() !== true || NEVER.test(path)) return
      const key = keyOf(path)
      const changed = Math.max(info.mtimeMs, info.birthtimeMs)
      // A file that was only moved keeps its times, except for this one. That is enough if it was named as well. Windows
      // touches this time a little later on its own, which says nothing about a file that is known already.
      const moved = named && changed < since && !this.known.has(key)
      const time = Math.min(Date.now(), moved ? info.ctimeMs : changed)
      if (time < since - SLACK_MS || (!named && time > (until ?? Infinity) + SLACK_MS)) return
      if (time <= (this.known.get(key) ?? 0) + SLACK_MS) return
      this.known.set(key, time)
      found.set(key, { path, time: Math.round(time) })
    }
    const bases = [cwd, ...visited.map(folder => resolve(cwd, native(folder)))]
    await each([...new Set(names.flatMap(name => bases.map(base => resolve(base, native(name)))))], path => check(path, true))
    // What nobody has named lies where the program ran.
    const ending = new RegExp(`${ENDING}$`, 'i')
    await each([...new Set(folders.map(folder => resolve(cwd, native(folder))))], async (folder) => {
      const place = await ways.real(folder)
      const entries = place === undefined ? [] : await readdir(place, { withFileTypes: true }).catch(() => [])
      if (entries.length > MOST_ENTRIES) return
      await each(entries.filter(entry => entry.isFile() && ending.test(entry.name)), entry => check(join(folder, entry.name), false))
    })
    return [...found.values()]
  }
}
