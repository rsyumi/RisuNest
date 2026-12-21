import { get } from 'svelte/store'
import { v4 } from 'uuid'
import { language } from '../../lang'
import { alertCheckboxConfirm, alertError, alertToast } from '../alert'
import { removeConfirmedCharacter } from '../characters'
import { checkCharOrder } from '../globalApi.svelte'
import { doingChat } from '../process/index.svelte'
import { backgroundErrorMessage } from '../storage/backgroundErrorMessage'
import { archiveCharactersWithConfirmation, restoreArchivedCharacters } from '../storage/characterArchive'
import { activeCharacterIds, appendCharacterIdToOrder, repairCharacterOrder } from '../storage/characterOrderMutation'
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
const findIn = (order: CharacterOrder, id: string) => order.find((entry): entry is folder => typeof entry !== 'string' && entry.id === id)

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
        const target = findIn(next, drop.folder)
        undoableOrder(strings.movedInto.replace('{0}', target?.name ?? ''), before)
    } else if (drop.type === 'out') {
        undoableOrder(strings.movedOut, before)
    } else {
        undoableOrder(moved > 1 ? count(strings.movedMany, moved) : strings.moved, before)
    }
    return true
}

let managerBefore: folder | null = null

/** Opens the folder manager and offers undo for what it saves or deletes. */
export function openCatalogFolderManager(folderId: string, anchor: { top: number, right: number }) {
    managerBefore = findIn(currentCatalogOrder(), folderId) ?? null
    openFolderManager(folderId, anchor)
    if (folderManager.folderId !== folderId) managerBefore = null
}

/** Call from an effect that reads `folderManager.folderId`. Undo restores only that folder, as it was when opened. */
export function settleCatalogFolderManager() {
    const entry = managerBefore
    if (!entry || folderManager.folderId === entry.id) return
    managerBefore = null
    const order = currentCatalogOrder()
    const now = findIn(order, entry.id)
    const restored = now ? order.map(item => item === now ? { ...entry, data: now.data } : item) : withoutCatalogCharacters(order, entry.data)
    // A deleted folder left its characters where it was.
    if (!now) restored.splice(Math.max(0, order.findIndex(item => typeof item === 'string' && entry.data.includes(item))), 0, entry)
    if (orderKey(restored) !== orderKey(order)) undoableOrder(now ? text().folderEdited : text().folderDeleted, restored)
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

const recoverFromTrash = (ids: string[]) => eachCharacter(ids, id => mutatePersistentCharacterDetail(id, 'character-restore', ({ root, character }) => {
    if (character.trashTime === undefined) return
    delete character.trashTime
    appendCharacterIdToOrder(root, id)
}))

// With a trash callback the sidebar order drops the folders this leaves empty, as moves in the catalog do.
const removeCharacters = (ids: string[], type: 'normal' | 'permanent') => eachCharacter(ids, async id => {
    const outcome = await removeConfirmedCharacter(id, type, type === 'normal' ? () => {} : undefined)
    if (outcome !== 'blocked') return outcome === 'removed'
    generating()
    return 'stop'
})

/** Moves characters to the trash after one confirmation; undo puts them back where they were. */
export async function trashCatalogCharacters(ids: string[], names: string[]) {
    if (!ids.length || generating() || !await confirmRemoval(ids, names, false)) return
    const before = currentCatalogOrder()
    const trashed = await removeCharacters(ids, 'normal')
    if (!trashed.length) return
    // What trashing alone leaves; any other change to the order keeps the recovered characters at the end.
    const after = repairCharacterOrder(before, activeCharacterIds(DBState.db.characters))
    showCatalogToast(count(text().trashed, trashed.length), [{
        label: text().undo,
        run: async () => {
            const recovered = await recoverFromTrash(trashed)
            if (!recovered.length) return
            if (orderKey(withoutCatalogCharacters(currentCatalogOrder(), recovered)) === orderKey(after)) {
                writeOrder(withoutCatalogCharacters(before, trashed.filter(id => !recovered.includes(id))))
            }
            showCatalogToast(text().undone)
        },
    }])
}

export async function recoverCatalogCharacters(ids: string[]) {
    const recovered = await recoverFromTrash(ids)
    if (!recovered.length) return
    showCatalogToast(count(text().recovered, recovered.length), [{
        label: text().undo,
        run: async () => {
            if ((await removeCharacters(recovered, 'normal')).length) showCatalogToast(text().undone)
        },
    }])
}

export async function deleteCatalogCharacters(ids: string[], names: string[]) {
    if (!ids.length || generating() || !await confirmRemoval(ids, names, true)) return
    const deleted = await removeCharacters(ids, 'permanent')
    if (deleted.length) showCatalogToast(count(text().deleted, deleted.length))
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
