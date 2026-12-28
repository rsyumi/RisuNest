import '../../src/styles.css'
import { mount } from 'svelte'
import ChatPlaceHost from './ChatPlaceHost.svelte'
import { PersistentConversationViewportSource, SynchronousSessionConversationViewportSource } from '../../src/ts/conversationViewportSource'
import { ActiveConversationSession } from '../../src/ts/storage/activeConversationSession'
import type { character, Message } from '../../src/ts/storage/database.svelte'
import { chatScreenState } from '../../src/ts/ui/chatScreenState.svelte'

const list = document.createElement('div')
list.className = 'h-full w-full flex flex-col-reverse overflow-y-auto relative default-chat-screen'
document.querySelector('main')!.append(list)
const input = document.createElement('div')
input.style.cssText = 'flex-shrink: 0; height: 0'
list.append(input)

const query = new URLSearchParams(location.search)
let revision = 1
let rows: Message[] = Array.from({ length: 30 }, (_, index) => ({
    role: index % 2 ? 'char' : 'user', chatId: `message-${index}`,
    data: query.get('tall') === String(index) ? '500' : query.get('late') === String(index) ? '300+400' : '300',
}))
/** The product makes a source each time a chat is opened. */
const openSource = (conversationId = 'synthetic-chat', messages = () => rows) => new PersistentConversationViewportSource({
    reader: { readConversationWindow: async ({ characterId, conversationId, startIndex, limit }) => ({ revision, value: {
        characterId, conversationId, startIndex, endIndex: Math.min(messages().length, startIndex + limit), totalMessages: messages().length,
        messages: messages().slice(startIndex, startIndex + limit), hasMoreBefore: startIndex > 0, hasMoreAfter: startIndex + limit < messages().length,
    } }) },
    characterId: 'synthetic-character', conversationId, revision, totalMessages: messages().length, rowBudget: 64,
})
const other: Message[] = [{ role: 'char', data: '300', chatId: 'other-message' }]
let source = openSource()
const owner = { type: 'character', name: 'Synthetic', chaId: 'synthetic-character', chatPage: 0, firstMessage: '', alternateGreetings: [],
    customscript: [], triggerscript: [], globalLore: [], additionalAssets: [], emotionImages: [],
    chats: ['synthetic-chat', 'other-chat'].map(id => ({ id, message: [], note: '', name: '', localLore: [] })) } as unknown as character
// With `?whole` the page holds the whole chat, and a changed message keeps its row.
const conversation = owner.chats[0]
const session = query.has('whole') ? new ActiveConversationSession({
    characterId: owner.chaId, conversationId: conversation.id!, conversation, storeRevision: revision, measureMessage: () => 1,
}) : null
if (session) conversation.message = rows
// With `?saved` the chat was left with the given message 50 px below the top.
if (query.has('saved')) chatScreenState.writeAnchor({ characterId: owner.chaId, conversationId: conversation.id! },
    { index: Number(query.get('saved')), messageId: undefined, relativeOffset: 50, latest: false })
const host = mount(ChatPlaceHost, { target: list, props: {
    owner, source: session ? new SynchronousSessionConversationViewportSource({ session, captureCurrent: () => ({ character: owner, conversation }) }) : source,
} })

export const chatPlace = {
    list,
    /** Gives the input below the messages the given height. */
    growInput(height: number) {
        input.style.height = `${height}px`
    },
    jumpToLatest: () => host.jumpToLatest(),
    /** Opens another chat, and this one again. */
    async reopen() {
        host.open(1, openSource('other-chat', () => other))
        while (list.querySelectorAll('[data-message]').length !== 1) await new Promise(resolve => requestAnimationFrame(resolve))
        source = openSource()
        host.open(0, source)
    },
    /** Changes the last message where it is. */
    changeLast(height: number) {
        session!.replaceRange(session!.positionAt(29), 1, [{ ...rows[29], data: String(height) }])
    },
    /** Stores the chat without the message that stands at the given index. */
    remove(index: number) {
        rows = rows.toSpliced(index, 1)
        source.installProjection(++revision, rows.length, true)
    },
    /** Stores the chat with another message of the given height. */
    append(id: string, height: number) {
        rows = [...rows, { role: 'char', data: String(height), chatId: id } as Message]
        source.installProjection(++revision, rows.length, true)
    },
    /** Stores the chat with its last message removed or replaced by one of the given height. */
    replaceLast(id: string, height?: number) {
        rows = [...rows.filter(({ chatId }) => chatId !== id).slice(0, 29), ...height === undefined ? [] : [{ role: 'char', data: String(height), chatId: id } as Message]]
        source.installProjection(++revision, rows.length, true)
    },
}
declare global { interface Window { chatPlace: typeof chatPlace } }
window.chatPlace = chatPlace
