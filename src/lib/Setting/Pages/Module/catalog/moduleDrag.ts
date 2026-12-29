import Sortable from 'sortablejs'
import { destroySortableOnClose, sortableOptions, watchSortDrag } from 'src/ts/sortableOptions'

export type Drop = { id: string, target: string, before?: string }

export function moduleDrag(node: HTMLElement, options: {
    kind: 'module' | 'folder' | 'order'
    disabled: boolean
    drop: (drop: Drop) => void
}) {
    let watch: ReturnType<typeof watchSortDrag>
    let originalNext: Node | null
    const sorter = Sortable.create(node, {
        ...sortableOptions,
        disabled: options.disabled,
        group: options.kind === 'module' ? 'module-catalog' : undefined,
        draggable: '> [data-item]',
        handle: '.' + options.kind + '-grip',
        animation: 140,
        ghostClass: 'module-ghost',
        onChoose(event) {
            originalNext = event.item.nextSibling
            sortableOptions.onChoose.call(this, event)
        },
        onStart() { watch = watchSortDrag() },
        onEnd(event) {
            const { from, to, item } = event
            const before = (item.nextElementSibling as HTMLElement)?.dataset.item
            const cancelled = watch?.cancelled(event)
            watch?.stop()
            // Svelte owns the keyed nodes. Restore them before sending the new position.
            from.insertBefore(item, originalNext?.parentNode === from ? originalNext : null)
            if (!cancelled && (from !== to || event.oldIndex !== event.newIndex)) {
                options.drop({ id: item.dataset.item, target: to.dataset.folder, before })
            }
        },
    })
    return {
        update(next: typeof options) {
            options = next
            sorter.option('disabled', next.disabled)
        },
        destroy() {
            watch?.stop()
            destroySortableOnClose(sorter)
        },
    }
}
