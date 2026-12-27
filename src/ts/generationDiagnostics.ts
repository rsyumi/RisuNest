import { invoke } from '@tauri-apps/api/core'
import { isTauri, isTauriAndroid } from './platform'
import { isPageHidden, subscribePageVisibility } from './pageVisibility'

export type GenerationDiagnosticPhase =
    | 'send-admitted' | 'history-materialization' | 'prompt-preparation'
    | 'awaiting-provider' | 'host-response' | 'semantic-output' | 'output-application' | 'checkpoint'
    | 'current-chat-parser' | 'output-trigger' | 'inlay' | 'output-listener'
    | 'tts' | 'completion-processing' | 'final-acknowledgement' | 'settled'
export type GenerationDiagnosticOutcome = 'ok' | 'failed' | 'skipped' | 'stale' | 'aborted'
export type GenerationCheckpointSkipReason =
    | 'ineligible' | 'compatibility' | 'missing-capture' | 'complete-gate'
    | 'storage-failed' | 'ownership-lost'
export type GenerationSavePath = 'windowed' | 'complete' | 'fallback' | 'unknown'
/** Why a phase exited as failed. */
export type GenerationFailureReason =
    | 'conversation-changed' | 'trigger-stop' | 'memory-failed' | 'token-limit'
    | 'fenced' | 'error' | 'stream-error'
export type GenerationLifecycleEvent =
    | 'active' | 'background' | 'start' | 'stop' | 'freeze' | 'resume'
    | 'exit' | 'expiry' | 'memory-warning' | 'trim-memory' | 'online' | 'offline'
export type GenerationDiagnosticFallback =
    | 'none' | 'compatibility' | 'missing-capture' | 'unsupported' | 'unknown'
    | 'selected-conversation-unavailable' | 'standard-hypa-v3-disabled'
    | 'selected-conversation-not-windowed' | 'custom-or-remote-tokenizer'
    | 'experimental-hypa-v3' | 'plugin-editprocess' | 'plugin-editoutput'
    | 'plugin-chat-output' | 'generation-trigger' | 'history-regex'
    | 'old-history-lorebook-consumer' | 'additional-text-consumer'
    | 'inlay-view-consumer' | 'dynamic-history-indirection' | 'explicit-history-reference'

export interface GenerationDiagnosticAdmission {
    intent: 'normal' | 'continue' | 'reroll'
    displayMode: 'off' | 'normal' | 'strong'
    profile: 'normal' | 'low-spec'
    historyLimitEnabled: boolean
    historyLimitMultiplier?: number
    route: 'complete' | 'windowed' | 'history-window' | 'summary-aware' | 'unknown'
    fallback?: GenerationDiagnosticFallback
    admittedMessages?: number
    totalMessages?: number
}

export interface GenerationDiagnosticPhaseDetails {
    outcome?: GenerationDiagnosticOutcome
    skipReason?: GenerationCheckpointSkipReason
    resultKind?: 'buffered' | 'streaming' | 'multiline' | 'failed'
    savePath?: GenerationSavePath
    reason?: GenerationFailureReason
}

export interface GenerationPersistenceDiagnostic {
    boundary: 'checkpoint' | 'final'
    savePath: GenerationSavePath
    pendingEvents?: number
    dirtyRecords?: number
    unacknowledgedMs?: number
    expectedRevision?: number
    acknowledgedRevision?: number
}

/** What output listeners receive; counts are present once the event is built. */
export interface GenerationListenerPayloadDiagnostic {
    listeners: number
    fullHistoryListeners: number
    conversations?: number
    messages?: number
    messageCharacters?: number
}

/**
 * One external sync receive or publish run: pages received or segments published, and how it ended.
 * A failed run that cannot tell how much it finished leaves `count` and `more` out.
 */
export interface SyncRunDiagnostic {
    operation: 'receive' | 'publish'
    count?: number
    more?: boolean
    outcome: 'complete' | 'failed' | 'cancelled'
    durationMs: number
}

export interface GenerationDiagnosticTrace {
    admission(value: GenerationDiagnosticAdmission): void
    phase(phase: GenerationDiagnosticPhase, edge: 'enter' | 'exit', details?: GenerationDiagnosticPhaseDetails): void
    persistence(value: GenerationPersistenceDiagnostic): void
    listenerPayload(value: GenerationListenerPayloadDiagnostic): void
}

/** The store operations whose commit position is kept for exit and failure reports. */
export type StoreOperation =
    | 'preset-add' | 'preset-import' | 'preset-activation' | 'preset-deletion'
    | 'character-import' | 'character-update' | 'character-trash' | 'character-restore' | 'character-deletion'
    | 'module-save' | 'plugin-save' | 'persona-save' | 'settings-save'
    | 'startup' | 'full-refresh' | 'sync-apply'
export type StoreOperationPhase = 'read' | 'preparation' | 'write-entry' | 'write-outcome' | 'projection' | 'settled'
export type StoreOperationError =
    | 'revision-conflict' | 'snapshot-released' | 'quota' | 'fenced' | 'cancelled'
    | 'busy' | 'validation' | 'store' | 'error'

export interface StoreOperationTrace {
    phase(phase: StoreOperationPhase, revision?: number): void
    /** Reports the error's category at the last phase reached. */
    failed(error: unknown, revision?: number): void
}

const errorNames: Record<string, StoreOperationError> = {
    RevisionConflictError: 'revision-conflict', SnapshotReleasedError: 'snapshot-released',
    QuotaExceededError: 'quota', PersistentMutationFencedError: 'fenced', AbortError: 'cancelled',
}
const errorCodes: Record<string, StoreOperationError> = {
    'revision-conflict': 'revision-conflict', 'snapshot-released': 'snapshot-released',
    'commit-busy': 'busy', 'library-operation-busy': 'busy', 'library-file-operation-busy': 'busy',
    validation: 'validation', 'store-error': 'store', 'commit-decode': 'store', 'schema-mismatch': 'store',
}

/** Classifies a store error by its name or native code only; its message never leaves the page. */
function storeOperationError(error: unknown): StoreOperationError {
    if (!error || typeof error !== 'object') return 'error'
    const { name, code } = error as { name?: unknown; code?: unknown }
    return (typeof code === 'string' ? errorCodes[code] : undefined)
        ?? (typeof name === 'string' ? errorNames[name] : undefined)
        ?? 'error'
}

const PENDING_OPERATION_EVENTS = 32

type DiagnosticInvoke = (command: string, args: Record<string, unknown>) => Promise<unknown>

export type GenerationDiagnostics = ReturnType<typeof createGenerationDiagnostics>

type LoadStage = 'startup' | 'character-image' | 'character-open' | 'chat-rows'

export function createGenerationDiagnostics(options: {
    enabled: boolean
    invoke: DiagnosticInvoke
    signal?: AbortSignal
    now?: () => number
}) {
    const now = options.now ?? (() => performance.now())
    let documentSequence: number | null = null
    let generationSequence = 0
    let operationSequence = 0
    let eventSequence = 0
    const reportedLoads = new Set<LoadStage>()
    let lastInterruption = -1
    let pageHidden = false
    let background = false
    let frozen = false
    // Startup runs before the native handshake returns, so its operation events wait for it.
    let pendingOperations: Record<string, unknown>[] = []
    let started = false
    let pendingHandshake: Promise<void> | null = null
    let handshakeUnavailable = false
    const active = () => options.enabled && !options.signal?.aborted
    const handshake = (): Promise<void> => {
        if (!active() || handshakeUnavailable) return Promise.resolve()
        if (pendingHandshake) return pendingHandshake
        try {
            pendingHandshake = options.invoke('native_generation_diagnostic', { event: { kind: 'document-start' } })
                .then((value) => {
                    pendingHandshake = null
                    if (!active()) return
                    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
                        documentSequence = value
                        const pending = pendingOperations
                        pendingOperations = []
                        for (const event of pending) send(event)
                    } else {
                        documentSequence = null
                        handshakeUnavailable = value !== 0
                        if (handshakeUnavailable) pendingOperations = []
                    }
                }, () => {
                    pendingHandshake = null
                    documentSequence = null
                    handshakeUnavailable = true
                    pendingOperations = []
                })
            return pendingHandshake
        } catch {
            documentSequence = null
            handshakeUnavailable = true
            pendingOperations = []
            return Promise.resolve()
        }
    }
    const recoverStale = async (error: unknown, event: Record<string, unknown>) => {
        if (error !== 'stale-diagnostic-document' || !active()) return
        if (documentSequence === event.documentSequence) await handshake()
        if (!active() || documentSequence === null || documentSequence === event.documentSequence) return
        try {
            // A delayed native page-start can invalidate the initial handshake.
            // Retry only this event, retaining its ordering against later phases.
            await options.invoke('native_generation_diagnostic', { event: { ...event, documentSequence } })
        } catch {}
    }
    const send = (event: Record<string, unknown>) => {
        if (!active()) return
        if (documentSequence === null) {
            if ((event.kind === 'operation' || event.kind === 'slow-load') && !handshakeUnavailable && pendingOperations.length < PENDING_OPERATION_EVENTS) {
                pendingOperations.push(event)
            }
            if (started) void handshake()
            return
        }
        const sequenced = { ...event, documentSequence, eventSequence: ++eventSequence }
        try {
            void options.invoke('native_generation_diagnostic', { event: sequenced })
                .catch(error => recoverStale(error, sequenced))
        } catch (error) {
            void recoverStale(error, sequenced)
        }
    }
    return {
        startDocument(): void {
            if (!active() || started) return
            started = true
            if (options.signal && typeof document !== 'undefined') {
                pageHidden = isPageHidden()
                const unsubscribe = subscribePageVisibility(() => {
                    const hidden = isPageHidden()
                    if (pageHidden === hidden) return
                    pageHidden = hidden
                    lastInterruption = now()
                })
                options.signal.addEventListener('abort', unsubscribe, { once: true })
            }
            void handshake()
        },
        generation(): GenerationDiagnosticTrace {
            const sequence = ++generationSequence
            const emit = (event: Record<string, unknown>) => {
                send({ ...event, generationSequence: sequence })
            }
            return {
                admission: (value) => emit({
                    kind: 'admission', intent: value.intent, displayMode: value.displayMode,
                    profile: value.profile, historyLimitEnabled: value.historyLimitEnabled,
                    historyLimitMultiplier: value.historyLimitMultiplier, route: value.route,
                    fallback: value.fallback, admittedMessages: value.admittedMessages,
                    totalMessages: value.totalMessages,
                }),
                phase: (phase, edge, details) => emit({
                    kind: 'phase', phase, edge, outcome: details?.outcome,
                    skipReason: details?.skipReason, resultKind: details?.resultKind,
                    savePath: details?.savePath, reason: details?.reason,
                }),
                persistence: (value) => emit({
                    kind: 'persistence', boundary: value.boundary, savePath: value.savePath,
                    pendingEvents: value.pendingEvents, dirtyRecords: value.dirtyRecords,
                    unacknowledgedMs: value.unacknowledgedMs,
                    expectedRevision: value.expectedRevision, acknowledgedRevision: value.acknowledgedRevision,
                }),
                listenerPayload: (value) => emit({
                    kind: 'listener-payload', listeners: value.listeners,
                    fullHistoryListeners: value.fullHistoryListeners, conversations: value.conversations,
                    messages: value.messages, messageCharacters: value.messageCharacters,
                }),
            }
        },
        lifecycle(event: GenerationLifecycleEvent, trimLevel?: number): void {
            // A desktop session-end flush has no matching start if logout is cancelled.
            if (event === 'stop' && !isTauriAndroid) {
                lastInterruption = now()
            } else if (event === 'stop' || event === 'background') {
                background = true
            } else if (background && (event === 'start' || event === 'active')) {
                background = false
                lastInterruption = now()
            } else if (event === 'freeze') {
                frozen = true
            } else if (frozen && event === 'resume') {
                frozen = false
                lastInterruption = now()
            }
            send({ kind: 'lifecycle', event, ...(trimLevel === undefined ? {} : { trimLevel }) })
        },
        loadFinished(stage: LoadStage, start: number, timing?: { boot: [number, number, number, number] } | { sourceReady: number }): void {
            if (!active() || pageHidden || background || frozen || start <= lastInterruption || reportedLoads.has(stage)) return
            const durationMs = Math.round(now() - start)
            if (durationMs < (stage === 'startup' ? 3000 : 1000)) return
            reportedLoads.add(stage)
            const boot = timing && 'boot' in timing ? timing.boot : undefined
            send({
                kind: 'slow-load', stage, durationMs,
                ...(timing && 'sourceReady' in timing && { sourceMs: Math.round(timing.sourceReady - start) }),
                ...(boot && {
                    localDataMs: Math.round(boot[0] - start),
                    accountMs: Math.round(boot[1] - boot[0]),
                    servicesMs: Math.round(boot[2] - boot[1]),
                    pluginsMs: Math.round(boot[3] - boot[2]),
                }),
            })
        },
        /** Native code keeps the latest phase for exit reports and writes failures to the log. */
        storeOperation(operation: StoreOperation): StoreOperationTrace {
            const sequence = ++operationSequence
            const startedAt = now()
            let reached: StoreOperationPhase = 'read'
            const emit = (phase: StoreOperationPhase, revision: number | undefined, error?: StoreOperationError) => {
                reached = phase
                send({
                    kind: 'operation', operationSequence: sequence, operation, phase,
                    elapsedMs: Math.max(0, Math.round(now() - startedAt)),
                    revision: Number.isSafeInteger(revision) ? revision : undefined, error,
                })
            }
            return {
                phase: (phase, revision) => emit(phase, revision),
                failed: (error, revision) => emit(reached, revision, storeOperationError(error)),
            }
        },
        /** Native code keeps only the runs made while the app is off screen. */
        syncRun(value: SyncRunDiagnostic): void {
            send({ kind: 'sync-run', target: 'external', operation: value.operation, count: value.count, more: value.more, outcome: value.outcome, durationMs: Math.max(0, Math.round(value.durationMs)) })
        },
    }
}

const documentLifetime = new AbortController()
if (isTauri && typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => documentLifetime.abort(), { once: true })
}
export const generationDiagnostics = createGenerationDiagnostics({
    enabled: isTauri, invoke: (command, args) => invoke(command, args), signal: documentLifetime.signal,
})
