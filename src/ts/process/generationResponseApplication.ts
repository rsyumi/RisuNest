import { setStreamingConversation, clearStreamingConversation } from '../storage/streamingConversationRegistry'
import { precomputedResponseVariants } from '../responseVariants'
import { safeStructuredClone } from '../safeStructuredClone'
import type { ActiveConversationSession } from '../storage/activeConversationSession'
import type {
    Chat,
    Message,
    MessageGenerationInfo,
    MessagePresetInfo,
    StreamingDisplayOptimizationMode,
} from '../storage/database.svelte'
import {
    captureGenerationConversationOperation,
    captureGenerationTailFallbackOperation,
    recaptureGenerationConversationOperation,
    type GenerationConversationOperation,
} from './generationConversationOperation'
import type { requestDataResponse } from './request/request'
import { consumeStreamingDisplayStream } from './streamingDisplayStream'
import { beginDisplayWork } from '../displayRecovery.svelte'
import { historyLength } from './historyWindowIndex'
import type { ConversationCommitObserver } from './conversationOperationContext'
import type { GenerationDiagnosticTrace, GenerationDiagnosticPhase, GenerationDiagnosticOutcome, GenerationFailureReason } from '../generationDiagnostics'
import { createGenerationCheckpoints, type GenerationCheckpointPersistence } from './generationCheckpoints'
import type { alertData } from '../alert'
import { alertStore } from '../alertQueue'
import { beginGenerationOutputScript, openGenerationOutputPhase, type GenerationScriptPosition } from './generationOutputPhase'
import { isConversationStop } from './conversationStop'

export interface GenerationResponseProcessingOptions {
    onConversationCommit?: ConversationCommitObserver
    cache: 'normal' | 'bypass'
    signal: AbortSignal
    regexWorker: true
    outputPosition?: GenerationScriptPosition
    /** Holds Lua handler errors for the caller to show, instead of showing them now. */
    luaErrors?: alertData[]
}

export interface GenerationResponseOperationContext {
    getCurrentSession(): ActiveConversationSession | null
    getTargetChat(): Chat | null | undefined
    isOwnerCurrent(): boolean
    prepareOutputPosition?(absoluteIndex: number): Promise<boolean>
    onLostOutput?(): void
    /** Brings the target chat up to date before a buffered answer is added; false when it has no place left. */
    prepareAppend?(): boolean | Promise<boolean>
    /** Receives what the response and its scripts write, and no other writer's change. */
    onConversationCommit?: ConversationCommitObserver
    publishTargetChat(chat: Chat): void
    invalidateSession(): void
    incrementReloadKeys(): void
}

export interface GenerationResponseCallbacks {
    reformatContent(data: string): string
    processOutput(
        data: string,
        messageIndex: number,
        options?: GenerationResponseProcessingOptions,
    ): Promise<{ data: string; emoChanged: boolean }>
    runCurrentChatParser(chat: Chat): Chat
    runInlay(data: string): { text: string; promise?: Promise<string> }
    runOutputTrigger(
        chat: Chat,
        onConversationCommit?: ConversationCommitObserver,
    ): Promise<
        | {
              chat?: Chat
              sendAIprompt?: boolean
          }
        | null
        | undefined
    >
    runOutputListeners(chat: Chat, messageIndex: number): Promise<void>
    speak(data: string): Promise<void>
    trimIncompleteResponse(data: string): string
    markResponseApplied(): void
    onProviderFailure(message: string): void
}

export interface ApplyGenerationResponseOptions {
    diagnostics?: GenerationDiagnosticTrace
    response: requestDataResponse & {
        /** The finish reason of each choice, in the order of the choices. */
        finishReasons?: readonly (string | undefined)[]
    }
    abortSignal: AbortSignal
    continueGeneration: boolean
    /** The message to continue, when it is not the last one any more. */
    continueMessageId?: string
    sayingCharacterId: string
    /** The character whose chat receives the response. */
    ownerCharacterId: string
    generationId: string
    generationInfo: MessageGenerationInfo
    promptInfo: MessagePresetInfo
    /** Whether a finish reason means that a limit cut the answer off. */
    isTruncatedFinishReason(reason: string): boolean
    removeIncompleteResponse(): boolean
    streamingDisplayOptimizationMode(): StreamingDisplayOptimizationMode
    ttsAutoSpeech(): boolean
    operation: GenerationResponseOperationContext
    callbacks: GenerationResponseCallbacks
    /** Saves the applied output locally before later output stages; without it nothing is checkpointed. */
    checkpoint?: GenerationCheckpointPersistence
}

export interface GenerationResponseApplication {
    readonly result: string
    readonly emoChanged: boolean
    readonly resendChat: boolean
    hasOutputOwnership(): boolean
    readOutput(): Message | null
    updateOutput(update: (message: Message) => Message): boolean
    release(): void | Promise<void>
}

export async function applyGenerationResponse(
    options: ApplyGenerationResponseOptions,
): Promise<GenerationResponseApplication | null> {
    const isOwnerCurrent = () => !options.abortSignal.aborted
        && options.operation.isOwnerCurrent()
    let outputTarget: GenerationConversationOperation | null = null
    let generationHadOperation = false
    const continueTarget = options.continueMessageId === undefined
        ? { continueLast: true } : { messageId: options.continueMessageId }
    const generationChat = options.operation.getTargetChat()
    const legacyFallbackTarget = options.response.type === 'multiline'
        && options.response.result.length === 0
        && generationChat
        ? captureGenerationTailFallbackOperation({
            session: options.operation.getCurrentSession(),
            getCurrentSession: options.operation.getCurrentSession,
            chat: generationChat,
            getCurrentChat: options.operation.getTargetChat,
            onCommitted: options.operation.onConversationCommit,
            isOwnerCurrent,
        })
        : null
    const getOutputTarget = () => outputTarget ?? legacyFallbackTarget
    const readOutput = (): Message | null => getOutputTarget()?.snapshot() ?? null
    const updateOutput = (update: (message: Message) => Message): boolean => {
        const target = getOutputTarget()
        if (!target) return false
        const message = target.snapshot()
        return message !== null && target.commitMessage(update(message))
    }
    const hasOutputOwnership = () => getOutputTarget()?.isOwned() ?? false
    const outputPosition: GenerationScriptPosition = {
        refresh: options.operation.prepareOutputPosition && (() => {
            const target = getOutputTarget()
            return target?.isOwned()
                ? options.operation.prepareOutputPosition!(target.absoluteIndex)
                : Promise.resolve(false)
        }),
        index() {
            const target = getOutputTarget()
            return target?.isOwned() ? target.absoluteIndex : null
        },
    }
    const checkpoints = options.checkpoint
        ? createGenerationCheckpoints({ ...options.checkpoint, isOwned: hasOutputOwnership, diagnostics: options.diagnostics })
        : null
    const onConversationCommit: ConversationCommitObserver = (commit) => {
        // The receipt proves that this callback committed from our captured version.
        // An unrelated mutation still leaves the old locator invalid.
        getOutputTarget()?.acceptCommit(commit)
        // A receipt that maps positions can bring another writer's rows, which only the reply follows.
        if (!commit.mapSessionIndex) options.operation.onConversationCommit?.(commit)
    }
    const withFinishReason = (info: MessageGenerationInfo, reason: string | undefined): MessageGenerationInfo =>
        reason ? { ...info, stopReason: reason, truncated: options.isTruncatedFinishReason(reason) } : info
    let outputPhase: ReturnType<typeof openGenerationOutputPhase> | undefined
    const startOutput = (phase: 'streaming' | 'processing') => {
        if (!outputPhase && generationChat?.id) {
            outputPhase = openGenerationOutputPhase(
                { characterId: options.ownerCharacterId, conversationId: generationChat.id },
                phase, getOutputTarget, isOwnerCurrent, onConversationCommit, options.operation.onLostOutput,
                options.abortSignal, outputPosition.refresh,
            )
        }
    }
    // The chat that refused the answer is the known one afterwards, so asking again would not refuse it.
    let appendRefused = false
    const findAppendPlace = async (expected: Chat): Promise<Chat | null> => {
        if (appendRefused) return null
        const prepared = options.operation.prepareAppend?.() ?? options.operation.getTargetChat() === expected
        const place = prepared === true || await prepared ? options.operation.getTargetChat() : null
        if (place && isOwnerCurrent()) return place
        appendRefused = true
        return null
    }
    // An open output phase reports a lost reply itself.
    const loseAnswer = () => {
        if (!outputPhase && !options.abortSignal.aborted) options.operation.onLostOutput?.()
        return null
    }
    const processBuffered: GenerationResponseCallbacks['processOutput'] = async (data, index, processing) => {
        try {
            return await options.callbacks.processOutput(data, index, processing)
        } catch (error) {
            // The script no longer found its chat. The answer keeps its own text until its place is checked.
            if (options.abortSignal.aborted || !isConversationStop(error)) throw error
            return { data: options.callbacks.reformatContent(data), emoChanged: false }
        }
    }
    let released = false
    let releasing: Promise<void> | undefined
    const release = () => {
        if (released) return releasing
        released = true
        if (outputPhase && !hasOutputOwnership()) outputPhase.loseOutput()
        const releaseTarget = () => {
            outputTarget?.release()
            legacyFallbackTarget?.release()
            outputTarget = null
        }
        const writes = outputPhase?.close()
        if (writes) return releasing = writes.then(releaseTarget)
        releaseTarget()
    }
    const aggregateOutput = options.response.type === 'multiline' && options.response.result.length > 1
    const phases: GenerationDiagnosticPhase[] = [
        ...(aggregateOutput ? ['output-application'] as const : ['semantic-output', 'inlay', 'tts'] as const),
        'current-chat-parser', 'output-trigger', 'output-listener',
    ]
    const startedPhases = new Set<GenerationDiagnosticPhase>()
    const openPhases = new Set<GenerationDiagnosticPhase>()
    const beginPhase = (phase: GenerationDiagnosticPhase) => {
        if (aggregateOutput && (phase === 'semantic-output' || phase === 'inlay' || phase === 'tts')) return
        if (startedPhases.has(phase)) return
        startedPhases.add(phase)
        openPhases.add(phase)
        options.diagnostics?.phase(phase, 'enter')
    }
    const endPhase = (
        phase: GenerationDiagnosticPhase,
        outcome: GenerationDiagnosticOutcome = options.abortSignal.aborted ? 'aborted' : 'ok',
        reason?: GenerationFailureReason,
    ) => {
        if (!openPhases.delete(phase)) return
        options.diagnostics?.phase(phase, 'exit', { outcome, reason })
    }
    let responseFailed = false
    let streamFailed = false
    let handedOff = false
    let result = ''
    let emoChanged = false
    let resendChat = false

    const applyOutputTrigger = async (chat: Chat, outputMessageId: string | undefined) => {
        beginPhase('output-trigger')
        const finishTrigger = beginGenerationOutputScript(onConversationCommit)
        try {
            let trigger: Awaited<ReturnType<GenerationResponseCallbacks['runOutputTrigger']>> = null
            try {
                trigger = await options.callbacks.runOutputTrigger(chat, onConversationCommit)
            } catch (error) {
                if (!isConversationStop(error)) throw error
            }
            if (!hasOutputOwnership()) return null
            endPhase('output-trigger')
            if (trigger?.sendAIprompt) resendChat = true
            const next = trigger?.chat ?? chat
            if (next !== chat) options.operation.invalidateSession()
            options.operation.publishTargetChat(next)
            const published = options.operation.getTargetChat()
            if (!published || !isOwnerCurrent()) return null
            if (outputTarget && (chat !== next || !outputTarget.isOwned())) {
                outputTarget.release()
                outputTarget = outputMessageId ? recaptureGenerationConversationOperation({
                    session: options.operation.getCurrentSession(),
                    getCurrentSession: options.operation.getCurrentSession,
                    chat: published,
                    getCurrentChat: options.operation.getTargetChat,
                    onCommitted: options.operation.onConversationCommit,
                    isOwnerCurrent,
                    messageId: outputMessageId,
                }) : null
                if (!outputTarget?.isOwned()) return null
            }
            return published
        } finally {
            finishTrigger?.()
        }
    }

    try {
        if (options.abortSignal.aborted) return null
        if (options.response.type === 'fail') {
            options.callbacks.onProviderFailure(options.response.result)
            return null
        }

        if (options.response.type === 'streaming') {
            const streamReader = options.response.result.getReader()
            const reader = {
                read: () => streamReader.read().catch((error: unknown) => {
                    streamFailed = true
                    throw error
                }),
                cancel: () => streamReader.cancel(),
            }
            const targetChat = options.operation.getTargetChat()
            if (!targetChat) return null
            outputTarget = captureGenerationConversationOperation({
                session: options.operation.getCurrentSession(),
                getCurrentSession: options.operation.getCurrentSession,
                chat: targetChat,
                getCurrentChat: options.operation.getTargetChat,
                onCommitted: options.operation.onConversationCommit,
                isOwnerCurrent,
                ...(options.continueGeneration ? continueTarget : {
                    append: {
                        role: 'char',
                        data: '',
                        saying: options.sayingCharacterId,
                        time: Date.now(),
                        generationInfo: options.generationInfo,
                        promptInfo: options.promptInfo,
                        chatId: options.generationId,
                    },
                }),
            })
            generationHadOperation = true
            const initialOutput = outputTarget.snapshot()
            if (initialOutput === null) return null
            startOutput('streaming')
            const prefix = options.continueGeneration ? initialOutput.data : ''
            const outputMessageId = outputTarget.messageId
            let finishReason: string | undefined
            const commitText = (data: string): boolean => {
                if (!options.continueGeneration) return outputTarget?.commitData(data) ?? false
                // A continued message takes over the information of the answer that extends it.
                const current = outputTarget?.snapshot()
                return !!current && outputTarget!.commitMessage({
                    ...current,
                    data,
                    generationInfo: options.generationInfo,
                    promptInfo: options.promptInfo,
                })
            }
            const performanceMode = options.streamingDisplayOptimizationMode()
            // A Lua listener can fail on a partial response that it handles once complete,
            // so only the errors of the latest run, which saw the complete response, are shown.
            let latestLuaErrors: alertData[] = []
            const processStreamingSnapshot = async (
                snapshot: string,
                cache: 'normal' | 'bypass',
                signal: AbortSignal,
            ) => {
                try {
                    beginPhase('semantic-output')
                    const luaErrors: alertData[] = []
                    if (options.operation.prepareOutputPosition
                        && !await options.operation.prepareOutputPosition(outputTarget!.absoluteIndex)) return null
                    if (!hasOutputOwnership() || signal.aborted) return null
                    const processed = await options.callbacks.processOutput(
                        prefix + snapshot,
                        outputTarget!.absoluteIndex,
                        { cache, signal, regexWorker: true, onConversationCommit, luaErrors, outputPosition },
                    )
                    latestLuaErrors = luaErrors
                    return processed
                } catch (error) {
                    if (signal.aborted) return null
                    if (isConversationStop(error)) {
                        // The script's positional edit went stale while it was running.
                        // A surviving reply still accepts the stream's own text.
                        return hasOutputOwnership()
                            ? { data: options.callbacks.reformatContent(prefix + snapshot), emoChanged: false }
                            : null
                    }
                    if (commitText(options.callbacks.reformatContent(prefix + snapshot))) {
                        options.callbacks.markResponseApplied()
                        options.operation.incrementReloadKeys()
                    }
                    throw error
                }
            }
            // Streaming renders into the chat, which a recovery record covers.
            const displayWork = beginDisplayWork(targetChat.id
                ? { characterId: options.ownerCharacterId, conversationId: targetChat.id }
                : null)
            let streamCompleted = false
            try {
                if (targetChat.id) setStreamingConversation(targetChat.id, performanceMode)
                // The session records the flags, so a save before the first streamed edit covers the response.
                outputTarget.commitMetadata({
                    isStreaming: true,
                    activeStreamingDisplayOptimizationMode: performanceMode,
                })
                options.operation.incrementReloadKeys()
                if (displayWork.ready) await displayWork.ready
                const streamResult = await consumeStreamingDisplayStream({
                    mode: performanceMode,
                    reader,
                    abortSignal: options.abortSignal,
                    isOwned: outputTarget.isOwned,
                    getSnapshot: (value) => {
                        // Keys that start with two underscores carry stream state, not text.
                        const textKey = Object.keys(value).find((key) => !key.startsWith('__'))
                        if (textKey === undefined) return result
                        const snapshot = value[textKey] || ''
                        return options.removeIncompleteResponse()
                            ? options.callbacks.trimIncompleteResponse(snapshot)
                            : snapshot
                    },
                    onValue: (value, snapshot) => {
                        result = snapshot
                        finishReason = value['__finish_reason'] || finishReason
                    },
                    onEndOfStream: () => outputPhase?.endStream(),
                    processSemantic: async ({ value }, context) => {
                        const cache = performanceMode === 'strong' ? 'normal' : 'bypass'
                        const processed = await processStreamingSnapshot(
                            value,
                            cache,
                            context.signal,
                        )
                        if (processed === null || !context.canCommit()) return
                        if (!commitText(processed.data)) return
                        options.callbacks.markResponseApplied()
                        emoChanged = processed.emoChanged
                        options.operation.incrementReloadKeys()
                        checkpoints?.applied()
                    },
                    processPreview: async ({ value }, context) => {
                        if (!context.canCommit()) return
                        if (!commitText(options.callbacks.reformatContent(prefix + value))) return
                        options.callbacks.markResponseApplied()
                        options.operation.incrementReloadKeys()
                        checkpoints?.applied()
                    },
                    beforeCompletion: checkpoints ? () => checkpoints.checkpoint() : undefined,
                })
                streamCompleted = streamResult.completed
                // Before the stream's end is shown, so the row is drawn once for both.
                const finished = streamCompleted && finishReason ? outputTarget.snapshot() : null
                if (finished) {
                    outputTarget.commitMessage({
                        ...finished,
                        generationInfo: withFinishReason(finished.generationInfo ?? options.generationInfo, finishReason),
                    })
                }
            } finally {
                checkpoints?.stop()
                displayWork.release()
                if (targetChat.id) clearStreamingConversation(targetChat.id)
                outputTarget.commitMetadata({
                    isStreaming: false,
                    activeStreamingDisplayOptimizationMode: undefined,
                })
                options.operation.incrementReloadKeys()
            }

            if (!streamCompleted) return null
            endPhase('semantic-output')

            if (!outputTarget.isOwned()) return null
            if (options.operation.prepareOutputPosition
                && !await options.operation.prepareOutputPosition(outputTarget.absoluteIndex)) return null
            for (const notice of latestLuaErrors) alertStore.set(notice)
            beginPhase('current-chat-parser')
            const currentChat = options.callbacks.runCurrentChatParser(targetChat)
            endPhase('current-chat-parser')
            options.operation.publishTargetChat(currentChat)
            if (!outputTarget.refresh()) return null
            if (!await applyOutputTrigger(currentChat, outputMessageId) || !hasOutputOwnership()) return null
            const outputMessage = outputTarget.snapshot()
            if (outputMessage) {
                beginPhase('inlay')
                const inlay = options.callbacks.runInlay(outputMessage.data)
                if (!outputTarget.commitData(inlay.text)) return null
                if (inlay.promise) {
                    const inlayData = await inlay.promise
                    if (!outputTarget.commitData(inlayData)) return null
                }
            }
            endPhase('inlay')
            const outputChat = options.operation.getTargetChat()
            if (!outputChat || !outputTarget.isOwned()) return null
            if (options.operation.prepareOutputPosition
                && !await options.operation.prepareOutputPosition(outputTarget.absoluteIndex)) return null
            beginPhase('output-listener')
            await options.callbacks.runOutputListeners(
                outputChat,
                outputTarget.absoluteIndex,
            )
            if (!outputTarget.isOwned()) return null
            endPhase('output-listener')
            if (options.ttsAutoSpeech()) {
                beginPhase('tts')
                await options.callbacks.speak(result)
                endPhase('tts')
            }
        } else {
            const messages = options.response.type === 'success'
                ? [['char', options.response.result]] as const
                : options.response.type === 'multiline'
                    ? options.response.result
                    : []
            const finishReasons = options.response.type === 'success'
                ? [options.response.finishReason]
                : options.response.type === 'multiline'
                    ? options.response.finishReasons ?? []
                    : []
            const generationInfo = withFinishReason(options.generationInfo, finishReasons[0])
            const multilineRerolls: string[] = []
            let outputMessageId: string | undefined
            if (aggregateOutput) beginPhase('output-application')
            for (let index = 0; index < messages.length; index++) {
                const message = messages[index]
                const messageText = message[1]
                const operationChat = options.operation.getTargetChat()
                if (!operationChat || !isOwnerCurrent()) return null
                let messageIndex = historyLength(operationChat)
                const continuingFirstMessage = index === 0 && options.continueGeneration
                let continueBaseData = ''
                let appendPlace: Chat | null = null
                // The scripts of an answer without its own row run after the last message as it is now.
                const tailPosition: GenerationScriptPosition = {
                    refresh: async () => outputTarget
                        ? !outputPosition.refresh || await outputPosition.refresh()
                        : await findAppendPlace(operationChat) !== null,
                    index() {
                        const chat = options.operation.getTargetChat()
                        return chat && isOwnerCurrent() && (!outputTarget || hasOutputOwnership()) ? historyLength(chat) : null
                    },
                }
                if (continuingFirstMessage) {
                    outputTarget = captureGenerationConversationOperation({
                        session: options.operation.getCurrentSession(),
                        getCurrentSession: options.operation.getCurrentSession,
                        chat: operationChat,
                        getCurrentChat: options.operation.getTargetChat,
                        onCommitted: options.operation.onConversationCommit,
                        isOwnerCurrent,
                        ...continueTarget,
                    })
                    generationHadOperation = true
                    const beforeChat = outputTarget.snapshot()
                    if (!beforeChat) return null
                    startOutput('processing')
                    continueBaseData = beforeChat.data
                }
                let processed: Awaited<ReturnType<GenerationResponseCallbacks['processOutput']>>
                try {
                    beginPhase('semantic-output')
                    processed = await processBuffered(messageText, messageIndex, {
                        cache: 'normal',
                        signal: options.abortSignal,
                        regexWorker: true,
                        onConversationCommit,
                        outputPosition: tailPosition,
                    })
                    if (!isOwnerCurrent()) return loseAnswer()
                    if (index === 0 && !continuingFirstMessage) {
                        appendPlace = await findAppendPlace(operationChat)
                        if (!appendPlace) return loseAnswer()
                    }
                    if (continuingFirstMessage) {
                        if (outputPosition.refresh && !await outputPosition.refresh()) return null
                        const position = outputPosition.index()
                        if (position === null) return null
                        messageIndex = position
                        processed = await processBuffered(
                            continueBaseData + messageText,
                            messageIndex,
                            {
                                cache: 'normal',
                                signal: options.abortSignal,
                                regexWorker: true,
                                onConversationCommit,
                                outputPosition,
                            },
                        )
                        if (!isOwnerCurrent()) return null
                    }
                } catch (error) {
                    if (options.abortSignal.aborted) return null
                    const fallbackData = options.callbacks.reformatContent(
                        continueBaseData + messageText,
                    )
                    let applied = false
                    try {
                        if (continuingFirstMessage) {
                            applied =
                                outputTarget?.commitMessage({
                                    ...outputTarget.snapshot(),
                                    role: 'char',
                                    data: fallbackData,
                                    saying: options.sayingCharacterId,
                                    time: Date.now(),
                                    generationInfo,
                                    promptInfo: options.promptInfo,
                                    chatId: options.generationId,
                                }) ?? false
                            outputMessageId = outputTarget?.messageId
                        } else if (index === 0 && (appendPlace ??= await findAppendPlace(operationChat))) {
                            outputTarget = captureGenerationConversationOperation({
                                session: options.operation.getCurrentSession(),
                                getCurrentSession: options.operation.getCurrentSession,
                                chat: appendPlace,
                                getCurrentChat: options.operation.getTargetChat,
                                onCommitted: options.operation.onConversationCommit,
                                isOwnerCurrent,
                                append: {
                                    role: message[0],
                                    data: fallbackData,
                                    saying: options.sayingCharacterId,
                                    time: Date.now(),
                                    generationInfo,
                                    promptInfo: options.promptInfo,
                                    chatId: options.generationId,
                                },
                            })
                            generationHadOperation = true
                            applied = outputTarget.isOwned()
                            outputMessageId = outputTarget.messageId
                        } else {
                            applied = outputTarget?.commitData(fallbackData) ?? false
                        }
                        if (applied) {
                            result = fallbackData
                            options.callbacks.markResponseApplied()
                            options.operation.incrementReloadKeys()
                        }
                    } catch {}
                    throw error
                }

                if (index === messages.length - 1) endPhase('semantic-output')
                if (options.removeIncompleteResponse()) {
                    processed.data = options.callbacks.trimIncompleteResponse(processed.data)
                }
                result = processed.data
                beginPhase('inlay')
                const inlay = options.callbacks.runInlay(result)
                result = inlay.text
                emoChanged = processed.emoChanged
                if (continuingFirstMessage) {
                    if (
                        !outputTarget?.commitMessage({
                            ...outputTarget.snapshot(),
                            role: 'char',
                            data: result,
                            saying: options.sayingCharacterId,
                            time: Date.now(),
                            generationInfo,
                            promptInfo: options.promptInfo,
                            chatId: options.generationId,
                        })
                    )
                        return null
                    options.callbacks.markResponseApplied()
                    await checkpoints?.checkpoint()
                    if (!outputTarget.isOwned()) return null
                    if (inlay.promise) {
                        const inlayData = await inlay.promise
                        if (!outputTarget.commitData(inlayData)) return null
                    }
                    outputMessageId = outputTarget.messageId
                    multilineRerolls.push(result)
                } else if (index === 0) {
                    outputTarget = captureGenerationConversationOperation({
                        session: options.operation.getCurrentSession(),
                        getCurrentSession: options.operation.getCurrentSession,
                        chat: appendPlace!,
                        getCurrentChat: options.operation.getTargetChat,
                        onCommitted: options.operation.onConversationCommit,
                        isOwnerCurrent,
                        append: {
                            role: message[0],
                            data: result,
                            saying: options.sayingCharacterId,
                            time: Date.now(),
                            generationInfo,
                            promptInfo: options.promptInfo,
                            chatId: options.generationId,
                        },
                    })
                    generationHadOperation = true
                    if (!outputTarget.isOwned()) return null
                    startOutput('processing')
                    options.callbacks.markResponseApplied()
                    await checkpoints?.checkpoint()
                    if (!outputTarget.isOwned()) return null
                    if (inlay.promise) {
                        const inlayData = await inlay.promise
                        if (!outputTarget.commitData(inlayData)) return null
                    }
                    multilineRerolls.push(result)
                    outputMessageId = outputTarget.messageId
                } else {
                    multilineRerolls.push(result)
                }
                if (index === messages.length - 1) endPhase('inlay')
                options.operation.incrementReloadKeys()
                if (options.ttsAutoSpeech()) {
                    beginPhase('tts')
                    await options.callbacks.speak(result)
                    if (index === messages.length - 1) endPhase('tts')
                }
            }

            if (aggregateOutput) endPhase('output-application')
            if (multilineRerolls.length > 1) {
                const message = outputTarget?.snapshot()
                if (message) {
                    const carrier = precomputedResponseVariants(message, multilineRerolls)
                    carrier.responseVariants!.candidates.forEach(({ messages: [reply] }, index) => {
                        reply.generationInfo = safeStructuredClone(withFinishReason(options.generationInfo, finishReasons[index]))
                    })
                    if (!outputTarget!.commitMessage(carrier)) return null
                }
            }

            const outputChat = options.operation.getTargetChat()
            if (!outputChat || !isOwnerCurrent()) return null
            if (outputTarget && !outputTarget.isOwned()) return null
            if (outputTarget && options.operation.prepareOutputPosition
                && !await options.operation.prepareOutputPosition(outputTarget.absoluteIndex)) return null
            beginPhase('current-chat-parser')
            const currentChat = options.callbacks.runCurrentChatParser(outputChat)
            endPhase('current-chat-parser')
            options.operation.publishTargetChat(currentChat)
            if (!getOutputTarget()?.refresh()) return null
            const publishedChat = await applyOutputTrigger(currentChat, outputMessageId)
            if (!publishedChat) return null
            if (generationHadOperation) {
                if (!outputTarget || !outputTarget.isOwned()) return null
                if (options.operation.prepareOutputPosition
                    && !await options.operation.prepareOutputPosition(outputTarget.absoluteIndex)) return null
                beginPhase('output-listener')
                await options.callbacks.runOutputListeners(
                    publishedChat,
                    outputTarget.absoluteIndex,
                )
                if (!outputTarget.isOwned()) return null
                endPhase('output-listener')
            }
        }

        const application: GenerationResponseApplication = {
            result,
            emoChanged,
            resendChat,
            hasOutputOwnership,
            readOutput,
            updateOutput,
            release,
        }
        handedOff = true
        return application
    } catch (error) {
        responseFailed = true
        throw error
    } finally {
        const outcome: GenerationDiagnosticOutcome = options.abortSignal.aborted ? 'aborted'
            : responseFailed || options.response.type === 'fail' ? 'failed'
            : handedOff ? 'ok' : 'stale'
        const reason = outcome !== 'failed' ? undefined : streamFailed ? 'stream-error' : 'error'
        for (const phase of openPhases) endPhase(phase, outcome, reason)
        for (const phase of phases) {
            if (startedPhases.has(phase)) continue
            // A stream cut before its first snapshot still fails the output it carried.
            if (reason === 'stream-error' && phase === 'semantic-output') options.diagnostics?.phase(phase, 'exit', { outcome, reason })
            else options.diagnostics?.phase(phase, 'exit', { outcome: 'skipped' })
        }
        if (!handedOff) await release()
    }
}
