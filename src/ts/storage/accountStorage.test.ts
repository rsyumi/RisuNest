import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { language } from 'src/lang'
import { startSionywLogin } from '../sionyw.testSupport'
import type { AccountNativeAssetReadAttempt, AccountNativeOfficialWriteAttemptContext } from './accountStorage'
import {
    createNativeOfficialAccountFlowService,
    type NativeOfficialAccountFlow,
} from './sync/nativeOfficialAccountFlow'
import {
    SaveCoordinator,
    makeDatabase,
    makeStore,
    captureRoot,
} from './saveCoordinator.testSupport'

const mocks = vi.hoisted(() => {
    const cache = new Map<string, unknown>()
    const assets = new Map<string, unknown>()
    const blobAssets = new Map<string, Uint8Array>()
    const database = { account: { token: 'account-token', useSync: true }, characters: [] as any[] }
    return {
        cache,
        assets,
        blobAssets,
        database,
        fetchProtectedResource: vi.fn(),
        sionyw: { active: false, version: 0, loggingOut: false },
        loginToSionyw: vi.fn<typeof import('../sionyw')['loginToSionyw']>(),
        getSionywAccessToken: vi.fn<typeof import('../sionyw')['getSionywAccessToken']>(),
        alertConfirm: vi.fn(async (_message: string) => true),
        alertLogin: vi.fn(async () => 'new-token'),
        alertNormalWait: vi.fn(async () => undefined),
        sleep: vi.fn((milliseconds: number) => new Promise<void>((resolve) => {
            setTimeout(resolve, milliseconds)
        })),
        cachedForage: {
            getItem: vi.fn(async (key: string) => cache.get(key) ?? null),
            setItem: vi.fn(async (key: string, value: unknown) => {
                cache.set(key, value)
                return value
            }),
        },
        localforage: {
            getItem: vi.fn(async (key: string) => assets.get(key) ?? null),
            setItem: vi.fn(async (key: string, value: unknown) => {
                assets.set(key, value)
                return value
            }),
            createInstance: vi.fn(),
        },
        completeAccountUnmigration: vi.fn(),
        getUncleanablesSync: vi.fn(),
        getColdStorageItem: vi.fn(),
        getAccountColdStorageItem: vi.fn(),
        setLocalColdStorageItem: vi.fn(),
        materializePersistentDatabaseSnapshotWithRevision: vi.fn(),
        replacePersistentDatabase: vi.fn(),
        runtime: { revision: 11 },
        isTauri: false,
        alertSet: vi.fn(),
        alertClear: vi.fn(),
    }
})

mocks.localforage.createInstance.mockReturnValue(mocks.cachedForage)

vi.mock('localforage', () => ({ default: mocks.localforage }))
vi.mock('uuid', () => ({ v4: () => 'fixed-uuid' }))
vi.mock('./database.svelte', () => ({
    getDatabase: () => mocks.database,
}))
vi.mock('../alert', () => ({
    alertLogin: mocks.alertLogin,
    alertConfirm: mocks.alertConfirm,
    alertRisuServiceTOS: async () => true,
    alertNormalWait: mocks.alertNormalWait,
    alertStore: { set: mocks.alertSet },
    alertClear: mocks.alertClear,
}))
vi.mock('../stores.svelte', () => ({ DBState: { get db() { return mocks.database } } }))
vi.mock('../globalApi.svelte', () => ({
    forageStorage: { keys: vi.fn() },
    getUncleanables: vi.fn(),
    getUncleanablesSync: mocks.getUncleanablesSync,
}))
vi.mock('../sionyw', async () => (await import('../sionyw.testSupport')).sionywModule(mocks.sionyw, {
    fetchProtectedResource: mocks.fetchProtectedResource,
    loginToSionyw: mocks.loginToSionyw,
    getSionywAccessToken: mocks.getSionywAccessToken,
}))
vi.mock('../util', () => ({ sleep: mocks.sleep }))
vi.mock('./databaseRestore', async (importOriginal) => ({
    ...await importOriginal<typeof import('./databaseRestore')>(),
    completeAccountUnmigration: mocks.completeAccountUnmigration,
}))
vi.mock('./persistentDataRuntime.svelte', () => ({
    getPersistentDataRuntime: () => mocks.runtime,
    replacePersistentDatabase: mocks.replacePersistentDatabase,
    materializePersistentDatabaseSnapshotWithRevision:
        mocks.materializePersistentDatabaseSnapshotWithRevision,
}))
vi.mock('../platform', async () => (await import('../platform.testSupport')).platformModule(() => ({ runtime: mocks.isTauri ? 'tauri' : 'web', os: 'windows' })))
vi.mock('./platformBlobStore', () => ({
    resolveBlobStore: async () => ({
        read: async (key: string) => mocks.blobAssets.get(key) ?? null,
    }),
}))
vi.mock('../drive/backupAssets', () => ({
    selectLegacyBackupAssetKeys: (keys: string[]) => keys.filter((key) => key.startsWith('assets/')),
}))
vi.mock('./accountAssetAccess', () => ({
    storeActiveAsset: async (_store: unknown, key: string, bytes: Uint8Array) => {
        mocks.blobAssets.set(key, bytes.slice())
    },
}))
vi.mock('../process/coldstorage.svelte', () => ({
    getColdStorageItem: mocks.getColdStorageItem,
    getAccountColdStorageItem: mocks.getAccountColdStorageItem,
    isColdStorageBackupData: (value: unknown) => typeof value === 'object' && value !== null,
    listColdDataKeys: async () => ['cold-character-key'],
    setLocalColdStorageItem: mocks.setLocalColdStorageItem,
}))

function response(body: BodyInit | null, status = 200, headers?: HeadersInit): Response {
    return new Response(body, { status, headers })
}

async function loadStorage() {
    return await import('./accountStorage')
}

const noSionywLogin = {
    sionywVault: { read: async () => null, write: async () => {}, clear: async () => {} },
    endSionywLogin: async () => {},
}

function nativeReauthenticationFixture() {
    const service = createNativeOfficialAccountFlowService({
        credentialVault: { read: vi.fn(), write: vi.fn(async () => {}), clear: vi.fn(async () => {}) },
        ...noSionywLogin,
        adapter: { pull: vi.fn(), pin: vi.fn(), resetAccountAssociation: vi.fn() },
        initialCredential: { id: 'account-a', token: 'account-token', data: {} },
        flushPendingData: vi.fn(async () => {}), getRevision: () => 1,
        restart: vi.fn(async () => {}), setRouting: vi.fn(), clearLegacyFallback: vi.fn(),
        flushMetadata: vi.fn(async () => {}), clearMetadata: vi.fn(async () => {}), resetAccountSession: vi.fn(),
    })
    const options = { credentialRouting: {
        getAccountId: () => service.flow.getAccountId(),
        getToken: () => service.flow.getToken(),
        reauthenticate: async (result: string) => { await service.snapshotRequestReauthentication.reauthenticate(result) },
    } }
    return { service, options }
}

beforeEach(() => {
    mocks.alertSet.mockClear()
    mocks.alertClear.mockClear()
    vi.resetModules()
    mocks.fetchProtectedResource.mockReset()
    mocks.sionyw.active = false
    mocks.sionyw.version = 0
    mocks.sionyw.loggingOut = false
    mocks.loginToSionyw.mockReset().mockImplementation(async () => startSionywLogin(mocks.sionyw))
    mocks.getSionywAccessToken.mockReset().mockResolvedValue('access-1')
    mocks.alertConfirm.mockReset().mockResolvedValue(true)
    mocks.alertLogin.mockReset().mockResolvedValue('new-token')
    mocks.alertNormalWait.mockReset().mockResolvedValue(undefined)
    mocks.sleep.mockReset().mockImplementation((milliseconds: number) => new Promise<void>((resolve) => {
        setTimeout(resolve, milliseconds)
    }))
    mocks.cachedForage.getItem.mockReset().mockImplementation(async (key: string) => (
        mocks.cache.get(key) ?? null
    ))
    mocks.cachedForage.setItem.mockReset().mockImplementation(async (key: string, value: unknown) => {
        mocks.cache.set(key, value)
        return value
    })
    mocks.localforage.getItem.mockReset().mockImplementation(async (key: string) => (
        mocks.assets.get(key) ?? null
    ))
    mocks.localforage.setItem.mockReset().mockImplementation(async (key: string, value: unknown) => {
        mocks.assets.set(key, value)
        return value
    })
    mocks.cache.clear()
    mocks.assets.clear()
    mocks.blobAssets.clear()
    mocks.database.account = { token: 'account-token', useSync: true }
    mocks.database.characters = []
    mocks.completeAccountUnmigration.mockReset().mockImplementation(async (_database, dependencies) => {
        await dependencies.prepareResources()
    })
    mocks.getUncleanablesSync.mockReset().mockReturnValue([])
    mocks.getColdStorageItem.mockReset().mockResolvedValue(null)
    mocks.getAccountColdStorageItem.mockReset().mockResolvedValue({ kind: 'missing' })
    mocks.setLocalColdStorageItem.mockReset().mockResolvedValue(true)
    mocks.materializePersistentDatabaseSnapshotWithRevision.mockReset().mockResolvedValue({
        database: mocks.database,
        revision: 11,
        mutationGeneration: 17,
    })
    mocks.replacePersistentDatabase.mockReset().mockResolvedValue(undefined)
    mocks.runtime.revision = 12
    mocks.isTauri = false
    mocks.localforage.createInstance.mockReset().mockReturnValue(mocks.cachedForage)
    localStorage.clear()
    vi.spyOn(Date, 'now').mockReset().mockReturnValue(1_725_000_000_123)
})

afterEach(() => {
    vi.useRealTimers()
})

function cancellableResponse(
    status: number,
    headers?: HeadersInit,
    cancel: () => void = vi.fn(),
): { response: Response; cancel: () => void } {
    return {
        response: new Response(new ReadableStream({ cancel }), { status, headers }),
        cancel,
    }
}

describe('AccountStorage structured wire contract', () => {
    it('keeps a newer edit and account access when an unmigration download outlives its snapshot', async () => {
        vi.useFakeTimers()
        const database = makeDatabase()
        database.account = mocks.database.account as typeof database.account
        const store = makeStore()
        const coordinator = new SaveCoordinator({
            store,
            captureRoot: () => captureRoot(database),
            captureSelectedCharacter: () => database.characters[0],
            replaceDatabase: vi.fn(),
        })
        coordinator.initialize(11)
        mocks.materializePersistentDatabaseSnapshotWithRevision.mockResolvedValue({
            database: structuredClone(database),
            revision: 11,
            mutationGeneration: 0,
        })
        const actual =
            await vi.importActual<typeof import('./databaseRestore')>('./databaseRestore')
        mocks.completeAccountUnmigration.mockImplementation(actual.completeAccountUnmigration)
        mocks.replacePersistentDatabase.mockImplementation((candidate, reason, options) =>
            coordinator.replacePersistentDatabase(candidate, reason, options),
        )
        mocks.getAccountColdStorageItem.mockResolvedValue({ kind: 'present', value: { character: database.characters[0] } })
        mocks.getUncleanablesSync.mockReturnValue(['assets/remote.png'])
        let finishDownload!: (value: Response) => void
        mocks.fetchProtectedResource.mockImplementation(
            () =>
                new Promise((resolve) => {
                    finishDownload = resolve
                }),
        )
        localStorage.setItem('accountst', 'able')
        localStorage.setItem('fallbackRisuToken', JSON.stringify(database.account))
        const { unMigrationAccount } = await loadStorage()
        const operation = unMigrationAccount()
        const rejection = expect(operation).rejects.toThrow('mutation generation')
        await vi.waitFor(() => expect(mocks.fetchProtectedResource).toHaveBeenCalledOnce())
        database.username = 'Newer local edit'
        coordinator.markPersistentDataDirty(1)
        finishDownload(response(Uint8Array.of(7)))
        await rejection
        expect(database.username).toBe('Newer local edit')
        expect(database.account?.useSync).toBe(true)
        expect(mocks.database.account.useSync).toBe(true)
        expect(store.replaceFromDatabase).not.toHaveBeenCalled()
        expect(localStorage.getItem('accountst')).toBe('able')
        expect(localStorage.getItem('fallbackRisuToken')).not.toBeNull()
        expect(mocks.blobAssets.get('assets/remote.png')).toEqual(Uint8Array.of(7))
    })

    it('can retry a failed download and clears markers only after successful replacement', async () => {
        const actual =
            await vi.importActual<typeof import('./databaseRestore')>('./databaseRestore')
        mocks.completeAccountUnmigration.mockImplementation(actual.completeAccountUnmigration)
        mocks.getAccountColdStorageItem.mockResolvedValue({ kind: 'present', value: { character: {} } })
        mocks.getUncleanablesSync.mockReturnValue(['assets/retry.png'])
        mocks.fetchProtectedResource
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce(response(Uint8Array.of(8)))
        localStorage.setItem('accountst', 'able')
        localStorage.setItem('dosync', 'sync')
        localStorage.setItem('fallbackRisuToken', JSON.stringify(mocks.database.account))
        const reload = vi.spyOn(location, 'reload').mockImplementation(() => undefined)
        mocks.replacePersistentDatabase.mockImplementation(async (candidate) => {
            expect(candidate.account).toBeNull()
            expect(localStorage.getItem('accountst')).toBe('able')
            expect(mocks.blobAssets.get('assets/retry.png')).toEqual(Uint8Array.of(8))
        })
        const { unMigrationAccount } = await loadStorage()
        await expect(unMigrationAccount()).rejects.toThrow('offline')
        expect(localStorage.getItem('accountst')).toBe('able')
        expect(reload).not.toHaveBeenCalled()
        await unMigrationAccount()
        expect(localStorage.getItem('accountst')).toBeNull()
        expect(localStorage.getItem('dosync')).toBe('avoid')
        expect(localStorage.getItem('fallbackRisuToken')).toBeNull()
        expect(reload).toHaveBeenCalledOnce()
        reload.mockRestore()
    })
    it.each([true, false])(
        'publishes JSON warnings on 403 before auth handling (warn header: %s)',
        async (warn) => {
            mocks.alertLogin.mockResolvedValueOnce(JSON.stringify({ id: 'account-a', token: 'fresh-token', data: {} }))
            mocks.fetchProtectedResource
                .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 1 })))
                .mockResolvedValueOnce(
                    response(
                        JSON.stringify({ warning: 'account quota', reloadSession: true }),
                        403,
                        {
                            'content-type': 'application/json; charset=utf-8',
                            ...(warn ? { 'x-risu-status': 'warn' } : {}),
                        },
                    ),
                )
                .mockResolvedValueOnce(response('database/database.bin'))
            const { AccountStorage, AccountWarning } = await loadStorage()
            const warnings: string[] = []
            const unsubscribe = AccountWarning.subscribe((value) => warnings.push(value))
            const result = await new AccountStorage({
                databaseCache: mocks.cachedForage,
            }).writeItem(
                'database/database.bin',
                Uint8Array.of(1),
            )
            unsubscribe()
            expect(warnings).toEqual(['', 'account quota'])
            expect(result.kind).toBe(warn ? 'auth-warning' : 'written')
            expect(mocks.alertLogin).toHaveBeenCalledTimes(warn ? 0 : 1)
            expect(mocks.cachedForage.setItem).toHaveBeenCalledTimes(warn ? 0 : 2)
            expect(mocks.alertNormalWait).not.toHaveBeenCalled()
        },
    )

    it.each(['auth-warning', 'reauthentication-needed'] as const)(
        'publishes a native %s warning before returning or retrying',
        async (kind) => {
            mocks.alertLogin.mockResolvedValueOnce(JSON.stringify({ id: 'account-a', token: 'fresh-token', data: {} }))
            const { AccountStorage, AccountWarning } = await loadStorage()
            const warnings: string[] = []
            const unsubscribe = AccountWarning.subscribe((value) => warnings.push(value))
            const attempt = vi
                .fn()
                .mockResolvedValueOnce({ kind, session: 'session', warning: 'native quota' })
                .mockResolvedValueOnce({
                    kind: 'written',
                    session: 'session',
                    replacementKey: 'database/database.bin',
                    receipt: {},
                })
            await new AccountStorage().writeOfficialDatabaseFromNative(attempt)
            unsubscribe()
            expect(warnings).toEqual(['', 'native quota'])
            expect(attempt).toHaveBeenCalledTimes(kind === 'auth-warning' ? 1 : 2)
        },
    )

    it('shares an in-flight unmigration, shows progress, and preserves account markers after a conflict', async () => {
        let fail!: (error: Error) => void
        mocks.completeAccountUnmigration.mockImplementation(
            () =>
                new Promise((_resolve, reject) => {
                    fail = reject
                }),
        )
        localStorage.setItem('accountst', 'able')
        localStorage.setItem('dosync', 'sync')
        localStorage.setItem('fallbackRisuToken', JSON.stringify(mocks.database.account))
        const { unMigrationAccount, accountUnmigrationBusy } = await loadStorage()
        const busy: boolean[] = []
        const unsubscribe = accountUnmigrationBusy.subscribe((value) => busy.push(value))
        const first = unMigrationAccount()
        const second = unMigrationAccount()
        expect(first).toBe(second)
        expect(mocks.alertSet).toHaveBeenCalledWith({ type: 'wait', msg: language.accountUnmigration.preparing })
        const rejection = expect(first).rejects.toThrow('Expected mutation generation')
        await vi.waitFor(() => expect(mocks.completeAccountUnmigration).toHaveBeenCalledOnce())
        fail(new Error('Expected mutation generation'))
        await rejection
        expect(localStorage.getItem('accountst')).toBe('able')
        expect(localStorage.getItem('dosync')).toBe('sync')
        expect(localStorage.getItem('fallbackRisuToken')).not.toBeNull()
        expect(mocks.database.account.useSync).toBe(true)
        expect(mocks.alertClear).toHaveBeenCalledOnce()
        expect(mocks.alertClear.mock.invocationCallOrder[0]).toBeGreaterThan(Math.max(...mocks.alertSet.mock.invocationCallOrder))
        expect(busy).toEqual([false, true, false])
        unsubscribe()
    })
    it('passes a safe credential, save date, session, and signal to a native database attempt', async () => {
        const signal = new AbortController().signal
        const attempt = vi.fn(async () => ({
            kind: 'written' as const,
            session: 'session-42',
            replacementKey: 'database/database.bin',
            warning: null,
            reloadSession: false,
            receipt: { jobId: 'job-1' },
        }))
        const credentialRouting = {
            getAccountId: () => 'account-a',
            getToken: vi.fn(() => 'native-token'),
            reauthenticate: vi.fn(async () => undefined),
        }
        const { AccountStorage, resetAccountStorageSession } = await loadStorage()
        resetAccountStorageSession()
        const storage = new AccountStorage({
            databaseCache: mocks.cachedForage,
            assetCache: mocks.localforage,
            credentialRouting,
        })

        const result = await storage.writeOfficialDatabaseFromNative(attempt, { signal })

        expect(attempt).toHaveBeenCalledWith({
            credential: { kind: 'risu-auth', token: 'native-token' },
            session: null,
            saveDate: '1725000000123',
            signal,
            progressed: expect.any(Function),
        })
        expect(result).toEqual({
            kind: 'written',
            replacementKey: 'database/database.bin',
            receipt: { jobId: 'job-1' },
            completeReload: expect.any(Function),
        })
        await expect(result?.kind === 'auth-warning' ? undefined : result?.completeReload())
            .resolves.toBeUndefined()
        expect(mocks.alertNormalWait).not.toHaveBeenCalled()
    })

    it('declines a native database attempt before invocation when legacy authentication is unsafe', async () => {
        const attempt = vi.fn()
        const { AccountStorage } = await loadStorage()
        localStorage.setItem('ignoreRisuAuth', 'true')
        const ignoredLegacyAuth = new AccountStorage({
            credentialRouting: {
                getAccountId: () => 'account-a',
                getToken: () => 'legacy-token',
                reauthenticate: vi.fn(),
            },
        })

        await expect(ignoredLegacyAuth.writeOfficialDatabaseFromNative(attempt))
            .resolves.toBeNull()

        localStorage.removeItem('ignoreRisuAuth')
        const missingLegacyAuth = new AccountStorage({
            credentialRouting: {
                getAccountId: () => 'account-a',
                getToken: () => null,
                reauthenticate: vi.fn(),
            },
        })
        await expect(missingLegacyAuth.writeOfficialDatabaseFromNative(attempt))
            .resolves.toBeNull()
        expect(attempt).not.toHaveBeenCalled()
    })

    it('shares a native attempt session with following JavaScript account writes', async () => {
        const { AccountStorage, resetAccountStorageSession } = await loadStorage()
        resetAccountStorageSession()
        const storage = new AccountStorage({
            credentialRouting: {
                getAccountId: () => 'account-a',
                getToken: () => 'native-token',
                reauthenticate: vi.fn(),
            },
        })
        await storage.writeOfficialDatabaseFromNative(async () => ({
            kind: 'written',
            session: 'session-from-native',
            replacementKey: 'database/database.bin',
            receipt: undefined,
        }))
        mocks.fetchProtectedResource.mockResolvedValueOnce(response('assets/next.png'))

        await storage.writeItem('assets/next.png', Uint8Array.of(1))

        expect(mocks.fetchProtectedResource).toHaveBeenCalledTimes(1)
        expect(mocks.fetchProtectedResource.mock.calls[0][1].headers['x-risu-session'])
            .toBe('session-from-native')
    })

    it('passes a JavaScript-acquired session to the next native database attempt', async () => {
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 'session-from-js' }), 200, {
                'content-type': 'application/json',
            }))
            .mockResolvedValueOnce(response('assets/first.png'))
        const { AccountStorage, resetAccountStorageSession } = await loadStorage()
        resetAccountStorageSession()
        const storage = new AccountStorage({
            credentialRouting: {
                getAccountId: () => 'account-a',
                getToken: () => 'native-token',
                reauthenticate: vi.fn(),
            },
        })
        await storage.writeItem('assets/first.png', Uint8Array.of(1))
        const attempt = vi.fn(async () => ({
            kind: 'written' as const,
            session: 'session-from-js',
            replacementKey: 'database/database.bin',
            receipt: undefined,
        }))

        await storage.writeOfficialDatabaseFromNative(attempt)

        expect(attempt).toHaveBeenCalledWith(expect.objectContaining({
            session: 'session-from-js',
        }))
    })

    it('reauthenticates an ordinary native 403 and retries with fresh credentials and save date', async () => {
        let token = 'old-token'
        vi.spyOn(Date, 'now')
            .mockReturnValueOnce(1000)
            .mockReturnValueOnce(1001)
        const attempt = vi.fn()
            .mockResolvedValueOnce({
                kind: 'reauthentication-needed',
                session: 'session-42',
            })
            .mockResolvedValueOnce({
                kind: 'written',
                session: 'session-42',
                replacementKey: 'database/database.bin',
                receipt: { jobId: 'job-2' },
            })
        const credentialRouting = {
            getAccountId: () => 'account-a',
            getToken: vi.fn(() => token),
            reauthenticate: vi.fn(async () => {
                token = 'new-token'
            }),
        }
        const { AccountStorage, resetAccountStorageSession } = await loadStorage()
        resetAccountStorageSession()
        const storage = new AccountStorage({ credentialRouting })

        await expect(storage.writeOfficialDatabaseFromNative(attempt)).resolves.toEqual({
            kind: 'written',
            replacementKey: 'database/database.bin',
            receipt: { jobId: 'job-2' },
            completeReload: expect.any(Function),
        })

        expect(mocks.alertLogin).toHaveBeenCalledOnce()
        expect(credentialRouting.reauthenticate).toHaveBeenCalledWith('new-token')
        expect(attempt.mock.calls).toEqual([
            [{
                credential: { kind: 'risu-auth', token: 'old-token' },
                session: null,
                saveDate: '1000',
                signal: undefined,
                progressed: expect.any(Function),
            }],
            [{
                credential: { kind: 'risu-auth', token: 'new-token' },
                session: 'session-42',
                saveDate: '1001',
                signal: undefined,
                progressed: expect.any(Function),
            }],
        ])
    })

    it('stops native publication after three rejected reauthentication attempts', async () => {
        const credentialRouting = {
            getAccountId: () => 'account-a',
            getToken: vi.fn(() => 'native-token'),
            reauthenticate: vi.fn(async () => undefined),
        }
        const attempt = vi.fn(async () => ({
            kind: 'reauthentication-needed' as const,
            session: 'session-42',
        }))
        const { AccountStorage, resetAccountStorageSession } = await loadStorage()
        resetAccountStorageSession()
        const storage = new AccountStorage({ credentialRouting })

        await expect(storage.writeOfficialDatabaseFromNative(attempt)).rejects.toThrow(
            'Official account reauthentication was rejected too many times',
        )

        expect(attempt).toHaveBeenCalledTimes(3)
        expect(mocks.alertLogin).toHaveBeenCalledTimes(2)
        expect(credentialRouting.reauthenticate).toHaveBeenCalledTimes(2)
    })

    it('reauthenticates rejected native asset reads once and retries them with the fresh token', async () => {
        let token = 'old-token'
        const credentialRouting = {
            getAccountId: () => 'account-a',
            getToken: vi.fn(() => token),
            reauthenticate: vi.fn(async () => { token = 'new-token' }),
        }
        const attempt = vi.fn<AccountNativeAssetReadAttempt>()
            .mockResolvedValueOnce('reauthentication-needed')
            .mockResolvedValueOnce('done')
        const { AccountStorage } = await loadStorage()

        await expect(new AccountStorage({ credentialRouting }).readAssetsFromNative(attempt)).resolves.toBe('done')

        expect(mocks.alertLogin).toHaveBeenCalledOnce()
        expect(attempt.mock.calls).toEqual([
            [{ credential: { kind: 'risu-auth', token: 'old-token' }, reauthenticated: false, progressed: expect.any(Function) }],
            [{ credential: { kind: 'risu-auth', token: 'new-token' }, reauthenticated: true, progressed: expect.any(Function) }],
        ])
    })

    it.each(['missing', 'rejected again', 'not renewed'] as const)('ends native asset reads unauthenticated when the credential is %s', async ending => {
        const credentialRouting = {
            getAccountId: () => 'account-a',
            getToken: vi.fn(() => ending === 'missing' ? '' : 'native-token'),
            reauthenticate: vi.fn(async () => { if (ending === 'not renewed') throw new Error('Synthetic login failure') }),
        }
        const attempt = vi.fn<AccountNativeAssetReadAttempt>(async () => 'reauthentication-needed')
        const { AccountStorage } = await loadStorage()

        await expect(new AccountStorage({ credentialRouting }).readAssetsFromNative(attempt)).resolves.toBe('unauthenticated')

        expect(attempt).toHaveBeenCalledTimes({ missing: 0, 'rejected again': 2, 'not renewed': 1 }[ending])
        expect(mocks.alertLogin).toHaveBeenCalledTimes(ending === 'missing' ? 0 : 1)
    })

    it('aborts native asset reads while waiting for reauthentication', async () => {
        mocks.alertLogin.mockReturnValueOnce(new Promise<string>(() => {}))
        const credentialRouting = {
            getAccountId: () => 'account-a',
            getToken: vi.fn(() => 'native-token'),
            reauthenticate: vi.fn(async () => undefined),
        }
        const attempt = vi.fn<AccountNativeAssetReadAttempt>(async () => 'reauthentication-needed')
        const { AccountStorage } = await loadStorage()
        const controller = new AbortController()

        const reading = new AccountStorage({ credentialRouting }).readAssetsFromNative(attempt, { signal: controller.signal })
        await vi.waitFor(() => expect(mocks.alertLogin).toHaveBeenCalledOnce())
        controller.abort(new DOMException('Restore cancelled', 'AbortError'))

        await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
        expect(attempt).toHaveBeenCalledOnce()
    })

    it('aborts while waiting for native reauthentication without retrying after login resolves', async () => {
        let resolveLogin!: (value: string) => void
        mocks.alertLogin.mockReturnValueOnce(new Promise<string>((resolve) => {
            resolveLogin = resolve
        }))
        const credentialRouting = {
            getAccountId: () => 'account-a',
            getToken: vi.fn(() => 'old-token'),
            reauthenticate: vi.fn(async () => undefined),
        }
        const attempt = vi.fn(async () => ({
            kind: 'reauthentication-needed' as const,
            session: 'session-42',
        }))
        const { AccountStorage, resetAccountStorageSession } = await loadStorage()
        resetAccountStorageSession()
        const storage = new AccountStorage({ credentialRouting })
        const controller = new AbortController()

        const publication = storage.writeOfficialDatabaseFromNative(attempt, {
            signal: controller.signal,
        })
        await vi.waitFor(() => expect(mocks.alertLogin).toHaveBeenCalledOnce())
        controller.abort(new DOMException('Publication cancelled', 'AbortError'))

        await expect(publication).rejects.toMatchObject({ name: 'AbortError' })
        resolveLogin('new-token')
        await Promise.resolve()
        await Promise.resolve()

        expect(attempt).toHaveBeenCalledOnce()
        expect(credentialRouting.reauthenticate).not.toHaveBeenCalled()
    })

    it('preserves the shared session when a native auth outcome has no acquired session', async () => {
        let token = 'old-token'
        const credentialRouting = {
            getAccountId: () => 'account-a',
            getToken: () => token,
            reauthenticate: vi.fn(async () => {
                token = 'new-token'
            }),
        }
        const { AccountStorage, resetAccountStorageSession } = await loadStorage()
        resetAccountStorageSession()
        const storage = new AccountStorage({ credentialRouting })
        await storage.writeOfficialDatabaseFromNative(async () => ({
            kind: 'written',
            session: 'shared-session',
            replacementKey: 'database/database.bin',
            receipt: undefined,
        }))
        const attempt = vi.fn()
            .mockResolvedValueOnce({
                kind: 'reauthentication-needed',
                session: null,
            })
            .mockResolvedValueOnce({
                kind: 'written',
                session: 'shared-session',
                replacementKey: 'database/database.bin',
                receipt: undefined,
            })

        await storage.writeOfficialDatabaseFromNative(attempt)

        expect(attempt.mock.calls[1][0].session).toBe('shared-session')
    })

    it('returns a native auth warning without reauthentication', async () => {
        const credentialRouting = {
            getAccountId: () => 'account-a',
            getToken: vi.fn(() => 'native-token'),
            reauthenticate: vi.fn(async () => undefined),
        }
        const attempt = vi.fn(async () => ({
            kind: 'auth-warning' as const,
            session: 'warning-session',
        }))
        const { AccountStorage, resetAccountStorageSession } = await loadStorage()
        resetAccountStorageSession()
        const storage = new AccountStorage({ credentialRouting })

        await expect(storage.writeOfficialDatabaseFromNative(attempt)).resolves.toEqual({
            kind: 'auth-warning',
        })

        expect(attempt).toHaveBeenCalledOnce()
        expect(mocks.alertLogin).not.toHaveBeenCalled()
        expect(credentialRouting.reauthenticate).not.toHaveBeenCalled()
    })

    it('returns native not-modified success with its opaque receipt', async () => {
        const { AccountStorage, resetAccountStorageSession } = await loadStorage()
        resetAccountStorageSession()
        const storage = new AccountStorage({
            credentialRouting: {
                getAccountId: () => 'account-a',
                getToken: () => 'native-token',
                reauthenticate: vi.fn(),
            },
        })

        const result = await storage.writeOfficialDatabaseFromNative(async () => ({
            kind: 'not-modified',
            session: 'session-304',
            replacementKey: 'database/database.bin',
            receipt: { jobId: 'job-304' },
        }))

        expect(result).toEqual({
            kind: 'not-modified',
            replacementKey: 'database/database.bin',
            receipt: { jobId: 'job-304' },
            completeReload: expect.any(Function),
        })
    })

    it('publishes each native success warning through the shared deduplicated warning store', async () => {
        const { AccountStorage, AccountWarning, resetAccountStorageSession } = await loadStorage()
        resetAccountStorageSession()
        const storage = new AccountStorage({
            credentialRouting: {
                getAccountId: () => 'account-a',
                getToken: () => 'native-token',
                reauthenticate: vi.fn(),
            },
        })
        const seen: string[] = []
        const unsubscribe = AccountWarning.subscribe((value) => seen.push(value))
        const attempt = async () => ({
            kind: 'written' as const,
            session: 'warning-session',
            replacementKey: 'database/database.bin',
            warning: 'quota nearing limit',
            receipt: undefined,
        })

        await storage.writeOfficialDatabaseFromNative(attempt)
        await storage.writeOfficialDatabaseFromNative(attempt)
        unsubscribe()

        expect(seen).toEqual(['', 'quota nearing limit'])
    })

    it('adopts recovered session and warning metadata without exposing raw session accessors', async () => {
        const { AccountStorage, AccountWarning, resetAccountStorageSession } = await loadStorage()
        resetAccountStorageSession()
        const storage = new AccountStorage({
            credentialRouting: {
                getAccountId: () => 'account-a',
                getToken: () => 'native-token',
                reauthenticate: vi.fn(),
            },
        })
        const seen: string[] = []
        const unsubscribe = AccountWarning.subscribe((value) => seen.push(value))

        const recovered = storage.adoptRecoveredOfficialWrite({
            session: 'recovered-session',
            warning: 'recovered warning',
            reloadSession: false,
        })
        const attempt = vi.fn(async (_context: AccountNativeOfficialWriteAttemptContext) => ({
            kind: 'not-modified' as const,
            session: 'recovered-session',
            replacementKey: 'database/database.bin',
            receipt: undefined,
        }))
        await storage.writeOfficialDatabaseFromNative(attempt)
        await recovered.completeReload()
        unsubscribe()

        expect(attempt.mock.calls[0][0].session).toBe('recovered-session')
        expect(seen).toEqual(['', 'recovered warning'])
        expect(mocks.alertNormalWait).not.toHaveBeenCalled()
    })

    it('defers native reload-session handling until durable finalization calls the callback', async () => {
        const { AccountStorage, resetAccountStorageSession } = await loadStorage()
        resetAccountStorageSession()
        const storage = new AccountStorage({
            credentialRouting: {
                getAccountId: () => 'account-a',
                getToken: () => 'native-token',
                reauthenticate: vi.fn(),
            },
        })
        const result = await storage.writeOfficialDatabaseFromNative(async () => ({
            kind: 'written',
            session: 'reload-session',
            replacementKey: 'database/database.bin',
            reloadSession: true,
            receipt: { jobId: 'job-reload' },
        }))
        if (!result || result.kind === 'auth-warning') throw new Error('Expected native write success')
        expect(mocks.alertNormalWait).not.toHaveBeenCalled()
        let settled = false

        void result.completeReload().finally(() => {
            settled = true
        })

        await vi.waitFor(() => expect(mocks.alertNormalWait).toHaveBeenCalledOnce())
        expect(settled).toBe(false)
    })

    it('returns native capability unavailability without retrying or changing session state', async () => {
        const { AccountStorage, resetAccountStorageSession } = await loadStorage()
        resetAccountStorageSession()
        const storage = new AccountStorage({
            credentialRouting: {
                getAccountId: () => 'account-a',
                getToken: () => 'native-token',
                reauthenticate: vi.fn(),
            },
        })
        const attempt = vi.fn(async () => null)

        await expect(storage.writeOfficialDatabaseFromNative(attempt)).resolves.toBeNull()

        expect(attempt).toHaveBeenCalledOnce()
    })

    it('writes with the exact session and save-date headers', async () => {
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 42 }), 200, {
                'content-type': 'application/json',
            }))
            .mockResolvedValueOnce(response('assets/replaced.png'))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage()
        const bytes = new Uint8Array([1, 2, 3])
        const signal = new AbortController().signal

        await expect(storage.writeItem('assets/original.png', bytes, { signal })).resolves.toEqual({
            kind: 'written',
            replacementKey: 'assets/replaced.png',
        })
        expect(mocks.fetchProtectedResource.mock.calls).toEqual([
            ['/api/account/getsessionnumber', { method: 'GET', signal }],
            ['/api/account/write', {
                method: 'POST',
                body: bytes,
                headers: {
                    'content-type': 'application/octet-stream',
                    'x-risu-key': 'assets/original.png',
                    'X-Format': 'nocheck',
                    'x-risu-session': '42',
                    'x-risu-save-date': '1725000000123',
                },
                signal,
            }],
        ])
    })

    it('uses a UUID only for database reads and preserves the cached save date', async () => {
        mocks.cache.set('database/database.bin__date', '1725000000000')
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(new Uint8Array([4, 5])))
            .mockResolvedValueOnce(response(new Uint8Array([6])))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage({ databaseCache: mocks.cachedForage })

        await storage.readItem('database/database.bin')
        await storage.readItem('assets/database-icon.png')

        expect(mocks.fetchProtectedResource.mock.calls[0]).toEqual([
            '/api/account/read/64617461626173652f64617461626173652e62696e|fixed-uuid',
            {
                method: 'GET',
                headers: {
                    'x-risu-key': 'database/database.bin',
                    'x-risu-save-date': '1725000000000',
                },
            },
        ])
        expect(mocks.fetchProtectedResource.mock.calls[1][0]).toBe(
            '/api/account/read/6173736574732f64617461626173652d69636f6e2e706e67',
        )
    })

    it('distinguishes missing and cached read results', async () => {
        mocks.cache.set('database/database.bin', new Uint8Array([7, 8]))
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(null, 204))
            .mockResolvedValueOnce(response(JSON.stringify({ match: true }), 303, {
                'content-type': 'application/json',
            }))
            .mockResolvedValueOnce(response(JSON.stringify({ match: false }), 303, {
                'content-type': 'application/json',
            }))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage({ databaseCache: mocks.cachedForage })

        await expect(storage.readItem('missing')).resolves.toEqual({ kind: 'missing' })
        await expect(storage.readItem('database/database.bin')).resolves.toEqual({
            kind: 'not-modified',
            bytes: new Uint8Array([7, 8]),
        })
        await expect(storage.readItem('database/database.bin')).resolves.toEqual({ kind: 'missing' })
    })

    it('maps 304 writes to the original key and preserves wrapper compatibility', async () => {
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 7 }), 200, {
                'content-type': 'application/json',
            }))
            .mockResolvedValueOnce(response(null, 304))
            .mockResolvedValueOnce(response(null, 304))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage()

        await expect(storage.writeItem('assets/a.png', new Uint8Array())).resolves.toEqual({
            kind: 'not-modified',
            replacementKey: 'assets/a.png',
        })
        await expect(storage.setItem('assets/a.png', new Uint8Array())).resolves.toBe('assets/a.png')
    })

    it('does not parse malformed JSON bodies for body-independent statuses', async () => {
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 70 }), 200, {
                'content-type': 'application/json',
            }))
            .mockResolvedValueOnce(response(null, 304, {
                'content-type': 'application/json; charset=utf-8',
            }))
            .mockResolvedValueOnce(response('not-json', 403, {
                'content-type': 'application/json; charset=utf-8',
                'x-risu-status': 'warn',
            }))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage()

        await expect(storage.writeItem('assets/a.png', new Uint8Array())).resolves.toEqual({
            kind: 'not-modified',
            replacementKey: 'assets/a.png',
        })
        await expect(storage.writeItem('assets/b.png', new Uint8Array())).resolves.toEqual({
            kind: 'auth-warning',
        })
    })

    it('retries an ordinary 403 after login and exposes a warning 403', async () => {
        const refreshedAccount = { id: 'account-a', token: 'refreshed-token', data: {} }
        Object.assign(mocks.database.account, { id: refreshedAccount.id })
        mocks.alertLogin.mockResolvedValueOnce(JSON.stringify(refreshedAccount))
        const retryBody = cancellableResponse(403)
        const warnCancel = vi.fn(() => {
            throw new Error('cancel failed')
        })
        const warnBody = cancellableResponse(403, { 'x-risu-status': 'warn' }, warnCancel)
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 8 }), 200, {
                'content-type': 'application/json',
            }))
            .mockResolvedValueOnce(retryBody.response)
            .mockResolvedValueOnce(response('assets/retried.png'))
            .mockResolvedValueOnce(warnBody.response)
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage()

        await expect(storage.writeItem('assets/a.png', new Uint8Array([1]))).resolves.toEqual({
            kind: 'written',
            replacementKey: 'assets/retried.png',
        })
        expect(mocks.alertLogin).toHaveBeenCalledOnce()
        expect(mocks.database.account).toEqual({ ...refreshedAccount, useSync: true })
        expect(storage.auth).toBe(refreshedAccount.token)
        expect(JSON.parse(localStorage.getItem('fallbackRisuToken')!)).toEqual(mocks.database.account)
        await expect(storage.writeItem('assets/b.png', new Uint8Array([2]))).resolves.toEqual({
            kind: 'auth-warning',
        })
        expect(retryBody.cancel).toHaveBeenCalledOnce()
        expect(warnBody.cancel).toHaveBeenCalledOnce()
    })

    it.each(['', 'not-json', '{}', JSON.stringify({ id: 'account-b', token: 'other-token', data: {} })])(
        'rejects cancelled, malformed, or different-account web reauthentication without retrying',
        async (loginResult) => {
            Object.assign(mocks.database.account, { id: 'account-a' })
            const previousAccount = structuredClone(mocks.database.account)
            mocks.alertLogin.mockResolvedValueOnce(loginResult)
            mocks.fetchProtectedResource.mockResolvedValueOnce(response(null, 403))
            const { AccountStorage } = await loadStorage()

            await expect(new AccountStorage().readItem('database/database.bin')).rejects.toThrow()

            expect(mocks.database.account).toEqual(previousAccount)
            expect(localStorage.getItem('fallbackRisuToken')).toBeNull()
            expect(mocks.fetchProtectedResource).toHaveBeenCalledOnce()
        },
    )

    it.each(['logout', 'switch', 'refresh'] as const)(
        'does not apply a delayed web login after a concurrent %s',
        async (change) => {
            Object.assign(mocks.database.account, { id: 'account-a' })
            let finishLogin!: (result: string) => void
            mocks.alertLogin.mockReturnValueOnce(new Promise(resolve => { finishLogin = resolve }))
            mocks.fetchProtectedResource.mockResolvedValueOnce(response(null, 403))
            const { AccountStorage } = await loadStorage()
            const read = new AccountStorage().readItem('database/database.bin')
            const rejected = expect(read).rejects.toThrow('session changed')
            await vi.waitFor(() => expect(mocks.alertLogin).toHaveBeenCalledOnce())
            if (change === 'logout') mocks.database.account = undefined!
            else Object.assign(mocks.database.account, {
                id: change === 'switch' ? 'account-b' : 'account-a', token: 'concurrent-token',
            })
            const currentAccount = structuredClone(mocks.database.account)
            finishLogin(JSON.stringify({ id: 'account-a', token: 'delayed-token', data: {} }))

            await rejected
            expect(mocks.database.account).toEqual(currentAccount)
            expect(localStorage.getItem('fallbackRisuToken')).toBeNull()
            expect(mocks.fetchProtectedResource).toHaveBeenCalledOnce()
        },
    )

    it('rejects a web 403 after an account switch before the response arrived', async () => {
        Object.assign(mocks.database.account, { id: 'account-a' })
        let finishRequest!: (result: Response) => void
        mocks.fetchProtectedResource.mockReturnValueOnce(new Promise(resolve => { finishRequest = resolve }))
        const { AccountStorage } = await loadStorage()
        const read = new AccountStorage().readItem('database/database.bin')
        const rejected = expect(read).rejects.toThrow('session changed')
        await vi.waitFor(() => expect(mocks.fetchProtectedResource).toHaveBeenCalledOnce())
        Object.assign(mocks.database.account, {
            id: 'account-b', token: 'other-token',
        })
        finishRequest(response(null, 403))

        await rejected
        expect(mocks.database.account.token).toBe('other-token')
        expect(mocks.alertLogin).not.toHaveBeenCalled()
    })

    it.each([
        ['web', 'concurrent'], ['web', 'late'], ['native', 'concurrent'], ['native', 'late'],
    ] as const)('shares %s login and retries %s 403s with the refreshed account token', async (runtime, timing) => {
        Object.assign(mocks.database.account, { id: 'account-a' })
        const native = nativeReauthenticationFixture()
        const { service } = native
        const options = runtime === 'native' ? native.options : {}
        let finishLogin!: (result: string) => void
        let finishSecond!: (result: Response) => void
        mocks.alertLogin.mockReturnValue(new Promise(resolve => { finishLogin = resolve }))
        const tokens: string[] = []
        mocks.fetchProtectedResource.mockImplementation(async () => {
            tokens.push(runtime === 'native' ? service.flow.getToken()! : mocks.database.account.token)
            if (tokens.length === 1) return response(null, 403)
            if (tokens.length === 2) return new Promise<Response>(resolve => { finishSecond = resolve })
            return response('restored')
        })
        const { AccountStorage } = await loadStorage()
        const first = new AccountStorage(options).readItem('assets/first')
        const second = new AccountStorage(options).readItem('assets/second')
        const settled = Promise.allSettled([first, second])
        await vi.waitFor(() => expect(tokens).toHaveLength(2))
        await vi.waitFor(() => expect(mocks.alertLogin).toHaveBeenCalledOnce())
        if (timing === 'concurrent') {
            const secondResponse = cancellableResponse(403)
            finishSecond(secondResponse.response)
            await vi.waitFor(() => expect(secondResponse.cancel).toHaveBeenCalledOnce())
        }
        finishLogin(JSON.stringify({ id: 'account-a', token: 'fresh-token', data: {} }))
        await first
        if (timing === 'late') finishSecond(response(null, 403))

        expect(await settled).toEqual([
            { status: 'fulfilled', value: { kind: 'value', bytes: new TextEncoder().encode('restored') } },
            { status: 'fulfilled', value: { kind: 'value', bytes: new TextEncoder().encode('restored') } },
        ])
        expect(tokens).toEqual(['account-token', 'account-token', 'fresh-token', 'fresh-token'])
        expect(mocks.alertLogin).toHaveBeenCalledOnce()
    })

    it.each(['web', 'native'] as const)('keeps a shared %s login alive when one waiting request is aborted', async (runtime) => {
        Object.assign(mocks.database.account, { id: 'account-a' })
        const native = nativeReauthenticationFixture()
        const options = runtime === 'native' ? native.options : {}
        let finishLogin!: (result: string) => void
        mocks.alertLogin.mockReturnValue(new Promise(resolve => { finishLogin = resolve }))
        const secondResponse = cancellableResponse(403)
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(null, 403))
            .mockResolvedValueOnce(secondResponse.response)
            .mockResolvedValueOnce(response('retained'))
        const { AccountStorage } = await loadStorage()
        const controller = new AbortController()
        const first = new AccountStorage(options).readItem('assets/first', { signal: controller.signal })
        const rejected = expect(first).rejects.toThrow('cancelled')
        const second = new AccountStorage(options).readItem('assets/second')
        await vi.waitFor(() => expect(secondResponse.cancel).toHaveBeenCalledOnce())
        await vi.waitFor(() => expect(mocks.alertLogin).toHaveBeenCalled())

        controller.abort(new Error('cancelled'))
        await rejected
        finishLogin(JSON.stringify({ id: 'account-a', token: 'fresh-token', data: {} }))

        await expect(second).resolves.toEqual({ kind: 'value', bytes: new TextEncoder().encode('retained') })
        expect(runtime === 'native' ? native.service.flow.getToken() : mocks.database.account.token).toBe('fresh-token')
        expect(mocks.alertLogin).toHaveBeenCalledOnce()
    })

    it('rejects a native 403 after another account replaced the captured request account', async () => {
        const { service, options } = nativeReauthenticationFixture()
        mocks.alertLogin.mockResolvedValue(JSON.stringify({ id: 'account-b', token: 'unexpected-token', data: {} }))
        let finishRequest!: (result: Response) => void
        mocks.fetchProtectedResource
            .mockReturnValueOnce(new Promise(resolve => { finishRequest = resolve }))
            .mockResolvedValueOnce(response('other account'))
        const { AccountStorage } = await loadStorage()
        const read = new AccountStorage(options).readItem('assets/first')
        const rejected = expect(read).rejects.toThrow('session changed')
        await vi.waitFor(() => expect(mocks.fetchProtectedResource).toHaveBeenCalledOnce())
        await service.flow.login({ id: 'account-b', token: 'other-token', data: {} })
        finishRequest(response(null, 403))

        await rejected
        expect(service.flow.getAccountId()).toBe('account-b')
        expect(service.flow.getToken()).toBe('other-token')
        expect(mocks.alertLogin).not.toHaveBeenCalled()
    })

    it('retries a late native publication 403 with the token refreshed by another publication', async () => {
        const { service, options } = nativeReauthenticationFixture()
        let finishLogin!: (result: string) => void
        let finishSecond!: () => void
        mocks.alertLogin.mockReturnValue(new Promise(resolve => { finishLogin = resolve }))
        const tokens: string[] = []
        const attempt = async ({ credential }: AccountNativeOfficialWriteAttemptContext) => {
            tokens.push(credential.token)
            if (tokens.length === 2) await new Promise<void>(resolve => { finishSecond = resolve })
            return credential.token === 'account-token'
                ? { kind: 'reauthentication-needed' as const, session: null }
                : { kind: 'written' as const, session: null, replacementKey: 'database/database.bin', receipt: 'saved' }
        }
        const { AccountStorage } = await loadStorage()
        const first = new AccountStorage(options).writeOfficialDatabaseFromNative(attempt)
        const second = new AccountStorage(options).writeOfficialDatabaseFromNative(attempt)
        await vi.waitFor(() => expect(mocks.alertLogin).toHaveBeenCalledOnce())
        finishLogin(JSON.stringify({ id: 'account-a', token: 'fresh-token', data: {} }))
        await expect(first).resolves.toMatchObject({ kind: 'written', receipt: 'saved' })
        finishSecond()

        await expect(second).resolves.toMatchObject({ kind: 'written', receipt: 'saved' })
        expect(tokens).toEqual(['account-token', 'account-token', 'fresh-token', 'fresh-token'])
        expect(service.flow.getToken()).toBe('fresh-token')
        expect(mocks.alertLogin).toHaveBeenCalledOnce()
    })

    it('does not install a web credential when a waiting read is aborted', async () => {
        Object.assign(mocks.database.account, { id: 'account-a' })
        const previousAccount = structuredClone(mocks.database.account)
        let finishLogin!: (result: string) => void
        mocks.alertLogin.mockReturnValueOnce(new Promise(resolve => { finishLogin = resolve }))
        mocks.fetchProtectedResource.mockResolvedValueOnce(response(null, 403))
        const { AccountStorage } = await loadStorage()
        const controller = new AbortController()
        const read = new AccountStorage().readItem('database/database.bin', { signal: controller.signal })
        const rejected = expect(read).rejects.toThrow('cancelled')
        await vi.waitFor(() => expect(mocks.alertLogin).toHaveBeenCalledOnce())
        controller.abort(new Error('cancelled'))
        await rejected
        finishLogin(JSON.stringify({ id: 'account-a', token: 'delayed-token', data: {} }))
        await Promise.resolve()

        expect(mocks.database.account).toEqual(previousAccount)
        expect(localStorage.getItem('fallbackRisuToken')).toBeNull()
        expect(mocks.fetchProtectedResource).toHaveBeenCalledOnce()
    })

    it('aborts an asset upload while its ordinary 403 reauthentication is waiting', async () => {
        let resolveLogin!: (value: string) => void
        mocks.alertLogin.mockReturnValueOnce(new Promise<string>((resolve) => {
            resolveLogin = resolve
        }))
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 8 }), 200, {
                'content-type': 'application/json',
            }))
            .mockResolvedValueOnce(response('retry', 403))
            .mockResolvedValueOnce(response('assets/retried.png'))
        const credentialRouting = {
            getAccountId: () => 'account-a',
            getToken: vi.fn(() => 'old-token'),
            reauthenticate: vi.fn(async () => undefined),
        }
        const { AccountStorage, resetAccountStorageSession } = await loadStorage()
        resetAccountStorageSession()
        const storage = new AccountStorage({ credentialRouting })
        const controller = new AbortController()
        const aborted = new DOMException('Publication disposed', 'AbortError')

        const write = storage.writeItem('assets/a.png', Uint8Array.of(1), {
            signal: controller.signal,
        })
        await vi.waitFor(() => expect(mocks.alertLogin).toHaveBeenCalledOnce())
        controller.abort(aborted)
        resolveLogin('new-token')

        await expect(write).rejects.toBe(aborted)
        expect(credentialRouting.reauthenticate).not.toHaveBeenCalled()
        expect(mocks.fetchProtectedResource).toHaveBeenCalledTimes(2)
    })

    it('aborts an account read while its 403 reauthentication is waiting', async () => {
        let resolveLogin!: (value: string) => void
        mocks.alertLogin.mockReturnValueOnce(new Promise<string>((resolve) => {
            resolveLogin = resolve
        }))
        mocks.fetchProtectedResource.mockResolvedValueOnce(response('retry', 403))
        const credentialRouting = {
            getAccountId: () => 'account-a',
            getToken: vi.fn(() => 'old-token'),
            reauthenticate: vi.fn(async () => undefined),
        }
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage({ credentialRouting })
        const controller = new AbortController()

        const read = storage.readItem('database/database.bin', { signal: controller.signal })
        await vi.waitFor(() => expect(mocks.alertLogin).toHaveBeenCalledOnce())
        controller.abort(new DOMException('Read cancelled', 'AbortError'))

        await expect(read).rejects.toMatchObject({ name: 'AbortError' })
        resolveLogin('new-token')
        await Promise.resolve()
        await Promise.resolve()

        expect(credentialRouting.reauthenticate).not.toHaveBeenCalled()
        expect(mocks.fetchProtectedResource).toHaveBeenCalledOnce()
    })

    it('routes native reauthentication without reading or writing the legacy fallback token', async () => {
        localStorage.setItem('fallbackRisuToken', JSON.stringify({ token: 'legacy-token' }))
        const getItem = vi.spyOn(Storage.prototype, 'getItem')
        const setItem = vi.spyOn(Storage.prototype, 'setItem')
        const credentialRouting = {
            getAccountId: () => 'account-a',
            getToken: vi.fn(() => 'native-token'),
            reauthenticate: vi.fn(async () => undefined),
        }
        mocks.alertLogin.mockResolvedValueOnce(JSON.stringify({
            id: 'account-1',
            token: 'refreshed-token',
            data: { dpop_private_key: 'must-not-persist' },
        }))
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(null, 403))
            .mockResolvedValueOnce(response(new Uint8Array([9, 1])))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage({
            databaseCache: mocks.cachedForage,
            assetCache: mocks.localforage,
            credentialRouting,
        })

        await expect(storage.readItem('native-resource')).resolves.toEqual({
            kind: 'value',
            bytes: new Uint8Array([9, 1]),
        })

        expect(storage.auth).toBe('native-token')
        expect(credentialRouting.reauthenticate).toHaveBeenCalledWith(JSON.stringify({
            id: 'account-1',
            token: 'refreshed-token',
            data: { dpop_private_key: 'must-not-persist' },
        }))
        expect(getItem).not.toHaveBeenCalledWith('fallbackRisuToken')
        expect(setItem).not.toHaveBeenCalledWith('fallbackRisuToken', expect.anything())
        expect(localStorage.getItem('fallbackRisuToken')).toBe(JSON.stringify({
            token: 'legacy-token',
        }))
    })

    it('completes restore after AccountStorage reauthenticates a 403 inside the flow queue', async () => {
        const vault = {
            stored: null as unknown,
            read: vi.fn(async () => vault.stored ?? null),
            write: vi.fn(async (credential: unknown) => void (vault.stored = credential)),
            clear: vi.fn(async () => void (vault.stored = null)),
        }
        const setRouting = vi.fn()
        let flow!: NativeOfficialAccountFlow
        let reauthenticateSnapshotRequest!: (loginResult: string) => Promise<void>
        mocks.alertLogin.mockResolvedValueOnce(JSON.stringify({
            id: 'account-1',
            token: 'refreshed-token',
            data: { dpop_private_key: 'must-not-persist' },
        }))
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(null, 403))
            .mockResolvedValueOnce(response(null, 204))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage({
            databaseCache: mocks.cachedForage,
            assetCache: mocks.localforage,
            credentialRouting: {
                getAccountId: () => flow.getAccountId(),
                getToken: () => flow.getToken(),
                reauthenticate: (loginResult) => reauthenticateSnapshotRequest(loginResult),
            },
        })
        const service = createNativeOfficialAccountFlowService({
            credentialVault: vault,
            ...noSionywLogin,
            adapter: {
                pull: vi.fn(async () => {
                    await storage.readItem('database/database.bin')
                    return { kind: 'missing' as const }
                }),
                pin: vi.fn(),
                resetAccountAssociation: vi.fn(),
            },
            initialCredential: { id: 'account-1', token: 'legacy-token', data: {} },
            flushPendingData: vi.fn(async () => undefined),
            getRevision: () => 1,
            restart: vi.fn(async () => undefined),
            setRouting,
            clearLegacyFallback: vi.fn(),
            flushMetadata: vi.fn(async () => undefined),
            clearMetadata: vi.fn(async () => undefined),
            resetAccountSession: vi.fn(),
        })
        flow = service.flow
        reauthenticateSnapshotRequest = (loginResult) =>
            service.snapshotRequestReauthentication.reauthenticate(loginResult).then(() => undefined)

        await expect(flow.restore()).resolves.toEqual({ kind: 'missing' })

        expect(mocks.fetchProtectedResource).toHaveBeenCalledTimes(2)
        expect(flow.getToken()).toBe('refreshed-token')
        expect(vault.stored).toEqual({
            id: 'account-1',
            token: 'refreshed-token',
            data: {},
        })
        expect(setRouting).toHaveBeenCalledOnce()
    }, 1_000)

    it('aborts snapshot retry when a 403 returns credentials for another account', async () => {
        let flow!: NativeOfficialAccountFlow
        let reauthenticateSnapshotRequest!: (loginResult: string) => Promise<void>
        mocks.alertLogin.mockResolvedValueOnce(JSON.stringify({
            id: 'account-2',
            token: 'other-token',
            data: {},
        }))
        mocks.fetchProtectedResource.mockResolvedValueOnce(response(null, 403))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage({
            databaseCache: mocks.cachedForage,
            assetCache: mocks.localforage,
            credentialRouting: {
                getAccountId: () => flow.getAccountId(),
                getToken: () => flow.getToken(),
                reauthenticate: (loginResult) => reauthenticateSnapshotRequest(loginResult),
            },
        })
        const vault = {
            read: vi.fn(async () => null),
            write: vi.fn(async () => undefined),
            clear: vi.fn(async () => undefined),
        }
        const setRouting = vi.fn()
        const service = createNativeOfficialAccountFlowService({
            credentialVault: vault,
            ...noSionywLogin,
            adapter: {
                pull: vi.fn(async () => {
                    await storage.readItem('database/database.bin')
                    return { kind: 'missing' as const }
                }),
                pin: vi.fn(),
                resetAccountAssociation: vi.fn(),
            },
            initialCredential: { id: 'account-1', token: 'legacy-token', data: {} },
            flushPendingData: vi.fn(async () => undefined),
            getRevision: () => 1,
            restart: vi.fn(async () => undefined),
            setRouting,
            clearLegacyFallback: vi.fn(),
            flushMetadata: vi.fn(async () => undefined),
            clearMetadata: vi.fn(async () => undefined),
            resetAccountSession: vi.fn(),
        })
        flow = service.flow
        reauthenticateSnapshotRequest = (loginResult) =>
            service.snapshotRequestReauthentication.reauthenticate(loginResult).then(() => undefined)

        await expect(flow.restore()).rejects.toThrow(
            'Native official account changed during snapshot reauthentication',
        )

        expect(mocks.fetchProtectedResource).toHaveBeenCalledOnce()
        expect(flow.getToken()).toBe('legacy-token')
        expect(vault.write).not.toHaveBeenCalled()
        expect(setRouting).not.toHaveBeenCalled()
    })

    it('does not publish an account A pin after a 403 authenticates account B', async () => {
        let flow!: NativeOfficialAccountFlow
        let reauthenticateSnapshotRequest!: (loginResult: string) => Promise<void>
        mocks.alertLogin.mockResolvedValueOnce(JSON.stringify({
            id: 'account-b',
            token: 'other-token',
            data: {},
        }))
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 'session-a' }), 200, {
                'content-type': 'application/json',
            }))
            .mockResolvedValueOnce(response(null, 403))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage({
            databaseCache: mocks.cachedForage,
            assetCache: mocks.localforage,
            credentialRouting: {
                getAccountId: () => flow.getAccountId(),
                getToken: () => flow.getToken(),
                reauthenticate: (loginResult) => reauthenticateSnapshotRequest(loginResult),
            },
        })
        const vault = {
            read: vi.fn(async () => null),
            write: vi.fn(async () => undefined),
            clear: vi.fn(async () => undefined),
        }
        const setRouting = vi.fn()
        const publication = {
            publish: vi.fn(async () => {
                await storage.writeItem('database/database.bin', Uint8Array.of(1))
            }),
            dispose: vi.fn(async () => undefined),
        }
        const service = createNativeOfficialAccountFlowService({
            credentialVault: vault,
            ...noSionywLogin,
            adapter: {
                pull: vi.fn(),
                pin: vi.fn(async () => publication),
                resetAccountAssociation: vi.fn(),
            },
            initialCredential: { id: 'account-a', token: 'legacy-token', data: {} },
            flushPendingData: vi.fn(async () => undefined),
            getRevision: () => 1,
            restart: vi.fn(async () => undefined),
            setRouting,
            clearLegacyFallback: vi.fn(),
            flushMetadata: vi.fn(async () => undefined),
            clearMetadata: vi.fn(async () => undefined),
            resetAccountSession: vi.fn(),
        })
        flow = service.flow
        reauthenticateSnapshotRequest = (loginResult) =>
            service.snapshotRequestReauthentication.reauthenticate(loginResult).then(() => undefined)

        await expect(flow.publish()).rejects.toThrow(
            'Native official account changed during snapshot reauthentication',
        )

        expect(publication.publish).toHaveBeenCalledOnce()
        expect(publication.dispose).toHaveBeenCalledOnce()
        expect(mocks.fetchProtectedResource).toHaveBeenCalledTimes(2)
        expect(flow.getToken()).toBe('legacy-token')
        expect(vault.write).not.toHaveBeenCalled()
        expect(setRouting).not.toHaveBeenCalled()
    })

    it('does not let an external asset 403 resurrect credentials after queued logout', async () => {
        let flow!: NativeOfficialAccountFlow
        mocks.alertLogin.mockResolvedValueOnce(JSON.stringify({
            id: 'account-1',
            token: 'refreshed-token',
            data: {},
        }))
        mocks.fetchProtectedResource.mockResolvedValueOnce(response(null, 403))
        const { AccountStorage } = await loadStorage()
        const liveStorage = new AccountStorage({
            databaseCache: mocks.cachedForage,
            assetCache: mocks.localforage,
            credentialRouting: {
                getAccountId: () => flow.getAccountId(),
                getToken: () => flow.getToken(),
                reauthenticate: (loginResult) =>
                    flow.reauthenticate(loginResult).then(() => undefined),
            },
        })
        const vault = {
            stored: { id: 'account-1', token: 'legacy-token', data: {} } as unknown,
            read: vi.fn(async () => vault.stored ?? null),
            write: vi.fn(async (credential: unknown) => void (vault.stored = credential)),
            clear: vi.fn(async () => void (vault.stored = null)),
        }
        let resolvePull: (result: { kind: 'missing' }) => void = () => undefined
        const pull = vi.fn(async () => new Promise<{ kind: 'missing' }>((resolve) => {
            resolvePull = resolve
        }))
        const setRouting = vi.fn()
        const service = createNativeOfficialAccountFlowService({
            credentialVault: vault,
            ...noSionywLogin,
            adapter: {
                pull,
                pin: vi.fn(),
                resetAccountAssociation: vi.fn(),
            },
            initialCredential: { id: 'account-1', token: 'legacy-token', data: {} },
            flushPendingData: vi.fn(async () => undefined),
            getRevision: () => 1,
            restart: vi.fn(async () => undefined),
            setRouting,
            clearLegacyFallback: vi.fn(),
            flushMetadata: vi.fn(async () => undefined),
            clearMetadata: vi.fn(async () => undefined),
            resetAccountSession: vi.fn(),
        })
        flow = service.flow

        const restore = flow.restore()
        await vi.waitFor(() => expect(pull).toHaveBeenCalledOnce())
        const logout = flow.logout()
        const liveRead = liveStorage.readItem('assets/live.png')
        await vi.waitFor(() => expect(mocks.alertLogin).toHaveBeenCalledOnce())
        resolvePull({ kind: 'missing' })

        await expect(restore).resolves.toEqual({ kind: 'missing' })
        await expect(logout).resolves.toBeUndefined()
        await expect(liveRead).rejects.toMatchObject({ kind: 'account-changed' })
        expect(flow.getToken()).toBeNull()
        expect(vault.stored).toBeNull()
        expect(setRouting).toHaveBeenCalledTimes(1)
        expect(setRouting).toHaveBeenCalledWith(null)
    }, 1_000)

    it('does not reuse account A session headers after logout and account B login', async () => {
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 'session-a' }), 200, {
                'content-type': 'application/json',
            }))
            .mockResolvedValueOnce(response('assets/a.png'))
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 'session-b' }), 200, {
                'content-type': 'application/json',
            }))
            .mockResolvedValueOnce(response('assets/b.png'))
        const { AccountStorage, resetAccountStorageSession } = await loadStorage()
        resetAccountStorageSession()
        const { createNativeOfficialAccountFlow } = await import('./sync/nativeOfficialAccountFlow')
        const flow = createNativeOfficialAccountFlow({
            credentialVault: {
                read: vi.fn(async () => null),
                write: vi.fn(async () => undefined),
                clear: vi.fn(async () => undefined),
            },
            ...noSionywLogin,
            adapter: {
                pull: vi.fn(),
                pin: vi.fn(),
                resetAccountAssociation: vi.fn(),
            },
            initialCredential: { id: 'account-a', token: 'token-a', data: {} },
            flushPendingData: vi.fn(async () => undefined),
            getRevision: () => 1,
            restart: vi.fn(async () => undefined),
            setRouting: vi.fn(),
            clearLegacyFallback: vi.fn(),
            flushMetadata: vi.fn(async () => undefined),
            clearMetadata: vi.fn(async () => undefined),
            resetAccountSession: resetAccountStorageSession,
        })
        const storage = new AccountStorage({
            databaseCache: mocks.cachedForage,
            assetCache: mocks.localforage,
            credentialRouting: {
                getAccountId: () => flow.getAccountId(),
                getToken: () => flow.getToken(),
                reauthenticate: (loginResult) =>
                    flow.reauthenticate(loginResult).then(() => undefined),
            },
        })

        await storage.writeItem('assets/a.png', Uint8Array.of(1))
        await flow.logout()
        await flow.login({ id: 'account-b', token: 'token-b', data: {} })
        await storage.writeItem('assets/b.png', Uint8Array.of(2))

        expect(mocks.fetchProtectedResource).toHaveBeenCalledTimes(4)
        expect(mocks.fetchProtectedResource.mock.calls[1][1].headers['x-risu-session'])
            .toBe('session-a')
        expect(mocks.fetchProtectedResource.mock.calls[3][1].headers['x-risu-session'])
            .toBe('session-b')
    })

    it('does not mutate the database cache for warning or failed writes', async () => {
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 80 }), 200, {
                'content-type': 'application/json',
            }))
            .mockResolvedValueOnce(response('warn', 403, { 'x-risu-status': 'warn' }))
            .mockResolvedValueOnce(response('failed', 500))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage()
        const bytes = new Uint8Array([8, 0])

        await expect(storage.writeItem('database/database.bin', bytes)).resolves.toEqual({
            kind: 'auth-warning',
        })
        await expect(storage.writeItem('database/database.bin', bytes)).rejects.toBe('failed')

        expect(mocks.cachedForage.setItem).not.toHaveBeenCalled()
        expect(mocks.cache.size).toBe(0)
    })

    it.each([
        ['database/database.bin', '', 'database/database.bin'],
        ['database/database.bin', ' \r\n\t', ' \r\n\t'],
        ['assets/original.png', '', ''],
        ['assets/original.png', ' \r\n\t', ' \r\n\t'],
    ])('handles an empty non-JSON write response for %s (%j)', async (key, body, replacementKey) => {
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 81 })))
            .mockResolvedValueOnce(response(new TextEncoder().encode(body)))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage({ databaseCache: mocks.cachedForage })
        const bytes = Uint8Array.of(8, 1)

        await expect(storage.writeItem(key, bytes)).resolves.toEqual({
            kind: 'written',
            replacementKey,
        })
        if (key === 'database/database.bin') {
            expect(mocks.cache.get(key)).toEqual(bytes)
            expect(mocks.cache.get(`${key}__date`)).toBe('1725000000123')
        }
    })

    it.each(['', ' \r\n\t'])('rejects an empty JSON database write response (%j)', async (body) => {
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 81 })))
            .mockResolvedValueOnce(response(body, 200, { 'content-type': 'application/json' }))
        const { AccountStorage } = await loadStorage()

        await expect(new AccountStorage().writeItem('database/database.bin', Uint8Array.of(8, 1)))
            .rejects.toBeInstanceOf(SyntaxError)
        expect(mocks.cache.size).toBe(0)
    })

    it('awaits both database cache updates after a successful write', async () => {
        mocks.alertLogin.mockResolvedValueOnce(JSON.stringify({ id: 'account-a', token: 'fresh-token', data: {} }))
        const pending: Array<() => void> = []
        mocks.cachedForage.setItem.mockImplementation((key: string, value: unknown) => (
            new Promise((resolve) => pending.push(() => {
                mocks.cache.set(key, value)
                resolve(value)
            }))
        ))
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 81 }), 200, {
                'content-type': 'application/json',
            }))
            .mockResolvedValueOnce(response('retry', 403))
            .mockResolvedValueOnce(response('database/database.bin'))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage({ databaseCache: mocks.cachedForage })
        const bytes = new Uint8Array([8, 1])
        let settled = false

        const write = storage.writeItem('database/database.bin', bytes).finally(() => {
            settled = true
        })
        await vi.waitFor(() => expect(pending).toHaveLength(1))
        expect(mocks.alertLogin).toHaveBeenCalledOnce()
        expect(settled).toBe(false)
        pending.shift()!()
        await vi.waitFor(() => expect(pending).toHaveLength(1))
        expect(settled).toBe(false)
        pending.shift()!()

        await expect(write).resolves.toEqual({
            kind: 'written',
            replacementKey: 'database/database.bin',
        })
        expect(mocks.cache.get('database/database.bin')).toEqual(bytes)
        expect(mocks.cache.get('database/database.bin__date')).toBe('1725000000123')
    })

    it('publishes each successful JSON warning once without turning it into a failure', async () => {
        const warningBody = JSON.stringify({ warning: 'quota nearing limit' })
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 9 }), 200, {
                'content-type': 'application/json',
            }))
            .mockResolvedValueOnce(response(warningBody, 200, {
                'content-type': 'Application/JSON; Charset=UTF-8',
            }))
            .mockResolvedValueOnce(response(warningBody, 200, {
                'content-type': 'application/json; charset=utf-8',
            }))
        const { AccountStorage, AccountWarning } = await loadStorage()
        const seen: string[] = []
        const unsubscribe = AccountWarning.subscribe((value) => seen.push(value))
        const storage = new AccountStorage()

        await expect(storage.writeItem('database/database.bin', new Uint8Array([1]))).resolves.toEqual({
            kind: 'written',
            replacementKey: warningBody,
        })
        await storage.writeItem('database/database.bin', new Uint8Array([1]))
        unsubscribe()

        expect(seen).toEqual(['', 'quota nearing limit'])
    })

    it('keeps reload-session writes pending after scheduling the existing alert', async () => {
        vi.useFakeTimers()
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 10 }), 200, {
                'content-type': 'application/json',
            }))
            .mockResolvedValueOnce(response(JSON.stringify({ reloadSession: true }), 200, {
                'content-type': 'application/json; charset=utf-8',
            }))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage()
        let settled = false

        void storage.writeItem('database/database.bin', new Uint8Array([1])).finally(() => {
            settled = true
        })
        await vi.waitFor(() => expect(mocks.alertNormalWait).toHaveBeenCalledOnce())
        await vi.advanceTimersByTimeAsync(100_000_001)
        expect(settled).toBe(false)
        expect(mocks.sleep).not.toHaveBeenCalled()
    })

    it('reports cumulative progress and preserves compatibility buffers', async () => {
        const signal = new AbortController().signal
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array([1, 2]))
                controller.enqueue(new Uint8Array([3, 4]))
                controller.close()
            },
        })
        mocks.fetchProtectedResource.mockResolvedValueOnce(new Response(stream, {
            status: 200,
            headers: { 'x-body-size': '4' },
        }))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage()
        const progress: number[] = []

        await expect(storage.readItem('database/database.bin', {
            signal,
            progress: (ratio) => progress.push(ratio),
        })).resolves.toEqual({ kind: 'value', bytes: new Uint8Array([1, 2, 3, 4]) })
        expect(mocks.fetchProtectedResource.mock.calls[0][1].signal).toBe(signal)
        expect(progress).toEqual([0.5, 1])

        mocks.fetchProtectedResource.mockResolvedValueOnce(response(new Uint8Array([5, 6])))
        await expect(storage.getItem('database/database.bin')).resolves.toEqual(Buffer.from([5, 6]))
    })

    it('maps structured missing and auth-warning results through compatibility wrappers', async () => {
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(null, 204))
            .mockResolvedValueOnce(response(JSON.stringify({ sessionNumber: 11 }), 200, {
                'content-type': 'application/json',
            }))
            .mockResolvedValueOnce(response('warn', 403, { 'x-risu-status': 'warn' }))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage()

        await expect(storage.getItem('missing')).resolves.toBeNull()
        await expect(storage.setItem('database/database.bin', new Uint8Array([1]))).resolves.toBeUndefined()
    })

    it('fails a 303 cache match when the cached bytes are missing', async () => {
        mocks.fetchProtectedResource.mockResolvedValueOnce(response(
            JSON.stringify({ match: true }),
            303,
            { 'content-type': 'application/json' },
        ))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage()

        await expect(storage.readItem('database/database.bin')).rejects.toThrow(
            'Cached account bytes are missing for database/database.bin',
        )
    })

    it('uses injected native caches without creating or accessing LocalForage', async () => {
        mocks.localforage.createInstance.mockClear()
        const databaseCache = {
            getItem: vi.fn(async () => null),
            setItem: vi.fn(async () => undefined),
        }
        const assetCache = {
            getItem: vi.fn(async () => null),
            setItem: vi.fn(async () => undefined),
        }
        mocks.fetchProtectedResource.mockResolvedValueOnce(response(new Uint8Array([4, 2])))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage({ databaseCache, assetCache })

        await expect(storage.readItem('assets/native.png')).resolves.toEqual({
            kind: 'value',
            bytes: new Uint8Array([4, 2]),
        })

        expect(assetCache.getItem).toHaveBeenCalledWith('assets/native.png')
        expect(assetCache.setItem).toHaveBeenCalledOnce()
        expect(mocks.localforage.createInstance).not.toHaveBeenCalled()
        expect(mocks.localforage.getItem).not.toHaveBeenCalled()
        expect(mocks.localforage.setItem).not.toHaveBeenCalled()
    })

    it('cancels an ignored read 403 body before retrying', async () => {
        mocks.alertLogin.mockResolvedValueOnce(JSON.stringify({ id: 'account-a', token: 'fresh-token', data: {} }))
        const forbidden = cancellableResponse(403)
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(forbidden.response)
            .mockResolvedValueOnce(response(new Uint8Array([9])))
        const { AccountStorage } = await loadStorage()
        const storage = new AccountStorage()

        await expect(storage.readItem('plain-key')).resolves.toEqual({
            kind: 'value',
            bytes: new Uint8Array([9]),
        })
        expect(forbidden.cancel).toHaveBeenCalledOnce()
    })

    it.each([401, 403])('stops a native asset read when HTTP %s persists after one authentication', async status => {
        const { options } = nativeReauthenticationFixture()
        mocks.alertLogin.mockResolvedValue(JSON.stringify({ id: 'account-a', token: 'fresh-token', data: {} }))
        mocks.fetchProtectedResource
            .mockResolvedValueOnce(response(null, status))
            .mockResolvedValueOnce(response(null, status))
            .mockRejectedValue(new Error('Unexpected third request'))
        const { AccountStorage, AccountReadError } = await loadStorage()
        const result = new AccountStorage(options).readItem('assets/blocked')
        await expect(result).rejects.toBeInstanceOf(AccountReadError)
        await expect(result).rejects.toMatchObject({ kind: 'http', status })
        expect(mocks.alertLogin).toHaveBeenCalledOnce()
    })

    it('classifies an account change during native asset reauthentication as an ownership change', async () => {
        const { service, options } = nativeReauthenticationFixture()
        mocks.fetchProtectedResource.mockResolvedValueOnce(response(null, 403))
        mocks.alertLogin.mockImplementationOnce(async () => {
            await service.flow.login({ id: 'account-b', token: 'other-token', data: {} })
            return JSON.stringify({ id: 'account-a', token: 'fresh-token', data: {} })
        })
        const { AccountStorage } = await loadStorage()
        await expect(new AccountStorage(options).readItem('assets/failure')).rejects.toMatchObject({ kind: 'account-changed' })
    })

    it.each([429, 503, 404].flatMap(status => ['assets/failure', 'assets\\failure'].map(key => ({ status, key }))))('preserves HTTP $status and Retry-After for $key', async ({ status, key }) => {
        const { options } = nativeReauthenticationFixture()
        mocks.fetchProtectedResource.mockResolvedValueOnce(response('synthetic error', status, { 'Retry-After': '120' }))
        const { AccountStorage } = await loadStorage()
        await expect(new AccountStorage(options).readItem(key)).rejects.toMatchObject({ kind: 'http', status, retryAfter: '120' })
    })
    it('caches and measures a legacy asset read without changing its server key', async () => {
        const { options } = nativeReauthenticationFixture()
        const key = 'assets\\legacy.gif'
        const bytes = Uint8Array.of(1, 2, 3)
        const cached = new Map<string, ArrayBuffer>()
        const assetCache = {
            getItem: async (key: string) => cached.get(key) ?? null,
            setItem: async (key: string, value: ArrayBuffer) => { cached.set(key, value) },
        }
        mocks.fetchProtectedResource.mockResolvedValueOnce(response(bytes))
        const { AccountStorage } = await loadStorage()
        const onBytes = vi.fn()
        const storage = new AccountStorage({ ...options, assetCache })
        expect(await storage.readItem(key, { onBytes })).toEqual({ kind: 'value', bytes })
        expect(new Uint8Array(cached.get(key)!)).toEqual(bytes)
        expect(onBytes.mock.calls.flat()).toEqual([3])
        expect(mocks.fetchProtectedResource.mock.calls[0]?.[1]?.headers).toMatchObject({ 'x-risu-key': key })
        expect(await storage.readItem(key)).toEqual({ kind: 'value', bytes })
    })
    it.each(['get', 'set'])('classifies a native asset cache %s failure as local storage failure', async action => {
        const { options } = nativeReauthenticationFixture()
        const assetCache = {
            getItem: async () => { if (action === 'get') throw new Error('synthetic storage failure'); return null },
            setItem: async () => { throw new Error('synthetic quota failure') },
        }
        mocks.fetchProtectedResource.mockResolvedValueOnce(response(Uint8Array.of(1)))
        const { AccountStorage } = await loadStorage()
        await expect(new AccountStorage({ ...options, assetCache }).readItem('assets/failure')).rejects.toMatchObject({ kind: 'local' })
        expect(mocks.alertLogin).not.toHaveBeenCalled()
    })

    it('unmigrates assets referenced by the account cold character before disabling account', async () => {
        const officialCold = {
            character: {
                type: 'character',
                chaId: 'cold-character',
                additionalAssets: [['official', 'assets/account-cold-only.png']],
            },
        }
        mocks.database.characters = [{
            type: 'character',
            chaId: 'catalog-only',
            chats: [],
        }]
        const authoritativeDatabase = {
            account: mocks.database.account,
            characters: [{
            type: 'character',
            chaId: 'cold-character',
            coldstorage: 'cold-character-key',
            chats: [],
        }],
        }
        mocks.materializePersistentDatabaseSnapshotWithRevision.mockResolvedValue({
            database: authoritativeDatabase,
            revision: 11,
            mutationGeneration: 17,
        })
        mocks.getAccountColdStorageItem.mockResolvedValue({ kind: 'present', value: officialCold })
        mocks.getUncleanablesSync.mockImplementation((_database, _mode, options) => (
            options.chars.flatMap((character: any) => (
                character.additionalAssets?.map((asset: string[]) => asset[1]) ?? []
            ))
        ))
        mocks.fetchProtectedResource.mockResolvedValue(response(new Uint8Array([7, 6, 5])))
        const events: string[] = []
        mocks.completeAccountUnmigration.mockImplementation(async (_database, dependencies) => {
            const candidate = structuredClone({ ..._database, account: null })
            await dependencies.prepareResources(candidate)
            await dependencies.replaceDatabase(candidate, 'account-unmigration')
            events.push('disable-account')
        })
        const { unMigrationAccount } = await loadStorage()

        await unMigrationAccount()

        expect(mocks.materializePersistentDatabaseSnapshotWithRevision).toHaveBeenCalledWith(
            'account-unmigration',
            { includePluginStorageValues: true },
        )
        expect(mocks.completeAccountUnmigration).toHaveBeenCalledWith(
            authoritativeDatabase,
            expect.any(Object),
        )
        expect(mocks.replacePersistentDatabase).toHaveBeenCalledWith(
            expect.objectContaining({ account: null }),
            'account-unmigration',
            {
                authoritative: true,
                expectedRevision: 11,
                expectedMutationGeneration: 17,
            },
        )
        expect(mocks.getAccountColdStorageItem).toHaveBeenCalledWith('cold-character-key')
        expect(mocks.blobAssets.get('assets/account-cold-only.png')).toEqual(
            new Uint8Array([7, 6, 5]),
        )
        const replaced = mocks.replacePersistentDatabase.mock.calls[0][0]
        expect(replaced.characters[0].coldstorage).toBeUndefined()
        expect(replaced.characters[0].additionalAssets).toEqual(
            officialCold.character.additionalAssets,
        )
        expect(events).toEqual(['disable-account'])
    })

    it('rejects legacy account unmigration on native before reading any legacy storage', async () => {
        mocks.isTauri = true
        const { unMigrationAccount } = await loadStorage()

        await expect(unMigrationAccount()).rejects.toThrow(
            'Account unmigration is only available on the web',
        )

        expect(mocks.materializePersistentDatabaseSnapshotWithRevision).not.toHaveBeenCalled()
        expect(mocks.localforage.createInstance).not.toHaveBeenCalled()
    })
})

describe('a Sionyw login behind the account storage', () => {
    const databaseKey = 'database/database.bin'
    const moved = () => response(null, 403, { 'x-risu-status': 'moved' })

    async function sionywStorage(options: import('./accountStorage').AccountStorageOptions = {}) {
        const loaded = await loadStorage()
        loaded.resetAccountStorageSession()
        const { SionywLoginRequiredError, requestSionywRelogin } = await import('./accountRequest')
        const { SionywAccessError } = await import('../sionyw')
        return { storage: new loaded.AccountStorage(options), SionywLoginRequiredError, SionywAccessError, requestSionywRelogin }
    }
    const written = (session: string | null = null) => ({
        kind: 'written' as const, session, replacementKey: databaseKey, receipt: { jobId: 'job' },
    })
    const jobError = (code: string) => Object.assign(new Error(code), { code })
    /** Serves the moved answer until a Sionyw login exists. */
    function movedAccount(serve: (url: string, init: RequestInit) => Response) {
        const requests: { url: string; session: string | null; active: boolean }[] = []
        mocks.fetchProtectedResource.mockImplementation(async (url: string, init: RequestInit) => {
            requests.push({ url, session: new Headers(init.headers).get('x-risu-session'), active: mocks.sionyw.active })
            return mocks.sionyw.active ? serve(url, init) : moved()
        })
        return requests
    }

    it('logs in with Sionyw when the session request or the write says the account has moved', async () => {
        const { storage } = await sionywStorage()
        let sessions = 0
        const requests = movedAccount((url) => url.endsWith('getsessionnumber')
            ? Response.json({ sessionNumber: ++sessions }) : response(''))
        await expect(storage.writeItem(databaseKey, Uint8Array.of(1))).resolves.toMatchObject({ kind: 'written' })
        expect(requests).toEqual([
            { url: '/api/account/getsessionnumber', session: null, active: false },
            { url: '/api/account/getsessionnumber', session: null, active: true },
            { url: '/api/account/write', session: '1', active: true },
        ])


        // The account moves between two writes, so the session number belongs to the old login.
        mocks.sionyw.active = false
        await expect(storage.writeItem(databaseKey, Uint8Array.of(2))).resolves.toMatchObject({ kind: 'written' })
        expect(requests.slice(3)).toEqual([
            { url: '/api/account/write', session: '1', active: false },
            { url: '/api/account/getsessionnumber', session: null, active: true },
            { url: '/api/account/write', session: '2', active: true },
        ])
        expect(mocks.alertLogin).not.toHaveBeenCalled()
        expect(mocks.alertConfirm.mock.calls).toEqual([[language.risuNest.account.sionywMoved], [language.risuNest.account.sionywMoved]])
    })

    it('does not keep a session number for a login that finished after it was asked for', async () => {
        const { storage } = await sionywStorage()
        startSionywLogin(mocks.sionyw)
        const requests = movedAccount((url) => {
            if (!url.endsWith('getsessionnumber')) return response('')
            const sessionNumber = `login ${mocks.sionyw.version}`
            if (mocks.sionyw.version === 1) startSionywLogin(mocks.sionyw)
            return Response.json({ sessionNumber })
        })
        await storage.writeItem(databaseKey, Uint8Array.of(1))
        await storage.writeItem(databaseKey, Uint8Array.of(2))
        expect(requests.map(({ session }) => session)).toEqual([null, 'login 1', null, 'login 2'])

        // The same for the number a native job was given.
        await storage.writeOfficialDatabaseFromNative(async () => { startSionywLogin(mocks.sionyw); return written('of the job') })
        await storage.writeItem(databaseKey, Uint8Array.of(3))
        expect(requests.slice(4).map(({ session }) => session)).toEqual([null, 'login 3'])
    })

    it('reads a moved account after one shared login', async () => {
        const { storage } = await sionywStorage()
        movedAccount(() => response(Uint8Array.of(4)))

        const results = await Promise.all([storage.readItem(databaseKey), storage.readItem('remotes/synthetic.bin')])

        expect(results.map((result) => result.kind)).toEqual(['value', 'value'])
        expect(mocks.alertConfirm).toHaveBeenCalledOnce()
        expect(mocks.loginToSionyw).toHaveBeenCalledOnce()
    })

    it('asks once and then fails background requests with the same message while the login is declined', async () => {
        const { storage, SionywLoginRequiredError } = await sionywStorage()
        mocks.alertConfirm.mockResolvedValue(false)
        const requests = movedAccount(() => response(''))

        await expect(storage.writeItem(databaseKey, Uint8Array.of(1))).rejects.toBeInstanceOf(SionywLoginRequiredError)
        await expect(storage.readItem(databaseKey)).rejects.toThrow(language.risuNest.account.sionywRequired)

        expect(requests).toHaveLength(2)
        expect(mocks.alertConfirm).toHaveBeenCalledOnce()
        expect(mocks.alertLogin).not.toHaveBeenCalled()
    })

    it.each(['getsessionnumber', 'write', 'read'])('asks for a new login when a %s request of a Sionyw login gets a 401', async (refused) => {
        const { storage } = await sionywStorage()
        mocks.sionyw.active = true
        mocks.fetchProtectedResource.mockImplementation(async (url: string) => {
            if (mocks.sionyw.version === 0 && url.includes(refused)) return response('refused', 401)
            return url.endsWith('getsessionnumber') ? Response.json({ sessionNumber: 1 }) : response('')
        })

        await expect(refused === 'read' ? storage.readItem(databaseKey) : storage.writeItem(databaseKey, Uint8Array.of(1)))
            .resolves.toMatchObject({ kind: refused === 'read' ? 'value' : 'written' })

        expect(mocks.alertConfirm).toHaveBeenCalledExactlyOnceWith(language.risuNest.account.sionywExpired)
        expect(mocks.alertLogin).not.toHaveBeenCalled()
    })

    it('reports a 401 for a legacy login without asking for a login', async () => {
        const { storage } = await sionywStorage()
        mocks.fetchProtectedResource.mockImplementation(async () => response('refused', 401))

        await expect(storage.writeItem(databaseKey, Uint8Array.of(1))).rejects.toBe('refused')
        await expect(storage.readItem(databaseKey)).rejects.toBe('refused')

        expect(mocks.alertConfirm).not.toHaveBeenCalled()
        expect(mocks.alertLogin).not.toHaveBeenCalled()
    })

    it.each([
        ['write', 403], ['read', 403], ['write', 401], ['read', 401],
    ] as const)('ends a %s that is refused with a %s again right after the login', async (operation, status) => {
        const { storage, SionywLoginRequiredError } = await sionywStorage()
        mocks.sionyw.active = status === 401
        mocks.fetchProtectedResource.mockImplementation(async () => status === 401 ? response(null, 401) : moved())

        await expect(operation === 'write' ? storage.writeItem(databaseKey, Uint8Array.of(1)) : storage.readItem(databaseKey))
            .rejects.toBeInstanceOf(SionywLoginRequiredError)

        expect(mocks.fetchProtectedResource).toHaveBeenCalledTimes(2)
        expect(mocks.loginToSionyw).toHaveBeenCalledOnce()
    })

    it.each([
        [false, 403], [true, 403], [true, 401],
    ])('takes the legacy login the user picks on the Sionyw page (after an ended Sionyw login: %s, refused with a %s)', async (ended, status) => {
        const { storage } = await sionywStorage()
        mocks.sionyw.active = ended
        mocks.database.account = {
            id: 'account-a', token: ended ? '' : 'old', data: {}, useSync: true, ...(ended ? { sionyw: true } : {}),
        } as unknown as typeof mocks.database.account
        mocks.loginToSionyw.mockResolvedValue('legacy')
        mocks.alertLogin.mockResolvedValue(JSON.stringify({ id: 'account-a', token: 'fresh', data: {} }))
        mocks.fetchProtectedResource.mockImplementation(async () => mocks.database.account.token === 'fresh' ? response(Uint8Array.of(1))
            : status === 401 ? response(null, 401) : moved())

        await expect(storage.readItem(databaseKey)).resolves.toMatchObject({ kind: 'value' })

        expect(mocks.database.account).toEqual({ id: 'account-a', token: 'fresh', data: {}, useSync: true })
        expect(mocks.sionyw.active).toBe(false)
    })

    it.each([
        { login: true, fallback: { id: 'account-a', token: 'old' }, token: '' },
        { login: false, fallback: { id: 'account-b', token: 'old' }, token: '' },
        { login: false, fallback: null, token: '' },
        { login: false, fallback: { id: 'account-a', token: 'old' }, token: 'old' },
    ])('takes an old legacy token only without a login and for the same account (%o)', async ({ login, fallback, token }) => {
        const { storage } = await sionywStorage()
        mocks.sionyw.active = login
        mocks.database.account = { id: 'account-a', token: '' } as unknown as typeof mocks.database.account
        localStorage.setItem('fallbackRisuToken', JSON.stringify(fallback))
        mocks.fetchProtectedResource.mockResolvedValue(response(Uint8Array.of(1)))

        await storage.readItem(databaseKey)

        expect(mocks.database.account).toMatchObject({ id: 'account-a', token })
    })

    it('never writes the data of one account with the login of another', async () => {
        const accountA = { id: 'account-a', token: 'token-a', useSync: true }
        const accountB = { id: 'account-b', token: 'token-b', useSync: true }
        const { storage } = await sionywStorage()
        const written: string[] = []
        const serve = (url: string) => {
            written.push(`${url} as ${(mocks.database.account as unknown as typeof accountA).id}`)
            return url.endsWith('getsessionnumber') ? Response.json({ sessionNumber: 1 }) : response('')
        }

        // What was prepared for the account that is gone
        mocks.fetchProtectedResource.mockImplementation(async (url: string) => serve(url))
        mocks.database.account = accountB
        await expect(storage.writeItem(databaseKey, Uint8Array.of(1), { accountId: 'account-a' })).rejects.toThrow('Official account session changed')
        expect(written).toEqual([])

        // The account changes while the session number is on its way
        mocks.database.account = accountA
        mocks.fetchProtectedResource.mockImplementation(async (url: string) => {
            const answer = serve(url)
            mocks.database.account = accountB
            return answer
        })
        await expect(storage.writeItem(databaseKey, Uint8Array.of(1))).rejects.toThrow('Official account session changed')

        // The account changes while the login question is open
        mocks.database.account = accountA
        mocks.sionyw.active = false
        mocks.loginToSionyw.mockImplementation(async () => { mocks.database.account = accountB; return startSionywLogin(mocks.sionyw) })
        const requests = movedAccount(serve)
        await expect(storage.writeItem(databaseKey, Uint8Array.of(1))).rejects.toThrow('Official account session changed')
        expect(requests.filter(({ active }) => active)).toEqual([])
        expect(written).toEqual(['/api/account/getsessionnumber as account-a'])
    })

    it.each([
        ['a logout is running', { active: false, loggingOut: true }, 'account-a', () => response(null, 403)],
        ['a logout has finished', { active: false, version: 1 }, undefined, () => response(null, 403)],
        ['another account is in its place', { active: false }, 'account-b', moved],
    ])('ends a refused request without asking for a login when %s', async (_name, state, id, refusal) => {
        const { storage } = await sionywStorage()
        mocks.sionyw.active = true
        const account = (id: string) => ({ id, token: '' }) as unknown as typeof mocks.database.account
        mocks.database.account = account('account-a')
        mocks.fetchProtectedResource.mockImplementation(async () => {
            Object.assign(mocks.sionyw, state)
            mocks.database.account = id ? account(id) : undefined!
            return refusal()
        })

        await expect(storage.readItem(databaseKey)).rejects.toThrow()

        expect(mocks.alertConfirm).not.toHaveBeenCalled()
        expect(mocks.alertLogin).not.toHaveBeenCalled()
        expect(mocks.fetchProtectedResource).toHaveBeenCalledOnce()
    })

    it('continues a native publication with a renewed access token and asks for a login only when that one is refused too', async () => {
        const { storage } = await sionywStorage()
        mocks.sionyw.active = true
        let issued = 1
        mocks.getSionywAccessToken.mockImplementation(async (refused) => refused === undefined ? `access-${issued}` : `access-${++issued}`)
        const seen: unknown[] = []
        const answers = ['reauthentication-needed', 'reauthentication-needed', 'written'] as const
        const attempt: import('./accountStorage').AccountNativeOfficialWriteAttempt<{ jobId: string }> = async ({ credential, session }) => {
            seen.push([credential, session])
            const kind = answers[seen.length - 1]
            return kind === 'written' ? written('session-1') : { kind, session: 'session-1' }
        }

        await expect(storage.writeOfficialDatabaseFromNative(attempt)).resolves.toMatchObject({ kind: 'written' })

        expect(seen).toEqual([
            [{ kind: 'bearer', token: 'access-1' }, null],
            [{ kind: 'bearer', token: 'access-2' }, 'session-1'],
            // the session belongs to the login before
            [{ kind: 'bearer', token: 'access-2' }, null],
        ])
        expect(mocks.alertConfirm).toHaveBeenCalledExactlyOnceWith(language.risuNest.account.sionywExpired)
        expect(mocks.alertLogin).not.toHaveBeenCalled()
    })

    it('renews expired tokens of a long native transfer as often as it makes progress', async () => {
        const { storage } = await sionywStorage()
        mocks.sionyw.active = true
        let attempts = 0

        await expect(storage.readAssetsFromNative(async ({ progressed }) => {
            attempts += 1
            progressed()
            return attempts < 6 ? 'reauthentication-needed' : 'done'
        })).resolves.toBe('done')

        expect(attempts).toBe(6)
        expect(mocks.alertConfirm).not.toHaveBeenCalled()
    })

    it('moves a native publication and native asset reads to the Sionyw login', async () => {
        const { storage } = await sionywStorage()
        const used: unknown[] = []

        await expect(storage.writeOfficialDatabaseFromNative<{ jobId: string }>(async ({ credential }) => {
            used.push(credential.kind)
            return credential.kind === 'bearer' ? written() : { kind: 'account-moved', session: null }
        })).resolves.toMatchObject({ kind: 'written' })
        mocks.sionyw.active = false
        await expect(storage.readAssetsFromNative(async ({ credential }) => {
            used.push(credential.kind)
            return credential.kind === 'bearer' ? 'done' : 'account-moved'
        })).resolves.toBe('done')

        expect(used).toEqual(['risu-auth', 'bearer', 'risu-auth', 'bearer'])
        expect(mocks.alertLogin).not.toHaveBeenCalled()
    })

    it('ends native transfers of a moved account when the login is declined', async () => {
        const { storage, SionywLoginRequiredError } = await sionywStorage()
        mocks.alertConfirm.mockResolvedValue(false)
        let attempts = 0
        const refused = async () => { attempts += 1; return { kind: 'account-moved' as const, session: null } }

        await expect(storage.writeOfficialDatabaseFromNative(refused)).rejects.toBeInstanceOf(SionywLoginRequiredError)
        await expect(storage.readAssetsFromNative(async () => { attempts += 1; return 'account-moved' })).resolves.toBe('unauthenticated')
        await expect(storage.restoreSnapshotFromNative(async () => { attempts += 1; throw jobError('account-moved') }))
            .rejects.toBeInstanceOf(SionywLoginRequiredError)

        expect(attempts).toBe(3)
    })

    it('restores a snapshot again after the account has moved and hands the running job renewed tokens', async () => {
        const { storage } = await sionywStorage()
        mocks.getSionywAccessToken.mockImplementation(async (refused) => refused === undefined ? 'access-1' : `${refused}+`)
        const used: string[] = []

        await expect(storage.restoreSnapshotFromNative(async ({ credential, renewCredential }) => {
            used.push(credential.token)
            if (credential.kind === 'risu-auth') {
                expect(renewCredential).toBeUndefined()
                throw jobError('account-moved')
            }
            used.push(await renewCredential!(), await renewCredential!())
            return 'restored'
        })).resolves.toBe('restored')

        expect(used).toEqual(['account-token', 'access-1', 'access-1+', 'access-1++'])
    })

    it('stops a snapshot restore whose new logins are refused, and leaves other failures alone', async () => {
        const { storage, SionywLoginRequiredError } = await sionywStorage()
        mocks.sionyw.active = true
        const attempt = vi.fn(async () => { throw jobError('reauthentication-needed') })
        await expect(storage.restoreSnapshotFromNative(attempt)).rejects.toBeInstanceOf(SionywLoginRequiredError)
        expect(attempt).toHaveBeenCalledTimes(4)
        expect(mocks.loginToSionyw).toHaveBeenCalledOnce()

        const broken = vi.fn(async () => { throw jobError('invalid-source') })
        await expect(storage.restoreSnapshotFromNative(broken)).rejects.toMatchObject({ code: 'invalid-source' })
        expect(broken).toHaveBeenCalledOnce()
    })

    it('keeps the login when the token server is out of reach', async () => {
        const { storage, SionywAccessError } = await sionywStorage()
        mocks.sionyw.active = true
        const unreachable = new SionywAccessError('synthetic outage', false)
        mocks.getSionywAccessToken.mockRejectedValue(unreachable)
        const attempt = vi.fn()

        await expect(storage.writeOfficialDatabaseFromNative(attempt)).rejects.toBe(unreachable)
        await expect(storage.readAssetsFromNative(attempt)).rejects.toBe(unreachable)

        expect(attempt).not.toHaveBeenCalled()
        expect(mocks.alertConfirm).not.toHaveBeenCalled()
        expect(mocks.sionyw.active).toBe(true)
    })

    it('ends a native transfer when the account changes, whenever that is', async () => {
        let accountId = 'account-a'
        const { storage } = await sionywStorage({ credentialRouting: {
            getAccountId: () => accountId, getToken: () => 'native-token', reauthenticate: async () => {},
        } })
        const changed = 'Official account session changed'

        // while the login question is open
        mocks.loginToSionyw.mockImplementation(async () => { accountId = 'account-b'; return startSionywLogin(mocks.sionyw) })
        const attempt = vi.fn(async () => ({ kind: 'account-moved' as const, session: null }))
        await expect(storage.writeOfficialDatabaseFromNative(attempt)).rejects.toThrow(changed)
        expect(attempt).toHaveBeenCalledOnce()

        // while the job runs, before it is refused
        accountId = 'account-a'
        const overtaken = vi.fn(async () => { accountId = 'account-b'; return { kind: 'reauthentication-needed' as const, session: null } })
        await expect(storage.writeOfficialDatabaseFromNative(overtaken)).rejects.toThrow(changed)
        expect(overtaken).toHaveBeenCalledOnce()

        // while the access token is being renewed
        accountId = 'account-a'
        mocks.getSionywAccessToken.mockImplementationOnce(async () => { accountId = 'account-b'; return 'access-b' })
        await expect(storage.writeOfficialDatabaseFromNative(attempt)).rejects.toThrow(changed)
        expect(attempt).toHaveBeenCalledOnce()

        // while a running restore asks for a renewed token
        accountId = 'account-a'
        const handed: string[] = []
        await expect(storage.restoreSnapshotFromNative(async ({ credential, renewCredential }) => {
            mocks.getSionywAccessToken.mockImplementationOnce(async () => { accountId = 'account-b'; return 'access-b' })
            handed.push(credential.token, await renewCredential!())
        })).rejects.toThrow(changed)
        accountId = 'account-a'
        await expect(storage.restoreSnapshotFromNative(async ({ credential, renewCredential }) => {
            accountId = 'account-b'
            handed.push(credential.token, await renewCredential!())
        })).rejects.toThrow(changed)
        expect(handed).not.toContain('access-b')
        expect(mocks.getSionywAccessToken).toHaveBeenCalledTimes(5)
    })

    // A stored login of another account is not active, and still must not outlive the account mode.
    it.each([true, false])('ends the Sionyw login only after the account data has been moved to this browser (active: %s)', async (active) => {
        mocks.sionyw.active = active
        const reload = vi.fn()
        vi.stubGlobal('location', { reload })
        const order: string[] = []
        mocks.completeAccountUnmigration.mockImplementation(async (_database, dependencies) => {
            order.push(`replacing after ${mocks.sionyw.version} logouts`)
            await dependencies.finalize()
            order.push(`finished after ${mocks.sionyw.version} logouts`)
        })
        const { unMigrationAccount } = await loadStorage()

        try { await unMigrationAccount() }
        finally { vi.unstubAllGlobals() }

        expect(order).toEqual(['replacing after 0 logouts', 'finished after 1 logouts'])
        expect(reload).toHaveBeenCalledOnce()
    })
})
