import type { Message } from '../storage/database.svelte'

/** How many writes in a row an `@@inject` rule of a display may make over one message. */
const REWRITES = 10
const REMEMBERED_ROWS = 256
/** The rows whose text a display wrote, with the number of writes that led to it. */
const rewritten = new Map<string, { text: string, writes: number }>()

/**
 * Whether a display may write `data` over the message it shows. The write displays the message again, so rules whose
 * text differs on every pass would never come to rest. An edit by anything else starts the count again.
 */
export function admitDisplayEdit(
    characterId: string, conversationId: string | undefined, index: number, message: Pick<Message, 'chatId' | 'data'>, data: string,
): boolean {
    const key = JSON.stringify([characterId, conversationId, message.chatId ?? index])
    const last = rewritten.get(key)
    if (message.data === data) {
        rewritten.delete(key)
        return false
    }
    const writes = last?.text === message.data ? last.writes : 0
    if (writes >= REWRITES) return false
    rewritten.delete(key)
    rewritten.set(key, { text: data, writes: writes + 1 })
    if (rewritten.size > REMEMBERED_ROWS) rewritten.delete(rewritten.keys().next().value!)
    return true
}
