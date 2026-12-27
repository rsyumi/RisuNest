import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createPersistenceCanonicalCapture } from './reactivePersistenceCapture.svelte'
import { createPersistentSaveObserverHarness } from './tests/persistentSaveObserverHarness.svelte'
import {
    canonicalJson,
    pluginStorageJson,
    PluginStorageCaptureCache,
} from './saveCoordinatorHelpers'
import type { character, Database } from './database.svelte'
import { forgetShownDefaults, recordShownDefaults } from './shownDefaults'
import { captureMaterializedCharacter, diffMaterializedCharacter } from './persistentUnitCapture'
import { cloneConversationByMessage } from './conversationInsertPages'
import { RevisionConflictError, type WorkingSetCommit } from './persistentDataStore'
import { createLeaseStub, createStoreStub } from './persistentDataStore.testSupport'
import { oracleRootChanges, SaveCoordinator } from './saveCoordinator.testSupport'
import { changedRootKeys, rootDraftMutations } from './entryBaselines'
import { applyLwwWorkingSetUnits, captureLwwWorkingSetBaseline } from './lwwWorkingSetApply'
import { projectRootSelection } from './storeSelectors'

function fixture() {
    return createPersistentSaveObserverHarness({
        username: 'Before',
        setting: { nested: { count: 0 } },
        large: 'x'.repeat(6 * 1024 * 1024),
        pluginCustomStorage: { nested: { count: 0 } },
        botPresets: [{ name: 'Preset', nested: [1] }],
        characters: [{ chaId: 'synthetic', chats: [{ message: [{ data: 'hello' }] }] }],
    } as unknown as Database)
}
function capture(state: ReturnType<typeof fixture>, root = () => state.database) {
    return createPersistenceCanonicalCapture({
        root,
        pluginStorage: () => state.database.pluginCustomStorage,
        presets: () => state.database.botPresets,
        character: () => state.database.characters[state.selectedIndex] ?? null,
    })
}
function root(state: ReturnType<typeof fixture>) {
    const {
        characters: _,
        pluginCustomStorage: __,
        pluginStorageMeta: ___,
        botPresets: ____,
        ...value
    } = state.database
    return value
}
function rootJson(cached: ReturnType<typeof createPersistenceCanonicalCapture>) {
    return canonicalJson(Object.fromEntries(cached.rootEntries()))
}

describe('production reactive persistence captures', () => {
    it('preserves full chat hook receivers, transformed messages and nested serialization order', () => {
        const state = fixture()
        const calls: string[] = []
        let outside = 'before'
        const chat = state.database.characters[0].chats[0] as any
        chat.id = 'hook-chat'
        chat.toJSON = function (key: string) {
            calls.push(`chat:${key}`)
            return { id: this.id, note: `${this.message.length}:${outside}`,
                message: this.message.map((value: { data: string }) => ({
                    toJSON(messageKey: string) { calls.push(`message:${messageKey}`); return { data: `${value.data}:${outside}` } },
                })) }
        }
        const cached = createPersistenceCanonicalCapture({ root: () => state.database, pluginStorage: () => null,
            presets: () => [], character: () => state.database.characters[0], characters: () => state.database.characters })
        const first = cached.materializedCharacters!().get('synthetic')!
        expect(first.chats[0]).toEqual({ id: 'hook-chat', note: '1:before', message: [{ data: 'hello:before' }] })
        expect(calls).toEqual(['chat:', 'message:0'])
        calls.length = 0
        expect(cached.materializedCharacters!().get('synthetic')).toBe(first)
        expect(calls).toEqual(['chat:', 'message:0'])
        outside = 'after'
        expect(cached.materializedCharacters!().get('synthetic')!.chats[0].message[0].data).toBe('hello:after')
        expect(cached.characterShell!()!.value.chats[0]).toEqual({ id: 'hook-chat', note: '1:after' })
        expect(cloneConversationByMessage(chat)).toEqual(JSON.parse(canonicalJson(chat)))
        expect(captureMaterializedCharacter(state.database.characters[0]).chats[0]).toEqual(JSON.parse(canonicalJson(chat)))
    })

    it('preserves full character hook receivers and transformed chat bodies', () => {
        const state = fixture()
        const calls: string[] = []
        const owner = state.database.characters[0] as any
        owner.toJSON = function (key: string) {
            calls.push(`character:${key}`)
            return { chaId: this.chaId, name: `messages:${this.chats[0].message.length}`,
                chats: this.chats.map((chat: { message: unknown[] }) => ({
                    toJSON(chatKey: string) { calls.push(`chat:${chatKey}`); return { id: 'transformed', message: [...chat.message, { data: 'extra' }] } },
                })) }
        }
        const cached = createPersistenceCanonicalCapture({ root: () => state.database, pluginStorage: () => null,
            presets: () => [], character: () => owner, characters: () => state.database.characters })
        const first = cached.materializedCharacters!().get('synthetic')!
        expect(first.name).toBe('messages:1')
        expect(first.chats[0].message.map((message) => message.data)).toEqual(['hello', 'extra'])
        expect(calls).toEqual(['character:', 'chat:0'])
        owner.chats[0].message.push({ data: 'second' })
        expect(cached.materializedCharacters!().get('synthetic')!.name).toBe('messages:2')
        expect(cached.characterShell!()!.value.chats).toEqual([{ id: 'transformed' }])
        expect(captureMaterializedCharacter(owner)).toEqual(JSON.parse(canonicalJson(owner)))
    })

    it('keeps accessor side effects in complete chat serialization order', () => {
        let note = 'before'
        const chat = { id: 'accessor-chat',
            get note() { return note },
            get message() { note = 'after'; return [{ data: 'body' }] },
        }
        const owner = { chaId: 'accessor-owner', chats: [chat] }
        const cached = createPersistenceCanonicalCapture({ root: () => ({}), pluginStorage: () => null,
            presets: () => [], character: () => owner, characters: () => [owner as any] })
        expect(cached.materializedCharacters!().get(owner.chaId)!.chats[0].note).toBe('before')
        expect(cached.materializedCharacters!().get(owner.chaId)!.chats[0].note).toBe('after')
    })

    it.each(['hidden', 'inherited'] as const)('does not read %s toJSON accessors on message bodies or messages', (placement) => {
        const message = { data: 'body' }
        const body = [message]
        const ignored = { get() { throw new Error('ignored serialization accessor was evaluated') }, configurable: true }
        for (const value of [body, message]) {
            if (placement === 'hidden') Object.defineProperty(value, 'toJSON', ignored)
            else {
                const prototype = Object.create(Object.getPrototypeOf(value))
                Object.defineProperty(prototype, 'toJSON', { ...ignored, enumerable: true })
                Object.setPrototypeOf(value, prototype)
            }
        }
        const owner = { chaId: 'ignored-hooks', chats: [{ id: 'chat', message: body }] }
        const cached = createPersistenceCanonicalCapture({ root: () => ({}), pluginStorage: () => null,
            presets: () => [], character: () => owner, characters: () => [owner as any] })
        expect(cached.materializedCharacters!().get(owner.chaId)!.chats[0].message).toEqual([{ data: 'body' }])
    })

    it('leaves the created first chat of a character out of both captures until something is in it', () => {
        const owner = { chaId: 'opened', name: 'Opened', chats: [{ id: 'created', name: 'Chat 1', note: '', localLore: [], fmIndex: -1, message: [] }] } as unknown as character
        const state = createPersistentSaveObserverHarness({ characters: [owner] } as unknown as Database)
        const cached = createPersistenceCanonicalCapture({ root: () => state.database, pluginStorage: () => null,
            presets: () => [], character: () => state.database.characters[0], characters: () => state.database.characters })
        recordShownDefaults({}, 0, owner)
        onTestFinished(forgetShownDefaults)
        const captured = () => [captureMaterializedCharacter(state.database.characters[0]), cached.materializedCharacters!().get('opened')!].map((value) => value.chats.length)
        expect(captured()).toEqual([0, 0])
        state.database.characters[0].chats[0].message.push({ role: 'user', data: 'First' })
        expect(captured()).toEqual([1, 1])
        // Nothing takes a chat that was in use back out.
        state.database.characters[0].chats[0].message.pop()
        expect(captured()).toEqual([1, 1])
    })

    it('returns to ordinary character capture after a serialization hook is removed', () => {
        const state = fixture()
        const owner = state.database.characters[0] as any
        owner.name = 'normal'
        owner.chats = []
        const cached = createPersistenceCanonicalCapture({ root: () => state.database, pluginStorage: () => null,
            presets: () => [], character: () => owner, characters: () => state.database.characters })
        expect(cached.materializedCharacters!().get(owner.chaId)!.name).toBe('normal')
        owner.toJSON = () => ({ chaId: owner.chaId, name: 'hook', chats: [] })
        expect(cached.materializedCharacters!().get(owner.chaId)!.name).toBe('hook')
        delete owner.toJSON
        expect(cached.materializedCharacters!().get(owner.chaId)!.name).toBe('normal')
    })

    it('owns shell fields without reading bodies and invalidates nested metadata from reactive evidence', () => {
        const state = fixture()
        const owner = state.database.characters[0] as any
        owner.metadata = { nested: { value: 'x'.repeat(1024 * 1024) } }
        const chat = { id: 'shell', note: '', scriptstate: { $state: { turns: [1] } } }
        Object.defineProperty(chat, 'message', { enumerable: false, get: () => { throw new Error('body must stay unread') } })
        owner.chats = [chat]
        const cached = createPersistenceCanonicalCapture({ root: () => state.database, pluginStorage: () => null,
            presets: () => [], character: () => owner, characters: () => state.database.characters })
        const capture = state.derived(() => cached.characterShell!()!)
        const first = capture()
        expect(cached.characterShell!()).toBe(first)
        owner.lastInteraction = 42
        const next = cached.characterShell!()!
        expect((next.value as typeof owner).metadata).toBe((first.value as typeof owner).metadata)
        owner.metadata.nested.value = 'nested edit'
        const edited = cached.characterShell!()!
        expect((edited.value as typeof owner).metadata).not.toBe((first.value as typeof owner).metadata)
        expect((edited.value as any).metadata.nested.value).toBe('nested edit')
        expect((first.value as any).metadata.nested.value.length).toBe(1024 * 1024)
        const retained = owner.chats[0].scriptstate.$state
        retained.turns.push(2)
        const appended = capture()
        expect(appended.value.chats[0].scriptstate).toEqual({ $state: { turns: [1, 2] } })
        retained.turns[0] = 3
        expect(capture().value.chats[0].scriptstate).toEqual({ $state: { turns: [3, 2] } })
        expect(appended.value.chats[0].scriptstate).toEqual({ $state: { turns: [1, 2] } })
        expect(first.value.chats[0].scriptstate).toEqual({ $state: { turns: [1] } })
    })

    it('preserves message serialization hook indices and detects nonreactive hook changes', () => {
        const state = fixture()
        let outside = 'before'
        state.database.characters[0].chats[0].message = [0, 1].map(() => ({
            role: 'user', data: '', toJSON(key: string) { return { role: 'user', data: `${key}:${outside}` } },
        })) as any
        const cached = createPersistenceCanonicalCapture({ root: () => state.database, pluginStorage: () => null,
            presets: () => [], character: () => state.database.characters[0], characters: () => state.database.characters })
        const first = cached.materializedCharacters!().get('synthetic')!
        expect(first.chats[0].message.map((message) => message.data)).toEqual(['0:before', '1:before'])
        expect(cached.materializedCharacters!().get('synthetic')).toBe(first)
        outside = 'after'
        expect(cached.materializedCharacters!().get('synthetic')!.chats[0].message.map((message) => message.data)).toEqual(['0:after', '1:after'])
        const chat = state.database.characters[0].chats[0]
        expect(cloneConversationByMessage(chat).message.map((message) => message.data)).toEqual(['0:after', '1:after'])
        expect(captureMaterializedCharacter(state.database.characters[0]).chats[0].message.map((message) => message.data)).toEqual(['0:after', '1:after'])
    })

    it('reuses unchanged message encoding and decoded values when resident chat metadata changes', () => {
        const state=fixture()
        state.database.characters[0].chats[0].id='conversation'
        const cached=createPersistenceCanonicalCapture({root:()=>state.database,pluginStorage:()=>state.database.pluginCustomStorage,
            presets:()=>state.database.botPresets,character:()=>state.database.characters[0],characters:()=>state.database.characters})
        const before=cached.materializedCharacters!().get('synthetic')!
        cached.characters!()
        const stringify=vi.spyOn(JSON,'stringify')
        try {
            state.database.characters[0].chats[0].note='metadata only'
            const after=cached.materializedCharacters!().get('synthetic')!
            expect(after.chats[0].note).toBe('metadata only')
            expect(after.chats[0].message).toBe(before.chats[0].message)
            expect(stringify.mock.calls.some(([value])=>Array.isArray(value))).toBe(false)
        } finally { stringify.mockRestore() }
    })

    it('diffs an appended message without serializing the unchanged ones', () => {
        const state=fixture()
        state.database.characters[0].chats[0].id='conversation'
        const cached=createPersistenceCanonicalCapture({root:()=>state.database,pluginStorage:()=>state.database.pluginCustomStorage,
            presets:()=>state.database.botPresets,character:()=>state.database.characters[0],characters:()=>state.database.characters})
        const before=cached.materializedCharacters!().get('synthetic')!
        state.database.characters[0].chats[0].message.push({data:'appended'} as never)
        const after=cached.materializedCharacters!().get('synthetic')!
        expect(after.chats[0].message[0]).toBe(before.chats[0].message[0])
        const stringify=vi.spyOn(JSON,'stringify')
        try {
            expect(diffMaterializedCharacter(before, after).conversations).toEqual([{type:'replace-range',
                characterId:'synthetic',conversationId:'conversation',start:1,deleteCount:0,messages:[{data:'appended'}]}])
            expect(stringify.mock.calls.some(([value])=>(value as {value?:{data?:unknown}})?.value?.data==='hello')).toBe(false)
        } finally { stringify.mockRestore() }
    })

    it('returns an unchanged resident character without composing its JSON again', () => {
        const state=fixture()
        state.database.characters[0].chats[0].id='conversation'
        state.database.characters[0].chats.push({id:'second',message:[{data:'second'}]} as never)
        const cached=createPersistenceCanonicalCapture({root:()=>state.database,pluginStorage:()=>state.database.pluginCustomStorage,
            presets:()=>state.database.botPresets,character:()=>state.database.characters[0],characters:()=>state.database.characters})
        const before=cached.characters!().get('synthetic')!
        const stringify=vi.spyOn(JSON,'stringify')
        const join=vi.spyOn(Array.prototype,'join')
        try {
            expect(cached.characters!().get('synthetic')).toBe(before)
            expect(stringify).not.toHaveBeenCalled()
            expect(join).not.toHaveBeenCalled()
        } finally { stringify.mockRestore(); join.mockRestore() }
        state.database.characters[0].chats[1].note='changed'
        expect(JSON.parse(cached.characters!().get('synthetic')!).chats[1].note).toBe('changed')
    })

    it('keeps plugin storage ownership metadata out of the persistent root', () => {
        const state = fixture()
        state.database.pluginStorageMeta = {
            nested: { plugin: 'plugin-a', updatedAt: 1 },
        }
        const cached = capture(state)
        expect(Object.fromEntries(cached.rootEntries())).not.toHaveProperty('pluginStorageMeta')
    })

    it('reuses initialized strings on first reactive capture and defers whole-object encoding', () => {
        const value = 'x'.repeat(16 * 1024 * 1024)
        const state = fixture()
        state.database.pluginCustomStorage = { payload: value }
        const seeded = new PluginStorageCaptureCache().capture({ payload: value })
        const cached = capture(state)
        cached.seedPluginStorage!(seeded)
        const stringify = vi.spyOn(JSON, 'stringify')
        const join = vi.spyOn(Array.prototype, 'join')
        let result: ReturnType<typeof cached.pluginStorage>
        try {
            result = cached.pluginStorage()
            expect(stringify.mock.calls.some(([input]) => input === value)).toBe(false)
            expect(join).not.toHaveBeenCalled()
            expect(result!.entries).toEqual(seeded.entries)
        } finally {
            stringify.mockRestore()
            join.mockRestore()
        }
        expect(result!.json).toBe(pluginStorageJson({ payload: value }))
        state.database.pluginCustomStorage.payload = 'changed'
        expect(cached.pluginStorage()!.json).toBe(pluginStorageJson({ payload: 'changed' }))
    })

    it('does not reuse a seed when the value changed before its first reactive capture', () => {
        const state = fixture()
        state.database.pluginCustomStorage = { payload: 'after', nested: { count: 2 } }
        const cached = capture(state)
        cached.seedPluginStorage!(
            new PluginStorageCaptureCache().capture({
                payload: 'before',
                nested: { count: 1 },
            }),
        )
        expect(cached.pluginStorage()!.json).toBe(
            pluginStorageJson(state.database.pluginCustomStorage),
        )
        state.database.pluginCustomStorage.nested.count++
        expect(cached.pluginStorage()!.json).toBe(
            pluginStorageJson(state.database.pluginCustomStorage),
        )
    })

    it('does not cache plain or raw objects whose edits cannot invalidate a derived', () => {
        const raw = {
            root: { nested: { value: 1 } },
            storage: { a: { count: 1 } },
            presets: [1],
            character: { name: 'first' },
        }
        const cached = createPersistenceCanonicalCapture({
            root: () => raw.root,
            pluginStorage: () => raw.storage,
            presets: () => raw.presets,
            character: () => raw.character,
        })
        cached.rootEntries()
        cached.pluginStorage()
        cached.presets()
        cached.character()
        raw.root.nested.value++
        raw.storage.a.count++
        raw.presets.push(2)
        raw.character.name = 'second'
        expect(rootJson(cached)).toBe(canonicalJson(raw.root))
        expect(cached.pluginStorage()!.json).toBe(pluginStorageJson(raw.storage))
        expect(canonicalJson(cached.presets())).toBe(canonicalJson(raw.presets))
        expect(cached.character()).toBe(canonicalJson(raw.character))
    })

    it('observes immediate nested edits without waiting for effects and creates only changed root fields', () => {
        const state = fixture()
        const database = state.database as unknown as Record<string, any>
        database.modules = [{ id: 'edited', lorebook: [{ content: 'before' }] }, { id: 'kept', lorebook: [{ content: 'same' }] }]
        const cached = capture(state)
        const before = cached.rootEntries()
        database.setting.nested.count++
        database.modules[0].lorebook[0].content = 'after'
        const after = cached.rootEntries()
        expect(canonicalJson(Object.fromEntries(after))).toBe(canonicalJson(root(state)))
        expect(changedRootKeys(before, after)).toEqual(['modules', 'setting'])
        expect(after.get('modules')).toEqual([{ id: 'edited', lorebook: [{ content: 'after' }] }, { id: 'kept', lorebook: [{ content: 'same' }] }])
        expect(after.get('setting')).toEqual({ nested: { count: 1 } })
        expect(after.get('large')).toBe(before.get('large'))
        expect((after.get('modules') as unknown[])[1]).toBe((before.get('modules') as unknown[])[1])
        delete database.setting
        const deleted = cached.rootEntries()
        expect(changedRootKeys(after, deleted)).toEqual(['setting'])
        expect(deleted.has('setting')).toBe(false)
    })

    it('does not visit unchanged fields during a setting save', () => {
        const state = fixture()
        const reads = vi.fn()
        const cached = capture(
            state,
            () =>
                new Proxy(state.database, {
                    get(target, key, receiver) {
                        reads(key)
                        return Reflect.get(target, key, receiver)
                    },
                }),
        )
        cached.rootEntries()
        reads.mockClear()
        state.database.username = 'After'
        cached.rootEntries()
        expect(reads.mock.calls.map(([key]) => key)).not.toContain('large')
        expect(reads.mock.calls.map(([key]) => key)).not.toContain('setting')
    })

    it('keeps plugin order, array holes and selection correct', () => {
        const state = fixture()
        const cached = capture(state)
        cached.pluginStorage()
        cached.presets()
        cached.character()
        state.database.pluginCustomStorage.nested.count++
        state.database.pluginCustomStorage['__proto__'] = { own: true }
        expect(cached.pluginStorage()!.json).toBe(
            pluginStorageJson(state.database.pluginCustomStorage),
        )
        delete state.database.botPresets[0]
        expect(canonicalJson(cached.presets())).toBe(canonicalJson(state.database.botPresets))
        state.database.characters[0].chats[0].message[0].data += '!'
        expect(cached.character()).toBe(canonicalJson(state.database.characters[0]))
        state.selectedIndex = 1
        expect(cached.character()).toBeNull()
    })

    it('refreshes getters and callable hooks backed by non-reactive values', () => {
        const state = fixture()
        let outside = 1
        state.database = {
            ...state.database,
            get getter() {
                return outside
            },
        } as Database
        ;(state.database as unknown as Record<string, any>).setting = {
            toJSON() {
                return outside
            },
        }
        state.database.pluginCustomStorage.hook = {
            toJSON(key: string) {
                return `${key}:${outside}`
            },
        }
        const cached = capture(state)
        expect(rootJson(cached)).toBe(canonicalJson(root(state)))
        outside++
        expect(rootJson(cached)).toBe(canonicalJson(root(state)))
        expect(cached.pluginStorage()!.json).toBe(
            pluginStorageJson(state.database.pluginCustomStorage),
        )
    })
})

type DifferentialMode = 'reactive' | 'plain' | 'fallback'

function seededRandom(seed: number) {
    let state = seed >>> 0
    return () => {
        state = (state + 0x6d2b79f5) >>> 0
        let value = state
        value = Math.imul(value ^ (value >>> 15), value | 1)
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296
    }
}

function differentialDatabase(): Database {
    const module = (id: string) => ({ id, name: `Module ${id}`, lorebook: [{ key: id, content: `${id} lore 한글`, nested: { depth: [1, { id }] } }] })
    return {
        username: 'Synthetic', setting: { nested: { count: 0 }, list: [1, 2] },
        botPresets: [{ id: 'preset-a', name: 'A' }, { id: 'preset-b', name: 'B' }], botPresetsId: 0, selectedPersona: 0,
        modules: ['m1', 'm2', 'm3'].map(module),
        plugins: [{ name: 'p1', script: 'first', enabled: true }, { name: 'p2', script: 'second', enabled: false }],
        loadouts: [{ id: 'l1', name: 'Loadout', modules: ['m1'] }], customModels: [{ id: 'c1', name: 'Model' }],
        personas: [{ id: 'u1', name: 'First', icon: '', note: '' }, { id: 'u2', name: 'Second', icon: '', note: 'n' }],
        appearancePresets: [{ id: 'a1', name: 'Alpha', customCSS: '.a {}' }, { id: 'a2', name: 'Beta', customCSS: '.b {}' }],
        appearancePresetId: 0,
        explicitGlobalChatVariables: { hp: '1', toggle_dark: '1' }, protectedPresetValues: { temperature: 1 },
        characters: [], pluginCustomStorage: {},
    } as unknown as Database
}

/** The root the old capture serialized: separate areas removed and selections stored by ID. */
function differentialRoot(database: Database): Record<string, unknown> {
    const { characters: _characters, botPresets: _botPresets, pluginCustomStorage: _storage, pluginStorageMeta: _meta, ...root } = database
    const value = root as Record<string, unknown>
    if (Object.hasOwn(value, 'botPresetsId')) value.botPresetsId = database.botPresets?.[database.botPresetsId]?.['id'] ?? database.botPresetsId
    if (Object.hasOwn(value, 'selectedPersona')) value.selectedPersona = database.personas?.[database.selectedPersona]?.id ?? database.selectedPersona
    if (Object.hasOwn(value, 'appearancePresetId')) value.appearancePresetId = database.appearancePresets?.[database.appearancePresetId]?.id ?? database.appearancePresetId
    return value
}

function effectiveRootChanges(commit: { rootMutations?: unknown[]; unitMutations?: unknown[] }) {
    return JSON.parse(JSON.stringify({ rootMutations: commit.rootMutations ?? [], unitMutations: commit.unitMutations ?? [] }))
}

/** The root fields whose canonical values differ between two canonical roots. */
function differingRootFields(left: string, right: string): string[] {
    const before = JSON.parse(left) as Record<string, unknown>
    const after = JSON.parse(right) as Record<string, unknown>
    return [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .filter((key) => canonicalJson({ value: before[key] }) !== canonicalJson({ value: after[key] }))
}

/** The oracle with only `fields` advanced to the observed root. */
function acknowledgeOracle(oracle: string, observed: string, fields: readonly string[]): string {
    const next = JSON.parse(oracle) as Record<string, unknown>
    const source = JSON.parse(observed) as Record<string, unknown>
    for (const key of fields) {
        if (Object.hasOwn(source, key)) Object.defineProperty(next, key, { value: source[key], enumerable: true, writable: true, configurable: true })
        else delete next[key]
    }
    return canonicalJson(next)
}

async function runEntryBaselineDifferential(seed: number, mode: DifferentialMode, steps = 80) {
    const random = seededRandom(seed)
    const pick = <T,>(values: readonly T[]): T => values[Math.floor(random() * values.length)]
    const state = mode === 'reactive' ? createPersistentSaveObserverHarness(differentialDatabase()) : { database: differentialDatabase() }
    const db = () => state.database as unknown as Record<string, any>
    const rootField = (key: string, value: unknown) => {
        const database = state.database
        if (key === 'botPresetsId') return database.botPresets?.[database.botPresetsId]?.['id'] ?? value
        if (key === 'selectedPersona') return database.personas?.[database.selectedPersona]?.id ?? value
        if (key === 'appearancePresetId') return database.appearancePresets?.[database.appearancePresetId]?.id ?? value
        return value
    }
    const canonicalCapture = mode === 'fallback' ? undefined : createPersistenceCanonicalCapture({
        root: () => state.database, rootField, pluginStorage: () => null, presets: () => null, character: () => null,
    })
    let revision = 1
    let oracle: string | null = null
    // The live root each capture observed, which the commit it builds must store.
    let observed: string | null = null
    const failures: number[] = []
    const conflicts: number[] = []
    const beforeSend: (() => void)[] = []
    const interleaved: ((participating: readonly string[]) => void | Promise<void>)[] = []
    const betweenRetries: (() => void)[] = []
    const afterCompletion: (() => void)[] = []
    const mismatches: unknown[] = []
    const commit = vi.fn(async (request: WorkingSetCommit) => {
        const expected = oracleRootChanges(oracle, JSON.parse(observed!))
        const actual = effectiveRootChanges(request)
        const predicted = effectiveRootChanges(expected)
        if (canonicalJson(actual) !== canonicalJson(predicted)) mismatches.push({ actual, predicted })
        if (failures.length && failures[0] === commit.mock.calls.length) {
            failures.shift()
            throw new Error('synthetic commit failure')
        }
        if (conflicts.length && conflicts[0] === commit.mock.calls.length) {
            conflicts.shift()
            betweenRetries.shift()?.()
            // Another writer moved the head; the same request is sent again at the new revision.
            throw new RevisionConflictError(request.expectedRevision, request.expectedRevision + 1)
        }
        const participating = differingRootFields(oracle!, observed!)
        await interleaved.shift()?.(participating)
        oracle = acknowledgeOracle(oracle!, observed!, participating)
        return { revision: request.expectedRevision + 1 }
    })
    const coordinator: SaveCoordinator = new SaveCoordinator({
        store: createStoreStub({
            commit, replaceFromDatabase: vi.fn(),
            readRootSelection: async selection => projectRootSelection(JSON.parse(oracle!), coordinator.revision, selection),
        }),
        canonicalCapture,
        captureRoot: () => differentialRoot(state.database) as never,
        beforeCapture: () => { observed = canonicalJson(differentialRoot(state.database)) },
        // Read after the capture and before the commit is sent.
        capturePresetRecords: () => { beforeSend.shift()?.(); return [] },
        onLocalRevision: () => afterCompletion.shift()?.(),
        captureSelectedCharacter: () => null,
        replaceDatabase: () => undefined,
        clock: { setTimeout: () => ({}), clearTimeout: () => undefined },
        onBackgroundError: () => undefined,
    })
    coordinator.initialize(revision)
    oracle = canonicalJson(differentialRoot(state.database))
    const retained: Record<string, any[]> = { modules: [], plugins: [], personas: [] }
    let counter = 0
    const fresh = () => `n${seed}-${++counter}`
    const word = () => pick(['', 'After', '수정 🙂', 'x'.repeat(1 + Math.floor(random() * 40)), '__proto__'])
    const list = (key: string): any[] => (db()[key] ??= [])
    const remove = (key: string) => {
        const values = list(key)
        if (!values.length) return
        const [removed] = values.splice(Math.floor(random() * values.length), 1)
        retained[key]?.push(removed)
    }
    const reorder = (key: string) => {
        const values = list(key)
        if (values.length < 2) return
        const [moved] = values.splice(Math.floor(random() * values.length), 1)
        values.splice(Math.floor(random() * (values.length + 1)), 0, moved)
    }
    const readd = (key: string, identity: string) => {
        const candidate = retained[key]?.pop()
        if (candidate && !list(key).some((value: any) => value[identity] === candidate[identity])) list(key).push(candidate)
    }
    const edits: Record<string, () => void> = {
        username: () => { db().username = word() },
        nested: () => { (db().setting ??= { nested: { count: 0 } }).nested ??= { count: 0 }; db().setting.nested.count = Math.floor(random() * 4) },
        numbers: () => { (db().setting ??= {}).value = pick([Number.NaN, -0, Number.POSITIVE_INFINITY, 1.5, null, 0]) },
        optional: () => { db().optional = pick([undefined, 'present', { inner: undefined, kept: [undefined, 1] }]) },
        deleteField: () => { if (random() < 0.5) delete db().setting; else db().setting = { nested: { count: 9 } } },
        moduleEdit: () => { const module = pick(list('modules')); if (!module) return; const lore = (module.lorebook ??= []); if (!lore.length) lore.push({}); lore[0].content = word() },
        retainedEdit: () => { const module = pick([...retained.modules, ...list('modules')]); if (module) module.name = word() },
        moduleReorder: () => reorder('modules'),
        moduleDelete: () => remove('modules'),
        moduleReadd: () => readd('modules', 'id'),
        moduleAdd: () => { list('modules').push({ id: fresh(), name: word(), lorebook: [] }) },
        moduleArray: () => { db().modules = [...list('modules')] },
        moduleEmpty: () => { if (random() < 0.5) db().modules = []; else delete db().modules },
        pluginEdit: () => { const plugin = pick(list('plugins')); if (plugin) plugin.script = word() },
        pluginAdd: () => { list('plugins').push({ name: fresh(), script: word(), enabled: random() < 0.5 }) },
        pluginDelete: () => remove('plugins'),
        pluginReorder: () => reorder('plugins'),
        pluginReadd: () => readd('plugins', 'name'),
        personaEdit: () => { const persona = pick(list('personas')); if (persona) persona[pick(['name', 'note', 'icon'])] = word() },
        personaAdd: () => { list('personas').push({ id: fresh(), name: word(), icon: '', note: '' }) },
        personaDelete: () => remove('personas'),
        personaReorder: () => reorder('personas'),
        personaSelect: () => { db().selectedPersona = Math.floor(random() * 3) },
        appearancePresetEdit: () => { const preset = pick(list('appearancePresets')); if (preset) preset[pick(['name', 'customCSS'])] = word() },
        appearancePresetAdd: () => { list('appearancePresets').push({ id: fresh(), name: word(), customCSS: '' }) },
        appearancePresetDelete: () => remove('appearancePresets'),
        appearancePresetReorder: () => reorder('appearancePresets'),
        appearancePresetSelect: () => { db().appearancePresetId = Math.floor(random() * 3) },
        variableSet: () => { (db().explicitGlobalChatVariables ??= {})[pick(['hp', 'mp', 'toggle_dark', 'toggle_new'])] = word() },
        variableDelete: () => { const values = db().explicitGlobalChatVariables; if (values) delete values[pick(Object.keys(values).concat('hp'))] },
        protectedSet: () => { (db().protectedPresetValues ??= {})[pick(['temperature', 'topP'])] = pick([0.5, 1, 'x', { nested: true }]) },
        protectedDelete: () => { const values = db().protectedPresetValues; if (values) delete values[pick(['temperature', 'topP'])] },
        loadoutEdit: () => { const loadout = pick(list('loadouts')); if (loadout) loadout.modules = [...(loadout.modules ?? []), pick(['m1', 'm2'])] },
        customModelAdd: () => { list('customModels').push({ id: fresh(), name: word() }) },
        presetSelect: () => { db().botPresetsId = Math.floor(random() * 2) },
        presetReorder: () => { db().botPresets.reverse() },
        specialKeys: () => {
            const setting = (db().setting ??= {})
            // A state proxy reports a new key to cached captures only on assignment, which `__proto__` cannot use.
            if (mode === 'reactive') setting[pick(['10', 'constructor'])] = word()
            else Object.defineProperty(setting, pick(['__proto__', '10', 'constructor']), { value: word(), enumerable: true, writable: true, configurable: true })
        },
    }
    const edit = () => {
        pick(Object.values(edits))()
        coordinator.markPersistentDataDirty(1)
    }
    const assertState = (step: string) => {
        expect(mismatches, `${step}: committed root changes`).toEqual([])
        expect(Object.fromEntries(coordinator.capturePersistentBaselineEntries()), `${step}: acknowledged baseline`).toEqual(JSON.parse(oracle!))
        if (canonicalCapture) expect(canonicalJson(Object.fromEntries(canonicalCapture.rootEntries())), `${step}: captured root`).toBe(canonicalJson(differentialRoot(state.database)))
    }
    const settle = async (step: string, flush: Promise<void>) => {
        let failed = false
        await flush.catch(() => { failed = true })
        if (!failed) {
            // A settled flush also adopts a difference that only empty split collections make.
            const converged = oracleRootChanges(oracle, differentialRoot(state.database))
            expect(effectiveRootChanges(converged), `${step}: settled without root changes`).toEqual({ rootMutations: [], unitMutations: [] })
            oracle = converged.canonical
        }
        assertState(step)
    }
    // A received unit projected the way the runtime projects it, over the acknowledged fields, into
    // the working set where live still holds the acknowledged value. Only the field it stored is
    // adopted, now or once `adopt` runs it.
    const receive = async (excluded: readonly string[] = [], adopt = (run: () => void) => run()) => {
        const accepted = JSON.parse(oracle!) as Record<string, any>
        const candidates = ['username', 'setting', 'modules', 'explicitGlobalChatVariables', 'personas', 'characterOrder'].filter((key) => !excluded.includes(key))
        if (!candidates.length) return
        const field = pick(candidates)
        let unit: string[]
        if (field === 'username' || field === 'setting') {
            accepted[field] = field === 'username' ? `remote ${fresh()}` : { nested: { count: 5 }, remote: fresh() }
            unit = ['root', field]
        } else if (field === 'modules') {
            const modules: any[] = accepted.modules ??= []
            const existing = random() < 0.5 ? pick(modules) : undefined
            const module = existing ? { ...existing, name: `remote ${fresh()}` } : { id: fresh(), name: 'Remote', lorebook: [] }
            if (existing) modules[modules.indexOf(existing)] = module
            else modules.push(module)
            unit = ['record', 'modules', module.id]
        } else if (field === 'explicitGlobalChatVariables') {
            const name = pick(['hp', 'remote', 'toggle_dark'])
            const values = accepted.explicitGlobalChatVariables ??= {}
            if (random() < 0.3) delete values[name]
            else values[name] = `remote ${fresh()}`
            unit = [name.startsWith('toggle_') ? 'toggle' : 'variable', name]
        } else if (field === 'personas') {
            // A field edit to a persona this device removed stays unacknowledged, so the removal is saved.
            const persona = random() < 0.5 ? pick<any>((accepted.personas ?? []).filter((value: any) => (db().personas ?? []).some((live: any) => live.id === value.id))) : undefined
            if (persona) persona.note = `remote ${fresh()}`
            else accepted.personas = [...(accepted.personas ?? [])].reverse()
            unit = persona ? ['persona', persona.id, 'note'] : ['order', 'personas']
        } else {
            accepted.characterOrder = [fresh()]
            unit = ['order', 'characters']
        }
        const baseline = captureLwwWorkingSetBaseline(state.database, coordinator.capturePersistentBaselineEntries(), null, [])
        const readRevision = coordinator.revision + 1
        const reader = createLeaseStub({ revision: readRevision, readRootSelection: async (selection) => projectRootSelection(accepted, readRevision, selection) })
        await applyLwwWorkingSetUnits(state.database, baseline, reader, [JSON.stringify(unit)], undefined, true)
        // The projection edits a draft, so the acknowledged fields change only when it is adopted.
        expect(Object.fromEntries(coordinator.capturePersistentBaselineEntries())).toEqual(JSON.parse(oracle!))
        adopt(() => {
            revision = coordinator.revision + 1
            coordinator.adoptAppliedUnitState(revision, rootDraftMutations(baseline.rootEntries, baseline.root), null, [])
            oracle = acknowledgeOracle(oracle!, canonicalJson(accepted), [field])
        })
    }
    for (let step = 0; step < steps; step++) {
        const label = `seed ${seed} ${mode} step ${step}`
        const action = random()
        if (action < 0.5) edit()
        else if (action < 0.6) await settle(`${label} flush`, coordinator.flushPendingDataLocally('differential'))
        else if (action < 0.65) {
            failures.push(commit.mock.calls.length + 1)
            await settle(`${label} failed flush`, coordinator.flushPendingDataLocally('differential-failure'))
            failures.length = 0
        } else if (action < 0.71) {
            interleaved.push(edit)
            await settle(`${label} interleaved flush`, coordinator.flushPendingDataLocally('differential-interleaved'))
            interleaved.length = 0
        } else if (action < 0.75) {
            beforeSend.push(edit)
            await settle(`${label} edit before send`, coordinator.flushPendingDataLocally('differential-before-send'))
            beforeSend.length = 0
        } else if (action < 0.79) {
            afterCompletion.push(edit)
            await settle(`${label} edit after completion`, coordinator.flushPendingDataLocally('differential-after-completion'))
            afterCompletion.length = 0
        } else if (action < 0.83) {
            // A receive projected while the write is pending changes only fields the write leaves alone,
            // and is adopted before or after the write acknowledges its own fields.
            const later = random() < 0.5
            interleaved.push((participating) => receive(participating, later ? (run) => { afterCompletion.push(run) } : undefined))
            await settle(`${label} receive during write`, coordinator.flushPendingDataLocally('differential-receive-during-write'))
            interleaved.length = 0
            afterCompletion.length = 0
        } else if (action < 0.87) {
            const retries = random() < 0.5 ? 1 : 2
            for (let index = 1; index <= retries; index++) {
                conflicts.push(commit.mock.calls.length + index)
                betweenRetries.push(edit)
            }
            await settle(`${label} revision conflict retries`, coordinator.flushPendingDataLocally('differential-conflict'))
            conflicts.length = 0
            betweenRetries.length = 0
        } else if (action < 0.91) {
            const first = coordinator.flushPendingDataLocally('differential-queued')
            edit()
            const second = coordinator.flushPendingData('differential-queued-official')
            edit()
            await settle(`${label} queued flushes`, Promise.all([first, second]).then(() => undefined))
        } else if (action < 0.95) {
            await receive()
            assertState(`${label} adopted receive`)
        } else {
            // Overlapping captures beyond the two the old cache kept.
            for (let index = 0; index < 3; index++) {
                canonicalCapture?.rootEntries()
                edit()
            }
            assertState(`${label} overlapping captures`)
        }
    }
    await settle(`seed ${seed} ${mode} final flush`, coordinator.flushPendingDataLocally('differential-final'))
}

describe('entry baselines against the whole-root oracle', () => {
    // Seeds that failed during development stay here as fixed cases.
    const fixedSeeds: number[] = []
    const seeds = [...fixedSeeds, ...Array.from({ length: 16 }, (_, index) => 1000 + index)]
    it.each((['reactive', 'plain', 'fallback'] as const).flatMap((mode) => seeds.map((seed) => [mode, seed] as const)))(
        'matches committed changes, acknowledged baseline and captured root for %s seed %i', async (mode, seed) => {
            await runEntryBaselineDifferential(seed, mode)
        },
    )
})

describe('module saves at the store boundary', () => {
    it('sends an edited module without its siblings, a move as the order alone and a variable without modules', async () => {
        const database = differentialDatabase() as unknown as Record<string, any>
        const lorebook = (id: string) => Array.from({ length: 200 }, (_, index) => ({ key: `${id}-${index}`, content: `${id} body ${'x'.repeat(200)}` }))
        const siblingReads = vi.fn()
        database.modules = ['m1', 'm2', 'm3'].map((id) => {
            const entries = lorebook(id)
            if (id === 'm2') entries[1].content = 'x'.repeat(12 * 1024 * 1024)
            else entries[0] = new Proxy(entries[0], {
                ownKeys(target) { siblingReads(id); return Reflect.ownKeys(target) },
            })
            return { id, name: `Module ${id}`, lorebook: entries }
        })
        const state = createPersistentSaveObserverHarness(database as unknown as Database)
        const db = state.database as unknown as Record<string, any>
        const canonicalCapture = createPersistenceCanonicalCapture({
            root: () => state.database, pluginStorage: () => null, presets: () => null, character: () => null,
        })
        const commit = vi.fn(async (request: WorkingSetCommit) => ({ revision: request.expectedRevision + 1 }))
        // The store offers only a commit, so any read across the boundary fails the save.
        const coordinator = new SaveCoordinator({
            store: createStoreStub({ commit }),
            canonicalCapture,
            captureRoot: () => differentialRoot(state.database) as never,
            captureSelectedCharacter: () => null,
            replaceDatabase: () => undefined,
            clock: { setTimeout: () => ({}), clearTimeout: () => undefined },
        })
        coordinator.initialize(1)
        const before = canonicalCapture.rootEntries().get('modules') as unknown[]

        expect(siblingReads).toHaveBeenCalled()
        siblingReads.mockClear()
        db.modules[1].lorebook[0].content = 'Edited lore'
        coordinator.markPersistentDataDirty(1)
        await coordinator.flushPendingDataLocally('module-lore-edit')
        expect(siblingReads).not.toHaveBeenCalled()
        const edited = commit.mock.calls[0][0]
        expect(edited.rootMutations ?? []).toEqual([])
        expect(edited.unitMutations).toEqual([{ type: 'set', key: '["record","modules","m2"]', value: JSON.parse(JSON.stringify(db.modules[1])) }])
        expect(JSON.stringify(edited)).not.toMatch(/m1 body|m3 body/)
        // The siblings keep the copies captured before the edit.
        const after = canonicalCapture.rootEntries().get('modules') as unknown[]
        expect(after[0]).toBe(before[0])
        expect(after[2]).toBe(before[2])

        db.modules.push(db.modules.shift())
        coordinator.markPersistentDataDirty(1)
        await coordinator.flushPendingDataLocally('module-move')
        expect(commit.mock.calls[1][0]).toEqual({ expectedRevision: 2, rootMutations: [], unitMutations: [{ type: 'set', key: '["order","modules"]', value: ['m2', 'm3', 'm1'] }] })

        // A script that sets a global variable leaves the modules alone.
        db.explicitGlobalChatVariables.hp = '2'
        coordinator.markPersistentDataDirty(1)
        await coordinator.flushPendingDataLocally('script-variable')
        expect(commit.mock.calls[2][0]).toEqual({ expectedRevision: 3, rootMutations: [], unitMutations: [{ type: 'set', key: '["variable","hp"]', value: '2' }] })
    })
})
