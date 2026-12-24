import { effectiveAuthorNote } from '../authorNotePresets'
import { CbsHistoryDependencies, createCbsHistoryAccess, type CbsHistoryAccess } from '../cbsHistoryAccess'
import { getModelInfo, LLMTokenizer } from '../model/modellist'
import { parseChatML } from '../parser/chatML'
import { risuChatParser } from '../parser/parser.svelte'
import { replaceThoughtBlocks } from '../parser/thoughts'
import { pluginV2 } from '../plugins/plugins.svelte'
import { ConversationRevisionChangedError } from '../projectedConversationWindowReader'
import type { character, Chat, Database, Message } from '../storage/database.svelte'
import { getPersistentDataRuntime } from '../storage/persistentDataRuntime.svelte'
import { RevisionConflictError } from '../storage/persistentDataStore'
import { withPersistentRevisionLease } from '../storage/persistentRecordIterator'
import { isMetadataOnlySelectedConversation } from '../storage/selectedConversationLifecycle'
import { encodeWithTokenizer, tokenize } from '../tokenizer'
import { yieldToMainThread } from '../ui/yieldToUi'
import { findCharacterbyId, getPersonaPrompt, getUserName, prebuiltAssetCommand } from '../util'
import { exampleMessage } from './exampleMessages'
import { selectHistoryWindow, type HistoryWindowReader } from './historyWindowSelection'
import { getModuleLorebooks } from './modules'
import type { PromptItem } from './prompt'

export type OverheadKey = 'promptTemplate' | 'description' | 'persona' | 'authorNote' | 'lorebook' | 'exampleMessages' | 'postExtras' | 'slack' | 'recentChats'

export interface OverheadItem {
    key: OverheadKey
    tokens: number
}

export interface HypaV3RatioEstimate {
    items: OverheadItem[]
    total: number
    maxMemoryRatio: number
}

type PromptText = { content: string, name?: string }

type Parse = (text: string | undefined, role?: string) => string

interface PromptSource {
    bucket: Exclude<OverheadKey, 'slack' | 'recentChats'>
    /** How many times the prompt holds the texts. */
    repeat?: number
    read(parse: Parse): PromptText[]
}

interface RecentHistory {
    /** The newest messages, with the disabled ones between them. */
    rows: readonly Message[]
    start: number
    totalMessages: number
    reset: boolean
}

const positionRegex = /{{position::(.+?)}}/g

const inlayRegex = /{{(inlay|inlayed|inlayeddata)::(.+?)}}/g

const assetPromptRegex = /\{\{asset_?prompt::(.+?)\}\}/gmsiu

const cotInstruction = `<instruction> - before respond everything, Think step by step as a ai assistant how would you respond inside <Thoughts> xml tag. this must be less than 5 paragraphs.</instruction>`

const defaultMessageNameTemplate = `<{{char}}'s Message>\n{{slot}}\n</{{char}}'s Message>`

const defaultUtilityTemplate: PromptItem[] = [
    { type: 'plain', text: '', role: 'system', type2: 'main' },
    { type: 'description' },
    { type: 'lorebook' },
    { type: 'chat', rangeStart: 0, rangeEnd: 'end' },
    { type: 'plain', text: '', role: 'system', type2: 'globalNote' },
    { type: 'postEverything' },
]

// Long prompts are counted in slices, so input stays responsive and an abort takes effect between them.
const COUNT_SLICE_MS = 12

const REVISION_ATTEMPTS = 3

/** Counts on this device: a request or plugin code per text would see every prompt the estimate reads. */
function createLocalTokenCounter(db: Database): (text: string) => Promise<number> {
    const settings = {
        aiModel: db.aiModel,
        customTokenizer: db.customTokenizer,
        currentPluginProvider: db.currentPluginProvider,
        useTokenizerCaching: db.useTokenizerCaching,
        googleClaudeTokenizing: false,
    } as Database
    const downloaded = getModelInfo(db.aiModel, db).tokenizer === LLMTokenizer.Local
    const pluginCode = db.aiModel === 'custom'
        && pluginV2.providerOptions?.get(db.currentPluginProvider)?.tokenizer === 'custom'
    return downloaded || pluginCode
        ? async (text) => (await encodeWithTokenizer(text, 'o200k_base')).length
        : (text) => tokenize(text, settings)
}

async function readRecentHistory(owner: character, chat: Chat, count: number, signal: AbortSignal): Promise<RecentHistory> {
    const select = async (reader: HistoryWindowReader): Promise<RecentHistory> => {
        const window = await selectHistoryWindow({
            reader,
            tokenBudget: 0,
            countTokens: async () => 0,
            minimumMessages: Math.max(count, 1),
            assertCurrent: () => signal.throwIfAborted(),
        })
        return { rows: window.messages, start: window.start, totalMessages: window.totalMessages, reset: window.endedAtAllBefore }
    }
    if (!isMetadataOnlySelectedConversation(chat)) {
        return select({
            totalMessages: chat.message.length,
            read: async (startIndex, limit) => chat.message.slice(startIndex, startIndex + limit),
        })
    }

    const runtime = getPersistentDataRuntime()
    const query = { characterId: owner.chaId, conversationId: chat.id! }
    for (let attempt = 1; ; attempt++) {
        const target = runtime.captureSelectedConversationTarget()
        const source = runtime.getActiveConversationViewportSource()
        if (target?.characterId !== query.characterId || target.conversationId !== query.conversationId || !source?.captureProjectedReader) {
            throw new Error('The selected conversation changed')
        }
        const { storeRevision, totalMessages } = source.snapshot()
        const acquired = runtime.store.acquireRevision(storeRevision)
        // The projection holds the edits that are not saved yet, so it is captured with the snapshot.
        const projected = source.captureProjectedReader({
            readConversationWindow: async (input) => (await acquired).readConversationWindow(input),
        })
        try {
            return await withPersistentRevisionLease(await acquired, () => select({
                totalMessages,
                async read(startIndex, limit) {
                    const page = await projected.readConversationWindow({ ...query, startIndex, limit })
                    if (page?.revision !== storeRevision || page.value.totalMessages !== totalMessages) {
                        throw new Error('Recent messages do not match the selected conversation')
                    }
                    return page.value.messages
                },
            }))
        } catch (error) {
            signal.throwIfAborted()
            const saved = error instanceof RevisionConflictError ? error.actualRevision
                : error instanceof ConversationRevisionChangedError ? storeRevision
                : null
            if (saved === null || attempt === REVISION_ATTEMPTS) throw error
            // Resolves once the save that overtook the read is part of the open conversation.
            await runtime.adoptObservedRevision(saved)
            signal.throwIfAborted()
        }
    }
}

/** Macros in the prompt see the rows read for the recent chats; older rows count as absent. */
function createRecentHistoryAccess({ rows, start, totalMessages }: RecentHistory): CbsHistoryAccess {
    const access = createCbsHistoryAccess({
        length: totalMessages,
        rows: new Map(rows.map((message, index) => [start + index, message])),
        dependencies: new CbsHistoryDependencies(),
    })
    return {
        ...access,
        row: access.peek,
        all: () => rows,
        previous(role, before, count) {
            const found: Message[] = []
            for (let index = Math.min(before - start, rows.length) - 1; index >= 0 && found.length < count; index--) {
                if (rows[index].role === role) found.push(rows[index])
            }
            return found
        },
    }
}

function longestAdditionalText(additionalText: string | undefined): string {
    if (!additionalText) return ''
    return additionalText
        .split('\n\n')
        .sort((a, b) => b.length - a.length)
        .slice(0, 3)
        .join('\n\n')
}

/** The fixed parts of the prompt. Their raw texts are read here and parsed when they are counted. */
function collectPromptSources(db: Database, chara: character, chat: Chat): PromptSource[] {
    const sources: PromptSource[] = []
    const add = (bucket: PromptSource['bucket'], read: (parse: Parse) => string, repeat?: number) => {
        sources.push({ bucket, repeat, read: (parse) => [{ content: read(parse) }] })
    }

    const { desc, personality, scenario, replaceGlobalNote, prebuiltAssetCommand: assetCommand } = chara
    const descriptionPrefix = db.promptPreprocess ? db.descriptionPrefix : ''
    const additionalText = longestAdditionalText(chara.additionalText)
    const description = (parse: Parse) => {
        let result = parse(descriptionPrefix + desc)
        if (additionalText) result += '\n\n' + parse(additionalText)
        if (personality) result += parse('\n\nDescription of {{char}}: ' + personality)
        if (scenario) result += parse('\n\nCircumstances and context of the dialogue: ' + scenario)
        return result
    }

    const persona = getPersonaPrompt()
    const authorNote = effectiveAuthorNote(db.authorNotePresets, chat)
        || db.promptTemplate?.find((card) => card.type === 'authornote')?.defaultText
        || ''

    for (const lore of [...(chara.globalLore ?? []), ...(chat.localLore ?? []), ...getModuleLorebooks(db)]) {
        const content = (lore.content ?? '')
            .split('\n')
            .filter((line) => line !== '' && !line.startsWith('@@'))
            .join('\n')
        if (content) add('lorebook', (parse) => parse(content))
    }

    if (chara.exampleMessage) {
        sources.push({ bucket: 'exampleMessages', read: () => exampleMessage(chara, getUserName()) })
    }

    const usingPromptTemplate = !!db.promptTemplate
    const promptSettings = db.promptSettings
    const template = chara.utilityBot && !(usingPromptTemplate && promptSettings?.utilOverride)
        ? defaultUtilityTemplate
        : db.promptTemplate
    // A template without the card gets one at its end.
    const postEverythingCount = Math.max(template?.filter((card) => card.type === 'postEverything').length ?? 0, 1)

    if (template) {
        for (const card of template) {
            const slotted = (bucket: PromptSource['bucket'], innerFormat: string | undefined, content: (parse: Parse) => string) =>
                add(bucket, (parse) => innerFormat ? parse(innerFormat).replace('{{slot}}', () => content(parse)) : content(parse))
            switch (card.type) {
                case 'persona':
                    if (persona) slotted('persona', card.innerFormat, (parse) => parse(persona))
                    break
                case 'description':
                    slotted('description', card.innerFormat, description)
                    break
                case 'authornote':
                    if (authorNote) slotted('authorNote', card.innerFormat, (parse) => parse(authorNote))
                    break
                case 'plain':
                case 'jailbreak':
                case 'cot': {
                    if (card.type === 'jailbreak' && !db.jailbreakToggle) break
                    if (card.type === 'cot' && !db.chainOfThought) break
                    const role = card.role
                    const text = card.text ?? ''
                    let content = text
                    if (card.type2 === 'globalNote') {
                        if (replaceGlobalNote) content = replaceGlobalNote.replaceAll('{{original}}', () => content)
                        if (assetCommand && !text.includes('{{//@customimageinstruction}}')) content += prebuiltAssetCommand
                    }
                    add('promptTemplate', (parse) => parse(content, role))
                    break
                }
                case 'chatML': {
                    const text = card.text ?? ''
                    sources.push({ bucket: 'promptTemplate', read: (parse) => parseChatML(parse(text)) ?? [] })
                    break
                }
            }
        }
        const postEnd = usingPromptTemplate && promptSettings?.postEndInnerFormat
        if (postEnd) add('postExtras', () => postEnd, postEverythingCount)
    } else {
        const main = (chara.systemPrompt?.replaceAll('{{original}}', () => db.mainPrompt) || db.mainPrompt)
            + (db.additionalPrompt && db.promptPreprocess ? '\n' + db.additionalPrompt : '')
        const globalNote = replaceGlobalNote?.replaceAll('{{original}}', () => db.globalNote) || db.globalNote
        const jailbreak = db.jailbreakToggle ? db.jailbreak : null
        add('promptTemplate', (parse) => parse(main))
        if (jailbreak !== null) add('promptTemplate', (parse) => parse(jailbreak))
        add('promptTemplate', (parse) => parse(globalNote))
        add('description', description)
        if (persona) add('persona', (parse) => parse(persona))
        if (authorNote) add('authorNote', (parse) => parse(authorNote))
    }

    if (db.chainOfThought && !(usingPromptTemplate && promptSettings?.customChainOfThought)) {
        add('postExtras', () => cotInstruction, postEverythingCount)
    }
    if (chara.inlayViewScreen && chara.viewScreen === 'emotion') {
        const instructions = (chara.newGenData?.emotionInstructions ?? '')
            .replaceAll('{{slot}}', chara.emotionImages.map((image) => image[0]).join(', '))
        add('postExtras', () => instructions, postEverythingCount)
    }
    if (chara.inlayViewScreen && chara.viewScreen === 'imggen') {
        const instructions = chara.newGenData?.instructions ?? ''
        add('postExtras', () => instructions, postEverythingCount)
    }
    return sources
}

/** The newest `count` entries of the history a request holds, which HypaV3 never summarizes. */
function collectRecentChats(db: Database, chara: character, chat: Chat, history: RecentHistory, count: number, parse: Parse): string[] {
    if (count === 0) return []
    const sendName = !!db.promptTemplate && !!db.promptSettings?.sendName
    const entries: string[] = []
    if (!db.aiModel.startsWith('novelai') && !db.promptSettings?.trimStartNewChat) {
        entries.push('[Start a new chat]')
    }
    if (!history.reset) {
        const greeting = parse(chat.fmIndex === -1 ? chara.firstMessage : chara.alternateGreetings[chat.fmIndex!])
        entries.push(sendName ? `${chara.name}: ${greeting}` : greeting)
    }
    for (const message of history.rows.filter((row) => !row.disabled).slice(-count)) {
        let content = parse(message.data, message.role).replace(inlayRegex, '')
        if (sendName) {
            const form = risuChatParser(db.messageNameTemplate || defaultMessageNameTemplate, {
                chara: findCharacterbyId(message.saying!).name, db,
            })
            content = form.replace('{{slot}}', () => content)
        }
        entries.push(replaceThoughtBlocks(content, () => '', { stripTrailingNewlines: true }).replace(assetPromptRegex, ''))
    }
    return entries.slice(-count)
}

/**
 * Reads the settings and texts of the estimate for one character and its open chat, and returns
 * the function that counts them. `db` is the database whose preset the estimate is for.
 */
export function prepareHypaV3RatioEstimate(
    db: Database,
    chara: character,
): (signal: AbortSignal) => Promise<HypaV3RatioEstimate> {
    const chat = chara.chats[chara.chatPage]
    const sources = collectPromptSources(db, chara, chat)
    const { maxContext, maxResponse } = db
    const loreBudget = chara.loreSettings?.tokenBudget ?? db.loreBookToken
    const recentChatCount = Math.max(0, Math.floor(db.hypaV3Presets[db.hypaV3PresetId].settings.queryChatCount)) || 0
    const countText = createLocalTokenCounter(db)
    const countsNames = !db.aiModel.startsWith('gpt')
    const messageTokens = countsNames ? 3 : 5

    return async (signal) => {
        const counts: Record<OverheadKey, number> = {
            promptTemplate: 0,
            description: 0,
            persona: 0,
            authorNote: 0,
            lorebook: 0,
            exampleMessages: 0,
            postExtras: 0,
            slack: 50,
            recentChats: 0,
        }
        let sliceStart = performance.now()
        const count = async ({ content, name }: PromptText): Promise<number> => {
            const tokens = await countText(content) + messageTokens
                + (name && countsNames ? await countText(name) + 1 : 0)
            if (performance.now() - sliceStart > COUNT_SLICE_MS) {
                await yieldToMainThread()
                sliceStart = performance.now()
            }
            signal.throwIfAborted()
            return tokens
        }

        const history = await readRecentHistory(chara, chat, recentChatCount, signal)
        const historyAccess = isMetadataOnlySelectedConversation(chat) ? createRecentHistoryAccess(history) : undefined
        // Without `runVar` the parser writes no chat variables.
        const parse: Parse = (text, role) =>
            risuChatParser((text ?? '').replace(positionRegex, ''), { chara, db, role, historyAccess })

        for (const { bucket, read, repeat = 1 } of sources) {
            if (bucket === 'lorebook' && counts.lorebook >= loreBudget) continue
            for (const text of read(parse)) counts[bucket] += await count(text) * repeat
        }
        counts.lorebook = Math.min(counts.lorebook, loreBudget)

        const recentChats = collectRecentChats(db, chara, chat, history, recentChatCount, parse)
        for (const content of recentChats) counts.recentChats += await count({ content })
        // Messages the chat does not hold yet can each be as long as a response.
        counts.recentChats += (recentChatCount - recentChats.length) * maxResponse

        const items = (Object.entries(counts) as [OverheadKey, number][]).map(([key, tokens]) => ({ key, tokens }))
        const total = items.reduce((sum, item) => sum + item.tokens, 0)
        return { items, total, maxMemoryRatio: maxContext > 0 ? Math.max((maxContext - total) / maxContext, 0) : 0 }
    }
}
