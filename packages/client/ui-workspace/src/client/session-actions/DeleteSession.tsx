/**
 * The delete action: a `sidebar.workspaces.session.menu.item` row and a
 * `sidebar.workspaces.session.row.action` button over one injected behavior,
 * plus the `shell.overlay` dialog that confirms removing a Session's stored
 * log permanently. Deletion is irreversible, so the action always raises the
 * dialog first; when the Host refuses a plain delete because the Session's
 * work still runs, the same dialog switches into its stop-and-delete view
 * and offers to stop that work before deleting.
 */
import { useState } from 'react'
// Type-only: the family keys each provider merges; a key this program did not compile takes the generic line.
import type {} from '@deepseek-ai/dsh-agent/types'
import type {} from '@deepseek-ai/dsh-jobs/view'
import type {} from '@deepseek-ai/dsh-schedule/client'
import type {} from '@deepseek-ai/dsh-subagent/client'
import {
  Button, IconTrashOutlineRegular, MenuItemButton, Modal, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  DeleteSessionInjected, SessionDeleteConfirmInjected, SessionDeleteConfirmProps, SessionDeleteConfirmRequest,
  SessionMenuItemProps, SessionRowActionProps,
} from '../contract/slots.ts'
import css from '../rows/Rows.module.css'
import browserCss from '../rows/WorkspaceBrowser.module.css'
import { activityLine } from './ArchiveSession.tsx'

/**
 * Menu row (order 500, destructive, its own group): delete the stored log.
 * @param props - owner share, the delete share, and the menu open state.
 * @returns the row.
 */
export function DeleteSessionMenuItem({
  sessionId, useMenuOpenState, deleteSession, t,
}: SessionMenuItemProps<DeleteSessionInjected>) {
  const [, setMenuOpen] = useMenuOpenState()
  return (
    <MenuItemButton
      icon={<IconTrashOutlineRegular size={14} />}
      danger
      separatorBefore
      onSelect={() => {
        setMenuOpen(false)
        deleteSession(sessionId)
      }}
    >
      {t('menu.deleteSession')}
    </MenuItemButton>
  )
}

/**
 * Hover button (order 300, beside the archive and pin buttons): delete the
 * stored log. The button raises the confirmation dialog; the irreversibility
 * question belongs to the dialog, not to the row.
 * @param props - owner share and the delete share.
 * @returns the button.
 */
export function DeleteSessionRowButton({
  sessionId, deleteSession, t,
}: SessionRowActionProps<DeleteSessionInjected>) {
  return (
    <Tooltip label={t('actions.delete')} side="bottom" align="end" delayMs={500} portal>
      <button
        type="button"
        className={css.iconButton}
        aria-label={t('menu.deleteSession')}
        onClick={() => { deleteSession(sessionId) }}
      >
        <IconTrashOutlineRegular size={14} />
      </button>
    </Tooltip>
  )
}

/**
 * The `shell.overlay` entry: nothing while no confirmation is pending,
 * otherwise one dialog per request (keyed by the Session). Confirming deletes
 * the stored log; a busy refusal keeps the dialog open in its stop-and-delete
 * view; cancelling leaves the Session untouched.
 * @param props - the request hook, its settlement, the two delete hops, and the locale seat.
 * @returns the open dialog, or null.
 */
export function SessionDeleteConfirmDialog({
  useDeleteRequest, settleSessionDelete, deleteStoredSession, stopAndDeleteSession, t,
}: SessionDeleteConfirmProps) {
  const request = useDeleteRequest(pending => pending)
  if (request === null) return null
  return (
    <DeleteConfirmForm
      key={request.sessionId}
      request={request}
      deleteStoredSession={deleteStoredSession}
      stopAndDeleteSession={stopAndDeleteSession}
      onSettle={settleSessionDelete}
      t={t}
    />
  )
}

/** One request's dialog: in-flight and error state die with it. */
function DeleteConfirmForm({ request, deleteStoredSession, stopAndDeleteSession, onSettle, t }: {
  request: SessionDeleteConfirmRequest
  deleteStoredSession: SessionDeleteConfirmInjected['deleteStoredSession']
  stopAndDeleteSession: SessionDeleteConfirmInjected['stopAndDeleteSession']
  onSettle: () => void
  t: SessionDeleteConfirmProps['t']
}) {
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const activity = request.activity
  const busy = activity !== undefined
  const close = () => {
    if (deleting) return
    onSettle()
  }
  const settleAfter = (deletion: Promise<'deleted' | 'busy'> | Promise<void>): void => {
    deletion.then((outcome) => {
      setDeleting(false)
      setError(null)
      // A `busy` outcome switches this request into the stop-and-delete view
      // (the dialog stays open); a commit settles it.
      if (outcome !== 'busy') onSettle()
    }).catch((reason: unknown) => {
      setDeleting(false)
      setError(reason instanceof Error ? reason.message : String(reason))
    })
  }
  const confirm = () => {
    setDeleting(true)
    setError(null)
    settleAfter(deleteStoredSession(request.sessionId))
  }
  const stop = () => {
    setDeleting(true)
    setError(null)
    settleAfter(stopAndDeleteSession(request.sessionId))
  }
  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('close')}
      title={t('delete.session.confirm.title')}
      description={t(busy ? 'delete.session.confirm.busyDesc' : 'delete.session.confirm.desc', { title: request.displayTitle })}
      footer={(
        <>
          <Button variant="outline" disabled={deleting} onClick={close}>{t('cancel')}</Button>
          <Button
            variant="outline"
            className={browserCss.deleteAction}
            disabled={deleting}
            onClick={busy ? stop : confirm}
          >
            {t(busy ? 'delete.session.confirm.stopAction' : 'delete.session.confirm.action')}
          </Button>
        </>
      )}
    >
      {activity !== undefined && (
        <ul className={browserCss.archiveActivity} aria-label={t('delete.session.confirm.activity')}>
          {activity.map((entry, index) => (
            <li key={`${entry.kind}-${String(index)}`}>{activityLine(entry, t)}</li>
          ))}
        </ul>
      )}
      {deleting && <div className={browserCss.deleteStatus} role="status">{t('delete.session.confirm.pending')}</div>}
      {error !== null && <div className={browserCss.renameError} role="alert">{error}</div>}
    </Modal>
  )
}
