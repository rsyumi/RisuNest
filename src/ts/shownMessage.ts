import isEqual from 'lodash/isEqual'
import type { Message } from './storage/database.svelte'

/**
 * Whether `message` still holds the text an editor or a row action started from.
 * The buttons beside an open editor change other fields, and a save keeps those.
 */
export function holdsShownText(message: Readonly<Message>, shown: Readonly<Message>): boolean {
    if (shown.chatId) return message.chatId === shown.chatId && message.data === shown.data
    // An edit gives a message without an ID one.
    return isEqual({ ...message, chatId: null, disabled: null }, { ...shown, chatId: null, disabled: null })
}
