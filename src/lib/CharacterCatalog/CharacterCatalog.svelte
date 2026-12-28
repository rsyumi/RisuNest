<script lang="ts">
    import ArchiveIcon from '@lucide/svelte/icons/archive'
    import ArchiveRestoreIcon from '@lucide/svelte/icons/archive-restore'
    import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left'
    import CheckIcon from '@lucide/svelte/icons/check'
    import ChevronsDownUpIcon from '@lucide/svelte/icons/chevrons-down-up'
    import ChevronsUpDownIcon from '@lucide/svelte/icons/chevrons-up-down'
    import FolderCogIcon from '@lucide/svelte/icons/folder-cog'
    import FolderInputIcon from '@lucide/svelte/icons/folder-input'
    import FolderOutputIcon from '@lucide/svelte/icons/folder-output'
    import FolderPlusIcon from '@lucide/svelte/icons/folder-plus'
    import ImportIcon from '@lucide/svelte/icons/import'
    import LayoutGridIcon from '@lucide/svelte/icons/layout-grid'
    import ListIcon from '@lucide/svelte/icons/list'
    import ListChecksIcon from '@lucide/svelte/icons/list-checks'
    import MessageSquareIcon from '@lucide/svelte/icons/message-square'
    import PlusIcon from '@lucide/svelte/icons/plus'
    import SearchIcon from '@lucide/svelte/icons/search'
    import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal'
    import TrashIcon from '@lucide/svelte/icons/trash'
    import Undo2Icon from '@lucide/svelte/icons/undo-2'
    import XIcon from '@lucide/svelte/icons/x'
    import { onDestroy } from 'svelte'
    import { currentLocale, language } from 'src/lang'
    import { importCharacter } from 'src/ts/characterCards'
    import { isCharacterBeingRemoved } from 'src/ts/characterRemovals.svelte'
    import { addCharacter, changeChar } from 'src/ts/characters'
    import {
        folderOfCharacters,
        folderView,
        moveCatalogItems,
        sidebarPositions,
        sortedCharacters,
        type CatalogCharacter,
        type CatalogDrop,
        type CatalogMoving,
        type CatalogSort,
        type CatalogTab,
        type CharacterOrder,
    } from 'src/ts/gui/characterCatalog'
    import {
        archiveCatalogCharacters,
        catalogToast,
        catalogView,
        currentCatalogOrder,
        deleteCatalogCharacters,
        hideCatalogToast,
        moveCatalog,
        openCatalogFolderManager,
        recoverCatalogCharacters,
        restoreCatalogCharacters,
        settleCatalogFolderManager,
        trashCatalogCharacters,
    } from 'src/ts/gui/characterCatalogActions.svelte'
    import { createCatalogDrag, itemOf, type CatalogDragItem } from 'src/ts/gui/catalogDrag.svelte'
    import { applyFolderDraft, folderFrameImage, resolveFolderAppearance } from 'src/ts/gui/folderAppearance'
    import { findFolder, folderManager } from 'src/ts/gui/folderManager.svelte'
    import { isPlaygroundCharacter } from 'src/ts/playgroundCharacter'
    import { archivedAt, archivedConversationCount, archiveIsAvailable, characterIsArchived, formatArchivedAt } from 'src/ts/storage/characterArchive'
    import { uniqueCharacterOrder } from 'src/ts/storage/characterOrderMutation'
    import type { folder } from 'src/ts/storage/database.svelte'
    import { getCatalogConversationCount } from 'src/ts/storage/workingSetCatalog'
    import { DBState, MobileSearch } from 'src/ts/stores.svelte'
    import { backNavigationLayer, modalNavigation } from 'src/ts/ui/modalNavigation'
    import { RepresentativeImageList } from 'src/ts/ui/representativeImagePriority'
    import CatalogFolderFace from './CatalogFolderFace.svelte'
    import CatalogImage from './CatalogImage.svelte'
    import CatalogItem, { type CatalogFolderLook } from './CatalogItem.svelte'

    interface Props {
        endGrid?: () => void
        /** The beta mobile GUI: its header holds the search, and there is no back button. */
        compact?: boolean
    }

    let { endGrid = () => {}, compact = false }: Props = $props()

    const strings = $derived(language.risuNest.catalog)
    const archiveText = $derived(language.risuNest.archive)
    const pageSize = 48
    const gap = 8
    const minCell = { small: 76, medium: 112, large: 156 }
    const framePresets: Record<string, string> = {
        red: 'bg-red-700/20', yellow: 'bg-yellow-700/20', green: 'bg-green-700/20', blue: 'bg-blue-700/20',
        indigo: 'bg-indigo-700/20', purple: 'bg-purple-700/20', pink: 'bg-pink-700/20',
    }
    const archiveAvailable = archiveIsAvailable()
    const supportsAutomaticLoading = typeof IntersectionObserver !== 'undefined'
    const agoFormatter = $derived(new Intl.RelativeTimeFormat(currentLocale(), { style: 'short' }))

    const imagePriority = new RepresentativeImageList()
    onDestroy(() => {
        imagePriority.dispose()
        hideCatalogToast()
    })

    if (catalogView.tab === 'archive' && !archiveAvailable) catalogView.tab = 'folders'

    let search = $state('')
    const query = $derived((compact ? $MobileSearch : search).trim())
    let rootWidth = $state(0)
    let listWidth = $state(0)
    let body: HTMLDivElement | undefined = $state()
    let sentinel: HTMLDivElement | undefined = $state()
    let visibleCount = $state(pageSize)
    const narrow = $derived(rootWidth > 0 && rootWidth < 640)

    type Row = CatalogCharacter & { readonly archivedChats: number, readonly archivedAt: number | undefined }
    const rows = $derived.by(() => {
        const listed = new Map<string, Row>()
        const archived: Row[] = []
        const trash: Row[] = []
        DBState.db.characters.forEach((character, index) => {
            if (isPlaygroundCharacter(character)) return
            let chats: number | undefined
            const row: Row = {
                id: character.chaId,
                index,
                name: character.name || 'Unnamed',
                image: character.image,
                // Read only for the cards shown and the chat sort.
                get chats() { return chats ??= getCatalogConversationCount(character) },
                get archivedChats() { return archivedConversationCount(character) },
                get archivedAt() { return archivedAt(character) },
                lastInteraction: character.lastInteraction || 0,
                archived: characterIsArchived(character),
                trashTime: character.trashTime,
            }
            if (character.trashTime) trash.push(row)
            else {
                listed.set(row.id, row)
                if (row.archived) archived.push(row)
            }
        })
        return { listed, archived, trash }
    })
    const order = $derived(uniqueCharacterOrder(DBState.db.characterOrder))
    const owners = $derived(folderOfCharacters(order))

    // The folder being edited shows its unsaved draft.
    const draftFolder = $derived.by(() => {
        const draft = folderManager.draft
        const found = folderManager.folderId && draft ? findFolder(folderManager.folderId) : null
        return found && draft ? applyFolderDraft(found.folder, draft) : null
    })
    function look(stored: folder): CatalogFolderLook {
        const shown = draftFolder?.id === stored.id ? draftFolder : stored
        const appearance = resolveFolderAppearance(shown)
        return { name: shown.name, appearance, image: shown.imgFile }
    }

    type CharacterEntry = { kind: 'character', key: string, character: Row, parent?: string }
    type FolderEntry = { kind: 'folder', key: string, folder: folder, members: Row[], total: number, open: boolean, column: number }
    type FrameEntry = { kind: 'frame', key: string, folder: folder, members: Row[], column: number }
    type Entry = CharacterEntry | FolderEntry | FrameEntry

    const tab = $derived(catalogView.tab)
    const layout = $derived(catalogView.layout)
    const columns = $derived(layout === 'list' ? 1 : Math.max(2, Math.floor((listWidth + gap) / (minCell[catalogView.size] + gap))))
    const cellWidth = $derived(listWidth ? (listWidth - gap * (columns - 1)) / columns - 8 : 100)
    const restricted = $derived(tab !== 'folders' || !!query)
    const isOpen = (id: string) => !!query || catalogView.openFolders.includes(id)

    const flat = $derived.by((): { entries: Entry[], characters: Row[], units: number, folders: number } => {
        if (tab === 'folders') {
            const items = folderView(order, rows.listed, query)
            const entries: Entry[] = []
            let frames: FrameEntry[] = []
            let units = 0
            let folders = 0
            items.forEach((item, index) => {
                const column = index % columns
                if (item.kind === 'character') {
                    entries.push({ kind: 'character', key: item.id, character: rows.listed.get(item.id)! })
                } else {
                    folders++
                    const members = item.members.map(id => rows.listed.get(id)!)
                    const open = isOpen(item.id)
                    entries.push({ kind: 'folder', key: `folder:${item.id}`, folder: item.folder, members, total: item.total, open, column })
                    if (open) frames.push({ kind: 'frame', key: `frame:${item.id}`, folder: item.folder, members, column })
                    units += open ? members.length : 0
                }
                units++
                if (column === columns - 1 || index === items.length - 1) {
                    entries.push(...frames)
                    frames = []
                }
            })
            // Selection follows the cards on screen, in screen order, so closed folders keep their characters out of it.
            const characters = entries.flatMap(entry => entry.kind === 'character' ? [entry.character] : entry.kind === 'frame' ? entry.members : [])
            return { entries, characters, units, folders }
        }
        const source = tab === 'all' ? rows.listed.values() : tab === 'archive' ? rows.archived : rows.trash
        const sorted = tab === 'trash'
            ? sortedCharacters(source, 'name', query, new Map()).sort((a, b) => (b.trashTime ?? 0) - (a.trashTime ?? 0))
            : sortedCharacters(source, tab === 'all' ? catalogView.sort : 'recent', query, sidebarPositions(order))
        return {
            entries: sorted.map(character => ({ kind: 'character', key: character.id, character })),
            characters: sorted,
            units: sorted.length,
            folders: 0,
        }
    })

    const visible = $derived.by(() => {
        let left = visibleCount
        const out: Entry[] = []
        for (const entry of flat.entries) {
            if (left <= 0) break
            if (entry.kind === 'frame') {
                const members = entry.members.slice(0, left)
                left -= members.length
                if (members.length) out.push({ ...entry, members })
            } else {
                out.push(entry)
                left--
            }
        }
        return out
    })
    const hasMore = $derived(visibleCount < flat.units)
    $effect(() => {
        imagePriority.setOrder(visible.flatMap(entry => entry.kind === 'character' ? [entry.character.image]
            : entry.kind === 'frame' ? entry.members.map(member => member.image) : entry.members.slice(0, 3).map(member => member.image)))
    })
    $effect(() => {
        void query
        void tab
        visibleCount = pageSize
    })
    $effect(() => {
        void visibleCount
        if (!supportsAutomaticLoading || !body || !sentinel || !hasMore) return
        const observer = new IntersectionObserver((entries) => {
            if (entries[0]?.isIntersecting) visibleCount = Math.min(visibleCount + pageSize, flat.units)
        }, { root: body, rootMargin: '240px 0px', threshold: 0 })
        observer.observe(sentinel)
        return () => observer.disconnect()
    })
    $effect(() => {
        void folderManager.folderId
        settleCatalogFolderManager()
    })

    // Selection.
    let selecting = $state(false)
    let picking = $state(false)
    let selected = $state<string[]>([])
    let lastToggled: string | null = null
    const selectedSet = $derived(new Set(selected))
    const selectedRows = $derived(selected.map(id => rows.listed.get(id) ?? rows.trash.find(row => row.id === id)).filter((row): row is Row => !!row))

    function endSelection() {
        selecting = false
        picking = false
        selected = []
        lastToggled = null
    }
    $effect(() => {
        void tab
        endSelection()
    })
    // Characters that leave the tab or are being removed leave the selection.
    $effect(() => {
        const present = new Set(flat.characters.map(row => row.id).filter(id => !isCharacterBeingRemoved(id)))
        if (selected.some(id => !present.has(id))) selected = selected.filter(id => present.has(id))
    })

    function toggle(id: string, range = false) {
        if (range && lastToggled) {
            const ids = flat.characters.map(row => row.id)
            const from = ids.indexOf(lastToggled)
            const to = ids.indexOf(id)
            if (from >= 0 && to >= 0) {
                const span = ids.slice(Math.min(from, to), Math.max(from, to) + 1)
                selected = [...new Set([...selected, ...span])]
                lastToggled = id
                return
            }
        }
        selected = selectedSet.has(id) ? selected.filter(other => other !== id) : [...selected, id]
        lastToggled = id
    }
    function startSelection(id?: string) {
        if (!selecting) {
            selecting = true
            selected = []
        }
        if (id && !selectedSet.has(id)) toggle(id)
    }
    function selectAll() {
        const ids = flat.characters.map(row => row.id).filter(id => !isCharacterBeingRemoved(id))
        selected = selected.length === ids.length ? [] : ids
    }

    // Opening and toggling.
    async function openCharacter(row: Row) {
        if (row.archived) {
            await restoreCatalogCharacters([row.id])
            return
        }
        if (await changeChar(row.index)) endGrid()
    }
    let importing = $state(false)
    async function importFromFile() {
        if (importing) return
        importing = true
        try {
            const id = await importCharacter()
            if (!id) return
            const row = rows.listed.get(id)
            if (row) await openCharacter(row)
        } finally {
            importing = false
        }
    }
    function toggleFolder(id: string) {
        if (query) return
        catalogView.openFolders = catalogView.openFolders.includes(id)
            ? catalogView.openFolders.filter(other => other !== id)
            : [...catalogView.openFolders, id]
    }
    function activateCharacter(event: MouseEvent, row: Row) {
        if (picking || selecting) {
            toggle(row.id, event.shiftKey)
            return
        }
        if (event.ctrlKey || event.metaKey) {
            startSelection(row.id)
            return
        }
        void openCharacter(row)
    }
    function folderAnchor(element: HTMLElement) {
        const box = element.getBoundingClientRect()
        return { top: box.top, right: box.right }
    }
    function manageFolder(id: string, element: HTMLElement | null) {
        closeMenu()
        const anchor = element ? folderAnchor(element) : { top: 80, right: 0 }
        openCatalogFolderManager(id, anchor)
    }
    function folderElement(id: string) {
        return body?.querySelector<HTMLElement>(`[data-catalog-kind="folder"][data-catalog-id="${CSS.escape(id)}"]`) ?? null
    }

    // Drag and drop.
    let dragOrder: CharacterOrder | null = null
    const accepted = new Map<string, boolean>()
    const stubFolder = (data: string[]): folder => ({ id: '', name: '', data, color: '' })
    function movingFor(item: CatalogDragItem): CatalogMoving {
        if (item.kind === 'folder') return { kind: 'folder', id: item.id }
        if (selecting && selectedSet.has(item.id)) return { kind: 'character', ids: [...selected] }
        return { kind: 'character', ids: [item.id] }
    }
    const drag = createCatalogDrag({
        layout: () => catalogView.layout,
        restricted: () => restricted,
        canDrag: () => !picking && (tab === 'folders' || tab === 'all'),
        accepts(item, drop) {
            const key = `${item.kind}:${item.id}:${JSON.stringify(drop)}`
            let ok = accepted.get(key)
            if (ok === undefined) {
                dragOrder ??= currentCatalogOrder()
                ok = moveCatalogItems(dragOrder, movingFor(item), drop, stubFolder) !== dragOrder
                accepted.set(key, ok)
            }
            return ok
        },
        commit(item, drop) {
            const moving = movingFor(item)
            if (moveCatalog(moving, drop, anchorOf) && moving.kind === 'character' && moving.ids.length > 1) {
                endSelection()
            }
        },
        release(item, element) {
            if (item.kind === 'folder') {
                const box = element.getBoundingClientRect()
                openMenu({ x: box.left + box.width / 2, y: box.top + box.height / 2 }, { kind: 'folder', id: item.id }, element)
                return
            }
            if (picking) toggle(item.id)
            else startSelection(item.id)
        },
        scroller: () => body,
    })
    const dragView = drag.view
    function press(event: PointerEvent, element: HTMLElement) {
        dragOrder = null
        accepted.clear()
        drag.press(event, element)
    }
    const dragging = $derived(dragView.dragging)
    const dragMoving = $derived(dragView.item ? movingFor(dragView.item) : null)
    const dragCount = $derived(dragMoving?.kind === 'character' ? dragMoving.ids.length : 1)
    const dragFolder = $derived(dragView.item?.kind === 'folder' ? order.find((entry): entry is folder => typeof entry !== 'string' && entry.id === dragView.item!.id) ?? null : null)
    const dragRow = $derived(dragView.item?.kind === 'character' ? rows.listed.get(dragView.item.id) ?? null : null)
    const docked = $derived(dragging && dragView.item?.kind === 'character')
    const dragInFolder = $derived(dragMoving?.kind === 'character' && dragMoving.ids.some(id => owners.has(id)))
    const rootFolders = $derived(order.filter((entry): entry is folder => typeof entry !== 'string' && entry.data.some(id => rows.listed.has(id))))

    function nameOf(id: string): string {
        const row = rows.listed.get(id)
        if (row) return row.name
        return rootFolders.find(entry => entry.id === id)?.name ?? ''
    }
    const hint = $derived.by((): { text: string, tone: 'ok' | 'wait' | 'bad' } | null => {
        if (dragView.held && !dragging) return { text: dragView.item?.kind === 'folder' ? strings.holdFolderHint : strings.holdHint, tone: 'wait' }
        if (!dragging) return null
        const target = dragView.target
        if (!target) return restricted ? { text: strings.dropOnFolder, tone: 'bad' } : null
        if ('bad' in target) return dragView.item?.kind === 'folder' ? { text: strings.noFolderInFolder, tone: 'bad' } : null
        const drop = target.drop
        const textFor = (value: CatalogDrop): string => {
            switch (value.type) {
                case 'before': return strings.moveBefore.replace('{0}', nameOf(value.id))
                case 'after': return strings.moveAfter.replace('{0}', nameOf(value.id))
                case 'end': return strings.moveEnd
                case 'into': return strings.putInto.replace('{0}', nameOf(value.folder))
                case 'group': case 'newFolder': return strings.makeFolder
                case 'out': return strings.moveOut
            }
        }
        return { text: textFor(drop), tone: target.arm && !dragView.armed ? 'wait' : 'ok' }
    })

    // Menus and sheets.
    type MenuTarget = { kind: 'character' | 'folder', id: string }
    let menu = $state<{ x: number, y: number, target: MenuTarget, element: HTMLElement | null } | null>(null)
    let moveSheet = $state<string[] | null>(null)
    let viewMenu = $state<{ x: number, y: number } | null>(null)
    function openMenu(at: { x: number, y: number }, target: MenuTarget, element: HTMLElement | null) {
        if (picking) return
        menu = { ...at, target, element }
    }
    function closeMenu() {
        menu = null
    }
    function menuFor(at: { x: number, y: number }, element: HTMLElement) {
        const item = itemOf(element)
        if (item) openMenu(at, { kind: item.kind, id: item.id }, element)
    }
    function placed(at: { x: number, y: number }, width: number, height: number) {
        return {
            left: Math.max(8, Math.min(at.x, innerWidth - width - 8)),
            top: Math.max(8, Math.min(at.y, innerHeight - height - 8)),
        }
    }
    let menuHeight = $state(0)
    const menuTarget = $derived(menu?.target ?? null)
    const menuRow = $derived(menuTarget?.kind === 'character' ? rowsFor([menuTarget.id])[0] : undefined)
    const menuAt = $derived(menu ? placed(menu, 220, menuHeight || 200) : { left: 0, top: 0 })
    const viewAt = $derived(viewMenu ? placed(viewMenu, 240, 140) : { left: 0, top: 0 })
    const sheetIds = $derived(moveSheet ?? [])
    /** Runs a menu action with what the menu was opened on, after closing it. */
    function fromMenu(run: (target: MenuTarget, row: Row | undefined, element: HTMLElement | null) => unknown) {
        return () => {
            if (!menu) return
            const { target, element } = menu
            const row = menuRow
            closeMenu()
            run(target, row, element)
        }
    }
    function selectInside(folderId: string) {
        const members = (order.find((entry): entry is folder => typeof entry !== 'string' && entry.id === folderId)?.data ?? []).filter(id => rows.listed.has(id))
        if (!catalogView.openFolders.includes(folderId) && !query) toggleFolder(folderId)
        selecting = true
        selected = [...new Set([...selected, ...members])]
    }

    function rowsFor(ids: string[]): Row[] {
        return ids.map(id => rows.listed.get(id) ?? rows.trash.find(row => row.id === id)).filter((row): row is Row => !!row)
    }
    /**
     * Ends the selection once an action on `ids` changed something. A cancelled action keeps it, and so does one
     * that others were selected during.
     */
    async function endSelectionAfter(ids: string[], action: Promise<boolean>) {
        if (await action && selecting && selected.every(id => ids.includes(id))) endSelection()
    }
    function trash(ids: string[]) {
        const targets = rowsFor(ids).filter(row => !row.archived)
        void endSelectionAfter(ids, trashCatalogCharacters(targets.map(row => row.id), targets.map(row => row.name)))
    }
    function deletePermanently(ids: string[]) {
        const targets = rowsFor(ids)
        void endSelectionAfter(ids, deleteCatalogCharacters(targets.map(row => row.id), targets.map(row => row.name)))
    }
    function archive(ids: string[]) {
        void endSelectionAfter(ids, archiveCatalogCharacters(rowsFor(ids).filter(row => !row.archived).map(row => row.id)))
    }
    function restore(ids: string[]) {
        void endSelectionAfter(ids, restoreCatalogCharacters(rowsFor(ids).filter(row => row.archived).map(row => row.id)))
    }
    function recover(ids: string[]) {
        void endSelectionAfter(ids, recoverCatalogCharacters(ids))
    }
    function moveTo(ids: string[], drop: CatalogDrop) {
        moveSheet = null
        if (moveCatalog({ kind: 'character', ids }, drop, anchorOf)) endSelection()
    }
    function anchorOf(folderId: string) {
        const element = folderElement(folderId)
        return element ? folderAnchor(element) : undefined
    }
    function createFromPicked() {
        const ids = [...selected]
        if (!ids.length) return
        moveTo(ids, { type: 'newFolder' })
    }

    const movingAllIn = (ids: string[], folderId: string) => ids.length > 0 && ids.every(id => owners.get(id)?.id === folderId)

    function hasRow(entry: Entry): entry is CharacterEntry { return entry.kind === 'character' }
    const sortLabels: Record<CatalogSort, string> = $derived({ recent: strings.sortRecent, name: strings.sortName, chats: strings.sortChats, sidebar: strings.sortSidebar })
    const tabs = $derived<{ id: CatalogTab, label: string, count: number }[]>([
        { id: 'folders', label: strings.folders, count: rows.listed.size },
        { id: 'all', label: strings.all, count: rows.listed.size },
        ...(archiveAvailable ? [{ id: 'archive' as const, label: archiveText.tab, count: rows.archived.length }] : []),
        { id: 'trash', label: language.trash, count: rows.trash.length },
    ])
    const summary = $derived.by(() => {
        if (query) return strings.results.replace('{0}', flat.characters.length.toLocaleString())
        if (tab === 'folders') return strings.summary.replace('{0}', rows.listed.size.toLocaleString()).replace('{1}', flat.folders.toLocaleString())
        return strings.characters.replace('{0}', flat.characters.length.toLocaleString())
    })
    const allOpen = $derived(rootFolders.length > 0 && rootFolders.every(entry => catalogView.openFolders.includes(entry.id)))

    function ago(time: number) {
        if (!time) return ''
        const diff = Date.now() - time
        const steps: [number, Intl.RelativeTimeFormatUnit][] = [[3600000, 'minute'], [86400000, 'hour'], [604800000, 'day'], [2592000000, 'week'], [31536000000, 'month']]
        const sizes: Record<string, number> = { minute: 60000, hour: 3600000, day: 86400000, week: 604800000, month: 2592000000, year: 31536000000 }
        const unit = steps.find(([limit]) => diff < limit)?.[1] ?? 'year'
        return agoFormatter.format(-Math.floor(diff / sizes[unit]), unit)
    }
    const selectionHasActive = $derived(selectedRows.some(row => !row.archived))
    const selectionHasArchived = $derived(selectedRows.some(row => row.archived))
</script>

{#snippet characterMeta(row: Row)}
    {#if row.archived && tab === 'archive'}
        <span>{archiveText.archivedAt.replace('{0}', String(row.archivedChats)).replace('{1}', formatArchivedAt(row.archivedAt))}</span>
    {:else if row.archived}
        <span>{archiveText.listedAs}</span>
    {:else}
        <MessageSquareIcon size={12} />
        <span>{row.chats.toLocaleString()}{row.lastInteraction ? ` · ${ago(row.lastInteraction)}` : ''}</span>
    {/if}
{/snippet}

{#snippet folderMeta(total: number)}
    <span>{language.risuNest.folderManager.characterCount.replace('{0}', total.toLocaleString())}</span>
{/snippet}

{#snippet character(row: Row, parent?: string)}
    {@const tag = tab === 'all' ? owners.get(row.id) : undefined}
    <CatalogItem
        kind="character"
        id={row.id}
        {parent}
        {layout}
        name={row.name}
        image={row.image}
        archived={row.archived}
        tag={tag ? look(tag) : null}
        wrapMeta={row.archived && tab === 'archive'}
        faceSize={cellWidth}
        selectable={!dragging}
        selecting={selecting || picking}
        selected={selectedSet.has(row.id)}
        removing={isCharacterBeingRemoved(row.id)}
        {imagePriority}
        press={press}
        activate={(event) => activateCharacter(event, row)}
        toggle={(event) => { if (!selecting && !picking) startSelection(); toggle(row.id, event.shiftKey) }}
        menu={menuFor}
    >
        {#snippet meta()}{@render characterMeta(row)}{/snippet}
    </CatalogItem>
{/snippet}

{#snippet folderTile(entry: FolderEntry)}
    {@const shown = look(entry.folder)}
    <CatalogItem
        kind="folder"
        id={entry.folder.id}
        {layout}
        name={shown.name}
        folder={shown}
        preview={entry.members.slice(0, 3).map(member => member.image)}
        total={entry.total}
        open={entry.open}
        faceSize={cellWidth}
        selectable={false}
        selecting={selecting || picking}
        selected={false}
        marked={folderManager.folderId === entry.folder.id}
        {imagePriority}
        press={press}
        activate={() => toggleFolder(entry.folder.id)}
        toggle={() => {}}
        menu={menuFor}
    >
        {#snippet meta()}{@render folderMeta(entry.total)}{/snippet}
    </CatalogItem>
{/snippet}

{#snippet frame(entry: FrameEntry)}
    {@const shown = look(entry.folder)}
    <div
        class="catalog-frame {layout === 'grid' ? framePresets[shown.appearance.preset] ?? 'bg-darkbg/20' : ''}"
        class:list={layout === 'list'}
        style:background-color={layout === 'grid' && shown.appearance.stops ? 'transparent' : undefined}
        style:background-image={layout === 'grid' ? folderFrameImage(shown.appearance) : undefined}
        style:--own={`${(entry.column + 0.5) * 100 / columns}%`}
        data-catalog-frame={entry.folder.id}
        role="group"
        aria-label={shown.name}
    >
        <div class="catalog-items" class:catalog-grid={layout === 'grid'} style:--cols={columns}>
            {#each entry.members as row (row.id)}
                {@render character(row, entry.folder.id)}
            {/each}
        </div>
    </div>
{/snippet}

{#snippet folderChip(entry: folder)}
    {@const shown = look(entry)}
    {@const current = dragMoving?.kind === 'character' && movingAllIn(dragMoving.ids, entry.id)}
    <div class="catalog-chip" class:hot={dragView.target && !('bad' in dragView.target) && dragView.target.drop.type === 'into' && dragView.target.drop.folder === entry.id} class:current data-catalog-dock="into" data-catalog-folder={entry.id}>
        <CatalogFolderFace appearance={shown.appearance} image={shown.image} size={38} class="catalog-chip-face" />
        <span>{shown.name}</span>
    </div>
{/snippet}

<div
    class="risunest-ui catalog catalog-size-{catalogView.size}"
    class:catalog-dragging={dragging}
    class:compact
    bind:clientWidth={rootWidth}
    use:drag.surface
>
    <div class="catalog-top">
        {#if picking}
            <div class="catalog-row-bar">
                <button type="button" class="catalog-ib" aria-label={language.cancel} onclick={endSelection}><XIcon size={20} /></button>
                <span class="catalog-ttl catalog-grow">{strings.pickForFolder}</span>
                <button type="button" class="catalog-btn pri" disabled={!selected.length} onclick={createFromPicked}>
                    <FolderPlusIcon size={16} />{strings.createWith.replace('{0}', selected.length.toLocaleString())}
                </button>
            </div>
        {:else if selecting}
            <!-- Escape during a drag cancels the drag, not the selection. -->
            <div class="catalog-row-bar wrap" use:backNavigationLayer={{ close: endSelection, leaveEscape: () => !!dragView.item }}>
                <button type="button" class="catalog-ib" aria-label={strings.endSelection} onclick={endSelection}><XIcon size={20} /></button>
                <span class="catalog-ttl">{strings.selected.replace('{0}', selected.length.toLocaleString())}</span>
                <button type="button" class="catalog-btn" onclick={selectAll}><ListChecksIcon size={16} />{strings.selectAll}</button>
                <span class="catalog-grow"></span>
                {#if !narrow}{@render actions()}{/if}
            </div>
        {:else}
            {@const iconsOnly = rootWidth > 0 && rootWidth < 768}
            <div class="catalog-row-bar">
                {#if !compact}
                    <button type="button" class="catalog-ib" aria-label={language.close} onclick={() => endGrid()}><ArrowLeftIcon size={20} /></button>
                    <label class="catalog-search">
                        <SearchIcon size={18} />
                        <input type="search" bind:value={search} placeholder={language.search} autocomplete="off" aria-label={language.search} />
                    </label>
                {:else}
                    <span class="catalog-count catalog-grow">{summary}</span>
                {/if}
                <button type="button" class="catalog-btn" class:catalog-ib={iconsOnly} aria-label={language.importCharacter}
                    title={language.importCharacter} disabled={importing} onclick={importFromFile}>
                    <ImportIcon size={18} />{#if !iconsOnly}{language.importCharacter}{/if}
                </button>
                {#if tab === 'folders' || tab === 'all'}
                    <button type="button" class="catalog-btn" class:catalog-ib={iconsOnly} aria-label={strings.newFolder} title={strings.newFolder} onclick={() => { picking = true; selected = [] }}>
                        <FolderPlusIcon size={18} />{#if !iconsOnly}{strings.newFolder}{/if}
                    </button>
                {/if}
                <button type="button" class="catalog-btn" class:catalog-ib={iconsOnly} aria-label={language.select} title={language.select} onclick={() => startSelection()}>
                    <ListChecksIcon size={18} />{#if !iconsOnly}{language.select}{/if}
                </button>
            </div>
        {/if}
        <div class="catalog-row-bar wrap">
            <div class="catalog-tabs" role="tablist">
                {#each tabs as item (item.id)}
                    <button type="button" role="tab" class="catalog-tab" class:on={tab === item.id} aria-selected={tab === item.id} onclick={() => { catalogView.tab = item.id }}>
                        {item.label}{#if item.id !== 'folders'}<small>{item.count.toLocaleString()}</small>{/if}
                    </button>
                {/each}
            </div>
            <span class="catalog-grow"></span>
            {#if !compact}<span class="catalog-count">{summary}</span>{/if}
            {#if tab === 'folders' && rootFolders.length && !query}
                <button type="button" class="catalog-ib" aria-label={allOpen ? strings.collapseAll : strings.expandAll} title={allOpen ? strings.collapseAll : strings.expandAll}
                    onclick={() => { catalogView.openFolders = allOpen ? [] : rootFolders.map(entry => entry.id) }}>
                    {#if allOpen}<ChevronsDownUpIcon size={18} />{:else}<ChevronsUpDownIcon size={18} />{/if}
                </button>
            {/if}
            {#if tab === 'all'}
                <select class="catalog-sort" aria-label={strings.sort} bind:value={catalogView.sort}>
                    {#each Object.entries(sortLabels) as [value, label] (value)}
                        <option {value}>{label}</option>
                    {/each}
                </select>
            {/if}
            {#if narrow}
                <button type="button" class="catalog-ib" aria-label={strings.view} onclick={(event) => {
                    const box = event.currentTarget.getBoundingClientRect()
                    viewMenu = { x: box.right - 220, y: box.bottom + 4 }
                }}><SlidersHorizontalIcon size={18} /></button>
            {:else}
                {@render viewControls()}
            {/if}
        </div>
    </div>

    <div class="catalog-body" bind:this={body}>
        {#if tab === 'archive'}
            <p class="catalog-desc">{archiveText.listDescription}</p>
        {:else if tab === 'trash'}
            <p class="catalog-desc">{language.trashDesc}</p>
        {/if}
        {#if !flat.entries.length}
            <p class="catalog-empty">{query ? strings.noResults : strings.empty}</p>
        {/if}
        <div class="catalog-items" class:catalog-grid={layout === 'grid'} class:catalog-list={layout === 'list'} style:--cols={columns}
            bind:clientWidth={listWidth} data-catalog-list>
            {#each visible as entry (entry.key)}
                {#if hasRow(entry)}
                    {@render character(entry.character)}
                {:else if entry.kind === 'folder'}
                    {@render folderTile(entry)}
                {:else}
                    {@render frame(entry)}
                {/if}
            {/each}
        </div>
        {#if hasMore}
            <div bind:this={sentinel} class="catalog-more-row" data-load-more-sentinel>
                {#if !supportsAutomaticLoading}
                    <button type="button" class="catalog-btn" onclick={() => { visibleCount += pageSize }}>{language.loadMore}</button>
                {/if}
            </div>
        {/if}
    </div>

    {#if selecting && narrow && !dragging}
        <div class="catalog-abar">{@render actions()}</div>
    {/if}

    {#if compact && !selecting && !picking}
        <button type="button" class="catalog-fab risunest-cta" aria-label={language.addCharacter} onclick={() => addCharacter()}><PlusIcon size={24} /></button>
    {/if}

    <div class="catalog-dock" class:on={docked} aria-hidden={!docked}>
        {#if docked}<div class="catalog-dock-row" data-catalog-dock-row>
            {#if dragInFolder}
                <div class="catalog-chip" class:hot={dragView.target && !('bad' in dragView.target) && dragView.target.drop.type === 'out'} data-catalog-dock="out">
                    <span class="catalog-chip-plain"><FolderOutputIcon size={18} /></span><span>{strings.outOfFolder}</span>
                </div>
            {/if}
            {#each rootFolders as entry (entry.id)}{@render folderChip(entry)}{/each}
            <div class="catalog-chip" class:hot={dragView.target && !('bad' in dragView.target) && dragView.target.drop.type === 'newFolder'} data-catalog-dock="newFolder">
                <span class="catalog-chip-plain"><FolderPlusIcon size={18} /></span><span>{strings.newFolder}</span>
            </div>
        </div>{/if}
    </div>

    {#if catalogToast.message && !dragging && catalogToast.current()}
        <div class="catalog-toast" class:raised={selecting && narrow} role="status">
            <span>{catalogToast.message}</span>
            {#each catalogToast.actions as action (action.label)}
                <button type="button" onclick={() => { const run = action.run; hideCatalogToast(); void run() }}>{action.label}</button>
            {/each}
        </div>
    {/if}
</div>

{#if dragView.item && (dragging || dragView.held)}
    <div class="catalog-fx" aria-hidden="true">
        {#if dragging}
            <div class="catalog-ghost" style:transform={`translate(${dragView.x + (dragView.touch ? -32 : 14)}px, ${dragView.y + (dragView.touch ? -110 : 14)}px)`}>
                {#if dragCount > 1}<span class="catalog-ghost-back"></span>{/if}
                <span class="catalog-ghost-pic">
                    {#if dragFolder}
                        <CatalogFolderFace appearance={look(dragFolder).appearance} image={look(dragFolder).image} size={64} class="catalog-ghost-fill" />
                    {:else if dragRow}
                        <CatalogImage image={dragRow.image} class="catalog-ghost-fill" />
                    {/if}
                </span>
                {#if dragCount > 1}<span class="catalog-ghost-count">{dragCount}</span>{/if}
            </div>
        {/if}
        {#if hint}
            <div class="catalog-hint {hint.tone}" style:transform={`translate(${Math.max(8, Math.min(dragView.x - 60, innerWidth - 248))}px, ${dragView.touch ? dragView.y - 150 : dragView.y + 104}px)`}>{hint.text}</div>
        {/if}
    </div>
{/if}

{#snippet viewControls()}
    <div class="catalog-seg" role="group" aria-label={strings.view}>
        <button type="button" class:on={layout === 'grid'} aria-label={language.grid} aria-pressed={layout === 'grid'} onclick={() => { catalogView.layout = 'grid' }}><LayoutGridIcon size={16} /></button>
        <button type="button" class:on={layout === 'list'} aria-label={language.list} aria-pressed={layout === 'list'} onclick={() => { catalogView.layout = 'list' }}><ListIcon size={16} /></button>
    </div>
    {#if layout === 'grid'}
        <div class="catalog-seg" role="group" aria-label={strings.size}>
            {#each [['small', strings.sizeSmall], ['medium', strings.sizeMedium], ['large', strings.sizeLarge]] as [value, label] (value)}
                <button type="button" class:on={catalogView.size === value} aria-pressed={catalogView.size === value} onclick={() => { catalogView.size = value as 'small' | 'medium' | 'large' }}>{label}</button>
            {/each}
        </div>
    {/if}
{/snippet}

{#snippet actions()}
    {#if tab === 'trash'}
        <button type="button" class="catalog-btn" disabled={!selected.length} onclick={() => recover([...selected])}><Undo2Icon size={16} /><span>{strings.recover}</span></button>
        <button type="button" class="catalog-btn red" disabled={!selected.length} onclick={() => deletePermanently([...selected])}><TrashIcon size={16} /><span>{strings.deletePermanently}</span></button>
    {:else if tab === 'archive'}
        <button type="button" class="catalog-btn" disabled={!selected.length} onclick={() => restore([...selected])}><ArchiveRestoreIcon size={16} /><span>{archiveText.restore}</span></button>
        <button type="button" class="catalog-btn red" disabled={!selected.length} onclick={() => deletePermanently([...selected])}><TrashIcon size={16} /><span>{strings.deletePermanently}</span></button>
    {:else}
        <button type="button" class="catalog-btn" disabled={!selected.length} onclick={() => { moveSheet = [...selected] }}><FolderInputIcon size={16} /><span>{strings.moveToFolder}</span></button>
        <button type="button" class="catalog-btn" disabled={!selected.length} onclick={() => moveTo([...selected], { type: 'newFolder' })}><FolderPlusIcon size={16} /><span>{strings.newFolder}</span></button>
        {#if archiveAvailable}
            <button type="button" class="catalog-btn" disabled={!selectionHasActive} onclick={() => archive([...selected])}><ArchiveIcon size={16} /><span>{archiveText.action}</span></button>
        {/if}
        <button type="button" class="catalog-btn red" disabled={!selectionHasActive} onclick={() => trash([...selected])}><TrashIcon size={16} /><span>{language.remove}</span></button>
    {/if}
{/snippet}

{#if menu}
    <div class="catalog-scrim clear" role="presentation" onclick={closeMenu} oncontextmenu={(event) => { event.preventDefault(); closeMenu() }}></div>
    <div class="catalog-menu" role="menu" style:left="{menuAt.left}px" style:top="{menuAt.top}px" bind:offsetHeight={menuHeight} use:backNavigationLayer={{ close: closeMenu }}>
        {#if menuTarget?.kind === 'folder'}
            <button type="button" role="menuitem" onclick={fromMenu((target, _, element) => manageFolder(target.id, element ?? folderElement(target.id)))}><FolderCogIcon size={16} />{language.risuNest.folderManager.dialog}</button>
            {#if !query}
                <button type="button" role="menuitem" onclick={fromMenu((target) => toggleFolder(target.id))}>
                    {#if catalogView.openFolders.includes(menuTarget.id)}<ChevronsDownUpIcon size={16} />{strings.collapse}{:else}<ChevronsUpDownIcon size={16} />{strings.expand}{/if}
                </button>
            {/if}
            <button type="button" role="menuitem" onclick={fromMenu((target) => selectInside(target.id))}><ListChecksIcon size={16} />{strings.selectInside}</button>
        {:else if menuRow?.trashTime}
            <button type="button" role="menuitem" onclick={fromMenu((_, row) => row && recover([row.id]))}><Undo2Icon size={16} />{strings.recover}</button>
            <button type="button" role="menuitem" class="red" onclick={fromMenu((_, row) => row && deletePermanently([row.id]))}><TrashIcon size={16} />{strings.deletePermanently}</button>
        {:else if menuRow?.archived}
            <button type="button" role="menuitem" onclick={fromMenu((_, row) => row && restore([row.id]))}><ArchiveRestoreIcon size={16} />{archiveText.restore}</button>
            <button type="button" role="menuitem" onclick={fromMenu((_, row) => row && startSelection(row.id))}><CheckIcon size={16} />{language.select}</button>
            <button type="button" role="menuitem" class="red" onclick={fromMenu((_, row) => row && deletePermanently([row.id]))}><TrashIcon size={16} />{strings.deletePermanently}</button>
        {:else if menuRow}
            <button type="button" role="menuitem" onclick={fromMenu((_, row) => row && void openCharacter(row))}><MessageSquareIcon size={16} />{strings.openChat}</button>
            <button type="button" role="menuitem" onclick={fromMenu((_, row) => row && startSelection(row.id))}><CheckIcon size={16} />{language.select}</button>
            <button type="button" role="menuitem" onclick={fromMenu((_, row) => { if (row) moveSheet = [row.id] })}><FolderInputIcon size={16} />{strings.moveToFolder}</button>
            {#if archiveAvailable}
                <button type="button" role="menuitem" onclick={fromMenu((_, row) => row && archive([row.id]))}><ArchiveIcon size={16} />{archiveText.action}</button>
            {/if}
            <button type="button" role="menuitem" class="red" onclick={fromMenu((_, row) => row && trash([row.id]))}><TrashIcon size={16} />{language.remove}</button>
        {/if}
    </div>
{/if}

{#if viewMenu}
    <div class="catalog-scrim clear" role="presentation" onclick={() => { viewMenu = null }}></div>
    <div class="catalog-menu view" role="dialog" aria-label={strings.view} style:left="{viewAt.left}px" style:top="{viewAt.top}px" use:backNavigationLayer={{ close: () => { viewMenu = null } }}>
        {@render viewControls()}
    </div>
{/if}

{#if moveSheet}
    <div class="catalog-scrim" role="presentation" onclick={() => { moveSheet = null }}></div>
    <div class="catalog-sheet" class:phone={narrow} role="dialog" aria-modal="true" aria-label={strings.moveToFolder} use:modalNavigation={{ close: () => { moveSheet = null } }}>
        {#if narrow}<div class="catalog-grab"></div>{/if}
        <div class="catalog-sheet-head">
            <b>{strings.moveToFolder}</b>
            <span class="catalog-count">{strings.selected.replace('{0}', sheetIds.length.toLocaleString())}</span>
        </div>
        <div class="catalog-sheet-body">
            {#if sheetIds.some(id => owners.has(id))}
                <button type="button" class="catalog-opt" onclick={() => moveTo(sheetIds, { type: 'out' })}>
                    <span class="catalog-opt-plain"><FolderOutputIcon size={18} /></span>
                    <span class="catalog-opt-text"><span>{strings.outOfFolder}</span><small>{strings.outOfFolderHint}</small></span>
                </button>
            {/if}
            {#each rootFolders as entry (entry.id)}
                {@const shown = look(entry)}
                {@const current = movingAllIn(sheetIds, entry.id)}
                <button type="button" class="catalog-opt" disabled={current} onclick={() => moveTo(sheetIds, { type: 'into', folder: entry.id })}>
                    <CatalogFolderFace appearance={shown.appearance} image={shown.image} size={40} class="catalog-opt-face" />
                    <span class="catalog-opt-text"><span>{shown.name}</span><small>{language.risuNest.folderManager.characterCount.replace('{0}', entry.data.filter(id => rows.listed.has(id)).length.toLocaleString())}</small></span>
                    {#if current}<span class="catalog-cur">{strings.currentLocation}</span>{/if}
                </button>
            {/each}
            <button type="button" class="catalog-opt" onclick={() => moveTo(sheetIds, { type: 'newFolder' })}>
                <span class="catalog-opt-plain"><FolderPlusIcon size={18} /></span>
                <span class="catalog-opt-text"><span>{strings.newFolder}</span><small>{strings.newFolderHint}</small></span>
            </button>
        </div>
        <div class="catalog-sheet-foot">
            <span class="catalog-grow"></span>
            <button type="button" class="catalog-btn" onclick={() => { moveSheet = null }}>{language.cancel}</button>
        </div>
    </div>
{/if}

<style>
    .catalog {
        position: relative;
        display: flex;
        flex-direction: column;
        width: 100%;
        height: 100%;
        overflow: clip;
        background: var(--risu-theme-darkbg);
        color: var(--risu-theme-textcolor);
    }
    .catalog-top {
        flex: none;
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 12px 16px 10px;
        border-bottom: 1px solid var(--risu-theme-selected);
    }
    .compact .catalog-top {
        padding: 8px 10px;
        gap: 8px;
    }
    .catalog-row-bar {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
    }
    .catalog-row-bar.wrap {
        flex-wrap: wrap;
    }
    .catalog-grow {
        flex: 1;
    }
    .catalog-ib {
        width: 38px;
        height: 38px;
        flex: none;
        display: grid;
        place-items: center;
        border-radius: var(--radius-lg);
        padding: 0;
    }
    .catalog-ib:hover {
        background: var(--risu-theme-selected);
    }
    .catalog-search {
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: 8px;
        height: 40px;
        padding: 0 10px;
        border: 1px solid var(--risu-theme-darkborderc);
        border-radius: var(--radius-lg);
        color: var(--color-subtext);
    }
    .catalog-search:focus-within {
        border-color: var(--risu-theme-borderc);
    }
    .catalog-search input {
        flex: 1;
        min-width: 0;
        background: none;
        border: 0;
        outline: 0;
        font-size: 16px;
        color: var(--risu-theme-textcolor);
    }
    .catalog-btn {
        height: 36px;
        flex: none;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 0 12px;
        border: 1px solid var(--risu-theme-darkborderc);
        border-radius: var(--radius-lg);
        white-space: nowrap;
    }
    .catalog-btn.catalog-ib {
        width: 38px;
        padding: 0;
        justify-content: center;
    }
    .catalog-btn:hover:not(:disabled) {
        background: var(--risu-theme-selected);
    }
    .catalog-btn.pri {
        background: var(--risu-theme-darkbutton);
    }
    .catalog-btn.red {
        color: var(--risu-theme-draculared);
    }
    .catalog-btn:disabled {
        opacity: 0.45;
        cursor: default;
    }
    .catalog-ttl {
        font-weight: 700;
        font-size: 15px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .catalog-count {
        font-size: 13px;
        color: var(--color-subtext);
        white-space: nowrap;
    }
    .catalog-count.catalog-grow {
        white-space: normal;
        word-break: keep-all;
        overflow-wrap: anywhere;
    }
    .catalog-tabs {
        display: flex;
        gap: 4px;
        overflow-x: auto;
        scrollbar-width: none;
        min-width: 0;
    }
    .catalog-tab {
        height: 34px;
        flex: none;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 0 13px;
        border-radius: 999px;
        color: var(--color-subtext);
        white-space: nowrap;
    }
    .catalog-tab:hover {
        color: var(--risu-theme-textcolor);
    }
    .catalog-tab.on {
        background: var(--risu-theme-selected);
        color: var(--risu-theme-textcolor);
        font-weight: 600;
    }
    .catalog-tab small {
        font-size: 12px;
        font-weight: 400;
        color: var(--risu-theme-textcolor2);
    }
    .catalog-tab.on small {
        color: var(--color-subtext);
    }
    .catalog-sort {
        height: 36px;
        padding: 0 8px;
        border: 1px solid var(--risu-theme-darkborderc);
        border-radius: var(--radius-lg);
        background: var(--risu-theme-darkbg);
        color: var(--risu-theme-textcolor);
        font-size: 14px;
    }
    .catalog-seg {
        display: inline-flex;
        flex: none;
        overflow: hidden;
        border: 1px solid var(--risu-theme-darkborderc);
        border-radius: var(--radius-lg);
    }
    .catalog-seg button {
        height: 34px;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 0 11px;
        color: var(--color-subtext);
        white-space: nowrap;
    }
    .catalog-seg button + button {
        border-left: 1px solid var(--risu-theme-darkborderc);
    }
    .catalog-seg button.on {
        background: var(--risu-theme-selected);
        color: var(--risu-theme-textcolor);
    }
    .catalog-body {
        position: relative;
        flex: 1;
        overflow-x: hidden;
        overflow-y: auto;
        overscroll-behavior: contain;
        padding: 14px 16px 28px;
        scrollbar-width: thin;
    }
    .compact .catalog-body {
        padding: 10px 10px 88px;
    }
    .catalog-dragging .catalog-body {
        padding-bottom: 120px;
    }
    .catalog-desc {
        margin: 0 0 12px;
        font-size: 13px;
        color: var(--color-subtext);
    }
    .catalog-empty {
        padding: 48px 12px;
        text-align: center;
        color: var(--color-subtext);
    }
    .catalog-grid {
        display: grid;
        grid-template-columns: repeat(var(--cols), minmax(0, 1fr));
        gap: 12px 8px;
        align-items: start;
    }
    .catalog-list {
        display: flex;
        flex-direction: column;
        gap: 2px;
    }
    .catalog-frame {
        position: relative;
        grid-column: 1 / -1;
        margin: 4px 0 6px;
        padding: 10px;
        border: 1px solid var(--risu-theme-selected);
        border-radius: var(--radius-xl);
    }
    .catalog-frame::before {
        content: '';
        position: absolute;
        top: -8px;
        left: calc(var(--own) - 8px);
        border: 8px solid transparent;
        border-top: 0;
        border-bottom-color: var(--risu-theme-selected);
    }
    .catalog-frame.list {
        margin: 2px 0 8px 20px;
        padding: 4px 0 4px 10px;
        border-width: 0 0 0 3px;
        border-radius: 0 var(--radius-lg) var(--radius-lg) 0;
    }
    .catalog-frame.list::before {
        display: none;
    }
    .catalog-frame .catalog-items:not(.catalog-grid) {
        display: flex;
        flex-direction: column;
        gap: 2px;
    }
    .catalog-more-row {
        min-height: 48px;
        display: flex;
        align-items: center;
        justify-content: center;
    }
    .catalog-abar {
        flex: none;
        display: flex;
        gap: 4px;
        padding: 6px 6px 8px;
        overflow-x: auto;
        border-top: 1px solid var(--risu-theme-selected);
        background: var(--risu-theme-bgcolor);
    }
    .catalog-abar .catalog-btn {
        flex: 1 0 auto;
        flex-direction: column;
        gap: 3px;
        height: auto;
        min-height: 52px;
        padding: 6px 8px;
        border: 0;
        font-size: 12px;
        justify-content: center;
    }
    .catalog-fab {
        position: absolute;
        right: 12px;
        bottom: 12px;
        z-index: 20;
        padding: 16px;
        border-radius: 999px;
        background: var(--risu-theme-borderc);
        color: #fff;
    }
    .catalog-dock {
        position: absolute;
        left: 0;
        right: 0;
        bottom: 0;
        z-index: 30;
        padding: 8px 12px 12px;
        border-top: 1px solid var(--risu-theme-darkborderc);
        background: color-mix(in srgb, var(--risu-theme-darkbg) 88%, #000);
        transform: translateY(105%);
        transition: transform 0.18s ease;
        pointer-events: none;
    }
    .catalog-dock.on {
        transform: none;
        pointer-events: auto;
    }
    .catalog-dock-row {
        display: flex;
        gap: 8px;
        overflow-x: auto;
        scrollbar-width: none;
    }
    .catalog-chip {
        flex: none;
        max-width: 170px;
        height: 52px;
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 0 14px 0 7px;
        border: 1px solid var(--risu-theme-darkborderc);
        border-radius: calc(10px * var(--risu-radius-scale, 1));
        background: var(--risu-theme-bgcolor);
        font-size: 13px;
        font-weight: 600;
    }
    .catalog-chip span:last-child {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .catalog-chip :global(.catalog-chip-face),
    .catalog-chip-plain {
        width: 38px;
        height: 38px;
        flex: none;
        border-radius: var(--radius-lg);
    }
    .catalog-chip-plain,
    .catalog-opt-plain {
        display: grid;
        place-items: center;
        background: var(--risu-theme-darkbutton);
        color: var(--color-subtext);
    }
    .catalog-chip.current {
        opacity: 0.5;
    }
    .catalog-chip.hot {
        border-color: var(--risu-theme-borderc);
        background: var(--risu-theme-selected);
        box-shadow: 0 0 0 2px var(--risu-theme-borderc);
    }
    .catalog-toast {
        position: absolute;
        left: 50%;
        bottom: 16px;
        z-index: 40;
        max-width: calc(100% - 20px);
        display: flex;
        align-items: center;
        gap: 2px;
        padding: 6px 6px 6px 14px;
        border: 1px solid var(--risu-theme-darkborderc);
        border-radius: calc(10px * var(--risu-radius-scale, 1));
        background: #0c0d12;
        color: #f8f8f2;
        font-size: 13px;
        white-space: nowrap;
        transform: translateX(-50%);
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
    }
    .catalog-toast.raised {
        bottom: 78px;
    }
    .compact .catalog-toast {
        bottom: 84px;
    }
    .catalog-toast span {
        margin-right: 6px;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .catalog-toast button {
        flex: none;
        padding: 8px 9px;
        border-radius: var(--radius-md);
        font-weight: 700;
        color: color-mix(in srgb, var(--risu-theme-borderc) 55%, #f8f8f2);
    }
    .catalog-toast button:hover {
        background: rgba(255, 255, 255, 0.08);
    }
    .catalog-fx {
        position: fixed;
        inset: 0;
        z-index: 1100;
        pointer-events: none;
    }
    .catalog-ghost {
        position: absolute;
        left: 0;
        top: 0;
        width: 64px;
        filter: drop-shadow(0 12px 18px rgba(0, 0, 0, 0.55));
    }
    .catalog-ghost-pic {
        position: relative;
        display: block;
        width: 64px;
        height: 80px;
        overflow: hidden;
        border: 2px solid var(--risu-theme-textcolor);
        border-radius: calc(9px * var(--risu-radius-scale, 1));
        background: var(--risu-theme-darkbutton);
    }
    .catalog-ghost-pic > :global(.catalog-ghost-fill) {
        position: absolute;
        inset: 0;
    }
    .catalog-ghost-back {
        position: absolute;
        inset: 0;
        z-index: -1;
        border: 2px solid var(--color-subtext);
        border-radius: calc(9px * var(--risu-radius-scale, 1));
        background: var(--risu-theme-selected);
        transform: translate(6px, 6px) rotate(6deg);
    }
    .catalog-ghost-count {
        position: absolute;
        top: -10px;
        right: -12px;
        min-width: 26px;
        height: 26px;
        display: grid;
        place-items: center;
        padding: 0 6px;
        border-radius: 13px;
        background: var(--risu-theme-borderc);
        color: #fff;
        font-size: 13px;
        font-weight: 700;
    }
    .catalog-hint {
        position: absolute;
        left: 0;
        top: 0;
        max-width: 240px;
        padding: 6px 10px;
        overflow: hidden;
        border: 1px solid var(--risu-theme-darkborderc);
        border-radius: var(--radius-lg);
        background: #0c0d12ee;
        color: #f8f8f2;
        font-size: 13px;
        font-weight: 600;
        white-space: nowrap;
        text-overflow: ellipsis;
    }
    .catalog-hint.wait {
        color: #c4c9d4;
        font-weight: 500;
    }
    .catalog-hint.bad {
        color: #ffb4b4;
        font-weight: 500;
    }
    .catalog-scrim {
        position: fixed;
        inset: 0;
        z-index: 1000;
        background: rgba(0, 0, 0, 0.45);
    }
    .catalog-scrim.clear {
        background: transparent;
    }
    .catalog-menu {
        position: fixed;
        z-index: 1001;
        min-width: 200px;
        padding: 4px;
        border: 1px solid var(--risu-theme-darkborderc);
        border-radius: calc(10px * var(--risu-radius-scale, 1));
        background: var(--risu-theme-darkbg);
        color: var(--risu-theme-textcolor);
        box-shadow: 0 14px 34px rgba(0, 0, 0, 0.55);
    }
    .catalog-menu > button {
        width: 100%;
        height: 38px;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 0 10px;
        border-radius: var(--radius-md);
        text-align: left;
        white-space: nowrap;
    }
    .catalog-menu > button:hover {
        background: var(--risu-theme-selected);
    }
    .catalog-menu > button.red {
        color: var(--risu-theme-draculared);
    }
    .catalog-menu.view {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 10px;
    }
    .catalog-menu.view .catalog-seg {
        display: flex;
    }
    .catalog-menu.view .catalog-seg button {
        flex: 1;
        justify-content: center;
    }
    .catalog-sheet {
        position: fixed;
        left: 50%;
        top: 50%;
        z-index: 1001;
        width: min(390px, calc(100vw - 24px));
        max-height: 82vh;
        display: flex;
        flex-direction: column;
        border: 1px solid var(--risu-theme-darkborderc);
        border-radius: var(--radius-xl);
        background: var(--risu-theme-darkbg);
        color: var(--risu-theme-textcolor);
        transform: translate(-50%, -50%);
        box-shadow: 0 -10px 40px rgba(0, 0, 0, 0.45);
    }
    .catalog-sheet.phone {
        left: 0;
        right: 0;
        top: auto;
        bottom: 0;
        width: auto;
        border-radius: var(--radius-2xl) var(--radius-2xl) 0 0;
        transform: none;
    }
    .catalog-grab {
        width: 36px;
        height: 4px;
        flex: none;
        margin: 8px auto 0;
        border-radius: 2px;
        background: var(--risu-theme-darkborderc);
    }
    .catalog-sheet-head {
        flex: none;
        display: flex;
        align-items: baseline;
        gap: 10px;
        padding: 12px 16px;
        border-bottom: 1px solid var(--risu-theme-selected);
    }
    .catalog-sheet-body {
        overflow-y: auto;
        padding: 6px 8px 10px;
    }
    .catalog-sheet-foot {
        flex: none;
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 10px 16px 14px;
        border-top: 1px solid var(--risu-theme-selected);
    }
    .catalog-opt {
        width: 100%;
        min-height: 54px;
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 6px 8px;
        border-radius: var(--radius-lg);
        text-align: left;
    }
    .catalog-opt:hover:not(:disabled) {
        background: var(--risu-theme-selected);
    }
    .catalog-opt:disabled {
        cursor: default;
    }
    .catalog-opt:disabled > :global(.catalog-opt-face),
    .catalog-opt:disabled .catalog-opt-text {
        opacity: 0.55;
    }
    .catalog-opt > :global(.catalog-opt-face),
    .catalog-opt-plain {
        width: 40px;
        height: 40px;
        flex: none;
        border-radius: var(--radius-lg);
    }
    .catalog-opt-text {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
    }
    .catalog-opt-text small {
        font-size: 12px;
        color: var(--color-subtext);
    }
    .catalog-cur {
        flex: none;
        font-size: 12px;
        color: var(--color-subtext);
    }

    /* Drag states are set on the cards by the drag controller. */
    :global(.catalog-pressing) {
        animation: catalog-press 0.4s ease-out forwards;
    }
    @keyframes catalog-press {
        to { transform: scale(0.94); }
    }
    :global(.catalog-held) {
        z-index: 3;
        transform: scale(1.05);
        background: var(--risu-theme-darkbutton);
        outline: 1px solid var(--risu-theme-borderc);
        box-shadow: 0 12px 26px rgba(0, 0, 0, 0.5);
    }
    :global(.catalog-drag-source) {
        outline: 1px dashed var(--risu-theme-borderc);
        outline-offset: -1px;
    }
    :global(.catalog-drag-source > *) {
        opacity: 0.38;
    }
    :global(.catalog-grid > .catalog-drop-before::before),
    :global(.catalog-grid > .catalog-drop-after::after) {
        content: '';
        position: absolute;
        top: 2px;
        z-index: 4;
        width: 4px;
        height: calc(100% - 26px);
        min-height: 40px;
        border-radius: 2px;
        background: var(--risu-theme-borderc);
        box-shadow: 0 0 0 2px var(--risu-theme-darkbg);
    }
    :global(.catalog-grid > .catalog-drop-before::before) {
        left: -6px;
    }
    :global(.catalog-grid > .catalog-drop-after::after) {
        right: -6px;
    }
    :global(.catalog-items:not(.catalog-grid) > .catalog-drop-before::before),
    :global(.catalog-items:not(.catalog-grid) > .catalog-drop-after::after) {
        content: '';
        position: absolute;
        left: 6px;
        right: 6px;
        z-index: 4;
        height: 3px;
        border-radius: 2px;
        background: var(--risu-theme-borderc);
    }
    :global(.catalog-items:not(.catalog-grid) > .catalog-drop-before::before) {
        top: -2px;
    }
    :global(.catalog-items:not(.catalog-grid) > .catalog-drop-after::after) {
        bottom: -2px;
    }
    :global(.catalog-drop-pending .catalog-pic),
    :global(.catalog-row.catalog-drop-pending) {
        outline: 2px dashed var(--risu-theme-borderc);
        outline-offset: 3px;
    }
    :global(.catalog-drop-into .catalog-pic),
    :global(.catalog-row.catalog-drop-into) {
        outline: 3px solid var(--risu-theme-borderc);
        outline-offset: 3px;
    }
    :global(.catalog-item.catalog-drop-into) {
        transform: scale(1.04);
    }
    :global(.catalog-drop-bad) {
        cursor: not-allowed;
    }
    @media (prefers-reduced-motion: reduce) {
        .catalog *,
        :global(.catalog-pressing) {
            animation: none !important;
            transition: none !important;
        }
    }
</style>
