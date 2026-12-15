import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    createPluginLoadOrchestrator,
    createDeferredPluginReload,
    createPluginLoadReentrancyGuard,
    runPluginUnloadCallbacks,
} from './pluginCompatibility'
import { recordUserInput, userActivity } from './pluginReloadActivity'

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

const MINUTE = 60_000
const controllers: ReturnType<typeof createDeferredPluginReload>[] = []

function syncReload(unload = vi.fn(async (_isCurrent: () => boolean, admit: () => boolean) => admit())) {
    const state = { idle: true, interruptible: true, waitingSince: null as number | null, screen: null as string | null }
    let changed!: () => void
    const reload = vi.fn(async (_isCurrent: () => boolean, _interrupt: boolean): Promise<void | 'busy'> => {})
    const controller = createDeferredPluginReload({
        isIdle: () => state.idle, canInterrupt: () => state.interruptible,
        subscribe: (listener) => { changed = listener },
        reload, unload, onError: vi.fn(), onScreenChanged: phase => { state.screen = phase },
        onWaitingChanged: (since) => { state.waitingSince = since },
        activity: userActivity, idleAfterMs: 10 * MINUTE, waitLimitMs: MINUTE,
    })
    controllers.push(controller)
    return { state, controller, reload, unload, changed: () => changed() }
}
const flush = () => vi.advanceTimersByTimeAsync(0)

describe('reload after received plugin changes', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
        vi.setSystemTime(0)
        recordUserInput()
    })
    afterEach(() => {
        for (const controller of controllers.splice(0)) controller.cancel()
        vi.useRealTimers()
    })

    it('keeps plugins running until input, and unloads them only for a change that finds the device idle', async () => {
        const { state, controller, reload, unload, changed } = syncReload()
        await vi.advanceTimersByTimeAsync(2 * MINUTE)
        controller.request()
        await flush()
        expect(state.waitingSince).toBe(2 * MINUTE)
        // Crossing the inactivity threshold, plugin activity and the old wait limit start nothing.
        await vi.advanceTimersByTimeAsync(8 * MINUTE)
        changed()
        await vi.advanceTimersByTimeAsync(5 * MINUTE)
        expect(unload).not.toHaveBeenCalled()
        expect(reload).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(5 * MINUTE)
        controller.request()
        await flush()
        expect(unload).toHaveBeenCalledOnce()
        controller.request()
        controller.request()
        await flush()
        expect(unload).toHaveBeenCalledOnce()
        expect(reload).not.toHaveBeenCalled()
        expect(state.waitingSince).toBeNull()
        expect(state.screen).toBe('waiting')

        recordUserInput()
        await flush()
        expect(reload).toHaveBeenCalledOnce()
        expect(reload.mock.calls[0][1]).toBe(false)
        expect(state.waitingSince).toBeNull()
        recordUserInput()
        await flush()
        expect(reload).toHaveBeenCalledOnce()
    })

    it('unloads on the first change to reach a device already idle, and does nothing without one', async () => {
        const { controller, reload, unload } = syncReload()
        await vi.advanceTimersByTimeAsync(30 * MINUTE)
        expect(unload).not.toHaveBeenCalled()
        controller.request()
        await flush()
        expect(unload).toHaveBeenCalledOnce()
        expect(reload).not.toHaveBeenCalled()
    })

    it('ignores a delayed frame report for input before the sync request', async () => {
        const { controller, reload } = syncReload()
        await vi.advanceTimersByTimeAsync(50)
        controller.request()
        await vi.advanceTimersByTimeAsync(50)
        recordUserInput(20)
        await flush()
        expect(reload).not.toHaveBeenCalled()
        recordUserInput(100)
        await flush()
        expect(reload).toHaveBeenCalledOnce()
    })

    it('gives a new session the same inactivity period', async () => {
        vi.setSystemTime(50 * MINUTE)
        vi.resetModules()
        const activity = await import('./pluginReloadActivity')
        const { createDeferredPluginReload: create } = await import('./pluginCompatibility')
        const unload = vi.fn(async () => true)
        const controller = create({
            isIdle: () => true, canInterrupt: () => true, subscribe: () => {}, reload: async () => {}, unload,
            onError: vi.fn(), onWaitingChanged: () => {}, activity: activity.userActivity, idleAfterMs: 10 * MINUTE, waitLimitMs: MINUTE,
        })
        await vi.advanceTimersByTimeAsync(10 * MINUTE - 1)
        controller.request()
        await flush()
        expect(unload).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        controller.request()
        await flush()
        expect(unload).toHaveBeenCalledOnce()
        controller.cancel()
    })

    it('never unloads for a change that arrives during plugin work, and finishing that work starts nothing', async () => {
        const { state, controller, reload, unload, changed } = syncReload()
        await vi.advanceTimersByTimeAsync(20 * MINUTE)
        state.idle = false
        controller.request()
        await flush()
        state.idle = true
        changed()
        await vi.advanceTimersByTimeAsync(20 * MINUTE)
        expect(unload).not.toHaveBeenCalled()
        expect(reload).not.toHaveBeenCalled()
        controller.request()
        await flush()
        expect(unload).toHaveBeenCalledOnce()
    })

    it('covers the app during interrupted cleanup and until the single wake load finishes', async () => {
        const cleanup = deferred<void>()
        const { controller, reload, state } = syncReload(vi.fn(async (_isCurrent, admit) => {
            if (!admit()) return false
            await cleanup.promise
            return true
        }))
        await vi.advanceTimersByTimeAsync(20 * MINUTE)
        controller.request()
        await flush()
        recordUserInput()
        controller.request()
        await flush()
        expect(reload).not.toHaveBeenCalled()
        expect(state.screen).toBe('loading')
        const load = deferred<void>()
        reload.mockImplementationOnce(() => load.promise)
        cleanup.resolve()
        await flush()
        expect(reload).toHaveBeenCalledOnce()
        expect(state.screen).toBe('loading')
        load.resolve()
        await flush()
        expect(state.screen).toBeNull()
    })

    it('skips an unload that input overtook before it was admitted', async () => {
        const admission = deferred<void>()
        let cleanedUp = false
        const { controller, reload, state } = syncReload(vi.fn(async (_isCurrent, admit) => {
            await admission.promise
            cleanedUp = admit()
            return cleanedUp
        }))
        await vi.advanceTimersByTimeAsync(20 * MINUTE)
        controller.request()
        await flush()
        recordUserInput()
        admission.resolve()
        await flush()
        expect(cleanedUp).toBe(false)
        expect(reload).toHaveBeenCalledOnce()
        expect(state.screen).toBeNull()
    })

    it('interrupts plugin work only a minute after the input, keeping that deadline across a busy retry', async () => {
        const { state, controller, reload, changed } = syncReload()
        state.idle = false
        controller.request()
        await vi.advanceTimersByTimeAsync(5 * MINUTE)
        expect(reload).not.toHaveBeenCalled()
        recordUserInput()
        await vi.advanceTimersByTimeAsync(MINUTE - 1)
        expect(reload).not.toHaveBeenCalled()
        // A generation or library replacement at the deadline is never interrupted.
        state.interruptible = false
        await vi.advanceTimersByTimeAsync(1)
        expect(reload).not.toHaveBeenCalled()
        state.interruptible = true
        changed()
        await flush()
        expect(reload).toHaveBeenCalledOnce()
        expect(reload.mock.calls[0][1]).toBe(true)

        // Plugin work starts just as the next reload is admitted.
        state.idle = true
        reload.mockImplementationOnce(async () => {
            state.idle = false
            return 'busy' as const
        })
        controller.request()
        await vi.advanceTimersByTimeAsync(30_000)
        recordUserInput()
        await flush()
        expect(reload).toHaveBeenCalledTimes(2)
        controller.request()
        await vi.advanceTimersByTimeAsync(MINUTE - 1)
        expect(reload).toHaveBeenCalledTimes(2)
        expect(state.waitingSince).toBeNull()
        await vi.advanceTimersByTimeAsync(1)
        expect(reload).toHaveBeenCalledTimes(3)
        expect(reload.mock.calls[2][1]).toBe(true)
    })

    it('waits for new input for a change that arrives while the released load runs', async () => {
        const { state, controller, reload } = syncReload()
        const load = deferred<void>()
        reload.mockImplementationOnce(() => load.promise)
        controller.request()
        recordUserInput()
        await flush()
        expect(reload).toHaveBeenCalledOnce()
        controller.request()
        expect(state.waitingSince).toBe(Date.now())
        load.resolve()
        await flush()
        expect(reload).toHaveBeenCalledOnce()
        recordUserInput()
        await flush()
        expect(reload).toHaveBeenCalledTimes(2)
    })

    it('lets a direct load replace a waiting or unloaded reload', async () => {
        const { state, controller, reload, unload } = syncReload()
        await vi.advanceTimersByTimeAsync(20 * MINUTE)
        controller.request()
        await flush()
        expect(unload).toHaveBeenCalledOnce()
        controller.cancel()
        expect(state.waitingSince).toBeNull()
        expect(state.screen).toBeNull()
        recordUserInput()
        await flush()
        expect(reload).not.toHaveBeenCalled()

        // The direct load started the plugins again, so a later idle change unloads them again.
        await vi.advanceTimersByTimeAsync(20 * MINUTE)
        controller.request()
        await flush()
        expect(unload).toHaveBeenCalledTimes(2)
    })
})

describe('plugin load orchestration', () => {
    it('checks idle admission inside the load mutex before clearing providers', async () => {
        const resetRegistry = vi.fn(async () => {})
        const loadV3 = vi.fn(async () => {})
        const load = createPluginLoadOrchestrator<string>({ resetRegistry, loadV3 })
        await load(['remote'], () => false)
        expect(resetRegistry).not.toHaveBeenCalled()
        expect(loadV3).not.toHaveBeenCalled()
    })

    it('does not load an obsolete remote runtime after authority replacement starts', async () => {
        const reset = deferred<void>()
        const loadV3 = vi.fn(async () => {})
        const load = createPluginLoadOrchestrator<string>({ resetRegistry: () => reset.promise, loadV3 })
        let current = true
        const pending = load(['remote'], () => true, () => current)
        await Promise.resolve()
        current = false
        reset.resolve()
        await pending
        expect(loadV3).not.toHaveBeenCalled()
    })

    it('serializes a late registry reset before a newer plugin runtime load', async () => {
        const resetStarted = deferred<void>()
        const finishReset = deferred<void>()
        const loadedV3: string[] = []
        let resets = 0
        let activeStages = 0
        let overlapped = false
        const load = createPluginLoadOrchestrator<string>({
            resetRegistry: async () => {
                activeStages++
                if (activeStages > 1) overlapped = true
                try {
                    resets++
                    if (resets === 1) {
                        resetStarted.resolve(undefined)
                        await finishReset.promise
                    }
                } finally {
                    activeStages--
                }
            },
            loadV3: async (plugins) => {
                activeStages++
                if (activeStages > 1) overlapped = true
                loadedV3.splice(0, loadedV3.length, ...plugins)
                activeStages--
            },
        })

        const disabling = load(['old-v3'])
        await resetStarted.promise
        let enablingSettled = false
        const enabling = load(['new-v3']).then(() => {
            enablingSettled = true
        })
        await Promise.resolve()
        expect(enablingSettled).toBe(false)
        finishReset.resolve(undefined)
        await disabling
        await enabling

        expect(overlapped).toBe(false)
        expect(resets).toBe(2)
        expect(loadedV3).toEqual(['new-v3'])
    })

    it('serializes an in-flight v3 load before the latest plugin runtime', async () => {
        const oldV3Started = deferred<void>()
        const finishOldV3 = deferred<void>()
        const loadedV3: string[] = []
        let activeStages = 0
        let overlapped = false
        const load = createPluginLoadOrchestrator<string>({
            resetRegistry: async () => {
                activeStages++
                if (activeStages > 1) overlapped = true
                activeStages--
            },
            loadV3: async (plugins) => {
                activeStages++
                if (activeStages > 1) overlapped = true
                try {
                    if (plugins.includes('old-v3')) {
                        oldV3Started.resolve(undefined)
                        await finishOldV3.promise
                    }
                    loadedV3.splice(0, loadedV3.length, ...plugins)
                } finally {
                    activeStages--
                }
            },
        })

        const oldLoad = load(['old-v3'])
        await oldV3Started.promise
        let latestSettled = false
        const latestLoad = load(['latest-v3']).then(() => {
            latestSettled = true
        })

        await Promise.resolve()
        expect(latestSettled).toBe(false)
        finishOldV3.resolve(undefined)
        await oldLoad
        await latestLoad

        expect(overlapped).toBe(false)
        expect(loadedV3).toEqual(['latest-v3'])
    })

    it('continues queued plugin loads after an earlier operation rejects', async () => {
        const failingV3Started = deferred<void>()
        const rejectFailingV3 = deferred<void>()
        const loadedV3: string[] = []
        const error = new Error('v3 unload failed')
        let activeStages = 0
        let overlapped = false
        const load = createPluginLoadOrchestrator<string>({
            resetRegistry: async () => undefined,
            loadV3: async (plugins) => {
                activeStages++
                if (activeStages > 1) overlapped = true
                try {
                    if (plugins.includes('failing-v3')) {
                        failingV3Started.resolve(undefined)
                        await rejectFailingV3.promise
                        throw error
                    }
                    loadedV3.splice(0, loadedV3.length, ...plugins)
                } finally {
                    activeStages--
                }
            },
        })

        const failingLoad = load(['failing-v3'])
        await failingV3Started.promise
        let recoverySettled = false
        const recoveryLoad = load(['recovered-v3']).then(() => {
            recoverySettled = true
        })

        await Promise.resolve()
        expect(recoverySettled).toBe(false)
        rejectFailingV3.resolve(undefined)
        await expect(failingLoad).rejects.toBe(error)
        await recoveryLoad

        expect(overlapped).toBe(false)
        expect(recoverySettled).toBe(true)
        expect(loadedV3).toEqual(['recovered-v3'])
    })

    it('skips the v3 load of a superseded generation', async () => {
        const resetStarted = deferred<void>()
        const finishReset = deferred<void>()
        const loadedV3: string[][] = []
        let resets = 0
        const load = createPluginLoadOrchestrator<string>({
            resetRegistry: async () => {
                resets++
                if (resets === 1) {
                    resetStarted.resolve(undefined)
                    await finishReset.promise
                }
            },
            loadV3: async (plugins) => {
                loadedV3.push([...plugins])
            },
        })

        const superseded = load(['stale-v3'])
        await resetStarted.promise
        const latest = load(['latest-v3'])
        finishReset.resolve(undefined)
        await superseded
        await latest

        expect(loadedV3).toEqual([['latest-v3']])
    })

    it.each([false, true])('settles a superseded load with the load that replaced it (latest fails: %s)', async (latestFails) => {
        const resetStarted = deferred<void>()
        const finishReset = deferred<void>()
        const latestStarted = deferred<void>()
        const finishLatest = deferred<void>()
        const error = new Error('latest load failed')
        let resets = 0
        const load = createPluginLoadOrchestrator<string>({
            resetRegistry: async () => {
                if (++resets === 1) {
                    resetStarted.resolve(undefined)
                    await finishReset.promise
                }
            },
            loadV3: async () => {
                latestStarted.resolve(undefined)
                await finishLatest.promise
                if (latestFails) throw error
            },
        })

        let supersededSettled = false
        const superseded = load(['stale-v3']).finally(() => {
            supersededSettled = true
        })
        await resetStarted.promise
        const latest = load(['latest-v3'])
        finishReset.resolve(undefined)
        await latestStarted.promise
        // Drain every queued continuation before checking that nothing settled early.
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(supersededSettled).toBe(false)

        finishLatest.resolve(undefined)
        if (latestFails) {
            await expect(latest).rejects.toBe(error)
            await expect(superseded).rejects.toBe(error)
        } else {
            await latest
            await superseded
        }
        expect(supersededSettled).toBe(true)
    })

    it('allows an awaited reentrant plugin load to queue without deadlocking its loader', async () => {
        const events: string[] = []
        const nestedComplete = deferred<void>()
        const guard = createPluginLoadReentrancyGuard((error) => {
            throw error
        })
        let load!: ReturnType<typeof createPluginLoadOrchestrator<string>>
        load = createPluginLoadOrchestrator<string>({
            resetRegistry: async () => undefined,
            loadV3: async (plugins) => {
                events.push(`start:${plugins.join(',')}`)
                await guard.runEvaluation(async () => {
                    if (plugins.includes('outer')) {
                        await guard.settle(load(['nested']))
                        events.push('outer-resumed')
                    }
                })
                events.push(`end:${plugins.join(',')}`)
                if (plugins.includes('nested')) nestedComplete.resolve(undefined)
            },
        })

        await load(['outer'])
        await nestedComplete.promise

        expect(events).toEqual([
            'start:outer',
            'outer-resumed',
            'end:outer',
            'start:nested',
            'end:nested',
        ])
    })

    it('allows an awaited reentrant load from an unload callback without deadlocking', async () => {
        const events: string[] = []
        const nestedComplete = deferred<void>()
        const guard = createPluginLoadReentrancyGuard((error) => {
            throw error
        })
        const unloads = new Set<() => Promise<void>>([
            async () => {
                await guard.settle(load(['nested']))
                events.push('unload-resumed')
            },
        ])
        let load!: ReturnType<typeof createPluginLoadOrchestrator<string>>
        load = createPluginLoadOrchestrator<string>({
            resetRegistry: async (isCurrent) => {
                events.push('reset')
                await runPluginUnloadCallbacks(unloads, isCurrent, guard)
            },
            loadV3: async (plugins) => {
                events.push(`load:${plugins.join(',')}`)
                if (plugins.includes('nested')) nestedComplete.resolve(undefined)
            },
        })

        await load([])
        await nestedComplete.promise

        expect(events).toEqual([
            'reset',
            'unload-resumed',
            'reset',
            'load:nested',
        ])
    })
})

describe('plugin unload callbacks', () => {
    it('drains every callback exactly once and reports the current generation', async () => {
        const guard = createPluginLoadReentrancyGuard((error) => {
            throw error
        })
        const calls: string[] = []
        const callbacks = new Set<() => void | Promise<void>>([
            () => { calls.push('first') },
            async () => { calls.push('second') },
        ])

        await expect(
            runPluginUnloadCallbacks(callbacks, () => true, guard),
        ).resolves.toBe(true)
        expect(calls).toEqual(['first', 'second'])
        expect(callbacks.size).toBe(0)
    })

    it('stops draining once the load generation is superseded', async () => {
        const guard = createPluginLoadReentrancyGuard((error) => {
            throw error
        })
        const later = vi.fn()
        let current = true
        const callbacks = new Set<() => void | Promise<void>>([
            () => { current = false },
            later,
        ])

        await expect(
            runPluginUnloadCallbacks(callbacks, () => current, guard),
        ).resolves.toBe(false)
        expect(later).not.toHaveBeenCalled()
        expect(callbacks.size).toBe(1)
    })
})

describe('plugin load reentrancy guard', () => {
    it('detaches a nested operation and reports its background failure', async () => {
        const failures: unknown[] = []
        const guard = createPluginLoadReentrancyGuard((error) => failures.push(error))
        const error = new Error('background load failed')
        let settled: Promise<void> | undefined

        await guard.runEvaluation(async () => {
            settled = guard.settle(Promise.reject(error))
            await settled
        })
        await Promise.resolve()

        expect(settled).toBeDefined()
        expect(failures).toEqual([error])
    })

    it('returns the operation itself outside an evaluation', async () => {
        const guard = createPluginLoadReentrancyGuard((error) => {
            throw error
        })
        const operation = Promise.resolve()

        expect(guard.settle(operation)).toBe(operation)
    })
})
