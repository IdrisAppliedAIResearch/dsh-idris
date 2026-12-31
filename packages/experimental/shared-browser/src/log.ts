/** The calls and answers of the browser tools, as they stand in the log of a conversation. Used on both sides. */

/** The browser tools. Each has a row of its own in the chat. */
export const BROWSER_TOOLS = [
  'browser_open', 'browser_act', 'browser_snapshot', 'browser_find', 'browser_extract', 'browser_view', 'browser_status', 'browser_wait',
  // Before there was `browser_view`; old conversations still have it.
  'browser_screenshot',
] as const

/** Fields that were read. What the log holds may be older than this code, so nothing in it is certain. */
export type Fields = Record<string, unknown>

/** Results that are no failure although they are not "ok". */
export const FINE: ReadonlySet<string> = new Set(['ok', 'nobody-came', 'page-asks', 'closed'])
/** The long part of an answer. The engine writes everything that a row needs before it. */
export const LONG_PART = /,"(?:snapshot|data)":/

/**
 * Read JSON whose end or middle is missing, up to the long part.
 * A page cannot fake that mark: in its words every quotation mark is escaped.
 */
function readBeginning(text: string): Fields {
  const mark = LONG_PART.exec(text)
  if (mark === null) return {}
  try {
    return JSON.parse(`${text.slice(0, mark.index)}}`) as Fields
  } catch (_noAnswer) {
    return {}
  }
}

/**
 * Read a JSON object.
 * @param text - arguments, which arrive piece by piece, or a result, of which DSH takes out the middle when it is very long.
 * @returns its fields, as far as they can be read.
 */
export function readFields(text: string): Fields {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null ? value as Fields : {}
  } catch (_incomplete) {
    return readBeginning(text)
  }
}

/** @param value - something that was read. @returns it as one line of text. */
export const words = (value: unknown): string => typeof value === 'string' ? value.replaceAll(/\s+/g, ' ').trim() : ''

/**
 * The website that a tool has answered with.
 * @param result - what the tool has answered.
 * @returns its address, or nothing when something went wrong or when it is no website.
 */
export function websiteOf(result: string): string | undefined {
  const { status, url } = readFields(result)
  return typeof url === 'string' && /^https?:\/\/[^\s/?#]/i.test(url) && (status === undefined || FINE.has(words(status))) ? url : undefined
}
