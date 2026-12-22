import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, settled as domSettled, tick, unmount } from 'svelte'
import { DBState } from 'src/ts/stores.svelte'
import { RISU_PROMPT_DRAG_TYPE } from 'src/ts/dragTypes'
import { stubDragEvent, touch } from 'src/ts/gui/htmlTouchDrag.testSupport'
import { changeLanguage, language } from 'src/lang'
import { modalNavigation } from 'src/ts/ui/modalNavigation'
import { tokenizePreset } from 'src/ts/process/prompt'
import { matchLine } from 'src/ts/process/promptSearch'
import PromptSettings from './PromptSettings.svelte'

const mocks = vi.hoisted(() => ({
    confirm: vi.fn(async (_message: string) => true),
    toggleEditor: { props: {} as { value?: unknown, onChange?: (value: string) => void } },
    // Each token count takes the next of these, if any, and waits on it.
    tokenHolds: [] as Promise<void>[],
}))

vi.mock('src/ts/stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    const DBState = $state({ db: {} })
    return { DBState, alertStore: writable({ type: 'none', msg: '' }) }
})
// Counts the characters of the fields tokenizePreset counts, reading each block after an await as it does.
vi.mock('src/ts/process/prompt', () => ({
    tokenizePreset: vi.fn(async (prompts: { type: string, text?: string, innerFormat?: string }[]) => {
        const hold = mocks.tokenHolds.shift()
        let total = 0
        for (const prompt of prompts) {
            const counted = prompt.type === 'plain' || prompt.type === 'jailbreak' ? prompt.text
                : ['persona', 'description', 'lorebook', 'postEverything', 'authornote', 'memory'].includes(prompt.type) ? prompt.innerFormat : undefined
            total += counted?.length ?? 0
            await hold
        }
        return total
    }),
}))
// Records the match lines built, which the search builds only for the lines it shows.
vi.mock('src/ts/process/promptSearch', async (importOriginal) => {
    const actual = await importOriginal<typeof import('src/ts/process/promptSearch')>()
    return { ...actual, matchLine: vi.fn(actual.matchLine) }
})
vi.mock('src/ts/alert', () => ({ alertConfirm: mocks.confirm }))
vi.mock('src/lib/Others/Help.svelte', () => ({ default: () => {} }))
vi.mock('src/lib/UI/GUI/TextAreaInput.svelte', () => ({ default: () => {} }))
vi.mock('src/lib/UI/ModelList.svelte', () => ({ default: () => {} }))
vi.mock('./Model/AuxModelSelectors.svelte', () => ({ default: () => {} }))
// The editor itself is covered by ToggleDefinitionEditor.svelte.test.ts; here it exposes what it receives.
vi.mock('src/lib/UI/ToggleDefinitionEditor.svelte', () => ({
    default: (_anchor: unknown, props: typeof mocks.toggleEditor.props) => { mocks.toggleEditor.props = props },
}))

let instance: ReturnType<typeof mount>
function header(name: string) {
    return [...document.querySelectorAll<HTMLElement>('[draggable="true"]')]
        .find(element => element.querySelector('button[aria-expanded] span span')?.textContent === name)!
}
const toggle = (name: string) => header(name).querySelector<HTMLButtonElement>('button[aria-expanded]')!
function transfer() {
    const data = new Map<string, string>()
    return { get types() { return [...data.keys()] }, setData: (key: string, value: string) => data.set(key, value),
        getData: (key: string) => data.get(key) ?? '', setDragImage: vi.fn() }
}
async function dragEvent(element: Element, type: string, dataTransfer: ReturnType<typeof transfer>, clientY = 0) {
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.assign(event, { dataTransfer, clientY })
    element.dispatchEvent(event)
    await domSettled()
    return event
}
beforeEach(async () => {
    DBState.db = { promptTemplate: ['First', 'Second', 'Last'].map(name => ({
        name, type: 'plain', text: '', role: 'system', type2: 'normal',
    })), promptSettings: {} } as any
    instance = mount(PromptSettings, { target: document.body })
    await domSettled()
})
afterEach(async () => {
    await unmount(instance)
    document.body.replaceChildren()
})

it('updates template warnings in place when the language changes, keeping the unmatched chat ranges', async () => {
    DBState.db.promptTemplate.push({ type: 'chat', rangeStart: 2, rangeEnd: 5 })
    await domSettled()
    const english = language.editorOptions.missingEntry.replace('{0}', language.mainPrompt)
    expect(document.body.textContent).toContain(english)
    try {
        await changeLanguage('ko')
        await domSettled()
        expect(document.body.textContent).not.toContain(english)
        expect(document.body.textContent).toContain(language.editorOptions.missingEntry.replace('{0}', language.mainPrompt))
        expect(document.body.textContent).toContain(language.editorOptions.missingChatEnd.replace('{0}', language.untilChatEnd))
        expect(document.body.textContent).toContain(language.editorOptions.unmatchedRanges.replace('{0}', '2, 5'))
    } finally {
        await changeLanguage('en')
    }
})

describe('prompt drag ordering', () => {
    it('keeps the same prompt open when another operation inserts an earlier item', async () => {
        toggle('Second').click()
        await domSettled()
        const input = header('Second').parentElement!.querySelector('input')!
        DBState.db.promptTemplate.unshift({ type: 'plain', name: 'Inserted', text: '', role: 'system', type2: 'normal' })
        await domSettled()
        expect(header('Second').parentElement!.querySelector('input')).toBe(input)
        expect(header('First').parentElement!.querySelector('input')).toBeNull()
    })
    it('drops before the gap being hovered, independent of the previous card hover', async () => {
        const data = transfer()
        await dragEvent(header('Last'), 'dragstart', data)
        const gap = header('First').parentElement!.previousElementSibling!
        // Drag implementations that follow the HTML specification drop only where dragenter was cancelled.
        expect((await dragEvent(gap, 'dragenter', data)).defaultPrevented).toBe(true)
        expect((await dragEvent(header('Second').parentElement!, 'dragenter', data)).defaultPrevented).toBe(true)
        await dragEvent(gap, 'dragover', data)
        await dragEvent(gap, 'drop', data)
        expect(DBState.db.promptTemplate.map(item => item.name)).toEqual(['Last', 'First', 'Second'])
    })
    it('moves a held header by touch to the gap it is dropped on', async () => {
        const gap = header('First').parentElement!.previousElementSibling!
        const grip = header('Last').querySelector('span')!
        vi.useFakeTimers()
        stubDragEvent()
        vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
        vi.spyOn(document, 'elementFromPoint').mockReturnValue(gap)
        try {
            touch(grip, 'touchstart', 30, 200)
            vi.advanceTimersByTime(450)
            touch(grip, 'touchmove', 30, 20)
            touch(grip, 'touchend', 30, 20)
            await domSettled()
            expect(DBState.db.promptTemplate.map(item => item.name)).toEqual(['Last', 'First', 'Second'])
        } finally {
            vi.runOnlyPendingTimers()
            vi.useRealTimers()
            vi.unstubAllGlobals()
            vi.restoreAllMocks()
        }
    })
    it('keeps the source and open editors stable during hover, drop, and subsequent editing', async () => {
        const first = header('First')
        toggle('First').click()
        await domSettled()
        const input = first.parentElement!.querySelector('input')!
        const data = transfer()
        await dragEvent(first, 'dragstart', data)
        await dragEvent(header('Last').parentElement!, 'dragover', data, 20)
        expect(header('First')).toBe(first)
        expect(first.parentElement!.querySelector('input')).toBe(input)
        expect(DBState.db.promptTemplate.map(item => item.name)).toEqual(['First', 'Second', 'Last'])
        await dragEvent(header('Last').parentElement!, 'drop', data, 20)
        expect(DBState.db.promptTemplate.map(item => item.name)).toEqual(['Second', 'Last', 'First'])
        expect(header('First')).toBe(first)
        expect(first.parentElement!.querySelector('input')).toBe(input)
        input.value = 'Edited'
        input.dispatchEvent(new Event('input', { bubbles: true }))
        // The input binding reads its value again one tick after the event.
        await tick()
        expect(DBState.db.promptTemplate.map(item => item.name)).toEqual(['Second', 'Last', 'Edited'])
    })
    it('ignores unrelated drags and resets a cancelled prompt drag', async () => {
        const data = transfer()
        data.setData('text/plain', 'unrelated')
        expect((await dragEvent(header('First').parentElement!, 'dragenter', data)).defaultPrevented).toBe(false)
        await dragEvent(header('First').parentElement!, 'drop', data)
        expect(data.types).not.toContain(RISU_PROMPT_DRAG_TYPE)
        await dragEvent(header('Last'), 'dragstart', data)
        await dragEvent(header('First').parentElement!, 'dragover', data)
        await dragEvent(header('Last'), 'dragend', data)
        expect(DBState.db.promptTemplate.map(item => item.name)).toEqual(['First', 'Second', 'Last'])
        expect(document.querySelector('.opacity-50')).toBeNull()
    })
    it('does not reuse a previous target when the prompt is dropped back on itself', async () => {
        const data = transfer()
        await dragEvent(header('First'), 'dragstart', data)
        await dragEvent(header('Last').parentElement!, 'dragover', data, 20)
        await dragEvent(header('First').parentElement!, 'dragover', data, 20)
        await dragEvent(header('First').parentElement!, 'drop', data, 20)
        expect(DBState.db.promptTemplate.map(item => item.name)).toEqual(['First', 'Second', 'Last'])
    })
})

describe('prompt list', () => {
    const names = () => DBState.db.promptTemplate.map(item => item.name)
    const buttonWithText = (text: string) => [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === text)!
    const menuItems = () => [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)

    it('asks before removing a block, naming it or its type when it has no name', async () => {
        DBState.db.promptTemplate[1].name = ''
        await domSettled()
        mocks.confirm.mockResolvedValueOnce(false)
        header(language.formating.plain).querySelector<HTMLButtonElement>(`button[aria-label="${language.remove}"]`)!.click()
        await vi.waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith(language.removeConfirm + language.formating.plain))
        await domSettled()
        expect(names()).toEqual(['First', '', 'Last'])
        header('Last').querySelector<HTMLButtonElement>(`button[aria-label="${language.remove}"]`)!.click()
        await vi.waitFor(() => expect(names()).toEqual(['First', '']))
        expect(mocks.confirm).toHaveBeenLastCalledWith(language.removeConfirm + 'Last')
    })

    it('keeps the text and role when switching among plain, jailbreak and chain of thought', async () => {
        DBState.db.promptSettings.customChainOfThought = true
        Object.assign(DBState.db.promptTemplate[0], { text: 'Synthetic text', role: 'user' })
        toggle('First').click()
        await domSettled()
        const select = (title = 'First') => header(title).parentElement!.querySelector('select')!
        const choose = async (type: string, title?: string) => {
            select(title).value = type
            select(title).dispatchEvent(new Event('change', { bubbles: true }))
            await domSettled()
        }
        for (const type of ['jailbreak', 'cot', 'plain']) {
            await choose(type)
            expect(DBState.db.promptTemplate[0]).toMatchObject({ type, text: 'Synthetic text', role: 'user' })
        }
        await choose('chat')
        await choose('jailbreak')
        expect(DBState.db.promptTemplate[0]).toMatchObject({ type: 'jailbreak', text: '', role: 'system' })

        // A block added as a type without text starts with none when it becomes a type with text.
        DBState.db.promptTemplate[1] = { name: 'Second', type: 'chat', rangeStart: -1000, rangeEnd: 'end' }
        await domSettled()
        toggle('Second').click()
        await domSettled()
        await choose('chatML', 'Second')
        expect(DBState.db.promptTemplate[1]).toMatchObject({ type: 'chatML', text: '' })
    })

    it('counts the blocks and expands or collapses all of them', async () => {
        const expanded = () => [...document.querySelectorAll('button[aria-expanded]')]
            .filter(button => !button.hasAttribute('aria-haspopup'))
            .map(button => button.getAttribute('aria-expanded'))
        expect(document.body.textContent).toContain(language.risuNest.promptList.count.replace('{0}', '3'))
        toggle('Second').click()
        await domSettled()
        buttonWithText(language.expandAll).click()
        await domSettled()
        expect(expanded()).toEqual(['true', 'true', 'true'])
        buttonWithText(language.collapseAll).click()
        await domSettled()
        expect(expanded()).toEqual(['false', 'false', 'false'])
    })

    it('adds a block of the chosen type, offering chain of thought only when it is enabled', async () => {
        const add = () => document.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
        add().click()
        await domSettled()
        expect(menuItems()).toContain(language.Chat)
        expect(menuItems()).not.toContain(language.cot)
        DBState.db.promptSettings.customChainOfThought = true
        await domSettled()
        expect(menuItems()).toContain(language.cot)
        buttonWithText(language.Chat).click()
        await domSettled()
        expect(DBState.db.promptTemplate.at(-1)).toEqual({ type: 'chat', rangeStart: -1000, rangeEnd: 'end' })
        expect(menuItems()).toEqual([])

        // Escape closes only the menu, not the settings window layer it opened in.
        const settingsLayer = document.createElement('div')
        document.body.append(settingsLayer)
        const closeSettings = vi.fn()
        const layer = modalNavigation(settingsLayer, { close: closeSettings })
        add().click()
        await domSettled()
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        await domSettled()
        layer.destroy()
        expect(menuItems()).toEqual([])
        expect(closeSettings).not.toHaveBeenCalled()
    })

    it('shows the role only for blocks that choose one, and the type before the text of a named block', async () => {
        DBState.db.promptTemplate = [
            { name: 'Main', type: 'plain', text: 'Line one\nline two', role: 'user', type2: 'normal' },
            { type: 'lorebook' },
            { type: 'description', innerFormat: '[Info] {{slot}}' },
        ] as typeof DBState.db.promptTemplate
        await domSettled()
        const summary = (title: string) => [...toggle(title).querySelectorAll('span')].map(span => span.textContent)
        expect(summary('Main')).toEqual([`Main${language.user}`, 'Main', language.user, `${language.formating.plain} · Line one line two`])
        expect(summary(language.formating.lorebook)).toEqual([language.formating.lorebook, language.formating.lorebook])
        expect(summary(language.formating.description)).toEqual([
            `${language.formating.description}${language.systemPrompt}`, language.formating.description, language.systemPrompt, '[Info] {{slot}}',
        ])
    })
})

describe('prompt search', () => {
    const text = language.risuNest.promptSearch
    const bar = () => document.querySelector<HTMLElement>('[role="search"]')
    const searchInput = () => bar()!.querySelector<HTMLInputElement>(`input[aria-label="${language.search}"]`)!
    const barButton = (label: string) => [...bar()!.querySelectorAll('button')]
        .find(button => button.getAttribute('aria-label') === label || button.textContent?.trim() === label)!
    const toolbarSearch = () => document.querySelector<HTMLButtonElement>('button[aria-pressed]')!
    const toggles = () => [...document.querySelectorAll<HTMLButtonElement>('button[aria-expanded]:not([aria-haspopup])')]
        .filter(button => !bar()?.contains(button))
    const listed = () => toggles().map(button => button.querySelector('span span')?.textContent)
    const card = (title: string) => toggles().find(button => button.querySelector('span span')?.textContent === title)!.parentElement!.parentElement!
    const lines = (title: string) => [...card(title).querySelectorAll<HTMLButtonElement>('[data-prompt-search-line]')]
    // Each line shows the field's label, then the text of the line.
    const lineTexts = (title: string) => lines(title).map(line => [...line.children].map(part => part.textContent))
    const marks = (title: string) => [...card(title).querySelectorAll('mark')].map(mark => mark.textContent)
    // Whether each line shows the ellipsis that says the text before its match was cut.
    const cuts = (title: string) => lines(title).map(line => !line.querySelector<HTMLElement>('[aria-hidden="true"]')!.hidden)
    const replaceInput = () => bar()!.querySelector<HTMLInputElement>(`input[aria-label="${text.replaceWith}"]`)!
    const more = (title: string) => [...card(title).querySelectorAll('button')].find(button => button.textContent?.startsWith(text.showMore.split('{0}')[0]))!
    const tokenCounts = () => [language.fixedTokens, language.exactTokens].map(label =>
        Number([...document.querySelectorAll('span')].find(span => span.textContent?.endsWith(` ${label}`))!.textContent!.split(' ')[0]))
    const noMatches = `${text.matchCount.replace('{0}', '0')} · ${language.risuNest.promptList.count.replace('{0}', '0')}`
    const authorNote = language.formating.authorNote
    async function type(input: HTMLInputElement, value: string) {
        input.value = value
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await tick()
    }
    async function openSearch() {
        toolbarSearch().click()
        await tick()
    }

    beforeEach(async () => {
        mocks.tokenHolds = []
        DBState.db.promptTemplate = [
            { name: 'Intro', type: 'plain', type2: 'normal', role: 'system', text: 'Talk to {{user}} kindly.\nNever speak for {{user}}.' },
            { name: 'Lore', type: 'lorebook', text: 'leftover {{user}}' },
            { name: '{{user}} rules', type: 'jailbreak', type2: 'normal', role: 'user', text: 'Stay in character.' },
            { type: 'authornote', innerFormat: '[{{user}} note] {{slot}}', defaultText: 'none' },
        ] as typeof DBState.db.promptTemplate
        await tick()
    })

    it('lists only matching blocks, with their matched lines and no reordering or adding', async () => {
        await openSearch()
        expect(document.activeElement).toBe(searchInput())
        await type(searchInput(), '{{user}}')
        await vi.waitFor(() => expect(listed()).toEqual(['Intro', '{{user}} rules', authorNote]))
        expect(bar()!.textContent).toContain(`${text.matchCount.replace('{0}', '4')} · ${language.risuNest.promptList.count.replace('{0}', '3')}`)
        expect(lineTexts('Intro')).toEqual([
            [language.prompt, 'Talk to {{user}} kindly.'], [language.prompt, 'Never speak for {{user}}.'],
        ])
        expect(marks('Intro')).toEqual(['{{user}}', '{{user}}'])
        expect(cuts('Intro')).toEqual([false, false])
        expect(lineTexts(authorNote)).toEqual([[language.innerFormat, '[{{user}} note] {{slot}}']])
        expect(document.querySelector('[draggable="true"], [role="doc-pagebreak"], button[aria-haspopup="menu"]')).toBeNull()
        expect(document.querySelector(`button[aria-label="${language.movePresetUp}"]`)).toBeNull()
        expect(document.querySelectorAll(`button[aria-label="${language.remove}"]`)).toHaveLength(3)

        // Enter moves to the first match line.
        searchInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        await vi.waitFor(() => expect(document.activeElement).toBe(lines('Intro')[0]))

        // A block lists its first three matches and shows the rest on request.
        await type(searchInput(), 'e')
        await vi.waitFor(() => expect(lines('Intro')).toHaveLength(3))
        const more = [...card('Intro').querySelectorAll('button')].find(button => button.textContent === text.showMore.replace('{0}', '2'))!
        more.click()
        await tick()
        expect(lines('Intro')).toHaveLength(5)

        await type(searchInput(), 'nothing like this')
        await vi.waitFor(() => expect(listed()).toEqual([]))
        expect(document.body.textContent).toContain(text.noMatch)

        // An invalid pattern shows the whole list and offers no replacing.
        barButton(language.regex).click()
        await type(searchInput(), '({{user}}')
        await vi.waitFor(() => expect(bar()!.textContent).toContain(text.invalidRegex))
        expect(listed()).toEqual(['Intro', 'Lore', '{{user}} rules', authorNote])
        barButton(text.replace).click()
        await tick()
        expect(barButton(text.replaceAll).disabled).toBe(true)
    })

    it('replaces every match, lists what it wrote, and restores the text and the matches on undo', async () => {
        await openSearch()
        barButton(text.replace).click()
        await tick()
        await type(bar()!.querySelector<HTMLInputElement>(`input[aria-label="${text.replaceWith}"]`)!, '{{persona}}')
        await type(searchInput(), '{{USER}}')
        await vi.waitFor(() => expect(barButton(text.replaceAll).disabled).toBe(false))
        barButton(text.replaceAll).click()
        await tick()
        expect(DBState.db.promptTemplate).toMatchObject([
            { name: 'Intro', text: 'Talk to {{persona}} kindly.\nNever speak for {{persona}}.' },
            { name: 'Lore', text: 'leftover {{user}}' },
            { name: '{{persona}} rules', text: 'Stay in character.' },
            { innerFormat: '[{{persona}} note] {{slot}}', defaultText: 'none' },
        ])
        expect(bar()!.textContent).toContain(text.replaced.replace('{0}', '4'))
        expect(listed()).toEqual(['Intro', '{{persona}} rules', authorNote])
        expect(marks('Intro')).toEqual(['{{persona}}', '{{persona}}'])
        expect(lineTexts('{{persona}} rules')).toEqual([[language.name, '{{persona}} rules']])

        // A changed query ends that list for good, so the query typed again lists only what it matches.
        await type(searchInput(), 'Lore')
        await vi.waitFor(() => expect(listed()).toEqual(['Lore']))
        await type(searchInput(), '{{USER}}')
        await vi.waitFor(() => expect(bar()!.textContent)
            .toContain(`${text.matchCount.replace('{0}', '0')} · ${language.risuNest.promptList.count.replace('{0}', '0')}`))
        expect(listed()).toEqual([])
        expect(document.body.textContent).toContain(text.noMatch)
        expect(bar()!.textContent).toContain(text.replaced.replace('{0}', '4'))

        barButton(text.undo).click()
        await tick()
        expect(DBState.db.promptTemplate.map(item => [item.name, (item as { text?: string }).text])).toEqual([
            ['Intro', 'Talk to {{user}} kindly.\nNever speak for {{user}}.'], ['Lore', 'leftover {{user}}'],
            ['{{user}} rules', 'Stay in character.'], [undefined, undefined],
        ])
        expect((DBState.db.promptTemplate[3] as { innerFormat?: string }).innerFormat).toBe('[{{user}} note] {{slot}}')
        expect(listed()).toEqual(['Intro', '{{user}} rules', authorNote])
        expect(marks('Intro')).toEqual(['{{user}}', '{{user}}'])
        expect(bar()!.textContent).not.toContain(text.undo)

        // The token counts follow a replace that changes only a later block, and its undo.
        const counted = 'Talk to {{user}} kindly.\nNever speak for {{user}}.'.length + 'Stay in character.'.length + '[{{user}} note] {{slot}}'.length
        await vi.waitFor(() => expect(tokenCounts()).toEqual([counted, counted]))
        await type(replaceInput(), 'remark')
        await type(searchInput(), 'note')
        await vi.waitFor(() => expect(listed()).toEqual([authorNote]))
        barButton(text.replaceAll).click()
        await vi.waitFor(() => expect(tokenCounts()).toEqual([counted + 2, counted + 2]))
        barButton(text.undo).click()
        await vi.waitFor(() => expect(tokenCounts()).toEqual([counted, counted]))

        // One count runs at a time: changes made while it runs lead to one more count, and the outdated count is not shown.
        const release: (() => void)[] = []
        mocks.tokenHolds = [0, 1, 2].map(() => new Promise<void>(resolve => { release.push(resolve) }))
        const runs = vi.mocked(tokenizePreset).mock.calls.length
        for (const value of ['x', 'xy', 'xyz']) {
            (DBState.db.promptTemplate[0] as { text: string }).text = value
            await tick()
        }
        expect(vi.mocked(tokenizePreset).mock.calls.length).toBe(runs + 1)
        release[0]()
        release[1]()
        await vi.waitFor(() => expect(vi.mocked(tokenizePreset).mock.calls.length).toBe(runs + 3))
        expect(tokenCounts()).toEqual([counted, counted])
        release[2]()
        const latest = counted - 'Talk to {{user}} kindly.\nNever speak for {{user}}.'.length + 3
        await vi.waitFor(() => expect(tokenCounts()).toEqual([latest, latest]))
        expect(vi.mocked(tokenizePreset).mock.calls.length).toBe(runs + 4)

        // Opening the page shows the first count it makes; a second count would wait on the hold that stays closed.
        await unmount(instance)
        const opening: (() => void)[] = []
        mocks.tokenHolds = [0, 1, 2].map(() => new Promise<void>(resolve => { opening.push(resolve) }))
        instance = mount(PromptSettings, { target: document.body })
        await tick()
        opening[0]()
        opening[1]()
        await vi.waitFor(() => expect(tokenCounts()).toEqual([latest, latest]))
        mocks.tokenHolds = []
    })

    it('replaces one match and keeps its block listed until the query changes', async () => {
        await openSearch()
        barButton(text.replace).click()
        await tick()
        await type(bar()!.querySelector<HTMLInputElement>(`input[aria-label="${text.replaceWith}"]`)!, 'Remain')
        await type(searchInput(), 'Stay')
        await vi.waitFor(() => expect(listed()).toEqual(['{{user}} rules']))
        const replace = [...card('{{user}} rules').querySelectorAll('button')].find(button => button.textContent === text.replace)!
        replace.click()
        await tick()
        expect((DBState.db.promptTemplate[2] as { text: string }).text).toBe('Remain in character.')
        expect(listed()).toEqual(['{{user}} rules'])
        expect(lines('{{user}} rules')).toEqual([])
        expect(bar()!.textContent).toContain(text.replaced.replace('{0}', '1'))
        await type(searchInput(), 'Stay ')
        await vi.waitFor(() => expect(listed()).toEqual([]))
        // The first query typed again lists only what it matches.
        await type(searchInput(), 'Remain')
        await vi.waitFor(() => expect(listed()).toEqual(['{{user}} rules']))
        await type(searchInput(), 'Stay')
        await vi.waitFor(() => expect(bar()!.textContent).toContain(noMatches))
        expect(listed()).toEqual([])
        expect(document.body.textContent).toContain(text.noMatch)
        // Undo is offered for the preset it was made in.
        expect(bar()!.textContent).toContain(text.undo)
        DBState.db.botPresetsId = 1
        await tick()
        expect(bar()!.textContent).not.toContain(text.undo)

        // Nor once none of the blocks it changed is in the list, which can be replaced while the preset stays.
        await type(bar()!.querySelector<HTMLInputElement>(`input[aria-label="${text.replaceWith}"]`)!, 'Keep')
        await type(searchInput(), 'Remain')
        await vi.waitFor(() => expect(listed()).toEqual(['{{user}} rules']))
        ;[...card('{{user}} rules').querySelectorAll('button')].find(button => button.textContent === text.replace)!.click()
        await tick()
        expect((DBState.db.promptTemplate[2] as { text: string }).text).toBe('Keep in character.')
        expect(bar()!.textContent).toContain(text.undo)
        DBState.db.promptTemplate = DBState.db.promptTemplate.map(item => ({ ...item }))
        await tick()
        expect(bar()!.textContent).not.toContain(text.undo)
    })

    it('keeps a block listed while it is edited, until it is closed', async () => {
        await openSearch()
        await type(searchInput(), 'rules')
        await vi.waitFor(() => expect(listed()).toEqual(['{{user}} rules']))
        lines('{{user}} rules')[0].click()
        await vi.waitFor(() => expect(card('{{user}} rules').contains(document.activeElement)).toBe(true))
        const name = document.activeElement as HTMLInputElement
        expect(name.value.slice(name.selectionStart!, name.selectionEnd!)).toBe('rules')
        await type(name, '{{user}} laws')
        expect(DBState.db.promptTemplate[2].name).toBe('{{user}} laws')
        expect(listed()).toEqual(['{{user}} laws'])
        toggles()[0].click()
        await tick()
        expect(listed()).toEqual([])
        // Once closed, opening it again some other way does not list it.
        ;[...document.querySelectorAll('button')].find(button => button.textContent?.trim() === language.expandAll)!.click()
        await tick()
        expect(listed()).toEqual([])

        // An open block kept under a query is not kept once the query changes, even to an empty one and back.
        await type(searchInput(), 'laws')
        await vi.waitFor(() => expect(listed()).toEqual(['{{user}} laws']))
        await type(searchInput(), '')
        await vi.waitFor(() => expect(listed()).toHaveLength(4))
        DBState.db.promptTemplate[2].name = '{{user}} rules'
        await type(searchInput(), 'laws')
        await vi.waitFor(() => expect(bar()!.textContent).toContain(noMatches))
        expect(listed()).toEqual([])
    })

    it('builds the line of a match only when it is shown, for the matches and for what replacing wrote', async () => {
        const built = (fieldValue: string) => new Set(vi.mocked(matchLine).mock.calls
            .filter(([value]) => value === fieldValue).map(([, range]) => range.start)).size
        const many = `${'y'.repeat(30)}${'x'.repeat(50)}`
        DBState.db.promptTemplate.push({ name: 'Many', type: 'plain', type2: 'normal', role: 'system', text: many })
        await openSearch()
        await type(searchInput(), 'x')
        await vi.waitFor(() => expect(lines('Many')).toHaveLength(3))
        expect(built(many)).toBe(3)
        // The 30 characters before each match are more than a line shows, so each line says its text was cut.
        expect(cuts('Many')).toEqual([true, true, true])
        expect(lineTexts('Many')[0]).toEqual([language.prompt, `${'y'.repeat(24)}x${'x'.repeat(49)}`])
        more('Many').click()
        await tick()
        expect(lines('Many')).toHaveLength(23)
        expect(built(many)).toBe(23)

        barButton(text.replace).click()
        await tick()
        await type(replaceInput(), 'z')
        barButton(text.replaceAll).click()
        await tick()
        const written = `${'y'.repeat(30)}${'z'.repeat(50)}`
        expect(lines('Many')).toHaveLength(3)
        expect(built(written)).toBe(3)
        more('Many').click()
        await tick()
        expect(built(written)).toBe(23)
    })

    it('closes the search before the settings window on back navigation', async () => {
        const settingsLayer = document.createElement('div')
        document.body.append(settingsLayer)
        const closeSettings = vi.fn()
        const layer = modalNavigation(settingsLayer, { close: closeSettings })
        try {
            await openSearch()
            await type(searchInput(), 'Intro')
            await vi.waitFor(() => expect(listed()).toEqual(['Intro']))
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
            await tick()
            expect(bar()).toBeNull()
            expect(listed()).toEqual(['Intro', 'Lore', '{{user}} rules', authorNote])
            await openSearch()
            expect(searchInput().value).toBe('')
            history.back()
            await vi.waitFor(() => expect(bar()).toBeNull())
            expect(closeSettings).not.toHaveBeenCalled()
        } finally {
            layer.destroy()
        }
    })

    it('opens the search with Ctrl+F or focuses and selects its text, and closes it with the last block', async () => {
        const press = (init: KeyboardEventInit) => {
            const event = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true, ...init })
            document.body.dispatchEvent(event)
            return event
        }
        // Another screen in front of the list keeps Ctrl+F.
        const screen = document.createElement('div')
        document.body.append(screen)
        const layer = modalNavigation(screen, { close: vi.fn() })
        expect(press({}).defaultPrevented).toBe(false)
        await tick()
        expect(bar()).toBeNull()
        layer.destroy()
        await new Promise(resolve => setTimeout(resolve, 0))
        // Ctrl+Alt+F stays with the chat shortcut that uses it.
        expect(press({ altKey: true }).defaultPrevented).toBe(false)
        await tick()
        expect(bar()).toBeNull()
        expect(press({}).defaultPrevented).toBe(true)
        await vi.waitFor(() => expect(document.activeElement).toBe(searchInput()))
        await type(searchInput(), 'Intro')
        searchInput().blur()
        press({})
        await vi.waitFor(() => expect(document.activeElement).toBe(searchInput()))
        expect([searchInput().selectionStart, searchInput().selectionEnd]).toEqual([0, 5])

        // The bar sits under the list's toolbar, which goes with the last block, so the search closes and Ctrl+F is left alone.
        const removes = () => document.querySelectorAll<HTMLButtonElement>(`button[aria-label="${language.remove}"]`)
        await type(searchInput(), '')
        await vi.waitFor(() => expect(removes()).toHaveLength(4))
        for (const remove of removes()) remove.click()
        await vi.waitFor(() => expect(DBState.db.promptTemplate).toEqual([]))
        await tick()
        expect(bar()).toBeNull()
        expect(press({}).defaultPrevented).toBe(false)
        await tick()
        expect(bar()).toBeNull()
    })
})

describe('custom toggles', () => {
    it('edits the preset custom toggles through the toggle editor', async () => {
        DBState.db.customPromptTemplateToggle = 'a=A'
        const settingsTab = [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === language.settings)!
        settingsTab.click()
        await domSettled()
        expect(mocks.toggleEditor.props.value).toBe('a=A')
        mocks.toggleEditor.props.onChange!('b=B\n=G=group')
        expect(DBState.db.customPromptTemplateToggle).toBe('b=B\n=G=group')
    })
    it('offers no toggle editor in the inline settings', async () => {
        DBState.db.customPromptTemplateToggle = 'a=A'
        await unmount(instance)
        mocks.toggleEditor.props = {}
        instance = mount(PromptSettings, { target: document.body, props: { mode: 'inline', subMenu: 1 } })
        await tick()
        expect(document.querySelector(`input[alt="${language.formatMessageWithName}"]`)).not.toBeNull()
        expect(mocks.toggleEditor.props).toEqual({})
    })
})

describe('prompt options', () => {
    /** The label span of an option, matched on its whole text. */
    const label = (text: string) => [...document.querySelectorAll('span')].find(span => span.textContent?.trim() === text)
    const checkbox = (name: string) => document.querySelector<HTMLInputElement>(`input[alt="${name}"]`)!
    /** Which way the mark after an option's label points, or undefined when the option has none. */
    const mark = (name: string) => checkbox(name).closest('label')!.querySelector('svg[class*="lucide-chevron-"]')
        ?.getAttribute('class')?.match(/lucide-chevron-(right|down)/)?.[1]
    async function click(name: string) {
        checkbox(name).click()
        await tick()
    }
    async function showInline(values: Record<string, unknown>) {
        Object.assign(DBState.db, values)
        await unmount(instance)
        instance = mount(PromptSettings, { target: document.body, props: { mode: 'inline', subMenu: 1 } })
        await tick()
    }

    it('offers the named message role and format only while names are included, keeping their values', async () => {
        await showInline({ namedMessageRole: 'assistant', messageNameTemplate: 'Synthetic {{slot}}' })
        expect(label(language.namedMessageRole)).toBeUndefined()
        expect(label(language.messageNameFormat)).toBeUndefined()
        expect(mark(language.formatMessageWithName)).toBe('right')
        await click(language.formatMessageWithName)
        expect(label(language.messageNameFormat)).toBeDefined()
        expect((label(language.namedMessageRole)!.nextElementSibling as HTMLSelectElement).value).toBe('assistant')
        expect(mark(language.formatMessageWithName)).toBe('down')
        await click(language.formatMessageWithName)
        expect(label(language.namedMessageRole)).toBeUndefined()
        expect(label(language.messageNameFormat)).toBeUndefined()
        expect(mark(language.formatMessageWithName)).toBe('right')
        await click(language.formatMessageWithName)
        expect((label(language.namedMessageRole)!.nextElementSibling as HTMLSelectElement).value).toBe('assistant')
        expect(DBState.db).toMatchObject({ namedMessageRole: 'assistant', messageNameTemplate: 'Synthetic {{slot}}' })
    })

    it('offers the JSON schema and extraction only while the schema is enabled, and strict schema at all times', async () => {
        await showInline({ jsonSchema: 'Synthetic schema', extractJson: 'answer', strictJsonSchema: true })
        expect(label(language.jsonSchema)).toBeUndefined()
        expect(label(language.extractJson)).toBeUndefined()
        expect(checkbox(language.strictJsonSchema).checked).toBe(true)
        expect(mark(language.enableJsonSchema)).toBe('right')
        expect(mark(language.strictJsonSchema)).toBeUndefined()
        await click(language.enableJsonSchema)
        expect(label(language.jsonSchema)).toBeDefined()
        expect(mark(language.enableJsonSchema)).toBe('down')
        expect((label(language.extractJson)!.nextElementSibling as HTMLInputElement).value).toBe('answer')
        await click(language.enableJsonSchema)
        expect(label(language.jsonSchema)).toBeUndefined()
        expect(label(language.extractJson)).toBeUndefined()
        await click(language.enableJsonSchema)
        expect((label(language.extractJson)!.nextElementSibling as HTMLInputElement).value).toBe('answer')
        expect(DBState.db).toMatchObject({ jsonSchema: 'Synthetic schema', extractJson: 'answer', strictJsonSchema: true })
    })
})
