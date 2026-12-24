<script lang="ts">
    import { risuChatParser } from 'src/ts/parser/parser.svelte'
    import { pluginStartupGate } from 'src/ts/plugins/pluginStartupGate'
    import { refuseGenerationWhilePluginsWait } from 'src/ts/plugins/pluginStartupRefusal'
    import { reserveUserGeneration } from 'src/ts/process/userGeneration'
    import { captureChatParserContextSeed, createChatParserContextSeed } from 'src/ts/chatParserContextSeed.svelte'
    import { ScreenshotPreparationError } from 'src/ts/chatScreenshotErrors'
    import { v4 } from 'uuid'
    import { alertConfirm } from 'src/ts/alert'

    import Suggestion from './Suggestion.svelte';
    import { createLiveChatParserIndirections, createLiveChatParserSource } from 'src/ts/liveDisplayParserLease';
    import { CameraIcon, ChevronDownIcon, ChevronUpIcon, ChevronsDownIcon, ChevronsUpIcon, DatabaseIcon, GlobeIcon, ImagePlusIcon, LanguagesIcon, Laugh, MenuIcon, MicOffIcon, PackageIcon, Plus, RefreshCcwIcon, ReplyIcon, Send, StepForwardIcon, XIcon, BrainIcon, ArrowDown, SparkleIcon, CompassIcon, ChevronRightIcon } from "@lucide/svelte";
    import { selectedCharID, PlaygroundStore, createSimpleCharacter, hypaV3ModalOpen, ScrollToMessageStore, additionalChatMenu, additionalFloatingActionButtons, easyPanelStore, chatPanelStore, onboardingModalStore, moduleScopeMenuOpen } from "../../ts/stores.svelte";
    import { onDestroy } from 'svelte';
    import { ChatComposerState, chatScreenState, type SubmittedChatComposer } from '../../ts/ui/chatScreenState.svelte';
    import { isCompositionKey } from 'src/ts/hotkeyModifier';
    import { getDeviceSettings } from 'src/ts/storage/deviceSettings';
    import { forgetDisplayRecovery, isDisplayRecoveryMarked, type DisplayRecoveryTarget } from 'src/ts/displayRecovery.svelte';
    import { requestScriptDisplayRefresh } from 'src/ts/process/scriptDisplayRefresh';
    import { shouldSendMessage } from 'src/ts/ui/messageSendKey';
    import { navigationActivity } from 'src/ts/ui/navigationActivity';
    import { type Chat as ChatRecord, type Database, type character, type Message } from "../../ts/storage/database.svelte";
    import { DBState } from 'src/ts/stores.svelte';
    import { chatProcessStage, doingChat, sendChat, notifyGenerationCompletion, getSelectedBoundedGenerationFallbackReason, getHistoryWindowMemoryMode, openSelectedHistoryWindow } from "../../ts/process/index.svelte";
    import { beginGenerationEndRun, type GenerationEndRun, type GenerationEndStatus } from "../../ts/process/generationEnd";
    import { generationCancellation, reserveGeneration, type GenerationReservation } from '../../ts/process/generationState';
    import { getPersonaPrompt, parseKeyValue, sleep } from "../../ts/util";
    import { language } from "../../lang";
    import { isExpTranslator, translate } from "../../ts/translator/translator";
    import { alertError, alertNormal, showHypaV2Alert } from "../../ts/alert";
    import sendSound from '../../etc/send.mp3'
    import { createPromptScriptOperationScope, processScript, type ProcessScriptCaptureContext } from "src/ts/process/scripts";
    import { PersistentMutationFencedError } from 'src/ts/storage/saveCoordinator';
    import { stopTTS } from "src/ts/process/tts";
    import MainMenu from '../UI/MainMenu.svelte';
    import AssetInput from './AssetInput.svelte';
    import { aiLawApplies, chatFoldedState, chatFoldedStateMessageIndex, downloadFile, LocalWriter } from 'src/ts/globalApi.svelte';
    import { runTrigger } from 'src/ts/process/triggers';
    import { generateResponseCandidate, generateWindowedResponseCandidate, moveResponseCandidate, moveWindowedResponseCandidate, type OpenResponseTail } from 'src/ts/durableReroll'
    import { responseRange } from 'src/ts/responseVariants'
    import { processMultiCommand } from 'src/ts/process/command'
    import { postChatFile } from 'src/ts/process/files/multisend';
    import { maxNewInlayInputBytes } from 'src/ts/process/files/inlays';
    import { chatInputMediaDrop } from 'src/ts/importIntake/drop';
    import { chatMediaDragOver } from 'src/ts/importIntake/chatMediaDrop';
    import InlayFilePreview from './InlayFilePreview.svelte';
    import OnboardingFloatingButton from '../Others/OnboardingFloatingButton.svelte';

    import Chats from './Chats.svelte';
    import Button from '../UI/GUI/Button.svelte';
    import PluginDefinedIcon from '../Others/PluginDefinedIcon.svelte';
    import { getActiveOnboarding, isOnboardingPending } from 'src/ts/onboarding';
    import { getActiveConversationSession, getPersistentDataRuntime } from '../../ts/storage/persistentDataRuntime.svelte';
    import type { ActiveConversationSession } from '../../ts/storage/activeConversationSession';
    import {
        appendConversationMessage,
        captureConversationMutationTarget,
        isConversationMutationTargetCurrent,
        type ConversationMutationTarget,
    } from '../../ts/conversationMutations';
    import { appendDefaultChatInput } from './defaultChatInput';

    import {
        LatestChatScrollRequestGuard,
        navigateCapturedChatMessage,
        queryChatMessageTargetById,
        type CapturedChatMessageTarget,
    } from '../../ts/chatMessageUi'
    import type { ChatViewportHandle } from '../../ts/chatViewport';

    import ChatScreenshotDialog from './ChatScreenshotDialog.svelte'
    import ChatScreenshotCaptureSurface from './ChatScreenshotCaptureSurface.svelte';
    import {
        snapshotChatScreenshotCharacter,
        type ChatScreenshotDialogSnapshot,
        type ChatScreenshotRenderContext,
    } from 'src/ts/chatScreenshotRange';
    import {
        openChatScreenshotSourceLease,
        type ChatScreenshotSourceLease,
    } from 'src/ts/chatScreenshotSourceLease';
    import { canExportLongScreenshotArchive, captureChatScreenshot, createDomScreenshotEncoder, type ChatScreenshotSurface } from 'src/ts/chatScreenshotCapture';
    import { createStreamingScreenshotArchive } from 'src/ts/chatScreenshotArchive';
    import { createAndroidScreenshotArchiveWriter, createIOSScreenshotArchiveWriter, createNativeScreenshotArchiveWriter, describeScreenshotPublicationError } from 'src/ts/nativeScreenshotArchiveWriter';
    import { isTauri, isTauriAndroid, isTauriDesktop, isTauriIOS } from 'src/ts/platform';
    import { isAndroidSafFileJobsEnabled } from 'src/ts/storage/androidSafBridge';
    import { getModuleAssets, getModuleLorebooks, getModuleRegexScripts, getModules, getModuleTriggers } from 'src/ts/process/modules';
    import { ColorSchemeTypeStore } from 'src/ts/gui/colorscheme';
    import { HideIconStore } from 'src/ts/stores.svelte';
    import { SelectedConversationViewportBinding } from '../../ts/selectedConversationViewportBinding';
    import { isMetadataOnlySelectedConversation } from '../../ts/storage/selectedConversationLifecycle';
    import { cloneConversationMetadata } from '../../ts/storage/selectedConversationLifecycle';
    import { pluginV2 } from '../../ts/plugins/plugins.svelte';
    import {
        bindCompleteLiveParserContextAuthority,
        collectLiveChatParserUnsafeDependencies,
        createSelectedConversationLiveParserProjectionResolver,
    } from '../../ts/selectedConversationLiveParserProjection';
    import type { CurrentChatMessageTarget } from '../../ts/chatMessageUi';
    import {
        createSelectedConversationOperations,
        type CompleteSelectedConversationContext,
    } from '../../ts/selectedConversationOperations';
    import { SelectedConversationPromotionStaleError } from '../../ts/storage/activeWorkingSet.svelte';

    interface ConversationOperationAuthority {
        character: Database['characters'][number]
        conversation: ChatRecord
        session: ActiveConversationSession | null
    }

    interface ConversationOperationContext {
        requireCurrent(): ConversationOperationAuthority
    }
    import { readSelectedConversationLatestTail } from '../../ts/selectedConversationTail';
    import { writeConversationSuggestions } from '../../ts/autoSuggestionMetadata';
    import { moveAlternateGreeting } from './conversationStartMutations';

    const loadPlaygroundMenu = () => import('../Playground/PlaygroundMenu.svelte').then(m => m.default);
    
    interface Props {
        openChatList?: boolean;
        customStyle?: string;
    }

    const emptyComposer = new ChatComposerState()
    let disposed = false
    let openMenu = $state(false)
    let rerollBusy = $state(false)
    let sending = $state(false)
    let doingChatInputTranslate = false
    let toggleStickers: boolean = $state(false)
    let showNewMessageButton = $state(false)
    let chatsInstance: ChatViewportHandle | undefined = $state()
    let isScrollingToMessage = $state(false)
    let { openChatList = $bindable(false), customStyle = '' }: Props = $props();
    const persistentRuntime = getPersistentDataRuntime()
    const selectedConversationOperations = createSelectedConversationOperations({
        captureSelectedConversationTarget: () =>
            persistentRuntime.captureSelectedConversationTarget(),
        acquireCompleteConversation: (reason, target) =>
            persistentRuntime.acquireCompleteConversation(reason, target),
        captureCurrent: () => {
            const character = DBState.db.characters[$selectedCharID]
            const conversation = character?.chats[character.chatPage]
            return character && conversation ? { character, conversation } : null
        },
        getCurrentSession: () => persistentRuntime.getActiveConversationSession(),
        getCurrentViewportSource: () =>
            persistentRuntime.getActiveConversationViewportSource(),
        captureWindowedMessageMutation: (target, index, evidence) => persistentRuntime.captureWindowedMessageMutation(target, index, evidence),
        acquirePersistentRevision: (revision) => persistentRuntime.store.acquireRevision(revision),
    })
    let viewportBindingRevision = $state(0)
    const selectedConversationViewport = new SelectedConversationViewportBinding(
        persistentRuntime,
        () => viewportBindingRevision += 1,
    )
    let currentCharacter = $derived(DBState.db.characters[$selectedCharID])
    const composerOwner = $derived.by(() => {
        const conversationId = currentCharacter?.chats[currentCharacter.chatPage]?.id
        return currentCharacter?.chaId && conversationId
            ? { characterId: currentCharacter.chaId, conversationId }
            : null
    })
    const composer = $derived(composerOwner ? chatScreenState.getComposer(composerOwner) : emptyComposer)
    $effect.pre(() => {
        // The composer stays the same when a save republishes the current conversation.
        void composer
        openMenu = false
        toggleStickers = false
        showNewMessageButton = false
    })
    const displayRecoveryChat = $derived(isDisplayRecoveryMarked(composerOwner) ? composerOwner : null)
    function turnDisplayBackOn(target: DisplayRecoveryTarget) {
        void forgetDisplayRecovery((chat) =>
            chat.characterId === target.characterId && chat.conversationId === target.conversationId)
        requestScriptDisplayRefresh({ all: true })
    }
    function captureComposerInput(): SubmittedChatComposer {
        return composerOwner
            ? chatScreenState.captureComposer(composerOwner)
            : { owner: null, composer, text: composer.text, translation: composer.translation }
    }
    $effect(() => {
        chatScreenState.pruneCharacters(new Set(DBState.db.characters.map(character => character.chaId)))
        if (currentCharacter) {
            chatScreenState.pruneConversations(currentCharacter.chaId, new Set(currentCharacter.chats.flatMap(chat => chat.id ? [chat.id] : [])))
        }
    })

    let conversationViewportSource = $derived.by(() => {
        void viewportBindingRevision
        return selectedConversationViewport.source
    })
    let conversationViewportNavigationGeneration = $derived.by(() => {
        void viewportBindingRevision
        void $navigationActivity
        return persistentRuntime.getNavigationGeneration()
    })
    let currentChat = $derived.by(() => {
        void viewportBindingRevision
        if (conversationViewportSource) return undefined
        const conversation = currentCharacter?.chats[currentCharacter.chatPage]
        if (!conversation || isMetadataOnlySelectedConversation(conversation)) return undefined
        return conversation.message ?? []
    })
    let currentMessageCount = $derived.by(() => {
        void viewportBindingRevision
        return conversationViewportSource
            ? selectedConversationViewport.totalMessages
            : currentChat?.length ?? 0
    })
    let tailCurrentMessage = $derived.by(() => {
        void viewportBindingRevision
        return conversationViewportSource
            ? selectedConversationViewport.tailMessage
            : currentChat?.at(-1)
    })
    let canContinueResponse = $derived(
        currentMessageCount >= 2 && tailCurrentMessage?.role === 'char',
    )
    const scrollRequestGuard = new LatestChatScrollRequestGuard()

    function requireConversationMutationTarget(
        context: ConversationOperationContext,
    ): ConversationMutationTarget {
        const authority = context.requireCurrent()
        return captureConversationMutationTarget(
            authority.character,
            authority.conversation,
            authority.session,
        )
    }

    async function runSelectedConversationOperation<T>(
        reason: string,
        operation: (context: ConversationOperationContext) => T | Promise<T>,
    ): Promise<T | null> {
        try {
            if (persistentRuntime.captureSelectedConversationTarget()) {
                return await selectedConversationOperations.withCompleteSelectedConversation(
                    reason,
                    operation as (context: CompleteSelectedConversationContext) => T | Promise<T>,
                )
            }
            const character = DBState.db.characters[$selectedCharID]
            const conversation = character?.chats[character.chatPage]
            if (!character || !conversation || isMetadataOnlySelectedConversation(conversation)) {
                return null
            }
            const session = persistentRuntime.getActiveConversationSession()
            const context: ConversationOperationContext = {
                requireCurrent() {
                    const currentCharacter = DBState.db.characters[$selectedCharID]
                    const currentConversation = currentCharacter?.chats[currentCharacter.chatPage]
                    if (
                        currentCharacter !== character ||
                        currentConversation !== conversation ||
                        persistentRuntime.getActiveConversationSession() !== session
                    ) throw new SelectedConversationPromotionStaleError()
                    return { character, conversation, session }
                },
            }
            context.requireCurrent()
            return await operation(context)
        } catch (error) {
            if (error instanceof SelectedConversationPromotionStaleError) return null
            throw error
        }
    }

    function conversationTargetIsCurrent(target: ConversationMutationTarget): boolean {
        const character = DBState.db.characters[$selectedCharID]
        return isConversationMutationTargetCurrent(
            target,
            character,
            character?.chats[character.chatPage],
            getActiveConversationSession(),
        )
    }

    let screenshotDialogOpen = $state(false)
    let screenshotTotalTurns = $state(0)
    let screenshotRunning = $state(false)
    let screenshotCompletedTurns = $state(0)
    let screenshotError = $state('')
    let screenshotController: AbortController | null = null
    let screenshotSurface: ChatScreenshotSurface | undefined
    let screenshotDialogSnapshot: ChatScreenshotDialogSnapshot | null = null
    let screenshotSourceLease: ChatScreenshotSourceLease | null = null
    let screenshotOpenGeneration = 0
    let screenshotOpening = false

    function scrollToBottom() {
        chatsInstance?.scrollToLatestMessage();
    }

    const SCROLL_NAV_VISIBLE_MS = 1500
    let scrollNavVisible = $state(false)
    let scrollNavHovered = false
    let scrollNavTimer: ReturnType<typeof setTimeout> | null = null
    let composerHeight = $state(0)
    let chatPinnedToBottom = $state(true)
    const aurora = $derived(DBState.db.theme === 'aurora')
    // The height at the bottom the composer takes. In Aurora it floats above a margin, which its measured height leaves out.
    const composerSpace = $derived(composerHeight + (aurora ? 16 : 0))
    // Aurora's composer reaches higher than the place of the new message buttons, so they rest on top of it.
    const newMessageBottom = (place: number) => aurora ? Math.max(place, composerSpace + 12) : place
    const newMessagePlace = (place: number) => aurora ? `max(${place / 16}rem, ${composerSpace + 12}px)` : undefined
    // Stays clear of the composer and of the new message buttons placed at the right.
    const scrollNavBottom = $derived.by(() => {
        const bottom = composerSpace + 20
        if (!showNewMessageButton) return bottom
        if (DBState.db.newMessageButtonStyle === 'bottom-right') return Math.max(bottom, newMessageBottom(80) + 52)
        if (DBState.db.newMessageButtonStyle === 'floating-circle') return Math.max(bottom, newMessageBottom(144) + 60)
        return bottom
    })

    function scheduleScrollNavHide() {
        if (scrollNavTimer) clearTimeout(scrollNavTimer)
        scrollNavTimer = scrollNavHovered ? null : setTimeout(() => {
            scrollNavTimer = null
            scrollNavVisible = false
        }, SCROLL_NAV_VISIBLE_MS)
    }

    function showScrollNav() {
        scrollNavVisible = true
        scheduleScrollNavHide()
    }

    function chatBottomInset() {
        return DBState.db.fixedChatTextarea ? composerSpace : 0
    }

    const scrollTargetContext = {
        captureCurrent: () => {
            const character = DBState.db.characters[$selectedCharID]
            const conversation = character?.chats[character.chatPage]
            return character && conversation ? { character, conversation } : null
        },
        getCurrentSession: getActiveConversationSession,
        captureSelectedConversationTarget: () => getPersistentDataRuntime().captureSelectedConversationTarget(),
        acquirePersistentRevision: (revision: number) => getPersistentDataRuntime().store.acquireRevision(revision),
        acquireCompleteConversation: (reason: string, target) => getPersistentDataRuntime().acquireCompleteConversation(reason, target),
    }
    $effect(() => {
        if($ScrollToMessageStore && chatsInstance){
            const target = $ScrollToMessageStore
            ScrollToMessageStore.set(null)
            void scrollToMessage(target, scrollRequestGuard.begin())
        }
    })

    async function scrollToMessage(
        target: CapturedChatMessageTarget,
        requestGeneration: number,
    ){
        isScrollingToMessage = true
        try {
            const viewport = chatsInstance
            if (!viewport) return
            let navigated = await navigateCapturedChatMessage({
                target,
                context: scrollTargetContext,
                guard: scrollRequestGuard,
                requestGeneration,
                viewport,
            })
            const current = scrollTargetContext.captureSelectedConversationTarget()
            if (!navigated && target.kind === 'persistent' && target.message.chatId &&
                current?.characterId === target.selection.characterId &&
                current.conversationId === target.selection.conversationId &&
                current.navigationGeneration === target.selection.navigationGeneration &&
                scrollRequestGuard.isCurrent(requestGeneration)) {
                const fresh = await queryChatMessageTargetById(scrollTargetContext, target.message.chatId, 'last')
                if (fresh) navigated = await navigateCapturedChatMessage({
                    target: fresh, context: scrollTargetContext, guard: scrollRequestGuard, requestGeneration, viewport,
                })
                if (!navigated && scrollRequestGuard.isCurrent(requestGeneration) &&
                    scrollTargetContext.captureSelectedConversationTarget()?.navigationGeneration === current.navigationGeneration) {
                    alertError(language.bookmarkActionFailed)
                }
            }
        } finally {
            if (scrollRequestGuard.isCurrent(requestGeneration)) {
                isScrollingToMessage = false
            }
        }
    }

    let previousFoldIndex = -1
    $effect(() => {
        const index = chatFoldedStateMessageIndex.index
        const viewport = chatsInstance
        if (index < 0) {
            previousFoldIndex = -1
            return
        }
        if (!viewport || index === previousFoldIndex) return
        previousFoldIndex = index
        void viewport.jumpTo(index, { align: 'center', highlight: true })
    })

    type ChatGeneration = GenerationReservation & { signal: AbortSignal }

    function reserveChatGeneration(): ChatGeneration | null {
        const controller = new AbortController()
        const reservation = reserveGeneration(() => controller.abort())
        return reservation ? { ...reservation, signal: controller.signal } : null
    }

    async function send(){
        return sendMain(false)
    }
    async function sendContinue(){
        return sendMain(true)
    }

    async function sendMain(continueResponse:boolean) {
        const submittedComposer = captureComposerInput()
        if (!submittedComposer.text.startsWith('/') && refuseGenerationWhilePluginsWait()) return
        if($doingChat || sending || rerollBusy){
            return
        }
        sending = true
        const submittedFiles = [...submittedComposer.composer.attachments]
        const releaseFiles = chatScreenState.holdSending(submittedFiles)
        const attempt = !candidateSteps || await candidateStepsSaved() ? reserveUserGeneration(reserveChatGeneration) : null
        const generation = attempt instanceof Promise ? await attempt : attempt
        if (!generation) {
            releaseFiles()
            sending = false
            return
        }
        const submittedInput = submittedComposer.text
        let windowed = false
        try {
            if (!submittedInput.startsWith('/') && historyLimitApplies()) {
                windowed = true
                return await sendMainWindowed(continueResponse, submittedInput, submittedFiles, submittedComposer, generation)
            }
            if (getSelectedBoundedGenerationFallbackReason() === null &&
                !submittedInput.startsWith('/') && submittedFiles.length === 0 &&
                (submittedInput !== '' || (continueResponse && !DBState.db.useSayNothing)) &&
                !pluginV2.editinput?.size &&
                ![...(DBState.db.presetRegex ?? []), ...(currentCharacter.customscript ?? []), ...getModuleRegexScripts()]
                    .some((script) => script.type === 'editinput')) {
                const target = persistentRuntime.captureSelectedConversationTarget()
                const authority = persistentRuntime.captureSelectedConversationAuthority()
                if (!target || !authority) return
                if (submittedInput !== '') {
                    const chat = { ...cloneConversationMetadata(currentCharacter.chats[currentCharacter.chatPage]), message: [] } as ChatRecord
                    const controller = persistentRuntime.captureWindowedConversationMutationController(target, chat, authority.totalMessages)
                    if (!controller) return
                    try {
                        if (!controller.applyRange(0, 0, [{ role: 'user', data: submittedInput, time: Date.now(), name: null, chatId: v4() }], 'append')) return
                    } finally { controller.release() }
                    chatScreenState.clearSubmittedComposer(submittedComposer)
                    await persistentRuntime.flushPendingData('generation-input')
                }
                const current = persistentRuntime.captureSelectedConversationTarget()
                if (!current || current.characterId !== target.characterId || current.conversationId !== target.conversationId || current.navigationGeneration !== target.navigationGeneration) return
                updateInputSizeAll()
                return await sendChatMainRaw(continueResponse, generation)
            }
            return await runSelectedConversationOperation(
                continueResponse ? 'continue-response' : 'send-message',
                (context) => sendMainComplete(context, continueResponse, submittedInput, submittedFiles, submittedComposer, generation),
            )
        } catch (error) {
            // A lost history window has already been reported.
            if (!windowed || !(error instanceof PersistentMutationFencedError)) alertError(error)
        } finally {
            generation.release()
            releaseFiles()
            sending = false
        }
    }

    function historyLimitApplies(): boolean {
        return getHistoryWindowMemoryMode(true) !== null
    }

    function generationEndStatus(
        completed: boolean,
        signal: AbortSignal,
        target: { characterId: string, conversationId: string, navigationGeneration: number },
    ): GenerationEndStatus {
        if (completed) return 'completed'
        return signal.aborted || !isSelectedConversationTarget(target) ? 'aborted' : 'failed'
    }

    function captureGeneration(run: GenerationEndRun | null, generate: () => Promise<boolean>): () => Promise<boolean> {
        return run ? () => run.capture(generate) : generate
    }

    function isSelectedConversationTarget(
        target: { characterId: string, conversationId: string, navigationGeneration: number },
    ): boolean {
        const current = persistentRuntime.captureSelectedConversationTarget()
        return current?.characterId === target.characterId &&
            current.conversationId === target.conversationId &&
            current.navigationGeneration === target.navigationGeneration
    }

    // A history window that does not open stops the step; tell the user unless they moved away.
    function reportUnopenedHistoryWindow(
        target: { characterId: string, conversationId: string, navigationGeneration: number },
        message = language.chatConversationActionFailed,
    ): void {
        if (isSelectedConversationTarget(target)) alertError(message)
    }

    // The input step of a send with the loading limit on runs over a history
    // window, so the conversation is not loaded complete before generation.
    async function sendMainWindowed(
        continueResponse: boolean,
        submittedInput: string,
        submittedFiles: string[],
        submittedComposer: SubmittedChatComposer,
        generation: ChatGeneration,
    ) {
        const character = DBState.db.characters[$selectedCharID]
        const target = persistentRuntime.captureSelectedConversationTarget()
        if (!character || !target) return
        let input = submittedInput
        for (const file of submittedFiles) {
            input += `{{inlayed::${file}}}`
        }
        const window = await openSelectedHistoryWindow({ register: true, signal: generation.signal })
        if (!window) {
            if (!generation.signal.aborted) reportUnopenedHistoryWindow(target)
            return
        }
        try {
            if (generation.signal.aborted) return
            const name = null
            if (input === '') {
                if (DBState.db.useSayNothing && window.chat.message.at(-1)?.role !== 'user') {
                    const message: Message = { role: 'user', data: '*says nothing*', name, chatId: v4() }
                    if (!window.controller.applyRange(window.chat.message.length, 0, [message], 'append')) return
                }
            } else {
                // The trigger writes its edits into the window itself.
                await runTrigger(character, 'input', {
                    chat: window.chat,
                    historyWindow: window.controller,
                    generation: { signal: generation.signal, reservation: generation },
                })
                if (generation.signal.aborted) return
                const scope = createPromptScriptOperationScope(character, {
                    historyWindow: { chat: window.chat, conversationId: target.conversationId },
                })
                let processedInput: string
                try {
                    processedInput = await processScript(character, input, 'editinput', {}, {
                        promptOperationScope: scope,
                    })
                    if (generation.signal.aborted) return
                    scope.finish()
                } finally {
                    scope.release()
                }
                const message: Message = { role: 'user', data: processedInput, time: Date.now(), name, chatId: v4() }
                if (!window.controller.applyRange(window.chat.message.length, 0, [message], 'append')) return
            }
        } finally {
            window.release()
        }
        chatScreenState.clearSubmittedComposer(submittedComposer, submittedFiles)
        await persistentRuntime.flushPendingData('generation-input')
        await sleep(10)
        if (!isSelectedConversationTarget(target)) return
        updateInputSizeAll()
        await sendChatMainRaw(continueResponse, generation)
    }

    const openResponseTailWindow: OpenResponseTail = (tailStart) => openSelectedHistoryWindow({ tailStart })

    async function sendMainComplete(
        context: ConversationOperationContext,
        continueResponse: boolean,
        submittedInput: string,
        submittedFiles: string[],
        submittedComposer: SubmittedChatComposer,
        generation: ChatGeneration,
    ) {
        if (generation.signal.aborted) return
        let input = submittedInput
        let mutationTarget = requireConversationMutationTarget(context)
        const character = mutationTarget.character
        let messages = mutationTarget.conversation.message

        if(input.startsWith('/')){
            const refusals = pluginStartupGate.refusalCount
            const commandProcessed = await processMultiCommand(input, undefined, { signal: generation.signal, reservation: generation })
            if (generation.signal.aborted || refusals !== pluginStartupGate.refusalCount) return
            context.requireCurrent()
            if(commandProcessed !== false){
                chatScreenState.clearSubmittedComposer(submittedComposer)
                return
            }
            mutationTarget = requireConversationMutationTarget(context)
            messages = mutationTarget.conversation.message
        }

        if (refuseGenerationWhilePluginsWait()) return
        for(const file of submittedFiles){
            input += `{{inlayed::${file}}}`
        }

        if(input === ''){
            if(messages.length === 0 || messages[messages.length - 1].role !== 'user'){
                if(DBState.db.useSayNothing){
                    appendConversationMessage(mutationTarget, {
                        role: 'user',
                        data: '*says nothing*',
                        name: null
                    })
                }
            }
        }
        else{
            const appended = await appendDefaultChatInput({
                target: mutationTarget,
                recaptureTarget: () =>
                    requireConversationMutationTarget(context),
                runInputTrigger: (onConversationCommit) =>
                    runTrigger(character, 'input', {
                        chat: mutationTarget.conversation,
                        onConversationCommit,
                        generation: { signal: generation.signal, reservation: generation },
                    }),
                processInput: (onConversationCommit) =>
                    processScript(
                        character,
                        input,
                        'editinput',
                        {},
                        { onConversationCommit },
                    ),
                isTargetCurrent: (target) => {
                    if (generation.signal.aborted) return false
                    context.requireCurrent()
                    return conversationTargetIsCurrent(target)
                },
                createMessage: (data) => ({
                    role: 'user',
                    data,
                    time: Date.now(),
                    name: null,
                }),
            })
            context.requireCurrent()
            if (!appended) return
            mutationTarget = requireConversationMutationTarget(context)
        }
        chatScreenState.clearSubmittedComposer(submittedComposer, submittedFiles)
        mutationTarget = requireConversationMutationTarget(context)
        await sleep(10)
        context.requireCurrent()
        mutationTarget = requireConversationMutationTarget(context)
        updateInputSizeAll()
        // Slash-command input keeps loading the whole conversation for its generation.
        await sendChatMainComplete(context, continueResponse, generation, !submittedInput.startsWith('/'))
        context.requireCurrent()

    }

    function reroll() {
        return rerollCandidate()
    }

    async function rerollCandidate(expectedLastMessage?: string) {
        if (refuseGenerationWhilePluginsWait()) return
        if ($doingChat || rerollBusy || sending) return
        rerollBusy = true
        const attempt = !candidateSteps || await candidateStepsSaved() ? reserveUserGeneration(reserveChatGeneration) : null
        const generation = attempt instanceof Promise ? await attempt : attempt
        if (!generation) {
            rerollBusy = false
            return
        }
        const signal = generation.signal
        const endTarget = persistentRuntime.captureSelectedConversationTarget()
        const endRun = endTarget ? beginGenerationEndRun(endTarget, { reroll: true }) : null
        const generate = captureGeneration(endRun, () => signal.aborted ? Promise.resolve(false) : sendChat({ signal, historyLimit: true }, generation))
        let completed = false
        let windowed = false
        try {
            if (historyLimitApplies()) {
                windowed = true
                completed = await rerollWindowed(signal, generate, expectedLastMessage)
                return
            }
            await runSelectedConversationOperation('reroll-response', async (context) => {
                const { character, conversation } = context.requireCurrent()
                const navigation = persistentRuntime.getNavigationGeneration()
                const owner = () => DBState.db.characters.find((item) => item.chaId === character.chaId)
                const current = () => owner()?.chats.find((chat) => chat.id === conversation.id)
                const isCurrent = () => {
                    const selected = DBState.db.characters[$selectedCharID]
                    return navigation === persistentRuntime.getNavigationGeneration() &&
                        selected?.chaId === character.chaId && selected.chats[selected.chatPage]?.id === conversation.id
                }
                const candidateCompleted = await generateResponseCandidate({
                    chat: conversation,
                    currentChat: current,
                    session: () => {
                        const session = getActiveConversationSession()
                        return session?.matchesConversation(character.chaId, current()) ? session : null
                    },
                    isCurrent,
                    createId: v4,
                    flush: () => persistentRuntime.flushPendingData('reroll-candidate'),
                    generate,
                    aborted: () => signal.aborted,
                })
                if (candidateCompleted) {
                    completed = true
                    await persistentRuntime.acknowledgeGenerationCompletion()
                    await notifyGenerationCompletion(current()?.message.at(-1)?.data ?? '')
                    if (DBState.db.playMessage) new Audio(sendSound).play().catch(() => {})
                }
            })
        } catch (error) {
            if (!windowed || !(error instanceof PersistentMutationFencedError)) alertError(error)
        } finally {
            rerollBusy = false
            generation.release()
            if (endTarget) endRun?.finish(generationEndStatus(completed, signal, endTarget))
        }
    }

    async function rerollWindowed(
        signal: AbortSignal,
        generate: () => Promise<boolean>,
        expectedLastMessage?: string,
    ): Promise<boolean> {
        const target = persistentRuntime.captureSelectedConversationTarget()
        if (!target) return false
        const result = await generateWindowedResponseCandidate({
            open: openResponseTailWindow,
            isCurrent: () => isSelectedConversationTarget(target),
            createId: v4,
            flush: () => persistentRuntime.flushPendingData('reroll-candidate'),
            generate,
            aborted: () => signal.aborted,
            expectedLastMessage,
        })
        if (!result) {
            reportUnopenedHistoryWindow(target)
            return false
        }
        if (result.reopenFailed) {
            if (!signal.aborted) reportUnopenedHistoryWindow(target, language.generationConversationChanged)
            return false
        }
        if (!result.completed) return false
        await persistentRuntime.acknowledgeGenerationCompletion()
        await notifyGenerationCompletion(result.lastMessage ?? '')
        if (DBState.db.playMessage) new Audio(sendSound).play().catch(() => {})
        return true
    }

    // The presses of the reply arrows in one conversation that have not ended yet.
    interface CandidateSteps {
        target: NonNullable<ReturnType<typeof persistentRuntime.captureSelectedConversationTarget>>
        last: Promise<void>
        /** A press could not step, so the ones that still wait are dropped. */
        stopped: boolean
    }
    let candidateSteps: CandidateSteps | null = null

    async function candidateStepsSaved(): Promise<boolean> {
        const steps = candidateSteps
        if (!steps || !isSelectedConversationTarget(steps.target)) return true
        await steps.last
        return !steps.stopped && isSelectedConversationTarget(steps.target)
    }

    // A press waits until the former one is saved, because a window over a changing conversation does not open.
    async function moveCandidateWindowed(direction: -1 | 1) {
        const target = persistentRuntime.captureSelectedConversationTarget()
        if (!target) return null
        const former = candidateSteps
        const waits = !!former && isSelectedConversationTarget(former.target)
        const steps = waits ? former : { target, last: former?.last ?? Promise.resolve(), stopped: false }
        const turn = steps.last
        let finish!: () => void
        const saved = steps.last = new Promise<void>(resolve => { finish = resolve })
        candidateSteps = steps
        await turn
        try {
            if (steps.stopped || $doingChat || !isSelectedConversationTarget(target)) {
                steps.stopped = true
                return null
            }
            const move = await moveWindowedResponseCandidate(
                openResponseTailWindow,
                direction,
                v4,
                () => persistentRuntime.flushPendingData('select-response-candidate'),
            )
            if (!move) {
                steps.stopped = true
                reportUnopenedHistoryWindow(target)
                return null
            }
            // A press that had to wait was made to step, not to ask for a new response.
            return waits ? { ...move, lastMessage: null } : move
        } catch (error) {
            steps.stopped = true
            if (error instanceof PersistentMutationFencedError) reportUnopenedHistoryWindow(target)
            else alertError(error)
            return null
        } finally {
            if (candidateSteps === steps && steps.last === saved) candidateSteps = null
            finish()
        }
    }

    async function nextReroll() {
        if ($doingChat || rerollBusy || sending) return
        if (historyLimitApplies()) {
            const move = await moveCandidateWindowed(1)
            if (!move || move.moved || move.lastMessage === null) return
            if (await alertConfirm(language.confirmNewResponseCandidate)) await rerollCandidate(move.lastMessage)
            return
        }
        let generate = false
        await runSelectedConversationOperation('next-response-candidate', async (context) => {
            const { conversation, session } = context.requireCurrent()
            if (moveResponseCandidate(conversation, session, 1, v4)) {
                await persistentRuntime.flushPendingData('select-response-candidate')
                return
            }
            if (!responseRange(conversation.message)) return
            const version = session?.version
            const selected = JSON.stringify(conversation.message.at(-1))
            const confirmed = await alertConfirm(language.confirmNewResponseCandidate)
            context.requireCurrent()
            generate =
                confirmed &&
                (!session || session.isContentUnchangedSince(version!)) &&
                JSON.stringify(conversation.message.at(-1)) === selected
        })
        if (generate) await reroll()
    }

    async function unReroll() {
        if ($doingChat || rerollBusy || sending) return
        if (historyLimitApplies()) {
            await moveCandidateWindowed(-1)
            return
        }
        await runSelectedConversationOperation('previous-response-candidate', async (context) => {
            const { conversation, session } = context.requireCurrent()
            if (moveResponseCandidate(conversation, session, -1, v4)) {
                await persistentRuntime.flushPendingData('select-response-candidate')
            }
        })
    }

    async function writeSelectedConversationSuggestions(suggestions: readonly string[]): Promise<boolean> {
        const target = persistentRuntime.captureSelectedConversationTarget()
        if (target && historyLimitApplies()) {
            const window = await openSelectedHistoryWindow({ tailStart: (total) => total })
            try {
                if (window) {
                    window.chat.suggestMessages = [...suggestions]
                    if (window.controller.applyRange(0, 0, [], 'update-metadata')) return true
                }
            } finally {
                window?.release()
            }
            // The operation below writes into the chat that is open by then.
            if (!isSelectedConversationTarget(target)) return false
        }
        const result = await runSelectedConversationOperation('write-auto-suggestions', (context) => {
            const authority = context.requireCurrent()
            writeConversationSuggestions(authority.conversation, authority.session, suggestions)
            context.requireCurrent()
            return true
        })
        return result === true
    }

    async function selectAlternateGreeting(direction: -1 | 1): Promise<void> {
        try {
            await runSelectedConversationOperation('select-alternate-greeting', (context) => {
                const { character, conversation, session } = context.requireCurrent()

                moveAlternateGreeting(
                    conversation,
                    session,
                    character.alternateGreetings.length,
                    direction,
                )
                context.requireCurrent()
            })
        } catch (error) {
            alertError(error)
        }
    }

    async function removeCreatorQuote(): Promise<void> {
        const character = DBState.db.characters[$selectedCharID]
        if (!character) return
        try {
            const changed = await persistentRuntime.mutatePersistentCharacterDetail(
                character.chaId,
                'remove-creator-quote',
                ({ character: storedCharacter }) => {
                    storedCharacter.removedQuotes = true
                },
            )
            if (!changed) alertError(language.errors.noData)
        } catch (error) {
            alertError(error)
        }
    }

    async function sendChatMain(continued:boolean = false) {
        if (refuseGenerationWhilePluginsWait()) return
        const attempt = reserveUserGeneration(reserveChatGeneration)
        const generation = attempt instanceof Promise ? await attempt : attempt
        if (!generation) return
        try {
            if (historyLimitApplies() || getSelectedBoundedGenerationFallbackReason() === null) {
                return await sendChatMainRaw(continued, generation)
            }
            return await runSelectedConversationOperation(
                continued ? 'continue-generation' : 'generate-response',
                (context) => sendChatMainComplete(context, continued, generation),
            )
        } finally {
            generation.release()
        }
    }

    async function sendChatMainComplete(
        context: ConversationOperationContext,
        continued: boolean,
        generation: ChatGeneration,
        historyLimit = true,
    ) {
        requireConversationMutationTarget(context)
        return sendChatMainRaw(continued, generation, historyLimit)
    }

    async function sendChatMainRaw(continued: boolean, generation: ChatGeneration, historyLimit = true) {
        const signal = generation.signal
        if (signal.aborted || !generation.isCurrent()) return
        const endTarget = persistentRuntime.captureSelectedConversationTarget()
        const endRun = endTarget ? beginGenerationEndRun(endTarget) : null
        let completed = false
        try {
            completed = await captureGeneration(endRun, () => sendChat({
                signal,
                continue: continued,
                historyLimit,
            }, generation))()
        } catch (error) {
            if (error instanceof SelectedConversationPromotionStaleError) return
            console.error(error)
            alertError(error)
        } finally {
            generation.release()
            if (endTarget) endRun?.finish(generationEndStatus(completed, signal, endTarget))
        }
        if (completed && DBState.db.playMessage) {
            const audio = new Audio(sendSound)
            audio.play().catch(() => {})
        }
    }

    function abortChat(){
        $generationCancellation?.()
    }



    async function appendPlaygroundMessage() {
        return runSelectedConversationOperation(
            'append-playground-message',
            (context) => {
                const target = requireConversationMutationTarget(context)
                appendConversationMessage(target, {
                    role: 'char',
                    data: '',
                })
            },
        )
    }

    let { userIconPortrait, currentUsername, userIcon } = $derived.by(() => {
        const bindedPersona = DBState?.db?.characters?.[$selectedCharID]?.chats?.[DBState?.db?.characters?.[$selectedCharID]?.chatPage]?.bindedPersona

        if(bindedPersona){
            const persona = DBState.db.personas.find((p) => p.id === bindedPersona)
            if(persona){
                return {
                    currentUsername: persona.name,
                    userIconPortrait: persona.largePortrait,
                    userIcon: persona.icon
                }
            }
        }

        const selectedPersonaIndex = DBState.db.selectedPersona
        return {
            currentUsername: DBState.db.username,
            userIconPortrait: DBState.db.personas[selectedPersonaIndex].largePortrait,
            userIcon: DBState.db.personas[selectedPersonaIndex].icon
        }
    })

    let inputHeight = $state("44px")
    let inputEle:HTMLTextAreaElement = $state()
    let inputTranslateHeight = $state("44px")
    let inputTranslateEle:HTMLTextAreaElement = $state()

    function appendPostedFiles(inputOwner: ChatComposerState, results: Awaited<ReturnType<typeof postChatFile>>) {
        if (!results) return
        for (const result of results) {
            if (result?.type === 'asset') chatScreenState.attachUploaded(inputOwner, result.data, inputOwner === emptyComposer && !disposed)
            if (result?.type === 'text') inputOwner.text += `{{file::${result.name}::${result.data}}}`
        }
        if (!disposed && composer === inputOwner) updateInputSizeAll()
    }

    function attachDroppedMedia(e: DragEvent) {
        const files = chatInputMediaDrop(e)
        if (!files) return
        e.preventDefault()
        e.stopPropagation()
        void postDroppedFiles(composer, files)
    }

    async function postDroppedFiles(inputOwner: ChatComposerState, files: File[]) {
        const failures: string[] = []
        for (const file of files) {
            try {
                // Checked before reading, so a long video is not loaded only to be refused.
                if (file.size > maxNewInlayInputBytes) throw new Error(language.risuNest.inlay.tooLarge)
                const results = await postChatFile({ name: file.name, data: new Uint8Array(await file.arrayBuffer()) })
                appendPostedFiles(inputOwner, results)
            } catch (error) {
                failures.push(`${file.name}: ${error instanceof Error ? error.message : String(error)}`)
            }
        }
        if (failures.length) alertError(failures.join('\n'))
    }

    function updateInputSizeAll() {
        updateInputSize()
        updateInputTranslateSize()
    }

    function updateInputTranslateSize() {
        if(inputTranslateEle) {
            inputTranslateEle.style.height = "0";
            inputTranslateHeight = (inputTranslateEle.scrollHeight) + "px";
            inputTranslateEle.style.height = inputTranslateHeight
        }
    }
    function updateInputSize() {
        if(inputEle){
            inputEle.style.height = "0";
            inputHeight = (inputEle.scrollHeight) + "px";
            inputEle.style.height = inputHeight
        }
    }

    $effect.pre(() => {
        updateInputSizeAll()
    });

    /** Keeps the chat menu that opens above the composer within the chat. */
    function fitChatMenu(menu: HTMLElement) {
        const scroller = menu.closest('.default-chat-screen')
        const bar = menu.parentElement
        if (!scroller || !bar) return
        const observer = new ResizeObserver(() => {
            const room = bar.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16
            menu.style.setProperty('--risu-chat-menu-room', `${Math.max(room, 96)}px`)
        })
        observer.observe(scroller)
        observer.observe(bar)
        return { destroy: () => observer.disconnect() }
    }

    let inputTranslationFailed = false
    async function updateInputTransateMessage(reverse: boolean) {
        if (!DBState.db.useAutoTranslateInput) return
        const snapshot = captureComposerInput()
        const experimental = isExpTranslator()
        if (experimental && !reverse) {
            snapshot.composer.translation = ''
            return
        }
        const input = reverse ? snapshot.translation : snapshot.text
        if (!input) {
            if (reverse) snapshot.composer.text = ''
            else snapshot.composer.translation = ''
            return
        }
        if (experimental) await sleep(1500)
        if (!chatScreenState.matchesComposer(snapshot)) return
        try {
            const translatedMessage = await translate(input, reverse, undefined, 'throw')
            if (!chatScreenState.matchesComposer(snapshot)) return
            inputTranslationFailed = false
            if (translatedMessage) {
                if (reverse) snapshot.composer.text = translatedMessage
                else snapshot.composer.translation = translatedMessage
            }
        } catch (error) {
            if (!chatScreenState.matchesComposer(snapshot)) return
            if (reverse) snapshot.composer.text = input
            else snapshot.composer.translation = input
            if (!inputTranslationFailed) alertError(error)
            inputTranslationFailed = true
        }
    }

    /**
     * Opens a fresh source lease for the dialog. A lease is consumed by the job
     * it creates, so a retry after a failed capture has to acquire another one.
     */
    async function acquireScreenshotSource(): Promise<boolean> {
        const source = currentCharacter
        const chat = source?.chats[source.chatPage]
        if (!source || !chat) return false

        const openGeneration = ++screenshotOpenGeneration
        screenshotOpening = true
        try {
            const runtime = getPersistentDataRuntime()
            const lease = await openChatScreenshotSourceLease({
                characterId: source.chaId,
                chatId: chat.id ?? `${source.chaId}:${source.chatPage}`,
                renderContext: createScreenshotRenderContext(source, chat),
            }, {
                store: runtime.store,
                parseFirstPass: risuChatParser,
                flushPendingData: (reason) => runtime.flushPendingData(reason),
                getNavigationGeneration: () => runtime.getNavigationGeneration(),
                getActiveConversationSession: () => runtime.getActiveConversationSession(),
                captureSelectedConversationTarget: () =>
                    runtime.captureSelectedConversationTarget(),
                captureSelectedConversationAuthority: () =>
                    runtime.captureSelectedConversationAuthority(),
            })
            if (openGeneration !== screenshotOpenGeneration) {
                await lease.close()
                return false
            }
            screenshotSourceLease = lease
            screenshotDialogSnapshot = lease.snapshot
            screenshotTotalTurns = lease.snapshot.totalTurns
            return true
        } catch (error) {
            if (openGeneration !== screenshotOpenGeneration) return false
            if (!(error instanceof DOMException && error.name === 'AbortError')) {
                const detail = error instanceof Error ? error.message : String(error)
                screenshotError = error instanceof ScreenshotPreparationError
                    ? language.screenshotPreparationFailed
                    : language.screenshotFailed.replace('{error}', detail)
                alertError(screenshotError)
            }
            return false
        } finally {
            if (openGeneration === screenshotOpenGeneration) screenshotOpening = false
        }
    }

    async function openScreenshotDialog() {
        if (
            screenshotOpening
            || screenshotRunning
            || screenshotDialogOpen
            || screenshotSourceLease
        ) return
        screenshotError = ''
        screenshotCompletedTurns = 0
        if (await acquireScreenshotSource()) screenshotDialogOpen = true
    }

    function cancelScreenshot() {
        screenshotController?.abort()
    }

    function releaseScreenshotSource() {
        const source = screenshotSourceLease
        screenshotSourceLease = null
        if (source) void source.close().catch(console.error)
    }

    function closeScreenshotDialog() {
        screenshotOpenGeneration += 1
        cancelScreenshot()
        screenshotDialogOpen = false
        screenshotDialogSnapshot = null
        releaseScreenshotSource()
    }

    function captureVariables(source: character, chat: ChatRecord) {
        const variables = Object.fromEntries([
            ...parseKeyValue(DBState.db.templateDefaultVariables ?? ''),
            ...parseKeyValue(source.defaultVariables ?? ''),
        ])
        for (const [key, value] of Object.entries(chat.scriptstate ?? {})) {
            variables[key.replace(/^\$/, '')] = String(value)
        }
        return variables
    }

    function createCaptureParserContext(
        source: character,
        chat: ChatRecord,
    ) {
        const character = snapshotChatScreenshotCharacter(source, chat, DBState.db.authorNotePresets)
        const database = {
            characters: [character],
            mainPrompt: DBState.db.mainPrompt,
            jailbreak: DBState.db.jailbreak,
            globalNote: DBState.db.globalNote,
            jailbreakToggle: DBState.db.jailbreakToggle,
            maxContext: DBState.db.maxContext,
            aiModel: DBState.db.aiModel,
            subModel: DBState.db.subModel,
            language: DBState.db.language,
            promptTemplate: DBState.db.promptTemplate,
            translatorType: DBState.db.translatorType,
            translator: DBState.db.translator,
            translatorInputLanguage: DBState.db.translatorInputLanguage,
            translatorPrompt: DBState.db.translatorPrompt,
            translatorMaxResponse: DBState.db.translatorMaxResponse,
            translatorPresets: DBState.db.translatorPresets,
            translatorPresetId: DBState.db.translatorPresetId,
            htmlTranslation: DBState.db.htmlTranslation,
            combineTranslation: DBState.db.combineTranslation,
            playMessageOnTranslateEnd: DBState.db.playMessageOnTranslateEnd,
            useExperimentalGoogleTranslator: DBState.db.useExperimentalGoogleTranslator,
            noWaitForTranslate: DBState.db.noWaitForTranslate,
            deeplOptions: DBState.db.deeplOptions,
            deeplXOptions: DBState.db.deeplXOptions,
        } as Database
        const globalChatVariables = { ...(DBState.db.globalChatVariables ?? {}) }
        for (const [key, value] of Object.entries(chat.GLGlobalVariables ?? {})) {
            if (value && value !== 'null') globalChatVariables[key] = value
        }
        return {
            database,
            character,
            userName: currentUsername,
            personaPrompt: getPersonaPrompt(),
            modules: getModules(),
            moduleLorebooks: getModuleLorebooks(),
            selectedCharID: 0,
            chatVariables: captureVariables(source, chat),
            globalChatVariables,
            currentTime: Date.now(),
        }
    }

    function createScreenshotRenderContext(
        source: character,
        chat: ChatRecord,
    ): ChatScreenshotRenderContext {
        return {
            character: createSimpleCharacter(source),
            characterName: source.name,
            characterImageSource: source.image,
            characterLargePortrait: source.largePortrait ?? false,
            userName: currentUsername,
            userImageSource: userIcon,
            userLargePortrait: userIconPortrait ?? false,
            moduleAssets: getModuleAssets(),
            presetRegex: DBState.db.presetRegex ?? [],
            moduleRegexScripts: getModuleRegexScripts(),
            assetStyle: source.prebuiltAssetStyle ?? '',
            parserContext: createCaptureParserContext(source, chat),
            settings: {
                autoTranslate: DBState.db.autoTranslate,
                autoTranslateCachedOnly: DBState.db.autoTranslateCachedOnly,
                translatorType: DBState.db.translatorType,
                translateBeforeHTMLFormatting: DBState.db.translateBeforeHTMLFormatting,
                legacyTranslation: DBState.db.legacyTranslation,
                showTranslationLoading: DBState.db.showTranslationLoading,
                newImageHandlingBeta: DBState.db.newImageHandlingBeta ?? false,
                assetWidth: DBState.db.assetWidth,
                hideAllImages: DBState.db.hideAllImages ?? false,
                iconSize: DBState.db.iconsize,
                zoomSize: DBState.db.zoomsize,
                lineHeight: DBState.db.lineHeight ?? 1.25,
                dynamicAssets: DBState.db.dynamicAssets,
                dynamicAssetsEditDisplay: DBState.db.dynamicAssetsEditDisplay,
                legacyMediaFindings: DBState.db.legacyMediaFindings ?? false,
                assetMaxDifference: DBState.db.assetMaxDifference,
                theme: DBState.db.theme,
                guiHTML: DBState.db.guiHTML,
                roundIcons: DBState.db.roundIcons,
                hideIcons: $HideIconStore,
                proseInvert: $ColorSchemeTypeStore === 'dark',
                requestInfoInsideChat: DBState.db.requestInfoInsideChat ?? false,
                aiLawApplies: aiLawApplies(),
                translator: DBState.db.translator,
                showFirstMessagePages: DBState.db.showFirstMessagePages,
                memoryLimitThickness: DBState.db.memoryLimitThickness ?? 1,
                customQuotes: DBState.db.customQuotes,
                customQuotesData: DBState.db.customQuotesData ?? ['“', '”', '‘', '’'],
                unformatQuotes: DBState.db.unformatQuotes,
                blockquoteStyling: DBState.db.blockquoteStyling ?? false,
                returnCSSError: DBState.db.returnCSSError ?? false,
            },
        }
    }

    function captureCurrentParserConversation(): CurrentChatMessageTarget | null {
        const character = DBState.db.characters[$selectedCharID]
        const conversation = character?.chats[character.chatPage]
        return character && conversation ? { character, conversation } : null
    }

    function createBoundedLiveParserContext(
        current: CurrentChatMessageTarget,
    ): ProcessScriptCaptureContext {
        return {
            presetRegex: DBState.db.presetRegex ?? [],
            moduleRegexScripts: getModuleRegexScripts(),
            moduleAssets: getModuleAssets(),
            dynamicAssets: DBState.db.dynamicAssets,
            dynamicAssetsEditDisplay: DBState.db.dynamicAssetsEditDisplay,
            parserContext: createCaptureParserContext(
                current.character,
                current.conversation,
            ),
        }
    }

    function createCompleteLiveParserContext(
        current: CurrentChatMessageTarget,
    ): ProcessScriptCaptureContext {
        return bindCompleteLiveParserContextAuthority(
            createBoundedLiveParserContext(current),
            current,
        )
    }

    function liveParserIndirections(
        current: CurrentChatMessageTarget,
    ): Readonly<Record<string, unknown>> {
        return createLiveChatParserIndirections(
            DBState.db,
            current.character,
            current.conversation,
            getPersonaPrompt(),
        )
    }

    const liveParserStoreRevision = $derived.by(() => {
        void viewportBindingRevision
        return persistentRuntime.captureSelectedConversationTarget()?.storeRevision ?? null
    })
    const boundedLiveParserSeed = $derived.by(() => {
        void liveParserStoreRevision
        const current = captureCurrentParserConversation()
        return current ? createChatParserContextSeed(createBoundedLiveParserContext(current)) : null
    })

    const liveParserProjectionResolver = createSelectedConversationLiveParserProjectionResolver({
        runtime: persistentRuntime,
        maxProjectionMessages: 256,
        captureCurrent: captureCurrentParserConversation,
        createBoundedContextSeed: (current) => boundedLiveParserSeed ? captureChatParserContextSeed(boundedLiveParserSeed) : createBoundedLiveParserContext(current),
        createCompleteContext: createCompleteLiveParserContext,
        parserSource: (current) =>
            createLiveChatParserSource(DBState.db, current.character, getModuleRegexScripts()),
        parserIndirections: liveParserIndirections,
        unsafeDependencies: (current) => {
            const moduleTriggers = getModuleTriggers()
            const triggers = [...(current.character.triggerscript ?? []), ...moduleTriggers]
            const regexScripts = [
                ...(DBState.db.presetRegex ?? []),
                ...(current.character.customscript ?? []),
                ...getModuleRegexScripts(),
            ]
            return collectLiveChatParserUnsafeDependencies({
                triggers,
                pluginV2EditDisplay: pluginV2.editdisplay.size > 0,
                regexScripts,
            })
        },
    })

    async function startScreenshot(start: number, end: number) {
        const dialogSnapshot = screenshotDialogSnapshot
        const sourceLease = screenshotSourceLease
        if (
            screenshotRunning
            || !dialogSnapshot
            || !sourceLease
            || !screenshotSurface
        ) return

        const controller = new AbortController()
        screenshotController = controller
        screenshotRunning = true
        screenshotCompletedTurns = 0
        screenshotError = ''
        let retryableFailure = ''

        try {
            const job = await sourceLease.createJob(start, end, controller.signal)
            if (screenshotSourceLease === sourceLease) screenshotSourceLease = null
            screenshotTotalTurns = job.totalTurns

            const fileBase = `chat-${crypto.randomUUID()}`
            await captureChatScreenshot(job, {
                surface: screenshotSurface,
                encoder: createDomScreenshotEncoder(),
                signal: controller.signal,
                onProgress: ({ completedTurns }) => {
                    screenshotCompletedTurns = completedTurns
                },
                output: {
                    async publishPng(page) {
                        return downloadFile(`${fileBase}.png`, new Uint8Array(await page.arrayBuffer()))
                    },
                    async createArchive() {
                        const androidSafReady = isTauriAndroid && isAndroidSafFileJobsEnabled()
                        if (!canExportLongScreenshotArchive(
                            isTauri,
                            isTauriDesktop,
                            androidSafReady || isTauriIOS,
                        )) {
                            throw new Error(language.screenshotLongNativeUnavailable)
                        }
                        if (isTauriDesktop) {
                            const writer = await createNativeScreenshotArchiveWriter(`${fileBase}.zip`)
                            return createStreamingScreenshotArchive(writer)
                        }
                        if (isTauriIOS) {
                            const writer = await createIOSScreenshotArchiveWriter(`${fileBase}.zip`)
                            return createStreamingScreenshotArchive(writer)
                        }
                        if (androidSafReady) {
                            const writer = await createAndroidScreenshotArchiveWriter(`${fileBase}.zip`)
                            return createStreamingScreenshotArchive(writer)
                        }
                        const writer = new LocalWriter()
                        const selected = await writer.init('ZIP', ['zip'], `${fileBase}.zip`)
                        if (!selected) throw new DOMException('Screenshot export was cancelled', 'AbortError')
                        return createStreamingScreenshotArchive(writer)
                    },
                },
            })
            await sourceLease.close()
            alertNormal(language.screenshotSaved)
            screenshotDialogOpen = false
            screenshotDialogSnapshot = null
        } catch (error) {
            if (screenshotSourceLease === sourceLease) screenshotSourceLease = null
            await sourceLease.close().catch(console.error)
            screenshotDialogSnapshot = null
            const partialDestinationMayRemain = !!(
                error
                && typeof error === 'object'
                && 'warningCodes' in error
                && Array.isArray((error as { warningCodes?: unknown }).warningCodes)
                && (error as { warningCodes: unknown[] }).warningCodes
                    .includes('partial-destination-may-remain')
            )
            if (
                !(error instanceof DOMException && error.name === 'AbortError')
                || partialDestinationMayRemain
            ) {
                console.error(error)
                const detail = describeScreenshotPublicationError(
                    error,
                    language.screenshotPartialDestinationMayRemain,
                )
                screenshotError = error instanceof ScreenshotPreparationError
                    ? language.screenshotPreparationFailed
                    : language.screenshotFailed.replace('{error}', detail)
                alertError(screenshotError)
                // Keep the dialog open so the failure is readable and the entered
                // range can be captured again without reopening the dialog.
                retryableFailure = screenshotError
            } else {
                screenshotDialogOpen = false
            }
        } finally {
            await sourceLease.close().catch(console.error)
            if (screenshotController === controller) screenshotController = null
            screenshotRunning = false
        }

        if (!retryableFailure || !screenshotDialogOpen) return
        if (await acquireScreenshotSource()) {
            screenshotError = retryableFailure
            return
        }
        screenshotDialogOpen = false
        screenshotDialogSnapshot = null
    }

    onDestroy(() => {
        disposed = true
        if (scrollNavTimer) clearTimeout(scrollNavTimer)
        selectedConversationViewport.dispose()
        screenshotOpenGeneration += 1
        cancelScreenshot()
        releaseScreenshotSource()
    })

    
</script>



<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="w-full h-full relative" style={customStyle} onclick={() => {
    openMenu = false
}}>
    <ChatScreenshotCaptureSurface bind:this={screenshotSurface} />

    {#if screenshotDialogOpen}
        <ChatScreenshotDialog
            totalTurns={screenshotTotalTurns}
            running={screenshotRunning}
            completedTurns={screenshotCompletedTurns}
            error={screenshotError}
            onStart={startScreenshot}
            onCancel={cancelScreenshot}
            onClose={closeScreenshotDialog}
        />
    {/if}
    
    {#if showNewMessageButton}
        {#if (DBState.db.newMessageButtonStyle === 'bottom-center' || !DBState.db.newMessageButtonStyle)}
            <button style:bottom={newMessagePlace(64)} class="absolute bottom-16 left-1/2 -translate-x-1/2 bg-blue-500 text-white px-4 py-2 rounded-full shadow-lg z-50 flex items-center gap-2 hover:bg-blue-600 transition-colors" onclick={scrollToBottom}>
                <ArrowDown size={16} />
                <span>{language.newMessage}</span>
            </button>
        {/if}

        {#if DBState.db.newMessageButtonStyle === 'bottom-right'}
            <button style:bottom={newMessagePlace(80)} class="absolute bottom-20 right-4 bg-blue-500 text-white px-4 py-2 rounded-full shadow-lg z-50 flex items-center gap-2 hover:bg-blue-600 transition-colors" onclick={scrollToBottom}>
                <ArrowDown size={16} />
                <span>{language.newMessage}</span>
            </button>
        {/if}

        {#if DBState.db.newMessageButtonStyle === 'bottom-left'}
            <button style:bottom={newMessagePlace(80)} class="absolute bottom-20 left-4 bg-blue-500 text-white px-4 py-2 rounded-full shadow-lg z-50 flex items-center gap-2 hover:bg-blue-600 transition-colors" onclick={scrollToBottom}>
                <ArrowDown size={16} />
                <span>{language.newMessage}</span>
            </button>
        {/if}

        {#if DBState.db.newMessageButtonStyle === 'floating-circle'}
            <button style:bottom={newMessagePlace(144)} class="absolute bottom-36 right-4 bg-blue-500 text-white w-12 h-12 rounded-full shadow-lg z-50 flex items-center justify-center hover:bg-blue-600 transition-colors" onclick={scrollToBottom} title={language.chatScrollToBottom}>
                <ArrowDown size={20} />
            </button>
        {/if}

        {#if DBState.db.newMessageButtonStyle === 'right-center'}
            <button class="absolute top-1/2 right-2 -translate-y-1/2 bg-blue-500 text-white px-2 py-3 rounded-l-lg shadow-lg z-50 flex flex-col items-center gap-1 hover:bg-blue-600 transition-colors" onclick={scrollToBottom}>
                <ArrowDown size={14} />
                <span class="text-xs writing-mode-vertical">{language.newMessage}</span>
            </button>
        {/if}

        {#if DBState.db.newMessageButtonStyle === 'top-bar'}
            <button class="absolute top-2 left-1/2 -translate-x-1/2 bg-blue-500 text-white px-6 py-1.5 rounded-full shadow-lg z-50 flex items-center gap-2 hover:bg-blue-600 transition-colors text-sm" onclick={scrollToBottom}>
                <ArrowDown size={14} />
                <span>{language.newMessage}</span>
            </button>
        {/if}
    {/if}
    {#if isScrollingToMessage}
        <div class="absolute inset-0 z-50 flex items-center justify-center bg-black/50 text-white text-xl font-bold backdrop-blur-sm">
            {language.loading}
        </div>
    {/if}
    {#if $selectedCharID < 0 || !DBState.db.characters[$selectedCharID]}
        {#if $PlaygroundStore === 0}
            <MainMenu />
        {:else}
            {#await loadPlaygroundMenu() then PlaygroundMenu}
                <PlaygroundMenu />
            {/await}
        {/if}
    {:else}
        {#if displayRecoveryChat}
            <div class="pointer-events-none absolute inset-x-0 top-2 z-40 flex justify-center px-4" data-display-recovery>
                <div class="pointer-events-auto flex max-w-full items-center gap-3 rounded-lg border border-borderc bg-bgcolor px-3 py-2 text-sm shadow-lg" role="status">
                    <span class="min-w-0">{language.risuNest.displayRecovery.notice}</span>
                    <button
                        class="shrink-0 rounded-lg border border-borderc px-3 py-1 hover:bg-darkbg"
                        onclick={() => turnDisplayBackOn(displayRecoveryChat)}
                    >
                        {language.risuNest.displayRecovery.turnBackOn}
                    </button>
                </div>
            </div>
        {/if}
        <div
            class="absolute right-3 z-40 flex flex-col divide-y divide-darkborderc/60 overflow-hidden rounded-lg border border-darkborderc/60 bg-bgcolor/80 shadow-lg backdrop-blur-sm transition-[opacity,visibility] duration-300"
            class:opacity-0={DBState.db.risunestScrollNavigation === false || !scrollNavVisible || openMenu}
            class:invisible={DBState.db.risunestScrollNavigation === false || !scrollNavVisible || openMenu}
            style:bottom="{scrollNavBottom}px"
            data-chat-scroll-nav
            onpointerenter={() => {
                scrollNavHovered = true
                showScrollNav()
            }}
            onpointerleave={() => {
                scrollNavHovered = false
                scheduleScrollNavHide()
            }}
        >
            <button class="flex h-9 w-9 items-center justify-center text-textcolor2 transition-colors hover:bg-darkbg/60 hover:text-textcolor"
                    title={language.chatScrollToTop} aria-label={language.chatScrollToTop}
                    onclick={() => {
                        showScrollNav()
                        void chatsInstance?.jumpToTop()
                    }}>
                <ChevronsUpIcon size={18} />
            </button>
            <button class="flex h-9 w-9 items-center justify-center text-textcolor2 transition-colors hover:bg-darkbg/60 hover:text-textcolor"
                    title={language.chatScrollUp} aria-label={language.chatScrollUp}
                    onclick={() => {
                        showScrollNav()
                        void chatsInstance?.navigateMessage('previous', chatBottomInset())
                    }}>
                <ChevronUpIcon size={18} />
            </button>
            <button class="flex h-9 w-9 items-center justify-center text-textcolor2 transition-colors hover:bg-darkbg/60 hover:text-textcolor"
                    title={language.chatScrollDown} aria-label={language.chatScrollDown}
                    onclick={() => {
                        showScrollNav()
                        void chatsInstance?.navigateMessage('next', chatBottomInset())
                    }}>
                <ChevronDownIcon size={18} />
            </button>
            <button class="flex h-9 w-9 items-center justify-center text-textcolor2 transition-colors hover:bg-darkbg/60 hover:text-textcolor"
                    title={language.chatScrollToBottom} aria-label={language.chatScrollToBottom}
                    onclick={() => {
                        showScrollNav()
                        void chatsInstance?.jumpToBottom()
                    }}>
                <ChevronsDownIcon size={18} />
            </button>
        </div>
        <div class="h-full w-full flex flex-col-reverse overflow-y-auto relative default-chat-screen" class:risu-chat-pinned={chatPinnedToBottom} onscroll={(e) => {
            chatPinnedToBottom = e.currentTarget.scrollTop > -2
            const isAtBottom = chatsInstance?.isAtBottom() ?? true;
            if(isAtBottom){
                showNewMessageButton = false;
            }
        }}>
            <div
                    class="{DBState.db.fixedChatTextarea ? 'sticky pt-2 pb-2 right-0 bottom-0 bg-bgcolor' : 'mt-2 mb-2'} flex items-stretch w-full risu-chat-input-bar {$chatMediaDragOver ? 'outline-2 outline-dashed -outline-offset-2 outline-textcolor' : ''}"
                    style="{DBState.db.fixedChatTextarea ? 'z-index:29;' : ''}"
                    bind:offsetHeight={composerHeight}
                    data-attach-drop={currentCharacter?.chaId !== '§playground' ? '' : undefined}
                    ondrop={attachDroppedMedia}
            >
                {#if DBState.db.useChatSticker}
                    <div onclick={()=>{toggleStickers = !toggleStickers}}
                         class={"ml-4 bg-textcolor2 flex justify-center items-center  w-12 h-12 rounded-md hover:bg-blue-500 transition-colors "+(toggleStickers ? 'text-green-500':'text-textcolor')}>
                        <Laugh/>
                    </div>
                {/if}

                <textarea class="peer text-input-area focus:border-textcolor transition-colors outline-hidden text-textcolor p-2 min-w-0 border border-r-0 bg-transparent rounded-md rounded-r-none input-text text-xl grow ml-4 border-darkborderc resize-none overflow-y-hidden overflow-x-hidden max-w-full placeholder:text-sm"
                          bind:value={composer.text}
                          bind:this={inputEle}
                          onkeydown={(e) => {
                        if (isCompositionKey(e)) return;
                        if(shouldSendMessage(e, getDeviceSettings().messageSendKey)){
                            send()
                            e.preventDefault()
                        }
                        if(e.key.toLocaleLowerCase() === "m" && (e.ctrlKey)){
                            reroll()
                            e.preventDefault()
                        }
                    }}
                          onpaste={(e) => {
                        const inputOwner = composer
                        const items = e.clipboardData?.items
                        if(!items){
                            return
                        }
                        let canceled = false

                        for(const item of items){
                            if(item.kind === 'file' && item.type.startsWith('image')){
                                if(!canceled){
                                    e.preventDefault()
                                    canceled = true
                                }
                                const file = item.getAsFile()
                                if(file){
                                    const reader = new FileReader()
                                    reader.onload = async (e) => {
                                        const buf = e.target?.result as ArrayBuffer
                                        const uint8 = new Uint8Array(buf)
                                        const results = await postChatFile({
                                            name: file.name,
                                            data: uint8
                                        })
                                        appendPostedFiles(inputOwner, results)
                                    }
                                    reader.readAsArrayBuffer(file)
                                }
                            }
                        }
                    }}
                          oninput={(event)=>{composer.text = event.currentTarget.value; updateInputSizeAll();updateInputTransateMessage(false)}}
                          style:height={inputHeight}
                ></textarea>


                {#if $doingChat || doingChatInputTranslate}
                    <button
                            aria-labelledby="cancel"
                            class="peer-focus:border-textcolor  flex justify-center border-y border-darkborderc items-center text-textcolor p-3 hover:bg-blue-500 hover:text-white transition-colors" onclick={abortChat}
                            style:height={inputHeight}
                    >
                        <div class="loadmove chat-process-stage-{$chatProcessStage}"></div>
                    </button>
                {:else}
                    <button
                            onclick={send}
                            disabled={sending}
                            class="flex justify-center border-y border-darkborderc items-center text-textcolor p-3 peer-focus:border-textcolor hover:bg-blue-500 hover:text-white transition-colors button-icon-send"
                            style:height={inputHeight}
                    >
                        <Send />
                    </button>
                {/if}
                {#if DBState.db.characters[$selectedCharID]?.chaId !== '§playground'}
                    <button
                            onclick={(e) => {
                            openMenu = !openMenu
                            e.stopPropagation()
                        }}
                            class="peer-focus:border-textcolor mr-2 flex border-y border-r border-darkborderc justify-center items-center text-textcolor p-3 rounded-r-md hover:bg-blue-500 hover:text-white transition-colors"
                            style:height={inputHeight}
                    >
                        <MenuIcon />
                    </button>
                {:else}
                    <div onclick={() => appendPlaygroundMessage()}
                         class="peer-focus:border-textcolor mr-2 flex border-y border-r border-darkborderc justify-center items-center text-textcolor p-3 rounded-r-md hover:bg-blue-500 hover:text-white transition-colors"
                         style:height={inputHeight}
                    >
                        <Plus />
                    </div>
                {/if}

                {#if openMenu}
                    <div class="{DBState.db.fixedChatTextarea ? 'fixed' : 'absolute'} right-2 bottom-16 z-30 p-5 bg-darkbg flex flex-col gap-3 text-textcolor rounded-md risu-chat-menu" use:fitChatMenu onclick={(e) => {
                        e.stopPropagation()
                    }}>


                    
                        <!-- svelte-ignore block_empty -->
                        {#if DBState.db.characters[$selectedCharID]?.ttsMode === 'webspeech' || DBState.db.characters[$selectedCharID]?.ttsMode === 'elevenlab'}
                            <div class="flex items-center cursor-pointer hover:text-green-500 transition-colors" onclick={() => {
                                stopTTS()
                            }}>
                                <MicOffIcon />
                                <span class="ml-2">{language.ttsStop}</span>
                            </div>
                        {/if}

                        <div class="flex items-center cursor-pointer hover:text-green-500 transition-colors"
                            class:text-textcolor2={!canContinueResponse}
                            onclick={() => {
                                if (!canContinueResponse) return
                                sendContinue();
                            }}
                        >
                            <StepForwardIcon />
                            <span class="ml-2">{language.continueResponse}</span>
                        </div>


                        {#if DBState.db.showMenuChatList}
                            <div class="flex items-center cursor-pointer hover:text-green-500 transition-colors" onclick={() => {
                                openChatList = true
                                openMenu = false
                            }}>
                                <DatabaseIcon />
                                <span class="ml-2">{language.chatList}</span>
                            </div>
                        {/if}

                    
                        {#if DBState.db.enableRisuaiProTools}
                            <div class="flex items-center cursor-pointer hover:text-green-500 transition-colors" onclick={() => {
                                easyPanelStore.open = !easyPanelStore.open
                            }}>
                                <SparkleIcon />
                                <span class="ml-2">{language.easyPanel}</span>
                            </div>
                        {/if}

                        {#each additionalChatMenu as menu}
                            <div class="flex items-center cursor-pointer hover:text-green-500 transition-colors" onclick={() => {
                                menu.callback()
                                openMenu = false
                            }}>
                                <PluginDefinedIcon ico={menu} />
                                <span class="ml-2">{menu.name}</span>
                            </div>
                        {/each}

                        {#if DBState.db.showMenuHypaMemoryModal}
                            {#if (DBState.db.supaModelType !== 'none' && DBState.db.hypav2) || DBState.db.hypaV3}
                                <div class="flex items-center cursor-pointer hover:text-green-500 transition-colors" onclick={() => {
                                    if (DBState.db.hypav2) {
                                        const selectedCharacter = DBState.db.characters[$selectedCharID]
                                        const selectedChat = selectedCharacter?.chats?.[selectedCharacter.chatPage]
                                        if (!selectedChat) return
                                        selectedChat.hypaV2Data ??= {
                                            lastMainChunkID: 0,
                                            mainChunks: [],
                                            chunks: [],
                                        }
                                        showHypaV2Alert();
                                    } else if (DBState.db.hypaV3) {
                                        $hypaV3ModalOpen = true
                                    }

                                    openMenu = false
                                }}>
                                    <BrainIcon />
                                    <span class="ml-2">
                                        {DBState.db.hypav2 ? language.hypaMemoryV2Modal : language.hypaMemoryV3Modal}
                                    </span>
                                </div>
                            {/if}
                        {/if}
                    
                        {#if DBState.db.translator !== ''}
                            <div class={"flex items-center cursor-pointer "+ (DBState.db.useAutoTranslateInput ? 'text-green-500':'lg:hover:text-green-500')} onclick={() => {
                                DBState.db.useAutoTranslateInput = !DBState.db.useAutoTranslateInput
                            }}>
                                <GlobeIcon />
                                <span class="ml-2">{language.autoTranslateInput}</span>
                            </div>
                        
                        {/if}
            
                        <div class="flex items-center cursor-pointer hover:text-green-500 transition-colors" onclick={() => {
                            openScreenshotDialog()
                        }}>
                            <CameraIcon />
                            <span class="ml-2">{language.screenshot}</span>
                        </div>

                        <div class="flex items-center cursor-pointer hover:text-green-500 transition-colors" onclick={async () => {
                            const inputOwner = composer
                            const results = await postChatFile(inputOwner.text)
                            appendPostedFiles(inputOwner, results)
                        }}>

                            <ImagePlusIcon />
                            <span class="ml-2">{language.postFile}</span>
                        </div>


                        <div class={"flex items-center cursor-pointer "+ (DBState.db.useAutoSuggestions ? 'text-green-500':'lg:hover:text-green-500')} onclick={async () => {
                            DBState.db.useAutoSuggestions = !DBState.db.useAutoSuggestions
                        }}>
                            <ReplyIcon />
                            <span class="ml-2">{language.autoSuggest}</span>
                        </div>


                        <div class="flex items-center cursor-pointer hover:text-green-500 transition-colors" onclick={() => {
                            moduleScopeMenuOpen.set(true)
                            openMenu = false
                        }}>
                            <PackageIcon />
                            <span class="ml-2">{language.modules}</span>
                        </div>

                        {#if getActiveOnboarding(currentCharacter)}
                            <div class="flex items-center cursor-pointer hover:text-green-500 transition-colors" onclick={() => {
                                onboardingModalStore.open = true
                                openMenu = false
                            }}>
                                <CompassIcon />
                                <span class="ml-2">{language.onboarding}</span>
                            </div>
                        {/if}

                        {#if DBState.db.sideMenuRerollButton}
                            <div class="flex items-center cursor-pointer hover:text-green-500 transition-colors" onclick={reroll}>
                                <RefreshCcwIcon />
                                <span class="ml-2">{language.reroll}</span>
                            </div>
                        {/if}
                    </div>

                {/if}
            </div>
            {#if DBState.db.useAutoTranslateInput && DBState.db.characters[$selectedCharID]?.chaId !== '§playground'}
                <div class="risu-composer-extra flex items-center mt-2 mb-2">
                    <label for='messageInputTranslate' class="text-textcolor ml-4">
                        <LanguagesIcon />
                    </label>
                    <textarea id = 'messageInputTranslate' class="text-textcolor rounded-md p-2 min-w-0 bg-transparent input-text text-xl grow ml-4 mr-2 border-darkbutton resize-none focus:bg-selected overflow-y-hidden overflow-x-hidden max-w-full"
                              bind:value={composer.translation}
                              bind:this={inputTranslateEle}
                              onkeydown={(e) => {
                            if (isCompositionKey(e)) return;
                            if(shouldSendMessage(e, getDeviceSettings().messageSendKey)){
                                send()
                                e.preventDefault()
                            }
                            if(e.key.toLocaleLowerCase() === "m" && (e.ctrlKey)){
                                reroll()
                                e.preventDefault()
                            }
                        }}
                              oninput={(event)=>{composer.translation = event.currentTarget.value; updateInputSizeAll();updateInputTransateMessage(true)}}
                              placeholder={language.enterMessageForTranslateToEnglish}
                              style:height={inputTranslateHeight}
                    ></textarea>
                </div>
            {/if}

            {#if composer.attachments.length > 0}
                <div class="risu-composer-extra flex items-center ml-4 flex-wrap p-2 m-2 border-darkborderc border rounded-md">
                    {#each composer.attachments as file, i (file)}
                        <div class="relative">
                            <InlayFilePreview id={file} />
                            <button class="absolute -right-1 -top-1 p-1 bg-darkbg text-textcolor rounded-md transition-colors hover:text-draculared focus:text-draculared" onclick={() => {
                                chatScreenState.removeAttachment(composer, i)
                                updateInputSizeAll()
                            }}>
                                <XIcon size={18} />
                            </button>
                        </div>
                    {/each}
                </div>

            {/if}

            {#if toggleStickers}
                <div class="risu-composer-extra ml-4 flex flex-wrap">
                    <AssetInput currentCharacter={currentCharacter} onSelect={(additionalAsset)=>{
                        let fileType = 'img'
                        if(additionalAsset.length > 2 && additionalAsset[2]) {
                            const fileExtension = additionalAsset[2]
                            if(fileExtension === 'mp4' || fileExtension === 'webm')
                                fileType = 'video'
                            else if(fileExtension === 'mp3' || fileExtension === 'wav')
                                fileType = 'audio'
                        }
                        composer.text += `<span class='notranslate' translate='no'>{{${fileType}::${additionalAsset[0]}}}</span> *${additionalAsset[0]} added*`
                        updateInputSizeAll()
                    }}/>
                </div>
            {/if}

            {#if DBState.db.useAutoSuggestions}
                <Suggestion
                    messageInput={(msg) =>
                        (composer.text =
                            (DBState.db.subModel === 'textgen_webui' ||
                                DBState.db.subModel === 'mancer') &&
                            DBState.db.autoSuggestClean
                                ? msg.replace(/ +\(.+?\) *$| - [^"'*]*?$/, '')
                                : msg)}
                    {send}
                    readLatestMessages={(signal) =>
                        readSelectedConversationLatestTail(
                            persistentRuntime,
                            10,
                            signal,
                        )}
                    writeSuggestions={writeSelectedConversationSuggestions}
                    getNavigationGeneration={() =>
                        persistentRuntime.getNavigationGeneration()}
                />
            {/if}

            {#if chatPanelStore.length > 0}
                <div class="risu-composer-extra mx-4 my-2 flex flex-col gap-2">
                    {#each chatPanelStore as panel (panel.id)}
                        <section class={`rounded-md border border-darkborderc bg-darkbg/80 p-3 text-textcolor ${panel.className ?? ''}`} data-plugin-chat-panel={panel.id}>
                            {@html panel.html}
                        </section>
                    {/each}
                </div>
            {/if}

            {#if isOnboardingPending(currentCharacter, currentCharacter?.chats[currentCharacter.chatPage])}
                <div class="risu-composer-extra mx-4 my-2 flex justify-center">
                    <button
                        class="w-full max-w-xl flex items-center gap-3 px-4 py-3 rounded-md border border-darkborderc bg-darkbg text-left text-textcolor hover:bg-selected transition-colors"
                        onclick={() => { onboardingModalStore.open = true }}
                    >
                        <CompassIcon size={20} class="shrink-0 text-textcolor2" />
                        <span class="flex flex-col min-w-0 flex-1">
                            <span class="text-sm font-semibold">{language.onboardingAvailable}</span>
                            <span class="text-xs text-textcolor2">{language.onboardingAvailableDesc}</span>
                        </span>
                        <ChevronRightIcon size={18} class="shrink-0 text-textcolor2" />
                    </button>
                </div>
            {/if}

            {#if chatFoldedStateMessageIndex.index !== -1}
                <button class="w-full flex justify-center max-w-full p-4">
                    <Button className="max-w-xl w-full" onclick={() => {
                        chatFoldedState.data = null
                        void chatsInstance?.jumpToLatestMessage()
                    }}>
                        {language.loadMore}
                    </Button>
                </button>
            {/if}
            
            <Chats
                bind:this={chatsInstance}
                messages={conversationViewportSource ? undefined : currentChat}
                viewportSource={conversationViewportSource}
                viewportNavigationGeneration={conversationViewportNavigationGeneration}
                parserProjectionResolver={liveParserProjectionResolver}
                acquireConversationStartParserLease={liveParserProjectionResolver.acquireConversationStart}
                selectedConversationOperations={conversationViewportSource
                    ? selectedConversationOperations
                    : undefined}
                onReroll={reroll}
                onNextReroll={nextReroll}
                unReroll={unReroll}
                onFirstMessageReroll={() => void selectAlternateGreeting(1)}
                unFirstMessageReroll={() => void selectAlternateGreeting(-1)}
                onRemoveCreatorQuote={() => void removeCreatorQuote()}
                showAiWarning={aiLawApplies()}
                currentCharacter={currentCharacter}
                currentUsername={currentUsername}
                userIcon={userIcon}
                userIconPortrait={userIconPortrait}
                bind:hasNewUnreadMessage={showNewMessageButton}
                onScrollMove={showScrollNav}
            />
        </div>

    {/if}
</div>

{#if additionalFloatingActionButtons.length > 0 || getActiveOnboarding(currentCharacter)?.floatingButton}
    {@const activeOnboarding = getActiveOnboarding(currentCharacter)}
    <div class="fixed top-4 right-4 flex flex-col gap-3 z-50">
        {#if activeOnboarding?.floatingButton}
            <OnboardingFloatingButton char={currentCharacter} onboarding={activeOnboarding} onclick={() => {
                onboardingModalStore.open = true
            }} />
        {/if}
        {#each additionalFloatingActionButtons as button}
            <button class="bg-blue-500 text-white px-4 py-2 rounded-full shadow-lg flex items-center gap-2 hover:bg-blue-600 transition-colors" onclick={() => {
                button.callback()
            }}>
                <PluginDefinedIcon ico={button} />
            </button>
        {/each}
    </div>
{/if}
<style>

    .chat-process-stage-1{
        border-top: 0.4rem solid #60a5fa;
        border-left: 0.4rem solid #60a5fa;
    }

    .chat-process-stage-2{
        border-top: 0.4rem solid #db2777;
        border-left: 0.4rem solid #db2777;
    }

    .chat-process-stage-3{
        border-top: 0.4rem solid #34d399;
        border-left: 0.4rem solid #34d399;
    }

    .chat-process-stage-4{
        border-top: 0.4rem solid #8b5cf6;
        border-left: 0.4rem solid #8b5cf6;
    }

    @keyframes spin {
        
        0% { transform: rotate(0deg); }
        100% { transform: rotate(360deg); }
    }
</style>
