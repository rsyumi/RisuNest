import { describe, expect, it, vi } from 'vitest'
import type { botPreset, Chat, Database } from './database.svelte'
import type {
    CharacterDetail,
    CharacterSummary,
    ContentChangeKey,
    ConversationSummary,
    PersistentRevisionReader,
    PersistentRoot,
    RootChangeSelector,
} from './persistentDataStore'
import { createLeaseStub } from './persistentDataStore.testSupport'
import { projectRootSelection } from './storeSelectors'
import {
    applyTargetedWorkingSetInvalidation,
    TARGETED_INVALIDATION_KEY_LIMIT,
    type TargetedWorkingSetInvalidationOptions,
} from './targetedWorkingSetInvalidation'
import { getCatalogPresetMetadata, isCatalogPresetLoaded, placeCatalogPresetBody, projectPinnedScalableWorkingSet } from './workingSetCatalog'

vi.mock('./database.svelte', () => ({
    getDatabase: () => {
        throw new Error('No global database in targeted invalidation tests')
    },
    presetTemplate: {},
}))
vi.mock('../globalApi.svelte', () => ({ forageStorage: {} }))
vi.mock('src/ts/platform', async () => (await import('src/ts/platform.testSupport')).platformModule({ runtime: 'web', os: 'windows' }))

interface ModelMessage {
    role: string
    data: string
    chatId: string
}

interface ModelConversation {
    id: string
    name: string
    configuredIndex: number
    recentAt: number
    messages: ModelMessage[]
}

interface ModelCharacter {
    id: string
    configuredIndex: number
    detail: Record<string, unknown>
    conversations: ModelConversation[]
    archived?: { archivedAt: number; conversationCount: number; messageCount: number }
}

interface Model {
    revision: number
    root: Record<string, unknown>
    presets: Array<{ id?: string; name: string; image?: string; body: string }>
    characters: ModelCharacter[]
}

function clone<T>(value: T): T {
    return structuredClone(value)
}

function characterOf(model: Model, id: string): ModelCharacter | undefined {
    return model.characters.find((candidate) => candidate.id === id)
}

function summaryOf(character: ModelCharacter): CharacterSummary {
    const detail = character.detail
    return {
        id: character.id,
        name: detail.name as string,
        image: detail.image as string | undefined,
        configuredIndex: character.configuredIndex,
        recentAt: (detail.lastInteraction as number | undefined) ?? 0,
        trashed: detail.trashTime !== undefined,
        conversationCount:
            character.archived?.conversationCount ?? character.conversations.length,
        type: detail.type as CharacterSummary['type'],
        creatorNotes: (detail.creatorNotes as string | undefined) ?? '',
        trashTime: detail.trashTime as number | undefined,
        ...(character.archived === undefined ? {} : { archived: clone(character.archived) }),
    }
}

function conversationSummaryOf(
    characterId: string,
    conversation: ModelConversation,
): ConversationSummary {
    return {
        id: conversation.id,
        characterId,
        name: conversation.name,
        configuredIndex: conversation.configuredIndex,
        recentAt: conversation.recentAt,
        messageCount: conversation.messages.length,
    }
}

function pageOf<T>(
    items: T[],
    input: { limit: number; cursor?: string },
    revision: number,
): { revision: number; items: T[]; nextCursor?: string } {
    const offset = input.cursor === undefined ? 0 : Number(input.cursor)
    const slice = items.slice(offset, offset + input.limit)
    const consumed = offset + slice.length
    return {
        revision,
        items: slice,
        ...(consumed < items.length ? { nextCursor: String(consumed) } : {}),
    }
}

/// Mirrors what the native store hands a pinned reader, including the explicit
/// failure an archived character's detail read produces.
function createReader(model: Model): PersistentRevisionReader {
    const revision = model.revision
    return createLeaseStub({
        revision,
        readRoot: async () => ({ revision, value: clone(model.root) as PersistentRoot }),
        readRootSelection: async (selection) => projectRootSelection(clone(model.root) as PersistentRoot, revision, selection),
        queryPresets: async () => ({
            revision,
            items: model.presets.map((preset, configuredIndex) => ({
                id: preset.id ?? String(configuredIndex),
                configuredIndex,
                name: preset.name,
                ...(preset.image === undefined ? {} : { image: preset.image }),
            })),
        }),
        readPreset: async (id: string) => {
            const preset = model.presets.find((value, configuredIndex) => (value.id ?? String(configuredIndex)) === id)
            return preset ? { revision, value: clone(preset) as unknown as botPreset } : null
        },
        queryCharacters: async (input) =>
            pageOf(
                model.characters
                    .filter((candidate) => candidate.detail.trashTime !== undefined === input.trash)
                    .slice()
                    .sort((left, right) => left.configuredIndex - right.configuredIndex)
                    .map(summaryOf),
                input,
                revision,
            ),
        readCharacterSummary: async (id: string) => {
            const character = characterOf(model, id)
            return character ? summaryOf(character) : null
        },
        readCharacter: async (id: string) => {
            const character = characterOf(model, id)
            if (!character) return null
            if (character.archived) throw new Error(`Character ${id} is archived`)
            return { revision, value: clone(character.detail) as CharacterDetail }
        },
        queryConversations: async (input) => {
            const character = characterOf(model, input.characterId)
            return pageOf(
                (character?.conversations ?? [])
                    .slice()
                    .sort((left, right) => left.configuredIndex - right.configuredIndex)
                    .map((conversation) =>
                        conversationSummaryOf(input.characterId, conversation)),
                input,
                revision,
            )
        },
        readConversation: async (characterId: string, conversationId: string) => {
            const conversation = characterOf(model, characterId)?.conversations.find(
                (candidate) => candidate.id === conversationId,
            )
            if (!conversation) return null
            return {
                revision,
                value: clone({
                    id: conversation.id,
                    name: conversation.name,
                    note: '',
                    localLore: [],
                    message: conversation.messages,
                    lastDate: conversation.recentAt,
                }) as Chat,
            }
        },
    })
}

/// Non-enumerable symbol payloads carry residency, configured position and the
/// conversation message count, so equality has to reach them.
function liftHiddenState(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(liftHiddenState)
    if (value === null || typeof value !== 'object') return value
    const lifted: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) lifted[key] = liftHiddenState(entry)
    for (const symbol of Object.getOwnPropertySymbols(value)) {
        lifted[`«${String(symbol.description)}»`] = liftHiddenState(
            (value as Record<symbol, unknown>)[symbol],
        )
    }
    return lifted
}

function newModel(): Model {
    return {
        revision: 1,
        root: {
            username: 'Tester',
            botPresetsId: 0,
            theme: 'light',
            modules: [{ id: 'module-one', assets: [] }],
            loreBook: [{ name: 'One' }, { name: 'Two' }, { name: 'Three' }],
            loreBookPage: 1,
            explicitGlobalChatVariables: { alpha: 'one' },
        },
        presets: [
            { name: 'First', body: 'first' },
            { name: 'Second', image: 'preset-image', body: 'second' },
        ],
        characters: [
            {
                id: 'char-a',
                configuredIndex: 0,
                detail: {
                    chaId: 'char-a',
                    name: 'Alpha',
                    type: 'character',
                    chatPage: 1,
                    lastInteraction: 10,
                    creatorNotes: 'alpha notes',
                },
                conversations: [
                    {
                        id: 'conv-a1',
                        name: 'A One',
                        configuredIndex: 0,
                        recentAt: 5,
                        messages: [{ role: 'user', data: 'hello', chatId: 'm1' }],
                    },
                    {
                        id: 'conv-a2',
                        name: 'A Two',
                        configuredIndex: 1,
                        recentAt: 9,
                        messages: [{ role: 'user', data: 'second', chatId: 'm2' }],
                    },
                ],
            },
            {
                id: 'char-b',
                configuredIndex: 1,
                detail: {
                    chaId: 'char-b',
                    name: 'Beta',
                    type: 'character',
                    chatPage: 0,
                    lastInteraction: 20,
                },
                conversations: [
                    {
                        id: 'conv-b1',
                        name: 'B One',
                        configuredIndex: 0,
                        recentAt: 20,
                        messages: [],
                    },
                ],
            },
            {
                id: 'char-t',
                configuredIndex: 2,
                detail: {
                    chaId: 'char-t',
                    name: 'Trashed',
                    type: 'character',
                    chatPage: 0,
                    trashTime: 1234,
                },
                conversations: [],
            },
        ],
    }
}

interface Step {
    name: string
    mutate(model: Model): ContentChangeKey[]
    /** The root changes the native store records with the step's root locator. */
    rootChanges?: RootChangeSelector[]
    /** The pass must give up and let the caller reproject. */
    expectFallback?: boolean
}

function characterKeys(character: ModelCharacter): ContentChangeKey[] {
    return [
        { kind: 'character', key1: character.id, key2: '' },
        ...character.conversations.map((conversation) => ({
            kind: 'conversation',
            key1: character.id,
            key2: conversation.id,
        })),
    ]
}

/// Each step declares exactly the locators the native triggers record for it.
const STEPS: Step[] = [
    {
        name: 'root setting change',
        mutate(model) {
            model.root.theme = 'dark'
            return [{ kind: 'root', key1: '', key2: '' }]
        },
        rootChanges: [['field', 'theme']],
    },
    {
        name: 'root module asset owner head',
        mutate(model) {
            model.root.modules = [{ id: 'module-one', assets: [['a', 'assets/a', 'bin']] }]
            return [
                { kind: 'owner', key1: 'root-module-assets', key2: 'module-one' },
                { kind: 'root', key1: '', key2: '' },
            ]
        },
        rootChanges: [['member', 'modules', 'module-one']],
    },
    {
        name: 'preset rename',
        mutate(model) {
            model.presets[0] = { ...model.presets[0], name: 'Renamed' }
            return [
                { kind: 'preset', key1: '0', key2: '' },
                { kind: 'preset', key1: '1', key2: '' },
            ]
        },
    },
    {
        name: 'active preset switch',
        mutate(model) {
            model.root.botPresetsId = 1
            return [{ kind: 'root', key1: '', key2: '' }]
        },
        rootChanges: [['field', 'botPresetsId']],
    },
    {
        name: 'character detail edit',
        mutate(model) {
            const character = characterOf(model, 'char-b')!
            character.detail = { ...character.detail, name: 'Beta Renamed', image: 'beta.png' }
            return [{ kind: 'character', key1: 'char-b', key2: '' }]
        },
    },
    {
        name: 'character additional asset owner head',
        mutate(model) {
            const character = characterOf(model, 'char-b')!
            character.detail = {
                ...character.detail,
                additionalAssets: [['extra', 'assets/extra', 'bin']],
            }
            return [
                { kind: 'character', key1: 'char-b', key2: '' },
                { kind: 'owner', key1: 'character-additional-assets', key2: 'char-b' },
            ]
        },
    },
    {
        name: 'character addition',
        mutate(model) {
            const added: ModelCharacter = {
                id: 'char-new',
                configuredIndex: 3,
                detail: {
                    chaId: 'char-new',
                    name: 'New',
                    type: 'character',
                    chatPage: 0,
                    lastInteraction: 40,
                },
                conversations: [
                    {
                        id: 'conv-n1',
                        name: 'N One',
                        configuredIndex: 0,
                        recentAt: 40,
                        messages: [],
                    },
                ],
            }
            model.characters.push(added)
            return characterKeys(added)
        },
    },
    {
        name: 'conversation addition',
        mutate(model) {
            const character = characterOf(model, 'char-a')!
            character.conversations.push({
                id: 'conv-a3',
                name: 'A Three',
                configuredIndex: 2,
                recentAt: 12,
                messages: [],
            })
            return [
                { kind: 'character', key1: 'char-a', key2: '' },
                { kind: 'conversation', key1: 'char-a', key2: 'conv-a3' },
            ]
        },
    },
    {
        name: 'message edit in the selected conversation',
        mutate(model) {
            const conversation = characterOf(model, 'char-a')!.conversations.find(
                (candidate) => candidate.id === 'conv-a2',
            )!
            conversation.messages.push({ role: 'char', data: 'reply', chatId: 'm3' })
            conversation.recentAt = 50
            return [
                { kind: 'character', key1: 'char-a', key2: '' },
                { kind: 'conversation', key1: 'char-a', key2: 'conv-a2' },
            ]
        },
    },
    {
        name: 'message edit reported without its character locator',
        mutate(model) {
            const conversation = characterOf(model, 'char-a')!.conversations.find(
                (candidate) => candidate.id === 'conv-a1',
            )!
            conversation.messages.push({ role: 'char', data: 'later', chatId: 'm4' })
            conversation.recentAt = 60
            return [{ kind: 'conversation', key1: 'char-a', key2: 'conv-a1' }]
        },
    },
    {
        name: 'conversation deletion',
        mutate(model) {
            const character = characterOf(model, 'char-a')!
            character.conversations = character.conversations.filter(
                (candidate) => candidate.id !== 'conv-a3',
            )
            return [
                { kind: 'character', key1: 'char-a', key2: '' },
                { kind: 'conversation', key1: 'char-a', key2: 'conv-a3' },
            ]
        },
    },
    {
        name: 'plugin values written by two owners under one key',
        mutate() {
            return [
                { kind: 'plugin', key1: 'alpha', key2: 'shared' },
                { kind: 'plugin', key1: 'beta', key2: 'shared' },
            ]
        },
    },
    {
        name: 'asset and inlay reference changes',
        mutate() {
            return [
                { kind: 'asset', key1: 'asset-one', key2: '' },
                { kind: 'inlay', key1: 'inlay-one', key2: '' },
            ]
        },
    },
    {
        name: 'character trashed',
        mutate(model) {
            const character = characterOf(model, 'char-new')!
            character.detail = { ...character.detail, trashTime: 999 }
            return [{ kind: 'character', key1: 'char-new', key2: '' }]
        },
    },
    {
        name: 'character reorder',
        mutate(model) {
            characterOf(model, 'char-a')!.configuredIndex = 1
            characterOf(model, 'char-b')!.configuredIndex = 0
            return [
                { kind: 'character', key1: 'char-a', key2: '' },
                { kind: 'character', key1: 'char-b', key2: '' },
            ]
        },
    },
    {
        name: 'character archived',
        mutate(model) {
            const character = characterOf(model, 'char-b')!
            const messageCount = character.conversations.reduce(
                (total, conversation) => total + conversation.messages.length,
                0,
            )
            const keys = characterKeys(character)
            character.archived = {
                archivedAt: 1_700_000_000_000,
                conversationCount: character.conversations.length,
                messageCount,
            }
            character.conversations = []
            character.detail = {
                chaId: character.id,
                name: character.detail.name,
                type: character.detail.type,
            }
            return keys
        },
    },
    {
        name: 'character unarchived',
        mutate(model) {
            const character = characterOf(model, 'char-b')!
            character.archived = undefined
            character.detail = {
                chaId: 'char-b',
                name: 'Beta Renamed',
                type: 'character',
                chatPage: 0,
                image: 'beta.png',
                lastInteraction: 20,
                additionalAssets: [['extra', 'assets/extra', 'bin']],
            }
            character.conversations = [
                {
                    id: 'conv-b1',
                    name: 'B One',
                    configuredIndex: 0,
                    recentAt: 20,
                    messages: [],
                },
            ]
            return characterKeys(character)
        },
    },
    {
        name: 'character deletion',
        mutate(model) {
            const character = characterOf(model, 'char-new')!
            model.characters = model.characters.filter(
                (candidate) => candidate.id !== 'char-new',
            )
            return characterKeys(character)
        },
    },
    {
        name: 'an unhandled locator kind',
        mutate(model) {
            model.root.theme = 'sepia'
            return [
                { kind: 'root', key1: '', key2: '' },
                { kind: 'cold', key1: 'anything', key2: '' },
            ]
        },
        expectFallback: true,
    },
    {
        name: 'a full replacement locator',
        mutate(model) {
            model.root.theme = 'contrast'
            return [{ kind: 'full', key1: '', key2: '' }]
        },
        expectFallback: true,
    },
    {
        name: 'lore book page turn',
        mutate(model) {
            model.root.loreBookPage = 2
            return [{ kind: 'root', key1: '', key2: '' }]
        },
        rootChanges: [['field', 'loreBookPage']],
    },
    {
        name: 'lore books shrink below the page',
        mutate(model) {
            model.root.loreBook = [{ name: 'One' }]
            return [{ kind: 'root', key1: '', key2: '' }]
        },
        rootChanges: [['field', 'loreBook']],
    },
    {
        name: 'module record edit',
        mutate(model) {
            model.root.modules = (model.root.modules as Record<string, unknown>[])
                .map((value) => value.id === 'module-one' ? { ...value, description: 'Edited' } : value)
            return [{ kind: 'root', key1: '', key2: '' }]
        },
        rootChanges: [['member', 'modules', 'module-one']],
    },
    {
        name: 'global variable edit',
        mutate(model) {
            model.root.explicitGlobalChatVariables = { alpha: 'two' }
            return [{ kind: 'root', key1: '', key2: '' }]
        },
        rootChanges: [['member', 'explicitGlobalChatVariables', 'alpha']],
    },
    {
        name: 'root change the window does not name',
        mutate(model) {
            model.root.username = 'Unnamed change'
            return [{ kind: 'root', key1: '', key2: '' }]
        },
    },
    {
        name: 'root kept as one value',
        mutate(model) {
            model.root.theme = 'whole'
            return [{ kind: 'root', key1: '', key2: '' }]
        },
        rootChanges: [['root']],
    },
    {
        name: 'root setting removal',
        mutate(model) {
            delete model.root.theme
            return [{ kind: 'root', key1: '', key2: '' }]
        },
        rootChanges: [['field', 'theme']],
    },
]

const ALTERNATE_ORDER = [
    0, 4, 21, 8, 2, 24, 6, 15, 26, 9, 1, 22, 12, 16, 3, 20, 7, 10, 25, 5, 13, 23, 11, 14, 17, 18, 19,
]

/// Models the root preparation: a value and a member it rewrites, and a default that reads another field.
async function prepareModelRoot(root: PersistentRoot): Promise<PersistentRoot> {
    const prepared = root as unknown as { theme?: unknown; modules?: unknown; loreBook?: unknown[]; loreBookPage?: number; botPresetsId?: unknown }
    prepared.botPresetsId ??= 0
    if (typeof prepared.theme === 'string') prepared.theme = prepared.theme.toUpperCase()
    if (Array.isArray(prepared.modules)) prepared.modules = prepared.modules.map((value) => ({ ...value, prepared: true }))
    prepared.loreBook ??= [{ name: 'Default' }]
    if (prepared.loreBookPage === undefined || prepared.loreBook.length < prepared.loreBookPage) prepared.loreBookPage = 0
    return root
}

interface Variant {
    name: string
    options(): Pick<
        TargetedWorkingSetInvalidationOptions,
        'selectedCharacterId' | 'selectedConversationId' | 'activeCharacterIds'
    >
}

const VARIANTS: Variant[] = [
    {
        name: 'an edited character selected',
        options: () => ({
            selectedCharacterId: 'char-a',
            selectedConversationId: 'conv-a2',
            activeCharacterIds: new Set<string>(),
        }),
    },
    {
        name: 'nothing selected',
        options: () => ({
            selectedCharacterId: null,
            selectedConversationId: null,
            activeCharacterIds: new Set<string>(),
        }),
    },
    {
        name: 'another character selected while one stays resident',
        options: () => ({
            selectedCharacterId: 'char-b',
            selectedConversationId: 'conv-b1',
            activeCharacterIds: new Set(['char-a']),
        }),
    },
]

async function runCatalogue(order: readonly number[], variant: Variant): Promise<void> {
    const model = newModel()
    const options = { ...variant.options(), prepareRoot: prepareModelRoot }
    let carried: Database = await projectPinnedScalableWorkingSet(createReader(model), options)
    for (const index of order) {
        const step = STEPS[index]
        const keys = step.mutate(model)
        model.revision += 1
        const full = await projectPinnedScalableWorkingSet(createReader(model), options)
        const targeted = await applyTargetedWorkingSetInvalidation(
            carried,
            keys,
            createReader(model),
            { ...options, deferredConversation: null, rootChanges: step.rootChanges },
        )
        if (step.expectFallback) {
            expect(targeted, `${variant.name}: ${step.name} must fall back`).toBeNull()
            carried = full
            continue
        }
        expect(targeted, `${variant.name}: ${step.name} must apply`).not.toBeNull()
        expect(
            liftHiddenState(targeted!.database),
            `${variant.name}: ${step.name}`,
        ).toEqual(liftHiddenState(full))
        carried = targeted!.database
    }
}

describe('targeted invalidation equals a full reprojection', () => {
    it('keeps an unchanged nested root object attached across an unrelated committed root edit', async () => {
        const model = newModel()
        model.root.modules = [{ id: 'module', name: 'Synthetic module', description: 'Before' }]
        const options = { selectedCharacterId: null, selectedConversationId: null, activeCharacterIds: new Set<string>() }
        const previous = await projectPinnedScalableWorkingSet(createReader(model), options)
        const retained = previous.modules
        model.root.theme = 'Changed'
        model.revision++
        const result = await applyTargetedWorkingSetInvalidation(previous,
            [{ kind: 'root', key1: '', key2: '' }], createReader(model), options)
        expect(result?.database.modules).toBe(retained)
        expect(result?.database.theme).toBe('Changed')
        retained[0].description = 'Edited by retained editor'
        expect(result?.database.modules[0].description).toBe('Edited by retained editor')
    })

    it('refreshes a nonresident changed ID without reading unchanged character or preset bodies, keeping one read meanwhile', async () => {
        const model = newModel()
        const options = {
            selectedCharacterId: 'char-a', selectedConversationId: 'conv-a2',
            activeCharacterIds: new Set<string>(),
        }
        const previous = await projectPinnedScalableWorkingSet(createReader(model), options)
        characterOf(model, 'char-b')!.detail.name = 'Updated summary'
        model.revision++
        const reader = createReader(model)
        const readSummary = reader.readCharacterSummary.bind(reader)
        // A preset a request applies has its body read while the characters are read.
        const applied = { id: '1', name: 'Second', mainPrompt: 'second' } as unknown as botPreset
        const summary = vi.spyOn(reader, 'readCharacterSummary').mockImplementation(async (id) => {
            placeCatalogPresetBody(previous.botPresets, 1, applied)
            return readSummary(id)
        })
        const body = vi.spyOn(reader, 'readCharacter')
        const conversations = vi.spyOn(reader, 'queryConversations')
        const messages = vi.spyOn(reader, 'readConversation')
        const root = vi.spyOn(reader, 'readRoot')
        const presets = vi.spyOn(reader, 'queryPresets')
        const preset = vi.spyOn(reader, 'readPreset')
        const result = await applyTargetedWorkingSetInvalidation(previous, [], reader, {
            ...options,
            changeSet: {
                root: false, presets: false, pluginStorage: false, wholeLibrary: false,
                characterIds: ['char-b'], conversations: [],
            },
        })

        expect(result!.database.characters.find((value) => value.chaId === 'char-b')?.name)
            .toBe('Updated summary')
        expect(result!.database.characters[0]).toBe(previous.characters[0])
        expect(summary.mock.calls).toEqual([['char-b']])
        for (const read of [body, conversations, messages, root, presets, preset]) {
            expect(read).not.toHaveBeenCalled()
        }
        expect(result!.database.botPresets[0]).toBe(previous.botPresets[0])
        expect(getCatalogPresetMetadata(result!.database.botPresets)?.catalogRevision).toBe(2)
        expect(getCatalogPresetMetadata(previous.botPresets)?.catalogRevision).toBe(1)
        // The reader names presets by their configured index.
        expect(isCatalogPresetLoaded(result!.database.botPresets, String(previous.botPresetsId))).toBe(true)
        expect(result!.database.botPresets[1]).toBe(applied)
        expect(isCatalogPresetLoaded(result!.database.botPresets, '1')).toBe(true)
    })

    it.each([['preset-b', 'B'], ['preset-elsewhere', 'C']])('keeps the selection the root names when a committed order moves the presets (%s)', async (selection, selected) => {
        const model = newModel()
        model.presets = ['A', 'B', 'C'].map((name) => ({ id: `preset-${name.toLowerCase()}`, name, body: name }))
        model.root.botPresetsId = selection
        const options = { selectedCharacterId: null, selectedConversationId: null, activeCharacterIds: new Set<string>() }
        const previous = await projectPinnedScalableWorkingSet(createReader(model), options)
        model.presets = [model.presets[2], model.presets[0], model.presets[1]]
        model.revision++
        // The native store records an order change as a change of every preset, not of the root.
        const keys = model.presets.map((preset) => ({ kind: 'preset' as const, key1: preset.id!, key2: '' }))
        const reader = createReader(model)
        const root = vi.spyOn(reader, 'readRoot')
        const selections = vi.spyOn(reader, 'readRootSelection')
        const result = await applyTargetedWorkingSetInvalidation(previous, keys, reader, options)
        const full = await projectPinnedScalableWorkingSet(createReader(model), options)
        expect(full.botPresets[full.botPresetsId]).toMatchObject({ name: selected, body: selected })
        expect(liftHiddenState(result!.database)).toEqual(liftHiddenState(full))
        // Of the root, a preset change reads only the selection.
        expect(root).not.toHaveBeenCalled()
        expect(selections.mock.calls).toEqual([[{ fields: ['botPresetsId'], orders: [], members: {} }]])
    })

    describe('a root change reads the root parts the window names', () => {
        const options = { selectedCharacterId: null, selectedConversationId: null, activeCharacterIds: new Set<string>() }
        const rootKey: ContentChangeKey = { kind: 'root', key1: '', key2: '' }
        const none = { fields: [], orders: [], members: {} }
        async function apply(keys: ContentChangeKey[], rootChanges: RootChangeSelector[] | undefined, edit: (root: Record<string, unknown>) => void = () => {}) {
            const model = newModel()
            model.root.personas = [{ id: 'persona-one', name: 'One' }]
            const previous = await projectPinnedScalableWorkingSet(createReader(model), options)
            edit(model.root)
            model.revision++
            const reader = createReader(model)
            const root = vi.spyOn(reader, 'readRoot')
            const selections = vi.spyOn(reader, 'readRootSelection')
            const result = await applyTargetedWorkingSetInvalidation(previous, keys, reader, { ...options, rootChanges })
            return { model, result, root, selections }
        }

        it.each<[string, ContentChangeKey[], RootChangeSelector[] | undefined, object]>([
            ['a field', [rootKey], [['field', 'theme']], { ...none, fields: ['theme'] }],
            ['a member', [rootKey], [['member', 'modules', 'module-one']], { ...none, members: { modules: ['module-one'] } }],
            ['a module list change and the module it names', [rootKey], [['field', 'modules'], ['member', 'modules', 'module-one']],
                { ...none, orders: ['modules'], members: { modules: ['module-one'] } }],
            ['a field whose default reads another field, with that field', [rootKey], [['field', 'loreBook']], { ...none, fields: ['loreBook', 'loreBookPage'] }],
            ['a field whose default reads a collection, with that collection\'s order', [rootKey], [['field', 'username']],
                { fields: ['username', 'userIcon', 'userNote', 'formatversion', 'customBackground', 'loreBookToken', 'selectedPersona'], orders: ['personas'], members: {} }],
            ['the module a root asset owner names', [{ kind: 'owner', key1: 'root-module-assets', key2: 'module-one' }], undefined,
                { ...none, members: { modules: ['module-one'] } }],
            ['the persona an embedded module asset owner names', [{ kind: 'owner', key1: 'persona-embedded-module-assets', key2: '["persona-one","module-x"]' }], undefined,
                { ...none, members: { personas: ['persona-one'] } }],
        ])('%s', async (_name, keys, rootChanges, selection) => {
            const large = 'x'.repeat(64 * 1024)
            const { result, root, selections } = await apply(keys, rootChanges, (value) => {
                value.theme = 'dark'
                value.modules = [{ id: 'module-one', assets: [['a', 'assets/a', 'bin']] }]
                value.customCSS = large
                value.personas = [...value.personas as unknown[], { id: 'persona-two', note: large }]
            })
            expect(root).not.toHaveBeenCalled()
            expect(selections.mock.calls).toEqual([[selection]])
            const read = await Promise.all(selections.mock.results.map((call) => call.value))
            expect(JSON.stringify(read).length).toBeLessThan(large.length)
            expect(result).not.toBeNull()
        })

        it.each<[string, RootChangeSelector[] | undefined]>([
            ['names no root change', undefined],
            ['names none', []],
            ['keeps the root as one value', [['root']]],
            ['changes the account', [['field', 'account']]],
            ['names a member of a field without members', [['member', 'theme', 'dark']]],
        ])('and the whole root when the window %s', async (_name, rootChanges) => {
            const { model, result, root, selections } = await apply([rootKey], rootChanges, (value) => { value.username = 'Changed' })
            expect(root).toHaveBeenCalledOnce()
            expect(selections).not.toHaveBeenCalled()
            expect(result!.database.username).toBe(model.root.username)
        })

        describe.each(['explicitGlobalChatVariables', 'protectedPresetValues'] as const)('%s', (field) => {
            const order = { ...none, orders: [field] }
            const named = { ...order, members: { [field]: ['added'] } }
            it.each<[string, string[], string | null, object[]]>([
                ['adds a named key', ['first', 'added', 'large'], 'added', [named]],
                ['adds an unnamed key', ['first', '__proto__', 'large'], null, [order, { ...none, members: { [field]: ['__proto__'] } }]],
                ['removes a key', ['large'], 'first', [{ ...order, members: { [field]: ['first'] } }]],
                ['reorders keys', ['large', 'first'], null, [order]],
            ])('%s without reading a large retained value', async (_name, keys, member, expected) => {
                const large = 'x'.repeat(64 * 1024)
                const model = newModel()
                model.root[field] = { first: 'first', large }
                const previous = await projectPinnedScalableWorkingSet(createReader(model), options)
                model.root[field] = Object.fromEntries(keys.map((key) => [key, key === 'large' ? large : key]))
                model.revision++
                const reader = createReader(model)
                const root = vi.spyOn(reader, 'readRoot')
                const selections = vi.spyOn(reader, 'readRootSelection')
                const rootChanges: RootChangeSelector[] = [['field', field]]
                if (member) rootChanges.push(['member', field, member])
                const result = await applyTargetedWorkingSetInvalidation(previous, [rootKey], reader, { ...options, rootChanges })
                expect(root).not.toHaveBeenCalled()
                expect(selections.mock.calls).toEqual(expected.map((selection) => [selection]))
                const read = await Promise.all(selections.mock.results.map((call) => call.value))
                expect(JSON.stringify(read).length).toBeLessThan(large.length)
                expect(Object.keys(result!.database[field]!)).toEqual(keys)
                expect(result!.database[field]).toEqual(model.root[field])
            })

            it('takes a field stored whole even if its keys look unchanged', async () => {
                const model = newModel()
                model.root[field] = { first: 'before' }
                const previous = await projectPinnedScalableWorkingSet(createReader(model), options)
                model.root[field] = { first: 'after' }
                model.revision++
                const reader = createReader(model)
                const select = reader.readRootSelection
                reader.readRootSelection = async (selection) => ({ ...await select(selection), wholeFields: selection.orders })
                const result = await applyTargetedWorkingSetInvalidation(previous, [rootKey], reader, { ...options, rootChanges: [['field', field]] })
                expect(result!.database[field]).toEqual(model.root[field])
            })
        })

        it('moves modules from another writer by their order alone', async () => {
            const large = 'x'.repeat(64 * 1024)
            const model = newModel()
            model.root.modules = [{ id: 'module-one', description: large }, { id: 'module-two', description: large }]
            const previous = await projectPinnedScalableWorkingSet(createReader(model), options)
            model.root.modules = [...model.root.modules as unknown[]].reverse()
            model.revision++
            const reader = createReader(model)
            const root = vi.spyOn(reader, 'readRoot')
            const selections = vi.spyOn(reader, 'readRootSelection')
            const result = await applyTargetedWorkingSetInvalidation(previous, [rootKey], reader, { ...options, rootChanges: [['field', 'modules']] })
            expect(root).not.toHaveBeenCalled()
            expect(selections.mock.calls).toEqual([[{ ...none, orders: ['modules'] }]])
            const read = await Promise.all(selections.mock.results.map((call) => call.value))
            expect(JSON.stringify(read).length).toBeLessThan(large.length)
            expect(result!.database.modules.map((value) => value.id)).toEqual(['module-two', 'module-one'])
            expect(result!.database.modules[0]).toBe(previous.modules[1])
        })

        it.each<[string, (modules: Record<string, unknown>[]) => unknown, RootChangeSelector[], object[]]>([
            ['adds the module it names', (modules) => [...modules, { id: 'module-three' }],
                [['field', 'modules'], ['member', 'modules', 'module-three']], [{ ...none, orders: ['modules'], members: { modules: ['module-three'] } }]],
            ['adds a module it does not name', (modules) => [...modules, { id: 'module-three' }],
                [['field', 'modules']], [{ ...none, orders: ['modules'] }, { ...none, members: { modules: ['module-three'] } }]],
            ['removes the module it names', (modules) => modules.slice(1),
                [['field', 'modules'], ['member', 'modules', 'module-one']], [{ ...none, orders: ['modules'], members: { modules: ['module-one'] } }]],
            ['orders modules sharing a name', (modules) => [...modules, { id: 'module-two', description: 'Shared' }],
                [['field', 'modules']], [{ ...none, orders: ['modules'] }, { fields: ['modules'] }]],
            ['removes the field', () => undefined, [['field', 'modules']], [{ ...none, orders: ['modules'] }]],
        ])('a module list change that %s equals a full reprojection', async (_name, edit, rootChanges, expected) => {
            const model = newModel()
            model.root.modules = [{ id: 'module-one', description: 'One' }, { id: 'module-two', description: 'Two' }]
            const previous = await projectPinnedScalableWorkingSet(createReader(model), { ...options, prepareRoot: prepareModelRoot })
            const modules = edit(model.root.modules as Record<string, unknown>[])
            if (modules === undefined) delete model.root.modules
            else model.root.modules = modules
            model.revision++
            const reader = createReader(model)
            const selections = vi.spyOn(reader, 'readRootSelection')
            const result = await applyTargetedWorkingSetInvalidation(previous, [rootKey], reader, { ...options, prepareRoot: prepareModelRoot, rootChanges })
            expect(selections.mock.calls).toEqual(expected.map((selection) => [selection]))
            expect(liftHiddenState(result!.database)).toEqual(liftHiddenState(await projectPinnedScalableWorkingSet(createReader(model), { ...options, prepareRoot: prepareModelRoot })))
        })

        it.each<[string, RootChangeSelector, (root: Record<string, unknown>) => void]>([
            ['a module', ['member', 'modules', 'module-two'], (value) => { value.modules = [...value.modules as unknown[], { id: 'module-two' }] }],
            ['a global variable', ['member', 'explicitGlobalChatVariables', 'beta'], (value) => {
                value.explicitGlobalChatVariables = { ...value.explicitGlobalChatVariables as object, beta: 'two' }
            }],
        ])('reprojects when %s read alone is stored but not in the working set', async (_name, change, edit) => {
            const { result } = await apply([rootKey], [change], edit)
            expect(result).toBeNull()
        })
    })

    it('reprojects only the root when a committed change set contains no character or preset changes', async () => {
        const model = newModel()
        const options = {
            selectedCharacterId: 'char-a', selectedConversationId: 'conv-a2',
            activeCharacterIds: new Set<string>(),
        }
        const previous = await projectPinnedScalableWorkingSet(createReader(model), options)
        model.root.username = 'Committed root'
        model.revision++
        const reader = createReader(model)
        const root = vi.spyOn(reader, 'readRoot')
        const summary = vi.spyOn(reader, 'readCharacterSummary')
        const body = vi.spyOn(reader, 'readCharacter')
        const presets = vi.spyOn(reader, 'queryPresets')
        const result = await applyTargetedWorkingSetInvalidation(previous, [], reader, {
            ...options,
            changeSet: {
                root: true, presets: false, pluginStorage: false, wholeLibrary: false,
                characterIds: [], conversations: [],
            },
        })

        expect(result!.database.username).toBe('Committed root')
        expect(root).toHaveBeenCalledOnce()
        expect(summary).not.toHaveBeenCalled()
        expect(body).not.toHaveBeenCalled()
        expect(presets).not.toHaveBeenCalled()
        for (let index = 0; index < previous.characters.length; index++) {
            expect(result!.database.characters[index]).toBe(previous.characters[index])
        }
    })

    for (const variant of VARIANTS) {
        it(`applies the change catalogue in order with ${variant.name}`, async () => {
            await runCatalogue(STEPS.map((_, index) => index), variant)
        })

        it(`applies the change catalogue interleaved with ${variant.name}`, async () => {
            await runCatalogue(ALTERNATE_ORDER, variant)
        })
    }

    it('gives up on a window wider than the targeted limit', async () => {
        const model = newModel()
        const options = {
            selectedCharacterId: 'char-a',
            selectedConversationId: 'conv-a2',
            activeCharacterIds: new Set<string>(),
        }
        const previous = await projectPinnedScalableWorkingSet(createReader(model), options)
        const keys: ContentChangeKey[] = Array.from(
            { length: TARGETED_INVALIDATION_KEY_LIMIT + 1 },
            (_, index) => ({ kind: 'character', key1: `char-${index}`, key2: '' }),
        )
        expect(
            await applyTargetedWorkingSetInvalidation(previous, keys, createReader(model), options),
        ).toBeNull()
    })

    it('gives up on a working set that is not a projection', async () => {
        const model = newModel()
        const options = {
            selectedCharacterId: null,
            selectedConversationId: null,
            activeCharacterIds: new Set<string>(),
        }
        const previous = await projectPinnedScalableWorkingSet(createReader(model), options)
        const complete = { ...previous, botPresets: [{ name: 'Plain' }] } as unknown as Database
        expect(
            await applyTargetedWorkingSetInvalidation(
                complete,
                [{ kind: 'root', key1: '', key2: '' }],
                createReader(model),
                options,
            ),
        ).toBeNull()
    })

    it('drops the host cache of every owner a plugin locator names', async () => {
        const model = newModel()
        const options = {
            selectedCharacterId: null,
            selectedConversationId: null,
            activeCharacterIds: new Set<string>(),
        }
        const previous = await projectPinnedScalableWorkingSet(createReader(model), options)
        const onPluginStorageChanged = vi.fn()
        await applyTargetedWorkingSetInvalidation(
            previous,
            [
                { kind: 'plugin', key1: 'alpha', key2: 'shared' },
                { kind: 'plugin', key1: 'beta', key2: 'shared' },
                { kind: 'asset', key1: 'asset-one', key2: '' },
            ],
            createReader(model),
            { ...options, onPluginStorageChanged },
        )
        expect(onPluginStorageChanged.mock.calls).toEqual([
            ['alpha', 'shared'],
            ['beta', 'shared'],
        ])
    })
})

describe('a generating conversation holds its remote change', () => {
    const options = {
        selectedCharacterId: 'char-a',
        selectedConversationId: 'conv-a2',
        activeCharacterIds: new Set<string>(),
    }

    it('keeps the working-set conversation and reports the change as deferred', async () => {
        const model = newModel()
        const previous = await projectPinnedScalableWorkingSet(createReader(model), options)
        const conversation = characterOf(model, 'char-a')!.conversations.find(
            (candidate) => candidate.id === 'conv-a2',
        )!
        conversation.messages = [{ role: 'char', data: 'remote', chatId: 'remote-1' }]
        model.revision += 1
        const targeted = await applyTargetedWorkingSetInvalidation(
            previous,
            [
                { kind: 'character', key1: 'char-a', key2: '' },
                { kind: 'conversation', key1: 'char-a', key2: 'conv-a2' },
            ],
            createReader(model),
            {
                ...options,
                deferredConversation: { characterId: 'char-a', conversationId: 'conv-a2' },
            },
        )
        expect(targeted?.deferred).toBe(true)
        const selected = targeted!.database.characters.find(
            (candidate) => candidate.chaId === 'char-a',
        )!
        expect(selected.chats[1].message).toEqual([
            { role: 'user', data: 'second', chatId: 'm2' },
        ])
    })

    it('applies a change to any other conversation of the same character', async () => {
        const model = newModel()
        const previous = await projectPinnedScalableWorkingSet(createReader(model), options)
        const conversation = characterOf(model, 'char-a')!.conversations.find(
            (candidate) => candidate.id === 'conv-a1',
        )!
        conversation.name = 'A One Renamed'
        model.revision += 1
        const targeted = await applyTargetedWorkingSetInvalidation(
            previous,
            [
                { kind: 'character', key1: 'char-a', key2: '' },
                { kind: 'conversation', key1: 'char-a', key2: 'conv-a1' },
            ],
            createReader(model),
            {
                ...options,
                deferredConversation: { characterId: 'char-a', conversationId: 'conv-a2' },
            },
        )
        expect(targeted?.deferred).toBe(false)
        const selected = targeted!.database.characters.find(
            (candidate) => candidate.chaId === 'char-a',
        )!
        expect(selected.chats[0].name).toBe('A One Renamed')
    })
})
