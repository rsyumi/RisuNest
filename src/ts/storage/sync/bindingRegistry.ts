import type { BindingTarget, SyncBindingOptions, SyncBindingState, SyncBindingTransport } from './bindingFlow'
import { createSyncBindingFlow, isSyncPaused, SyncPausedError } from './bindingFlow'
import { createNativeSyncBindingBridge } from './bindingNative'
import { notifySyncBindingChanged } from './bindingChanges'

type Flow = ReturnType<typeof createSyncBindingFlow>
let bindingFlow: Flow | undefined
const transports = new Map<string, SyncBindingTransport>()
const pendingReplacements = new Set<SyncBindingState>()
export function isSyncBindingReplacementPending(state?: SyncBindingState): boolean {
    if (!state) return pendingReplacements.size > 0
    return [...pendingReplacements].some(pending => pending.libraryId === state.libraryId &&
        pending.targetAuthority === state.targetAuthority && pending.selectionEpoch === state.selectionEpoch &&
        JSON.stringify(pending.target) === JSON.stringify(state.target))
}
const key = (target: Exclude<BindingTarget, { kind: 'none' }>) => `${target.kind}:${target.connectionId}`
export const getSyncBindingTransport = (target: Exclude<BindingTarget, { kind: 'none' }>) => transports.get(key(target))

export async function resumeCurrentSyncBinding(target: BindingTarget): Promise<void> {
    if (!bindingFlow) throw new Error('Sync binding flow is unavailable')
    try { await bindingFlow.resumeCurrent(target) }
    finally { notifySyncBindingChanged() }
}

/** Pauses sync with the current target, as `target` expects it, until a resume or a binding change. Views hear the
 * pause as soon as it is stored, and again once running work has stopped. */
export async function pauseCurrentSyncBinding(target: BindingTarget): Promise<SyncBindingState> {
    if (!bindingFlow) throw new Error('Sync binding flow is unavailable')
    if (isSyncBindingReplacementPending()) throw new Error('A sync binding change is already running')
    try { return await bindingFlow.pauseCurrent(target, notifySyncBindingChanged) }
    finally { notifySyncBindingChanged() }
}

/** Clears a pause of the current target, as `target` expects it. Starting sync again is left to the caller. */
export async function clearSyncBindingPause(target: BindingTarget): Promise<void> {
    if (!bindingFlow) throw new Error('Sync binding flow is unavailable')
    try { await bindingFlow.clearPause(target) }
    finally { notifySyncBindingChanged() }
}

/** A bound library cannot be replaced until its sync target delivers the changes available now. */
export class SyncBindingUnavailableError extends Error {
    readonly code = 'sync-unavailable'
    constructor(cause?: unknown) {
        super('Sync is unavailable for library replacement', cause === undefined ? undefined : { cause })
        this.name = 'SyncBindingUnavailableError'
    }
}

export async function prepareBoundLibraryReplacement(options: {
    confirmedCommittedRestore?: boolean
    control?<T>(work: Promise<T>, operation: string): Promise<T>
} = {}) {
    const native = createNativeSyncBindingBridge()
    const control = options.control ?? (<T>(work: Promise<T>) => work)
    const state = await control(native.state(), 'binding state')
    // A paused target is not asked for its changes, so the library it holds would be replaced without them.
    if (state.paused && !options.confirmedCommittedRestore) throw new SyncPausedError()
    const transport = state.target.kind === 'none' ? undefined : transports.get(key(state.target))
    if (state.target.kind !== 'none' && (!transport || (!options.confirmedCommittedRestore && !transport.receiveAvailableChanges))) throw new SyncBindingUnavailableError()
    const context = { state, signal: new AbortController().signal }
    const assertUnchanged = async () => {
        await control(native.assertAuthority(state), 'binding verification')
        const current = await control(native.state(), 'binding state')
        if (current.libraryId !== state.libraryId || JSON.stringify(current.target) !== JSON.stringify(state.target)) {
            throw new Error('Sync binding changed')
        }
    }
    if (!options.confirmedCommittedRestore && transport?.receiveAvailableChanges) {
        try { await transport.receiveAvailableChanges(context) }
        catch (error) { throw isSyncPaused(error) ? error : new SyncBindingUnavailableError(error) }
    }
    await assertUnchanged()
    const release = () => { if (pendingReplacements.delete(state)) notifySyncBindingChanged() }
    return {
        state,
        bound: state.target.kind !== 'none',
        async fence() {
            if (transport) pendingReplacements.add(state)
            bindingFlow?.invalidateCurrentResume(state)
            try { await transport?.fenceOldJobs(context); await assertUnchanged() }
            catch (error) { pendingReplacements.delete(state); notifySyncBindingChanged(); throw error }
        },
        assertAuthority: assertUnchanged,
        release,
        resume: async (options: {holdAutomaticSync?: boolean} = {}) => {
            try {
                if (transport) {
                    // A pause stored meanwhile keeps the binding stopped.
                    const current = await native.state().catch(() => state)
                    const paused = current.selectionEpoch === state.selectionEpoch && current.paused === true
                    await transport.resumeBinding({...context, state: paused === !!state.paused ? state : {...state, paused}, ...options})
                }
            }
            finally { pendingReplacements.delete(state); notifySyncBindingChanged() }
        },
    }
}

export function registerSyncBindingFlow(flow: Flow): () => void {
    if (bindingFlow && bindingFlow !== flow) throw new Error('Sync binding flow is already registered')
    bindingFlow = flow
    return () => { if (bindingFlow === flow) bindingFlow = undefined }
}

export function registerSyncBindingTransport(target: Exclude<BindingTarget, { kind: 'none' }>, transport: SyncBindingTransport): () => void {
    const id = key(target)
    if (transports.has(id)) throw new Error('Sync binding transport is already registered')
    transports.set(id, transport)
    return () => {
        if (transports.get(id) !== transport) return
        transports.delete(id)
        const dropped = [...pendingReplacements].filter(state => state.target.kind !== 'none' && key(state.target) === id)
        for (const state of dropped) pendingReplacements.delete(state)
        // Plugin startup waiting on a dropped replacement checks again, as it does when a replacement is released.
        if (dropped.length) notifySyncBindingChanged()
    }
}

export async function bindSyncTarget(target: Exclude<BindingTarget, { kind: 'none' }>, options: SyncBindingOptions = {}) {
    const transport = transports.get(key(target))
    if (!bindingFlow || !transport) throw new Error('Sync binding transport is unavailable')
    const bind = () => bindingFlow!.bind(target, transport, options)
    try { return await (transport.observeBinding ? transport.observeBinding(bind) : bind()) }
    finally { notifySyncBindingChanged() }
}

export async function unbindSyncTarget() {
    if (!bindingFlow) throw new Error('Sync binding flow is unavailable')
    try { return await bindingFlow.unbind() }
    finally { notifySyncBindingChanged() }
}
