/** Hands files between the two devices over the bridge's own connection. */

import { createReadStream, createWriteStream, existsSync, openAsBlob } from 'node:fs';
import { mkdir, open, readdir, realpath, rename, rm, rmdir, stat } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { RequestError } from './errors.ts';
import type { Attachment } from './router.ts';

const MAX_FILES = 500;
export const MAX_TRANSFER_BYTES = 200 * 1024 * 1024;
/** What an answer may hand over by naming it. Anything bigger is fetched on purpose. */
export const MAX_HANDOVER_FILES = 20;
export const MAX_HANDOVER_BYTES = 25 * 1024 * 1024;
/** Never copied just because an answer names them. */
export const PRIVATE = /^(\.env.*|id_[a-z0-9]+|\.npmrc|\.netrc|credentials.*|.*\.(pem|key|pfx|p12|kdbx|token))$/i;
/** Rebuildable folders that would swamp a transfer. */
const SKIPPED = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.pytest_cache']);

export interface FileEntry {
  readonly path: string;
  /** Path inside the transferred folder, with forward slashes. */
  readonly name: string;
  readonly size: number;
}

/** Everything one path stands for: the file itself, or a folder's contents. */
export async function listFiles(path: string, limited = true): Promise<FileEntry[]> {
  const root = resolve(path);
  const info = await stat(root).catch(() => { throw new RequestError(404, `not found: ${root}`); });
  const label = basename(root);
  if (label === '') throw new RequestError(400, 'name a file or folder, not a whole drive');
  const entries: FileEntry[] = [];
  let total = 0;
  const add = (file: string, name: string, size: number): void => {
    total += size;
    entries.push({ path: file, name, size });
    if (!limited) return;
    if (entries.length > MAX_FILES) throw new RequestError(413, `${root} holds more than ${MAX_FILES} files; pick what is needed`);
    if (total > MAX_TRANSFER_BYTES) throw new RequestError(413, `${root} is larger than ${MAX_TRANSFER_BYTES / 1024 / 1024} MB; pick what is needed`);
  };
  const walk = async (folder: string, name: string): Promise<void> => {
    for (const item of await readdir(folder, { withFileTypes: true })) {
      const child = join(folder, item.name);
      // Links could lead anywhere, so only real files and folders travel.
      if (item.isDirectory()) {
        if (!SKIPPED.has(item.name) && !item.name.startsWith('pytest-cache-files-')) await walk(child, `${name}/${item.name}`);
      } else if (item.isFile()) add(child, `${name}/${item.name}`, (await stat(child)).size);
    }
  };
  if (info.isDirectory()) await walk(root, label);
  else if (info.isFile()) add(root, label, info.size);
  else throw new RequestError(400, `not a file or folder: ${root}`);
  return entries;
}

const IMAGES: ReadonlyArray<readonly [string, RegExp]> = [
  ['image/png', /^\x89PNG\r\n/], ['image/jpeg', /^\xff\xd8\xff/], ['image/gif', /^GIF8/], ['image/webp', /^RIFF[^]{4}WEBP/],
];

/** What a file is, judged by its content: a name can lie, and nothing here may ever run as a page. */
export async function inspectFile(path: string): Promise<Pick<Attachment, 'type' | 'opens' | 'width' | 'height'> & { mime: string }> {
  const file = await open(path, 'r');
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(4096), 0, 4096, 0);
    const start = buffer.toString('latin1', 0, bytesRead);
    const image = IMAGES.find(([, signature]) => signature.test(start))?.[0];
    if (image !== undefined) {
      const head = await file.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
      return { type: 'image', mime: image, ...pictureSize(head.buffer.subarray(0, head.bytesRead)) };
    }
    if (start.startsWith('%PDF-')) return { type: 'pdf', mime: 'application/pdf' };
    const utf16 = start.startsWith('\xff\xfe'); // what PowerShell writes
    if (!utf16 && start.includes('\0')) return { type: 'other', mime: 'application/octet-stream' };
    const entry = utf16 ? undefined : /^(?:\xef\xbb\xbf)?BEGIN:(VCALENDAR|VCARD)\r?\n/i.exec(start)?.[1]?.toUpperCase();
    if (entry === 'VCALENDAR') return { type: 'text', opens: 'calendar', mime: 'text/calendar; charset=utf-8' };
    if (entry === 'VCARD') return { type: 'text', opens: 'contact', mime: 'text/vcard; charset=utf-8' };
    return { type: /\.(md|markdown)$/i.test(path) ? 'markdown' : 'text', mime: `text/plain; charset=${utf16 ? 'utf-16le' : 'utf-8'}` };
  } finally {
    await file.close();
  }
}

/** What the app needs to know of a file to show it. */
export async function describeFile(path: string, name: string): Promise<Attachment> {
  const [{ size }, { mime: _mime, ...kind }] = await Promise.all([stat(path), inspectFile(path)]);
  return { name, size, ...kind };
}

/** Where a JPEG says how large it is, after color profiles and the like. */
const HEAD_BYTES = 256 * 1024;

/** Pixels from the head of a PNG, GIF, WebP or JPEG. Only a hint, so anything unusual simply has none. */
export function pictureSize(data: Buffer): { width: number; height: number } | undefined {
  const at = (offset: number, text: string): boolean => data.toString('latin1', offset, offset + text.length) === text;
  const [width = 0, height = 0] = data.length < 30 ? []
    : at(12, 'IHDR') ? [data.readUInt32BE(16), data.readUInt32BE(20)]
    : at(0, 'GIF8') ? [data.readUInt16LE(6), data.readUInt16LE(8)]
    : at(8, 'WEBPVP8X') ? [data.readUIntLE(24, 3) + 1, data.readUIntLE(27, 3) + 1]
    : at(8, 'WEBPVP8L') ? [(data.readUInt32LE(21) & 0x3fff) + 1, ((data.readUInt32LE(21) >>> 14) & 0x3fff) + 1]
    : at(8, 'WEBPVP8 ') ? [data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff]
    : at(0, '\xff\xd8') ? jpegSize(data) : [];
  return isPixels(width) && isPixels(height) ? { width, height } : undefined;
}

export const isPixels = (value: unknown): value is number => Number.isInteger(value) && Number(value) > 0 && Number(value) <= 100_000;

function jpegSize(data: Buffer): number[] {
  for (let offset = 2; offset + 9 < data.length && data[offset] === 0xff; offset += 2 + data.readUInt16BE(offset + 2)) {
    const marker = data[offset + 1]!;
    // A camera's notes may say that the picture is to be turned.
    if (data.toString('latin1', offset + 4, offset + 8) === 'Exif') return [];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return [data.readUInt16BE(offset + 7), data.readUInt16BE(offset + 5)];
  }
  return [];
}

/** Copy files and folders into one new folder, exactly as they are now, or leave nothing behind. */
export async function keepCopies(sources: readonly string[], folder: string): Promise<{ sources: string[]; items: Attachment[] }> {
  const files = (await Promise.all(sources.map(source => listFiles(source)))).flat();
  const twice = files.find((file, index) => files.findIndex(other => other.name.toLowerCase() === file.name.toLowerCase()) !== index);
  if (twice !== undefined) throw new RequestError(400, `two of the files are called ${twice.name}; send them separately or in differently named folders`);
  try {
    const items: Attachment[] = [];
    for (const { path, name } of files) {
      const copy = inside(folder, name);
      await mkdir(dirname(copy), { recursive: true });
      // Not copyFile: Windows locks the source meanwhile, and the agent may be writing to it right now.
      await pipeline(createReadStream(path), createWriteStream(copy));
      items.push(await describeFile(copy, name));
    }
    return { sources: [...new Set(files.map(file => join(folder, file.name.split('/')[0]!)))], items };
  } catch (error: unknown) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

const flat = (value: string): string => value.replaceAll('\\', '/').toLowerCase();

/** Full Windows paths in a text: inside <>, () or backticks, where they may hold spaces, or on their own. */
export function pathsIn(text: string): string[] {
  const path = String.raw`[A-Za-z]:[\\/]`;
  const pattern = new RegExp(`<(${path}[^<>\\n]+)>|\`(${path}[^\`\\n]+)\`|\\((${path}[^()\\n]+)\\)|(?<!\\w)(${path}[^\\s<>"'\`|*?()[\\]]+)`, 'g');
  return [...new Set([...text.matchAll(pattern)].map(match => match.slice(1).find(Boolean)!.replace(/[.,;:]+$/, '')))];
}

/** The files an answer hands over by naming them. Of several with the same name, those whose path it gives. */
export function namedIn(text: string, files: readonly FileEntry[]): FileEntry[] {
  const said = flat(text);
  const groups = new Map<string, FileEntry[]>();
  for (const file of files) {
    const name = flat(basename(file.path));
    // The whole name: "report.md", but not "old-report.md" or "report.md5".
    const pattern = new RegExp(`(?<![\\w.-])${name.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-]|\\.\\w)`);
    if (!PRIVATE.test(name) && pattern.test(said)) groups.set(name, [...groups.get(name) ?? [], file]);
  }
  let total = 0;
  return [...groups.values()].flatMap(group => {
    const exact = group.filter(file => said.includes(flat(file.path)));
    return exact.length > 0 ? exact : group.slice(0, 1);
  }).filter(file => {
    if (total + file.size > MAX_HANDOVER_BYTES) return false;
    total += file.size;
    return true;
  }).slice(0, MAX_HANDOVER_FILES);
}

/** A document's name as the person's phone gives it, in a form that Windows accepts. */
export function safeName(name: string): string {
  const { name: stem, ext } = parse((name.split(/[\\/]/).at(-1) ?? '').replaceAll(/[<>:"|?*\0-\x1f]/g, '_').replace(/[. ]+$/, '').trimStart());
  const short = `${stem.slice(0, 100).trimEnd()}${ext.slice(0, 20)}`;
  return short === '' ? 'file' : /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem) ? `_${short}` : short;
}

export const isBelow = (path: string, folder: string): boolean => path.toLowerCase().startsWith(`${folder.toLowerCase()}${sep}`);

/** The git repositories at or below a folder that these files belong to. */
export function repositoriesOf(files: Iterable<string>, top: string): string[] {
  const looked = new Set<string>();
  const found: string[] = [];
  for (const file of files) {
    for (let folder = dirname(file); folder.toLowerCase() === top.toLowerCase() || isBelow(folder, top); folder = dirname(folder)) {
      if (looked.has(folder.toLowerCase())) break;
      looked.add(folder.toLowerCase());
      if (!existsSync(join(folder, '.git'))) continue;
      found.push(folder);
      break;
    }
  }
  return found;
}

/** Resolve a transferred name inside a folder, refusing anything that would leave it. */
export function inside(folder: string, name: string): string {
  const target = resolve(folder, name);
  if (name === '' || name.includes(':') || isAbsolute(name) || !target.startsWith(`${resolve(folder)}${sep}`)) throw new RequestError(400, `unsafe file name: ${name}`);
  return target;
}

/** Store a stream as one complete file, or leave nothing behind. */
export async function storeFile(source: IncomingMessage | AsyncIterable<Uint8Array>, target: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const partial = `${target}.${process.pid}.partial`;
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > MAX_TRANSFER_BYTES) done(new RequestError(413, 'the file is too large'));
      else done(null, chunk);
    },
  });
  try {
    await pipeline(source, limit, createWriteStream(partial));
    await rename(partial, target);
  } catch (error: unknown) {
    await rm(partial, { force: true });
    throw error;
  }
}

export const readFileStream = createReadStream;
export const fileBlob = openAsBlob;

/** Remove a chat's folder, and its parent once no chat uses it. */
export async function removeFolder(folder: string): Promise<void> {
  // A program the agent started may need a moment to let go of its files.
  await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  await rmdir(dirname(folder)).catch(() => undefined);
}

/** The writable area of a harness session, as its sandbox policy defines it. */
export interface WritePolicy {
  readonly mode: string;
  readonly workspaceRoot: string;
  readonly additionalWritableRoots?: readonly string[];
}

/** The nearest existing ancestor, with links resolved, so a link cannot smuggle a write outside. */
async function physical(path: string): Promise<string> {
  let current = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(await realpath(current), ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      missing.push(basename(current));
      current = parent;
    }
  }
}

/** Apply the session's own file policy to a destination, as the harness file tools do. */
export async function requireWritable(target: string, policy: WritePolicy | undefined): Promise<void> {
  if (policy === undefined || policy.mode === 'danger-full-access') return;
  if (policy.mode !== 'workspace-write') throw new Error(`this session's file policy is ${policy.mode}, so nothing can be saved here`);
  const path = await physical(target);
  for (const root of [policy.workspaceRoot, ...policy.additionalWritableRoots ?? []]) {
    const inner = relative(await physical(root), path);
    if (inner !== '' && !inner.startsWith('..') && !isAbsolute(inner)) return;
  }
  throw new Error(`${target} is outside this session's workspace, ${policy.workspaceRoot}`);
}
