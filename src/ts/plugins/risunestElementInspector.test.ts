import { afterEach, describe, expect, it, vi } from 'vitest'

import { createRisunestElementInspector } from './risunestElementInspector'

vi.mock('../parser/parser.svelte', async () => (await import('../parser/parser.testSupport')).parserStubModule())

// Layout values come from the browser tests; these cover arguments, permission, abort, refs and the answer bounds.

const lifetimes: AbortController[] = []
afterEach(() => {
    for (const lifetime of lifetimes.splice(0)) lifetime.abort()
    document.body.replaceChildren()
})

function setup(answer: boolean | Promise<boolean> = true) {
    const iframe = document.createElement('iframe')
    iframe.setAttribute('data-risu-plugin-frame', '')
    iframe.style.display = 'none'
    document.body.append(iframe)
    const lifetime = new AbortController()
    lifetimes.push(lifetime)
    const prompts = { count: 0 }
    const inspector = createRisunestElementInspector({
        pluginName: 'synthetic',
        iframe,
        resolveElement: value => value instanceof HTMLElement ? value : null,
        hasMainDomPermission: async () => { prompts.count++; return answer },
        hasScreenCapturePermission: async () => false,
        hasFetchLogsPermission: async () => false,
        lifetimeSignal: lifetime.signal,
    })
    return { inspector, lifetime, prompts }
}

function fill(count: number, text = 'row') {
    const list = document.createElement('div')
    list.id = 'list'
    for (let index = 0; index < count; index++) {
        const item = document.createElement('p')
        item.className = 'item'
        item.textContent = `${text} ${index}`
        list.append(item)
    }
    document.body.append(list)
    return list
}

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length

describe('risunestInspectElements', () => {
    it('rejects a malformed call with a TypeError before any prompt', async () => {
        const { inspector, prompts } = setup()
        fill(1)
        const root = document.documentElement
        const malformed: [unknown, unknown][] = [
            [null, { select: 'p' }], [{ select: 'p' }, { select: 'p' }], [document.createElement('div'), { select: 'p' }],
            [root, undefined], [root, 'p'], [root, { select: 'p', extra: true }],
            [root, {}], [root, { select: 'p', refs: ['a'] }], [root, { select: '' }], [root, { select: 'p[' }],
            [root, { refs: [] }], [root, { refs: [1] }], [root, { refs: 'a' }],
            [root, { point: { x: Number.NaN, y: 0 } }], [root, { point: { x: 1, y: 2, z: 3 } }], [root, { point: [1, 2] }],
            [root, { select: 'p', detail: 'all' }], [root, { select: 'p', detail: 'summary', properties: ['color'] }],
            [root, { select: 'p', properties: [] }], [root, { select: 'p', properties: [''] }],
            [root, { select: 'p', limit: 0 }], [root, { select: 'p', limit: 1.5 }], [root, { select: 'p', limit: '3' }],
            [root, { select: 'p', maxBytes: 1024 }], [root, { select: 'p', maxBytes: Number.POSITIVE_INFINITY }],
            [root, { select: 'p', children: -1 }], [root, { select: 'p', ancestors: -1 }], [root, { select: 'p', signal: {} }],
        ]
        for (const [target, query] of malformed) {
            await expect(inspector.inspectElements(target, query), JSON.stringify(query) ?? String(query)).rejects.toThrow(TypeError)
        }
        expect(prompts.count).toBe(0)
    })

    it('answers null when mainDom is refused', async () => {
        const { inspector } = setup(false)
        fill(1)
        expect(await inspector.inspectElements(document.documentElement, { select: 'p' })).toBeNull()
    })

    it('rejects with AbortError when the call or the plugin is aborted, also while the prompt is open', async () => {
        const aborted = new AbortController()
        aborted.abort()
        const first = setup()
        fill(1)
        await expect(first.inspector.inspectElements(document.documentElement, { select: 'p', signal: aborted.signal }))
            .rejects.toMatchObject({ name: 'AbortError' })

        const unanswered = setup(new Promise<boolean>(() => {}))
        const call = new AbortController()
        const pending = unanswered.inspector.inspectElements(document.documentElement, { select: 'p', signal: call.signal })
        call.abort()
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' })

        const unloading = setup(new Promise<boolean>(() => {}))
        const waiting = unloading.inspector.inspectElements(document.documentElement, { select: 'p' })
        unloading.lifetime.abort()
        await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    })

    it('returns up to the limit, stops at the maximum and counts the rest as omitted', async () => {
        const { inspector } = setup()
        fill(60)
        const root = document.documentElement
        const summary = await inspector.inspectElements(root, { select: '.item' }) as any
        expect(summary.elements.map((element: any) => element.text)).toEqual(Array.from({ length: 10 }, (_, index) => `row ${index}`))
        expect(summary).toMatchObject({ omitted: 50, truncated: false, settled: true })
        const styles = await inspector.inspectElements(root, { select: '.item', detail: 'styles', maxBytes: 65536 }) as any
        expect(styles.elements).toHaveLength(5)
        expect(styles.omitted).toBe(55)
        const most = await inspector.inspectElements(root, { select: '.item', limit: 1000, maxBytes: 65536 }) as any
        expect(most.elements).toHaveLength(50)
        expect(most).toMatchObject({ omitted: 10, truncated: false })
    })

    it('drops whole elements from the end to stay within maxBytes counted as UTF-8', async () => {
        const { inspector } = setup()
        fill(10, '가'.repeat(250))
        const root = document.documentElement
        const whole = await inspector.inspectElements(root, { select: '.item', maxBytes: 65536 }) as any
        expect(whole.elements.map((element: any) => [element.text, element.textLength]))
            .toEqual(whole.elements.map(() => ['가'.repeat(200), 252]))
        // Room for four elements and half of the fifth.
        const maxBytes = bytes({ ...whole, elements: whole.elements.slice(0, 4), omitted: 6, truncated: true })
            + Math.floor(bytes(whole.elements[4]) / 2)
        const answer = await inspector.inspectElements(root, { select: '.item', maxBytes }) as any
        expect(bytes(answer)).toBeLessThanOrEqual(maxBytes)
        expect(answer).toEqual({ ...whole, elements: whole.elements.slice(0, 4), omitted: 6, truncated: true })
    })

    it('resolves refs it issued while the element stays inside the target and marks every other ref stale', async () => {
        const { inspector } = setup()
        const list = fill(3)
        const outside = document.createElement('p')
        outside.className = 'outside'
        document.body.append(outside)
        const frozen = document.createElement('p')
        frozen.className = 'item'
        frozen.setAttribute('freezed', 'true')
        list.append(frozen)
        const root = document.documentElement
        const first = await inspector.inspectElements(root, { select: '.item, .outside' }) as any
        expect(first.elements).toHaveLength(4)
        const [kept, removed, , outsideRef] = first.elements.map((element: any) => element.ref)
        list.children[1].remove()
        const other = setup().inspector
        const foreign = (await other.inspectElements(root, { select: '.item' }) as any).elements[0].ref

        const answer = await inspector.inspectElements(list, { refs: [kept, removed, outsideRef, 'unknown', foreign] }) as any
        expect(answer.elements).toEqual([
            expect.objectContaining({ ref: kept, text: 'row 0' }),
            { ref: removed, stale: true },
            { ref: outsideRef, stale: true },
            { ref: 'unknown', stale: true },
            { ref: foreign, stale: true },
        ])
        expect((await inspector.inspectElements(root, { refs: [outsideRef] }) as any).elements[0]).toMatchObject({ ref: outsideRef, tag: 'p' })
    })
})
