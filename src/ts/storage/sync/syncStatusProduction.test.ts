import { afterEach, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'
import type { ExternalConnectionSummary } from './external/types'
import { syncStatus, type SyncStatusSource } from './syncStatus'
import { installProductionSyncStatus } from './syncStatusProduction'

const state = vi.hoisted(() => ({ failure: undefined as unknown, paused: false, running: true, readable: true, fail: (_failure: unknown) => {} }))
vi.mock('./bindingNative', () => ({ createNativeSyncBindingBridge: () => ({ state: async () => ({ target: { kind: 'external', connectionId: 'webdav-1' } }) }) }))
vi.mock('./serverSyncProduction', () => ({ getServerSyncController: vi.fn(), retryServerSync: vi.fn() }))
vi.mock('./external/bridge', () => ({
    getExternalStorageBridge: () => ({
        getState: async () => {
            if (!state.readable) throw new Error('synthetic unreadable state')
            return {
                selection: { kind: 'external', connectionId: 'webdav-1', selectionEpoch: '0', paused: state.paused },
                connections: ['webdav-1', 'drive-2'].map(id => ({ id, purpose: id === 'webdav-1' ? 'sync' : 'backup', status: 'ready' }) as Partial<ExternalConnectionSummary>),
                jobs: [],
            }
        },
    }),
}))
vi.mock('./external/lwwProduction', () => ({
    isExternalLwwRunning: () => state.running,
    requestExternalLwwNow: vi.fn(),
    subscribeExternalLwwCatchUp(listener) { listener(new Set()); return () => {} },
    subscribeExternalLwwFailures(listener) {
        state.fail = failure => listener(new Map([['webdav-1', failure]]))
        state.fail(state.failure); return () => {}
    },
} satisfies Partial<typeof import('./external/lwwProduction')>))

let uninstall = () => {}
afterEach(() => { uninstall(); state.failure = undefined; state.paused = false; state.running = true; state.readable = true; vi.restoreAllMocks() })

it.each([
    ['pausing while its sync still runs', true, true, 'pausing'],
    ['paused once it stopped', true, false, 'paused'],
    ['not paused when only the start left it off', false, false, undefined],
] as const)('reports a stored pause of the sync target as %s', async (_, paused, running, pause) => {
    state.paused = paused; state.running = running
    uninstall = installProductionSyncStatus()
    await vi.waitFor(() => expect(get(syncStatus)).toMatchObject({ target: 'external', syncStopped: !running }))
    expect((get(syncStatus) as Extract<SyncStatusSource, { target: 'external' }>).pause).toBe(pause)
})

it.each([
    // An asset download reads every storage connection that holds a body and names the one that stopped it.
    ['another storage an asset download stopped on', { code: 'external-key-locked', status: 502, retryable: false, connectionId: 'drive-2' }, 'drive-2'],
    ['no storage for a stop on the bound one', { kind: 'repositoryKeyUnavailable' }, undefined],
    ['no storage for one that is gone', { code: 'external-reauth-required', status: 502, retryable: false, connectionId: 'drive-3' }, undefined],
])('names %s', async (_, failure, named) => {
    state.failure = failure
    uninstall = installProductionSyncStatus()
    await vi.waitFor(() => expect(get(syncStatus)).toMatchObject({ target: 'external', failure }))
    expect((get(syncStatus) as Extract<SyncStatusSource, { target: 'external' }>).remedyConnection?.id).toBe(named)
})

it('reports a new failure, and the storage it names, while the storage state cannot be read', async () => {
    const unreadable = vi.spyOn(console, 'error').mockImplementation(() => {})
    const locked = { code: 'external-key-locked', status: 502, retryable: false, connectionId: 'drive-2' }, refused = { kind: 'transient' }
    const shown = () => { const { failure, remedyConnection } = get(syncStatus) as Extract<SyncStatusSource, { target: 'external' }>; return [failure, remedyConnection?.id] }
    uninstall = installProductionSyncStatus()
    await vi.waitFor(() => expect(get(syncStatus)).toMatchObject({ target: 'external' }))
    state.readable = false
    for (const [failure, named] of [[locked, 'drive-2'], [refused, undefined]] as const) {
        unreadable.mockClear(); state.fail(failure)
        await vi.waitFor(() => expect(unreadable).toHaveBeenCalled())
        expect(shown()).toEqual([failure, named])
    }
})
