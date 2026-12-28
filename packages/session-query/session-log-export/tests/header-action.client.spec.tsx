// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSyncExternalStore } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { SessionLogDownloadController } from '../src/client/controller.ts'
import { SessionLogDownloadHeaderAction } from '../src/client/HeaderAction.tsx'
import type { SessionLogDownloadHeaderProps } from '../src/client/HeaderAction.tsx'
import { en } from '../src/client/locales.ts'

const SID = 'session-export-header' as SessionId

function bindSnapshot<State>(store: ObservableSnapshot<State>) {
  return function useSnapshot<T>(selector: (state: State) => T): T {
    return useSyncExternalStore(
      listener => store.subscribe(listener),
      () => selector(store.getSnapshot()),
    )
  }
}

afterEach(cleanup)

describe('Session export Header action (button removed)', () => {
  it('renders no more-actions button or menu, only the dialog driven by controller state', async () => {
    const controller = new SessionLogDownloadController(async () => new Response('zip'), vi.fn())
    const props = {
      sessionId: SID,
      useSessionLogDownload: bindSnapshot(controller.store),
      useFeedbackAvailable: bindSnapshot(createSnapshotStore(true)),
      openFeedback: vi.fn(),
      request: (sessionId: SessionId) => controller.download(sessionId),
      dismiss: (sessionId: SessionId) => { controller.dismiss(sessionId) },
      t: (key: keyof typeof en): string => en[key],
    } as unknown as SessionLogDownloadHeaderProps
    const view = render(<SessionLogDownloadHeaderAction {...props} />)
    expect(view.queryByRole('button', { name: 'More actions' })).toBeNull()
    expect(view.queryByRole('menu')).toBeNull()
    expect(view.queryByRole('dialog')).toBeNull()

    await props.request(SID)
    expect(await view.findByRole('dialog', { name: 'Session download started' })).toBeTruthy()
    expect(view.queryByRole('menu')).toBeNull()
    await waitFor(() => { expect(controller.store.getSnapshot().bySession[SID]?.status).toBe('success') })
  })
})
