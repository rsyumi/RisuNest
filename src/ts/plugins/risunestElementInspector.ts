import { joinAbortSignals, untilAborted } from '../abortSignals'
import { waitForDisplayRendersIdle } from '../process/displayRenderActivity'
import { DBState } from '../stores.svelte'
import { isPlainJsonObject, throwIfAborted } from './risunestHostContext'
import type { RisunestScreenContext } from './risunestScreenContext'

// risunestInspectElements: layout, computed styles and layout context of live screen elements.
// It only reads: no focus, scrolling or style change, and never a form control's value or a frame's contents.

const INSPECT_SUMMARY_LIMIT = { default: 10, max: 50 }
const INSPECT_STYLES_LIMIT = { default: 5, max: 20 }
const INSPECT_MAX_BYTES = { default: 16 * 1024, min: 2 * 1024, max: 64 * 1024 }
const INSPECT_CHILDREN = { default: 5, max: 30 }
const INSPECT_ANCESTORS = { inMessage: 12, outside: 3, max: 12 }
const INSPECT_TEXT_CHARS = 200
const RENDER_WAIT_MS = 5000
const START_TAG_CHARS = 256
const ATTRIBUTE_CHARS = 120
const VALUE_CHARS = 200
const NAME_CHARS = 128
const CLASS_COUNT = 24
const CLASS_CHARS = 64
const SELECTOR_CHARS = 2048
const MAX_REFS = 200
const REF_CHARS = 64
const MAX_PROPERTIES = 64
const REF_SWEEP_SIZE = 4096

const INSPECT_STYLE_PROPERTIES = [
    'position', 'top', 'right', 'bottom', 'left', 'width', 'height',
    'min-width', 'min-height', 'max-width', 'max-height', 'margin', 'padding', 'border-width', 'box-sizing',
    'flex-direction', 'flex-wrap', 'justify-content', 'align-items', 'gap', 'flex',
    'grid-template-columns', 'grid-template-rows', 'grid-area',
    'overflow-x', 'overflow-y', 'z-index', 'transform', 'opacity', 'visibility',
    'color', 'background-color', 'background-image', 'font-family', 'font-size', 'font-weight', 'line-height',
    'white-space', 'word-break', 'overflow-wrap', 'text-align',
] as const

const QUERY_KEYS = new Set(['select', 'refs', 'point', 'detail', 'properties', 'ancestors', 'children', 'limit', 'maxBytes', 'signal'])
const PLUGIN_FRAME = 'iframe[data-risu-plugin-frame]'
const FORM_CONTROL = 'input, textarea, select, option, optgroup, datalist'
// Elements whose text a container's innerText would include although it is a form control's value or choices.
const FORM_TEXT = 'textarea, select, option, optgroup, datalist'
const UNRENDERED_TEXT = `${FORM_TEXT}, script, style, template, noscript`
const VALUE_ATTRIBUTE_TAGS = new Set(['input', 'textarea', 'select', 'option', 'button'])
const GENERIC_FAMILIES = new Set([
    'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'emoji', 'math', 'fangsong',
    'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', '-apple-system', 'blinkmacsystemfont',
])

type Overflow = 'fits' | 'spills' | 'clipped'
type HiddenReason = 'display' | 'visibility' | 'opacity' | 'zeroSize' | 'outsideViewport'
type ElementName = { ref: string; tag: string; classes: string[] }
type HitTest = 'self' | 'callerFrame' | 'pluginFrame' | ElementName | null
type InspectRect = { x: number; y: number; width: number; height: number; targetX: number; targetY: number }
type StaleRef = { ref: string; stale: true }
type InspectedElement = Record<string, unknown> & { ref: string }

interface ParsedQuery {
    select?: string
    refs?: string[]
    point?: { x: number; y: number }
    detail: 'summary' | 'styles'
    properties?: string[]
    ancestors?: number
    children: number
    limit: number
    maxBytes: number
    signal?: AbortSignal
}

function cut(text: string, max: number, mark = '…'): string {
    if (text.length <= max) return text
    let end = max - mark.length
    const last = text.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) end--
    return text.slice(0, end) + mark
}

function px(value: number): number {
    return Math.round(value * 100) / 100
}

function readCount(query: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
    const value = query[key]
    if (value === undefined) return undefined
    if (typeof value !== 'number' || !Number.isInteger(value)) throw new TypeError(`${key} must be an integer`)
    if (value < min) throw new TypeError(`${key} must be at least ${min}`)
    return Math.min(value, max)
}

function readStringList(value: unknown, key: string, maxCount: number, maxChars: number): string[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > maxCount) {
        throw new TypeError(`${key} must be an array of 1 to ${maxCount} strings`)
    }
    for (const item of value) {
        if (typeof item !== 'string' || item.length === 0 || item.length > maxChars) {
            throw new TypeError(`${key} must hold non-empty strings of at most ${maxChars} characters`)
        }
    }
    return [...value]
}

function parseQuery(query: unknown): ParsedQuery {
    if (!isPlainJsonObject(query)) throw new TypeError('query must be an object')
    for (const key of Object.keys(query)) {
        if (!QUERY_KEYS.has(key)) throw new TypeError(`Unknown query key: ${key}`)
    }
    const given = (['select', 'refs', 'point'] as const).filter(key => query[key] !== undefined)
    if (given.length !== 1) throw new TypeError('query must give exactly one of select, refs or point')
    const parsed: Partial<ParsedQuery> = {}
    if (query.select !== undefined) {
        const select = query.select
        if (typeof select !== 'string' || select.trim().length === 0 || select.length > SELECTOR_CHARS) {
            throw new TypeError(`select must be a CSS selector of at most ${SELECTOR_CHARS} characters`)
        }
        try {
            document.createDocumentFragment().querySelector(select)
        } catch (error) {
            throw new TypeError(`select is not a valid selector: ${error instanceof Error ? error.message : String(error)}`)
        }
        parsed.select = select
    }
    if (query.refs !== undefined) parsed.refs = readStringList(query.refs, 'refs', MAX_REFS, REF_CHARS)
    if (query.point !== undefined) {
        const point = query.point
        if (!isPlainJsonObject(point) || Object.keys(point).some(key => key !== 'x' && key !== 'y')
            || typeof point.x !== 'number' || !Number.isFinite(point.x)
            || typeof point.y !== 'number' || !Number.isFinite(point.y)) {
            throw new TypeError('point must be { x, y } with finite viewport coordinates')
        }
        parsed.point = { x: point.x, y: point.y }
    }
    if (query.detail !== undefined && query.detail !== 'summary' && query.detail !== 'styles') {
        throw new TypeError("detail must be 'summary' or 'styles'")
    }
    if (query.properties !== undefined) {
        if (query.detail === 'summary') throw new TypeError("properties needs detail 'styles'")
        parsed.properties = readStringList(query.properties, 'properties', MAX_PROPERTIES, NAME_CHARS)
    }
    parsed.detail = query.detail === 'styles' || parsed.properties ? 'styles' : 'summary'
    const limits = parsed.detail === 'styles' ? INSPECT_STYLES_LIMIT : INSPECT_SUMMARY_LIMIT
    parsed.limit = readCount(query, 'limit', 1, limits.max) ?? limits.default
    parsed.ancestors = readCount(query, 'ancestors', 0, INSPECT_ANCESTORS.max)
    parsed.children = readCount(query, 'children', 0, INSPECT_CHILDREN.max) ?? INSPECT_CHILDREN.default
    parsed.maxBytes = readCount(query, 'maxBytes', INSPECT_MAX_BYTES.min, INSPECT_MAX_BYTES.max) ?? INSPECT_MAX_BYTES.default
    if (query.signal !== undefined && !(query.signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal')
    parsed.signal = query.signal as AbortSignal | undefined
    return parsed as ParsedQuery
}

// SafeElement refuses elements marked `freezed`, so they are never described either.
function isFrozen(element: Element): boolean {
    return !!element.getAttribute('freezed')
}

function isPluginFrame(element: Element): element is HTMLIFrameElement {
    return element instanceof HTMLIFrameElement && element.matches(PLUGIN_FRAME)
}

/** The plugin frame an element shows, counting a floating window's drag and resize handles as part of it. */
function pluginFrameOf(element: Element): HTMLIFrameElement | null {
    if (isPluginFrame(element)) return element
    // The handles live in a fixed container that takes no input itself, placed right after the frame.
    const container = element.parentElement
    const frame = container?.previousElementSibling
    if (container && frame && isPluginFrame(frame) && container.style.position === 'fixed' && container.style.pointerEvents === 'none') {
        return frame
    }
    return null
}

function overflowOf(scrollSize: number, clientSize: number, overflow: string, isRoot: boolean): Overflow {
    if (scrollSize <= clientSize) return 'fits'
    // The page itself scrolls whatever its overflow value says.
    return overflow === 'visible' && !isRoot ? 'spills' : 'clipped'
}

/** The element's innerText without the values and choices of the form controls in it. */
function textOf(element: Element): string {
    if (element.matches(FORM_CONTROL)) return ''
    if (element instanceof HTMLElement && !element.querySelector(FORM_TEXT)) return element.innerText
    // Only the elements around a form control are taken apart; every other part keeps its innerText.
    let text = ''
    let breaks = 0
    const add = (part: string) => {
        // A space at the edge of a line collapses away, so it keeps a line break that is still due.
        if (!part || (part === ' ' && (breaks || !text || /[ \n]$/.test(text)))) return
        if (text && breaks) text = text.replace(/ +$/, '') + '\n'.repeat(breaks)
        breaks = 0
        if (part === '\n') text = text.replace(/ +$/, '')
        text += !text || /[ \n]$/.test(text) ? part.replace(/^ +/, '') : part
    }
    const ownText = getComputedStyle(element).visibility === 'visible'
    for (const node of element.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) {
            if (ownText) add((node.textContent ?? '').replace(/\s+/g, ' '))
        } else if (node instanceof Element && !node.matches(UNRENDERED_TEXT)) {
            const display = getComputedStyle(node).display
            if (display === 'none') continue
            if (node.localName === 'br') {
                add('\n')
                continue
            }
            // innerText puts a block on lines of its own and a paragraph between blank lines.
            const around = display.startsWith('inline') || display === 'contents' ? 0 : node.localName === 'p' ? 2 : 1
            breaks = Math.max(breaks, around)
            add(textOf(node))
            breaks = Math.max(breaks, around)
        }
    }
    return text.replace(/ +$/, '')
}

function imageState(image: HTMLImageElement): 'loading' | 'loaded' | 'failed' | undefined {
    // An inlay gets its source once it comes near the screen.
    if (!image.currentSrc && !image.getAttribute('src') && !image.getAttribute('srcset')) {
        return image.hasAttribute('data-risu-inlay-id') ? 'loading' : undefined
    }
    return !image.complete ? 'loading' : image.naturalWidth > 0 || image.naturalHeight > 0 ? 'loaded' : 'failed'
}

function startTagOf(element: Element): string {
    const tag = element.localName
    let text = `<${tag}`
    for (const attribute of element.attributes) {
        const name = attribute.name
        if (name === 'srcdoc') continue
        if (name === 'value' && VALUE_ATTRIBUTE_TAGS.has(tag)) continue
        if (name === 'label' && tag === 'option') continue
        text += attribute.value === ''
            ? ` ${name}`
            : ` ${name}="${cut(attribute.value, ATTRIBUTE_CHARS).replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"`
        if (text.length > START_TAG_CHARS) break
    }
    return text.length + 1 > START_TAG_CHARS ? cut(text, START_TAG_CHARS - 1) + '>' : text + '>'
}

function firstFamily(fontFamily: string): string {
    const match = /^\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^,]*))/.exec(fontFamily)
    return (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim()
}

function normalizedFamily(family: string): string {
    return family.trim().replace(/^["']|["']$/g, '').toLowerCase()
}

/** Reads one inspection call's answer synchronously, so every value comes from the same layout. */
class InspectionPass {
    readonly #styles = new Map<Element, CSSStyleDeclaration>()
    #fontFaces: Map<string, string[]> | null = null
    readonly #installedFamilies = new Map<string, boolean | null>()
    readonly #rootRect: DOMRect
    readonly #callerRect: DOMRect | null
    readonly #viewport = { width: window.innerWidth, height: window.innerHeight }

    constructor(
        root: Element,
        private readonly query: ParsedQuery,
        private readonly callerFrame: HTMLIFrameElement,
        private readonly refOf: (element: Element) => string,
    ) {
        this.#rootRect = root.getBoundingClientRect()
        const callerVisible = callerFrame.isConnected && this.style(callerFrame).display !== 'none'
            && this.style(callerFrame).visibility === 'visible'
        this.#callerRect = callerVisible ? callerFrame.getBoundingClientRect() : null
    }

    style(element: Element): CSSStyleDeclaration {
        let style = this.#styles.get(element)
        if (!style) {
            style = getComputedStyle(element)
            this.#styles.set(element, style)
        }
        return style
    }

    name(element: Element): ElementName {
        return { ref: this.refOf(element), tag: cut(element.localName, NAME_CHARS), classes: this.classes(element) }
    }

    classes(element: Element): string[] {
        return [...element.classList].slice(0, CLASS_COUNT).map(name => cut(name, CLASS_CHARS))
    }

    rect(rect: DOMRect): InspectRect {
        return {
            x: px(rect.x), y: px(rect.y), width: px(rect.width), height: px(rect.height),
            targetX: px(rect.x - this.#rootRect.x), targetY: px(rect.y - this.#rootRect.y),
        }
    }

    overflow(element: Element) {
        const style = this.style(element)
        const isRoot = element === document.documentElement
        return {
            overflowX: overflowOf(element.scrollWidth, element.clientWidth, style.overflowX, isRoot),
            overflowY: overflowOf(element.scrollHeight, element.clientHeight, style.overflowY, isRoot),
        }
    }

    animating(element: Element): boolean {
        if (typeof element.getAnimations !== 'function') return false
        return element.getAnimations().some(animation => animation.playState === 'running')
    }

    hidden(element: Element, rect: DOMRect): HiddenReason | undefined {
        let display = false
        let opacity = false
        for (let current: Element | null = element; current; current = current.parentElement) {
            const style = this.style(current)
            if (style.display === 'none') display = true
            if (Number.parseFloat(style.opacity) === 0) opacity = true
        }
        const style = this.style(element)
        // An element without a box of its own still shows its children.
        const contents = style.display === 'contents'
        if (display || (!contents && element.checkVisibility && !element.checkVisibility())) return 'display'
        if (style.visibility !== 'visible') return 'visibility'
        if (opacity) return 'opacity'
        if (contents) return undefined
        if (rect.width === 0 || rect.height === 0) return 'zeroSize'
        if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= this.#viewport.width || rect.top >= this.#viewport.height) {
            return 'outsideViewport'
        }
        return undefined
    }

    frameKind(element: Element): 'caller' | 'plugin' | undefined {
        const frame = pluginFrameOf(element)
        if (!frame) return undefined
        return frame === this.callerFrame ? 'caller' : 'plugin'
    }

    hitTest(element: Element, rect: DOMRect): HitTest {
        const x = rect.x + rect.width / 2
        const y = rect.y + rect.height / 2
        if (rect.width === 0 || rect.height === 0 || x < 0 || y < 0 || x >= this.#viewport.width || y >= this.#viewport.height) return null
        const hit = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null
        if (!hit) return null
        if (hit === element) return 'self'
        const frame = pluginFrameOf(hit)
        if (frame && frame !== element) return frame === this.callerFrame ? 'callerFrame' : 'pluginFrame'
        if (element.contains(hit)) return 'self'
        return isFrozen(hit) ? null : this.name(hit)
    }

    overlapsCallerFrame(rect: DOMRect): boolean {
        const frame = this.#callerRect
        if (!frame || frame.width === 0 || frame.height === 0 || rect.width === 0 || rect.height === 0) return false
        return Math.min(rect.right, frame.right) > Math.max(rect.left, frame.left)
            && Math.min(rect.bottom, frame.bottom) > Math.max(rect.top, frame.top)
    }

    layoutContext(element: Element): Record<string, unknown> {
        const style = this.style(element)
        const context: Record<string, unknown> = {}
        if (style.display === 'flex' || style.display === 'inline-flex') {
            context.flex = { direction: style.flexDirection, wrap: style.flexWrap, gap: style.gap }
        } else if (style.display === 'grid' || style.display === 'inline-grid') {
            context.grid = {
                columns: cut(style.gridTemplateColumns, VALUE_CHARS), rows: cut(style.gridTemplateRows, VALUE_CHARS), gap: style.gap,
            }
        }
        const transformed = style.transform !== 'none' || [style.translate, style.rotate, style.scale].some(value => value && value !== 'none')
        const filtered = style.filter !== 'none'
        const backdrop = (style.backdropFilter || style.getPropertyValue('-webkit-backdrop-filter') || 'none') !== 'none'
        const contain = /\b(layout|paint|strict|content)\b/.test(style.contain || '')
        const perspective = !!style.perspective && style.perspective !== 'none'
        const willChange = style.willChange || 'auto'
        const stacking: string[] = []
        if (element === document.documentElement) stacking.push('root')
        if (style.position === 'fixed' || style.position === 'sticky') stacking.push('position')
        const parent = element.parentElement ? this.style(element.parentElement).display : ''
        if (style.zIndex !== 'auto' && (style.position !== 'static' || /flex|grid/.test(parent))) stacking.push('zIndex')
        if (Number.parseFloat(style.opacity) < 1) stacking.push('opacity')
        if (transformed) stacking.push('transform')
        if (perspective) stacking.push('perspective')
        if (filtered) stacking.push('filter')
        if (backdrop) stacking.push('backdropFilter')
        if (style.mixBlendMode && style.mixBlendMode !== 'normal') stacking.push('mixBlendMode')
        if (style.isolation === 'isolate') stacking.push('isolation')
        if (/opacity|transform|translate|rotate|scale|filter|perspective|clip-path|mask|isolation|mix-blend-mode|z-index/.test(willChange)) {
            stacking.push('willChange')
        }
        if (contain) stacking.push('contain')
        if (style.clipPath && style.clipPath !== 'none') stacking.push('clipPath')
        const mask = style.maskImage || style.getPropertyValue('-webkit-mask-image') || 'none'
        if (mask !== 'none') stacking.push('mask')
        if (stacking.length) context.stackingContext = stacking
        const containing: string[] = []
        if (transformed) containing.push('transform')
        if (perspective) containing.push('perspective')
        if (filtered && element !== document.documentElement) containing.push('filter')
        if (backdrop) containing.push('backdropFilter')
        if (contain) containing.push('contain')
        if (/transform|translate|rotate|scale|perspective|filter/.test(willChange)) containing.push('willChange')
        if (containing.length) context.fixedContainingBlock = containing
        const overflows = [style.overflowX, style.overflowY]
        if (overflows.some(value => value !== 'visible') || (style.clipPath && style.clipPath !== 'none')
            || /\b(paint|strict|content)\b/.test(style.contain || '')) context.clips = true
        if (overflows.some(value => value === 'hidden' || value === 'scroll' || value === 'auto')) {
            context.scrollContainer = { left: px(element.scrollLeft), top: px(element.scrollTop) }
        }
        return context
    }

    ancestors(element: Element): Record<string, unknown>[] {
        const message = element.parentElement?.closest('.chattext') ?? null
        const count = this.query.ancestors ?? (message ? INSPECT_ANCESTORS.inMessage : INSPECT_ANCESTORS.outside)
        const list: Record<string, unknown>[] = []
        for (let current = element.parentElement; current && list.length < count; current = current.parentElement) {
            if (!isFrozen(current)) {
                const style = this.style(current)
                list.push({
                    ...this.name(current),
                    display: style.display,
                    position: style.position,
                    width: px(current.getBoundingClientRect().width),
                    ...this.overflow(current),
                    ...this.layoutContext(current),
                    ...(this.animating(current) ? { animating: true } : {}),
                })
            }
            if (this.query.ancestors === undefined && current === message) break
        }
        return list
    }

    children(element: Element) {
        const elements = [...element.children].filter(child => !isFrozen(child))
        const holdsValue = element.matches(FORM_CONTROL)
        let textNodes = 0
        if (!holdsValue) {
            for (const node of element.childNodes) {
                if (node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim()) textNodes++
            }
        }
        return {
            items: elements.slice(0, this.query.children).map(child => {
                const style = this.style(child)
                return {
                    ...this.name(child),
                    rect: this.rect(child.getBoundingClientRect()),
                    display: style.display,
                    position: style.position,
                    ...this.overflow(child),
                }
            }),
            total: elements.length,
            textNodes,
        }
    }

    neighbor(element: Element | null, step: (element: Element) => Element | null): ElementName | undefined {
        let current = element
        while (current && isFrozen(current)) current = step(current)
        return current ? this.name(current) : undefined
    }

    styleValues(style: CSSStyleDeclaration): Record<string, string> {
        const values: Record<string, string> = {}
        for (const name of this.query.properties ?? INSPECT_STYLE_PROPERTIES) {
            values[name] = cut(style.getPropertyValue(name).trim(), VALUE_CHARS)
        }
        return values
    }

    fontFaces(): Map<string, string[]> {
        if (this.#fontFaces) return this.#fontFaces
        const faces = new Map<string, string[]>()
        document.fonts?.forEach(face => {
            const family = normalizedFamily(face.family)
            faces.set(family, [...faces.get(family) ?? [], face.status])
        })
        this.#fontFaces = faces
        return faces
    }

    installedFamily(family: string): boolean | null {
        const key = family.toLowerCase()
        if (this.#installedFamilies.has(key)) return this.#installedFamilies.get(key)!
        let installed: boolean | null = null
        try {
            const context = document.createElement('canvas').getContext('2d')
            if (context) {
                const sample = 'mmmmmmmmmmlli1WQ@ 가나다'
                installed = ['monospace', 'serif'].some(fallback => {
                    context.font = `32px ${fallback}`
                    const width = context.measureText(sample).width
                    context.font = `32px "${family.replaceAll('"', '\\"')}", ${fallback}`
                    return context.measureText(sample).width !== width
                })
            }
        } catch {
            installed = null
        }
        this.#installedFamilies.set(key, installed)
        return installed
    }

    /** Whether the first family the element asks for is available: a loaded web font face or an installed font. */
    fontLoaded(style: CSSStyleDeclaration): boolean | null {
        const family = firstFamily(style.fontFamily)
        if (!family) return null
        if (GENERIC_FAMILIES.has(family.toLowerCase())) return true
        const faces = this.fontFaces().get(normalizedFamily(family))
        if (faces) return faces.includes('loaded')
        return this.installedFamily(family)
    }

    pseudo(element: Element, pseudo: '::before' | '::after') {
        const style = getComputedStyle(element, pseudo)
        const content = style.getPropertyValue('content')
        if (!content || content === 'none' || content === 'normal') return undefined
        return { content: cut(content, VALUE_CHARS), styles: this.styleValues(style) }
    }

    describe(element: Element): { full: InspectedElement; partial: InspectedElement } {
        const style = this.style(element)
        const box = element.getBoundingClientRect()
        const rect = this.rect(box)
        const ancestors = this.ancestors(element)
        const hidden = this.hidden(element, box)
        const frame = this.frameKind(element)
        const animating = this.animating(element) || ancestors.some(ancestor => ancestor.animating)
        const image = element instanceof HTMLImageElement ? imageState(element) : undefined
        const flags = {
            ...this.overflow(element),
            ...(hidden ? { hidden } : {}),
            ...(animating ? { animating: true } : {}),
            ...(image ? { image } : {}),
            ...(frame ? { frame } : {}),
        }
        const ref = this.refOf(element)
        const tag = cut(element.localName, NAME_CHARS)
        // innerText of an element that is not rendered is its whole text content, stylesheets included.
        const text = hidden === 'display' ? '' : textOf(element)
        let textEnd = Math.min(text.length, INSPECT_TEXT_CHARS)
        const last = text.charCodeAt(textEnd - 1)
        if (textEnd < text.length && last >= 0xd800 && last <= 0xdbff) textEnd--
        const full: InspectedElement = {
            ref,
            tag,
            ...(element.id ? { id: cut(element.id, NAME_CHARS) } : {}),
            classes: this.classes(element),
            startTag: startTagOf(element),
            text: text.slice(0, textEnd),
            textLength: text.length,
            rect,
            client: { width: element.clientWidth, height: element.clientHeight },
            scroll: { width: element.scrollWidth, height: element.scrollHeight, left: px(element.scrollLeft), top: px(element.scrollTop) },
            display: style.display,
            position: style.position,
            zIndex: style.zIndex,
            boxSizing: style.boxSizing,
            ...flags,
            hitTest: this.hitTest(element, box),
            overlapsCallerFrame: this.overlapsCallerFrame(box),
            ancestors,
            children: this.children(element),
        }
        const previous = this.neighbor(element.previousElementSibling, current => current.previousElementSibling)
        const next = this.neighbor(element.nextElementSibling, current => current.nextElementSibling)
        if (previous) full.previous = previous
        if (next) full.next = next
        if (this.query.detail === 'styles') {
            full.styles = this.styleValues(style)
            full.fontLoaded = this.fontLoaded(style)
            const before = this.pseudo(element, '::before')
            const after = this.pseudo(element, '::after')
            if (before) full.before = before
            if (after) full.after = after
        }
        const partial: InspectedElement = { ref, tag, rect, display: style.display, position: style.position, ...flags, partial: true }
        return { full, partial }
    }
}

function readEnvironment() {
    const db = (DBState.db ?? {}) as Partial<typeof DBState.db>
    const rootStyle = getComputedStyle(document.documentElement)
    const text = (value: unknown) => typeof value === 'string' ? cut(value, NAME_CHARS) : null
    const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null
    return {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        devicePixelRatio: window.devicePixelRatio,
        colorScheme: { name: text(db.colorSchemeName), type: text(rootStyle.colorScheme) },
        theme: text(db.theme),
        textTheme: text(db.textTheme),
        rootFontSize: Number.parseFloat(rootStyle.fontSize) || null,
        settings: {
            font: text(db.font),
            fontFamily: text(rootStyle.getPropertyValue('--risu-font-family').trim()),
            zoomSize: number(db.zoomsize),
            lineHeight: number(db.lineHeight),
            assetWidth: number(db.assetWidth),
        },
        cssRewrite: { classPrefix: 'x-risu-', scope: '.chattext ' },
        returnCSSError: db.returnCSSError === true,
    }
}

const encoder = new TextEncoder()
function jsonBytes(value: unknown): number {
    return encoder.encode(JSON.stringify(value)).length
}

export function createRisunestElementInspector(context: RisunestScreenContext) {
    const refPrefix = Math.random().toString(36).slice(2, 8)
    let nextRef = 1
    let sweepAt = REF_SWEEP_SIZE
    const refTargets = new Map<string, WeakRef<Element>>()
    const elementRefs = new WeakMap<Element, string>()

    function refOf(element: Element): string {
        const known = elementRefs.get(element)
        if (known) return known
        if (refTargets.size >= sweepAt) {
            for (const [ref, target] of refTargets) {
                const live = target.deref()
                if (live?.isConnected) continue
                refTargets.delete(ref)
                if (live) elementRefs.delete(live)
            }
            sweepAt = Math.max(REF_SWEEP_SIZE, refTargets.size * 2)
        }
        const ref = `${refPrefix}:${nextRef++}`
        elementRefs.set(element, ref)
        refTargets.set(ref, new WeakRef(element))
        return ref
    }

    function resolveRef(ref: string, root: Element): Element | StaleRef {
        const element = refTargets.get(ref)?.deref()
        if (!element || !element.isConnected || !root.contains(element) || isFrozen(element)) return { ref, stale: true }
        return element
    }

    function entries(root: Element, query: ParsedQuery): (Element | StaleRef)[] {
        if (query.refs) return query.refs.map(ref => resolveRef(ref, root))
        if (query.point) {
            const stack = typeof document.elementsFromPoint === 'function' ? document.elementsFromPoint(query.point.x, query.point.y) : []
            return stack.filter(element => root.contains(element) && !isFrozen(element))
        }
        return [...root.querySelectorAll(query.select!)].filter(element => !isFrozen(element))
    }

    return {
        async inspectElements(target?: unknown, query?: unknown) {
            const root = context.resolveElement(target)
            if (!root) throw new TypeError('target must be an element or document from getRootDocument')
            const parsed = parseQuery(query)
            if (!root.isConnected) throw new TypeError('target is not attached to the document')
            const { signal, dispose } = joinAbortSignals([context.lifetimeSignal, parsed.signal])
            try {
                throwIfAborted(signal)
                const granted = await untilAborted(context.hasMainDomPermission(), signal)
                throwIfAborted(signal)
                if (!granted) return null
                // A display hook that awaits this call holds up its own render, so the wait then runs to its limit.
                const settled = await waitForDisplayRendersIdle({ timeoutMs: RENDER_WAIT_MS, signal })
                throwIfAborted(signal)
                if (!root.isConnected) throw new TypeError('target is not attached to the document')

                const found = entries(root, parsed)
                const pass = new InspectionPass(root, parsed, context.iframe, refOf)
                const environment = readEnvironment()
                let used = jsonBytes({ environment, elements: [], omitted: found.length, truncated: false, settled })
                let truncated = false
                const elements: (InspectedElement | StaleRef)[] = []
                for (const entry of found.slice(0, parsed.limit)) {
                    const described = entry instanceof Element ? pass.describe(entry) : { full: entry, partial: entry }
                    const separator = elements.length ? 1 : 0
                    const size = jsonBytes(described.full) + separator
                    if (used + size <= parsed.maxBytes) {
                        elements.push(described.full)
                        used += size
                        continue
                    }
                    truncated = true
                    const partialSize = jsonBytes(described.partial) + separator
                    if (elements.length === 0 && used + partialSize <= parsed.maxBytes) elements.push(described.partial)
                    break
                }
                return { environment, elements, omitted: found.length - elements.length, truncated, settled }
            } finally {
                dispose()
            }
        },
    }
}
