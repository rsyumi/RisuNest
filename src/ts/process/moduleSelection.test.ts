import { describe, expect, it } from 'vitest'
import type { RisuModule } from './modules'
import { moduleScopeLookup, selectConversationModules, withModules, type ModuleScopeSources } from './moduleSelection'

const module = (id: string, namespace?: string) => ({ id, name: id, description: '', namespace }) as RisuModule

describe('module scope state', () => {
    it('reports each scope by ID and marks a module applied exactly when the prompt selects it', () => {
        const modules = [module('global'), module('character'), module('chat'), module('named', 'shared'), module('integrated', 'tools'), module('off')]
        const sources = {
            enabledModules: ['global'],
            characterModules: ['character', 'shared'],
            chatModules: ['chat'],
            moduleIntergration: 'missing, tools ',
        } satisfies ModuleScopeSources
        const selected = selectConversationModules(
            { modules, enabledModules: sources.enabledModules, moduleIntergration: sources.moduleIntergration },
            sources.chatModules,
            sources.characterModules,
            null,
        ).map((item) => item.id)

        const scope = moduleScopeLookup(sources)
        const states = Object.fromEntries(modules.map((item) => [item.id, scope(item)]))
        expect(modules.filter((item) => states[item.id].applied).map((item) => item.id)).toEqual(selected)
        expect(states.global).toMatchObject({ global: true, character: false, chat: false, integrated: false })
        expect(states.character).toMatchObject({ global: false, character: true, chat: false })
        expect(states.chat).toMatchObject({ global: false, character: false, chat: true })
        // A namespace reference applies the module without pressing a scope button for it.
        expect(states.named).toMatchObject({ character: false, applied: true, integrated: false })
        expect(states.integrated).toMatchObject({ global: false, character: false, chat: false, integrated: true, applied: true })
        expect(states.off).toMatchObject({ global: false, character: false, chat: false, integrated: false, applied: false })
    })

    it('treats missing lists as empty', () => {
        expect(moduleScopeLookup({})(module('a'))).toEqual({ global: false, character: false, chat: false, integrated: false, applied: false })
    })
})

describe('withModules', () => {
    it('adds a module once and removes every occurrence without changing the input', () => {
        const stored = ['a', 'b', 'a']
        expect(withModules(undefined, ['a'], true)).toEqual(['a'])
        expect(withModules(stored, ['c', 'b', 'd', 'c'], true)).toEqual(['a', 'b', 'a', 'c', 'd'])
        expect(withModules(stored, ['b'], true)).toEqual(['a', 'b', 'a'])
        expect(withModules(stored, ['a'], false)).toEqual(['b'])
        expect(withModules(undefined, ['a'], false)).toEqual([])
        expect(stored).toEqual(['a', 'b', 'a'])
    })
})
