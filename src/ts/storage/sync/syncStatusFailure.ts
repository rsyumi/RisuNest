// The sync status shows these failures, or the stop it keeps above them, until sync works again. A page whose own action
// ended in one of them adds no text of its own, which would stay on screen after the status has cleared.
const failures = new WeakSet<object>()

/** Called where the sync status takes a failure that the caller of a sync action receives too. */
export function leaveToSyncStatus(error: unknown): void {
    if (typeof error === 'object' && error !== null) failures.add(error)
}

export const isShownBySyncStatus = (error: unknown): boolean => typeof error === 'object' && error !== null && failures.has(error)
