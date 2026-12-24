import { coldStorageHeader } from '../process/coldstorageData'
import type { Database } from './database.svelte'

/**
 * Empties what refers to cold data the import could not read, so no reference is stored as a message.
 * Returns how many characters and chats that left without their data.
 */
export function omitUnavailableColdData(database: Pick<Database, 'characters'>): number {
    let omitted = 0
    for (const character of database.characters) {
        if (character.coldstorage) omitted += 1
        delete character.coldstorage
        delete character.coldStoragedChats
        for (const chat of character.chats ?? []) {
            const data: unknown = chat?.message?.[0]?.data
            if (typeof data !== 'string' || !data.startsWith(coldStorageHeader)) continue
            chat.message = []
            omitted += 1
        }
    }
    return omitted
}
