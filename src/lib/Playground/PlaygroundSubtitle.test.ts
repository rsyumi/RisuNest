// @vitest-environment happy-dom

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { flushSync, mount, unmount } from 'svelte'

const mocks = vi.hoisted(() => ({
    selectSingleFile: vi.fn(), selectFileByDom: vi.fn(), requestChatData: vi.fn(), alertError: vi.fn(), transcribe: vi.fn(),
    DBState: { db: { language: 'en', aiModel: 'synthetic', openAIKey: 'synthetic-key', useStreaming: true } },
}))
vi.mock('src/ts/util', () => ({
    selectSingleFile: mocks.selectSingleFile, selectFileByDom: mocks.selectFileByDom, asBuffer: vi.fn(), sleep: async () => {},
}) satisfies Partial<typeof import('src/ts/util')>)
vi.mock('src/ts/process/request/request', () => ({ requestChatData: mocks.requestChatData }))
vi.mock('src/ts/alert', () => ({ alertError: mocks.alertError, alertSelect: vi.fn() }))
vi.mock('src/ts/stores.svelte', () => ({ DBState: mocks.DBState }))
vi.mock('src/ts/model/modellist', () => ({ getModelInfo: () => ({ flags: [] }), LLMFlags: {} }))
vi.mock('src/ts/parser/parser.svelte', () => ({ risuChatParser: (text: string) => text }))
vi.mock('src/ts/globalApi.svelte', () => ({
    AppendableBuffer: class {}, downloadFile: vi.fn(), getLanguageCodes: () => [{ code: 'fr', name: 'French' }],
}))
vi.mock('@huggingface/transformers', () => ({ pipeline: async () => mocks.transcribe }))
vi.mock('../UI/GUI/TextAreaInput.svelte', async () => ({ default: (await import('../UI/GUI/TextInput.svelte')).default }))

import { language } from 'src/lang'
import PlaygroundSubtitle from './PlaygroundSubtitle.svelte'

let mounted: ReturnType<typeof mount>
const run = () => [...document.querySelectorAll('button')].find(item => item.textContent!.trim() === language.run)
const streamed = (text: string) => ({
    type: 'streaming',
    result: new ReadableStream({ start(controller) { controller.enqueue({ 0: text }); controller.close() } }),
})

function choose(select: HTMLSelectElement, value: string) {
    // Happy DOM only implements :checked for inputs, while Svelte also queries options.
    vi.spyOn(select, 'querySelector').mockImplementation(() => [...select.options].find(option => option.value === value)!)
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
    flushSync()
}

beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'duration', 'get').mockReturnValue(61)
    mounted = mount(PlaygroundSubtitle, { target: document.body })
    flushSync()
})

afterEach(async () => {
    await unmount(mounted)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.resetAllMocks()
})

test('offers another run after a failed request', async () => {
    mocks.selectSingleFile.mockResolvedValue({ name: 'clip.mp3', data: new Uint8Array([1]) })
    mocks.requestChatData.mockResolvedValue({ type: 'fail', result: 'No quota' })
    run()!.click()

    await vi.waitFor(() => expect(mocks.alertError).toHaveBeenCalledWith('No quota'))
    flushSync()
    expect(run()).toBeTruthy()
})

test.each<[string, () => void]>([
    ['llm', () => {
        mocks.selectSingleFile.mockResolvedValue({ name: 'clip.mp3', data: new Uint8Array([1]) })
        mocks.requestChatData.mockResolvedValue(streamed('No transcript.'))
    }],
    ['whisper', () => {
        mocks.selectFileByDom.mockResolvedValue([new File([new Uint8Array([1])], 'clip.mp3')])
        vi.stubGlobal('fetch', async () => { throw new Error('Offline') })
    }],
    ['whisperLocal', () => {
        mocks.selectFileByDom.mockResolvedValue([new File([new Uint8Array([1])], 'clip.mp3')])
        vi.stubGlobal('AudioContext', class { async decodeAudioData() { throw new Error('Not audio') } })
    }],
])('shows what went wrong and offers another run in %s mode', async (mode, prepare) => {
    if (mode !== 'llm') choose(document.querySelector('select')!, mode)
    prepare()
    run()!.click()

    await vi.waitFor(() => expect(mocks.alertError).toHaveBeenCalledExactlyOnceWith(expect.any(Error)))
    flushSync()
    expect(run()).toBeTruthy()
})

test('does not translate the error of a refused transcription', async () => {
    choose(document.querySelector('select')!, 'whisper')
    mocks.selectFileByDom.mockResolvedValue([new File([new Uint8Array([1])], 'clip.mp3')])
    vi.stubGlobal('fetch', async () => new Response('Incorrect API key', { status: 401 }))
    run()!.click()

    await vi.waitFor(() => expect(mocks.alertError).toHaveBeenCalledWith('Incorrect API key'))
    flushSync()
    expect(mocks.requestChatData).not.toHaveBeenCalled()
    expect(run()).toBeTruthy()
})

test('transcribes locally in the chosen source language', async () => {
    choose(document.querySelector('select')!, 'whisperLocal')
    choose([...document.querySelectorAll('select')].find(select => [...select.options].some(option => option.value === 'fr'))!, 'fr')
    mocks.selectFileByDom.mockResolvedValue([new File([new Uint8Array([1])], 'clip.mp3')])
    vi.stubGlobal('AudioContext', class {
        async decodeAudioData() { return { numberOfChannels: 1, getChannelData: () => new Float32Array([0]) } }
    })
    mocks.transcribe.mockResolvedValue({ chunks: [{ timestamp: [0, 1], text: 'Tide' }] })
    mocks.requestChatData.mockResolvedValue(streamed('```\nWEBVTT\n\n00:00.000 --> 00:01.000\nMarée\n```'))
    run()!.click()

    await vi.waitFor(() => expect(document.querySelector('pre')?.textContent).toContain('Marée'))
    expect(mocks.transcribe.mock.calls[0][1]).toMatchObject({ language: 'fr' })
})
