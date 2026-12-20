import type { folder } from '../storage/database.svelte'
import { RISU_SIDEBAR_DRAG_TYPE } from '../dragTypes'
import { sidebarTouchDrag } from './sidebarTouchDrag'

type Order = (string | folder)[]
type Position = { item: { type: 'normal' | 'folder', id: string, slot: number }, parent?: string, last?: boolean }
type Zone = Position & { gap?: 'before' | 'after' | 'tail' }
type Drop = Position & { side: 'before' | 'after' | 'centre' }

function same(a: Position, b: Position) {
    return a.item.type === b.item.type && a.item.id === b.item.id && a.parent === b.parent
}

function find(list: Order, { item }: Position) {
    return list.findIndex(entry => typeof entry === 'string'
        ? item.type === 'normal' && entry === item.id
        : item.type === 'folder' && entry.id === item.id)
}

// Resolve both lists before removing an empty folder can shift a root boundary.
export function moveSidebarItem(order: Order, from: Position, to: Drop, create: (ids: string[]) => folder): Order {
    if (same(from, to) || (from.item.type === 'folder' && (to.parent || to.side === 'centre'))) return order
    const next = order.slice()
    const edited = new Map<string, string[]>()
    function list(id?: string): Order | undefined {
        if (!id) return next
        if (edited.has(id)) return edited.get(id)
        const index = next.findIndex(entry => typeof entry !== 'string' && entry.id === id)
        const entry = next[index]
        if (!entry || typeof entry === 'string') return
        const data = entry.data.slice()
        next[index] = { ...entry, data }
        edited.set(id, data)
        return data
    }

    const source = list(from.parent)
    const target = list(to.parent)
    if (!source || !target) return order
    const start = find(source, from)
    const end = find(target, to)
    if (start < 0 || end < 0) return order
    const moving = source[start]
    if (to.side === 'centre') {
        if (typeof moving !== 'string' || to.parent) return order
        const at = target[end]
        if (typeof at === 'string') {
            target[end] = create([moving, at])
        } else {
            const members = list(at.id)
            if (!members || (members === source && start === members.length - 1)) return order
            members.push(moving)
        }
        source.splice(start, 1)
    } else {
        let boundary = end + Number(to.side === 'after')
        if (source === target && start < boundary) boundary--
        if (source === target && start === boundary) return order
        source.splice(start, 1)
        target.splice(boundary, 0, moving)
    }
    return from.parent && !source.length
        ? next.filter(entry => typeof entry === 'string' || entry.id !== from.parent)
        : next
}

const folderPause = 150

function hitSide(zone: Zone, cell: HTMLElement, x: number, y: number, columns: number, canGroup: boolean): Drop['side'] {
    if (zone.gap) return zone.gap === 'before' ? 'before' : 'after'
    if (columns === 1) return 'centre'
    const bounds = cell.getBoundingClientRect()
    const dx = x - (bounds.left + bounds.width / 2)
    if (canGroup && Math.abs(dx) <= 16 && Math.abs(y - (bounds.top + bounds.height / 2)) <= 16) return 'centre'
    return dx < 0 ? 'before' : 'after'
}

export function createSidebarDrag(columns: () => number, commit: (from: Position, to: Drop) => void) {
    const zones = new WeakMap<HTMLElement, Zone>()
    let source: { cell: HTMLElement, position: Position, native: boolean } | null = null
    let preview: ReturnType<typeof resolve> = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let touch: ReturnType<typeof sidebarTouchDrag> | undefined
    let pointer: { list: HTMLElement, x: number, y: number } | null = null
    let scrollTimer: ReturnType<typeof setTimeout> | undefined

    function clear() {
        clearTimeout(timer)
        timer = undefined
        if (preview) preview.cell.classList.remove(preview.mark)
        preview = null
    }

    function cancel() {
        touch?.cancel()
        reset()
    }

    function reset() {
        clear()
        stopScrolling()
        source?.cell.classList.remove('risu-drag-source')
        source = null
    }

    function target(cell: HTMLElement, zone: Zone) {
        zones.set(cell, zone)
        return {
            update(value: Zone) { zones.set(cell, value) },
            destroy() {
                if (source?.cell === cell || preview?.cell === cell) cancel()
                zones.delete(cell)
            },
        }
    }

    function start(event: DragEvent) {
        const cell = (event.target as Element).closest<HTMLElement>('[data-sidebar-drag-id]')
        const position = cell && zones.get(cell)
        if (!cell || !position || !event.dataTransfer) return
        reset()
        source = { cell, position, native: event.isTrusted }
        event.dataTransfer.setData('text/plain', '')
        event.dataTransfer.setData(RISU_SIDEBAR_DRAG_TYPE, 'true')
        const avatar = cell.querySelector('.avatar')
        if (avatar) event.dataTransfer.setDragImage(avatar, 10, 10)
        if (event.isTrusted) cell.classList.add('risu-drag-source')
    }

    function resolve(element: Element | null, x: number, y: number) {
        const cell = element?.closest<HTMLElement>('[data-sidebar-drop]')
        const zone = cell && zones.get(cell)
        if (!source || !cell || !zone) return null
        const from = source.position
        if (zone.parent && from.item.type === 'folder') return null
        const count = columns()
        const canGroup = !zone.parent && from.item.type === 'normal'
        const side = hitSide(zone, cell, x, y, count, canGroup)
        if (side === 'centre') {
            if (!canGroup || same(from, zone)) return null
            if (zone.item.type === 'folder' && zone.item.id === from.parent && from.last) return null
        } else if (count > 1 && from.parent === zone.parent) {
            // Both boundaries of the original slot leave the item in place.
            const boundary = zone.item.slot + Number(side === 'after')
            if (boundary === from.item.slot || boundary === from.item.slot + 1) return null
        }
        const mark = side === 'centre' ? 'risu-sidebar-drop-target'
            : zone.gap === 'tail' ? 'sidebar-tail'
            : zone.gap ? 'risu-sidebar-drop-gap' : 'sidebar-' + side
        return { cell, drop: { ...zone, side }, mark, x, y }
    }

    function matches(next: ReturnType<typeof resolve>) {
        return preview && next && next.cell === preview.cell && next.mark === preview.mark && same(next.drop, preview.drop)
    }

    function accept(event: DragEvent) {
        if (!source || !event.dataTransfer) return false
        const types = event.dataTransfer.types
        // WebKit can strip the custom MIME type during a native drag. Only trust
        // the native continuation of a drag started on this very list.
        const native = source.native && event.isTrusted && types.includes('text/plain') && !types.includes('Files')
        if (!native && !types.includes(RISU_SIDEBAR_DRAG_TYPE)) return false
        event.preventDefault()
        event.stopPropagation()
        return true
    }

    function over(event: DragEvent) {
        if (!accept(event)) return
        if (source?.native) {
            pointer = { list: event.currentTarget as HTMLElement, x: event.clientX, y: event.clientY }
            if (!scrollTimer) scheduleScroll()
        }
        const next = resolve(event.target as Element, event.clientX, event.clientY)
        event.dataTransfer!.dropEffect = next ? 'move' : 'none'
        indicate(next)
    }

    function indicate(next: ReturnType<typeof resolve>) {
        if (matches(next)) {
            preview = next
            return
        }
        clear()
        if (!next) return
        preview = next
        const show = () => {
            timer = undefined
            next.cell.classList.add(next.mark)
        }
        if (next.drop.side === 'centre' && columns() > 1) timer = setTimeout(show, folderPause)
        else show()
    }

    function drop(event: DragEvent) {
        if (!accept(event)) return
        try {
            // During edge scrolling WebKit may dispatch drop to the element that was
            // under the pointer before the list moved.
            const hit = document.elementFromPoint(event.clientX, event.clientY)
            if (!source || !preview || timer) return
            const next = resolve(hit, event.clientX, event.clientY)
            // A small finger shift on release may keep an insertion, never arm a folder.
            const drift = !source.native && columns() > 1 && preview.drop.side !== 'centre'
                && hit?.closest('[data-sidebar-drop]') === preview.cell
                && Math.hypot(event.clientX - preview.x, event.clientY - preview.y) <= 6
            if (matches(next) || drift) commit(source.position, preview.drop)
        } finally {
            cancel()
        }
    }

    function stopScrolling() {
        clearTimeout(scrollTimer)
        scrollTimer = undefined
        pointer = null
    }

    // Native edge scrolling varies by WebView. A scroll event postpones this
    // fallback so it never races a browser already scrolling the list.
    function scheduleScroll() {
        scrollTimer = setTimeout(() => {
            scrollTimer = undefined
            if (!pointer) return
            const { list, x, y } = pointer
            if (!list.contains(document.elementFromPoint(x, y))) return
            const bounds = list.getBoundingClientRect()
            const edge = Math.min(36, bounds.height / 4)
            if (y < bounds.top + edge) list.scrollTop -= 16
            else if (y > bounds.bottom - edge) list.scrollTop += 16
        }, 60)
    }

    function scroll() {
        clear()
        if (!pointer) return
        clearTimeout(scrollTimer)
        scrollTimer = undefined
        const { x, y } = pointer
        indicate(resolve(document.elementFromPoint(x, y), x, y))
        scheduleScroll()
    }

    function leave(event: DragEvent) {
        if (!preview && !pointer) return
        const over = event.type === 'dragleave' ? event.relatedTarget ?? document.elementFromPoint(event.clientX, event.clientY) : event.target
        if (pointer && !(over instanceof Node && pointer.list.contains(over))) stopScrolling()
        if (preview && !(over instanceof Node && preview.cell.contains(over))) clear()
    }

    function escape(event: KeyboardEvent) {
        if (event.key === 'Escape') cancel()
    }

    function surface(node: HTMLElement) {
        touch = sidebarTouchDrag(node, () => columns() > 1)
        const events = new AbortController()
        const { signal } = events
        node.addEventListener('dragstart', start, { signal })
        node.addEventListener('dragenter', over, { signal })
        node.addEventListener('dragover', over, { signal })
        node.addEventListener('drop', drop, { signal })
        node.addEventListener('scroll', scroll, { signal })
        window.addEventListener('dragover', leave, { capture: true, signal })
        window.addEventListener('dragleave', leave, { capture: true, signal })
        window.addEventListener('dragend', cancel, { signal })
        window.addEventListener('drop', cancel, { signal })
        window.addEventListener('blur', cancel, { signal })
        window.addEventListener('resize', cancel, { signal })
        window.addEventListener('keydown', escape, { signal })
        return { destroy() { cancel(); touch?.destroy(); touch = undefined; events.abort() } }
    }

    return { target, surface, cancel }
}
