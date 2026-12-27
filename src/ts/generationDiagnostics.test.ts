import { describe, expect, it, vi } from 'vitest'
import { createGenerationDiagnostics, type GenerationDiagnosticAdmission, type GenerationListenerPayloadDiagnostic, type SyncRunDiagnostic } from './generationDiagnostics'
import { PersistentStorageQuotaError, RevisionConflictError, SnapshotReleasedError } from './storage/persistentDataStore'

describe('generation diagnostic boundary', () => {
    it('reports one slow load per stage, omitting fast loads and time spent away', async () => {
        const events: Record<string, unknown>[] = []
        let time = 0
        const diagnostics = createGenerationDiagnostics({
            enabled: true, now: () => time,
            invoke: async (_, args) => {
                const event = args.event as Record<string, unknown>
                if (event.kind === 'slow-load') events.push(event)
                return 1
            },
        })
        diagnostics.startDocument()
        await Promise.resolve()
        time = 5_000
        diagnostics.loadFinished('startup', 0, { boot: [2000, 2500, 4000, 4900] })
        diagnostics.loadFinished('character-image', 4950, { sourceReady: 4955 })
        diagnostics.loadFinished('character-image', 3000, { sourceReady: 3150 })
        diagnostics.loadFinished('character-image', 2000, { sourceReady: 2010 })
        diagnostics.lifecycle('background')
        time = 25_000
        diagnostics.lifecycle('active')
        diagnostics.loadFinished('chat-rows', 4800)
        time += 1500
        diagnostics.loadFinished('chat-rows', 25_001)
        expect(events.map(({ documentSequence, eventSequence, ...rest }) => rest)).toEqual([
            { kind: 'slow-load', stage: 'startup', durationMs: 5000, localDataMs: 2000, accountMs: 500, servicesMs: 1500, pluginsMs: 900 },
            { kind: 'slow-load', stage: 'character-image', durationMs: 2000, sourceMs: 150 },
            { kind: 'slow-load', stage: 'chat-rows', durationMs: 1499 },
        ])
    })

    it.each([
        ['Windows NT 10.0', 2500],
        ['Linux x86_64', 2500],
        ['Linux; Android 16', 1900],
    ] as const)('excludes hidden loads and handles stop on %s', async (platform, firstOpenMs) => {
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
        vi.stubGlobal('__TAURI_INTERNALS__', {})
        vi.stubGlobal('navigator', { userAgent: `Mozilla/5.0 (${platform})` })
        const lifetime = new AbortController()
        const loads: unknown[] = []
        let time = 0
        try {
            vi.resetModules()
            const { createGenerationDiagnostics } = await import('./generationDiagnostics')
            const diagnostics = createGenerationDiagnostics({
                enabled: true, signal: lifetime.signal, now: () => time,
                invoke: async (_, args) => {
                    const event = args.event as Record<string, unknown>
                    if (event.kind === 'slow-load') loads.push([event.stage, event.durationMs])
                    return 1
                },
            })
            diagnostics.startDocument()
            await Promise.resolve()
            visibility.mockReturnValue('hidden')
            document.dispatchEvent(new Event('visibilitychange'))
            time = 10_000
            diagnostics.loadFinished('character-image', 100)
            visibility.mockReturnValue('visible')
            document.dispatchEvent(new Event('visibilitychange'))
            diagnostics.loadFinished('character-open', 50)
            time = 12_000
            diagnostics.loadFinished('character-image', 10_100)
            diagnostics.lifecycle('stop')
            time = 15_000
            diagnostics.loadFinished('character-open', 11_000)
            diagnostics.loadFinished('character-open', 12_500)
            // Android returns with start. A cancelled desktop logout sends no follow-up.
            if (platform.includes('Android')) diagnostics.lifecycle('start')
            time = 17_000
            diagnostics.loadFinished('character-open', 15_100)
            expect(loads).toEqual([['character-image', 1900], ['character-open', firstOpenMs]])
        } finally {
            lifetime.abort()
            visibility.mockRestore()
            vi.unstubAllGlobals()
            vi.resetModules()
        }
    })

    it('drops early events and correlates later events with the native document and generation', async () => {
        const events: Record<string, unknown>[] = []
        let ready!: (value: number) => void
        const diagnostics = createGenerationDiagnostics({
            enabled: true,
            invoke: (_command, args) => {
                const event = args.event as Record<string, unknown>
                events.push(event)
                if (event.kind === 'document-start') return new Promise<number>((resolve) => { ready = resolve })
                return Promise.resolve(7)
            },
        })
        diagnostics.startDocument()
        diagnostics.startDocument()
        const first = diagnostics.generation()
        first.phase('send-admitted', 'enter')
        expect(events).toEqual([{ kind: 'document-start' }])
        ready(7)
        await Promise.resolve()
        await Promise.resolve()
        first.phase('host-response', 'exit', { resultKind: 'buffered', outcome: 'ok' })
        diagnostics.generation().phase('send-admitted', 'enter')
        diagnostics.lifecycle('memory-warning')
        expect(events.slice(1)).toEqual([
            expect.objectContaining({
                kind: 'phase', documentSequence: 7, generationSequence: 1, eventSequence: 1,
                phase: 'host-response', edge: 'exit', resultKind: 'buffered', outcome: 'ok',
            }),
            expect.objectContaining({ documentSequence: 7, generationSequence: 2, eventSequence: 2, phase: 'send-admitted' }),
            { kind: 'lifecycle', documentSequence: 7, eventSequence: 3, event: 'memory-warning' },
        ])
    })

    it('forwards only the structural event fields', async () => {
        const events: Record<string, unknown>[] = []
        const diagnostics = createGenerationDiagnostics({
            enabled: true,
            invoke: async (_command, args) => { events.push(args.event as Record<string, unknown>); return 3 },
        })
        diagnostics.startDocument()
        await Promise.resolve()
        const trace = diagnostics.generation()
        const admission = {
            intent: 'normal', displayMode: 'normal', profile: 'normal',
            historyLimitEnabled: true, historyLimitMultiplier: 1.5, route: 'history-window',
            prompt: 'PRIVATE_CONTENT_CANARY', documentSequence: 999,
        } satisfies GenerationDiagnosticAdmission & { prompt: string; documentSequence: number }
        trace.admission(admission)
        trace.persistence({
            boundary: 'checkpoint', savePath: 'windowed', pendingEvents: 4,
            dirtyRecords: 4, unacknowledgedMs: 2000, expectedRevision: 5, acknowledgedRevision: 6,
        })
        trace.listenerPayload({
            listeners: 2, fullHistoryListeners: 1, conversations: 3, messages: 40, messageCharacters: 900,
            characterName: 'PRIVATE_CONTENT_CANARY',
        } as GenerationListenerPayloadDiagnostic)
        diagnostics.syncRun({
            operation: 'receive', count: 2, more: true, outcome: 'complete', durationMs: 1234.6, connectionId: 'PRIVATE_CONTENT_CANARY',
        } as SyncRunDiagnostic)
        expect(JSON.stringify(events)).not.toContain('PRIVATE_CONTENT_CANARY')
        expect(events[1]).toMatchObject({ documentSequence: 3, generationSequence: 1, historyLimitMultiplier: 1.5 })
        expect(events[2]).toMatchObject({ expectedRevision: 5, acknowledgedRevision: 6 })
        // The native parser rejects unknown fields, so the emitted names are exact.
        expect(events[3]).toEqual({
            kind: 'listener-payload', documentSequence: 3, eventSequence: 3, generationSequence: 1,
            listeners: 2, fullHistoryListeners: 1, conversations: 3, messages: 40, messageCharacters: 900,
        })
        expect(events[4]).toEqual({
            kind: 'sync-run', documentSequence: 3, eventSequence: 4, target: 'external',
            operation: 'receive', count: 2, more: true, outcome: 'complete', durationMs: 1235,
        })
    })

    it('holds store operations until the native document is known and sends only their codes', async () => {
        const events: Record<string, unknown>[] = []
        let ready!: (value: number) => void
        let time = 100
        const diagnostics = createGenerationDiagnostics({
            enabled: true,
            now: () => time,
            invoke: (_command, args) => {
                const event = args.event as Record<string, unknown>
                events.push(event)
                if (event.kind === 'document-start') return new Promise<number>((resolve) => { ready = resolve })
                return Promise.resolve(4)
            },
        })
        diagnostics.startDocument()
        const startup = diagnostics.storeOperation('startup')
        startup.phase('read')
        time = 130.4
        startup.phase('preparation', 0)
        diagnostics.generation().phase('send-admitted', 'enter')
        expect(events).toEqual([{ kind: 'document-start' }])
        ready(4)
        await Promise.resolve()
        await Promise.resolve()
        const save = diagnostics.storeOperation('character-import')
        time = 200
        save.phase('write-entry', 3)
        const canary = 'PRIVATE_CONTENT_CANARY at C:/private/path'
        for (const error of [
            Object.assign(new Error(canary), { code: 'store-error' }), new RevisionConflictError(3, 5),
            new SnapshotReleasedError(), new PersistentStorageQuotaError(), new DOMException(canary, 'AbortError'),
            Object.assign(new Error(canary), { code: 'commit-busy' }), Object.assign(new Error(canary), { name: canary }), canary,
        ]) save.failed(error, 3.5)
        expect(JSON.stringify(events)).not.toContain('PRIVATE')
        const operation = { kind: 'operation', documentSequence: 4 }
        // The native parser rejects unknown fields, so the emitted names are exact.
        expect(events.slice(1)).toEqual([
            { ...operation, eventSequence: 1, operationSequence: 1, operation: 'startup', phase: 'read', elapsedMs: 0 },
            { ...operation, eventSequence: 2, operationSequence: 1, operation: 'startup', phase: 'preparation', elapsedMs: 30, revision: 0 },
            { ...operation, eventSequence: 3, operationSequence: 2, operation: 'character-import', phase: 'write-entry', elapsedMs: 70, revision: 3 },
            ...['store', 'revision-conflict', 'snapshot-released', 'quota', 'cancelled', 'busy', 'error', 'error'].map((error, index) => ({
                ...operation, eventSequence: 4 + index, operationSequence: 2, operation: 'character-import',
                phase: 'write-entry', elapsedMs: 70, error,
            })),
        ])
    })

    it('recovers when startup readiness precedes the first native document', async () => {
        let nativeSequence = 0
        const accepted: Record<string, unknown>[] = []
        const diagnostics = createGenerationDiagnostics({
            enabled: true,
            invoke: async (_command, args) => {
                const event = args.event as Record<string, unknown>
                if (event.kind === 'document-start') return nativeSequence
                if (!nativeSequence || event.documentSequence !== nativeSequence) throw 'stale-diagnostic-document'
                accepted.push(event)
                return nativeSequence
            },
        })
        diagnostics.startDocument()
        await Promise.resolve()
        const trace = diagnostics.generation()
        nativeSequence = 1
        trace.phase('send-admitted', 'enter')
        await Promise.resolve()
        trace.phase('awaiting-provider', 'enter')
        expect(accepted).toEqual([expect.objectContaining({
            documentSequence: 1, eventSequence: 1, phase: 'awaiting-provider',
        })])
    })

    it('refreshes stale readiness once for concurrent events and preserves their sequence', async () => {
        let nativeSequence = 1
        let handshakes = 0
        let refresh!: (value: number) => void
        const attempts: Record<string, unknown>[] = []
        const accepted: Record<string, unknown>[] = []
        const diagnostics = createGenerationDiagnostics({
            enabled: true,
            invoke: async (_command, args) => {
                const event = args.event as Record<string, unknown>
                if (event.kind === 'document-start') {
                    if (++handshakes === 1) return nativeSequence
                    return new Promise<number>(resolve => { refresh = resolve })
                }
                attempts.push(event)
                if (event.documentSequence !== nativeSequence) throw 'stale-diagnostic-document'
                accepted.push(event)
                return nativeSequence
            },
        })
        diagnostics.startDocument()
        await Promise.resolve()
        const trace = diagnostics.generation()
        nativeSequence = 2
        trace.phase('send-admitted', 'enter')
        trace.phase('awaiting-provider', 'enter')
        await vi.waitFor(() => expect(handshakes).toBe(2))
        refresh(2)
        await vi.waitFor(() => expect(accepted).toHaveLength(2))
        expect(attempts.map(event => [event.documentSequence, event.eventSequence]))
            .toEqual([[1, 1], [1, 2], [2, 1], [2, 2]])
        trace.phase('settled', 'exit')
        expect(accepted.at(-1)).toMatchObject({ documentSequence: 2, eventSequence: 3 })
        expect(handshakes).toBe(2)
    })

    it.each(['stale-diagnostic-document', 'unavailable'])('bounds retries after %s', async (failure) => {
        let handshakes = 0
        const attempts: Record<string, unknown>[] = []
        const diagnostics = createGenerationDiagnostics({
            enabled: true,
            invoke: async (_command, args) => {
                const event = args.event as Record<string, unknown>
                if (event.kind === 'document-start') return ++handshakes
                attempts.push(event)
                if (attempts.length > 2) return new Promise(() => {})
                throw failure
            },
        })
        diagnostics.startDocument()
        await Promise.resolve()
        diagnostics.generation().phase('settled', 'exit')
        await vi.waitFor(() => expect(attempts).toHaveLength(failure === 'unavailable' ? 1 : 2))
        expect(handshakes).toBe(failure === 'unavailable' ? 1 : 2)
        expect(attempts.every(event => event.eventSequence === 1)).toBe(true)
    })

    it.each(['before-refresh', 'during-refresh'])('does not adopt a later native document after retirement %s', async (stage) => {
        const lifetime = new AbortController()
        let handshakes = 0
        let fail!: (error: unknown) => void
        let refresh!: (sequence: number) => void
        const attempts: Record<string, unknown>[] = []
        const diagnostics = createGenerationDiagnostics({
            enabled: true, signal: lifetime.signal,
            invoke: (_command, args) => {
                const event = args.event as Record<string, unknown>
                if (event.kind === 'document-start') {
                    if (++handshakes === 1) return Promise.resolve(1)
                    return new Promise<number>(resolve => { refresh = resolve })
                }
                attempts.push(event)
                return new Promise((_resolve, reject) => { fail = reject })
            },
        })
        diagnostics.startDocument()
        await Promise.resolve()
        const trace = diagnostics.generation()
        trace.phase('awaiting-provider', 'enter')
        if (stage === 'before-refresh') lifetime.abort()
        fail('stale-diagnostic-document')
        if (stage === 'during-refresh') {
            await vi.waitFor(() => expect(handshakes).toBe(2))
            lifetime.abort()
            refresh(2)
        }
        await Promise.resolve()
        await Promise.resolve()
        trace.phase('settled', 'exit')
        diagnostics.lifecycle('background')
        expect(attempts).toHaveLength(1)
        expect(handshakes).toBe(stage === 'before-refresh' ? 1 : 2)
    })

    it('does not invoke native commands on the web or propagate native failures', async () => {
        let calls = 0
        const web = createGenerationDiagnostics({
            enabled: false,
            invoke: () => { calls++; throw new Error('must not be reached') },
        })
        web.startDocument()
        web.generation().phase('settled', 'exit')
        web.lifecycle('background')
        expect(calls).toBe(0)

        for (const synchronous of [false, true]) {
            let attempts = 0
            const failing = createGenerationDiagnostics({
                enabled: true,
                invoke: () => {
                    attempts++
                    if (synchronous) throw new Error('unavailable')
                    return Promise.reject(new Error('unavailable'))
                },
            })
            expect(() => failing.startDocument()).not.toThrow()
            expect(() => failing.generation().phase('settled', 'exit')).not.toThrow()
            await Promise.resolve()
            await Promise.resolve()
            failing.generation().phase('send-admitted', 'enter')
            failing.generation().phase('settled', 'exit')
            failing.lifecycle('background')
            expect(attempts).toBe(1)
        }
        let ready = false
        const laterFailure = createGenerationDiagnostics({
            enabled: true,
            invoke: async () => {
                if (!ready) { ready = true; return 1 }
                throw new Error('diagnostic command failed')
            },
        })
        laterFailure.startDocument()
        await Promise.resolve()
        expect(() => laterFailure.generation().phase('settled', 'exit')).not.toThrow()
        await Promise.resolve()
    })
})
