/** What single events of a log say about files. Used by the fold and by the look at the disk. */

type Fields = Readonly<Record<string, unknown>>

/** @param value - anything from a log. @returns its fields, or none. */
export const record = (value: unknown): Fields => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : {}
/** @param value - anything from a log. @returns its entries, or none. */
export const list = (value: unknown): readonly Fields[] => Array.isArray(value) ? value.map(record) : []
/** @param value - anything from a log. @returns the text, or an empty one. */
export const words = (value: unknown): string => typeof value === 'string' ? value : ''

/** @param value - the data of an event that begins a turn. @returns its number, or 0 if it has none. */
export const turnOf = (value: unknown): number => {
  const { turn } = record(value)
  return typeof turn === 'number' && Number.isSafeInteger(turn) && turn > 0 ? turn : 0
}

/** One call of a tool, or its answer, whether the model has called it itself or from code. */
export type ToolStep =
  | { readonly kind: 'call'; readonly id: string; readonly tool: string; readonly args: Fields }
  | { readonly kind: 'answer'; readonly id: string; readonly failed: boolean; readonly content: unknown; readonly meta: Fields }

/**
 * Read a tool's call or answer.
 * @param type - the type of the event.
 * @param raw - its data.
 * @returns the step, or undefined for every other event.
 */
export function toolStep(type: string, raw: unknown): ToolStep | undefined {
  const data = record(raw)
  switch (type) {
    case 'tool/call': return { kind: 'call', id: words(data.callId), tool: words(data.name), args: parsed(data.arguments) }
    case 'tool/ptc-dispatch-start': return { kind: 'call', id: words(data.subCallId), tool: words(data.name), args: record(data.arguments) }
    case 'tool/result': {
      const message = record(data.message)
      return { kind: 'answer', id: words(record(message.source).callId), failed: message.isError === true, content: message.content, meta: record(data.meta) }
    }
    case 'tool/ptc-dispatch': return { kind: 'answer', id: words(data.subCallId), failed: data.isError === true, content: data.content, meta: record(data.meta) }
    default: return undefined
  }
}

function parsed(value: unknown): Fields {
  try {
    return typeof value === 'string' ? record(JSON.parse(value)) : record(value)
  } catch (_incomplete) {
    return {}
  }
}

/**
 * The file that a call writes, as in DSH's own list of changed files.
 * @param tool - its name.
 * @param args - what the model has asked for.
 * @returns the path as the model wrote it, or an empty text.
 */
export function written(tool: string, args: Fields): string {
  if (tool === 'write' || tool === 'edit') return words(args.file_path)
  return tool === 'str_replace_editor' && args.command !== 'view' ? words(args.path) : ''
}

/** Tools that look at something. Their pictures are what the agent has seen, not what it has made. */
export const LOOKS = /^(?:browser_|read|view|fetch|web_|screenshot|research_|career_|grep|glob|find|list|search)/
/** Tools that run a program, which may make files without saying so in the log. */
export const RUNS = /^(?:bash|pwsh|powershell|shell|terminal|run_code|python|exec)/
