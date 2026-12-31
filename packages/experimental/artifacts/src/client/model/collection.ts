/** What one conversation has made and what of it still exists, for the button and the list. No DOM here. */
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { pathPartsOf } from '@deepseek-ai/dsh-util-workspace-path'
import { isResult } from '../../kinds.ts'
import type { MadePicture, MadeView } from '../../types.ts'

/** A file or a picture that the conversation has made. */
export interface Artifact {
  /** The same file has the same id, however its path was written. */
  readonly id: string
  readonly name: string
  /** When it was made or changed last. */
  readonly time: number
  readonly turn: number
  /** A picture that a tool has returned is no file and has none. */
  readonly path?: string
  readonly picture?: MadePicture['picture']
  /**
   * A web page that a program or a subagent has made. DSH lets the scripts in it run, and they may come from anywhere,
   * so it opens only when the person wants it.
   */
  readonly foreignPage?: true
}

/** What there is to show, the newest first. */
export interface Artifacts {
  /** What a person would open. */
  readonly results: readonly Artifact[]
  /** Helper files: source code, settings, and what lies in hidden or temporary folders. */
  readonly others: readonly Artifact[]
}

/** How many files are asked for at the same time. */
const AT_ONCE = 6
const NOTHING: MadeView = { files: [], pictures: [] }
const WEB_PAGE = /\.html?$/i

/** @param path - where a file is. @returns the same text for the same file. */
export function idOf(path: string): string {
  const plain = path.replaceAll('\\', '/')
  // Windows does not tell large letters from small ones.
  return /^[a-z]:/i.test(plain) ? plain.toLowerCase() : plain
}

/** @param attachment - the name of a picture in DSH's own store. @returns its id here. */
export const pictureId = (attachment: string): string => `picture:${attachment}`

/** Marks that turn the direction of the text around, and what cannot be seen at all. With them, a name could look like another one. */
const UNSEEN = /[\p{Cc}\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/gu
const shownName = (name: string): string => name.replace(UNSEEN, '')

/** Keeps the list in step with what the host tells and with the files on the PC. */
export class Collection {
  /** What exists, as far as it is known. */
  readonly state: ObservableSnapshot<Artifacts>
  private readonly store = createSnapshotStore<Artifacts>({ results: [], others: [] })
  private view: MadeView | undefined
  private folder: string | undefined
  private made: readonly (Artifact & { readonly result: boolean })[] = []
  /** For each file the change that was looked at last, and whether it was there then. */
  private readonly facts = new Map<string, { readonly time: number; readonly there: boolean }>()
  private running: Promise<void> | undefined
  private again = false

  /**
   * @param read - what the host tells right now; nothing before it has.
   * @param cwd - the folder that the agent works in.
   * @param exists - asks the PC for one file.
   */
  constructor(
    private readonly read: () => MadeView | undefined, private readonly cwd: () => string | undefined,
    private readonly exists: (path: string) => Promise<boolean>,
  ) {
    this.state = this.store
  }

  /** The host has told what there is, even if it is nothing. */
  get told(): boolean { return this.read() !== undefined }

  /** @param test - what is looked for. @returns the newest one like that, also when it is gone by now. */
  find(test: (artifact: Artifact) => boolean): Artifact | undefined { return this.all().find(test) }

  /**
   * Look at what is new.
   * @param again - ask for every file once more, because some may be gone by now.
   * @returns when the list is right.
   */
  look(again = false): Promise<void> {
    if (again) this.facts.clear()
    this.again = true
    return this.running ??= this.check().finally(() => { this.running = undefined })
  }

  private async check(): Promise<void> {
    while (this.again) {
      this.again = false
      const open = this.all().filter(({ id, path, time }) => path !== undefined && this.facts.get(id)?.time !== time)
      const next = async (): Promise<void> => {
        for (let one = open.pop(); one !== undefined; one = open.pop()) {
          const there = await this.exists(one.path ?? '')
          this.facts.set(one.id, { time: one.time, there })
        }
      }
      await Promise.all(Array.from({ length: AT_ONCE }, next))
      this.publish()
    }
  }

  private all(): typeof this.made {
    const view = this.read() ?? NOTHING
    const cwd = this.cwd()
    if (view === this.view && cwd === this.folder) return this.made
    this.view = view
    this.folder = cwd
    const files = view.files.map(({ path, time, turn, presented, found }) => ({
      id: idOf(path), name: shownName(pathPartsOf(path).name), path, time, turn, result: presented === true || isResult(path, cwd),
      ...found === true && WEB_PAGE.test(path) ? { foreignPage: true as const } : {},
    }))
    const pictures = view.pictures.map(({ picture, time, turn }) =>
      ({ id: pictureId(picture.attachmentId), name: shownName(picture.name ?? ''), picture, time, turn, result: true }))
    // The newest first. Files of the same moment stay as the host has them, the last one first.
    return this.made = [...files, ...pictures].reverse().sort((a, b) => b.time - a.time)
  }

  private publish(): void {
    const there = this.all().filter(({ id, path }) => path === undefined || this.facts.get(id)?.there === true)
    const next = { results: there.filter(one => one.result), others: there.filter(one => !one.result) }
    const old = this.store.getSnapshot()
    const same = (a: readonly Artifact[], b: readonly Artifact[]): boolean => a.length === b.length && a.every((one, i) => one === b[i])
    if (!same(next.results, old.results) || !same(next.others, old.others)) this.store.set(next)
  }
}
