// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSyncExternalStore } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { SessionLogDownloadController } from '../src/client/controller.ts'
import { SessionMarkdownCopyController, type SessionMarkdownClipboard } from '../src/client/copy-controller.ts'
import { SessionLogDownloadHeaderAction } from '../src/client/HeaderAction.tsx'
import type { SessionLogDownloadHeaderProps } from '../src/client/HeaderAction.tsx'
import { en } from '../src/client/locales.ts'

const SID = 'session-export-header' as SessionId
const clipboard: SessionMarkdownClipboard = {
  supportsDeferredWrite: () => false,
  writeDeferred: async () => {},
  writeText: async () => true,
}
const dictionary: Record<string, string> = en
const translate: SessionLogDownloadHeaderProps['t'] = key => dictionary[key] ?? key
const unused = (): never => { throw new Error('This isolated component does not consume framework hooks') }
const standard: GlobalStandardProps & SessionStandardProps = {
  sessionId: SID, useSession: unused, useProjection: unused, useAccess: () => true,
  useSessions: unused, useSessionStatus: unused, useSessionRetainInfo: unused,
  useSessionAccess: () => true, useRemoteAccess: () => true, useWorkspaceAccess: () => true,
  useConversation: unused, useInput: unused, useChat: unused, useTrajectory: unused,
  usePanelInfo: unused, useResource: unused, useWorkspaces: unused,
  inputActions: { insertQuote: () => false, captureInsertion: unused, insertText: unused, setDraft: unused, persistDraft: unused,
    addAttachments: unused, removeAttachment: unused, pruneAttachments: unused, submit: unused },
}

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
    const copyController = new SessionMarkdownCopyController(
      async () => new Response('markdown'), clipboard,
    )
    const props: SessionLogDownloadHeaderProps = {
      ...standard,
      useSessionLogDownload: bindSnapshot(controller.store),
      useSessionMarkdownCopy: bindSnapshot(copyController.store),
      useFeedbackAvailable: bindSnapshot(createSnapshotStore(true)),
      openFeedback: vi.fn(),
      request: (sessionId: SessionId) => controller.download(sessionId),
      copyMarkdown: (sessionId: SessionId) => copyController.copy(sessionId),
      dismiss: (sessionId: SessionId) => { controller.dismiss(sessionId) },
      t: translate,
    }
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
