import { get } from 'svelte/store'
import { v4 } from 'uuid'
import { language } from '../../lang'
import { alertCheckboxConfirm, alertError, alertToast } from '../alert'
import { removeConfirmedCharacter } from '../characters'
import { checkCharOrder } from '../globalApi.svelte'
import { doingChat } from '../process/index.svelte'
import { backgroundErrorMessage } from '../storage/backgroundErrorMessage'
import { archiveCharactersWithConfirmation, restoreArchivedCharacters } from '../storage/characterArchive'
import { appendCharacterIdToOrder } from '../storage/characterOrderMutation'
import type { folder } from '../storage/database.svelte'
import { mutatePersistentCharacterDetail } from '../storage/persistentDataRuntime.svelte'
import { DBState } from '../stores.svelte'
import {
    moveCatalogItems,
    withoutCatalogCharacters,
    type CatalogDrop,
    type CatalogMoving,
    type CatalogSort,
    type CatalogTab,
    type CharacterOrder,
} from './characterCatalog'
import { folderManager, openFolderManager } from './folderManager.svelte'

/** View choices, kept while the app runs; open folders are not shared with the sidebar. */
export const catalogView = $state({
    tab: 'folders' as CatalogTab,
    layout: 'grid' as 'grid' | 'list',
    size: 'medium' as 'small' | 'medium' | 'large',
    sort: 'recent' as CatalogSort,
    openFolders: [] as string[],
})

interface ToastAction { label: string, run: () => unknown }
export const catalogToast = $state({
    id: 0,
    message: '',
    actions: [] as ToastAction[],
    /** False once the toast's undo would no longer restore what it describes. */
    current: (() => true) as () => boolean,
})
let toastTimer: ReturnType<typeof setTimeout> | undefined
const toastMs = 6000

export function showCatalogToast(message: string, actions: ToastAction[] = [], current: () => boolean = () => true) {
    clearTimeout(toastTimer)
    catalogToast.id++
    catalogToast.message = message
    catalogToast.actions = actions
    catalogToast.current = current
    const id = catalogToast.id
    toastTimer = setTimeout(() => { if (catalogToast.id === id) hideCatalogToast() }, toastMs)
}

export function hideCatalogToast() {
    clearTimeout(toastTimer)
    catalogToast.message = ''
    catalogToast.actions = []
    catalogToast.current = () => true
}

const text = () => language.risuNest.catalog
const count = (template: string, value: number) => template.replace('{0}', value.toLocaleString())

export function currentCatalogOrder(): CharacterOrder {
    return $state.snapshot(DBState.db.characterOrder) as CharacterOrder
}
const orderKey = (order: CharacterOrder) => JSON.stringify(order)
const orderIs = (order: CharacterOrder) => orderKey(currentCatalogOrder()) === orderKey(order)

function writeOrder(next: CharacterOrder) {
    DBState.db.characterOrder = next
    checkCharOrder()
}

export function newCatalogFolder(data: string[]): folder {
    return { name: language.risuNest.folderManager.defaultName, data, color: '', id: v4() }
}

/** Offers undo for an order change while the order is still the one the change produced. */
function undoableOrder(message: string, before: CharacterOrder, extra: ToastAction[] = []) {
    const after = currentCatalogOrder()
    showCatalogToast(message, [...extra, {
        label: text().undo,
        run: () => {
            if (!orderIs(after)) return
            writeOrder(before)
            showCatalogToast(text().undone)
        },
    }], () => orderIs(after))
}

export function moveCatalog(moving: CatalogMoving, drop: CatalogDrop, anchorOf?: (folderId: string) => { top: number, right: number } | undefined): boolean {
    const before = currentCatalogOrder()
    let created: folder | undefined
    const next = moveCatalogItems(before, moving, drop, data => (created = newCatalogFolder(data)))
    if (next === before) return false
    writeOrder(next)
    const strings = text()
    const moved = moving.kind === 'character' ? moving.ids.length : 1
    if (created) {
        const id = created.id
        if (!catalogView.openFolders.includes(id)) catalogView.openFolders.push(id)
        undoableOrder(strings.folderCreated, before, [{
            label: language.risuNest.folderManager.dialog,
            run: () => openCatalogFolderManager(id, anchorOf?.(id) ?? { top: 80, right: 0 }),
        }])
        return true
    }
    if (drop.type === 'into') {
        const target = next.find((entry): entry is folder => typeof entry !== 'string' && entry.id === drop.folder)
        undoableOrder(strings.movedInto.replace('{0}', target?.name ?? ''), before)
    } else if (drop.type === 'out') {
        undoableOrder(strings.movedOut, before)
    } else {
        undoableOrder(moved > 1 ? count(strings.movedMany, moved) : strings.moved, before)
    }
    return true
}

let managerBefore: { folderId: string, order: CharacterOrder } | null = null

/** Opens the folder manager and offers undo for what it saves or deletes. */
export function openCatalogFolderManager(folderId: string, anchor: { top: number, right: number }) {
    managerBefore = { folderId, order: currentCatalogOrder() }
    openFolderManager(folderId, anchor)
    if (folderManager.folderId !== folderId) managerBefore = null
}

/** Call from an effect that reads `folderManager.folderId`. */
export function settleCatalogFolderManager() {
    if (!managerBefore || folderManager.folderId === managerBefore.folderId) return
    const { folderId, order } = managerBefore
    managerBefore = null
    if (orderIs(order)) return
    const removed = !currentCatalogOrder().some(entry => typeof entry !== 'string' && entry.id === folderId)
    undoableOrder(removed ? text().folderDeleted : text().folderEdited, order)
}

function generating(): boolean {
    if (!get(doingChat)) return false
    alertToast(language.navigationBlockedWhileGenerating)
    return true
}

async function confirmRemoval(ids: string[], names: string[], permanent: boolean): Promise<boolean> {
    const strings = text()
    const one = ids.length === 1
    const description = permanent
        ? one ? language.checkboxConfirmation.characterDeletionDescription : strings.deleteManyDescription
        : one ? language.checkboxConfirmation.characterTrashDescription : strings.trashManyDescription
    const result = await alertCheckboxConfirm({
        title: one ? language.removeConfirm + names[0] : count(permanent ? strings.deleteManyTitle : strings.trashManyTitle, ids.length),
        description,
        checkboxLabel: language.checkboxConfirmation.characterDeletion,
        actionLabel: language.confirm,
        cancelLabel: language.cancel,
        requireChecked: true,
    })
    return result.confirmed
}

async function recoverFromTrash(ids: string[]): Promise<string[]> {
    const recovered: string[] = []
    for (const id of ids) {
        const changed = await mutatePersistentCharacterDetail(id, 'character-restore', ({ root, character }) => {
            if (character.trashTime === undefined) return
            delete character.trashTime
            appendCharacterIdToOrder(root, id)
        })
        if (changed) recovered.push(id)
    }
    return recovered
}

async function moveToTrash(ids: string[]): Promise<string[]> {
    const trashed: string[] = []
    for (const id of ids) {
        // With a trash callback the sidebar order drops the folders this leaves empty, as moves in the catalog do.
        const outcome = await removeConfirmedCharacter(id, 'normal', () => {})
        if (outcome === 'blocked') {
            generating()
            break
        }
        if (outcome === 'removed') trashed.push(id)
    }
    return trashed
}

async function guarded(run: () => Promise<void>) {
    try {
        await run()
    } catch (error) {
        alertError(backgroundErrorMessage(error))
    }
}

/** Moves characters to the trash after one confirmation; undo puts them back where they were. */
export function trashCatalogCharacters(ids: string[], names: string[]) {
    return guarded(async () => {
        if (!ids.length || generating() || !await confirmRemoval(ids, names, false)) return
        const before = currentCatalogOrder()
        const trashed = await moveToTrash(ids)
        if (!trashed.length) return
        const after = withoutCatalogCharacters(currentCatalogOrder(), trashed)
        showCatalogToast(count(text().trashed, trashed.length), [{
            label: text().undo,
            run: () => guarded(async () => {
                const recovered = await recoverFromTrash(trashed)
                // Recovered characters come back at the end; their former places are restored while nothing else changed.
                if (orderKey(withoutCatalogCharacters(currentCatalogOrder(), recovered)) === orderKey(after)) {
                    writeOrder(withoutCatalogCharacters(before, trashed.filter(id => !recovered.includes(id))))
                }
                showCatalogToast(text().undone)
            }),
        }])
    })
}

export function recoverCatalogCharacters(ids: string[]) {
    return guarded(async () => {
        if (!ids.length) return
        const recovered = await recoverFromTrash(ids)
        if (!recovered.length) return
        showCatalogToast(count(text().recovered, recovered.length), [{
            label: text().undo,
            run: () => guarded(async () => {
                await moveToTrash(recovered)
                showCatalogToast(text().undone)
            }),
        }])
    })
}

export function deleteCatalogCharacters(ids: string[], names: string[]) {
    return guarded(async () => {
        if (!ids.length || generating() || !await confirmRemoval(ids, names, true)) return
        let deleted = 0
        for (const id of ids) {
            const outcome = await removeConfirmedCharacter(id, 'permanent')
            if (outcome === 'blocked') {
                generating()
                break
            }
            if (outcome === 'removed') deleted++
        }
        if (deleted) showCatalogToast(count(text().deleted, deleted))
    })
}

export async function archiveCatalogCharacters(ids: string[], confirm = true) {
    const archived = await archiveCharactersWithConfirmation(ids, confirm)
    if (!archived.length) return
    showCatalogToast(count(text().archived, archived.length), [{
        label: text().undo,
        run: async () => {
            if ((await restoreArchivedCharacters(archived, false)).length) showCatalogToast(text().undone)
        },
    }])
}

export async function restoreCatalogCharacters(ids: string[]) {
    const restored = await restoreArchivedCharacters(ids, true)
    if (!restored.length) return
    showCatalogToast(count(text().restored, restored.length), [{
        label: text().undo,
        run: async () => {
            if ((await archiveCharactersWithConfirmation(restored, false)).length) showCatalogToast(text().undone)
        },
    }])
}
