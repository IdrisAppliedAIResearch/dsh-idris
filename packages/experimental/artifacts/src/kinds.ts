/** Which files a person opens, and which only a program needs. Used on both sides. */

/** Documents, pictures, web pages, tables, sound, films, and what goes into other programs of a person. */
const OPENED = ['pdf', 'docx?', 'odt', 'rtf', 'epub', 'txt', 'md', 'markdown', 'html?', 'pptx?', 'odp', 'xlsx?', 'ods', 'csv', 'tsv',
  'png', 'jpe?g', 'gif', 'webp', 'avif', 'svg', 'bmp', 'tiff?', 'heic', 'mp4', 'mov', 'webm', 'mkv', 'avi',
  'mp3', 'm4a', 'wav', 'ogg', 'oga', 'opus', 'flac', 'aac', 'zip', 'ics', 'vcf', 'srt', 'eml', 'stl'].join('|')
/** The ending of such a file, for use in longer patterns. */
export const ENDING = `\\.(?:${OPENED})(?![\\w-])`
const RESULT = new RegExp(`\\.(?:${OPENED})$`, 'i')
/** Where programs put what nobody is meant to see. */
const HIDDEN = /(?:^|[/\\])(?:\.[^/\\.][^/\\]*|te?mp|cache|node_modules|scratch(?:pad)?|__pycache__)[/\\]/i

/**
 * Whether a person would open this file.
 * @param path - where it is.
 * @param cwd - the folder that the agent works in. That it may be a hidden or temporary one itself does not matter.
 * @returns true for a result, false for a helper file.
 */
export function isResult(path: string, cwd: string | undefined): boolean {
  const [file, root] = [path, cwd ?? ''].map(text => text.replaceAll('\\', '/').replace(/\/$/, '')) as [string, string]
  const inside = root !== '' && file.toLowerCase().startsWith(`${root.toLowerCase()}/`) ? file.slice(root.length) : file
  return RESULT.test(file) && !HIDDEN.test(inside)
}
