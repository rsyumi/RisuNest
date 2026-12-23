import {
    changeChar,
    characterFormatUpdate,
    commitDetachedCharacter,
    createBlankChar,
} from 'src/ts/characters'
import type { character } from 'src/ts/storage/database.svelte'
import {
    deactivateActiveWorkingSet,
    mutatePersistentCharacterDetail,
} from 'src/ts/storage/persistentDataRuntime.svelte'
import { alertStore, DBState, selectedCharID } from 'src/ts/stores.svelte'
import { findCharacterIndexbyId } from 'src/ts/util'
import { get } from 'svelte/store'
import { doingChat } from 'src/ts/process/generationState'
import { language } from 'src/lang'
import { backgroundErrorMessage } from 'src/ts/storage/backgroundErrorMessage'
import { PLAYGROUND_CHARACTER_ID } from 'src/ts/playgroundCharacter'
import { trackClosing } from 'src/ts/ui/navigationActivity'

// Leaving a conversation is refused while a response is being generated. The
// control that triggered it would otherwise look broken, so say why. The toast
// is published through the store directly because importing src/ts/alert here
// would pull the whole database module graph into every navigation entry point.
function reportBlockedNavigation(): false {
    if (get(doingChat)) {
        alertStore.set({
            type: 'toast',
            msg: language.navigationBlockedWhileGenerating,
        })
    }
    return false
}

/** Closes the open character. A press on it meanwhile keeps it open, unless `confirmed` work needs it closed. */
export async function clearCharacterSelection(confirmed = false): Promise<boolean> {
    try {
        const close = deactivateActiveWorkingSet()
        if (!await (confirmed ? close : trackClosing(close))) return reportBlockedNavigation()
        selectedCharID.set(-1)
        return true
    } catch (error) {
        const { alertError } = await import('src/ts/alert')
        alertError(backgroundErrorMessage(error))
        return false
    }
}

function applyPlaygroundFields(value: character): character {
    value.utilityBot = true
    value.name = 'assistant'
    value.firstMessage = '{{none}}'
    return value
}

export async function activatePlaygroundCharacter(): Promise<boolean> {
    let characterIndex = findCharacterIndexbyId(PLAYGROUND_CHARACTER_ID)
    if (characterIndex === -1) {
        const value = createBlankChar()
        value.chaId = PLAYGROUND_CHARACTER_ID
        await commitDetachedCharacter(
            characterFormatUpdate(applyPlaygroundFields(value)) as character,
            'create-playground-character',
        )
        characterIndex = findCharacterIndexbyId(PLAYGROUND_CHARACTER_ID)
    } else if (DBState.db.characters[characterIndex].trashTime !== undefined) {
        // Character lists leave this character out, so the trash tab cannot
        // restore it. Opening the playground chat does instead.
        try {
            await mutatePersistentCharacterDetail(
                PLAYGROUND_CHARACTER_ID,
                'restore-playground-character',
                ({ character }) => {
                    delete character.trashTime
                },
            )
        } catch (error) {
            const { alertError } = await import('src/ts/alert')
            alertError(backgroundErrorMessage(error))
            return false
        }
        characterIndex = findCharacterIndexbyId(PLAYGROUND_CHARACTER_ID)
    }
    if (characterIndex === -1 || !await changeChar(characterIndex, { normalize: applyPlaygroundFields })) {
        return reportBlockedNavigation()
    }
    return true
}
