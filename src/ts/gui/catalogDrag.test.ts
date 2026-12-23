import { afterEach, expect, it, vi } from 'vitest'
import { createCatalogDrag } from './catalogDrag.svelte'

const box = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 300, width: 300, height: bottom - top, x: 0, y: top, toJSON() {} }) as DOMRect
const pointer = (target: EventTarget, type: string, y: number) =>
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: y }))

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    document.body.replaceChildren()
})

it('ignores the click that ends a touch hold, but not a keyboard activation after a hold that sent none', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const card = document.createElement('div')
    Object.assign(card.dataset, { catalogItem: '', catalogKind: 'character', catalogId: 'a' })
    document.body.append(card)
    const activated = vi.fn()
    card.addEventListener('click', activated)
    const drag = createCatalogDrag({
        layout: () => 'grid',
        restricted: () => false,
        canDrag: () => true,
        accepts: () => true,
        commit: vi.fn(),
        release: vi.fn(),
        scroller: () => null,
    })
    const installed = drag.surface(document.body)
    drag.press(new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'touch', button: 0 }), card)
    vi.advanceTimersByTime(400)
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, pointerType: 'touch' }))

    const click = (detail: number) => card.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail }))
    click(0)
    expect(activated).toHaveBeenCalledOnce()
    click(1)
    expect(activated).toHaveBeenCalledOnce()
    installed.destroy()
})

it('scrolls the list down while a drag rests just above the dock that covers its bottom', () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
    vi.stubGlobal('cancelAnimationFrame', () => {})
    const surface = document.createElement('div')
    const list = document.createElement('div')
    const card = document.createElement('div')
    Object.assign(card.dataset, { catalogItem: '', catalogKind: 'character', catalogId: 'a' })
    const dock = document.createElement('div')
    dock.dataset.catalogDockRow = ''
    list.append(card)
    surface.append(list, dock)
    document.body.append(surface)
    list.getBoundingClientRect = () => box(0, 600)
    dock.getBoundingClientRect = () => box(540, 600)

    const drag = createCatalogDrag({
        layout: () => 'grid',
        restricted: () => false,
        canDrag: () => true,
        accepts: () => true,
        commit: vi.fn(),
        release: vi.fn(),
        scroller: () => list,
    })
    const installed = drag.surface(surface)
    const press = new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 })
    drag.press(press, card)
    pointer(window, 'pointermove', 120)
    expect(drag.view.dragging).toBe(true)

    // Above the dock's top edge, below the list's top edge zone.
    pointer(window, 'pointermove', 520)
    for (let index = 0; index < 3; index++) frames.shift()?.(0)
    expect(list.scrollTop).toBe(42)

    // Over the list's middle nothing scrolls.
    pointer(window, 'pointermove', 300)
    frames.shift()?.(0)
    expect(list.scrollTop).toBe(42)
    installed.destroy()
})
