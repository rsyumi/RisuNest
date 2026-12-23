import { expect, it } from 'vitest'
import type { Chat, Message } from './storage/database.svelte'
import type { WindowedConversationMutationController } from './storage/activeWorkingSet.svelte'
import { generateResponseCandidate } from './durableReroll'
import { trackRerollOutput } from './responseVariants'

const message = (data: string, role: Message['role'] = 'char'): Message => ({ data, role, chatId: `message:${data}` })

it.each([true, false])('writes the candidates of a reactive chat as plain data when a former response was put back, generation succeeds=%s', async success => {
    let serial = 0
    const chat = $state<Chat>({ id: 'chat', name: 'Synthetic', note: '', localLore: [], message: [message('question', 'user'), message('original')] })
    expect(() => structuredClone(chat.message)).toThrow()
    // Accepts only rows that can be cloned, like a store write.
    const writer = {
        applyRange(start: number, deleteCount: number, rows: readonly Message[]) {
            chat.message.splice(start, deleteCount, ...structuredClone([...rows]))
            return true
        },
    } as unknown as WindowedConversationMutationController
    let generate = async () => {
        trackRerollOutput(chat, message('new'))
        chat.message.push(message('new'))
        return true
    }
    const reroll = () => generateResponseCandidate({
        chat, session: () => writer, isCurrent: () => true, aborted: () => false, flush: async () => {},
        createId: () => `id-${++serial}`, generate: () => generate(),
    })
    expect(await reroll()).toBe(true)
    const copy = $state.snapshot(chat.message[1]) as Message
    copy.responseVariants!.candidates[0].messages[0].data = 'edited'
    if (!success) copy.disabled = true
    generate = async () => {
        chat.message.push(copy)
        if (success) {
            trackRerollOutput(chat, message('later'))
            chat.message.push(message('later'))
        }
        return success
    }
    expect(await reroll()).toBe(success)

    const texts = chat.message.flatMap(row => row.responseVariants?.candidates ?? []).flatMap(({ messages }) => messages.map(row => row.data))
    expect(texts).toEqual(success ? ['original', 'new', 'edited', 'new', 'later'] : ['original', 'new', 'edited', 'new'])
})
