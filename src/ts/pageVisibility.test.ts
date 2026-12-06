// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isPageHidden, PAGE_HIDDEN_EVENT, subscribePageVisibility } from './pageVisibility'

let documentState: DocumentVisibilityState = 'visible'
const shell = (hidden: boolean) => window.dispatchEvent(new CustomEvent(PAGE_HIDDEN_EVENT, { detail: { hidden } }))
const documentTurns = (state: DocumentVisibilityState) => {
    documentState = state
    document.dispatchEvent(new Event('visibilitychange'))
}

describe('page visibility', () => {
    beforeEach(() => {
        documentState = 'visible'
        vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => documentState)
    })
    afterEach(() => {
        shell(false)
        vi.restoreAllMocks()
    })

    it('follows the document and passes on each of its changes while the app shell marks nothing', () => {
        const heard: boolean[] = []
        const stop = subscribePageVisibility(() => heard.push(isPageHidden()))
        expect(isPageHidden()).toBe(false)
        documentTurns('hidden')
        documentTurns('visible')
        documentTurns('visible')
        shell(false)
        expect(heard).toEqual([true, false, false])

        stop()
        documentTurns('hidden')
        expect(heard).toEqual([true, false, false])
    })

    it('counts a page the app shell keeps visible only for the option as hidden, heard once per change', () => {
        const heard: boolean[] = []
        const stop = subscribePageVisibility(() => heard.push(isPageHidden()))
        shell(true)
        shell(true)
        expect(isPageHidden()).toBe(true)
        expect(heard).toEqual([true])

        // The page stays hidden through document changes until the shell lets go.
        documentTurns('hidden')
        documentTurns('visible')
        expect(heard).toEqual([true])
        shell(false)
        expect(isPageHidden()).toBe(false)
        expect(heard).toEqual([true, false])

        // A mark over a document that is already hidden changes nothing.
        documentTurns('hidden')
        shell(true)
        shell(false)
        expect(heard).toEqual([true, false, true])

        stop()
        documentTurns('visible')
        shell(true)
        expect(isPageHidden()).toBe(true)
        expect(heard).toEqual([true, false, true])
    })
})
