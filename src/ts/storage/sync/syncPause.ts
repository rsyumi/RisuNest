import type { BindingTarget } from './bindingFlow'
import { clearSyncBindingPause, pauseCurrentSyncBinding } from './bindingRegistry'
import { requestExternalLwwNow } from './external/lwwProduction'
import { retryServerSync } from './serverSyncProduction'

type SyncTarget = Exclude<BindingTarget, { kind: 'none' }>

/** Stops sync with the bound target until it is resumed, keeping the binding and every local edit. */
export async function pauseSync(target: SyncTarget): Promise<void> {
    await pauseCurrentSyncBinding(target)
}

/** Clears a pause and syncs now. A target stopped for another reason, such as a restore, starts the same way. */
export async function resumeSync(target: SyncTarget): Promise<void> {
    await clearSyncBindingPause(target)
    if (target.kind === 'server') await retryServerSync()
    else await requestExternalLwwNow(target.connectionId)
}
