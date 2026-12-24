import { describe, expect, it, vi } from 'vitest'

import type {
    AccountNativeOfficialWriteAttempt,
    AccountNativeOfficialWriteResult,
    AccountStorage,
} from '../accountStorage'
import {
    NativeFileJobError,
    continueNativeOfficialPublication,
    runNativeOfficialAssetPublication,
    type NativeFileJobDependencies,
    type NativeFileJobOptions,
    type NativeFileJobStatus,
    type NativeOfficialAssetPublicationResult,
    type NativeOfficialPublicationAttemptResult,
    type NativeOfficialPublicationReceipt,
    type NativeOfficialPublicationRequest,
    type NativeOfficialPublicationRetryRequest,
} from '../nativeFileJobs'
import {
    nativePersistentRevisionLease,
    type NativePersistentRevisionLease,
} from '../nativePersistentExport'
import { unprotectedMobileTask } from '../../mobileBackgroundTask.testSupport'
import { createLeaseStub } from '../persistentDataStore.testSupport'
import {
    createNativeOfficialAssetPublisher,
    createNativeOfficialPublicationJobPublisher,
    type NativeOfficialAssetPublisherDependencies,
} from './nativeOfficialPublicationJob'

function pinnedLease(): NativePersistentRevisionLease {
    return createLeaseStub({ revision: 7 }, { [nativePersistentRevisionLease]: 'snapshot-publication-1' })
}

function receipt(
    publication: NativeOfficialPublicationAttemptResult,
    acknowledge = vi.fn(async () => undefined),
): NativeOfficialPublicationReceipt {
    return {
        jobId: 'publication-1',
        result: {
            revision: 7,
            sourceBytes: 128,
            sourceFingerprintKind: 'whole-file-sha256' as const, sourceSha256: 'a'.repeat(64),
            characterCount: 1,
            presetCount: 0,
            warningCodes: [],
            publication,
        },
        acknowledge,
    }
}

function accountHarness() {
    const completeReload = vi.fn(async () => undefined)
    const warnings: Array<string | null | undefined> = []
    const progressed = vi.fn()
    const account: Pick<AccountStorage, 'writeOfficialDatabaseFromNative'> = {
        async writeOfficialDatabaseFromNative<T>(
            attempt: AccountNativeOfficialWriteAttempt<T>,
            options?: { signal?: AbortSignal },
        ): Promise<AccountNativeOfficialWriteResult<T> | null> {
            let attempted = await attempt({
                credential: { kind: 'risu-auth', token: 'legacy-token' },
                session: 'session-1',
                saveDate: '1700000000000',
                signal: options?.signal,
                progressed,
            })
            if (attempted === null) return null
            warnings.push(attempted.warning)
            if (attempted.kind === 'auth-warning') return { kind: 'auth-warning' }
            if (attempted.kind === 'reauthentication-needed' || attempted.kind === 'account-moved') {
                attempted = await attempt({
                    credential: attempted.kind === 'account-moved'
                        ? { kind: 'bearer', token: 'access-token' } : { kind: 'risu-auth', token: 'fresh-token' },
                    session: attempted.session,
                    saveDate: '1700000000001',
                    signal: options?.signal,
                    progressed,
                })
                if (attempted === null) return null
                if (attempted.kind === 'auth-warning') return { kind: 'auth-warning' }
                if (attempted.kind === 'reauthentication-needed' || attempted.kind === 'account-moved') {
                    throw new Error('Harness received repeated reauthentication')
                }
            }
            return {
                kind: attempted.kind,
                replacementKey: attempted.replacementKey,
                receipt: attempted.receipt,
                completeReload,
            }
        },
    }
    return { account, completeReload, warnings, progressed }
}

describe('native official publication job publisher', () => {
    it('passes only the pinned revision and exact projection, retaining success until finalization', async () => {
        const events: string[] = []
        const acknowledge = vi.fn(async () => { events.push('acknowledge') })
        const terminal = receipt({
            kind: 'written',
            accountId: 'account-1',
            session: 'session-2',
            saveDate: '1700000000000',
            status: 200,
            replacementKey: 'database/database.bin',
            warning: null,
            reloadSession: true,
        }, acknowledge)
        const runAttempt = vi.fn(async () => {
            events.push('attempt')
            return { kind: 'completed' as const, receipt: terminal }
        })
        const reconcilePendingPublications = vi.fn(async () => {
            events.push('reconcile')
            return null
        })
        const harness = accountHarness()
        const signal = new AbortController().signal
        const publish = createNativeOfficialPublicationJobPublisher({
            ...harness,
            baseUrl: 'https://hub.invalid',
            runAttempt,
            reconcilePendingPublications,
        })

        const result = await publish({
            revision: 7,
            accountId: 'account-1',
            lease: pinnedLease(),
            resourceReplacements: {
                'assets/local.png': 'assets/remote.png',
            },
            background: unprotectedMobileTask(signal),
        })

        expect(runAttempt).toHaveBeenCalledWith({
            expectedRevision: 7,
            lease: 'snapshot-publication-1',
            accountId: 'account-1',
            baseUrl: 'https://hub.invalid',
            replacements: { 'assets/local.png': 'assets/remote.png' },
            session: 'session-1',
            saveDate: '1700000000000',
            credential: { kind: 'risu-auth', token: 'legacy-token' },
        }, { signal, onStatus: expect.any(Function) })
        expect(events).toEqual(['reconcile', 'attempt'])
        expect(result?.databaseFingerprint).toBe('a'.repeat(64))
        expect(acknowledge).not.toHaveBeenCalled()

        await result?.acknowledge()
        await result?.completeReload()

        expect(acknowledge).toHaveBeenCalledOnce()
        expect(harness.completeReload).toHaveBeenCalledOnce()
    })

    it('acknowledges consumed auth outcomes and returns capability fallback before a job exists', async () => {
        const authAcknowledge = vi.fn(async () => undefined)
        const authReceipt = receipt(
            {
                kind: 'auth-warning',
                warning: 'quota exceeded',
                accountId: 'account-1',
                session: null,
                saveDate: '1700000000000',
                status: 403,
            },
            authAcknowledge,
        )
        const authHarness = accountHarness()
        const authPublisher = createNativeOfficialPublicationJobPublisher({
            ...authHarness,
            baseUrl: 'https://hub.invalid',
            runAttempt: vi.fn(async () => ({
                kind: 'completed' as const,
                receipt: authReceipt,
            })),
        })

        await expect(authPublisher({
            revision: 7,
            accountId: 'account-1',
            lease: pinnedLease(),
            resourceReplacements: {},
            background: unprotectedMobileTask(),
        })).rejects.toThrow('authorization warning')
        expect(authAcknowledge).toHaveBeenCalledOnce()
        expect(authHarness.warnings).toEqual(['quota exceeded'])

        const unavailableHarness = accountHarness()
        const unavailable = createNativeOfficialPublicationJobPublisher({
            ...unavailableHarness,
            baseUrl: 'https://hub.invalid',
            runAttempt: vi.fn(async () => null),
        })

        await expect(unavailable({
            revision: 7,
            accountId: 'account-1',
            lease: pinnedLease(),
            resourceReplacements: {},
            background: unprotectedMobileTask(),
        })).resolves.toBeNull()
    })

    it('reauthenticates and continues the same publication job without reacquiring its lease', async () => {
        const terminal = receipt({
            kind: 'written',
            accountId: 'account-1',
            session: 'session-42',
            saveDate: '1700000000001',
            status: 200,
            replacementKey: 'database/database.bin',
            warning: null,
            reloadSession: false,
        })
        const runAttempt = vi.fn(async (_request: NativeOfficialPublicationRequest) => ({
            kind: 'waiting-for-reauthentication' as const,
            warning: 'please sign in',
            jobId: 'publication-1',
            accountId: 'account-1',
            session: 'session-42',
        }))
        const continueAttempt = vi.fn(async () => ({
            kind: 'completed' as const,
            receipt: terminal,
        }))
        const cancelAttempt = vi.fn(async () => null)
        const harness = accountHarness()
        const publish = createNativeOfficialPublicationJobPublisher({
            ...harness,
            baseUrl: 'https://hub.invalid',
            runAttempt,
            continueAttempt,
            cancelAttempt,
        })

        const result = await publish({
            revision: 7,
            accountId: 'account-1',
            lease: pinnedLease(),
            resourceReplacements: { 'asset://old': 'asset://new' },
            background: unprotectedMobileTask(),
        })

        expect(harness.warnings).toEqual(['please sign in'])
        expect(runAttempt).toHaveBeenCalledOnce()
        expect(runAttempt.mock.calls[0][0]).toMatchObject({
            lease: 'snapshot-publication-1',
            credential: { kind: 'risu-auth', token: 'legacy-token' },
            saveDate: '1700000000000',
        })
        expect(continueAttempt).toHaveBeenCalledWith(
            'publication-1',
            {
                accountId: 'account-1',
                session: 'session-42',
                saveDate: '1700000000001',
                credential: { kind: 'risu-auth', token: 'fresh-token' },
            },
            { revision: 7, accountId: 'account-1' },
            { signal: undefined, onStatus: expect.any(Function) },
        )
        expect(cancelAttempt).not.toHaveBeenCalled()
        expect(result?.databaseFingerprint).toBe('a'.repeat(64))
    })

    it('cancels a pending native publication when reauthentication stops without retrying', async () => {
        const account: Pick<AccountStorage, 'writeOfficialDatabaseFromNative'> = {
            async writeOfficialDatabaseFromNative<T>(
                attempt: AccountNativeOfficialWriteAttempt<T>,
                options?: { signal?: AbortSignal },
            ): Promise<AccountNativeOfficialWriteResult<T> | null> {
                const attempted = await attempt({
                    credential: { kind: 'risu-auth', token: 'legacy-token' },
                    session: 'session-1',
                    saveDate: '1700000000000',
                    signal: options?.signal,
                    progressed: () => {},
                })
                expect(attempted).toMatchObject({ kind: 'reauthentication-needed' })
                return null
            },
        }
        const cancelAttempt = vi.fn(async () => null)
        const publish = createNativeOfficialPublicationJobPublisher({
            account,
            baseUrl: 'https://hub.invalid',
            runAttempt: vi.fn(async () => ({
                kind: 'waiting-for-reauthentication' as const,
                warning: null,
                jobId: 'publication-1',
                accountId: 'account-1',
                session: 'session-42',
            })),
            cancelAttempt,
        })

        await expect(publish({
            revision: 7,
            accountId: 'account-1',
            lease: pinnedLease(),
            resourceReplacements: {},
            background: unprotectedMobileTask(),
        })).rejects.toThrow('ended before reauthentication retry')

        expect(cancelAttempt).toHaveBeenCalledOnce()
        expect(cancelAttempt).toHaveBeenCalledWith('publication-1')
    })

    it('does not recancel a continuation that already drained an abort', async () => {
        const drainedAbort = Object.assign(
            new DOMException('Native file job was cancelled', 'AbortError'),
            { nativeOfficialPublicationCancellationDrained: true },
        )
        const continueAttempt = vi.fn(async () => { throw drainedAbort })
        const cancelAttempt = vi.fn(async () => null)
        const publish = createNativeOfficialPublicationJobPublisher({
            ...accountHarness(),
            baseUrl: 'https://hub.invalid',
            runAttempt: vi.fn(async () => ({
                kind: 'waiting-for-reauthentication' as const,
                warning: null,
                jobId: 'publication-1',
                accountId: 'account-1',
                session: 'session-42',
            })),
            continueAttempt,
            cancelAttempt,
        })

        await expect(publish({
            revision: 7,
            accountId: 'account-1',
            lease: pinnedLease(),
            resourceReplacements: {},
            background: unprotectedMobileTask(new AbortController().signal),
        })).rejects.toMatchObject({ name: 'AbortError' })

        expect(continueAttempt).toHaveBeenCalledOnce()
        expect(cancelAttempt).not.toHaveBeenCalled()
    })

    it('does not recancel an abort drained while polling an accepted continuation', async () => {
        const controller = new AbortController()
        const commands: string[] = []
        const account: Pick<AccountStorage, 'writeOfficialDatabaseFromNative'> = {
            async writeOfficialDatabaseFromNative<T>(
                attempt: AccountNativeOfficialWriteAttempt<T>,
                options?: { signal?: AbortSignal },
            ): Promise<AccountNativeOfficialWriteResult<T> | null> {
                const first = await attempt({
                    credential: { kind: 'risu-auth', token: 'legacy-token' },
                    session: 'session-1',
                    saveDate: '1700000000000',
                    signal: options?.signal,
                    progressed: () => {},
                })
                expect(first).toMatchObject({ kind: 'reauthentication-needed' })
                await attempt({
                    credential: { kind: 'risu-auth', token: 'fresh-token' },
                    session: first?.session ?? null,
                    saveDate: '1700000000001',
                    signal: options?.signal,
                    progressed: () => {},
                })
                throw new Error('Continuation polling must abort')
            },
        }
        const continueAttempt = vi.fn(async (
            jobId: string,
            request: NativeOfficialPublicationRetryRequest,
            expected: { revision: number; accountId: string },
            options?: NativeFileJobOptions,
        ) => await continueNativeOfficialPublication(jobId, request, expected, options, {
            isTauri: () => true,
            invoke: async (command) => {
                commands.push(command)
                if (command === 'native_file_job_official_publication_retry') {
                    controller.abort(new DOMException('Publication cancelled', 'AbortError'))
                    return 'accepted'
                }
                if (command === 'native_file_job_cancel') return 'requested'
                if (command === 'native_file_job_status') return {
                    jobId: 'publication-1',
                    kind: 'official-publication-upload',
                    state: 'cancelled',
                    phase: 'complete',
                    progress: { completedBytes: 128, completedItems: 1 },
                }
                if (command === 'native_file_job_forget') return true
                throw new Error(`Unexpected command: ${command}`)
            },
            wait: async () => undefined,
        }))
        const cancelAttempt = vi.fn(async () => null)
        const publish = createNativeOfficialPublicationJobPublisher({
            account,
            baseUrl: 'https://hub.invalid',
            runAttempt: vi.fn(async () => ({
                kind: 'waiting-for-reauthentication' as const,
                warning: null,
                jobId: 'publication-1',
                accountId: 'account-1',
                session: 'session-42',
            })),
            continueAttempt,
            cancelAttempt,
        })

        await expect(publish({
            revision: 7,
            accountId: 'account-1',
            lease: pinnedLease(),
            resourceReplacements: {},
            background: unprotectedMobileTask(controller.signal),
        })).rejects.toMatchObject({ name: 'AbortError' })

        expect(continueAttempt).toHaveBeenCalledOnce()
        expect(commands).toEqual([
            'native_file_job_official_publication_retry',
            'native_file_job_cancel',
            'native_file_job_status',
            'native_file_job_forget',
        ])
        expect(cancelAttempt).not.toHaveBeenCalled()
    })

    it('preserves a too-late successful job when login fails after it is pending', async () => {
        const loginFailure = new DOMException('Login cancelled', 'AbortError')
        const account: Pick<AccountStorage, 'writeOfficialDatabaseFromNative'> = {
            async writeOfficialDatabaseFromNative<T>(
                attempt: AccountNativeOfficialWriteAttempt<T>,
                options?: { signal?: AbortSignal },
            ): Promise<AccountNativeOfficialWriteResult<T> | null> {
                await attempt({
                    credential: { kind: 'risu-auth', token: 'legacy-token' },
                    session: 'session-1',
                    saveDate: '1700000000000',
                    signal: options?.signal,
                    progressed: () => {},
                })
                throw loginFailure
            },
        }
        const acknowledge = vi.fn(async () => undefined)
        const cancelAttempt = vi.fn(async () => receipt({
            kind: 'written',
            accountId: 'account-1',
            session: 'session-42',
            saveDate: '1700000000000',
            status: 200,
            replacementKey: 'database/database.bin',
            warning: null,
            reloadSession: false,
        }, acknowledge))
        const publish = createNativeOfficialPublicationJobPublisher({
            account,
            baseUrl: 'https://hub.invalid',
            runAttempt: vi.fn(async () => ({
                kind: 'waiting-for-reauthentication' as const,
                warning: null,
                jobId: 'publication-1',
                accountId: 'account-1',
                session: 'session-42',
            })),
            cancelAttempt,
        })

        await expect(publish({
            revision: 7,
            accountId: 'account-1',
            lease: pinnedLease(),
            resourceReplacements: {},
            background: unprotectedMobileTask(),
        })).rejects.toBe(loginFailure)

        expect(cancelAttempt).toHaveBeenCalledWith('publication-1')
        expect(acknowledge).not.toHaveBeenCalled()
    })

    it('falls back before account session work when the pinned lease is not native', async () => {
        const lease = pinnedLease()
        Reflect.deleteProperty(lease, nativePersistentRevisionLease)
        const harness = accountHarness()
        const writeOfficialDatabaseFromNative = vi.spyOn(
            harness.account,
            'writeOfficialDatabaseFromNative',
        )
        const runAttempt = vi.fn()
        const publish = createNativeOfficialPublicationJobPublisher({
            ...harness,
            baseUrl: 'https://hub.invalid',
            runAttempt,
        })

        await expect(publish({
            revision: 7,
            accountId: 'account-1',
            lease,
            resourceReplacements: {},
            background: unprotectedMobileTask(),
        })).resolves.toBeNull()

        expect(writeOfficialDatabaseFromNative).not.toHaveBeenCalled()
        expect(runAttempt).not.toHaveBeenCalled()
    })

    it('reuses a durably recovered matching publication instead of uploading it again', async () => {
        const recovered = {
            accountId: 'account-1',
            revision: 7,
            databaseFingerprint: 'b'.repeat(64),
        }
        const reconcilePendingPublications = vi.fn(async () => recovered)
        const runAttempt = vi.fn()
        const harness = accountHarness()
        const publish = createNativeOfficialPublicationJobPublisher({
            ...harness,
            baseUrl: 'https://hub.invalid',
            reconcilePendingPublications,
            runAttempt,
        })

        const result = await publish({
            revision: 7,
            accountId: 'account-1',
            lease: pinnedLease(),
            resourceReplacements: {},
            background: unprotectedMobileTask(),
        })

        expect(reconcilePendingPublications).toHaveBeenCalledWith({
            accountId: 'account-1',
            revision: 7,
        })
        expect(runAttempt).not.toHaveBeenCalled()
        expect(result?.databaseFingerprint).toBe(recovered.databaseFingerprint)
        await expect(result?.acknowledge()).resolves.toBeUndefined()
        await expect(result?.completeReload()).resolves.toBeUndefined()
    })
})

it('uses indeterminate mobile progress for reauthentication retries and forwards both statuses', async () => {
    const progress = vi.fn()
    const status = { jobId: 'publication-1', kind: 'official-publication-upload' as const, state: 'running' as const, phase: 'uploading-database' as const, progress: { completedBytes: 50, totalBytes: 100, completedItems: 1 } }
    const onStatus = vi.fn()
    const terminal = receipt({ kind: 'written', accountId: 'account-1', session: 'session-1', saveDate: 'date', status: 200, replacementKey: 'database/database.bin', warning: null, reloadSession: false })
    const publish = createNativeOfficialPublicationJobPublisher({
        ...accountHarness(), baseUrl: 'https://hub.invalid',
        runAttempt: async (_request, options) => {
            options?.onStatus?.(status)
            return { kind: 'waiting-for-reauthentication', jobId: 'publication-1', accountId: 'account-1', session: 'session-1', warning: null }
        },
        continueAttempt: async (_id, _request, _expected, options) => {
            options?.onStatus?.(status)
            return { kind: 'completed', receipt: terminal }
        },
    })
    await publish({ revision: 7, accountId: 'account-1', lease: pinnedLease(), resourceReplacements: {}, background: { progress, dispose: async () => {} }, onStatus })
    expect(progress.mock.calls).toEqual([[50], [null]])
    expect(onStatus).toHaveBeenCalledTimes(2)
})

it('starts a new publication job with the Sionyw credential after the account has moved', async () => {
    const harness = accountHarness()
    const continueAttempt = vi.fn()
    const runAttempt = vi.fn(async (request: NativeOfficialPublicationRequest) => {
        if (request.credential.kind === 'risu-auth') throw new NativeFileJobError('account-moved', 'Synthetic moved account')
        return { kind: 'completed' as const, receipt: receipt({
            kind: 'not-modified', accountId: 'account-1', session: 'session-2', saveDate: request.saveDate, status: 304,
            replacementKey: 'database/database.bin',
        }) }
    })
    const publish = createNativeOfficialPublicationJobPublisher({
        account: harness.account, baseUrl: 'https://hub.invalid', runAttempt, continueAttempt, cancelAttempt: vi.fn(async () => null),
    })

    await expect(publish({
        revision: 7, accountId: 'account-1', lease: pinnedLease(), resourceReplacements: {}, background: unprotectedMobileTask(new AbortController().signal),
    })).resolves.toMatchObject({ databaseFingerprint: 'a'.repeat(64) })

    expect(runAttempt.mock.calls.map(([request]) => request.credential)).toEqual([
        { kind: 'risu-auth', token: 'legacy-token' }, { kind: 'bearer', token: 'access-token' },
    ])
    expect(continueAttempt).not.toHaveBeenCalled()
})

describe('native official asset publisher', () => {
    const assets = [
        { key: 'assets/a.png', localKey: 'assets/a.png' },
        { key: 'assets\\b.png', localKey: 'assets/b.png' },
    ]
    const published = (outcome: Partial<NativeOfficialAssetPublicationResult>): NativeOfficialAssetPublicationResult => ({
        cancelled: false, failed: 0, session: 'session-2', warning: null, reloadSession: false, unwritten: [], ...outcome,
    })

    /** A job that settles the first entry on its first poll and the rest when it ends. */
    function nativeJob(settled: { index: number; replacementKey: string | null }[]) {
        let polls = 0
        const invoke = vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
            switch (command) {
                case 'native_file_job_start': return { jobId: 'asset-publication-1' }
                case 'native_file_job_status': {
                    polls += 1
                    return {
                        jobId: 'asset-publication-1', kind: 'publish-official-account-assets',
                        state: polls < 2 ? 'running' : 'succeeded', phase: polls < 2 ? 'writing-export' : 'complete',
                        progress: { completedBytes: 0, completedItems: 0 },
                        officialAssetPublication: {
                            written: polls < 2 ? 1 : 2, failed: 0, bytes: 0, active: 0, limit: 2,
                            session: 'session-2', reloadSession: true,
                        },
                    } satisfies NativeFileJobStatus
                }
                case 'native_official_asset_publication_settled': {
                    const visible = settled.slice(0, polls < 2 ? 1 : settled.length)
                    const offset = args.offset as number
                    return { entries: visible.slice(offset, offset + (args.limit as number)), total: visible.length }
                }
                case 'native_file_job_forget': return true
            }
            throw new Error(`Unexpected command: ${command}`)
        })
        const dependencies = { isTauri: () => true, invoke, wait: async () => {} } satisfies NativeFileJobDependencies
        const run: NativeOfficialAssetPublisherDependencies['run'] = (request, options) =>
            runNativeOfficialAssetPublication(request, options, dependencies)
        return { invoke, run }
    }

    it('streams settled replacement keys from the native job and releases it', async () => {
        const { invoke, run } = nativeJob([
            { index: 1, replacementKey: 'assets/b-remote.png' }, { index: 0, replacementKey: 'assets/a.png' },
        ])
        const harness = accountHarness()
        const written = vi.fn()
        const guard = vi.fn(async () => {})
        const publish = createNativeOfficialAssetPublisher({ ...harness, baseUrl: 'https://hub.invalid', run })

        await expect(publish({ accountId: 'account-1', lease: pinnedLease(), assets, background: unprotectedMobileTask(), guard, written })).resolves.toBe(true)

        expect(invoke).toHaveBeenCalledWith('native_file_job_start', { request: {
            kind: 'publish-official-account-assets',
            baseUrl: 'https://hub.invalid',
            credential: { kind: 'risu-auth', token: 'legacy-token' },
            accountId: 'account-1',
            lease: 'snapshot-publication-1',
            session: 'session-1',
            assets,
        } })
        expect(written.mock.calls).toEqual([['assets\\b.png', 'assets/b-remote.png'], ['assets/a.png', 'assets/a.png']])
        expect(guard).toHaveBeenCalled()
        expect(invoke).toHaveBeenLastCalledWith('native_file_job_forget', { jobId: 'asset-publication-1' })
        expect(harness.completeReload).toHaveBeenCalledOnce()
        expect(harness.progressed).toHaveBeenCalled()
    })

    it('fails the publication when the native job settles an asset without a replacement key', async () => {
        const { run } = nativeJob([{ index: 0, replacementKey: 'assets/a.png' }, { index: 1, replacementKey: null }])
        const written = vi.fn()
        const publish = createNativeOfficialAssetPublisher({ ...accountHarness(), baseUrl: 'https://hub.invalid', run })

        await expect(publish({ accountId: 'account-1', lease: pinnedLease(), assets, background: unprotectedMobileTask(), guard: async () => {}, written }))
            .rejects.toThrow('did not complete')
        expect(written.mock.calls).toEqual([['assets/a.png', 'assets/a.png']])
    })

    it('reauthenticates and continues with only the assets the first job left unwritten', async () => {
        const harness = accountHarness()
        const run = vi.fn<NonNullable<NativeOfficialAssetPublisherDependencies['run']>>()
            .mockResolvedValueOnce(published({ reason: 'reauthentication-needed', warning: 'synthetic-warning', unwritten: [assets[1].key] }))
            .mockResolvedValueOnce(published({}))
        const publish = createNativeOfficialAssetPublisher({ ...harness, baseUrl: 'https://hub.invalid', run })

        await expect(publish({ accountId: 'account-1', lease: pinnedLease(), assets, background: unprotectedMobileTask(), guard: async () => {}, written: () => {} }))
            .resolves.toBe(true)

        expect(run.mock.calls.map(([request]) => [request.credential.token, request.session, request.assets])).toEqual([
            ['legacy-token', 'session-1', assets],
            ['fresh-token', 'session-2', [assets[1]]],
        ])
        expect(harness.warnings).toEqual(['synthetic-warning'])
    })

    it('continues with the Sionyw credential and only the unwritten assets after the account has moved', async () => {
        const run = vi.fn<NonNullable<NativeOfficialAssetPublisherDependencies['run']>>()
            .mockResolvedValueOnce(published({ reason: 'account-moved', unwritten: [assets[1].key] }))
            .mockResolvedValueOnce(published({}))
        const publish = createNativeOfficialAssetPublisher({ ...accountHarness(), baseUrl: 'https://hub.invalid', run })

        await expect(publish({ accountId: 'account-1', lease: pinnedLease(), assets, background: unprotectedMobileTask(), guard: async () => {}, written: () => {} }))
            .resolves.toBe(true)

        expect(run.mock.calls.map(([request]) => [request.credential, request.assets])).toEqual([
            [{ kind: 'risu-auth', token: 'legacy-token' }, assets],
            [{ kind: 'bearer', token: 'access-token' }, [assets[1]]],
        ])
    })

    it('fails when an asset stays unwritten, on an authorization warning, and on cancellation', async () => {
        const publishWith = (outcome: NativeOfficialAssetPublicationResult) => createNativeOfficialAssetPublisher({
            ...accountHarness(), baseUrl: 'https://hub.invalid', run: async () => outcome,
        })({ accountId: 'account-1', lease: pinnedLease(), assets, background: unprotectedMobileTask(), guard: async () => {}, written: () => {} })

        await expect(publishWith(published({ failed: 1, unwritten: [assets[1].key] }))).rejects.toThrow('did not complete')
        await expect(publishWith(published({ reason: 'service', unwritten: [assets[1].key] }))).rejects.toThrow('did not complete')
        await expect(publishWith(published({ reason: 'auth-warning', unwritten: assets.map(asset => asset.key) })))
            .rejects.toThrow('authorization warning')
        await expect(publishWith(published({ cancelled: true, unwritten: [assets[1].key] }))).rejects.toMatchObject({ name: 'AbortError' })

        // The platform ending the background task cancels the native job.
        const expiry = new AbortController()
        await expect(createNativeOfficialAssetPublisher({
            ...accountHarness(), baseUrl: 'https://hub.invalid',
            run: async (_request, options) => {
                expiry.abort()
                return published({ cancelled: options?.signal?.aborted === true, unwritten: [assets[1].key] })
            },
        })({ accountId: 'account-1', lease: pinnedLease(), assets, background: unprotectedMobileTask(expiry.signal), guard: async () => {}, written: () => {} }))
            .rejects.toMatchObject({ name: 'AbortError' })
    })

    it('leaves a non-native lease to the web path without starting a job', async () => {
        const run = vi.fn<NonNullable<NativeOfficialAssetPublisherDependencies['run']>>()
        const publish = createNativeOfficialAssetPublisher({ ...accountHarness(), baseUrl: 'https://hub.invalid', run })

        await expect(publish({
            accountId: 'account-1', lease: createLeaseStub({ revision: 7 }), assets, background: unprotectedMobileTask(), guard: async () => {}, written: () => {},
        })).resolves.toBe(false)
        expect(run).not.toHaveBeenCalled()
    })
})
