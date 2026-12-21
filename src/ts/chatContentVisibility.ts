/**
 * Whether the browser currently skips some of `root`'s content because of
 * `content-visibility: auto`. A height measured in that state is not the
 * content's height.
 */
export function hasSkippedAutoContent(root: Element): boolean {
    if (typeof root.checkVisibility !== 'function') return false
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT)
    let node = walker.nextNode() as Element | null
    while (node) {
        if (!node.checkVisibility({ contentVisibilityAuto: true })) {
            if (node.checkVisibility()) return true
            // display: contents has no box of its own, but its children do.
            if (getComputedStyle(node).display === 'contents') {
                node = walker.nextNode() as Element | null
                continue
            }
            // Hidden for another reason (display: none, a closed details element,
            // content-visibility: hidden): nothing below it can be skipped content.
            let next = walker.nextSibling()
            while (!next && walker.parentNode()) next = walker.nextSibling()
            node = next as Element | null
            continue
        }
        node = walker.nextNode() as Element | null
    }
    return false
}
