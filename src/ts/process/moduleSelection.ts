import type { RisuModule } from './modules'

export interface ModuleSelectionSource {
    modules?: RisuModule[]
    enabledModules?: string[]
    moduleIntergration?: string
}

function deduplicateModuleById(modules: RisuModule[]) {
    let ids: string[] = []
    let newModules: RisuModule[] = []
    for (let i = 0; i < modules.length; i++) {
        if (ids.includes(modules[i].id)) {
            continue
        }
        ids.push(modules[i].id)
        newModules.push(modules[i])
    }
    return newModules
}

function moduleIntegrationKeys(moduleIntergration: string | undefined): string[] {
    return moduleIntergration ? moduleIntergration.split(',').map((s) => s.trim()) : []
}

/** Whether a list of module references names the module, by ID or by namespace. */
function namesModule(ids: { has(value: string): boolean }, module: { id: string; namespace?: string }): boolean {
    return ids.has(module.id) || (!!module.namespace && ids.has(module.namespace))
}

/** The modules a prompt for one conversation uses, from explicit inputs instead of the selected chat. */
export function selectConversationModules(
    database: ModuleSelectionSource,
    chatModules: string[] | undefined,
    characterModules: string[] | undefined,
    boundPersona: { embeddedModule?: RisuModule } | null | undefined,
): RisuModule[] {
    let ids = database.enabledModules ?? []
    ids = ids.concat(chatModules ?? [])
    if (characterModules) {
        ids = ids.concat(characterModules)
    }
    ids = ids.concat(moduleIntegrationKeys(database.moduleIntergration))
    const idSet = new Set(ids)
    const modules = deduplicateModuleById((database.modules ?? []).filter(m => namesModule(idSet, m)))
    if (boundPersona?.embeddedModule) {
        modules.push(boundPersona.embeddedModule)
    }
    return deduplicateModuleById(modules)
}

export type ModuleScope = 'global' | 'character' | 'chat'

export interface ModuleScopeSources {
    enabledModules?: readonly string[]
    moduleIntergration?: string
    characterModules?: readonly string[]
    chatModules?: readonly string[]
}

export interface ModuleScopeState {
    global: boolean
    character: boolean
    chat: boolean
    /** Enabled through the module integration setting. */
    integrated: boolean
    /** Used by the prompt of the current chat, through any scope or the integration setting. */
    applied: boolean
}

/** Build the lookup once per list, even when every module is enabled. */
export function moduleScopeLookup(sources: ModuleScopeSources) {
    const global = new Set(sources.enabledModules)
    const character = new Set(sources.characterModules)
    const chat = new Set(sources.chatModules)
    const integration = new Set(moduleIntegrationKeys(sources.moduleIntergration))
    return (module: { id: string; namespace?: string }): ModuleScopeState => {
        const integrated = namesModule(integration, module)
        return {
            global: global.has(module.id),
            character: character.has(module.id),
            chat: chat.has(module.id),
            integrated,
            applied: integrated || namesModule(global, module) || namesModule(character, module) || namesModule(chat, module),
        }
    }
}

/** Add each new ID once or remove every occurrence, preserving unrelated references. */
export function withModules(list: readonly string[] | undefined, ids: string[], enabled: boolean): string[] {
    const changed = new Set(ids)
    if (!enabled) return (list ?? []).filter(id => !changed.has(id))
    const next = [...(list ?? [])]
    for (const id of next) changed.delete(id)
    return next.concat([...changed])
}
