// RFC-036/RFC-305 — sidebar footer user dropdown. `users:read` exposes Manage
// users; every signed-in account sees My account + Sign out. The Settings entry
// is intentionally NOT included here — the sidebar gear icon (rendered
// next to LanguageSwitch when the actor has settings:read) is the
// canonical Settings entry, so duplicating it inside this menu would
// just be visual noise.

import { useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '@/api/client'
import { useActor, usePermission } from '@/hooks/useActor'
import { accountMenuLabel } from '@/lib/account-user-presentation'
import { clearAllClarifyDrafts } from '@/lib/clarify/draftStore'
import { clarifyRoundQueues } from '@/lib/clarify/roundQueue'
import { clearAllReviewDrafts } from '@/lib/review/draftStore'
import { clearAllPatReconciliationMarkers } from '@/lib/pat-reconciliation'
import { clearAllTaskWizardDrafts } from '@/lib/task-wizard-draft'
import { clearToken, getToken, subscribeAuth } from '@/stores/auth'
import { isGatewayIdentity } from '@/stores/deployment'

export function UserMenu() {
  const { data, isLoading } = useActor()
  const { t } = useTranslation()
  const canReadUsers = usePermission('users:read')
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    function handler(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  async function logout() {
    // RFC-750 §5.7: signing out does not reload the page, so the save queues of clarify answers
    // have to stop and be forgotten first. A write still waiting there would bring back what is
    // cleared below, and signing in again would find the unsent answers in memory.
    const clarifyStopped = clarifyRoundQueues.signOut()
    try {
      await api.post('/api/auth/logout', {})
    } catch {
      /* ignore */
    }
    clearToken()
    // Wipe all client-side private state so a shared browser doesn't leak the
    // prior account's data to the next login: React Query caches (resource
    // lists/details, ACL member lists, task data) and the IDB answer drafts are
    // keyed WITHOUT the account id, so stale-while-revalidate would otherwise
    // flash the previous user's private data before the refetch 403s (RFC-099
    // audit).
    queryClient.clear()
    try {
      clearAllTaskWizardDrafts(window.sessionStorage)
      clearAllPatReconciliationMarkers(window.sessionStorage)
    } catch {
      // Private-mode/sessionStorage failures must not trap the user in-session.
    }
    await clarifyStopped
    await Promise.all([clearAllClarifyDrafts(), clearAllReviewDrafts()])
    setOpen(false)
    navigate({ to: '/auth' })
  }

  // If a token IS present but /api/auth/me fails (e.g. a PAT that lacks
  // account:self, or an expired session), useActor returns null. We still
  // need the user to be able to sign out — otherwise they're trapped with
  // no clickable affordance. Render a minimal "sign-out only" fallback.
  const hasToken = useSyncExternalStore(subscribeAuth, getToken, () => null) !== null
  if (isLoading) return null
  if (!data) {
    if (!hasToken) return null
    return (
      <div className="user-menu user-menu--orphan">
        <button
          type="button"
          className="user-menu__trigger user-menu__trigger--orphan"
          onClick={() => {
            clearToken()
            try {
              clearAllTaskWizardDrafts(window.sessionStorage)
              clearAllPatReconciliationMarkers(window.sessionStorage)
            } catch {
              // Best effort; the actor/source namespace and TTL still prevent
              // another identity from adopting this envelope.
            }
            // The queues first, as in `logout`.
            void clarifyRoundQueues.signOut().then(() => clearAllClarifyDrafts())
            void clearAllReviewDrafts()
            navigate({ to: '/auth' })
          }}
          title={t('userMenu.signedOutHint', {
            defaultValue: 'Token is missing account:self permission. Click to sign out.',
          })}
        >
          <span className="user-menu__avatar user-menu__avatar--warn" aria-hidden>
            !
          </span>
          <span className="user-menu__name-wrap">
            <span className="user-menu__name">
              {t('userMenu.tokenIssue', { defaultValue: 'Token has no access' })}
            </span>
            <span className="user-menu__sub">
              {t('userMenu.logout', { defaultValue: 'Sign out' })} →
            </span>
          </span>
        </button>
      </div>
    )
  }

  const isDaemon = data.source === 'daemon'
  // For daemon-token actors we surface the friendly displayName ("System")
  // and a "daemon access" sub-label instead of the internal __system__
  // slug. For real session/PAT users the username is the canonical identity
  // and we keep it visible — except behind the CrewStation gateway, where the
  // platform's display name is the identity (accountMenuLabel).
  const menuLabel = accountMenuLabel({
    source: data.source,
    user: data.user,
    gatewayIdentity: isGatewayIdentity(),
  })
  const triggerLabel = menuLabel.label
  const triggerSub =
    menuLabel.secondary === null
      ? null
      : menuLabel.secondary.kind === 'daemon-access'
        ? t('userMenu.daemonAccess', { defaultValue: 'daemon access' })
        : menuLabel.secondary.text

  return (
    <div className="user-menu" ref={ref}>
      <button
        className="user-menu__trigger"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <span className="user-menu__avatar" aria-hidden>
          {triggerLabel.slice(0, 1).toUpperCase()}
        </span>
        <span className="user-menu__name-wrap">
          <span className="user-menu__name">{triggerLabel}</span>
          {triggerSub && <span className="user-menu__sub">{triggerSub}</span>}
        </span>
      </button>
      {open && (
        <div className="user-menu__dropdown" role="menu">
          <div className="user-menu__header">
            <strong>{data.user.displayName}</strong>
            <span className="user-menu__role">
              {isDaemon
                ? t('userMenu.daemonRole', { defaultValue: 'daemon admin' })
                : t(`account.roles.${data.user.role}`)}
            </span>
          </div>
          {!isDaemon && (
            <Link
              to="/account"
              className="user-menu__item"
              role="menuitem"
              onClick={() => setOpen(false)}
            >
              {t('userMenu.account', { defaultValue: 'My account' })}
            </Link>
          )}
          {canReadUsers && (
            <Link
              to="/users"
              className="user-menu__item"
              role="menuitem"
              onClick={() => setOpen(false)}
            >
              {t('userMenu.users', { defaultValue: 'Manage users' })}
            </Link>
          )}
          {/* "Settings" intentionally omitted — the sidebar's gear icon
              (rendered next to LanguageSwitch when settings:read is present) is the
              canonical entry to /settings. Keeping a duplicate link here
              just adds visual noise. */}
          {/* RFC-370 M0: behind the CrewStation gateway the session belongs to the
              platform; there is no local sign-out. */}
          {!isGatewayIdentity() && (
            <button className="user-menu__item user-menu__item--danger" onClick={logout}>
              {t('userMenu.logout', { defaultValue: 'Sign out' })}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
