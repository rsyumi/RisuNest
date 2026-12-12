import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

const script = readFileSync('src-tauri/src/ios_viewport.js', 'utf8')

it('keeps the app viewport and applies focus zoom limits when the parser reaches it', async () => {
    const viewport = document.createElement('meta')
    viewport.name = 'viewport'
    viewport.content = 'width=device-width, initial-scale=1.0'
    runInNewContext(script, { window, document, MutationObserver })
    document.head.append(viewport)
    try {
        await vi.waitFor(() => expect(viewport.content.split(/,\s*/)).toEqual([
            'width=device-width', 'initial-scale=1.0', 'maximum-scale=1', 'user-scalable=no',
        ]))
    } finally {
        viewport.remove()
    }
})

it('only replaces scale limits on the main document', () => {
    const viewport = document.createElement('meta')
    viewport.name = 'viewport'
    viewport.content = 'maximum-scale=5, viewport-fit=cover, user-scalable=yes'
    document.head.append(viewport)
    try {
        runInNewContext(script, { window: { top: window }, document, MutationObserver })
        expect(viewport.content).toBe('maximum-scale=5, viewport-fit=cover, user-scalable=yes')
        runInNewContext(script, { window, document, MutationObserver })
        expect(viewport.content).toBe('viewport-fit=cover, maximum-scale=1, user-scalable=no')
    } finally {
        viewport.remove()
    }
})
