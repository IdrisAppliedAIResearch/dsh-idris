/** Folds the whole log of a conversation into what it has made, so that nothing depends on how much of it a page has loaded. */
import { pluginRecordOf } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { isAbsoluteWorkspacePath, resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import { z } from 'zod'
import { LOOKS, list, record, toolStep, turnOf, words, written } from './log.ts'
import type { MadeFile, MadePicture, MadeView } from './types.ts'

/** The record of what was found on the disk. */
export const MADE = 'plugin:artifacts/made'
/** A conversation that has made more keeps the newest ones. Some versions of DSH send this with every row of the chat list. */
const MOST = 200

const count = z.number().int().nonnegative()
const yes = z.literal(true).optional()
const fileSchema = z.object({ path: z.string(), time: z.number(), turn: count, presented: yes, found: yes })
const viewSchema = z.object({
  files: z.array(fileSchema),
  pictures: z.array(z.object({
    picture: z.looseObject({ attachmentId: z.string(), mediaType: z.string() }), time: z.number(), turn: count,
  })),
})
const stateSchema = z.object({
  cwd: z.string().nullable(), turn: count, calls: z.record(z.string(), z.object({ tool: z.string(), path: z.string() })), view: viewSchema,
})
const madeSchema = z.object({ turn: count, files: z.array(z.object({ path: z.string(), time: z.number() })) })

/** What the fold remembers. The page gets the view only. */
export interface MadeState {
  readonly cwd: string | null
  readonly turn: number
  /** The calls of this turn that have no answer yet. */
  readonly calls: Readonly<Record<string, { readonly tool: string; readonly path: string }>>
  readonly view: MadeView
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  /** Versions of DSH up to 0.2.1-rc.4 want to know the state as well. */
  interface SessionProjectionStateMap {
    artifacts: MadeState
  }
}

/** The page of the open conversation gets this. Newer versions of DSH leave it out of the chat list. */
const wire = {
  summary: false,
  viewSchema: viewSchema as unknown as z.ZodType<MadeView>,
  view: (state: MadeState): MadeView => state.view,
}

/** @param path - a complete path. @returns the same text for the same file, however its path was written. */
export const keyOf = (path: string): string => {
  const plain = path.replaceAll('\\', '/')
  // Windows does not tell large letters from small ones.
  return /^[a-z]:/i.test(plain) ? plain.toLowerCase() : plain
}

/** What has changed last is the last one. */
function withFiles(view: MadeView, files: readonly MadeFile[]): MadeView {
  if (files.length === 0) return view
  const all = new Map(view.files.map(file => [keyOf(file.path), file]))
  for (const file of files) {
    const key = keyOf(file.path)
    const old = all.get(key)
    all.delete(key)
    // A change does not make foreign content one's own.
    all.set(key, { ...file, ...old?.presented === true ? { presented: true } : {}, ...old?.found === true ? { found: true } : {} })
  }
  return { ...view, files: [...all.values()].slice(-MOST) }
}

function withPictures(view: MadeView, pictures: readonly MadePicture[]): MadeView {
  if (pictures.length === 0) return view
  const mine = new Set(pictures.map(({ picture }) => picture.attachmentId))
  return { ...view, pictures: [...view.pictures.filter(({ picture }) => !mine.has(picture.attachmentId)), ...pictures].slice(-MOST) }
}

/** The fold. It never throws over a strange event, because that would close the whole conversation. */
export const artifactsProjection = {
  key: 'artifacts', stateVersion: 1, stateSchema: stateSchema as unknown as z.ZodType<MadeState>,
  init: header => ({ cwd: header.cwd ?? null, turn: 0, calls: {}, view: { files: [], pictures: [] } }),
  apply(state, event) {
    const { time } = event
    // Other plugins own some of these types, and a log may hold types that nobody knows.
    const type: string = event.type
    const at = (path: string): string => resolveWorkspacePath(state.cwd ?? undefined, path)
    const step = toolStep(type, event.data)
    if (step?.kind === 'call') return { ...state, calls: { ...state.calls, [step.id]: { tool: step.tool, path: written(step.tool, step.args) } } }
    if (step?.kind === 'answer') {
      const call = Object.hasOwn(state.calls, step.id) ? state.calls[step.id] : undefined
      if (call === undefined) return state
      const calls = Object.fromEntries(Object.entries(state.calls).filter(([id]) => id !== step.id))
      if (step.failed) return { ...state, calls }
      // The tool has written down where the file really is.
      const target = words(step.meta.path)
      const files = call.path.trim() === '' ? [] : [{ path: isAbsoluteWorkspacePath(target) ? target : at(call.path), time, turn: state.turn }]
      const pictures = LOOKS.test(call.tool) ? [] : list(step.content).flatMap(({ type: kind, attachment }) => {
        const picture = record(attachment)
        const usable = kind === 'image' && words(picture.attachmentId) !== '' && words(picture.mediaType).startsWith('image/')
        return usable ? [{ picture: picture as object as MadePicture['picture'], time, turn: state.turn }] : []
      })
      return { ...state, calls, view: withPictures(withFiles(state.view, files), pictures) }
    }
    const data = record(event.data)
    switch (type) {
      case 'turn/start': return { ...state, turn: turnOf(data), calls: {} }
      case 'turn/end': return Object.keys(state.calls).length === 0 ? state : { ...state, calls: {} }
      case 'working-directory/change': return words(data.cwd) === '' ? state : { ...state, cwd: words(data.cwd) }
      case 'deliverables/presented': {
        const paths = list(data.files).map(({ path }) => words(path)).filter(path => path !== '')
        // What the agent names first is what it is about, so that one counts as the newest.
        const files = paths.toReversed().map(path => ({ path: at(path), time, turn: state.turn, presented: true as const }))
        return { ...state, view: withFiles(state.view, files) }
      }
      default: {
        const found = pluginRecordOf(event)
        if (found?.type !== MADE) return state
        const made = madeSchema.safeParse(found.data)
        if (!made.success) return state
        const { turn, files } = made.data
        return { ...state, view: withFiles(state.view, files.map(file => ({ ...file, turn, found: true as const }))) }
      }
    }
  },
  wire,
} satisfies ProjectionDefinition<'artifacts', MadeState>
