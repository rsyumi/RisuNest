// @vitest-environment node

import '../storage/tests/selectedConversationEvictionNodeDom.setup'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { pluginV2 } from '../plugins/plugins.svelte'
import { DBState, selectedCharID } from '../stores.svelte'
import type { character, Chat, Database, Message } from '../storage/database.svelte'
import { IndexedDbPersistentDataStore } from '../storage/indexedDbPersistentDataStore'
import {
    capturePersistentRoot,
    createPersistentDataRuntime,
    publishPersistentConversationReplacementToWorkingSet,
} from '../storage/persistentDataRuntime'
import { encodeWithTokenizer } from '../tokenizer'
import { prepareHypaV3RatioEstimate, type OverheadKey } from './promptOverhead'

const current = vi.hoisted(() => ({ runtime: null as unknown as ReturnType<typeof createPersistentDataRuntime> }))

vi.mock('../storage/persistentDataRuntime.svelte', async (importOriginal) => ({
    ...await importOriginal<typeof import('../storage/persistentDataRuntime.svelte')>(),
    getPersistentDataRuntime: () => current.runtime,
}))
// The real one downloads its vocabulary.
vi.mock('../tokenizer/gemmaTokenizer', () => ({
    encodeGemma: async (text: string) => [...text].map((letter) => letter.codePointAt(0)!),
}) as unknown as typeof import('../tokenizer/gemmaTokenizer'))

const message = (data: string, extra: Partial<Message> = {}): Message => ({ role: 'user', data, ...extra })

function seedDatabase(messages: Message[], settings: Partial<Database> = {}): Database {
    const owner = {
        type: 'character', chaId: 'character-a', name: 'Ari', image: '', firstMessage: 'Greeting text',
        alternateGreetings: [], desc: 'Description text', personality: '', scenario: '', notes: '', bias: [],
        emotionImages: [], globalLore: [], chatFolders: [], viewScreen: 'none', chatPage: 0,
        chats: [{ id: 'chat-a', name: 'Chat', note: '', localLore: [], fmIndex: -1, message: messages }],
    } as unknown as character
    return {
        username: 'Synthetic user', characters: [owner], botPresets: [], botPresetsId: 0, plugins: [], modules: [],
        enabledModules: [], globalChatVariables: {}, templateDefaultVariables: '', personas: [],
        aiModel: 'reverse_proxy', customTokenizer: 'o200k_base', currentPluginProvider: '', maxContext: 1000, maxResponse: 100,
        mainPrompt: 'Applied main', globalNote: 'Applied note', jailbreak: 'Applied jailbreak',
        promptTemplate: [{ type: 'description' }, { type: 'chat', rangeStart: 0, rangeEnd: 'end' }],
        promptSettings: {}, loreBookToken: 500, hypaV3PresetId: 0, hypaV3Presets: [{ settings: { queryChatCount: 0 } }],
        ...settings,
    } as unknown as Database
}

function use(messages: Message[] = [], settings?: Partial<Database>) {
    DBState.db = seedDatabase(messages, settings)
    selectedCharID.set(0)
    return DBState.db
}

/** The tokens of the messages with these texts: 3 for each message and the text itself. */
async function tokens(...texts: string[]) {
    const counts = await Promise.all(texts.map(async (text) => (await encodeWithTokenizer(text, 'o200k_base')).length + 3))
    return counts.reduce((sum, count) => sum + count, 0)
}

async function estimate(db: Database = DBState.db, signal = new AbortController().signal) {
    const { items, total, maxMemoryRatio } = await prepareHypaV3RatioEstimate(db, db.characters[0])(signal)
    return { ...Object.fromEntries(items.map((item) => [item.key, item.tokens])) as Record<OverheadKey, number>, total, maxMemoryRatio }
}

const recentChatCount = (count: number) =>
    ({ hypaV3Presets: [{ settings: { queryChatCount: count } }] }) as unknown as Partial<Database>

beforeEach(() => {
    selectedCharID.set(-1)
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe('the parts of the prompt', () => {
    it('counts the preset it is given, not the applied one', async () => {
        const db = use()
        db.characters[0].replaceGlobalNote = 'Own note, {{original}}'
        const edited = {
            ...db,
            templateDefaultVariables: 'tone=quiet and slow',
            jailbreakToggle: false,
            chainOfThought: true,
            maxContext: 2000,
            promptTemplate: [
                { type: 'plain', type2: 'main', role: 'system', text: 'Main {{getvar::tone}}' },
                { type: 'plain', type2: 'globalNote', role: 'system', text: 'preset note' },
                { type: 'jailbreak', type2: 'normal', role: 'system', text: 'Switched off' },
                { type: 'chatML', text: '<|im_start|>system\nFrom ChatML<|im_end|>' },
                { type: 'description', innerFormat: '[{{slot}}]' },
                { type: 'authornote', innerFormat: 'Note: {{slot}}', defaultText: 'Default author note' },
                { type: 'postEverything' },
                { type: 'chat', rangeStart: 0, rangeEnd: 'end' },
                { type: 'postEverything' },
            ],
            promptSettings: { postEndInnerFormat: 'End', customChainOfThought: true },
        } as unknown as Database

        const result = await estimate(edited)

        expect(result).toMatchObject({
            promptTemplate: await tokens('Main quiet and slow', 'Own note, preset note', 'From ChatML'),
            description: await tokens('[Description text]'),
            authorNote: await tokens('Note: Default author note'),
            postExtras: await tokens('End', 'End'),
            persona: 0, lorebook: 0, exampleMessages: 0, recentChats: 0, slack: 50,
        })
        expect(result.total).toBe(result.promptTemplate + result.description + result.authorNote + result.postExtras + 50)
        expect(result.maxMemoryRatio).toBeCloseTo((2000 - result.total) / 2000)
    })

    it('counts the legacy prompts without a template and the lorebook up to its budget', async () => {
        const db = use([], { promptTemplate: undefined, jailbreakToggle: true, maxContext: 10 })
        const owner = db.characters[0]
        owner.globalLore = [{ content: '@@depth 0\nFirst entry' }, { content: 'Second entry' }] as character['globalLore']

        const all = await estimate()
        expect(all.promptTemplate).toBe(await tokens('Applied main', 'Applied jailbreak', 'Applied note'))
        expect(all.lorebook).toBe(await tokens('First entry', 'Second entry'))
        expect(all.maxMemoryRatio).toBe(0)

        owner.loreSettings = { tokenBudget: 7 } as character['loreSettings']
        expect((await estimate()).lorebook).toBe(7)
    })

    it('leaves the chat variables alone', async () => {
        const db = use([message('{{addvar::count::1}}')], recentChatCount(1))
        const chat = db.characters[0].chats[0]
        chat.scriptstate = { $mood: 'low', $count: '1' }
        db.characters[0].desc = '{{setvar::mood::high}}{{setdefaultvar::new::1}}Mood {{getvar::mood}}'

        expect((await estimate()).description).toBe(await tokens('{{setvar::mood::high}}{{setdefaultvar::new::1}}Mood low'))
        expect({ ...chat.scriptstate }).toEqual({ $mood: 'low', $count: '1' })
    })
})

describe('counting tokens', () => {
    it('sends no text to Google and runs no plugin code', async () => {
        const requested = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ totalTokens: 9999 }))
        const db = use([], { googleClaudeTokenizing: true, aiModel: 'gemini-2.5-pro' })
        expect((await estimate()).description).toBe('Description text'.length + 3)
        expect(requested).not.toHaveBeenCalled()

        const counted = vi.fn(async () => [0])
        pluginV2.providerOptions.set('Synthetic provider', { tokenizer: 'custom', tokenizerFunc: counted })
        onTestFinished(() => { pluginV2.providerOptions.delete('Synthetic provider') })
        db.aiModel = 'custom'
        db.currentPluginProvider = 'Synthetic provider'
        expect((await estimate()).description).toBe(await tokens('Description text'))
        expect(counted).not.toHaveBeenCalled()

        // The tokenizer of this model comes with the model itself.
        db.aiModel = 'hf:::synthetic/model'
        expect((await estimate()).description).toBe(await tokens('Description text'))
        expect(requested).not.toHaveBeenCalled()
    })

    it('stops when it is aborted', async () => {
        const db = use()
        db.characters[0].globalLore = ['One', 'Two'].map((content) => ({ content })) as character['globalLore']
        const controller = new AbortController()
        const running = estimate(db, controller.signal)
        controller.abort()
        await expect(running).rejects.toMatchObject({ name: 'AbortError' })
    })
})

describe('the recent chats', () => {
    it.each([
        { name: 'skips disabled messages', count: 2,
            messages: [message('One'), message('A longer message that is disabled', { disabled: true }), message('Three')],
            texts: ['One', 'Three'], missing: 0 },
        { name: 'adds the start and the greeting and reserves a response for each missing message', count: 5,
            messages: [message('One')], texts: ['[Start a new chat]', 'Greeting text', 'One'], missing: 2 },
        { name: 'starts after the message that disables everything before it', count: 3,
            messages: [message('One'), message('A longer message that is disabled', { disabled: 'allBefore' }), message('Three')],
            texts: ['[Start a new chat]', 'Three'], missing: 1 },
        { name: 'drops thoughts and inlay images', count: 1,
            messages: [message('<Thoughts>Hidden</Thoughts>\n\nShown{{inlay::synthetic}}', { role: 'char' })],
            texts: ['Shown'], missing: 0 },
    ])('$name', async ({ count, messages, texts, missing }) => {
        use(messages, recentChatCount(count))
        expect((await estimate()).recentChats).toBe(await tokens(...texts) + missing * 100)
    })

    it('puts each message in the name format when the preset sends names', async () => {
        use([message('One', { saying: 'character-a', role: 'char' })], {
            ...recentChatCount(2), promptSettings: { sendName: true } as Database['promptSettings'], messageNameTemplate: '{{char}} says {{slot}}',
        })
        expect((await estimate()).recentChats).toBe(await tokens('Ari: Greeting text', 'Ari says One'))
    })
})

describe('a long conversation that is not loaded completely', () => {
    const stored = () => Array.from({ length: 300 }, (_, index) => message(`Stored ${index}`, { chatId: `id-${index}` }))

    async function openWindowed(settings?: Partial<Database>) {
        const seed = seedDatabase(stored(), { ...recentChatCount(3), ...settings })
        const factory = new IDBFactory()
        const name = `prompt-overhead-${crypto.randomUUID()}`
        const connect = async () => {
            const store = new IndexedDbPersistentDataStore(name, factory, IDBKeyRange)
            await store.open()
            return store
        }
        const store = await connect()
        await store.replaceFromDatabase(structuredClone(seed))
        DBState.db = seed
        selectedCharID.set(0)
        const owner = () => DBState.db.characters[0]
        current.runtime = createPersistentDataRuntime({
            store,
            prepareDatabase: async (candidate) => candidate,
            state: {
                captureWorkingSetDatabase: () => DBState.db,
                captureRoot: () => capturePersistentRoot(DBState.db),
                captureSelectedCharacter: () => owner() ?? null,
                captureCharacter: (id) => DBState.db.characters.find((candidate) => candidate.chaId === id) ?? null,
                getSelectedCharacterId: () => owner()?.chaId,
                getSelectedConversationId: () => owner()?.chats[owner().chatPage]?.id,
                replaceDatabase: (next) => { DBState.db = next },
                publishCharacter: (next) => { DBState.db.characters[0] = next },
                publishConversation: (_characterId, conversation, next) => {
                    if (next) DBState.db.characters[0] = next
                    else owner().chats[owner().chatPage] = conversation
                },
                publishConversationReplacement: (result) => {
                    publishPersistentConversationReplacementToWorkingSet(DBState.db, result)
                },
                canUseWindowedSelectedConversation: () => true,
                isConversationOperationActive: () => false,
                conversationViewportRowBudget: 64,
            },
        })
        await current.runtime.initializeActiveWorkingSet(DBState.db)
        await vi.waitFor(() => expect(current.runtime.getSelectedConversationMode()).toBe('windowed'))
        return { connect, runtime: current.runtime }
    }

    it('counts the newest messages, with an edit that is not saved yet, and stays windowed', async () => {
        const { runtime } = await openWindowed()
        const { chats } = DBState.db.characters[0]
        const last = message('Stored 299', { chatId: 'id-299' })
        const controller = runtime.captureWindowedConversationMutationController(
            runtime.captureSelectedConversationTarget()!, { ...chats[0], message: [last] } as Chat, 299,
        )!
        expect(controller.applyAbsoluteRanges!([{ start: 299, before: [last], messages: [{ ...last, data: 'Edited but not saved' }] }])).toBe(true)

        const result = await estimate()

        expect(result.recentChats).toBe(await tokens('Stored 297', 'Stored 298', 'Edited but not saved'))
        expect(runtime.getSelectedConversationMode()).toBe('windowed')
        controller.release()
    })

    it('gives macros in the prompt the newest messages', async () => {
        await openWindowed()
        DBState.db.characters[0].desc = 'After {{lastmessage}}'
        expect((await estimate()).description).toBe(await tokens('After Stored 299'))
    })

    it('reads again when a save from elsewhere overtakes it', async () => {
        const { connect } = await openWindowed()
        const other = await connect()
        const { revision, value } = (await other.readConversation('character-a', 'chat-a'))!
        await other.commit({ expectedRevision: revision, conversations: [{
            type: 'replace-range', characterId: 'character-a', conversationId: 'chat-a', start: 299, deleteCount: 1,
            messages: [{ ...value.message[299], data: 'Received from elsewhere' }],
        }] })

        expect((await estimate()).recentChats).toBe(await tokens('Stored 297', 'Stored 298', 'Received from elsewhere'))
    })
})
