import { afterEach, expect, it, vi } from 'vitest'
import { flushSync, mount, unmount } from 'svelte'
import { writable } from 'svelte/store'
import { language } from 'src/lang'
import { DBState } from 'src/ts/stores.svelte'
import OnboardingEditor from './OnboardingEditor.svelte'

vi.mock('src/ts/stores.svelte', () => {
    const DBState = $state({ db: {} })
    return { DBState, selectedCharID: writable(0), textAreaSize: writable(0), textAreaTextSize: writable(0), disableHighlight: writable(true) }
})
vi.mock('src/ts/alert', () => ({ alertMd: vi.fn() }))
vi.mock('src/ts/gui/highlight', () => ({ highlighter: () => {}, getNewHighlightId: () => 1, removeHighlight: () => {}, AllCBS: [] }))
vi.mock('src/ts/parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule())
vi.mock('../Others/OnboardingModal.svelte', () => ({ default: () => {} }))

let instance: ReturnType<typeof mount> | undefined
afterEach(async () => {
    if (instance) await unmount(instance)
    instance = undefined
    document.body.replaceChildren()
})

it('edits the custom layout and the floating button HTML of a card that has neither', () => {
    DBState.db.characters = [{ onboarding: { enabled: true, mode: 'form', questions: [], html: '' } }] as any
    instance = mount(OnboardingEditor, { target: document.body })
    flushSync()
    const onboarding = DBState.db.characters[0].onboarding
    const label = (text: string) => [...document.querySelectorAll('label, span')].find(element => element.textContent?.trim() === text)
    const check = (text: string) => label(text)!.closest('label')!.querySelector('input')!
    expect(label(language.onboardingFullCustomHTML)).toBeUndefined()
    expect(label(language.onboardingFloatingButtonHTML)).toBeUndefined()

    onboarding.mode = 'html'
    check(language.onboardingFloatingButton).click()
    flushSync()
    check(language.onboardingFullCustomHTML).click()
    const area = label(language.onboardingFloatingButtonHTML)!.nextElementSibling!.querySelector('textarea')!
    area.value = '<b>Start</b>'
    area.dispatchEvent(new Event('input', { bubbles: true }))
    area.dispatchEvent(new Event('change', { bubbles: true }))
    flushSync()
    expect(onboarding).toMatchObject({ mode: 'html', floatingButton: true, fullCustomHTML: true, floatingButtonHTML: '<b>Start</b>' })
})
