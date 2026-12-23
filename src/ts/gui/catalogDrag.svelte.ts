import type { CatalogDrop } from './characterCatalog'
import { touchHoldMs } from './touchHold'

/** A card or folder tile that can be dragged, read from its `data-catalog-*` attributes. */
export interface CatalogDragItem {
    kind: 'character' | 'folder'
    id: string
    parent?: string
}

export type CatalogDropTarget =
    | { key: string, drop: CatalogDrop, arm: boolean, element: HTMLElement, mark: string }
    | { key: string, bad: true, element?: HTMLElement }

export interface CatalogDragOptions {
    /** `list` compares the pointer with the top and bottom halves of a row, `grid` with the left and right halves. */
    layout(): 'grid' | 'list'
    /** Only folder tiles and the dock accept a drop (the all tab and search results). */
    restricted(): boolean
    /** False for an item that only a touch hold may select, never drag. */
    canDrag(item: CatalogDragItem): boolean
    /** False when the drop would change nothing, so it is not offered. */
    accepts(item: CatalogDragItem, drop: CatalogDrop): boolean
    commit(item: CatalogDragItem, drop: CatalogDrop): void
    /** A touch hold released without moving. */
    release(item: CatalogDragItem, element: HTMLElement): void
    scroller(): HTMLElement | null | undefined
}

/** Centre arming delay, the same as the multi-column sidebar. */
export const catalogArmDelay = 150
const mouseThreshold = 6
const touchSlop = 8
const edge = 48

export const itemOf = (element: HTMLElement): CatalogDragItem | null => {
    const { catalogKind: kind, catalogId: id, catalogParent: parent } = element.dataset
    if ((kind !== 'character' && kind !== 'folder') || !id) return null
    return parent ? { kind, id, parent } : { kind, id }
}

export function createCatalogDrag(options: CatalogDragOptions) {
    const view = $state({
        /** The pressed or dragged item, with the element it started on. */
        item: null as CatalogDragItem | null,
        held: false,
        dragging: false,
        x: 0,
        y: 0,
        touch: false,
        target: null as CatalogDropTarget | null,
        armed: false,
    })
    let source: HTMLElement | null = null
    let pointerId = -1
    let start = { x: 0, y: 0 }
    let holdTimer: ReturnType<typeof setTimeout> | undefined
    let armTimer: ReturnType<typeof setTimeout> | undefined
    let frame = 0
    let swallowClick = false

    function clearMark() {
        const target = view.target
        if (target?.element) target.element.classList.remove('catalog-drop-before', 'catalog-drop-after', 'catalog-drop-pending', 'catalog-drop-into', 'catalog-drop-bad')
        clearTimeout(armTimer)
        armTimer = undefined
        view.armed = false
    }

    function end() {
        clearTimeout(holdTimer)
        holdTimer = undefined
        cancelAnimationFrame(frame)
        frame = 0
        clearMark()
        source?.classList.remove('catalog-pressing', 'catalog-held', 'catalog-drag-source')
        source = null
        pointerId = -1
        view.item = null
        view.held = false
        view.dragging = false
        view.target = null
    }

    function nearest(container: Element, x: number, y: number, parent: string | undefined) {
        let best: HTMLElement | null = null
        let distance = Infinity
        for (const element of container.querySelectorAll<HTMLElement>('[data-catalog-item]')) {
            if ((element.dataset.catalogParent || undefined) !== parent) continue
            const box = element.getBoundingClientRect()
            const dx = Math.max(box.left - x, 0, x - box.right)
            const dy = Math.max(box.top - y, 0, y - box.bottom)
            const d = dx * dx + dy * dy
            if (d < distance) { distance = d; best = element }
        }
        return best
    }

    function resolve(x: number, y: number): CatalogDropTarget | null {
        const item = view.item
        if (!item) return null
        const hit = document.elementFromPoint(x, y)
        const chip = hit?.closest<HTMLElement>('[data-catalog-dock]')
        if (chip) {
            const kind = chip.dataset.catalogDock
            const drop: CatalogDrop | null = kind === 'out' ? { type: 'out' }
                : kind === 'newFolder' ? { type: 'newFolder' }
                : kind === 'into' && chip.dataset.catalogFolder ? { type: 'into', folder: chip.dataset.catalogFolder }
                : null
            if (!drop || item.kind === 'folder' || !options.accepts(item, drop)) return { key: `dock:${kind}`, bad: true }
            return { key: `dock:${kind}:${chip.dataset.catalogFolder ?? ''}`, drop, arm: false, element: chip, mark: 'catalog-drop-into' }
        }
        let card = hit?.closest<HTMLElement>('[data-catalog-item]') ?? null
        if (options.restricted()) {
            if (!card || card.dataset.catalogKind !== 'folder' || item.kind === 'folder') return null
            const drop: CatalogDrop = { type: 'into', folder: card.dataset.catalogId! }
            return options.accepts(item, drop) ? { key: `into:${drop.folder}`, drop, arm: false, element: card, mark: 'catalog-drop-into' } : null
        }
        const list = options.layout() === 'list'
        let gap = false
        if (!card) {
            const frame = hit?.closest<HTMLElement>('[data-catalog-frame]')
            const root = hit?.closest<HTMLElement>('[data-catalog-list]')
            const container = frame ?? root
            if (!container) return null
            card = nearest(container, x, y, frame?.dataset.catalogFrame)
            if (!card) return null
            gap = true
        }
        const target = itemOf(card)!
        const box = card.getBoundingClientRect()
        const dx = (x - (box.left + box.width / 2)) / box.width
        const dy = (y - (box.top + box.height / 2)) / box.height
        if (item.kind === 'folder' && target.parent) return { key: `bad:${target.id}`, bad: true, element: card }
        const centre = !gap && item.kind === 'character' && !target.parent
            && (list ? Math.abs(dy) < 0.25 : Math.abs(dx) < 0.3 && Math.abs(dy) < 0.3)
        if (centre && target.id !== item.id) {
            const drop: CatalogDrop = target.kind === 'folder' ? { type: 'into', folder: target.id } : { type: 'group', id: target.id }
            if (options.accepts(item, drop)) return { key: `centre:${target.id}`, drop, arm: true, element: card, mark: 'catalog-drop-into' }
        }
        // Below the last root entry: the end of the list.
        if (gap && !target.parent) {
            const last = [...(card.parentElement?.querySelectorAll<HTMLElement>(':scope > [data-catalog-item]') ?? [])].pop()
            if (last === card && (list ? y > box.bottom : y > box.bottom || (y > box.top && x > box.right))) {
                const drop: CatalogDrop = { type: 'end' }
                if (options.accepts(item, drop)) return { key: 'end', drop, arm: false, element: card, mark: 'catalog-drop-after' }
                return null
            }
        }
        const side = (list ? dy : dx) < 0 ? 'before' : 'after'
        const drop: CatalogDrop = { type: side, id: target.id, parent: target.parent }
        if (!options.accepts(item, drop)) return null
        return { key: `${side}:${target.parent ?? ''}:${target.id}`, drop, arm: false, element: card, mark: `catalog-drop-${side}` }
    }

    function aim() {
        const next = resolve(view.x, view.y)
        if (next?.key === view.target?.key) return
        clearMark()
        view.target = next
        if (!next?.element) return
        if ('bad' in next) {
            next.element.classList.add('catalog-drop-bad')
            return
        }
        if (!next.arm) {
            next.element.classList.add(next.mark)
            return
        }
        next.element.classList.add('catalog-drop-pending')
        armTimer = setTimeout(() => {
            armTimer = undefined
            // `view` proxies what is stored in it, so the target is matched by key.
            if (view.target?.key !== next.key) return
            next.element.classList.remove('catalog-drop-pending')
            next.element.classList.add(next.mark)
            view.armed = true
        }, catalogArmDelay)
    }

    function scroll() {
        frame = 0
        if (!view.dragging) return
        let moved = false
        const dock = document.querySelector<HTMLElement>('[data-catalog-dock-row]')
        const dockBox = dock?.getBoundingClientRect()
        if (dock && dockBox && view.y >= dockBox.top && view.y <= dockBox.bottom) {
            const step = view.x < dockBox.left + edge ? -10 : view.x > dockBox.right - edge ? 10 : 0
            if (step) {
                const before = dock.scrollLeft
                dock.scrollLeft += step
                moved = dock.scrollLeft !== before
            }
        } else {
            const list = options.scroller()
            const box = list?.getBoundingClientRect()
            if (list && box) {
                // The dock covers the bottom of the list, so the downward edge starts above it.
                const bottom = dockBox && dockBox.top < box.bottom ? dockBox.top : box.bottom
                const step = view.y < box.top + edge ? -14 : view.y > bottom - edge ? 14 : 0
                if (step) {
                    const before = list.scrollTop
                    list.scrollTop += step
                    moved = list.scrollTop !== before
                }
            }
        }
        if (moved) aim()
        frame = requestAnimationFrame(scroll)
    }

    function beginDrag() {
        view.dragging = true
        view.held = false
        source?.classList.remove('catalog-pressing', 'catalog-held')
        source?.classList.add('catalog-drag-source')
        swallowClick = true
        aim()
        frame = requestAnimationFrame(scroll)
    }

    function move(event: PointerEvent) {
        if (!view.item || event.pointerId !== pointerId) return
        view.x = event.clientX
        view.y = event.clientY
        const distance = Math.hypot(event.clientX - start.x, event.clientY - start.y)
        if (view.dragging) {
            event.preventDefault()
            aim()
            return
        }
        if (view.touch && !view.held) {
            // Moving before the hold completes scrolls the list instead.
            if (distance > touchSlop) end()
            return
        }
        if (distance <= (view.touch ? touchSlop : mouseThreshold)) return
        if (options.canDrag(view.item)) beginDrag()
        else end()
    }

    function up(event: PointerEvent) {
        if (!view.item || event.pointerId !== pointerId) return
        const item = view.item
        const element = source
        if (view.dragging) {
            view.x = event.clientX
            view.y = event.clientY
            aim()
            const target = view.target
            const ready = target && !('bad' in target) && (!target.arm || view.armed)
            end()
            if (ready) options.commit(item, target.drop)
            return
        }
        const held = view.held
        end()
        if (held && element) {
            swallowClick = true
            options.release(item, element)
        }
    }

    function cancel() {
        if (view.dragging || view.held) swallowClick = true
        end()
    }

    function key(event: KeyboardEvent) {
        if (event.key === 'Escape' && view.item) {
            event.preventDefault()
            cancel()
        }
    }

    /** Starts a press on a card or folder tile. */
    function press(event: PointerEvent, element: HTMLElement) {
        if (event.pointerType === 'mouse' && event.button !== 0) return
        const item = itemOf(element)
        if (!item) return
        end()
        swallowClick = false
        source = element
        pointerId = event.pointerId
        start = { x: event.clientX, y: event.clientY }
        view.x = event.clientX
        view.y = event.clientY
        view.item = item
        view.touch = event.pointerType === 'touch'
        if (view.touch) {
            element.classList.add('catalog-pressing')
            holdTimer = setTimeout(() => {
                holdTimer = undefined
                if (source !== element || !view.item) return
                view.held = true
                element.classList.remove('catalog-pressing')
                element.classList.add('catalog-held')
            }, touchHoldMs)
        }
    }

    /** Installs the window listeners and the touch guards on the catalog surface. */
    function surface(node: HTMLElement) {
        const events = new AbortController()
        const { signal } = events
        window.addEventListener('pointermove', move, { signal, passive: false })
        window.addEventListener('pointerup', up, { signal })
        window.addEventListener('pointercancel', event => { if (event.pointerId === pointerId) cancel() }, { signal })
        window.addEventListener('keydown', key, { signal })
        window.addEventListener('blur', cancel, { signal })
        window.addEventListener('resize', cancel, { signal })
        // A held finger would otherwise scroll the list or start a text selection.
        node.addEventListener('touchmove', event => { if (view.held || view.dragging) event.preventDefault() }, { signal, passive: false })
        node.addEventListener('contextmenu', event => {
            if (!view.item || !view.touch) return
            event.preventDefault()
            event.stopPropagation()
        }, { signal, capture: true })
        node.addEventListener('dragstart', event => event.preventDefault(), { signal })
        // The click that ends a drag or a hold is not a tap, wherever it lands; a later press clears a click that never came.
        // A keyboard activation has no press before it and reports no click count.
        window.addEventListener('pointerdown', () => { swallowClick = false }, { signal, capture: true })
        window.addEventListener('click', event => {
            if (!swallowClick || event.detail === 0) return
            swallowClick = false
            event.preventDefault()
            event.stopPropagation()
        }, { signal, capture: true })
        return { destroy() { end(); events.abort() } }
    }

    return { view, press, surface, cancel }
}

export type CatalogDrag = ReturnType<typeof createCatalogDrag>
