import { describe, expect, it } from 'vitest'
import type { Chat, Message } from './storage/database.svelte'
import {
    generateResponseCandidate,
    generateWindowedResponseCandidate,
    moveResponseCandidate,
    moveWindowedResponseCandidate,
    recoverInterruptedReroll,
    type OpenResponseTail,
} from './durableReroll'
import { attachHistoryWindow } from './process/historyWindowIndex'
import { captureGenerationConversationOperation } from './process/generationConversationOperation'
import { ActiveConversationSession } from './storage/activeConversationSession'
import { captureResponseVariants, projectResponseVariant, recoverRerollMessages, rerollAfterPluginRanges, trackRerollOutput } from './responseVariants'

const message = (data: string, role: Message['role'] = 'char', saying = 'bot'): Message => ({
    data,
    role,
    saying,
    chatId: `message:${data}`,
})
function fixture(messages = [message('question', 'user'), message('original')]) {
    let serial = 0
    const chat: Chat = { id: 'chat', message: messages, name: 'Synthetic', note: '', localLore: [] }
    let persisted = structuredClone(chat)
    const options = {
        chat,
        session: () => null,
        isCurrent: () => true,
        createId: () => `id-${++serial}`,
        flush: async () => {
            persisted = structuredClone(chat)
        },
        aborted: () => false,
        generate: async () => {
            const output = message('new')
            trackRerollOutput(chat, output)
            chat.message.push(output)
            return true
        },
    }
    return { chat, options, persisted: () => persisted }
}

describe('durable response candidates', () => {
    it.each([true, false])('keeps the surviving prefix after the reroll anchor is deleted, generation succeeds=%s', async success => {
        const f = fixture([message('old', 'user'), message('keep', 'user'), message('question', 'user'), message('original')])
        f.options.generate = async () => {
            const output = message('next')
            trackRerollOutput(f.chat, output)
            f.chat.message.push(output)
            f.chat.message.splice(2, 1)
            f.chat.message[0] = message('earlier', 'user')
            return success
        }
        expect(await generateResponseCandidate(f.options)).toBe(success)
        expect(f.persisted().message.map(row => row.data)).toEqual(['earlier', 'keep', success ? 'next' : 'original'])
        if (success) {
            expect(f.persisted().message.at(-1)?.responseVariants?.candidates.at(-1)?.messages.map(row => row.data)).toEqual(['next'])
            expect(moveResponseCandidate(f.chat, null, -1, f.options.createId)).toBe(true)
            expect(f.chat.message.map(row => row.data)).toEqual(['earlier', 'keep', 'original'])
        }
    })

    it('continues against the published conversation after a checkpoint replaces its working copy', async () => {
        const f = fixture()
        let current = f.chat
        let saved = structuredClone(current)
        let checkpoints = 0
        await generateResponseCandidate({
            ...f.options,
            currentChat: () => current,
            flush: async () => {
                saved = structuredClone(current)
                if (++checkpoints === 1) current = structuredClone(current)
            },
            generate: async () => {
                const output = message('published result')
                trackRerollOutput(current, output)
                current.message.push(output)
                return true
            },
        })
        expect(saved.message.at(-1)?.data).toBe('published result')
        expect(saved.message.at(-1)?.responseVariants?.candidates).toHaveLength(2)
        expect(saved.rerollRecovery).toBeUndefined()
    })

    it('checkpoints the original before truncation and persists every candidate across reopen', async () => {
        const f = fixture()
        const generate = f.options.generate
        f.options.generate = async () => {
            expect(f.persisted().message.at(-1)?.data).toBe('original')
            expect(f.persisted().rerollRecovery?.original[0].data).toBe('original')
            return generate()
        }
        expect(await generateResponseCandidate(f.options)).toBe(true)
        expect(Object.hasOwn(f.chat, 'rerollRecovery')).toBe(false)
        const reopened = structuredClone(f.persisted())
        expect(reopened.rerollRecovery).toBeUndefined()
        expect(reopened.message.at(-1)?.responseVariants?.candidates).toHaveLength(2)
        expect(moveResponseCandidate(reopened, null, -1, f.options.createId)).toBe(true)
        expect(reopened.message.at(-1)?.data).toBe('original')
        expect(moveResponseCandidate(reopened, null, -1, f.options.createId)).toBe(false)
        expect(moveResponseCandidate(reopened, null, 1, f.options.createId)).toBe(true)
        expect(reopened.message.at(-1)?.data).toBe('new')
    })

    it.each(['fail', 'throw', 'abort', 'navigation', 'empty'] as const)(
        'retains the original selection after %s',
        async (kind) => {
            const f = fixture()
            f.options.generate = async () => {
                const output = message(kind === 'empty' ? '' : 'partial')
                trackRerollOutput(f.chat, output)
                f.chat.message.push(output)
                if (kind === 'throw') throw new Error('synthetic failure')
                if (kind === 'abort') f.options.aborted = () => true
                if (kind === 'navigation') f.options.isCurrent = () => false
                return kind !== 'fail'
            }
            await generateResponseCandidate(f.options).catch(() => false)
            expect(f.chat.message.map((message) => message.data)).toEqual(['question', 'original'])
            expect(f.persisted().message.at(-1)?.data).toBe('original')
            expect(f.chat.message.at(-1)?.responseVariants?.candidates).toHaveLength(1)
        },
    )

    it('keeps an edit of a partial reply as the current candidate when the reroll breaks off', async () => {
        const f = fixture()
        f.options.generate = async () => {
            const output = message('partial')
            trackRerollOutput(f.chat, output)
            f.chat.message.push(output)
            f.chat.message.at(-1)!.data = 'independent plugin edit'
            await f.options.flush()
            return false
        }
        await generateResponseCandidate(f.options)
        expect(f.persisted().message.map((message) => message.data)).toEqual(['question', 'independent plugin edit'])
        expect(moveResponseCandidate(f.chat, null, -1, f.options.createId)).toBe(true)
        expect(f.chat.message.map((message) => message.data)).toEqual(['question', 'original'])
    })

    it.each([
        [true, []], [false, []], [true, ['line']],
    ])('keeps an edited part and its continuation when the app closes before the reroll ends, new ID=%s, after %j', async (renamed, lines) => {
        const f = fixture()
        const closed: Chat[] = []
        f.options.generate = async () => {
            const [reply] = [...lines, 'partial'].map(data => captureGenerationConversationOperation({
                chat: f.chat, getCurrentChat: () => f.chat, session: null, getCurrentSession: () => null, append: message(data),
            })).slice(-1)
            f.chat.message.at(-1)!.data = 'edited'
            closed.push(structuredClone(f.chat))
            for (const data of ['edited mo', 'edited more']) {
                expect(reply.commitMessage({ ...reply.snapshot()!, data, chatId: renamed ? 'continued' : reply.messageId })).toBe(true)
                closed.push(structuredClone(f.chat))
            }
            return false
        }
        await generateResponseCandidate(f.options)
        for (const [index, chat] of closed.entries()) {
            expect(recoverInterruptedReroll(chat, null)).toBe(true)
            expect(chat.message.map(row => row.data)).toEqual(['question', ...lines, ['edited', 'edited mo', 'edited more'][index]])
            expect(moveResponseCandidate(chat, null, -1, f.options.createId)).toBe(true)
            expect(chat.message.map(row => row.data)).toEqual(['question', 'original'])
        }
    })

    it('recovers after restart in the middle of streaming', async () => {
        const f = fixture()
        let crashed: Chat
        f.options.generate = async () => {
            const output = message('partial')
            trackRerollOutput(f.chat, output)
            f.chat.message.push(output)
            crashed = structuredClone(f.chat)
            return false
        }
        await generateResponseCandidate(f.options)
        expect(recoverInterruptedReroll(crashed!, null)).toBe(true)
        expect(crashed!.message.map((message) => message.data)).toEqual(['question', 'original'])
        expect(recoverInterruptedReroll(crashed!, null)).toBe(false)
    })

    it.each([
        ['a single response', async () => {}],
        ['a response with candidates', async (f: ReturnType<typeof fixture>) => {
            expect(await generateResponseCandidate(f.options)).toBe(true)
        }],
    ] as const)('keeps a finished reroll of %s when its record is still there', async (_name, prepare) => {
        const f = fixture()
        await prepare(f)
        let record: Chat['rerollRecovery']
        f.options.generate = async () => {
            for (const data of ['first', 'second']) {
                const output = message(data)
                trackRerollOutput(f.chat, output)
                f.chat.message.push(output)
            }
            record = structuredClone(f.chat.rerollRecovery)
            return true
        }
        expect(await generateResponseCandidate(f.options)).toBe(true)
        const finished = structuredClone(f.chat)
        f.chat.rerollRecovery = record

        expect(recoverInterruptedReroll(f.chat, null)).toBe(true)
        expect(f.chat).toEqual(finished)
        expect(f.chat.message.map(row => row.data)).toEqual(['question', 'first', 'second'])
    })

    it.each<[string, (rows: Message[], former: Message) => Message[], string[], string[]]>([
        ['is removed', ([question]) => [question], ['question', 'new'], ['original', 'new']],
        ['gets another ID', ([question, partial]) => [question, { ...partial, chatId: 'other' }],
            ['question', 'new', 'partial'], ['original', 'new']],
        ['is removed with the message before it', () => [message('earlier', 'user'), message('later', 'user')],
            ['earlier', 'new', 'later'], ['original', 'new']],
        ['gives way to a copy of the former response', ([question], former) => [question, { ...former, chatId: 'other', responseVariants: undefined }],
            ['question', 'new'], ['original', 'new']],
        ['gives way to an edit of the former response', ([question], former) => [question, { ...former, data: 'edited', responseVariants: undefined }],
            ['question', 'edited'], ['original', 'new', 'edited']],
        ['gives way to an edit of the former response with its candidates', ([question], former) => [question, { ...former, data: 'edited' }],
            ['question', 'edited'], ['original', 'new', 'edited']],
        ['stays before another message of the same text', ([question, partial], former) => [question, partial, { ...former, chatId: 'other', responseVariants: undefined }],
            ['question', 'new', 'new'], ['original', 'new']],
        ['stays behind a copy of the former response', ([question, partial], former) => [question, former, partial],
            ['question', 'new'], ['original', 'new']],
        ['gives way to a switched off copy of the former response', ([question], former) => [question, { ...former, disabled: true }],
            ['question', 'new', 'new'], ['original', 'new']],
    ])('keeps the former response and its candidates once when the first message of an interrupted reply %s', async (_name, change, rows, candidates) => {
        const f = fixture()
        expect(await generateResponseCandidate(f.options)).toBe(true)
        const former = structuredClone(f.chat.message.at(-1)!)
        f.options.generate = async () => {
            const output = message('partial')
            trackRerollOutput(f.chat, output)
            f.chat.message.push(output)
            f.chat.message.splice(0, Infinity, ...change([...f.chat.message], former))
            return false
        }
        expect(await generateResponseCandidate(f.options)).toBe(false)

        const chat = f.persisted()
        expect(chat.rerollRecovery).toBeUndefined()
        expect(chat.message.map(row => row.data)).toEqual(rows)
        expect(chat.message.find(row => row.responseVariants)?.responseVariants?.candidates.map(({ messages }) => messages.map(row => row.data)))
            .toEqual(candidates.map(data => [data]))
        expect(new Set(chat.message.map(row => row.chatId)).size).toBe(rows.length)
        const groups = chat.message.flatMap(row => row.responseVariants?.groupId ?? [])
        expect(new Set(groups).size).toBe(groups.length)
    })

    it('keeps an edited copy of a former response of two messages whole', async () => {
        const variants = captureResponseVariants([message('a'), message('b')], () => 'former')
        const f = fixture([message('question', 'user'), ...projectResponseVariant(variants, 'former')])
        f.options.generate = async () => {
            const former = structuredClone(f.chat.rerollRecovery!.original)
            trackRerollOutput(f.chat, message('partial'))
            f.chat.message.push({ ...former[0], data: 'a edited' }, former[1])
            return false
        }
        expect(await generateResponseCandidate(f.options)).toBe(false)
        const rows = f.persisted().message
        expect(rows.map(row => row.data)).toEqual(['question', 'a edited', 'b'])
        expect(rows.at(-1)!.responseVariants!.candidates.map(({ messages }) => messages.map(row => row.data))).toEqual([['a', 'b'], ['a edited', 'b']])
    })

    it.each([
        ['after', true], ['after', false], ['before', true], ['before', false],
    ] as const)('keeps the rest of a reply whose first message is removed %s the next one came, generation succeeds=%s', async (when, success) => {
        const f = fixture()
        f.options.generate = async () => {
            const push = (data: string) => {
                trackRerollOutput(f.chat, message(data))
                f.chat.message.push(message(data))
            }
            push('first')
            if (when === 'before') f.chat.message.pop()
            push('second')
            if (when === 'after') f.chat.message.splice(1, 1)
            return success
        }
        await generateResponseCandidate(f.options)
        const rows = f.persisted().message
        expect(rows.map(row => row.data)).toEqual(['question', 'second'])
        expect(rows.at(-1)!.responseVariants!.candidates.map(({ messages }) => messages.map(row => row.data))).toEqual([['original'], ['second']])
    })

    it.each([true, false])('keeps a candidate edited in a copy of the former response put back meanwhile, generation succeeds=%s', async success => {
        const f = fixture()
        expect(await generateResponseCandidate(f.options)).toBe(true)
        const copy = structuredClone(f.chat.message.at(-1)!)
        copy.responseVariants!.candidates[0].messages[0].data = 'original edited'
        f.options.generate = async () => {
            f.chat.message.push(copy)
            trackRerollOutput(f.chat, message('later'))
            f.chat.message.push(message('later'))
            return success
        }
        expect(await generateResponseCandidate(f.options)).toBe(success)
        const texts = f.persisted().message.flatMap(row => row.responseVariants?.candidates ?? [])
            .map(({ messages }) => messages.map(row => row.data).join())
        expect(texts).toEqual(expect.arrayContaining(['original', 'new', 'original edited']))
        expect(new Set(texts).size).toBe(texts.length)
    })

    it.each([
        ['in front of', { data: 'edited' }, ['edited', 'new'], ['original']],
        ['switched off behind', { disabled: true }, ['new', 'original'], ['original', 'original']],
    ] as const)('gives a former response put back %s the new reply an ID of its own', async (place, fields, rows, former) => {
        const f = fixture()
        const generate = f.options.generate
        f.options.generate = async () => {
            const copy = { ...f.chat.rerollRecovery!.original[0], ...fields }
            if (place === 'in front of') f.chat.message.push(copy)
            await generate()
            if (place !== 'in front of') f.chat.message.push(copy)
            return true
        }
        expect(await generateResponseCandidate(f.options)).toBe(true)
        const ids = (messages: Message[]) => new Set(messages.map(row => row.chatId)).size
        const written = f.persisted().message
        expect(written.map(row => row.data)).toEqual(['question', ...rows])
        expect(ids(written)).toBe(3)
        expect(moveResponseCandidate(f.chat, null, -1, f.options.createId)).toBe(true)
        expect(f.chat.message.map(row => row.data)).toEqual(['question', ...former])
        expect(ids(f.chat.message)).toBe(1 + former.length)
    })

    it.each([
        ['a comment', { isComment: true }, true], ['a switched off message', { disabled: true }, true],
        ['a comment', { isComment: true }, false], ['a switched off message', { disabled: true }, false],
    ] as const)('leaves %s that a script put behind the reply out of the candidate %j, generation succeeds=%s', async (_name, fields, success) => {
        const f = fixture()
        f.options.generate = async () => {
            for (const row of [message('first'), { ...message('behind'), ...fields }]) {
                trackRerollOutput(f.chat, row)
                f.chat.message.push(row)
            }
            if (!success) f.chat.message[1] = { ...f.chat.message[1], data: 'first edited' }
            return success
        }
        expect(await generateResponseCandidate(f.options)).toBe(success)
        const reply = success ? 'first' : 'first edited'
        const rows = f.persisted().message
        expect(rows.map(row => [row.data, row.responseVariants?.candidates.length])).toEqual([['question', undefined], [reply, 2], ['behind', undefined]])
        expect(moveResponseCandidate(f.chat, null, -1, f.options.createId)).toBe(true)
        expect(f.chat.message.map(row => row.data)).toEqual(['question', 'original', 'behind'])
    })

    it('keeps a finished reply that a script answered', async () => {
        const f = fixture()
        const generate = f.options.generate
        f.options.generate = async () => {
            await generate()
            f.chat.message.push(message('answer', 'user'), { ...message('note'), isComment: true })
            return true
        }
        expect(await generateResponseCandidate(f.options)).toBe(true)
        const rows = f.persisted().message
        expect(rows.map(row => row.data)).toEqual(['question', 'new', 'answer', 'note'])
        expect(rows[1].responseVariants!.candidates.map(({ messages }) => messages.map(row => row.data))).toEqual([['original'], ['new']])
    })

    it('does not generate if the original checkpoint fails to save', async () => {
        const f = fixture()
        f.options.flush = async () => {
            throw new Error('disk full')
        }
        f.options.generate = async () => {
            throw new Error('must not generate')
        }
        await expect(generateResponseCandidate(f.options)).rejects.toThrow('disk full')
        expect(f.chat.message.at(-1)?.data).toBe('original')
    })

    it('appends from an earlier candidate without dropping forward candidates, preserving duplicate text', async () => {
        const f = fixture()
        await generateResponseCandidate(f.options)
        moveResponseCandidate(f.chat, null, -1, f.options.createId)
        await generateResponseCandidate(f.options)
        expect(
            f.chat.message
                .at(-1)
                ?.responseVariants?.candidates.map((candidate) => candidate.messages[0].data),
        ).toEqual(['original', 'new', 'new'])
    })

    it('restores the original projection when the final candidate cannot be saved', async () => {
        const f = fixture()
        const flush = f.options.flush
        let saves = 0
        f.options.flush = async () => {
            if (++saves > 1) throw new Error('disk full')
            await flush()
        }
        await expect(generateResponseCandidate(f.options)).rejects.toThrow('disk full')
        expect(f.chat.message.at(-1)?.data).toBe('original')
        const reopened = structuredClone(f.persisted())
        recoverInterruptedReroll(reopened, null)
        expect(reopened.message.at(-1)?.data).toBe('original')
    })

    it.each([0, 1])('keeps the preceding turn after deleting response member %i and switching candidates', async removed => {
        const response = [message('a'), message('b'), message('c')]
        const variants = captureResponseVariants(response, () => 'original')
        const question = { ...message('question', 'user'), chatId: response[removed].chatId }
        const f = fixture([question, ...projectResponseVariant(variants, variants.selectedId)])
        await generateResponseCandidate(f.options)
        expect(moveResponseCandidate(f.chat, null, -1, f.options.createId)).toBe(true)
        f.chat.message.splice(1 + removed, 1)
        const reopened = structuredClone(f.chat)
        expect(moveResponseCandidate(reopened, null, 1, f.options.createId)).toBe(true)
        expect(reopened.message.map(row => row.data)).toEqual(['question', 'new'])
        expect(moveResponseCandidate(reopened, null, -1, f.options.createId)).toBe(true)
        expect(reopened.message.map(row => row.data)).toEqual(['question', ...response.filter((_, i) => i !== removed).map(row => row.data)])
    })

    it.each([true, false])('keeps the original candidate across a nonstreaming continuation with session=%s', async active => {
        const f = fixture()
        const session = active ? new ActiveConversationSession({
            characterId: 'character', conversationId: f.chat.id!, conversation: f.chat, storeRevision: 1,
        }) : null
        const owner = { chat: f.chat, session, getCurrentSession: () => session, getCurrentChat: () => f.chat }
        const completed = await generateResponseCandidate({
            ...f.options,
            session: owner.getCurrentSession,
            generate: async () => {
                captureGenerationConversationOperation({ ...owner, append: message('partial') }).release()
                const continuation = captureGenerationConversationOperation({ ...owner, continueLast: true })
                expect(continuation.commitMessage(message('continued'))).toBe(true)
                continuation.release()
                const interrupted = structuredClone(f.chat)
                recoverInterruptedReroll(interrupted, null)
                expect(interrupted.message.map(row => row.data)).toEqual(['question', 'original'])
                return true
            },
        })
        expect(completed).toBe(true)
        expect(f.persisted().message.at(-1)?.data).toBe('continued')
        expect(moveResponseCandidate(f.chat, session, -1, f.options.createId)).toBe(true)
        expect(f.chat.message.map(row => row.data)).toEqual(['question', 'original'])
    })

    it('preserves a variable length response and trailing comments without a user message', async () => {
        const original = [message('a'), message('b')]
        const variants = captureResponseVariants(original, () => 'original')
        const f = fixture([
            ...projectResponseVariant(variants, variants.selectedId),
            { ...message('note'), isComment: true },
        ])
        await generateResponseCandidate(f.options)
        expect(f.chat.message.map((message) => message.data)).toEqual(['new', 'note'])
        moveResponseCandidate(f.chat, null, -1, f.options.createId)
        expect(f.chat.message.map((message) => message.data)).toEqual(['a', 'b', 'note'])
    })
})

// A stored conversation that tail windows read from and write back to by absolute index.
function storedConversation(messages: Message[]) {
    const stored = { messages, metadata: { id: 'chat', name: 'Synthetic', note: '', localLore: [] } as Omit<Chat, 'message'> }
    const starts: number[] = []
    let flushed = structuredClone(stored)
    const open: OpenResponseTail = async (tailStart) => {
        const start = Math.min(Math.max(tailStart(stored.messages.length), 0), stored.messages.length)
        starts.push(start)
        const chat = { ...structuredClone(stored.metadata), message: structuredClone(stored.messages.slice(start)) } as Chat
        attachHistoryWindow(chat, start)
        let released = false
        return {
            chat,
            controller: {
                chat,
                absoluteStartIndex: start,
                isCurrent: () => !released,
                applyRange(localStart, deleteCount, replacement) {
                    if (released) return false
                    stored.messages.splice(start + localStart, deleteCount, ...structuredClone([...replacement]))
                    chat.message.splice(localStart, deleteCount, ...structuredClone([...replacement]))
                    const { message: _message, ...metadata } = chat
                    stored.metadata = structuredClone(metadata)
                    return true
                },
                release: () => {
                    released = true
                },
            },
            release: () => {
                released = true
            },
        }
    }
    let serial = 0
    const options = {
        open,
        isCurrent: () => true,
        createId: () => `id-${++serial}`,
        flush: async () => {
            flushed = structuredClone(stored)
        },
        aborted: () => false,
        generate: async () => {
            stored.messages.push(message('new'))
            return true
        },
    }
    return { stored, starts, options, flushed: () => flushed }
}

const longConversation = (count: number) =>
    Array.from({ length: count }, (_, index) => message(`m${index}`, index % 2 ? 'char' : 'user'))

describe('response candidates over a history window', () => {
    it.each([true, false])('preserves both sides of a relocated response after generation succeeds=%s', async success => {
        const conversation = storedConversation(longConversation(100))
        const stored = conversation.stored
        const earlier = stored.messages.slice(20, 98)
        const independent = message('independent', 'user')
        conversation.options.generate = async () => {
            const output = message('new')
            const chat = { ...stored.metadata, message: stored.messages } as Chat
            trackRerollOutput(chat, output, stored.messages.length)
            stored.messages.push(output)
            const ranges = [
                { start: 0, before: stored.messages.slice(0, 20), messages: [] },
                { start: 78, before: [stored.messages[98]], messages: [] },
                { start: 79, before: [], messages: [independent] },
            ]
            stored.metadata.rerollRecovery = rerollAfterPluginRanges(chat.rerollRecovery, ranges)
            for (const range of ranges) stored.messages.splice(range.start, range.before.length, ...range.messages)
            return success
        }
        expect((await generateWindowedResponseCandidate(conversation.options))?.completed).toBe(success)
        const persisted = conversation.flushed().messages
        expect(persisted.slice(0, -2)).toEqual(earlier)
        expect(persisted.at(-1)).toEqual(independent)
        const carrier = persisted.at(-2)
        expect(carrier.data).toBe(success ? 'new' : 'm99')
        expect(carrier.responseVariants.candidates.map(candidate => candidate.messages.map(row => row.data)))
            .toEqual(success ? [['m99'], ['new']] : [['m99']])
    })

    it('generates a candidate from tail windows and leaves earlier messages untouched', async () => {
        const conversation = storedConversation(longConversation(100))
        const before = structuredClone(conversation.stored.messages.slice(0, 99))
        conversation.options.generate = async () => {
            expect(conversation.flushed().messages.at(-1)?.data).toBe('m99')
            expect(conversation.stored.messages.at(-1)?.data).toBe('m98')
            expect(conversation.stored.metadata.rerollRecovery).toMatchObject({
                phase: 'generating',
                startIndex: 99,
                anchorId: 'message:m98',
            })
            conversation.stored.messages.push(message('new'))
            return true
        }

        const result = await generateWindowedResponseCandidate(conversation.options)

        expect(result).toEqual({ completed: true, lastMessage: 'new' })
        expect(conversation.stored.messages.slice(0, 99)).toEqual(before)
        expect(conversation.stored.messages.at(-1)?.responseVariants?.candidates.map((candidate) => candidate.messages[0].data))
            .toEqual(['m99', 'new'])
        expect(conversation.stored.metadata.rerollRecovery).toBeUndefined()
        expect(conversation.flushed().messages.at(-1)?.data).toBe('new')
        expect(Math.min(...conversation.starts)).toBe(92)
    })

    it('keeps both candidates when a windowed continuation rewrites the generation ID', async () => {
        const conversation = storedConversation(longConversation(100))
        const { open } = conversation.options
        conversation.options.generate = async () => {
            const window = (await open(total => total - 2))!
            const owner = {
                chat: window.chat, getCurrentChat: () => window.chat, session: null, getCurrentSession: () => null,
                windowedController: window.controller,
            }
            captureGenerationConversationOperation({ ...owner, append: message('partial') }).release()
            const continuation = captureGenerationConversationOperation({ ...owner, continueLast: true })
            expect(continuation.commitMessage(message('continued'))).toBe(true)
            continuation.release()
            window.release()
            return true
        }
        expect((await generateWindowedResponseCandidate(conversation.options))?.completed).toBe(true)
        const candidates = conversation.flushed().messages.at(-1)?.responseVariants?.candidates
        expect(candidates?.map(candidate => candidate.messages[0].data)).toEqual(['m99', 'continued'])
    })

    it('restores the original response when the generation fails', async () => {
        const conversation = storedConversation(longConversation(100))
        const before = structuredClone(conversation.stored.messages.slice(0, 99))
        conversation.options.generate = async () => {
            // The generation records its output in the stored recovery as it writes.
            const output = message('partial')
            conversation.stored.metadata.rerollRecovery!.outputs[output.chatId!] = structuredClone(output)
            conversation.stored.messages.push(output)
            return false
        }
        expect(await generateWindowedResponseCandidate(conversation.options)).toEqual({ completed: false, lastMessage: 'm99' })
        expect(conversation.stored.messages.slice(0, 99)).toEqual(before)
        expect(conversation.stored.messages.map((entry) => entry.data).slice(98)).toEqual(['m98', 'm99'])
        expect(conversation.stored.metadata.rerollRecovery).toBeUndefined()
    })

    it('returns null when no tail window opens', async () => {
        const conversation = storedConversation(longConversation(10))
        expect(await generateWindowedResponseCandidate({
            ...conversation.options,
            open: async () => null,
            generate: async () => {
                throw new Error('must not generate')
            },
        })).toBeNull()
    })

    it('keeps the stored recovery when the tail cannot be reopened after the generation', async () => {
        const conversation = storedConversation(longConversation(100))
        const open = conversation.options.open
        let generated = false
        const result = await generateWindowedResponseCandidate({
            ...conversation.options,
            open: async (tailStart) => generated ? null : open(tailStart),
            generate: async () => {
                const output = message('new')
                conversation.stored.metadata.rerollRecovery!.outputs[output.chatId!] = structuredClone(output)
                conversation.stored.messages.push(output)
                generated = true
                return true
            },
        })

        expect(result).toEqual({ completed: false, reopenFailed: true })
        expect(conversation.stored.metadata.rerollRecovery).toMatchObject({ phase: 'generating', startIndex: 99 })
        const reopened = { ...structuredClone(conversation.stored.metadata), message: structuredClone(conversation.stored.messages) } as Chat
        expect(recoverRerollMessages(reopened).slice(98).map((entry) => entry.data)).toEqual(['m98', 'm99'])
    })

    it('finds a long new response after messages before it were deleted', async () => {
        const conversation = storedConversation(longConversation(100))
        const lines = Array.from({ length: 12 }, (_, index) => message(`line${index}`))
        const result = await generateWindowedResponseCandidate({
            ...conversation.options,
            generate: async () => {
                conversation.stored.metadata.rerollRecovery!.firstOutput = { id: lines[0].chatId!, offset: 0 }
                conversation.stored.messages.push(...structuredClone(lines))
                conversation.stored.messages.splice(0, 10)
                return true
            },
        })
        expect(result).toMatchObject({ completed: true })
        expect(conversation.flushed().messages.slice(88).map((entry) => entry.data)).toEqual(['m98', ...lines.map((entry) => entry.data)])
        const { open, createId, flush } = conversation.options
        expect(await moveWindowedResponseCandidate(open, -1, createId, flush)).toEqual({ moved: true, lastMessage: null })
        expect(conversation.flushed().messages.slice(88).map((entry) => entry.data)).toEqual(['m98', 'm99'])
    })

    it('does nothing when the last message changed after confirmation', async () => {
        const conversation = storedConversation(longConversation(10))
        const before = structuredClone(conversation.stored)
        const result = await generateWindowedResponseCandidate({
            ...conversation.options,
            expectedLastMessage: JSON.stringify(message('other')),
            generate: async () => {
                throw new Error('must not generate')
            },
        })
        expect(result).toEqual({ completed: false })
        expect(conversation.stored).toEqual(before)
    })

    it('widens the tail until it holds the message before a long response', async () => {
        const response = Array.from({ length: 10 }, (_, index) => message(`r${index}`))
        const variants = captureResponseVariants(response, () => 'original')
        const conversation = storedConversation([
            ...longConversation(20),
            ...projectResponseVariant(variants, variants.selectedId),
        ])
        const { open, createId, flush } = conversation.options
        const move = await moveWindowedResponseCandidate(open, 1, createId, flush)
        expect(move).toEqual({ moved: false, lastMessage: JSON.stringify(conversation.stored.messages.at(-1)) })
        expect(conversation.starts).toEqual([22, 14])
    })

    it('rerolls only the surviving rows of an imported response without member IDs', async () => {
        const variants = captureResponseVariants([
            { role: 'char', data: 'deleted' }, { role: 'char', data: 'kept' }, message('carrier'),
        ], () => 'original')
        const earlier = [...longConversation(20), { role: 'char' as const, data: 'earlier' }]
        const surviving = projectResponseVariant(variants, variants.selectedId).slice(1)
        surviving[0].chatId = 'assigned-after-import'
        const conversation = storedConversation([...earlier, ...surviving])
        await generateWindowedResponseCandidate(conversation.options)
        expect(conversation.flushed().messages.slice(0, -1)).toEqual(earlier)
        const { open, createId, flush } = conversation.options
        expect(await moveWindowedResponseCandidate(open, -1, createId, flush)).toEqual({ moved: true, lastMessage: null })
        expect(conversation.flushed().messages.slice(-3).map(row => row.data)).toEqual(['earlier', 'kept', 'carrier'])
    })

    it('reads one tail window when the newest message is not a response', async () => {
        const conversation = storedConversation([...longConversation(1000), message('question', 'user')])
        const before = structuredClone(conversation.stored)
        const { open, createId, flush } = conversation.options

        expect(await moveWindowedResponseCandidate(open, 1, createId, flush)).toEqual({ moved: false, lastMessage: null })
        expect(await moveWindowedResponseCandidate(open, -1, createId, flush)).toEqual({ moved: false, lastMessage: null })
        expect(await generateWindowedResponseCandidate({
            ...conversation.options,
            generate: async () => {
                throw new Error('must not generate')
            },
        })).toMatchObject({ completed: false })

        expect(conversation.starts).toEqual([993, 993, 993])
        expect(conversation.stored).toEqual(before)
    })

    it('widens past a tail of comments and disabled messages to the response', async () => {
        const conversation = storedConversation([
            ...longConversation(100),
            ...Array.from({ length: 6 }, (_, index) => ({ ...message(`note${index}`), isComment: true })),
            ...Array.from({ length: 4 }, (_, index) => ({ ...message(`off${index}`, 'user'), disabled: true })),
        ])
        const { open, createId, flush } = conversation.options

        const move = await moveWindowedResponseCandidate(open, 1, createId, flush)

        expect(move).toEqual({ moved: false, lastMessage: JSON.stringify(conversation.stored.messages.at(-1)) })
        expect(conversation.starts).toEqual([102, 94])
    })

    it('opens a conversation shorter than the tail once', async () => {
        const conversation = storedConversation(longConversation(3))
        const { open, createId, flush } = conversation.options

        expect(await moveWindowedResponseCandidate(open, 1, createId, flush)).toEqual({ moved: false, lastMessage: null })
        expect(conversation.starts).toEqual([0])
    })

    it('moves between candidates over a tail window', async () => {
        const conversation = storedConversation(longConversation(100))
        await generateWindowedResponseCandidate(conversation.options)
        const { open, createId, flush } = conversation.options
        expect(await moveWindowedResponseCandidate(open, -1, createId, flush)).toEqual({ moved: true, lastMessage: null })
        expect(conversation.flushed().messages.at(-1)?.data).toBe('m99')
        expect(await moveWindowedResponseCandidate(open, -1, createId, flush)).toEqual({
            moved: false,
            lastMessage: JSON.stringify(conversation.stored.messages.at(-1)),
        })
        expect(await moveWindowedResponseCandidate(open, 1, createId, flush)).toEqual({ moved: true, lastMessage: null })
        expect(conversation.stored.messages.at(-1)?.data).toBe('new')
        expect(conversation.stored.messages).toHaveLength(100)
    })

    it('recovers a saved continuation with an obsolete first output ID and keeps independent edits', () => {
        const partial = message('partial')
        const continued = message('continued')
        const chat: Chat = {
            id: 'chat', name: '', note: '', localLore: [],
            message: [message('question', 'user'), { ...continued, data: 'plugin edit' }],
            rerollRecovery: {
                attemptId: 'attempt', phase: 'generating', startIndex: 51,
                original: [message('original')], responseCount: 1,
                firstOutput: { id: partial.chatId!, offset: 0 },
                outputs: { [partial.chatId!]: partial, [continued.chatId!]: continued },
            },
        }
        attachHistoryWindow(chat, 50)
        const recovered = recoverRerollMessages(chat)
        expect(recovered.map(row => row.data)).toEqual(['question', 'plugin edit'])
        expect(recovered[1].responseVariants?.candidates.map(({ messages }) => messages.map(row => row.data))).toEqual([['original'], ['plugin edit']])
    })

    it('keeps a message that a plugin put into an edited reply apart from the reply', () => {
        const [first, second] = [message('first'), message('second')]
        const chat: Chat = {
            id: 'chat', name: '', note: '', localLore: [],
            message: [message('question', 'user'), { ...first, data: 'edited' }, message('plugin'), second],
            rerollRecovery: {
                attemptId: 'attempt', phase: 'generating', startIndex: 1, original: [message('original')], responseCount: 1,
                firstOutput: { id: first.chatId!, offset: 0 }, followingIds: ['message:plugin'],
                outputs: { [first.chatId!]: first, [second.chatId!]: second },
            },
        }
        expect(recoverInterruptedReroll(chat, null)).toBe(true)
        expect(chat.message.map(row => row.data)).toEqual(['question', 'edited', 'second', 'plugin'])
        const variants = chat.message[2].responseVariants
        expect(variants?.candidates.map(({ messages }) => messages.map(row => row.data))).toEqual([['original'], ['edited', 'second']])
    })

    it('restores the former response of an unchanged reply whose other message a plugin put back', () => {
        const [first, second] = [message('first'), message('second')]
        const chat: Chat = {
            id: 'chat', name: '', note: '', localLore: [],
            message: [message('question', 'user'), first, { ...second, data: 'put back' }],
            rerollRecovery: {
                attemptId: 'attempt', phase: 'generating', startIndex: 1, original: [message('original')], responseCount: 1,
                firstOutput: { id: first.chatId!, offset: 0 }, followingIds: [second.chatId!],
                outputs: { [first.chatId!]: structuredClone(first), [second.chatId!]: second },
            },
        }
        expect(recoverInterruptedReroll(chat, null)).toBe(true)
        expect(chat.message.map(row => row.data)).toEqual(['question', 'original', 'put back'])
    })

    it('recovers a window by its absolute start when the anchor is missing', () => {
        const chat = {
            id: 'chat',
            message: [message('a', 'user'), message('partial')],
            rerollRecovery: {
                attemptId: 'attempt',
                phase: 'generating',
                startIndex: 51,
                original: [message('original')],
                responseCount: 1,
                outputs: { 'message:partial': message('partial') },
            },
        } as unknown as Chat
        attachHistoryWindow(chat, 50)
        expect(recoverRerollMessages(chat).map((entry) => entry.data)).toEqual(['a', 'original'])
    })
})
