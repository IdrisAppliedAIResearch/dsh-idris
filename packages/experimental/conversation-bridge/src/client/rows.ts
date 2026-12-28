/** What a bridge tool call says in one line, and what it holds when opened. No DOM here. */

export type RowState = 'preparing' | 'running' | 'ok' | 'error' | 'stopped'

export interface BridgeRowModel {
  readonly title: string
  readonly summary: string
  /** Full text behind the row, or nothing when the line already says it all. */
  readonly body: string
  readonly icon: 'laptop' | 'person'
}

type Arguments = Record<string, unknown>

const TITLES: Record<string, Record<RowState, string>> = {
  laptop_send: titles('Asking the laptop', 'Asked the laptop', 'Could not reach the laptop'),
  laptop_wait: titles('Waiting for the laptop', 'Laptop', 'Stopped waiting'),
  laptop_status: titles('Checking the laptop', 'Laptop', 'Could not check the laptop'),
  laptop_fetch: titles('Copying from the laptop', 'Copied from the laptop', 'Could not copy from the laptop'),
  laptop_interrupt: titles('Stopping the laptop', 'Stopped the laptop', 'Could not stop the laptop'),
  message_human: titles('Messaging you', 'Message to you', 'Message not sent'),
}
const SENT: Record<string, string> = { steer: 'Corrected the laptop', queue: 'Queued for the laptop' }

export const BRIDGE_TOOLS: readonly string[] = Object.keys(TITLES)

function titles(running: string, ok: string, error: string): Record<RowState, string> {
  return { preparing: running, running, ok, error, stopped: ok }
}

function parse(text: string): Arguments {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null ? value as Arguments : {}
  } catch {
    return {} // Arguments arrive piece by piece while the model still writes them.
  }
}

const text = (value: unknown): string => typeof value === 'string' ? value : ''

/** The first line that says something, without Markdown marks. */
export function headline(value: string): string {
  const line = value.split('\n').map(item => item.trim()).find(item => /[\p{L}\p{N}]/u.test(item)) ?? ''
  return line.replace(/^(?:#+|[-*>]|\d+\.)\s+/, '').replaceAll(/\*\*|`/g, '')
}

export function bridgeRow(tool: string, state: RowState, argsRaw: string, result: string): BridgeRowModel {
  const args = parse(argsRaw)
  const title = TITLES[tool]?.[state] ?? tool
  const message = text(args.message)
  const icon = tool === 'message_human' ? 'person' : 'laptop'
  if (state === 'error') return { title, summary: headline(result), body: result, icon }
  if (state === 'stopped') return { title: TITLES[tool]?.running ?? tool, summary: 'Stopped', body: message, icon }
  switch (tool) {
    case 'laptop_send': {
      const files = Array.isArray(args.files) ? args.files.map(text).filter(Boolean) : []
      const body = [message, files.length === 0 ? '' : `Files:\n${files.join('\n')}`].filter(Boolean).join('\n\n')
      if (parse(result).accepted === false) return { title: 'Laptop is busy', summary: 'Not sent', body, icon }
      return { title: state === 'ok' ? SENT[text(args.mode)] ?? title : title, summary: headline(message), body, icon }
    }
    case 'laptop_wait': {
      // "[Laptop task finished (100s, 6 steps)]" and then the answer.
      const report = /^\[Laptop task ([^(\]]+?)(?: \(([^\]]*)\))?\]\n([^]*)$/.exec(result)
      if (report === null) return { title, summary: headline(result), body: result, icon }
      const [, outcome = '', detail = '', answer = ''] = report
      return { title: `Laptop ${outcome}`, summary: headline(answer.replaceAll(/^#.*$/gm, '')) || headline(answer) || detail, body: result, icon }
    }
    case 'laptop_status':
      return { title, summary: headline(result.replace(/^Laptop: /, '')), body: result, icon }
    case 'laptop_fetch':
      return { title, summary: text(args.path), body: result, icon }
    case 'message_human':
      return { title, summary: headline(message), body: message, icon }
    default:
      return { title, summary: headline(result), body: result, icon }
  }
}
