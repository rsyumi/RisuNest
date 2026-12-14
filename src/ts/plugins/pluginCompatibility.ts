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
}

/**
 * A plugin reload that received changes ask for. It waits for user input after the request; a request that
 * arrives after `idleAfterMs` without user activity, while no work runs, first unloads the running plugins.
 * After the input it waits for plugin work, but only for `waitLimitMs`: past it the reload interrupts plugin
 * work once `canInterrupt` allows.
 */
export function createDeferredPluginReload(dependencies: {
    isIdle(): boolean
    canInterrupt(): boolean
    subscribe(changed: () => void): void
    reload(isCurrent: () => boolean, interrupt: boolean): Promise<void>
    /** Unloads every running plugin if `admit` still allows it once plugin loads are serialized. Resolves whether it did. */
    unload(isCurrent: () => boolean, admit: () => boolean): Promise<boolean>
    onError(error: unknown): void
    /** The time of the first request still waiting for input, or null. */
    onWaitingChanged(since: number | null): void
    activity: { lastActivityAt(): number, subscribeInput(listener: () => void): () => void }
    idleAfterMs: number
    waitLimitMs: number
    now?: () => number
}) {
    const now = dependencies.now ?? (() => Date.now())
    // Changes not yet in a load, and the batch whose load is running.
    let waiting: PluginReloadBatch | undefined
    let loading: PluginReloadBatch | undefined
    let retried = false
    let instances: 'running' | 'unloading' | 'unloaded' = 'running'
    let scheduled = false
    let epoch = 0
    let stopInput: (() => void) | undefined
    const readyWaiters = new Set<() => void>()
    const holdsGeneration = () => loading !== undefined || (waiting?.released === true && instances !== 'running')
    const disarm = (batch: PluginReloadBatch | undefined) => {
        clearTimeout(batch?.limit)
        if (batch) batch.limit = undefined
    }
    const publish = () => {
        const listening = waiting !== undefined && !waiting.released
        dependencies.onWaitingChanged(listening ? waiting!.since : null)
        if (listening) stopInput ??= dependencies.activity.subscribeInput(release)
        else if (stopInput) {
            stopInput()
            stopInput = undefined
        }
        if (holdsGeneration()) return
        for (const resolve of readyWaiters) resolve()
        readyWaiters.clear()
    }
    function release() {
        const batch = waiting
        if (!batch || batch.released) return
        batch.released = true
        batch.limit = setTimeout(() => {
            batch.overdue = true
            schedule()
        }, dependencies.waitLimitMs)
        publish()
        schedule()
    }
    function schedule() {
        if (scheduled) return
        scheduled = true
        queueMicrotask(() => {
            scheduled = false
            const batch = waiting
            if (!batch?.released || loading || instances === 'unloading') return
            const interrupt = !dependencies.isIdle()
            if (interrupt && !(batch.overdue && dependencies.canInterrupt())) return
            waiting = undefined
            loading = batch
            retried = false
            const started = epoch
            void dependencies.reload(() => started === epoch, interrupt).catch(dependencies.onError).finally(() => {
                if (started !== epoch) return
                loading = undefined
                if (retried) {
                    // Plugin work started first, so the batch keeps its input and deadline and takes in later changes.
                    disarm(waiting)
                    waiting = batch
                } else {
                    disarm(batch)
                    instances = 'running'
                }
                publish()
                schedule()
            })
        })
    }
    function unload() {
        instances = 'unloading'
        const started = epoch
        void dependencies.unload(() => started === epoch, () => started === epoch && waiting?.released === false)
            .catch((error) => {
                dependencies.onError(error)
                return true
            })
            .then((unloaded) => {
                if (started !== epoch) return
                instances = unloaded ? 'unloaded' : 'running'
                publish()
                schedule()
            })
    }
    dependencies.subscribe(schedule)
    return {
        /** A received change asks for a reload. */
        request() {
            const idle = now() - dependencies.activity.lastActivityAt() >= dependencies.idleAfterMs && dependencies.isIdle()
            waiting ??= { since: now(), released: false, overdue: false }
            if (!waiting.released && !loading && instances === 'running' && idle) unload()
            publish()
            schedule()
        },
        /** The running reload found plugin work busy and waits again with the same input and deadline. */
        retry() {
            retried = true
        },
        cancel() {
            epoch++
            disarm(waiting)
            disarm(loading)
            waiting = undefined
            loading = undefined
            instances = 'running'
            publish()
        },
        /** True while a reload that user input released replaces the plugins, or waits for them to finish unloading. */
        holdsGeneration,
        /** Resolves once `holdsGeneration` is false. */
        whenGenerationMayStart(): Promise<void> {
            if (!holdsGeneration()) return Promise.resolve()
            return new Promise((resolve) => readyWaiters.add(resolve))
        },
    }
}
