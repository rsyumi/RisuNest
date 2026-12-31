import { get } from "svelte/store";
import { planChatParserHistory } from '../chatParserHistory';
import { CbsHistoryAccessError, type CbsHistoryAccess } from '../cbsHistoryAccess';
import { hasCbsSyntax } from '../parser/cbsSyntax';
import { Mutex } from '../mutex';
import { CharEmotion, selectedCharID } from "../stores.svelte";
import { type Chat, type character, type customscript, type Database, type loreBook, getDatabase, getCurrentCharacter, getCurrentChat } from "../storage/database.svelte";
import { downloadFile } from "../globalApi.svelte";
import { getStartupExclusions } from "../storage/deviceSettings";
import { isStartupExcluded } from "../storage/recoveryMode.svelte";
import { alertError, alertNormal, type alertData } from "../alert";
import { language } from "src/lang";
import { selectSingleFile } from "../util";
import { assetRegex, type CbsConditions, risuChatParser as risuChatParserOrg, type simpleCharacterArgument } from "../parser/parser.svelte";
import { getModuleAssets, getModuleRegexScripts, type RisuModule } from "./modules";
import { HypaProcesser } from "./memory/hypamemory";
import { runLuaEditTrigger } from "./scriptings";
import { pluginV2 } from "../plugins/plugins.svelte";
import { runTrigger } from "./triggers";
import { ByteBudgetLru } from "../util/byteBudgetLru";
import { canExecuteRegexPlanInWorker, getRegexExecutionPlan, type RegexExecutionPlanEntry, type RegexExecutionResult } from "./regexExecutionPlan";
import { projectDisplayCbsContext } from './displayCbsCompiler';
import { isRegexWorkerAvailable } from "./regexWorkerClient";
import { RegexExecutor, RegexRuleSkippedError, regexRuleKey } from './regexExecutor';
import { generationRegexTimeoutScope, type RegexTimeoutScope } from './regexTimeoutScope';
import { getGenerationRegexScope } from './generationState';
import type { RegexOperationResults } from './regexOperations';
import { tryExecuteNativeRegexBatch } from "./nativeRegexBatch";
import { getRuntimePerformanceBudgets, subscribeRuntimePerformanceProfile } from "../runtimePerformanceProfile";
import { createConversationOperationContext, type ConversationOperationContext, type ConversationCommitObserver } from "./conversationOperationContext";
import { peekActiveConversationSession } from "../storage/persistentDataRuntime.svelte";
import {
    ConversationSessionInactiveError,
    ConversationSessionStaleError,
    requireCurrentConversationSession,
    type ActiveConversationPin,
    type ActiveConversationSession,
    type MessageLocator,
} from "../storage/activeConversationSession";
import {
    getChatVarFromConversation,
    getChatVar,
    setChatVarOnConversation,
} from "../parser/chatVar.svelte";
import { findActiveHistoryWindow, getHistoryMessage, resolveHistoryWindowChat, toWindowIndex } from "./historyWindowIndex";
import { recordAmbientChatVariableReads, recordChatVariableReads, type DisplayReadRecord } from "./scriptVariableReads";
import { findCharacterById } from "./scriptCharacterLookup";
import { beginDisplayScriptRun, getDisplayRegexTimeoutScope, noticeRegexTimeout } from "./scriptTimeoutNotice";
import { nextDisplayListenerOrder } from "./luaDisplayTimeouts";
import { displayRecoveryTarget, isDisplayRecoveryMarked } from "../displayRecovery.svelte";
import { openHistoryWindowCopy, writeHistoryWindowMessage, type HistoryWindowCopy } from "./historyWindowWrite";
import { admitDisplayEdit } from "./displayRowEdits";
import { sharedDisplayHistory } from "./sharedHistory";
import type { GenerationScriptPosition } from "./generationOutputPhase";
import { isConversationStop } from "./conversationStop";

export type ScriptMode = 'editinput'|'editoutput'|'editprocess'|'editdisplay'

export interface ProcessScriptOptions {
    onConversationCommit?: ConversationCommitObserver
    outputPosition?: GenerationScriptPosition
    cache?: 'normal' | 'bypass'
    signal?: AbortSignal
    /** true forces the Worker path, false opts out, undefined offloads whenever a Worker is available. */
    regexWorker?: boolean
    regexGeneration?: object
    regexScope?: RegexTimeoutScope
    captureContext?: ProcessScriptCaptureContext
    invocationContext?: ProcessScriptInvocationContext
    projectedChatID?: number
    /** The text is one of several at this index: a part of a translation, or the background beside the greeting. */
    rowPart?: boolean
    promptOperationScope?: PromptScriptOperationScope
    /** Full history gives scripts a filtered ordinal, but inject writes the source row. */
    promptInjectIndex?: number
    /** Collects the chat variables a display row's pipeline reads. */
    variableReads?: DisplayReadRecord
    /** When the view asked for this display, from `nextDisplayListenerOrder`. */
    displayRequestOrder?: number
    /** Holds Lua handler errors for the caller to show, instead of showing them now. */
    luaErrors?: alertData[]
}

export interface ProcessScriptInvocationContext {
    database: Database
    character: character
    chat: Chat
    parser: Parameters<typeof risuChatParserOrg>[1]
    moduleRegexScripts: readonly customscript[]
    inject(index: number, data: string): void
    prepareHistory?: ProcessScriptCaptureContext['parserContext']['prepareHistory']
}

export interface ProcessScriptCaptureContext {
    presetRegex: readonly customscript[]
    moduleRegexScripts: readonly customscript[]
    moduleAssets: readonly (readonly [string, string, string])[]
    dynamicAssets: boolean
    dynamicAssetsEditDisplay: boolean
    parserContext: {
        database: Database
        character: character
        chara?: character | string
        userName: string
        personaPrompt: string
        modules: RisuModule[]
        moduleLorebooks: loreBook[]
        selectedCharID: number
        chatVariables: Record<string, string>
        globalChatVariables: Record<string, string>
        currentTime: number
        triggerId?: string
        historyOffset?: number
        historyAccess?: CbsHistoryAccess
        prepareHistory?(source: string, chatID: number, complete: boolean): Promise<CbsHistoryAccess>
    }
}

export async function processScript(
    char: character,
    data: string,
    mode: ScriptMode,
    cbsConditions: CbsConditions = {},
    options: ProcessScriptOptions = {},
) {
    return (await processScriptFull(char, data, mode, -1, cbsConditions, options)).data
}

export async function exportRegex(s?:customscript[]){
    let db = getDatabase()
    const script = s ?? db.globalscript
    const data = Buffer.from(JSON.stringify({
        type: 'regex',
        data: script
    }), 'utf-8')
    if(await downloadFile(`regexscript_export.json`,data)) alertNormal(language.successExport)
}

export async function importRegex(o?:customscript[]):Promise<customscript[]>{
    o = o ?? []
    const filedata = (await selectSingleFile(['json']))?.data
    if(!filedata){
        return o
    }
    let db = getDatabase()
    try {
        const imported= JSON.parse(Buffer.from(filedata).toString('utf-8'))
        if(imported.type === 'regex' && imported.data){
            const datas:customscript[] = imported.data
            const script = o
            for(const data of datas){
                script.push(data)
            }
            return o
        }
        else{
            alertError("File invaid or corrupted")
        }

    } catch (error) {
        alertError(error)
    }
    return o
}

let bestMatchCache = new Map<string, string>()
let processScriptCache = createScriptCache()

/**
 * Script results by text, rules and position. Null marks a pass that ran but has to run again, because the rules
 * read or wrote something the key does not hold.
 */
function createScriptCache() {
    const budgets = getRuntimePerformanceBudgets()
    return new ByteBudgetLru<string, string | null>(
        budgets.scriptResultCacheBytes,
        (key, result) => 2 * (key.length + (result?.length ?? 0)),
        budgets.scriptResultCacheEntries,
    )
}

subscribeRuntimePerformanceProfile(() => {
    processScriptCache = createScriptCache()
})

function generateScriptCacheKey(
    scripts: customscript[],
    data: string,
    mode: ScriptMode,
    chatID = -1,
    cbsConditions: CbsConditions = {},
    parseCbs = (value: string) => risuChatParser(value, { chatID, cbsConditions }),
) {
    let hash = data + '|||' + mode + '|||';
    for (const script of scripts) {
        if(script.type !== mode){
            continue
        }
        hash += `${script.flag?.includes('<cbs>') ? parseCbs(script.in) : script.in}|||${script.out}${chatID}|||${script.flag ?? ''}|||${script.ableFlag ? 1 : 0}`;
    }
    return hash;
}

function cacheScript(hash:string, data:string | null){
    processScriptCache.set(hash, data)
}

function getScriptCache(hash:string){
    return processScriptCache.get(hash)
}

export function resetScriptCache(){
    processScriptCache = createScriptCache()
}

const MAX_SCRIPT_CBS_PASSES = 5

const HISTORY_SENSITIVE_CBS_NAMES = new Set([
    'previouscharchat', 'lastcharmessage', 'previoususerchat', 'lastusermessage',
    'lorebook', 'worldinfo', 'userhistory', 'usermessages',
    'charhistory', 'charmessages', 'authornote',
    'firstmsgindex', 'firstmessageindex', 'messagetime',
    'messagedate', 'messageunixtimearray', 'messageidleduration',
    'idleduration', 'role', 'lastmessage', 'lastmessageid',
    'lastmessageindex', 'previouschatlog', 'history',
    'messages', 'pick', 'rollp', 'rollpick', 'getvar', 'addvar', 'setvar',
    'setdefaultvar',
    'personality', 'charpersona', 'description', 'chardesc', 'scenario', 'exampledialogue',
    'examplemessage', 'persona', 'userpersona', 'mainprompt', 'systemprompt',
    'jb', 'jailbreak', 'globalnote', 'systemnote', 'ujb',
])

export interface ScriptConversationOwner {
    database: Database
    character: character | null
    session: ActiveConversationSession | null
    chat: Chat | null
    version: number | null
    selectedCharacterId: string
    /** Set when a send builds from a history window, whose writes go through the window. */
    historyWindowConversationId?: string
}

function captureScriptConversationOwner(
    char: character | simpleCharacterArgument,
    requirePromptOwnerMatch = false,
): ScriptConversationOwner {
    const db = getDatabase()
    const selectedCharacter = db.characters[get(selectedCharID)] ?? null
    if (requirePromptOwnerMatch && selectedCharacter !== char) {
        throw new ConversationSessionInactiveError()
    }
    const selectedCharacterId = selectedCharacter?.chaId ?? char.chaId
    const session = peekActiveConversationSession()
    let chat: Chat | null = null
    try {
        chat = getCurrentChat() ?? null
    } catch {
        chat = null
    }
    if (
        session?.isActive &&
        chat &&
        session.matchesConversation(selectedCharacterId, chat)
    ) {
        return {
            database: db,
            character: selectedCharacter,
            session,
            chat,
            version: session.version,
            selectedCharacterId: session.characterId,
        }
    }
    if (requirePromptOwnerMatch && session) {
        throw new ConversationSessionInactiveError()
    }
    return {
        database: db,
        character: selectedCharacter,
        session: null,
        chat,
        version: null,
        selectedCharacterId,
    }
}

function requireScriptConversationOwner(owner: ScriptConversationOwner): void {
    const db = getDatabase()
    if (db !== owner.database) throw new ConversationSessionInactiveError()
    if (owner.historyWindowConversationId !== undefined) {
        // The window outlives a promotion of its conversation, so only the selection is checked.
        const character = db.characters[get(selectedCharID)]
        if (
            character?.chaId !== owner.selectedCharacterId ||
            character.chats[character.chatPage]?.id !== owner.historyWindowConversationId
        ) {
            throw new ConversationSessionInactiveError()
        }
        return
    }
    if (
        owner.character &&
        findCharacterById(db.characters, owner.selectedCharacterId, get(selectedCharID)) !==
            owner.character &&
        !owner.session?.matchesConversation(owner.selectedCharacterId, getCurrentChat())
    ) {
        throw new ConversationSessionInactiveError()
    }
    if (owner.session) {
        requireCurrentConversationSession(owner.session, peekActiveConversationSession())
        if (!owner.session.canContinueGenerationFrom(owner.version!)) {
            throw new ConversationSessionStaleError(owner.version!, owner.session.version)
        }
        if (owner.chat !== getCurrentChat()) throw new ConversationSessionInactiveError()
        return
    }
    const currentCharacterId = db.characters[get(selectedCharID)]?.chaId
    if (
        currentCharacterId !== owner.selectedCharacterId ||
        (owner.chat !== null && owner.chat !== getCurrentChat())
    ) {
        throw new ConversationSessionInactiveError()
    }
}

function containsCbs(value: string, names: ReadonlySet<string>): boolean {
    for (const match of value.matchAll(/(?:{{|<)\s*#?\/?\s*([^{}:|>]+)/g)) {
        // The name as the parser looks it up.
        const name = match[1].toLowerCase().replace(/[\s_-]/g, '')
        // A name the match completes, such as `{{last$1}}`, can be any of them.
        if (names.has(name) || (match[0].startsWith('{{') && /^[a-z0-9]*\$[\d&<]/.test(name))) return true
    }
    return false
}

type ConversationAccess = 'none' | 'read-only' | 'mutating'

/**
 * Script parses run without `runVar`, so setvar-family tags stay unexecuted and only
 * `inject` edits the conversation.
 */
function classifyConversationAccess(
    plan: ReturnType<typeof getRegexExecutionPlan>,
    data: string,
): ConversationAccess {
    const readsConversation = (value: string) => {
        if (containsCbs(value, HISTORY_SENSITIVE_CBS_NAMES)) return true
        const history = planChatParserHistory({ source: value })
        return history.requiresFullHistory || history.requirements.length > 0 || history.absoluteMessageIndices.length > 0
    }
    let access: ConversationAccess = readsConversation(data)
        ? 'read-only'
        : 'none'
    for (const entry of plan.entries) {
        if (entry.actions.includes('inject') || entry.replacement.startsWith('@@inject')) {
            return 'mutating'
        }
        if (
            entry.actions.includes('repeat_back') ||
            entry.replacement.startsWith('@@repeat_back') ||
            (entry.dynamicPattern && readsConversation(entry.pattern)) ||
            readsConversation(entry.replacement)
        ) {
            access = 'read-only'
        }
    }
    return access
}

export class PromptScriptOperationScope {
    private operation: ConversationOperationContext | null = null
    private compatibilityPin: ActiveConversationPin | null
    private closed = false

    constructor(
        private readonly owner: ScriptConversationOwner,
        readonly usesPluginCompatibility: boolean,
    ) {
        this.compatibilityPin = usesPluginCompatibility && owner.session
            ? owner.session.acquirePin('compatibility')
            : null
    }

    get database(): Database {
        return this.owner.database
    }

    getOwner(): ScriptConversationOwner {
        this.assertOpen()
        return this.owner
    }

    parse(
        char: character | simpleCharacterArgument,
        data: string,
        parserArgument: Parameters<typeof risuChatParserOrg>[1] = {},
    ): string {
        this.assertOwnerCurrent()
        const scripts = [
            ...(this.owner.database.presetRegex ?? []),
            ...char.customscript,
            ...getModuleRegexScripts(),
        ]
        const access = classifyConversationAccess(
            getRegexExecutionPlan(scripts, 'editprocess'),
            data,
        )
        if (access === 'mutating' && !this.usesPluginCompatibility) {
            this.ensureOperation()
        }
        const database = this.operation?.createDatabaseView(this.owner.database) ??
            this.owner.database
        const chat = this.operation?.chat ?? this.owner.chat
        return risuChatParserOrg(data, {
            ...parserArgument,
            db: database,
            selectedCharacterId: this.owner.selectedCharacterId,
            getChatVar: chat
                ? (key: string) => getChatVarFromConversation(
                    database,
                    this.owner.selectedCharacterId,
                    chat,
                    key,
                )
                : undefined,
            setChatVar: access === 'mutating' && chat
                ? (key: string, value: string) => {
                    setChatVarOnConversation(chat, key, value)
                }
                : undefined,
        })
    }

    operationFor(access: ConversationAccess): ConversationOperationContext | null {
        this.assertOwnerCurrent()
        if (access === 'mutating' && !this.usesPluginCompatibility) {
            this.ensureOperation()
        }
        return this.operation
    }

    adoptMessageId(locator: MessageLocator | undefined, messageId: string | undefined): void {
        if (!locator || !messageId || !this.operation) return
        this.operation.adoptMessageId(locator, messageId)
    }

    assertOwnerCurrent(): void {
        this.assertOpen()
        requireScriptConversationOwner(this.owner)
    }

    finish(): void {
        this.assertOwnerCurrent()
        const operation = this.operation
        this.operation = null
        this.closed = true
        try {
            if (operation) operation.commit(peekActiveConversationSession())
        } finally {
            this.releaseCompatibilityPin()
        }
    }

    finishAfterError(): void {
        if (this.closed) return
        const operation = this.operation
        this.operation = null
        this.closed = true
        try {
            if (!operation) return
            if (operation.hasPendingMutations()) {
                operation.commit(peekActiveConversationSession())
            } else {
                operation.release()
            }
        } finally {
            this.releaseCompatibilityPin()
        }
    }

    release(): void {
        if (this.closed) return
        this.closed = true
        this.operation?.release()
        this.operation = null
        this.releaseCompatibilityPin()
    }

    private ensureOperation(): void {
        if (this.operation || !this.owner.session || !this.owner.chat) return
        this.operation = createConversationOperationContext(
            this.owner.session,
            this.owner.chat,
        )
    }

    private assertOpen(): void {
        if (this.closed) throw new Error('Prompt script operation scope is closed')
    }

    private releaseCompatibilityPin(): void {
        this.compatibilityPin?.release()
        this.compatibilityPin = null
    }
}

export function createPromptScriptOperationScope(
    char: character | simpleCharacterArgument,
    options: {
        pluginCompatibility?: boolean
        /** The window chat of a send that builds from a history window. */
        historyWindow?: { chat: Chat, conversationId: string }
    } = {},
): PromptScriptOperationScope {
    if (options.historyWindow) {
        const database = getDatabase()
        const selectedCharacter = database.characters[get(selectedCharID)] ?? null
        if (selectedCharacter !== char) throw new ConversationSessionInactiveError()
        return new PromptScriptOperationScope({
            database,
            character: selectedCharacter,
            session: null,
            chat: options.historyWindow.chat,
            version: null,
            selectedCharacterId: char.chaId,
            historyWindowConversationId: options.historyWindow.conversationId,
        }, options.pluginCompatibility === true)
    }
    return new PromptScriptOperationScope(
        captureScriptConversationOwner(char, true),
        options.pluginCompatibility === true,
    )
}

const liveDisplayScriptMutexes = new WeakMap<ActiveConversationSession, Mutex>()

export async function processScriptFull(
    char: character | simpleCharacterArgument,
    data: string,
    mode: ScriptMode,
    chatID = -1,
    cbsConditions: CbsConditions = {},
    options: ProcessScriptOptions = {},
) {
    const endDisplayRun = mode === 'editdisplay' ? beginDisplayScriptRun() : undefined
    try {
        const displayGeneration = mode === 'editdisplay' && !options.captureContext
            ? getGenerationRegexScope(char.chaId, getCurrentChat()?.id) : undefined
        const scope = options.regexScope ?? (mode === 'editdisplay'
            ? displayGeneration ?? getDisplayRegexTimeoutScope()
            : (options.regexGeneration ?? options.signal)
                ? generationRegexTimeoutScope((options.regexGeneration ?? options.signal)!) : undefined)
        return await processScriptFullWithOwner(char, data, mode, chatID, cbsConditions, { ...options, regexScope: scope })
    } finally {
        endDisplayRun?.()
    }
}

async function processScriptFullWithOwner(
    char: character | simpleCharacterArgument,
    data: string,
    mode: ScriptMode,
    chatID: number,
    cbsConditions: CbsConditions,
    options: ProcessScriptOptions,
) {
    options.signal?.throwIfAborted()
    if (mode === 'editdisplay' && options.displayRequestOrder === undefined) {
        options = { ...options, displayRequestOrder: nextDisplayListenerOrder() }
    }
    if (
        mode !== 'editdisplay' ||
        options.captureContext ||
        options.promptOperationScope
    ) {
        return processScriptFullImpl(
            char,
            data,
            mode,
            chatID,
            cbsConditions,
            options,
        )
    }
    const owner = captureScriptConversationOwner(char)
    const session = owner.session
    if (!session || !owner.chat) {
        options.variableReads?.markUntracked()
        return processScriptFullImpl(
            char,
            data,
            mode,
            chatID,
            cbsConditions,
            options,
        )
    }
    let mutex = liveDisplayScriptMutexes.get(session)
    if (!mutex) {
        mutex = new Mutex()
        liveDisplayScriptMutexes.set(session, mutex)
    }
    let invalidated = false
    const unsubscribe = session.subscribe((event) => {
        if (
            !event ||
            (!event.displayVariableUpdate &&
                !session.canContinueGenerationFrom(event.previousVersion))
        ) {
            invalidated = true
        }
    })
    try {
        // Protect the whole live script pipeline. A Lua-only lock still lets the
        // next row change variables while this row awaits plugins or regex work.
        return await mutex.runExclusive(async () => {
            options.signal?.throwIfAborted()
            requireCurrentConversationSession(
                session,
                peekActiveConversationSession(),
            )
            if (invalidated) {
                throw new ConversationSessionStaleError(
                    owner.version!,
                    session.version,
                )
            }
            // Earlier display-owned variable commits are expected while waiting.
            // Navigation and external edits still invalidate the captured owner.
            requireScriptConversationOwner({
                ...owner,
                version: session.version,
            })
            // Display pipelines of this conversation run one at a time, so reads by its
            // Lua listeners and display triggers belong to this row.
            const stopRecording = options.variableReads
                ? recordAmbientChatVariableReads(options.variableReads)
                : null
            try {
                return await processScriptFullImpl(
                    char,
                    data,
                    mode,
                    chatID,
                    cbsConditions,
                    options,
                )
            } finally {
                stopRecording?.()
            }
        })
    } finally {
        unsubscribe()
    }
}

async function processScriptFullImpl(char:character|simpleCharacterArgument, data:string, mode:ScriptMode, chatID = -1, cbsConditions:CbsConditions = {}, options:ProcessScriptOptions = {}){
    options.signal?.throwIfAborted()
    const captureContext = options.captureContext
    const invocation = options.invocationContext
    if (invocation && mode !== 'editprocess') throw new Error('Owned script invocations require editprocess mode')
    const promptOperationScope = captureContext ? undefined : options.promptOperationScope
    const db = captureContext?.parserContext.database ?? invocation?.database ?? promptOperationScope?.database ?? getDatabase()
    // A chat that froze the app while its display ran opens without the Modify Display step.
    const displayRecovery = mode === 'editdisplay' &&
        isDisplayRecoveryMarked(displayRecoveryTarget(() => getCurrentCharacter(), char.chaId))
    if (!captureContext && !displayRecovery) {
        data = await runLuaEditTrigger(
            char,
            mode,
            data,
            { index: chatID },
            undefined,
            options.onConversationCommit,
            options.signal,
            options.displayRequestOrder,
            options.luaErrors,
        )
        options.signal?.throwIfAborted()
    }

    if(mode === 'editdisplay' && !captureContext && !displayRecovery){
        const currentChar = getCurrentCharacter()
        try{
            const perf = performance.now()
            const d = await runTrigger(currentChar, 'display', {
                chat: getCurrentChat(),
                displayMode: true,
                displayData: data,
                regexScope: options.regexScope,
            })

            data = d?.displayData ?? data
            console.log('Trigger time', performance.now() - perf)
        }
        catch(e){
            console.error(e)
        }
    }
    options.signal?.throwIfAborted()

    const conversationOwner = captureContext || invocation
        ? null
        : promptOperationScope?.getOwner() ?? captureScriptConversationOwner(char)
    const usesPluginCompatibility = !captureContext && !displayRecovery &&
        (conversationOwner !== null || invocation !== undefined) && pluginV2[mode].size > 0
    const compatibilityPin = usesPluginCompatibility &&
        !promptOperationScope?.usesPluginCompatibility && conversationOwner?.session
        ? conversationOwner.session.acquirePin('compatibility')
        : null
    try {
        if (usesPluginCompatibility) {
            // A plugin hook can read chat variables without notice.
            options.variableReads?.markUntracked()
            for(const plugin of pluginV2[mode]){
                const res = await plugin(data)
                options.signal?.throwIfAborted()
                if(res !== null && res !== undefined){
                    data = res
                }
            }
        }
        // Lua and plugin listeners have already run for this snapshot. Only a history
        // read invalidated by another session edit needs the regex pass again.
        const context = { db, conversationOwner, compatibilityPin, displayRecovery }
        for (;;) {
            options.signal?.throwIfAborted()
            const result = await applyScriptRegex(char, data, mode, chatID, cbsConditions, options, context)
            if (result !== null) return result
        }
    } finally {
        compatibilityPin?.release()
    }
}

async function applyScriptRegex(
    char: character | simpleCharacterArgument, data: string, mode: ScriptMode, chatID: number,
    cbsConditions: CbsConditions, options: ProcessScriptOptions,
    { db, conversationOwner, compatibilityPin, displayRecovery }: {
        db: Database, conversationOwner: ScriptConversationOwner | null,
        compatibilityPin: ActiveConversationPin | null, displayRecovery: boolean,
    },
) {
    const captureContext = options.captureContext
    const invocation = options.invocationContext
    const promptOperationScope = captureContext ? undefined : options.promptOperationScope
    let preparedHistory = captureContext?.parserContext.historyAccess ?? invocation?.parser?.historyAccess
    const prepareHistory = captureContext?.parserContext.prepareHistory ?? invocation?.prepareHistory
    let historyPreparationError: unknown
    const prepareFor = async (value: string) => {
        if (!prepareHistory) return
        try { preparedHistory = await prepareHistory(value, chatID, false) }
        catch (error) { historyPreparationError = error; throw error }
        options.signal?.throwIfAborted()
    }
    let emoChanged = false
    let scripts: customscript[]
    let plan: ReturnType<typeof getRegexExecutionPlan>
    let conversationOperation: ConversationOperationContext | null = null
    let conversationAccess: ConversationAccess = 'none'
    let readPin: ActiveConversationPin | null = null
    let windowCopy: HistoryWindowCopy | null = null
    try {
        if (options.outputPosition) {
            const position = options.outputPosition
            const ready = !position.refresh || await position.refresh()
            const index = ready ? position.index() : null
            if (index === null) return { data, emoChanged }
            chatID = index
            conversationOwner = captureScriptConversationOwner(char)
        }
        const globalRegexOff = isStartupExcluded(
            'regex',
            getStartupExclusions(),
        )
        scripts = globalRegexOff
            ? [...char.customscript]
            : [
                  ...(captureContext?.presetRegex ?? db.presetRegex ?? []),
                  ...char.customscript,
                  ...(captureContext?.moduleRegexScripts ?? invocation?.moduleRegexScripts ?? getModuleRegexScripts()),
              ]
        if (displayRecovery) scripts = []
        plan = getRegexExecutionPlan(scripts, mode)
        conversationAccess = captureContext || invocation
            ? 'none'
            : classifyConversationAccess(plan, data)
        const needsConversationOperation = conversationAccess === 'mutating'
        const historyWindow = needsConversationOperation && !captureContext && !promptOperationScope
            && (mode === 'editinput' || mode === 'editoutput')
            ? findActiveHistoryWindow(char.chaId, getCurrentChat()?.id)
            : null
        if (historyWindow && conversationOwner) {
            windowCopy = openHistoryWindowCopy(historyWindow, options.onConversationCommit)
            conversationOwner = {
                ...conversationOwner,
                session: null,
                version: null,
                chat: windowCopy.chat,
                historyWindowConversationId: windowCopy.chat.id,
            }
        }
        if (conversationAccess !== 'none' && conversationOwner) {
            requireScriptConversationOwner(conversationOwner)
        }
        conversationOperation = promptOperationScope?.operationFor(conversationAccess) ?? null
        readPin = conversationAccess === 'read-only' && !conversationOperation &&
            !compatibilityPin && !promptOperationScope?.usesPluginCompatibility &&
            conversationOwner?.session
            ? conversationOwner.session.acquirePin('compatibility')
            : null
        if (
            !promptOperationScope && !conversationOperation && needsConversationOperation &&
            conversationOwner?.session && conversationOwner.chat
        ) {
            conversationOperation = createConversationOperationContext(
                conversationOwner.session,
                conversationOwner.chat,
                options.onConversationCommit,
            )
        }
    } catch (error) {
        conversationOperation?.release()
        readPin?.release()
        throw error
    }
    const needsConversationOperation = conversationAccess === 'mutating'
    const ownsConversationOperation = conversationOperation !== null &&
        promptOperationScope === undefined
    const operationDatabase = conversationOperation?.createDatabaseView(db) ?? (windowCopy && conversationOwner
        ? { ...db, characters: db.characters.map((character) => character.chaId === conversationOwner!.selectedCharacterId
            ? { ...character, chats: character.chats.map((chat) => chat.id === windowCopy!.chat.id ? windowCopy!.chat : chat) }
            : character) }
        : db)
    const operationChat = invocation?.chat ?? conversationOperation?.chat ?? conversationOwner?.chat ?? null
    let readsVariables = false
    const parseReads = {
        note(key: string) {
            readsVariables = true
            options.variableReads?.note(key)
        },
        markUntracked() {
            readsVariables = true
            options.variableReads?.markUntracked()
        },
    }
    const parseCbs = (value: string) => recordChatVariableReads(parseReads, () => captureContext
        ? risuChatParserOrg(value, {
            chatID,
            projectedChatID: options.projectedChatID,
            historyOffset: captureContext.parserContext.historyOffset,
            historyAccess: preparedHistory,
            cbsConditions,
            db: captureContext.parserContext.database,
            chara: captureContext.parserContext.chara ?? captureContext.parserContext.character,
            userName: captureContext.parserContext.userName,
            personaPrompt: captureContext.parserContext.personaPrompt,
            modules: captureContext.parserContext.modules,
            moduleLorebooks: captureContext.parserContext.moduleLorebooks,
            selectedCharID: captureContext.parserContext.selectedCharID,
            selectedCharacterId: captureContext.parserContext.character.chaId,
            chatVariables: captureContext.parserContext.chatVariables,
            globalChatVariables: captureContext.parserContext.globalChatVariables,
            currentTime: captureContext.parserContext.currentTime,
            triggerId: captureContext.parserContext.triggerId,
            role: cbsConditions.chatRole,
        })
        : invocation ? risuChatParserOrg(value, { ...invocation.parser, historyAccess: preparedHistory, chatID, cbsConditions, role: undefined, runVar: false, rmVar: false, tokenizeAccurate: false })
        : risuChatParserOrg(value, {
            chatID,
            cbsConditions,
            db: operationDatabase,
            sharedHistory: mode === 'editdisplay' && !conversationOperation && conversationOwner?.session
                ? sharedDisplayHistory(conversationOwner.session)
                : undefined,
            selectedCharacterId: conversationOwner?.selectedCharacterId,
            getChatVar: conversationAccess !== 'none' && operationChat && conversationOwner
                ? (key: string) => getChatVarFromConversation(
                    operationDatabase,
                    conversationOwner.selectedCharacterId,
                    operationChat,
                    key,
                )
                : undefined,
            setChatVar: needsConversationOperation && operationChat
                ? (key: string, value: string) => {
                    setChatVarOnConversation(operationChat, key, value)
                }
                : undefined,
        }))
    const parseScriptCbs = async (value: string, initial = false) => {
        for (let pass = 0; pass < MAX_SCRIPT_CBS_PASSES; pass++) {
            if (prepareHistory && (!initial || pass > 0)) await prepareFor(value)
            const next = parseCbs(value)
            preparedHistory?.assertComplete()
            if (next === value || !hasCbsSyntax(next)) return next
            value = next
        }
        return value
    }
    let conversationOperationCommitted = false
    const retryableRead = !!options.outputPosition && conversationAccess === 'read-only' && !!conversationOwner
    let pendingEmotions: [string, string, number][] | undefined
    const useResultCache = options.cache !== 'bypass' && !retryableRead
    // The key does not hold a captured context, so such a display runs again each time it is drawn.
    const capturedDisplay = !!captureContext && mode === 'editdisplay'
    const source = data
    const finish = <T extends { data: string }>(result: T, cacheKey?: string): T | null => {
        options.signal?.throwIfAborted()
        invocation?.parser?.historyAccess?.assertComplete()
        preparedHistory?.assertComplete()
        if (windowCopy) {
            if (!windowCopy.commit() && options.outputPosition?.index() == null) throw new ConversationSessionInactiveError()
            windowCopy = null
        }
        if (conversationOperation && ownsConversationOperation) {
            try {
                conversationOperation.commit(peekActiveConversationSession(), {
                    origin: mode === 'editdisplay' ? 'display' : undefined,
                })
            } catch (error) {
                // A display hides what its rules match even when the write fails. A chat that changed or was left
                // ends the pass, which the screen repeats.
                if (mode === 'editdisplay' && !isConversationStop(error)) console.error(error)
                else if (!isConversationStop(error) || options.outputPosition?.index() == null) throw error
            }
            conversationOperationCommitted = true
        }
        else if (conversationAccess === 'read-only' && conversationOwner) {
            try {
                requireScriptConversationOwner(conversationOwner)
            } catch (error) {
                if (isConversationStop(error) && options.outputPosition?.index() != null) return null
                throw error
            }
        }
        if (capturedDisplay && char.emotionImages?.length) {
            const { character: { chats, chatPage }, historyAccess } = captureContext.parserContext
            recordDisplayEmotions(char.chaId, chats?.[chatPage]?.id, chatID, source, pendingEmotions, options.rowPart, historyAccess?.length)
        }
        else if (pendingEmotions) for (const emotion of pendingEmotions) recordScriptEmotion(char.chaId, emotion)
        if (cacheKey !== undefined) cacheScript(cacheKey, conversationAccess === 'none' && !readsVariables ? result.data : null)
        return result
    }

    try {
    if (prepareHistory) await prepareFor([data,
        ...scripts.filter((script) => script.type === mode && script.flag?.includes('<cbs>')).map((script) => script.in),
    ].join('\n'))
    // Nested CBS can require different rows. Keep the initial projection for the rule patterns.
    const patternHistory = preparedHistory
    data = await parseScriptCbs(data, true)
    preparedHistory = patternHistory
    const hash = useResultCache
        ? generateScriptCacheKey(scripts, data, mode, chatID, cbsConditions, parseCbs)
        : undefined
    if(!useResultCache){
        for(const script of scripts){
            if(script.type === mode && script.flag?.includes('<cbs>')){
                parseCbs(script.in)
            }
        }
    }
    // The key holds what the text and the patterns read.
    readsVariables = false
    /** The same text at the same place again. Its emotions were recorded then. */
    let repeated = false
    if(hash !== undefined){
        const cached = getScriptCache(hash)
        repeated = cached !== undefined
        if(typeof cached === 'string') return finish({data: cached, emoChanged: false})
    }
    
    const dynamicAssets = captureContext?.dynamicAssets ?? db.dynamicAssets
    // Asset names can be matched without any rule, except in a chat opened without the Modify Display step.
    if(scripts.length === 0 && (displayRecovery || !dynamicAssets)) return finish({data, emoChanged}, hash)

    const parseReplacement = async (value: string) => {
        if (value !== data) data = await parseScriptCbs(value)
    }

    const executor = new RegexExecutor({
        multiPassCbs: true,
        skipPlainCbs: !prepareHistory,
        displayCbs: mode === 'editdisplay' && !prepareHistory ? {
            project: (keys) => recordChatVariableReads({ note() {}, markUntracked() {} }, () =>
                projectDisplayCbsContext(keys, (key) =>
                    captureContext ? captureContext.parserContext.chatVariables[key] ?? 'null'
                        : conversationAccess !== 'none' && operationChat && conversationOwner
                            ? getChatVarFromConversation(operationDatabase, conversationOwner.selectedCharacterId, operationChat, key)
                            : getChatVar(key),
                )),

            record: (keys) => { for (const key of keys) parseReads.note(key) },
        } : undefined,
        signal: options.signal, scope: options.regexScope, worker: options.regexWorker,
        onTimeout: noticeRegexTimeout, skipTimedOutRules: mode === 'editdisplay',
    })

    async function executeScript(entry:RegexExecutionPlanEntry){
        const script = entry.script
        
        if(script.in === ''){
            return
        }

        const outScript = entry.replacement
        const flag = entry.flags
        let pattern = entry.pattern
        if (entry.dynamicPattern) {
            // The key holds what the pattern reads.
            const read = readsVariables
            pattern = parseCbs(pattern)
            readsVariables = read
        }
        const key = regexRuleKey(entry)
        const regex = <K extends keyof RegexOperationResults>(kind: K, input = data, replacement?: string) =>
            executor.scriptOperation({ kind, input, pattern, flags: flag, replacement }, key)

            if(outScript.startsWith('@@') || entry.actions.length > 0){
                const before = data
                if(await regex('test')){
                    if(outScript.startsWith('@@emo ')){
                        const emoName = script.out.substring(6).trim()
                        if(char.type !== 'simple' && !repeated){
                            for(const emo of char.emotionImages){
                                if(emo[0] === emoName){
                                    const emos:[string, string,number] = [emo[0], emo[1], Date.now()]
                                    if (retryableRead || capturedDisplay) (pendingEmotions ??= []).push(emos)
                                    else recordScriptEmotion(char.chaId, emos)
                                    emoChanged = true
                                    break
                                }
                            }
                        }
                    }
                    else if((outScript.startsWith('@@inject') || entry.actions.includes('inject')) && chatID !== -1){
                        const text = data
                        const replaced = await regex('replace', text, '')
                        // A display hides the match even when the write fails. The other modes store or send
                        // their result, so a text that reaches no message stays in it.
                        if (mode === 'editdisplay') data = replaced
                        if (invocation) {
                            invocation.inject(chatID, text)
                        } else if (!captureContext) {
                            const selchar = operationDatabase.characters.find(
                                (candidate) => candidate.chaId === conversationOwner?.selectedCharacterId,
                            )
                            if (!selchar) throw new ConversationSessionInactiveError()
                            const chat = selchar.chats[selchar.chatPage]
                            const historyWindow = conversationOperation || windowCopy
                                ? null
                                : findActiveHistoryWindow(selchar.chaId, chat.id)
                            const shown = mode === 'editdisplay' ? getHistoryMessage(historyWindow?.chat ?? chat, chatID) : undefined
                            const admitted = !shown || admitDisplayEdit(selchar.chaId, chat.id, chatID, shown, text)
                            if (windowCopy) {
                                chat.message[toWindowIndex(chat, chatID)].data = text
                            }
                            else if (!historyWindow) {
                                if (admitted) chat.message[options.promptInjectIndex ?? chatID].data = text
                            }
                            else if (admitted && !writeHistoryWindowMessage(historyWindow, chatID, (message) => ({ ...message, data: text }))) {
                                throw new ConversationSessionInactiveError()
                            }
                        }
                        data = replaced
                    }
                    else if(
                        outScript.startsWith('@@move_top') || outScript.startsWith('@@move_bottom') ||
                        entry.actions.includes('move_top') || entry.actions.includes('move_bottom')
                    ){
                        const matchAll = await regex('matches')
                        data = await regex('replace', data, '')
                        for(const matched of matchAll){
                            if(matched){
                                const inData = matched[0]
                                let out = outScript.replace('@@move_top ', '').replace('@@move_bottom ', '')
                                    .replace(/(?<!\$)\$[0-9]+/g, (v)=>{
                                        const index = parseInt(v.substring(1))
                                        if(index < matched.length){
                                            return matched[index]
                                        }
                                        return v
                                    })
                                    .replace(/\$\&/g, inData)
                                    .replace(/(?<!\$)\$<([^>]+)>/g, (v) => {
                                        const groupName = parseInt(v.substring(2, v.length - 1))
                                        if(matched.groups && matched.groups[groupName]){
                                            return matched.groups[groupName]
                                        }
                                        return v
                                    })
                                if(outScript.startsWith('@@move_top') || entry.actions.includes('move_top')){
                                    data = out + '\n' +data
                                }
                                else{
                                    data = data + '\n' + out
                                }
                            }
                        }
                    }
                    else{
                        return parseReplacement(await regex('replace', data, outScript))
                    }
                }
                else{
                    if((outScript.startsWith('@@repeat_back') || entry.actions.includes('repeat_back'))  && chatID !== -1){
                        const v = outScript.split(' ', 2)[1]
                        const selchar = invocation?.character ?? (captureContext
                            ? operationDatabase.characters[captureContext.parserContext.selectedCharID]
                            : operationDatabase.characters.find(
                                (candidate) => candidate.chaId === conversationOwner?.selectedCharacterId,
                            ))
                        if (!selchar) throw new ConversationSessionInactiveError()
                        const chat = resolveHistoryWindowChat(selchar.chats[selchar.chatPage])
                        let lastChat = chat.fmIndex === -1 ? selchar.firstMessage : selchar.alternateGreetings[chat.fmIndex]
                        const historyChatID = toWindowIndex(chat, options.projectedChatID ?? chatID)
                        let pointer = historyChatID - 1
                        while(pointer >= 0){
                            if(chat.message[pointer].role === chat.message[historyChatID].role){
                                lastChat = chat.message[pointer].data
                                break
                            }
                            pointer--
                        }

                        const r = await regex('match', lastChat)
                        if(!r) return
                        if(!v){
                            data = data + r[0]
                        }
                        else if(r[0]){
                            switch(v){
                                case 'end':
                                    data = data + r[0]
                                    break
                                case 'start':
                                    data = r[0] + data
                                    break
                                case 'end_nl':
                                    data = data + "\n" + r[0]
                                    break
                                case 'start_nl':
                                    data = r[0] + "\n" + data
                                    break
                            }

                        }
                    }
                }
                if (data !== before) data = await parseScriptCbs(data)
            }
            else{
                return parseReplacement(await regex('replace', data, outScript))
            }
    }

    let result: RegexExecutionResult | undefined
    if ((options.regexWorker ?? isRegexWorkerAvailable()) && mode === 'editoutput'
        && !prepareHistory && canExecuteRegexPlanInWorker(plan, data)) {
        try {
            result = await tryExecuteNativeRegexBatch(plan, data, { signal: options.signal })
            options.signal?.throwIfAborted()
        } catch (error) {
            options.signal?.throwIfAborted()
            console.error(error)
        }
    }
    result ??= await executor.execute(plan, data, async (value, ruleInput) => {
        data = ruleInput
        try { await parseReplacement(value) }
        catch (error) {
            options.signal?.throwIfAborted()
            if (error instanceof CbsHistoryAccessError || error === historyPreparationError) throw error
            console.error(error)
        }
        return data
    }, async (entry, input) => {
        data = input
        try {
            if (prepareHistory && entry.dynamicPattern) await prepareFor(entry.pattern)
            await executeScript(entry)
        } catch (error) {
            options.signal?.throwIfAborted()
            if (error instanceof CbsHistoryAccessError || error === historyPreparationError) throw error
            if (error instanceof RegexRuleSkippedError) data = input
            else console.error(error)
        }
        return data
    })
    data = result.data
    for (const error of result.errors) console.error(error.error)

    const dynamicAssetsEditDisplay = captureContext?.dynamicAssetsEditDisplay ?? db.dynamicAssetsEditDisplay
    if(dynamicAssets && (char.type === 'simple' || char.type === 'character') && char.additionalAssets && char.additionalAssets.length > 0){
        if((!dynamicAssetsEditDisplay && mode === 'editdisplay')
            || mode === 'editinput' || mode === 'editprocess'){
            return finish({data, emoChanged}, hash)
        }
        const assetNames = char.additionalAssets.map((v) => v[0])

        const moduleAssets = captureContext?.moduleAssets ?? getModuleAssets()
        if(moduleAssets.length > 0){
            for(const asset of moduleAssets){
                assetNames.push(asset[0])
            }
        }

        const processer = new HypaProcesser()
        // Embed the asset names only when a tag needs a new match, so text without one never touches the embedding model.
        let assetsEmbedded = false
        const matches = data.matchAll(assetRegex)

        for(const match of matches){
            const type = match[1]
            const assetName = match[2]
            const cacheKey = char.chaId + '::' + assetName
            if(type !== 'emotion' && type !== 'source'){
                if(bestMatchCache.has(cacheKey)){
                    data = data.replaceAll(match[0], `{{${type}::${bestMatchCache.get(cacheKey)}}}`)
                }
                else if(!assetNames.includes(assetName)){
                    if(!assetsEmbedded){
                        await processer.addText(assetNames)
                        options.signal?.throwIfAborted()
                        assetsEmbedded = true
                    }
                    const searched = await processer.similaritySearch(assetName)
                    options.signal?.throwIfAborted()
                    const bestMatch = searched[0]
                    if(bestMatch){
                        data = data.replaceAll(match[0], `{{${type}::${bestMatch}}}`)
                        bestMatchCache.set(cacheKey, bestMatch)
                    }
                }
            }
        }
    }

    return finish({data, emoChanged}, hash)
    } catch (error) {
        try {
            if (!options.signal?.aborted && windowCopy) {
                if (!windowCopy.commit()) throw new ConversationSessionInactiveError()
                windowCopy = null
            }
            if (
                !options.signal?.aborted &&
                ownsConversationOperation &&
                conversationOperation?.hasPendingMutations()
            ) {
                conversationOperation.commit(peekActiveConversationSession(), {
                    origin: mode === 'editdisplay' ? 'display' : undefined,
                })
                conversationOperationCommitted = true
            }
        } catch (cleanupError) {
            console.error(cleanupError)
        }
        throw error
    } finally {
        if (ownsConversationOperation && conversationOperation && !conversationOperationCommitted) {
            conversationOperation.release()
        }
        readPin?.release()
    }
}

/** What the rows up to `last` showed, while the same chat is open and its pictures are not cleared. */
let recordedDisplays: { pictures: object, conversation: string | undefined, rows: ReturnType<typeof createScriptCache>, last: number } | null = null

/**
 * Records the emotions of a display that can run again for the same text, once until its row shows another text.
 * Then the parts of the row are new too. `end` is the number of messages, and a row at or past it is new when it comes back.
 */
function recordDisplayEmotions(
    characterId: string, conversation: string | undefined, index: number, text: string, emotions: [string, string, number][] = [], part = false, end?: number,
) {
    const pictures = get(CharEmotion)
    if (recordedDisplays?.pictures !== pictures || recordedDisplays.conversation !== conversation) {
        recordedDisplays = { pictures, conversation, rows: createScriptCache(), last: index }
    }
    const { rows } = recordedDisplays
    for (; end !== undefined && recordedDisplays.last >= end; recordedDisplays.last--) rows.delete(String(recordedDisplays.last))
    const shown = JSON.stringify([text, emotions.map(([name]) => name)]) + '\n'
    // The line of the row, empty until it is shown, and a line for each part.
    const known = rows.get(String(index)) ?? '\n'
    if (part ? emotions.length === 0 || known.includes('\n' + shown) : known.startsWith(shown)) return
    const first = known.startsWith('\n')
    rows.set(String(index), part ? known + shown : first ? shown + known.slice(1) : shown)
    recordedDisplays.last = Math.max(recordedDisplays.last, index)
    for (const emotion of emotions) recordScriptEmotion(characterId, emotion)
}

function recordScriptEmotion(characterId: string, emotion: [string, string, number]) {
    // After the picture of another chat, the rows of the recorded one are new again.
    if (recordedDisplays?.conversation !== getCurrentChat()?.id) recordedDisplays = null
    const emotions = get(CharEmotion)
    const history = emotions[characterId] ??= []
    if (history.length > 4) history.shift()
    history.push(emotion)
    CharEmotion.set(emotions)
}


const rgx = /(?:{{|<)(.+?)(?:}}|>)/gm
export const risuChatParser = risuChatParserOrg
