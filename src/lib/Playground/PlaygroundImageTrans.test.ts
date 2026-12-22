// @vitest-environment happy-dom

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { flushSync, mount, unmount } from 'svelte'

const mocks = vi.hoisted(() => ({ selectSingleFile: vi.fn(), requestChatData: vi.fn(), alertError: vi.fn() }))
vi.mock('src/ts/util', () => ({
    selectSingleFile: mocks.selectSingleFile, jsonOutputTrimmer: (data: string) => data.trim(),
}) satisfies Partial<typeof import('src/ts/util')>)
vi.mock('src/ts/process/request/request', () => ({ requestChatData: mocks.requestChatData }))
vi.mock('src/ts/alert', () => ({ alertError: mocks.alertError }))
vi.mock('../UI/GUI/TextAreaInput.svelte', async () => ({ default: (await import('../UI/GUI/TextInput.svelte')).default }))

import { language } from 'src/lang'
import { deferred } from 'src/ts/storage/saveCoordinator.testSupport'
import PlaygroundImageTrans from './PlaygroundImageTrans.svelte'

let mounted: ReturnType<typeof mount>
let urls = 0
let decodes: Map<string, ReturnType<typeof deferred<void>>>
const drawn = new WeakMap<HTMLCanvasElement, string>()
const messages = language.risuNest.imageTranslation

const button = (label: string) => [...document.querySelectorAll('button')].find(item => item.textContent!.trim() === label)!
const canvas = () => document.querySelector('canvas')!
// The language, prompt and font come before the JSON, which only shows once there is some.
const output = () => document.querySelectorAll<HTMLInputElement>('input:not([type=number])')[3]?.value
const sentImages = () => mocks.requestChatData.mock.calls.map(([request]) => request.formated[0].multimodals[0].base64)
const reply = (translation: string) => ({ type: 'success', result: JSON.stringify({ content: 'Tide', translation }) })

function setMode(mode: 'auto' | 'manual') {
    const select = document.querySelector('select')!
    // Happy DOM only implements :checked for inputs, while Svelte also queries options.
    vi.spyOn(select, 'querySelector').mockImplementation(() => [...select.options].find(option => option.value === mode)!)
    select.dispatchEvent(new Event('change', { bubbles: true }))
    flushSync()
}

function pick(name: string) {
    mocks.selectSingleFile.mockResolvedValueOnce({ name, data: new TextEncoder().encode(name) })
    button(language.image).click()
}

async function show(name: string) {
    pick(name)
    await vi.waitFor(() => expect(drawn.get(canvas())).toBe(name))
}

function selectArea() {
    for (const [type, at] of [['pointerdown', 10], ['pointermove', 60], ['pointerup', 60]] as const) {
        canvas().dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX: at, clientY: at, bubbles: true }))
    }
}

beforeEach(() => {
    decodes = new Map()
    vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
        const url = 'blob:' + ++urls
        void (blob as Blob).text().then(name => names.set(url, name))
        return url
    })
    vi.spyOn(URL, 'revokeObjectURL')
    const names = new Map<string, string>()
    vi.spyOn(HTMLImageElement.prototype, 'width', 'get').mockReturnValue(100)
    vi.spyOn(HTMLImageElement.prototype, 'height', 'get').mockReturnValue(100)
    HTMLImageElement.prototype.decode = async function () {
        const url = this.src
        await vi.waitFor(() => expect(names.has(url)).toBe(true))
        const name = names.get(url)!
        this.alt = name
        await decodes.get(name)?.promise
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
        return {
            clearRect: () => {}, fillRect: () => {}, fillText: () => {}, measureText: () => ({ width: 1 }),
            drawImage: (image: HTMLImageElement) => { drawn.set(this, image.alt) },
        } as never
    })
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
        return 'data:image/png;base64,' + (drawn.get(this) ?? 'blank')
    })
    HTMLCanvasElement.prototype.setPointerCapture = () => {}
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const size = (value: string) => Number.parseFloat(value) || 0
        return this instanceof HTMLCanvasElement ? new DOMRect(0, 0, 100, 100)
            : new DOMRect(size(this.style.left), size(this.style.top), size(this.style.width), size(this.style.height))
    })
    mounted = mount(PlaygroundImageTrans, { target: document.body })
    flushSync()
})

afterEach(async () => {
    await unmount(mounted)
    vi.restoreAllMocks()
    vi.resetAllMocks()
})

test('sends nothing when the picker is cancelled after an earlier image', async () => {
    const translate = async (file: unknown) => {
        mocks.selectSingleFile.mockResolvedValueOnce(file)
        button(language.imageTranslation).click()
        flushSync()
        await vi.waitFor(() => expect(button(language.imageTranslation)).toBeTruthy())
    }
    mocks.requestChatData.mockResolvedValue({ type: 'success', result: '[]' })
    await translate({ name: 'first', data: new TextEncoder().encode('first') })
    await translate(null)
    expect(sentImages()).toEqual(['data:image/png;base64,first'])
    expect(mocks.alertError).not.toHaveBeenCalled()
})

test('asks for an area drawn on the current image', async () => {
    setMode('manual')
    button(language.imageTranslation).click()
    expect(mocks.alertError).toHaveBeenLastCalledWith(messages.selectImage)
    await show('first')
    selectArea()
    await show('second')
    button(language.imageTranslation).click()
    expect(mocks.alertError).toHaveBeenLastCalledWith(messages.selectArea)
    expect(mocks.requestChatData).not.toHaveBeenCalled()

    selectArea()
    mocks.requestChatData.mockResolvedValue(reply('Marée'))
    button(language.imageTranslation).click()
    await vi.waitFor(() => expect(JSON.parse(output())).toMatchObject([{ content: 'Tide', translation: 'Marée', x_min: 0.1, x_max: 0.6 }]))
    expect(sentImages()).toEqual(['data:image/png;base64,second'])
})

test('keeps the newest image when an earlier one decodes later', async () => {
    setMode('manual')
    decodes.set('slow', deferred<void>())
    pick('slow')
    await vi.waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledOnce())
    await show('quick')
    decodes.get('slow')!.resolve()
    await vi.waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2))
    await new Promise(resolve => setTimeout(resolve))
    expect(drawn.get(canvas())).toBe('quick')
})

test.each(['image', 'mode'])('drops the answer for a replaced %s', async replaced => {
    setMode('manual')
    await show('first')
    selectArea()
    const answer = deferred<ReturnType<typeof reply>>()
    mocks.requestChatData.mockReturnValue(answer.promise)
    button(language.imageTranslation).click()
    if (replaced === 'image') await show('second')
    else setMode('auto')
    expect(mocks.requestChatData.mock.calls[0][2].aborted).toBe(true)
    answer.resolve(reply('Late'))
    await vi.waitFor(() => expect(button(language.imageTranslation)).toBeTruthy())
    expect(output()).toBeUndefined()
    expect(mocks.alertError).not.toHaveBeenCalled()
})

test('reports a failed request once and keeps the earlier regions', async () => {
    setMode('manual')
    await show('first')
    selectArea()
    mocks.requestChatData.mockResolvedValueOnce(reply('Marée')).mockResolvedValueOnce({ type: 'fail', result: 'No quota' })
    button(language.imageTranslation).click()
    await vi.waitFor(() => expect(output()).toContain('Marée'))
    const kept = output()
    button(language.imageTranslation).click()
    await vi.waitFor(() => expect(mocks.alertError).toHaveBeenCalledOnce())
    expect(mocks.alertError).toHaveBeenCalledWith('No quota')
    expect(output()).toBe(kept)
})
