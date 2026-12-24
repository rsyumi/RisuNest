import { writable } from 'svelte/store'
import { isAttachableMediaFile, isAttachableMediaType } from '../process/files/attachableMedia'

export interface DropGap {
    left: number
    top: number
    right: number
    bottom: number
}

/** True while a file drag that can end as attachments is over the chat input bar. */
export const chatMediaDragOver = writable(false)

/** The chat input bar's place in the window, which the import overlay leaves uncovered. */
export const importDropOverlayGap = writable<DropGap | null>(null)

// The bar carries the attribute while its chat offers attachments.
const barSelector = '.risu-chat-input-bar[data-attach-drop]'

export function isOverChatInputBar(e: DragEvent): boolean {
    return e.target instanceof Element && e.target.closest(barSelector) !== null
}

/**
 * Whether the dragged files can all be attachable media. Names cannot be read before the drop, and
 * WebKit does not list the files either, so a drag that lists none stays possible.
 */
export function mayAttachDraggedFiles(e: DragEvent): boolean {
    return Array.from(e.dataTransfer?.items ?? [])
        .filter(item => item.kind === 'file')
        .every(item => isAttachableMediaType(item.type))
}

/** The dropped files, when all of them are attachable media. */
export function attachableDroppedFiles(e: DragEvent): File[] | null {
    const files = Array.from(e.dataTransfer?.files ?? [])
    return files.length && files.every(isAttachableMediaFile) ? files : null
}

/** Finds the chat input bar unless another screen covers it. */
export function findChatInputBarGap(): DropGap | null {
    const bar = document.querySelector(barSelector)
    if (!bar) return null
    const { left, top, right, bottom } = bar.getBoundingClientRect()
    const shown = document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
    return shown && bar.contains(shown) ? { left, top, right, bottom } : null
}
