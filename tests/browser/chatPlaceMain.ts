import '../../src/styles.css'
import { flushSync, mount } from 'svelte'
import ChatPlaceHost from './ChatPlaceHost.svelte'
import { PersistentConversationViewportSource, SynchronousSessionConversationViewportSource } from '../../src/ts/conversationViewportSource'
import { ActiveConversationSession } from '../../src/ts/storage/activeConversationSession'
import type { LiveChatParserProjectionResolver } from '../../src/ts/selectedConversationLiveParserProjection'
import type { character, Message } from '../../src/ts/storage/database.svelte'
import { chatScreenState } from '../../src/ts/ui/chatScreenState.svelte'

const query = new URLSearchParams(location.search)
let revision = 1
// With `?many` the chat is long, and the messages before its last two and around message 50 are low at first and grow later.
const growsLater = (index: number) => query.has('many') && (index >= 100 && index < 118 || index > 40 && index < 60 && index !== 50)
let rows: Message[] = Array.from({ length: query.has('many') ? 120 : 30 }, (_, index) => ({
    role: index % 2 ? 'char' : 'user', chatId: `message-${index}`,
    data: query.get('tall') === String(index) ? '500' : query.get('late') === String(index) ? '300+400' : growsLater(index) ? '60+400' : query.get('picture') === String(index) ? '60+1500' : '300',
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
// With `?slow=last` the messages of the page are drawn one after another, the last one last, with `?slow=first` the last one first.
const slow = query.get('slow')
let drawLast: (() => void) | undefined
let held: Promise<void> | undefined
const resolver = slow ? { resolve: async ({ row, totalMessages }) => {
    const above = totalMessages - 1 - row.absoluteIndex
    await new Promise(resolve => setTimeout(resolve, slow === 'last' ? Math.max(0, 150 - above * 50) : Math.min(150, above * 50)))
    if (!above && totalMessages > other.length) await held
    return { kind: 'bounded' } as Awaited<ReturnType<LiveChatParserProjectionResolver['resolve']>>
} } satisfies LiveChatParserProjectionResolver : undefined
const host = mount(ChatPlaceHost, { target: document.querySelector('main')!, props: {
    owner, resolver, source: session ? new SynchronousSessionConversationViewportSource({ session, captureCurrent: () => ({ character: owner, conversation }) }) : source,
} })

export const chatPlace = {
    get list() {
        return document.querySelector<HTMLElement>('.default-chat-screen')!
    },
    /** Gives the input below the messages the given height. */
    growInput: (height: number) => flushSync(() => host.growInput(height)),
    jump: (to: number | 'latest message' | 'bottom') => host.jump(to),
    /** Opens another chat, and this one again. */
    async reopen() {
        host.open(1, openSource('other-chat', () => other))
        while (chatPlace.list.querySelectorAll('[data-message]').length !== 1) await new Promise(resolve => requestAnimationFrame(resolve))
        chatPlace.comeBack()
    },
    /** Leaves the last message undrawn until `drawLast` is called. */
    holdLast() {
        held = new Promise(resolve => { drawLast = resolve })
    },
    drawLast() {
        held = undefined
        drawLast?.()
    },
    /** Shows another screen, as the settings do. */
    leave: () => flushSync(() => host.leave()),
    /** Opens this chat. */
    comeBack() {
        source = openSource()
        flushSync(() => host.open(0, source))
    },
    /** Changes the last message where it is. `60+800` is one that grows by 800 px later. */
    changeLast(height: number | string) {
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
