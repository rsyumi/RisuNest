import { v4 as uuidv4 } from 'uuid'
import { defaultJailbreak, defaultMainPrompt, oldJailbreak, oldMainPrompt } from './defaultPrompts'
import { defaultSdDataFunc, normalizeDatabaseDefaults, type Database } from './database.svelte'
import { uniqueCharacterOrder } from './characterOrderMutation'
import { canonicalClone } from './saveCoordinatorHelpers'
import type { PersistentRoot } from './persistentDataStore'
import { isPlaygroundCharacter, PLAYGROUND_CHARACTER_ID } from '../playgroundCharacter'

export interface DatabasePreparationOptions {
    createId?: () => string
    now?: number
}

export async function checkNewFormat(
    database: Database,
    options: { now?: number } = {},
): Promise<Database> {
    database.characters = database.characters
        .map((character) => {
            if (!character) return null
            character.type ??= 'character'
            character.chatPage ??= 0
            character.chats ??= []
            character.customscript ??= []
            character.firstMessage ??= ''
            character.globalLore ??= []
            character.name ??= ''
            character.viewScreen ??= 'none'
            character.emotionImages ??= []
            character.bias ??= []
            character.characterVersion ??= ''
            character.creator ??= ''
            character.desc ??= ''
            character.utilityBot ??= false
            character.tags ??= []
            character.systemPrompt ??= ''
            character.scenario ??= ''
            return character
        })
        .filter((character) => character !== null)

    database.modules = await Promise.all(
        (database.modules ?? []).map(async (moduleValue) => {
            if (!moduleValue?.lorebook) return moduleValue
            if (Array.isArray(moduleValue.lorebook)) {
                const { updateLorebooks } = await import('../characters')
                moduleValue.lorebook = updateLorebooks(moduleValue.lorebook)
                return moduleValue
            }

            const [{ language }, { alertConfirm, alertError, alertMd, waitAlert }] =
                await Promise.all([import('../../lang'), import('../alert')])
            console.error('Critical: Invalid lorebook format detected in module')
            console.error('Module data:', JSON.stringify(moduleValue, null, 2))
            alertError(
                language.bootstrap.dataCorruptionDetected(
                    moduleValue.name || 'Unknown',
                    typeof moduleValue.lorebook,
                ),
            )
            await waitAlert()
            if (await alertConfirm(language.bootstrap.reportErrorQuestion)) {
                try {
                    const diagnosticInfo = {
                        timestamp: new Date().toISOString(),
                        moduleName: moduleValue.name || 'Unknown',
                        lorebookType: typeof moduleValue.lorebook,
                        lorebookValue: JSON.stringify(moduleValue.lorebook).substring(0, 500),
                        isArray: Array.isArray(moduleValue.lorebook),
                        keys: moduleValue.lorebook
                            ? Object.keys(moduleValue.lorebook).join(', ')
                            : 'N/A',
                        formatVersion: database.formatversion || 'Unknown',
                    }
                    const reportData = JSON.stringify(diagnosticInfo, null, 2)
                    await alertMd(language.bootstrap.diagnosticInformation(reportData))
                    await waitAlert()
                    console.log('Diagnostic information for developers:', diagnosticInfo)
                } catch (error) {
                    console.error('Failed to generate diagnostic report:', error)
                }
            }
            if (await alertConfirm(language.bootstrap.resetLorebookQuestion)) {
                moduleValue.lorebook = []
                console.log('Lorebook reset to empty array by user choice')
            } else {
                console.warn('User chose to keep corrupted lorebook data')
            }
            return moduleValue
        }),
    )
    database.modules = database.modules.filter(
        (moduleValue) => moduleValue !== null && moduleValue !== undefined,
    )

    database.personas = (database.personas ?? [])
        .map((persona) => {
            persona.id ??= uuidv4()
            return persona
        })
        .filter((persona) => persona !== null && persona !== undefined)

    if (!database.formatversion) {
        const cleanAssetPath = (value: string) => {
            if (value.startsWith('assets') || value.length < 3) return value
            return 'assets/' + value.replace(/\\/g, '/').split('assets/')[1] || value
        }
        database.customBackground = cleanAssetPath(database.customBackground)
        database.userIcon = cleanAssetPath(database.userIcon)
        for (const group of database.moduleFolders ?? []) {
            if (group?.imgFile) group.imgFile = cleanAssetPath(group.imgFile)
        }
        for (const preset of database.appearancePresets ?? []) {
            if (preset?.customBackground) {
                preset.customBackground = cleanAssetPath(preset.customBackground)
            }
        }
        for (const character of database.characters) {
            if (character.image) character.image = cleanAssetPath(character.image)
            for (const emotionImage of character.emotionImages ?? []) {
                if (emotionImage?.length >= 2) emotionImage[1] = cleanAssetPath(emotionImage[1])
            }
        }
        database.formatversion = 2
    }
    if (database.formatversion < 3) {
        for (const character of database.characters) {
            if (character.sdData == null) {
                character.sdData = defaultSdDataFunc()
            }
        }
        database.formatversion = 3
    }
    if (database.formatversion < 4) database.formatversion = 4
    if (database.formatversion < 5) {
        if (database.loreBookToken < 8000) database.loreBookToken = 8000
        database.formatversion = 5
    }
    database.characterOrder ??= []
    if (database.mainPrompt === oldMainPrompt) database.mainPrompt = defaultMainPrompt
    if (database.mainPrompt === oldJailbreak) database.mainPrompt = defaultJailbreak

    const now = options.now ?? Date.now()
    database.characters = database.characters.filter((character) => {
        if (!character.trashTime) return true
        return character.trashTime + 1000 * 60 * 60 * 24 * 3 >= now
    })
    return database
}

export function assignIds(database: Database, createId: () => string = uuidv4): Database {
    const assignedIds = new Set<string>()
    const nextUniqueId = () => {
        let id = createId()
        while (!id || assignedIds.has(id)) id = createId()
        return id
    }
    for (const character of database.characters) {
        if (!character.chaId || assignedIds.has(character.chaId)) {
            if (character.chaId) {
                console.warn(`Duplicate chaId found: ${character.chaId}. Assigning new ID.`)
            }
            character.chaId = nextUniqueId()
        }
        assignedIds.add(character.chaId)
        for (const chat of character.chats) {
            if (!chat.id || assignedIds.has(chat.id)) {
                if (chat.id) console.warn(`Duplicate chat ID found: ${chat.id}. Assigning new ID.`)
                chat.id = nextUniqueId()
            }
            assignedIds.add(chat.id)
        }
    }
    return database
}

export function checkCharOrder(database: Database): Database {
    database.characterOrder ??= []
    const ordered = new Set<string>()
    for (const entry of database.characterOrder) {
        if (typeof entry === 'string') ordered.add(entry)
        else if (entry) for (const id of entry.data) ordered.add(id)
    }
    const characterIds = new Set<string>()
    for (const character of database.characters) {
        // The sidebar order leaves out trashed characters and the playground
        // character, which opens from the Playground menu.
        if (character.trashTime || isPlaygroundCharacter(character)) continue
        characterIds.add(character.chaId)
        if (!ordered.has(character.chaId)) database.characterOrder.push(character.chaId)
    }

    for (let index = 0; index < database.characterOrder.length; index++) {
        const entry = database.characterOrder[index]
        if (typeof entry === 'string') {
            if (!characterIds.has(entry)) {
                database.characterOrder.splice(index, 1)
                index--
            }
            continue
        }
        if (!entry || entry.data.length === 0) {
            database.characterOrder.splice(index, 1)
            index--
            continue
        }
        for (let folderIndex = 0; folderIndex < entry.data.length; folderIndex++) {
            if (!characterIds.has(entry.data[folderIndex])) {
                entry.data.splice(folderIndex, 1)
                folderIndex--
            }
        }
    }
    const unique = uniqueCharacterOrder(database.characterOrder)
    if (unique !== database.characterOrder) database.characterOrder = unique
    return database
}

/** Prepares a copy of a database the caller keeps, leaving the input unchanged. */
export async function prepareDatabaseForPersistence(
    input: Database,
    options: DatabasePreparationOptions = {},
): Promise<Database> {
    const database = canonicalClone(input)
    await prepareDetachedDatabase(database, options)
    return database
}

/**
 * Prepares a database the caller hands over, such as one just read from the store, in place.
 * The caller does not use the input again, so a failure leaves nothing to restore.
 */
export async function prepareDatabaseForBootstrap(
    database: Database,
    options: DatabasePreparationOptions = {},
): Promise<Database> {
    await prepareDetachedDatabase(database, options)
    return database
}

async function prepareDetachedDatabase(
    database: Database,
    options: DatabasePreparationOptions,
): Promise<void> {
    normalizeDatabaseDefaults(database)
    await checkNewFormat(database, { now: options.now })
    assignIds(database, options.createId)
    checkCharOrder(database)
}

/**
 * Prepares a root the caller hands over, such as one just read from the store, for the working
 * set. Its values are normalized in place and become the prepared root's.
 */
export async function preparePersistentRootForWorkingSet(
    input: PersistentRoot,
    options: Pick<DatabasePreparationOptions, 'now'> = {},
): Promise<PersistentRoot> {
    const initialFormatVersion = input.formatversion
    const hasPendingCharacterMigration = !initialFormatVersion || initialFormatVersion < 3
    // An order saved by an earlier version can list the playground character,
    // which the sidebar leaves out.
    const characterOrder: NonNullable<PersistentRoot['characterOrder']> = []
    for (const entry of input.characterOrder ?? []) {
        if (typeof entry === 'string') {
            if (entry !== PLAYGROUND_CHARACTER_ID) characterOrder.push(entry)
        } else if (entry?.data?.includes(PLAYGROUND_CHARACTER_ID)) {
            characterOrder.push({ ...entry, data: entry.data.filter((id) => id !== PLAYGROUND_CHARACTER_ID) })
        } else {
            characterOrder.push(entry)
        }
    }
    const candidate = {
        ...input,
        botPresets: [],
        characters: [],
    } as Database

    normalizeDatabaseDefaults(candidate)
    await checkNewFormat(candidate, { now: options.now })
    if (hasPendingCharacterMigration) {
        if (initialFormatVersion === undefined) {
            delete (candidate as Partial<Database>).formatversion
        } else {
            candidate.formatversion = initialFormatVersion
        }
    }
    candidate.characterOrder = uniqueCharacterOrder(characterOrder)

    const {
        characters: _characters,
        botPresets: _botPresets,
        pluginCustomStorage: _pluginCustomStorage,
        pluginStorageMeta: _pluginStorageMeta,
        ...root
    } = candidate
    return root
}
