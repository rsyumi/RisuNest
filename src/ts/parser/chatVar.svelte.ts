import { get } from 'svelte/store'
import { DBState, selectedCharID, selIdState } from '../stores.svelte'
import { parseKeyValue } from '../util'
import { getCurrentChat } from '../storage/database.svelte'
import type { Chat, Database } from '../storage/database.svelte'
import { noteChatVariableRead, noteUntrackedVariableRead } from '../process/scriptVariableReads'
import { findCharacterById } from '../process/scriptCharacterLookup'
import { currentToggleDefinitions, defaultToggleValue } from '../toggleDefinitions'
import type { matcherArg } from '../cbs'

export function getChatVarFromConversation(
    database: Database,
    characterId: string,
    chat: Chat,
    key: string,
    templateDefaultVariables = database.templateDefaultVariables,
): string {
    noteChatVariableRead(key)
    const char = findCharacterById(database.characters, characterId, get(selectedCharID))
    if (!char) return 'null'
    // Display reads must not dirty a fresh or metadata-only conversation.
    const state = chat.scriptstate?.['$' + key]
    if (state === undefined || state === null) {
        const defaultVariables = parseKeyValue(char.defaultVariables).concat(
            parseKeyValue(templateDefaultVariables),
        )
        return defaultVariables.find(([name]) => name === key)?.[1] ?? 'null'
    }
    return state.toString()
}

export function setChatVarOnConversation(
    chat: Chat,
    key: string,
    value: string,
): boolean {
    chat.scriptstate ??= {}
    const stateKey = '$' + key
    if (chat.scriptstate[stateKey] === value) return false
    chat.scriptstate[stateKey] = value
    return true
}

/** `preset` supplies the template defaults; the settings window's token counts pass the preset they edit. */
export function getChatVar(key:string, preset: Pick<Database, 'templateDefaultVariables'> = DBState.db): string {
    const selectedChar = get(selectedCharID)
    const char = DBState.db.characters[selectedChar]
    if(!char){
        return 'null'
    }
    const chat = char.chats[char.chatPage]
    return getChatVarFromConversation(DBState.db, char.chaId, chat, key, preset.templateDefaultVariables)
}

export function setChatVar(key:string, value:string): boolean {
    const selectedChar = get(selectedCharID)
    const chat = DBState.db.characters[selectedChar].chats[DBState.db.characters[selectedChar].chatPage]
    return setChatVarOnConversation(chat, key, value)
}

export function getGLChatVar(key:string): string {
    const chat = getCurrentChat()
    return chat?.GLGlobalVariables?.[key]
}

export function setGLChatVar(key:string, value:string) {
    console.log('setGLChatVar', key, value)
    const chat = getCurrentChat()
    if(chat){
        console.log('setGLChatVar', key, value, chat.GLGlobalVariables)
        chat.GLGlobalVariables ??= {}
        chat.GLGlobalVariables[key] = value
    }
}

const liveToggleDefinitions = $derived(currentToggleDefinitions(DBState.db, selIdState.selId))

export function getGlobalChatVar(key: string, context?: Pick<matcherArg, 'db' | 'selectedCharID' | 'modules' | 'globalChatVariables'>): string {
    noteUntrackedVariableRead()
    const snapshot = context?.globalChatVariables
    if (!snapshot) {
        const local = getGLChatVar(key)
        if (local && local !== 'null') return local
    }
    const value = (snapshot ?? DBState.db.globalChatVariables)[key]
    if (value != null) return value
    if (!key.startsWith('toggle_')) return 'null'
    if (!snapshot && !context?.modules && (!context?.db || context.db === DBState.db)
        && (context?.selectedCharID === undefined || context.selectedCharID === selIdState.selId)) {
        return defaultToggleValue(key, liveToggleDefinitions)
    }
    const definitions = currentToggleDefinitions(
        context?.db,
        context?.selectedCharID ?? (snapshot ? 0 : undefined),
        context?.modules ?? (snapshot ? [] : undefined),
    )
    return defaultToggleValue(key, definitions)
}

export function setGlobalChatVar(key:string, value:string) {
    if(getCurrentChat()?.useLocallySetGlobalVariables){
        setGLChatVar(key, value)
        return
    }
    else if(getGLChatVar(key) !== undefined){
        delete getCurrentChat().GLGlobalVariables[key]
    }
    DBState.db.globalChatVariables[key] = value
}

export function isLocallyHandledGlobalChatVar(key:string): boolean {
    return !!getGLChatVar(key)
}

export function removeLocallyHandledGlobalChatVar(key:string): boolean {
    if(getGLChatVar(key) !== undefined){
        delete getCurrentChat().GLGlobalVariables[key]
        return true
    }
    return false
}
