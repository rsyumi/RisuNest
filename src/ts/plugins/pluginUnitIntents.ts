import type { PluginFieldIntent, PluginReadKind } from './pluginReadBaselines'

import type { PersistentUnitMutation, WholeMessageIntent } from '../storage/persistentDataStore'
import type { Database, Message } from '../storage/database.svelte'
import { appendCharacterIdToOrder, removeCharacterIdFromOrder, uniqueCharacterOrder, type CharacterOrder } from '../storage/characterOrderMutation'

export type PluginUnitMutation = PersistentUnitMutation
export type PluginWholeMessageIntent = WholeMessageIntent

export function pluginUnitIntents(
    intents: readonly PluginFieldIntent[],
    kind: PluginReadKind,
    owner: string,
    submitted: any,
    characterId?: string,
    conversationId?: string,
    /** The sidebar order as it is now, for a database that adds or removes characters. */
    sidebarOrder: () => CharacterOrder = () => [],
    /** The personas and the selected index as they are now, for a database that removes personas. */
    livePersonas: () => Partial<Pick<Database, 'personas' | 'selectedPersona'>> = () => ({}),
): { units: PluginUnitMutation[]; wholeMessages: PluginWholeMessageIntent[] } {
    const units: PluginUnitMutation[] = []
    const wholeMessages: PluginWholeMessageIntent[] = []
    const emit = (parts: string[], intent: PluginFieldIntent) => {
        const key = JSON.stringify(parts)
        units.push(intent.type === 'delete' || intent.value === undefined ? { key, type: 'delete' } : { key, type: 'set', value: intent.value })
    }
    const conversation = (id: string, chatId: string, fields: Array<string | number>, intent: PluginFieldIntent) => {
        if (!fields.length) {
            if (intent.type === 'delete') emit(['exists', 'conversation', id, chatId], intent)
            else {
                emit(['exists', 'conversation', id, chatId], { ...intent, value: true })
                for (const [field, value] of Object.entries(intent.value as object)) {
                    if (field !== 'id') conversation(id, chatId, [field], { ...intent, value })
                }
            }
        } else if (fields[0] === 'message') {
            wholeMessages.push({ characterId: id, conversationId: chatId, messages: intent.type === 'delete' ? [] : intent.value as Message[] })
        } else if (fields[0] !== 'id') emit(['conversation', id, chatId, String(fields[0])], intent)
    }
    const character = (id: string, fields: Array<string | number>, intent: PluginFieldIntent) => {
        if (!fields.length) {
            if (intent.type === 'delete') emit(['exists', 'character', id], intent)
            else {
                const type = (intent.value as any).type ?? 'character'
                if (type !== 'character') throw new TypeError('New plugin character requires a structural type')
                emit(['exists', 'character', id], { ...intent, value: { type } })
                for (const [field, value] of Object.entries(intent.value as object)) {
                    if (field === 'chats') {
                        for (const chat of value as any[]) conversation(id, chat.id, [], { ...intent, value: chat })
                        emitConversationOrder(id, intent)
                    } else character(id, [field], { ...intent, value })
                }
            }
        } else if (fields[0] === 'chats') {
            if (fields[1] === '$order') emitConversationOrder(id, intent)
            else conversation(id, String(fields[1]), fields.slice(2), intent)
        } else if (fields[0] === 'chatFolders') {
            emitConversationOrder(id, intent)
        } else if (!['chaId', 'type'].includes(String(fields[0]))) emit(['character', id, String(fields[0])], intent)
    }
    const submittedCharacter = (id: string) => kind === 'character' ? submitted : submitted.characters?.find((record: any) => record.chaId === id)
    const emitConversationOrder = (id: string, intent: PluginFieldIntent) => {
        const record = submittedCharacter(id)
        emit(['order', 'conversations', id], { ...intent, type: 'set', value: { ids: record.chats.map((chat: any) => chat.id), folders: record.chatFolders ?? [] } })
    }
    for (const intent of intents) {
        if (kind === 'character') { character(characterId!, intent.path, intent); continue }
        if (kind === 'conversation') { conversation(characterId!, conversationId!, intent.path, intent); continue }
        const [field, id, ...fields] = intent.path.map(String)
        if (field === 'characters') {
            // The place of a character in the list is not stored. The sidebar has an order of its own.
            if (id !== '$order') character(id, fields, intent)
        } else if (field === 'botPresets' || field === 'personas') {
            const recordKind = field === 'botPresets' ? 'preset' : 'persona'
            if (id === '$order') emit(['order', recordKind === 'preset' ? 'presets' : 'personas'], intent)
            else if (!fields.length) {
                emit(['exists', recordKind, id], intent.type === 'delete' ? intent : { ...intent, value: true })
                if (intent.type === 'set') for (const [key, value] of Object.entries(intent.value as object)) if (key !== 'id') emit([recordKind, id, key], { ...intent, value })
            } else if (fields[0] !== 'id') emit([recordKind, id, fields[0]], intent)
        } else if (['modules', 'loadouts', 'customModels', 'plugins'].includes(field)) {
            if (id === '$order') emit(['order', field], intent)
            else {
                if (field !== 'plugins') emit(['exists', field, id], intent.type === 'delete' ? intent : { ...intent, value: true })
                emit(['record', field, id], intent)
            }
        } else if (field === 'pluginCustomStorage') emit(['plugin', owner, id], intent)
        else if (field === 'globalChatVariables') emit([id.startsWith('toggle_') ? 'toggle' : 'variable', id], intent)
        else if (field === 'characterOrder') emit(['order', 'characters'], intent)
        else emit(['root', field], intent)
    }
    const listed = intents.filter(({ path }) => kind === 'database' && path[0] === 'characters' && path.length === 2 && path[1] !== '$order')
    if (listed.length) {
        const submittedOrder = intents.find(({ path, type }) => path[0] === 'characterOrder' && path.length === 1 && type === 'set')
        const root = { characterOrder: uniqueCharacterOrder(submittedOrder?.type === 'set' ? submittedOrder.value as CharacterOrder : sidebarOrder()) }
        for (const intent of listed) {
            const id = String(intent.path[1])
            if (intent.type === 'delete') removeCharacterIdFromOrder(root, id)
            else if ((intent.value as { trashTime?: number }).trashTime === undefined) appendCharacterIdToOrder(root, id)
        }
        emit(['order', 'characters'], { path: ['characterOrder'], type: 'set', value: root.characterOrder })
    }
    const isPersona = ({ path }: PluginFieldIntent) => kind === 'database' && path[0] === 'personas' && path.length === 2 && path[1] !== '$order'
    const removed = new Set(intents.filter((intent) => isPersona(intent) && intent.type === 'delete').map(({ path }) => path[1]))
    if (removed.size && !intents.some(({ path }) => path[0] === 'selectedPersona')) {
        const { personas = [], selectedPersona = 0 } = livePersonas()
        if (removed.has(personas[selectedPersona]?.id)) {
            // The list can still name personas that were removed after the plugin read it.
            const stored = new Set([...personas.map(({ id }) => id), ...intents.filter(isPersona).map(({ path }) => path[1])].filter((id) => !removed.has(id)))
            const first = [...(submitted.personas ?? []).map((persona: any) => persona.id), ...stored].find((id) => stored.has(id))
            // The app selects the persona that it adds to an empty list.
            if (first !== undefined) emit(['root', 'selectedPersona'], { path: ['selectedPersona'], type: 'set', value: first })
        }
    }
    // An order can name records that the same write adds.
    const isOrder = (unit: PluginUnitMutation) => unit.key.startsWith('["order"')
    const unique = [...new Map(units.map(unit => [unit.key, unit])).values()]
    return { units: [...unique.filter(unit => !isOrder(unit)), ...unique.filter(isOrder)], wholeMessages }
}
