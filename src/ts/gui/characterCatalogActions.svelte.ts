import { get } from 'svelte/store'
import { v4 } from 'uuid'
import { language } from '../../lang'
import { alertCheckboxConfirm, alertError, alertToast } from '../alert'
import { trackCharacterRemoval } from '../characterRemovals.svelte'
import { deleteConfirmedCharacters, removeConfirmedCharacter } from '../characters'
import { checkCharOrder } from '../globalApi.svelte'
import { doingChat } from '../process/index.svelte'
import { backgroundErrorMessage } from '../storage/backgroundErrorMessage'
import { archiveCharactersWithConfirmation, characterIsArchived, restoreArchivedCharacters } from '../storage/characterArchive'
import { activeCharacterIds, appendCharacterIdToOrder, repairCharacterOrder, uniqueCharacterOrder } from '../storage/characterOrderMutation'
import type { folder } from '../storage/database.svelte'
import { mutatePersistentCharacterDetail } from '../storage/persistentDataRuntime.svelte'
import { DBState } from '../stores.svelte'
import {
    moveCatalogItems,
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
    return uniqueCharacterOrder($state.snapshot(DBState.db.characterOrder) as CharacterOrder)
}
const orderKey = (order: CharacterOrder) => JSON.stringify(order)
const orderIs = (order: CharacterOrder) => orderKey(currentCatalogOrder()) === orderKey(order)
const findIn = (order: CharacterOrder, id: string) => order.find((entry): entry is folder => typeof entry !== 'string' && entry.id === id)

function writeOrder(next: CharacterOrder) {
    DBState.db.characterOrder = next
    checkCharOrder()
}

export function newCatalogFolder(data: string[]): folder {
    return { name: language.risuNest.folderManager.defaultName, data, color: '', id: v4() }
}

/**
 * Offers undo for an order change while the order is still the one the change produced. Undo first runs `restore`,
 * which resolves the characters it brought back, and stops when it brings none back.
 */
function undoableOrder(message: string, before: CharacterOrder, extra: ToastAction[] = [], restore?: () => Promise<string[]>) {
    const after = currentCatalogOrder()
    showCatalogToast(message, [...extra, {
        label: text().undo,
        run: async () => {
            if (!orderIs(after) || (restore && !(await restore()).length)) return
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
        const target = findIn(next, drop.folder)
        undoableOrder(strings.movedInto.replace('{0}', target?.name ?? ''), before)
    } else if (drop.type === 'out') {
        undoableOrder(strings.movedOut, before)
    } else {
        undoableOrder(moved > 1 ? count(strings.movedMany, moved) : strings.moved, before)
    }
    return true
}

let managed: { id: string, before: CharacterOrder } | null = null

/** Opens the folder manager and offers undo for what it saves or deletes. */
export function openCatalogFolderManager(folderId: string, anchor: { top: number, right: number }) {
    openFolderManager(folderId, anchor)
    managed = folderManager.folderId === folderId ? { id: folderId, before: currentCatalogOrder() } : null
}

/**
 * Call from an effect that reads `folderManager.folderId`. While the manager is open this follows the order, so undo
 * restores the order as it was just before the manager saved or deleted.
 */
export function settleCatalogFolderManager() {
    if (!managed) return
    const order = currentCatalogOrder()
    if (folderManager.folderId === managed.id) {
        managed.before = order
        return
    }
    const { id, before } = managed
    managed = null
    if (orderKey(order) !== orderKey(before)) undoableOrder(findIn(order, id) ? text().folderEdited : text().folderDeleted, before)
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

/** Applies `step` to each character in turn and resolves the ones it changed, stopping at 'stop' or a failure. */
async function eachCharacter(ids: string[], step: (id: string) => Promise<boolean | 'stop'>): Promise<string[]> {
    const done: string[] = []
    try {
        for (const id of ids) {
            const result = await step(id)
            if (result === 'stop') break
            if (result) done.push(id)
        }
    } catch (error) {
        alertError(backgroundErrorMessage(error))
    }
    return done
}

const isArchived = (id: string) => DBState.db.characters.some(character => character.chaId === id && characterIsArchived(character))

const recoverFromTrash = (ids: string[]) => eachCharacter(ids, async id => {
    // Another device can trash a character archived here, and its archive holds the detail this changes.
    if (isArchived(id) && !(await restoreArchivedCharacters([id], false)).length) return 'stop'
    return mutatePersistentCharacterDetail(id, 'character-restore', ({ root, character }) => {
        if (character.trashTime === undefined) return
        delete character.trashTime
        appendCharacterIdToOrder(root, id)
    }, { characterOrder: true })
})

function removalBlocked() {
    if (!generating()) alertToast(text().removalBlocked)
}

// With a trash callback the sidebar order drops the folders this leaves empty, as moves in the catalog do.
const moveToTrash = (ids: string[]) => trackCharacterRemoval(ids, () => eachCharacter(ids, async id => {
    const outcome = await removeConfirmedCharacter(id, 'normal', () => {})
    if (outcome !== 'blocked') return outcome === 'removed'
    removalBlocked()
    return 'stop'
}))

/** The most characters one commit deletes. */
const deleteBatch = 128

/** Deletes characters a batch at a time and resolves how many it deleted, stopping at a failure. */
const deletePermanently = (ids: string[]) => trackCharacterRemoval(ids, async () => {
    let deleted = 0
    try {
        for (let offset = 0; offset < ids.length; offset += deleteBatch) {
            const count = await deleteConfirmedCharacters(ids.slice(offset, offset + deleteBatch))
            if (count === 'blocked') {
                removalBlocked()
                break
            }
            deleted += count
        }
    } catch (error) {
        alertError(backgroundErrorMessage(error))
    }
    return deleted
})

// Each action below resolves whether it changed a character, which it does not when it is cancelled or refused.

/** Moves characters to the trash after one confirmation; undo puts them back where they were. */
export async function trashCatalogCharacters(ids: string[], names: string[]): Promise<boolean> {
    if (!ids.length || generating() || !await confirmRemoval(ids, names, false)) return false
    const before = currentCatalogOrder()
    const trashed = await moveToTrash(ids)
    if (!trashed.length) return false
    const message = count(text().trashed, trashed.length)
    // Undo would also revert an order change made while trashing, so it is offered only for the order trashing alone leaves.
    if (orderIs(repairCharacterOrder(before, activeCharacterIds(DBState.db.characters)))) undoableOrder(message, before, [], () => recoverFromTrash(trashed))
    else showCatalogToast(message)
    return true
}

export async function recoverCatalogCharacters(ids: string[]): Promise<boolean> {
    const archived = ids.filter(isArchived)
    const recovered = await recoverFromTrash(ids)
    if (!recovered.length) return false
    showCatalogToast(count(text().recovered, recovered.length), [{
        label: text().undo,
        run: async () => {
            const trashed = await moveToTrash(recovered)
            const again = trashed.filter(id => archived.includes(id))
            if ((await archiveCharactersWithConfirmation(again, false)).length < again.length) return
            if (trashed.length) showCatalogToast(text().undone)
        },
    }])
    return true
}

export async function deleteCatalogCharacters(ids: string[], names: string[]): Promise<boolean> {
    if (!ids.length || generating() || !await confirmRemoval(ids, names, true)) return false
    const deleted = await deletePermanently(ids)
    if (!deleted) return false
    showCatalogToast(count(text().deleted, deleted))
    return true
}

export async function archiveCatalogCharacters(ids: string[], confirm = true): Promise<boolean> {
    const archived = await archiveCharactersWithConfirmation(ids, confirm)
    if (!archived.length) return false
    showCatalogToast(count(text().archived, archived.length), [{
        label: text().undo,
        run: async () => {
            if ((await restoreArchivedCharacters(archived, false)).length) showCatalogToast(text().undone)
        },
    }])
    return true
}

export async function restoreCatalogCharacters(ids: string[]): Promise<boolean> {
    const restored = await restoreArchivedCharacters(ids, true)
    if (!restored.length) return false
    showCatalogToast(count(text().restored, restored.length), [{
        label: text().undo,
        run: async () => {
            if ((await archiveCharactersWithConfirmation(restored, false)).length) showCatalogToast(text().undone)
        },
    }])
    return true
}
