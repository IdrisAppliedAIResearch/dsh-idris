/** Hands a file to the phone: to save it, to send it, to open it in an app. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { IconShareOutlineRegular, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '../locales.ts'
import css from './Artifacts.module.css'

/** Props of {@link ShareButton}. */
export type ShareButtonProps = PropsLocale<'artifacts'> & {
  /** Read the whole file. */
  readonly load: (signal: AbortSignal) => Promise<File>
}

/** Older browsers have neither of them. */
type Sharing = Partial<Pick<Navigator, 'canShare' | 'share'>>

const LINK_MS = 60_000

/**
 * Render the button.
 * @param props - the way to the file, and the words.
 * @returns the button.
 */
export function ShareButton({ load, t }: ShareButtonProps): ReactNode {
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle')
  /** Read already, but the phone wanted another touch. */
  const waiting = useRef<File>()
  const off = useRef<AbortController>()
  useEffect(() => () => { off.current?.abort() }, [])
  const share = async (): Promise<void> => {
    off.current?.abort()
    const { signal } = off.current = new AbortController()
    let file = waiting.current
    waiting.current = undefined
    try {
      if (file === undefined) {
        setState('loading')
        file = await load(signal)
      }
      if (signal.aborted) return
      await hand(file)
      setState('idle')
    } catch (error) {
      if (signal.aborted) return
      const { name } = error as Error
      // The phone allows this only right after a touch. Reading a large file takes longer, so the next touch does it.
      if (name === 'NotAllowedError') waiting.current = file
      setState(name === 'NotAllowedError' ? 'ready' : name === 'AbortError' ? 'idle' : 'failed')
    }
  }
  const label = t(state === 'ready' ? 'shareAgain' : state === 'failed' ? 'shareFailed' : 'share')
  return (
    <button type="button" className={css.tool} aria-label={label} title={label} aria-busy={state === 'loading'} data-state={state} data-artifact-share
      onClick={() => { void share() }}>
      {state === 'loading' ? <StateDot state="ongoing" /> : <IconShareOutlineRegular size={15} />}
    </button>
  )
}

async function hand(file: File): Promise<void> {
  const phone: Sharing = navigator
  if (phone.share !== undefined && phone.canShare?.({ files: [file] }) === true) {
    await navigator.share({ files: [file] })
    return
  }
  const url = URL.createObjectURL(file)
  Object.assign(document.createElement('a'), { href: url, download: file.name }).click()
  setTimeout(() => { URL.revokeObjectURL(url) }, LINK_MS)
}
