/** A picture that a tool has returned and that is no file on the PC, in a tab like DSH's own for files. */
import { useEffect, useState, type ReactNode } from 'react'
import { FileTypeIcon, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { MadePicture } from '../../types.ts'
import { byFinger } from '../device.ts'
import type {} from '../locales.ts'
import type { Artifacts } from '../model/collection.ts'
import { ArtifactList, type ListInjected } from './ArtifactList.tsx'
import { ShareButton } from './ShareButton.tsx'
import css from './Artifacts.module.css'

/** What the tab gets from the plugin. */
export interface PictureInjected extends ListInjected {
  /** @param address - the tab's address. @returns the id of the picture. */
  readonly pictureOf: (address: string) => string
  /** @param picture - as the host tells it. @returns a URL of the picture itself. */
  readonly load: (picture: MadePicture['picture']) => Promise<string>
}

/** Props of {@link PictureTab}. */
export type PictureTabProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsLocale<'artifacts'> & InjectFace<PictureInjected>

/**
 * Render the picture.
 * @param props - the tab, and the way to the picture.
 * @returns its name, the list, and the picture.
 */
export function PictureTab({ useTabInfo, pictureOf, load, ...list }: PictureTabProps): ReactNode {
  const { useArtifacts, t } = list
  const { tab } = useTabInfo()
  const id = pictureOf(tab.contentId)
  const artifact = useArtifacts(({ results }) => results.find(one => one.id === id))
  const picture = artifact?.picture
  const [url, setUrl] = useState<string>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (picture === undefined) return undefined
    let over = false
    load(picture).then((loaded) => { if (!over) setUrl(loaded) }, () => { if (!over) setFailed(true) })
    return () => { over = true }
  }, [load, picture])
  const name = artifact?.name || t('picture')
  const share = async (signal: AbortSignal): Promise<File> => {
    const blob = await (await fetch(url ?? '', { signal })).blob()
    return new File([blob], /\.\w+$/.test(name) ? name : `${name}.${blob.type.replace(/^image\/|\+xml$/g, '')}`, { type: blob.type })
  }
  return (
    <div className={css.picture}>
      <div className={css.head}>
        <span className={css.title}>{name}</span>
        {url !== undefined && byFinger() && <ShareButton load={share} t={t} />}
        <ArtifactList {...list} current={id} />
      </div>
      <div className={css.stage}>
        {url !== undefined ? <img src={url} alt={name} />
          : failed ? <p role="alert">{t('pictureFailed')}</p> : <StateDot state="ongoing" size={28} />}
      </div>
    </div>
  )
}

/** What the tab's name gets from the plugin. */
export interface TitleInjected {
  readonly pictureOf: (address: string) => string
  readonly hooks: { readonly artifacts: HostObservable<Artifacts> }
}

/** Props of {@link PictureTitle}. */
export type PictureTitleProps = PropsRuntime<'sidebar.right.pane.tab.title'> & InjectFace<TitleInjected>

/**
 * Render the tab's name, as DSH does it for files.
 * @param props - the tab and what the conversation has made.
 * @returns a symbol and the name.
 */
export function PictureTitle({ useTabInfo, useArtifacts, pictureOf }: PictureTitleProps): ReactNode {
  const { tab } = useTabInfo()
  const name = useArtifacts(({ results }) => results.find(one => one.id === pictureOf(tab.contentId))?.name)
  return <><FileTypeIcon kind="image" size={16} className={css.titleIcon} />{name || tab.title}</>
}
