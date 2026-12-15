import { Mutex } from '../mutex'

interface PluginLoadDependencies<T> {
    resetRegistry(isCurrent: () => boolean): Promise<unknown>
    /** `starts` is false when the load only unloads the plugins. */
    loadV3(plugins: readonly T[], isCurrent: () => boolean, starts: boolean): Promise<unknown>
}

export interface PluginLoadReentrancyGuard {
    runEvaluation<T>(evaluate: () => Promise<T>): Promise<T>
    settle(operation: Promise<void>): Promise<void>
}

export function createPluginLoadReentrancyGuard(
    onBackgroundError: (error: unknown) => void,
): PluginLoadReentrancyGuard {
    let evaluationDepth = 0
    return {
        async runEvaluation<T>(evaluate: () => Promise<T>): Promise<T> {
            evaluationDepth++
            try {
                return await evaluate()
            } finally {
                evaluationDepth--
            }
        },
        settle(operation: Promise<void>): Promise<void> {
            if (evaluationDepth === 0) return operation
            void operation.catch(onBackgroundError)
            return Promise.resolve()
        },
    }
}

export async function runPluginUnloadCallbacks(
    callbacks: Set<() => void | Promise<void>>,
    isCurrent: () => boolean,
    reentrancy: PluginLoadReentrancyGuard,
): Promise<boolean> {
    for (const callback of [...callbacks]) {
        callbacks.delete(callback)
        await reentrancy.runEvaluation(async () => callback())
        if (!isCurrent()) return false
    }
    return isCurrent()
}

export function createPluginLoadOrchestrator<T>(dependencies: PluginLoadDependencies<T>) {
    let loadGeneration = 0
    let latestLoad: Promise<void> = Promise.resolve()
    const operationMutex = new Mutex()

    return (plugins: readonly T[], admit: () => boolean = () => true, allowed: () => boolean = () => true, starts = true): Promise<void> => {
        const generation = ++loadGeneration
        const isCurrent = () => generation === loadGeneration && allowed()

        const operation = operationMutex.runExclusive(async () => {
            if (!isCurrent() || !admit()) return
            await dependencies.resetRegistry(isCurrent)
            if (!isCurrent()) return

            await dependencies.loadV3(plugins, isCurrent, starts)
        })
        // A caller whose load was replaced waits for the replacement, so the runtime it
        // asked to change has changed when its promise settles.
        const settled = operation.then(() => generation === loadGeneration ? undefined : latestLoad)
        latestLoad = settled
        return settled
    }
}

interface PluginReloadBatch {
    since: number
    released: boolean
    overdue: boolean
    limit?: ReturnType<typeof setTimeout>
    current?: () => boolean
}

/** Sync waits for input. Automatic installs have already been authorized and only wait for idle. */
export function createDeferredPluginReload(dependencies: {
    isIdle(): boolean
    canInterrupt(): boolean
    subscribe(changed: () => void): void
    reload(isCurrent: () => boolean, interrupt: boolean): Promise<void | 'busy'>
    unload(isCurrent: () => boolean, admit: () => boolean): Promise<boolean>
    onError(error: unknown, operation: 'reload' | 'unload'): void
    onWaitingChanged(since: number | null): void
    onScreenChanged?(phase: 'waiting' | 'loading' | null): void
    activity: { lastActivityAt(): number, subscribeInput(listener: (at: number) => void): () => void }
    idleAfterMs: number
    waitLimitMs: number
    now?: () => number
}) {
    const now = dependencies.now ?? (() => Date.now())
    let waiting: PluginReloadBatch | undefined
    let loading: PluginReloadBatch | undefined
    let unloading = false
    let covered = false
    let scheduled = false
    let epoch = 0
    let stopInput: (() => void) | undefined

    function publish() {
        const pending = waiting?.released === false ? waiting : undefined
        dependencies.onWaitingChanged(covered ? null : pending?.since ?? null)
        const phase = loading || waiting?.released ? 'loading' : 'waiting'
        dependencies.onScreenChanged?.(covered ? phase : null)
        if (pending) stopInput ??= dependencies.activity.subscribeInput(release)
        else {
            stopInput?.()
            stopInput = undefined
        }
    }

    function release(at: number) {
        const batch = waiting
        if (!batch || batch.released || at < batch.since) return
        batch.released = true
        batch.limit = setTimeout(() => {
            batch.overdue = true
            schedule()
        }, dependencies.waitLimitMs)
        publish()
        schedule()
    }

    function clearWaitingDeadline() {
        clearTimeout(waiting?.limit)
    }

    function schedule() {
        if (scheduled) return
        scheduled = true
        queueMicrotask(async () => {
            scheduled = false
            const batch = waiting
            if (!batch?.released || loading || unloading) return
            const interrupt = !dependencies.isIdle()
            if (interrupt && !(batch.overdue && dependencies.canInterrupt())) return
            waiting = undefined
            loading = batch
            const started = epoch
            const current = () => started === epoch && (batch.current?.() ?? true)
            let busy = false
            try {
                if (current()) busy = await dependencies.reload(current, interrupt) === 'busy'
            } catch (error) {
                if (current()) dependencies.onError(error, 'reload')
            }
            if (started !== epoch) return
            loading = undefined
            if (busy && current()) {
                // Admission raced another operation. Keep the original release and deadline.
                clearWaitingDeadline()
                waiting = batch
            } else {
                clearTimeout(batch.limit)
                covered = false
            }
            publish()
            schedule()
        })
    }

    async function unload() {
        unloading = true
        const started = epoch
        const current = () => started === epoch
        try {
            const unloaded = await dependencies.unload(current, () => {
                if (!current() || !waiting || waiting.released || !dependencies.isIdle()) return false
                covered = true
                publish()
                return true
            })
            if (current()) covered = unloaded
        } catch (error) {
            if (current()) dependencies.onError(error, 'unload')
        } finally {
            if (current()) {
                unloading = false
                publish()
                schedule()
            }
        }
    }

    function cancel() {
        epoch++
        clearWaitingDeadline()
        clearTimeout(loading?.limit)
        waiting = loading = undefined
        unloading = covered = false
        publish()
    }

    dependencies.subscribe(schedule)
    return {
        request(allowUnload = true) {
            const since = now()
            waiting ??= { since, released: false, overdue: false }
            if (allowUnload && !waiting.released && !loading && !unloading && !covered &&
                since - dependencies.activity.lastActivityAt() >= dependencies.idleAfterMs && dependencies.isIdle()) {
                void unload()
            }
            publish()
        },
        requestWhenIdle(current: () => boolean) {
            if (!current()) return
            cancel()
            waiting = { since: now(), released: true, overdue: false, current }
            schedule()
        },
        cancel,
    }
}
