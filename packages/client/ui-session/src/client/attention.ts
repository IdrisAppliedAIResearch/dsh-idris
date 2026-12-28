/**
 * Attention for user input: a badge on the document title, a short chime, and —
 * where the platform allows — a system notification.
 *
 * The card that asks for the input is already rendered in the page, so the
 * signal only fires while the page is neither visible nor focused (the user is
 * looking elsewhere); it clears when the user returns. One reference-counted
 * signal is shared across every pending input, so a concurrent approval and
 * question never double-rings.
 *
 * Browser-safe by construction: every platform capability is injected through
 * {@link AttentionDeps}; the node half and tests pass fakes, and the node-side
 * default {@link browserAttentionDeps} degrades to a no-op signal.
 */

/** A live system notification dismissable when the input no longer needs attention. */
export interface LiveNotification {
  close(): void
}

/** The platform capabilities attention consumes; injectable for tests. */
export interface AttentionDeps {
  /** The current document title: the badge base and the notification title. */
  readonly title: () => string
  /** Replace the document title. */
  readonly setTitle: (title: string) => void
  /** Whether the page is visible and focused, i.e. the user is looking at it. */
  readonly isLooking: () => boolean
  /** Subscribe to visible/focus transitions; returns a disposer. */
  readonly onVisibility: (callback: () => void) => () => void
  /** Play a short attention chime. Optional. */
  readonly playSound?: () => void
  /** Raise one system notification; return the live handle, or undefined when unavailable. */
  readonly notify?: (title: string) => LiveNotification | undefined
}

/** Reference-counted attention signal: begin when input is needed, end when resolved. */
export interface InputAttention {
  /** Record one input now awaiting the user; no-op while the signal is already live. */
  begin(): void
  /** Record one input resolved; clears the signal when it was the last one. */
  end(): void
  /** Clear the signal and every listener (teardown). */
  dispose(): void
}

/** Title badge marker: a universal waiting glyph, not localized copy. */
const BADGE = '\u23F3 '

/**
 * Build the signal over one capability set.
 * @param deps - injected platform capabilities.
 */
export function createInputAttention(deps: AttentionDeps): InputAttention {
  let held = 0
  let active = false
  let baseTitle = ''
  let live: LiveNotification | undefined
  const disposeVisibility = deps.onVisibility(evaluate)

  function show(): void {
    if (active) return
    active = true
    baseTitle = deps.title()
    deps.setTitle(BADGE + baseTitle)
    try {
      deps.playSound?.()
    } catch {
      // A chime never breaks the input flow.
    }
    try {
      live = deps.notify?.(baseTitle)
    } catch {
      live = undefined
    }
  }

  function hide(): void {
    if (!active) return
    active = false
    deps.setTitle(baseTitle)
    live?.close()
    live = undefined
  }

  function evaluate(): void {
    if (held === 0) {
      hide()
      return
    }
    if (deps.isLooking()) hide()
    else show()
  }

  return {
    begin(): void {
      held += 1
      evaluate()
    },
    end(): void {
      held = Math.max(0, held - 1)
      evaluate()
    },
    dispose(): void {
      held = 0
      hide()
      disposeVisibility()
    },
  }
}

/**
 * A two-tone WebAudio chime (880 Hz then 1318.5 Hz, about 380 ms, quiet).
 * @param audio - the AudioContext to synthesize on, or undefined when WebAudio is absent.
 */
export function createAttentionChime(audio: AudioContext | undefined): (() => void) | undefined {
  if (audio === undefined) return undefined
  return () => {
    const resumed = audio.resume()
    if (resumed instanceof Promise) resumed.catch(() => undefined)
    const now = audio.currentTime
    for (const [index, frequency] of [880, 1318.5].entries()) {
      const start = now + index * 0.2
      const tone = audio.createGain()
      tone.connect(audio.destination)
      tone.gain.setValueAtTime(0.0001, start)
      tone.gain.exponentialRampToValueAtTime(0.04, start + 0.03)
      tone.gain.exponentialRampToValueAtTime(0.0001, start + 0.16)
      const oscillator = audio.createOscillator()
      oscillator.type = 'sine'
      oscillator.frequency.value = frequency
      oscillator.connect(tone)
      oscillator.start(start)
      oscillator.stop(start + 0.18)
    }
  }
}

/** A browser Notification constructor: the title-taking constructor plus the static permission facts. */
export interface BrowserNotificationCtor {
  new (title: string): { close(): void }
  readonly permission: 'default' | 'granted' | 'denied'
  requestPermission(): Promise<string>
}

/**
 * A `notify` capability over the browser Notification API.
 * @param env - platform facts: the secure-context flag and the constructor (undefined when absent).
 * @returns a capability for granted permissions, or undefined — the caller keeps the chime and badge.
 */
export function createBrowserNotificationDep(
  env: {
    readonly isSecureContext: boolean
    readonly ctor: BrowserNotificationCtor | undefined
  },
): ((title: string) => LiveNotification | undefined) | undefined {
  const ctor = env.ctor
  if (ctor === undefined || !env.isSecureContext) return undefined
  if (ctor.permission === 'default') {
    // Best effort: without a user gesture the permission prompt may silently not show.
    void ctor.requestPermission().catch(() => undefined)
    return undefined
  }
  if (ctor.permission === 'denied') return undefined
  return (title) => {
    try {
      return new ctor(title) as unknown as LiveNotification
    } catch {
      return undefined
    }
  }
}

/**
 * Assemble the capability deps for one real platform pair.
 * @param doc - the document to badge.
 * @param win - the window for focus, AudioContext, and Notification.
 */
export function platformAttentionDeps(doc: Document, win: Window): AttentionDeps {
  let audio: AudioContext | undefined
  const getAudio = (): AudioContext | undefined => {
    if (audio !== undefined) return audio
    const webkit = win as unknown as { webkitAudioContext?: new () => AudioContext }
    const ctor = typeof AudioContext !== 'undefined' ? AudioContext : webkit?.webkitAudioContext
    if (ctor === undefined) return audio
    audio = new ctor()
    return audio
  }
  const chime = createAttentionChime(getAudio())
  const notification = createBrowserNotificationDep({
    isSecureContext: (win as unknown as { isSecureContext?: boolean }).isSecureContext === true,
    ctor: (win as unknown as { Notification?: BrowserNotificationCtor }).Notification,
  })
  return {
    title: () => doc.title,
    setTitle: (title) => { doc.title = title },
    isLooking: () => {
      if (doc.visibilityState !== 'visible') return false
      try {
        return doc.hasFocus()
      } catch {
        return false
      }
    },
    // Blur, not just visibilitychange: the tab can stay visible while the
    // window loses focus (Alt+Tab to another app), which no other event reports.
    onVisibility: (callback) => {
      doc.addEventListener('visibilitychange', callback)
      win.addEventListener('focus', callback)
      win.addEventListener('blur', callback)
      return () => {
        doc.removeEventListener('visibilitychange', callback)
        win.removeEventListener('focus', callback)
        win.removeEventListener('blur', callback)
      }
    },
    ...(chime === undefined ? {} : { playSound: chime }),
    ...(notification === undefined ? {} : { notify: notification }),
  }
}

/**
 * Platform-bound deps: the document title, a WebAudio chime, and the browser
 * notification (secure contexts only). In a browser the capabilities bind to
 * the page; outside one every capability degrades to a no-op, so a signal
 * built here is inert outside a browser.
 */
export function browserAttentionDeps(): AttentionDeps {
  if (typeof document === 'undefined') {
    const noop = (): void => undefined
    return {
      title: () => '',
      setTitle: noop,
      isLooking: () => false,
      onVisibility: () => noop,
    }
  }
  /* v8 ignore next 1 -- browser assembly; the node lane covers the no-op branch and platformAttentionDeps covers the rest */
  return platformAttentionDeps(document, window)
}
