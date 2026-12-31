/** What stands in the head of DSH's own tab for files: a way to share the file, and the list of everything else. */
import type { ReactNode } from 'react'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { pathPartsOf } from '@deepseek-ai/dsh-util-workspace-path'
import { byFinger } from '../device.ts'
import type {} from '../locales.ts'
import { idOf } from '../model/collection.ts'
import { ArtifactList, type ListInjected } from './ArtifactList.tsx'
import { ShareButton } from './ShareButton.tsx'

/** What the head gets from the plugin. */
export interface FileHeadInjected extends ListInjected {
  /** Read a whole file from the PC. */
  readonly read?: (path: string, signal: AbortSignal) => Promise<readonly BlobPart[]>
}

/** Props of {@link FileHead}: the file, or in the browser's tab its kind. */
export type FileHeadProps = InjectFace<FileHeadInjected> & PropsLocale<'artifacts'> & {
  readonly absolutePath?: string
  readonly kind?: string
}

const OFFICE = 'application/vnd.openxmlformats-officedocument'
/** The types that a phone wants to know before it offers its apps. */
const TYPES: Readonly<Record<string, string>> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  html: 'text/html', htm: 'text/html', md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', json: 'application/json', zip: 'application/zip',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', mp4: 'video/mp4', mov: 'video/quicktime', epub: 'application/epub+zip',
  docx: `${OFFICE}.wordprocessingml.document`, xlsx: `${OFFICE}.spreadsheetml.sheet`, pptx: `${OFFICE}.presentationml.presentation`,
}

/**
 * Render the head's buttons.
 * @param props - the file, the list and the words.
 * @returns the buttons.
 */
export function FileHead({ absolutePath, kind, read, ...list }: FileHeadProps): ReactNode {
  const share = absolutePath === undefined || read === undefined ? undefined : async (signal: AbortSignal): Promise<File> => {
    const { name } = pathPartsOf(absolutePath)
    const type = TYPES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream'
    return new File([...await read(absolutePath, signal)], name, { type })
  }
  return (
    <>
      {share !== undefined && byFinger() && <ShareButton key={absolutePath} load={share} t={list.t} />}
      <ArtifactList {...list} current={kind ?? (absolutePath === undefined ? undefined : idOf(absolutePath))} />
    </>
  )
}
