import { describe, expect, it, vi } from 'vitest'

import { ActiveConversationSession } from '../storage/activeConversationSession'
import type { WindowedConversationMutationController } from '../storage/activeWorkingSet.svelte'
import type { Chat, Message } from '../storage/database.svelte'
import { diffHistoryWindow, openHistoryWindowCopy, writeHistoryWindow } from './historyWindowWrite'
import { captureGenerationConversationOperation } from './generationConversationOperation'
import { conversationFieldsOf, createHistoryWindowController } from './historyWindowController'

const message = (data: string): Message => ({ role: 'user', data, chatId: `id-${data}` })
const list = (...values: string[]) => values.map(message)

function controllerFor(messages: Message[]) {
    const chat: Chat = { id: 'conversation-a', name: '', note: '', localLore: [], message: messages }
    const applyRange = vi.fn((start: number, deleteCount: number, replacement: readonly Message[]) => {
        chat.message.splice(start, deleteCount, ...structuredClone([...replacement]))
        return true
    })
    const controller: WindowedConversationMutationController = {
        chat,
        absoluteStartIndex: 40,
        isCurrent: () => true,
        applyRange,
        release() {},
    }
    return { controller, applyRange, chat }
}

describe('diffHistoryWindow', () => {
    it('finds no change between equal windows', () => {
        expect(diffHistoryWindow(list('a', 'b'), list('a', 'b'))).toBeNull()
        expect(diffHistoryWindow([], [])).toBeNull()
    })

    it('reduces an edit, insert, removal and append to one range that ends the window when the count changes', () => {
        expect(diffHistoryWindow(list('a', 'b', 'c'), list('a', 'x', 'c'))).toEqual({
            start: 1, deleteCount: 1, messages: list('x'),
        })
        expect(diffHistoryWindow(list('a', 'c'), list('a', 'b', 'c'))).toEqual({
            start: 1, deleteCount: 1, messages: list('b', 'c'),
        })
        expect(diffHistoryWindow(list('a', 'b', 'c'), list('a', 'c'))).toEqual({
            start: 1, deleteCount: 2, messages: list('c'),
        })
        expect(diffHistoryWindow(list('a'), list('a', 'b'))).toEqual({
            start: 1, deleteCount: 0, messages: list('b'),
        })
        expect(diffHistoryWindow(list('a', 'b', 'c', 'd'), list('x', 'b', 'c', 'y'))).toEqual({
            start: 0, deleteCount: 4, messages: list('x', 'b', 'c', 'y'),
        })
    })

    it('compares message contents, not identity', () => {
        expect(diffHistoryWindow(list('a'), structuredClone(list('a')))).toBeNull()
    })
})

describe('writeHistoryWindow', () => {
    it('refuses an older draft after an accepted metadata-only write', () => {
        const base = controllerFor(list('a', 'b'))
        const controller = createHistoryWindowController({
            captureWindowed: () => base.controller,
            captureSession: () => null,
            getCurrentSession: () => null,
            readLiveMetadata: () => base.chat,
        }, base.chat, 40, base.controller)
        const copy = openHistoryWindowCopy(controller)
        copy.chat.scriptstate = { $value: 'stale' }
        controller.chat.scriptstate = { $value: 'newer' }
        expect(controller.applyRange(0, 0, [], 'update-metadata')).toBe(true)
        expect(copy.commit()).toBe(false)
        expect(controller.chat.scriptstate).toEqual({ $value: 'newer' })
        controller.release()
    })

    it.each(['deleted', 'duplicate', 'replaced', 'missing-id'] as const)(
        'rejects an owned receipt with a %s output target', (change) => {
            const base = controllerFor(list('a', 'b'))
            if (change === 'missing-id') delete base.chat.message[1].chatId
            const controller = { ...base.controller, reconcileMetadata: () => true }
            const output = captureGenerationConversationOperation({
                session: null, getCurrentSession: () => null,
                chat: base.chat, getCurrentChat: () => base.chat,
                windowedController: controller, continueLast: true,
            })
            const accepted: boolean[] = []
            const copy = openHistoryWindowCopy(controller, (receipt) => accepted.push(output.acceptCommit(receipt)))
            if (change === 'deleted') copy.chat.message.pop()
            if (change === 'duplicate') copy.chat.message.push({ ...copy.chat.message[1] })
            if (change === 'replaced') copy.chat.message[1] = { ...copy.chat.message[1] }
            expect(copy.commit()).toBe(true)
            expect(accepted).toEqual([false])
            expect(output.commitData('wrong target')).toBe(false)
        },
    )

    it('refuses a draft after an unrelated controller write', () => {
        const base = controllerFor(list('a', 'b'))
        const controller = { ...base.controller, reconcileMetadata: () => true }
        const observer = vi.fn()
        const copy = openHistoryWindowCopy(controller, observer)
        controller.applyRange(0, 1, list('newer'), 'edit')
        copy.chat.message[0].data = 'stale'
        expect(copy.commit()).toBe(false)
        expect(base.chat.message[0].data).toBe('newer')
        expect(observer).not.toHaveBeenCalled()
    })

    it('writes nothing when the window is unchanged', () => {
        const { controller, applyRange } = controllerFor(list('a', 'b'))

        expect(writeHistoryWindow(controller, list('a', 'b'))).toBe(true)
        expect(applyRange).not.toHaveBeenCalled()
    })

    it('writes the changed range with a matching command', () => {
        const edit = controllerFor(list('a', 'b'))
        expect(writeHistoryWindow(edit.controller, list('a', 'x'))).toBe(true)
        expect(edit.applyRange).toHaveBeenCalledWith(1, 1, list('x'), 'edit')

        const append = controllerFor(list('a'))
        expect(writeHistoryWindow(append.controller, list('a', 'b'))).toBe(true)
        expect(append.applyRange).toHaveBeenCalledWith(1, 0, list('b'), 'append')

        const removal = controllerFor(list('a', 'b', 'c'))
        expect(writeHistoryWindow(removal.controller, list('c'))).toBe(true)
        expect(removal.applyRange).toHaveBeenCalledWith(0, 3, list('c'), 'replace-range')
        expect(removal.chat.message).toEqual(list('c'))
    })

    it('reports a refused write', () => {
        const { controller, applyRange } = controllerFor(list('a'))
        applyRange.mockReturnValueOnce(false)

        expect(writeHistoryWindow(controller, list('b'))).toBe(false)
    })
})

describe('a window copy committed after another writer changed the conversation', () => {
    function sessionWindow(messages: Message[], start: number) {
        const conversation: Chat = { id: 'conversation-a', name: '', note: '', localLore: [], message: messages }
        const session = new ActiveConversationSession({
            characterId: 'character-a', conversationId: 'conversation-a', conversation, storeRevision: 7,
        })
        const { message: all, ...metadata } = conversation
        const chat: Chat = { ...structuredClone(metadata), message: structuredClone(all.slice(start)) }
        const controller = createHistoryWindowController({
            captureWindowed: () => null,
            captureSession: () => ({ session, conversation }),
            getCurrentSession: () => session,
            readLiveMetadata: () => conversationFieldsOf(conversation),
        }, chat, start)
        const stored = () => conversation.message.map(row => row.data)
        return { session, conversation, controller, stored }
    }

    it('stores field edits and added messages on the messages that have their IDs', async () => {
        const { session, conversation, controller, stored } = sessionWindow(list('a', 'b', 'c', 'd'), 2)
        const copy = openHistoryWindowCopy(controller)
        copy.chat.message[0].data = 'c edited'
        copy.chat.message[1].data = 'd edited'
        copy.chat.message.push(message('added'))
        copy.chat.scriptstate = { $script: 'set' }

        // The window's first message moves and gains a field, its second is removed, and a message is added.
        session.replaceRange(session.positionAt(0), 0, [message('inserted')])
        session.edit(session.locate(3), { ...conversation.message[3], name: 'renamed' })
        session.delete(session.locate(4))
        session.append(message('other'))
        conversation.note = 'live note'

        expect(copy.commit()).toBe(false)
        expect(await copy.commitFollowing()).toBe(true)
        expect(stored()).toEqual(['inserted', 'a', 'b', 'c edited', 'other', 'added'])
        expect(conversation.message[3]).toMatchObject({ chatId: 'id-c', name: 'renamed' })
        expect(conversation.scriptstate).toEqual({ $script: 'set' })
        expect(conversation.note).toBe('live note')
        controller.release()
    })

    it('keeps a window that is still current on its first message and reports where its messages are', async () => {
        const { session, conversation, controller, stored } = sessionWindow(list('a', 'b', 'c'), 1)
        const remapped: Array<number | null | undefined> = []
        const copy = openHistoryWindowCopy(controller, (commit) => {
            remapped.push(commit.remapWindowTarget?.(controller, copy.chat.message[1]))
        })
        copy.chat.message[1].data = 'c edited'
        copy.chat.message.push(message('added'))

        // Stored fields of the same messages arrive, which the window follows.
        expect(session.adoptPersistedMetadata({
            ...conversation,
            message: conversation.message.map((row) => ({ ...row, pluginMetadata: 'stored' })),
        }, 8)).toBe(true)

        expect(await copy.commitFollowing()).toBe(true)
        expect(stored()).toEqual(['a', 'b', 'c edited', 'added'])
        expect(controller.isCurrent()).toBe(true)
        expect(controller.chat.message).toEqual(conversation.message.slice(1))
        expect(controller.chat.message[1]).toMatchObject({ data: 'c edited', pluginMetadata: 'stored' })
        expect(remapped).toEqual([1])
        controller.release()
    })

    it.each([false, true])('edits a message without an ID only at its unchanged position (list changed: %s)', async (changed) => {
        const messages = list('a', 'b', 'c')
        delete messages[1].chatId
        const { session, conversation, controller, stored } = sessionWindow(messages, 1)
        const copy = openHistoryWindowCopy(controller)
        copy.chat.message[0].data = 'b edited'

        if (changed) session.replaceRange(session.positionAt(0), 0, [message('inserted')])
        else session.edit(session.locate(2), { ...conversation.message[2], data: 'c by other' })

        expect(await copy.commitFollowing()).toBe(true)
        expect(stored()).toEqual(changed ? ['inserted', 'a', 'b', 'c'] : ['a', 'b edited', 'c by other'])
        controller.release()
    })

    it('refuses a copy that removed a message', async () => {
        const { session, conversation, controller, stored } = sessionWindow(list('a', 'b', 'c'), 1)
        const copy = openHistoryWindowCopy(controller)
        copy.chat.message[0].data = 'b edited'
        copy.chat.message.pop()

        session.edit(session.locate(0), { ...conversation.message[0], data: 'a by other' })

        expect(await copy.commitFollowing()).toBe(false)
        expect(stored()).toEqual(['a by other', 'b', 'c'])
        controller.release()
    })
})
