import type { Database, ModuleFolder } from 'src/ts/storage/database.svelte'
import type { RisuModule } from 'src/ts/process/modules'
import { moduleScopeLookup, type ModuleScope, type ModuleScopeSources, type ModuleScopeState } from 'src/ts/process/moduleSelection'
import type { FolderFields } from 'src/ts/gui/folderAppearance'

export type Group = FolderFields & { id: string }

export type ModuleRow = {
    id: string
    name: string
    description: string
    folderId?: string
    kind: 'regex' | 'lorebook' | 'trigger' | 'theme' | 'mcp' | 'module'
    scope: ModuleScopeState
}

export type CatalogAction =
    | { type: 'toggle', id: string, scope: ModuleScope }
    | { type: 'scope', ids: string[], scope: ModuleScope, on: boolean }
    | { type: 'move', ids: string[], folderId?: string, before?: string }
    | { type: 'groupOrder' | 'applyOrder', ids: string[] }
    | { type: 'saveGroup', group: Group, ids: string[] }
    | { type: 'removeGroup' | 'removeModule', id: string }
    | { type: 'select' | 'edit' | 'update' | 'export' | 'convert', id: string }
    | { type: 'import' | 'mcp' }
    | { type: 'create', folderId?: string }

// A missing group must not hide its modules. The input sequence is the display order.
export function groupedModules(folders: Group[], rows: ModuleRow[], uncategorized: string) {
    const groups = [...folders, { id: '', name: uncategorized, color: 'default', iconType: 'glyph' } as Group]
        .map(folder => ({ folder, items: [] as ModuleRow[] }))
    const byId = new Map(groups.map(group => [group.folder.id, group.items]))
    for (const row of rows) {
        const bucket = byId.get(row.folderId) ?? groups.at(-1).items
        bucket.push(row)
    }
    return groups
}

// Normalize at the read boundary so a backup can round-trip unknown fields without edits.
export function moduleGroups(value?: ModuleFolder[]): Group[] {
    const groups: Group[] = []
    const seen = new Set<string>()
    for (const group of Array.isArray(value) ? value : []) {
        if (!group || typeof group.id !== 'string' || !group.id || typeof group.name !== 'string' || seen.has(group.id)) continue
        seen.add(group.id)
        groups.push({ ...group, color: group.color ?? 'default', iconType: group.iconType ?? (group.imgFile ? 'image' : 'glyph') })
    }
    return groups
}

type ModuleList = Pick<Database, 'modules' | 'moduleDisplayOrder'>

function displayModules({ modules, moduleDisplayOrder }: ModuleList) {
    return Array.isArray(moduleDisplayOrder) ? orderedRecords(modules, moduleDisplayOrder) : modules
}

export function moduleRows(list: ModuleList, sources: ModuleScopeSources): ModuleRow[] {
    const lookup = moduleScopeLookup(sources)
    return displayModules(list).map(module => ({
        id: module.id, name: module.name ?? '', description: module.description ?? '', folderId: module.folderId,
        kind: module.mcp ? 'mcp' : module.trigger?.length ? 'trigger' : module.regex?.length ? 'regex'
            : module.lorebook?.length ? 'lorebook' : module.backgroundEmbedding ? 'theme' : 'module',
        scope: lookup(module),
    }))
}

export function moveModules(list: ModuleList, ids: string[], folderId?: string, before?: string) {
    const selected = new Set(ids)
    const moved: RisuModule[] = [], rest: RisuModule[] = []
    for (const module of displayModules(list)) (selected.has(module.id) ? moved : rest).push(module)
    if (!moved.length || selected.has(before)) return
    for (const module of moved) {
        if (module.folderId === folderId) continue
        if (folderId) module.folderId = folderId
        else delete module.folderId
    }
    const index = rest.findIndex(module => module.id === before)
    const insertion = index < 0 ? rest.length : index
    list.moduleDisplayOrder = [...rest.slice(0, insertion), ...orderedRecords(moved, ids), ...rest.slice(insertion)].map(item => item.id)
}

// A remote insert or removal can happen while the order sheet is open.
export function orderedRecords<T extends { id: string }>(records: T[], ids: string[]) {
    const order = new Map(ids.map((id, index) => [id, index]))
    return [...records].sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity))
}

export function applyModuleOrder(list: ModuleList, ids: string[]) {
    // Freeze the displayed positions of newly imported modules before changing execution order.
    list.moduleDisplayOrder = displayModules(list).map(item => item.id)
    list.modules = orderedRecords(list.modules, ids)
}

export function insertBefore(ids: string[], moved: string, before?: string) {
    const next = ids.filter(id => id !== moved)
    const index = next.indexOf(before)
    next.splice(index < 0 ? next.length : index, 0, moved)
    return next
}
