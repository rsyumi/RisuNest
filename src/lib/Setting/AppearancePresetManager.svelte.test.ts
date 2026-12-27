import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount, settled as domSettled, unmount } from 'svelte'
import { languageEnglish } from '../../lang/en'
import { DBState } from 'src/ts/stores.svelte'
import * as appearancePresetsModule from 'src/ts/gui/appearancePresets'
import { AppearancePresetImportError, createAppearancePreset } from 'src/ts/gui/appearancePresets'
import {
    appearancePresetBoundaryMocks,
    resetAppearancePresetBoundaryMocks,
} from 'src/ts/gui/appearancePresets.testSupport'
import AppearancePresetHeader from './Pages/Display/AppearancePresetHeader.svelte'

const listText = languageEnglish.risuNest.presetList
const appearanceText = languageEnglish.risuNest.appearancePresets

const uiMocks = vi.hoisted(() => ({
    confirm: vi.fn(async (_message: string) => true),
    input: vi.fn(async (): Promise<string | null> => null),
    error: vi.fn(),
    toast: vi.fn(),
    flushPendingDataLocally: vi.fn(async (_reason: string) => undefined),
}))

const mocks = { ...appearancePresetBoundaryMocks, ...uiMocks }

vi.mock('src/ts/stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    const DBState = $state({ db: {} })
    return { DBState, alertStore: writable({ type: 'none', msg: '' }) }
})
vi.mock('src/ts/alert', () => ({
    alertConfirm: uiMocks.confirm,
    alertError: uiMocks.error,
    alertInput: uiMocks.input,
    alertToast: uiMocks.toast,
}) satisfies Partial<typeof import('src/ts/alert')>)
vi.mock('src/ts/globalApi.svelte', async () => {
    const support = await import('src/ts/gui/appearancePresets.testSupport')
    return support.appearanceGlobalApiStub(support.appearancePresetBoundaryMocks)
})
vi.mock('src/ts/util', async () => {
    const support = await import('src/ts/gui/appearancePresets.testSupport')
    return support.appearanceUtilStub(support.appearancePresetBoundaryMocks)
})
vi.mock('src/ts/storage/database.svelte', async () => {
    const support = await import('src/ts/gui/appearancePresets.testSupport')
    return support.appearanceDatabaseStub(support.appearancePresetBoundaryMocks, () => DBState.db)
})
vi.mock('src/ts/storage/persistentDataRuntime.svelte', () => ({
    flushPendingDataLocally: uiMocks.flushPendingDataLocally,
}))
vi.mock('src/ts/gui/colorscheme', async (importOriginal) => {
    const actual = await importOriginal<typeof import('src/ts/gui/colorscheme')>()
    const { appearancePresetBoundaryMocks: boundary } = await import('src/ts/gui/appearancePresets.testSupport')
    return {
        ...actual,
        updateColorScheme: boundary.updateColorScheme,
        updateTextThemeAndCSS: boundary.updateTextThemeAndCSS,
    }
})
vi.mock('src/ts/gui/receivedDisplaySettings', async () => {
    const support = await import('src/ts/gui/appearancePresets.testSupport')
    return support.appearanceReceivedDisplayStub(support.appearancePresetBoundaryMocks)
})

let instance: ReturnType<typeof mount> | undefined

const order = () => DBState.db.appearancePresets.map((preset) => preset.name)
const rows = () => [...document.querySelectorAll<HTMLElement>('[role="listitem"]')]
const row = (name: string) => rows().find((item) => item.textContent?.includes(name))!
const choose = (name: string) => row(name).querySelector('button')!
const byText = (text: string) =>
    [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === text)!

async function openActions(name: string) {
    row(name).querySelector<HTMLButtonElement>(`button[title="${languageEnglish.presetActions}"]`)!.click()
    await domSettled()
}

async function mountHeader(presets = [
    createAppearancePreset('Default', { theme: 'customHTML', guiHTML: '<div>A</div>', customCSS: '.a {}' }),
    createAppearancePreset('Aurora', { theme: 'aurora', customCSS: '.b {}' }),
]) {
    if (instance) await unmount(instance)
    const active = presets[0] ?? createAppearancePreset('Default')
    DBState.db = {
        ...active,
        appearancePresets: presets,
        appearancePresetId: 0,
    } as any
    instance = mount(AppearancePresetHeader, { target: document.body })
    await domSettled()
}

beforeEach(() => {
    vi.clearAllMocks()
    resetAppearancePresetBoundaryMocks(appearancePresetBoundaryMocks)
    mocks.confirm.mockResolvedValue(true)
    mocks.input.mockResolvedValue(null)
    mocks.flushPendingDataLocally.mockResolvedValue(undefined)
})

afterEach(async () => {
    if (instance) {
        await unmount(instance)
        instance = undefined
    }
    document.body.innerHTML = ''
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

it('shows the active appearance preset in the header and switches presets from the manager', async () => {
    await mountHeader()
    expect(document.body.textContent).toContain(appearanceText.title)
    expect(document.body.textContent).toContain('Default')

    // Live edit before opening manager should be saved back to Default when switching.
    DBState.db.customCSS = '.a-live {}'
    byText(listText.change).click()
    await domSettled()

    expect(rows()).toHaveLength(2)
    expect(row('Default').textContent).toContain('Custom HTML')
    expect(row('Aurora').textContent).toContain('Aurora')

    choose('Aurora').click()
    await vi.waitFor(() => {
        expect(document.querySelector('[role="dialog"]')).toBeNull()
    })

    expect(DBState.db.appearancePresetId).toBe(1)
    expect(DBState.db.theme).toBe('aurora')
    expect(DBState.db.customCSS).toBe('.b {}')
    expect(DBState.db.appearancePresets[0].customCSS).toBe('.a-live {}')
})

it('supports adding, renaming, duplicating, exporting, importing, and guarding last-preset removal', async () => {
    await mountHeader([createAppearancePreset('Only One')])
    byText(listText.change).click()
    await domSettled()

    // Cannot delete the only remaining preset.
    await openActions('Only One')
    byText(languageEnglish.deletePreset).click()
    await domSettled()
    expect(mocks.error).toHaveBeenCalledWith(appearanceText.cannotDeleteLast)
    expect(DBState.db.appearancePresets).toHaveLength(1)

    // Add a new preset.
    byText(languageEnglish.add).click()
    await domSettled()
    expect(DBState.db.appearancePresets).toHaveLength(2)

    // Rename the added preset.
    mocks.input.mockResolvedValueOnce('Neon HTML')
    await openActions(appearanceText.newPresetName)
    byText(languageEnglish.renamePreset).click()
    await vi.waitFor(() => {
        expect(DBState.db.appearancePresets[1].name).toBe('Neon HTML')
    })
    await domSettled()

    // Duplicate it (menu remains open on the renamed row).
    byText(languageEnglish.duplicatePreset).click()
    await vi.waitFor(() => {
        expect(mocks.toast).toHaveBeenCalledWith(languageEnglish.presetDuplicated('Neon HTML (Copy)'))
    })
    expect(order()).toEqual([
        'Only One',
        'Neon HTML',
        'Neon HTML (Copy)',
    ])
    await domSettled()

    // Export it.
    await openActions('Neon HTML')
    byText(listText.export).click()
    await vi.waitFor(() => {
        expect(mocks.downloadFile).toHaveBeenCalledWith('Neon HTML.json', expect.stringContaining('risunest-appearance-preset'))
    })
    expect(mocks.toast).toHaveBeenCalledWith(appearanceText.exported.replace('{0}', 'Neon HTML'))

    // Import from JSON file.
    const exportedJson = (mocks.downloadFile.mock.calls[0] as unknown as [string, string])[1]
    mocks.selectSingleFile.mockResolvedValueOnce({
        name: 'imported.json',
        data: new TextEncoder().encode(exportedJson),
    })
    byText(listText.import).click()
    await vi.waitFor(() => {
        expect(DBState.db.appearancePresets).toHaveLength(4)
    })
    expect(DBState.db.appearancePresets[3].name).toBe('Neon HTML')
})

it('guards deletion on an untouched lazy database without materializing presets, and deletes active presets cleanly', async () => {
    await mountHeader([])
    byText(listText.change).click()
    await domSettled()

    await openActions('Default')
    byText(languageEnglish.deletePreset).click()
    await domSettled()
    expect(mocks.error).toHaveBeenCalledWith(appearanceText.cannotDeleteLast)
    expect(DBState.db.appearancePresets).toEqual([])

    // Deleting the active preset switches to the remaining preset cleanly without errors.
    await mountHeader([
        createAppearancePreset('First', { theme: 'waifu', customCSS: '.first {}' }),
        createAppearancePreset('Second', { theme: 'aurora', customCSS: '.second {}' }),
    ])
    byText(listText.change).click()
    await domSettled()

    await openActions('First')
    byText(languageEnglish.deletePreset).click()
    await vi.waitFor(() => expect(order()).toEqual(['Second']))
    expect(DBState.db.appearancePresetId).toBe(0)
    expect(DBState.db.theme).toBe('aurora')
    expect(DBState.db.customCSS).toBe('.second {}')
    expect(mocks.toast).toHaveBeenCalledWith(languageEnglish.presetDeleted('First'))
})

it('tracks active preset index when reordering and leaves state untouched when prompts or file pickers are canceled', async () => {
    await mountHeader([
        createAppearancePreset('Alpha'),
        createAppearancePreset('Beta'),
        createAppearancePreset('Gamma'),
    ])
    byText(listText.change).click()
    await domSettled()

    // Move active Alpha down; active index follows it to position 1 without closing the dialog.
    const flushAsyncAction = async () => {
        await Promise.resolve()
        await domSettled()
    }
    await openActions('Alpha')
    row('Alpha').querySelector<HTMLButtonElement>(`button[title="${languageEnglish.movePresetDown}"]`)!.click()
    await vi.waitFor(() => expect(order()).toEqual(['Beta', 'Alpha', 'Gamma']))
    await vi.waitFor(() => expect(mocks.flushPendingDataLocally).toHaveBeenCalledWith('appearance-preset-move'))
    await flushAsyncAction()
    expect(DBState.db.appearancePresetId).toBe(1)
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()

    // Cancel rename, delete confirmation, and import file picker: wait for each prompt/picker call and settle.
    mocks.flushPendingDataLocally.mockClear()
    mocks.toast.mockClear()

    mocks.input.mockResolvedValueOnce(null)
    byText(languageEnglish.renamePreset).click()
    await vi.waitFor(() => expect(mocks.input).toHaveBeenCalledTimes(1))
    await flushAsyncAction()

    mocks.confirm.mockResolvedValueOnce(false)
    byText(languageEnglish.deletePreset).click()
    await vi.waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
    await flushAsyncAction()

    mocks.selectSingleFile.mockResolvedValueOnce(null)
    byText(listText.import).click()
    await vi.waitFor(() => expect(mocks.selectSingleFile).toHaveBeenCalledTimes(1))
    await flushAsyncAction()

    expect(order()).toEqual(['Beta', 'Alpha', 'Gamma'])
    expect(mocks.flushPendingDataLocally).not.toHaveBeenCalled()
    expect(mocks.toast).not.toHaveBeenCalled()
    expect(mocks.error).not.toHaveBeenCalled()
})

it('shows no success toast when export save is canceled, and reports export error when background image is missing', async () => {
    await mountHeader([
        createAppearancePreset('Wallpaper', { customBackground: 'assets/bg.png' }),
        createAppearancePreset('Plain'),
    ])
    byText(listText.change).click()
    await domSettled()

    // Canceled save dialog must not trigger a success toast or error alert.
    mocks.downloadFile.mockResolvedValueOnce(false)
    await openActions('Plain')
    byText(listText.export).click()
    await vi.waitFor(() => expect(mocks.downloadFile).toHaveBeenCalledTimes(1))
    await domSettled()
    expect(mocks.toast).not.toHaveBeenCalled()
    expect(mocks.error).not.toHaveBeenCalled()

    // Missing background image must report exportError instead of exporting silently.
    mocks.readImage.mockRejectedValueOnce(new Error('Missing asset'))
    await openActions('Wallpaper')
    byText(listText.export).click()
    await vi.waitFor(() => expect(mocks.error).toHaveBeenCalledWith(appearanceText.exportError))
    expect(mocks.toast).not.toHaveBeenCalled()
})

it('reports presetActionFailed instead of mutating the wrong preset when the list changes during confirmation', async () => {
    await mountHeader([
        createAppearancePreset('Alpha'),
        createAppearancePreset('Beta'),
    ])
    byText(listText.change).click()
    await domSettled()

    mocks.confirm.mockImplementationOnce(async () => {
        DBState.db.appearancePresets.reverse()
        return true
    })

    await openActions('Beta')
    byText(languageEnglish.deletePreset).click()
    await vi.waitFor(() => expect(mocks.error).toHaveBeenCalledWith(languageEnglish.presetActionFailed))
    expect(order()).toEqual(['Beta', 'Alpha'])
})

it('shows no success toast and rolls back state when persistence commit fails', async () => {
    await mountHeader([
        createAppearancePreset('First', { theme: 'customHTML', customCSS: '.first {}' }),
        createAppearancePreset('Second', { theme: 'aurora', customCSS: '.second {}' }),
    ])
    byText(listText.change).click()
    await domSettled()

    mocks.flushPendingDataLocally.mockRejectedValueOnce(new Error('disk full'))
    await openActions('Second')
    byText(languageEnglish.deletePreset).click()
    await vi.waitFor(() => expect(mocks.error).toHaveBeenCalledWith(languageEnglish.presetActionFailed))
    expect(mocks.toast).not.toHaveBeenCalled()
    expect(order()).toEqual(['First', 'Second'])
})

it('uses localized defaultPresetName when appearancePresets is empty and distinguishes import errors', async () => {
    await mountHeader([])
    expect(document.body.textContent).toContain(appearanceText.defaultPresetName)

    byText(listText.change).click()
    await domSettled()

    // Background image save failure reports importBackgroundSaveError rather than invalid file.
    const validWithBg = JSON.stringify({
        version: 1,
        type: 'risunest-appearance-preset',
        preset: { name: 'WithBg', theme: 'waifu' },
        backgroundImage: { mime: 'image/png', dataBase64: btoa('fake-png') },
    })
    mocks.selectSingleFile.mockResolvedValueOnce({
        name: 'with-bg.json',
        data: new TextEncoder().encode(validWithBg),
    })
    mocks.saveImage.mockRejectedValueOnce(new Error('storage error'))
    byText(listText.import).click()
    await vi.waitFor(() => expect(mocks.error).toHaveBeenCalledWith(appearanceText.importBackgroundSaveError))
    expect(mocks.toast).not.toHaveBeenCalled()

    // Malformed file reports importError.
    mocks.error.mockClear()
    mocks.selectSingleFile.mockResolvedValueOnce({
        name: 'broken.json',
        data: new TextEncoder().encode('{broken'),
    })
    byText(listText.import).click()
    await vi.waitFor(() => expect(mocks.error).toHaveBeenCalledWith(appearanceText.importError))
    expect(mocks.toast).not.toHaveBeenCalled()

    // Oversized background reports importBackgroundTooLarge through the component's error branch.
    // Spying on importAppearancePresetFile here avoids allocating a 25+ MiB fixture in a UI test;
    // the actual byte-limit parsing is verified with an injected small limit in appearancePresets.test.ts.
    mocks.error.mockClear()
    vi.spyOn(appearancePresetsModule, 'importAppearancePresetFile').mockRejectedValueOnce(
        new AppearancePresetImportError('background-too-large', 'Background image exceeds maximum allowed size.'),
    )
    byText(listText.import).click()
    await vi.waitFor(() => expect(mocks.error).toHaveBeenCalledWith(appearanceText.importBackgroundTooLarge))
    expect(mocks.toast).not.toHaveBeenCalled()

    // Non-import persistence failure during import reports presetActionFailed without claiming success.
    mocks.error.mockClear()
    const validNoBg = JSON.stringify({
        version: 1,
        type: 'risunest-appearance-preset',
        preset: { name: 'FailsSave', theme: 'waifu' },
    })
    mocks.selectSingleFile.mockResolvedValueOnce({
        name: 'valid.json',
        data: new TextEncoder().encode(validNoBg),
    })
    mocks.flushPendingDataLocally.mockRejectedValueOnce(new Error('disk full'))
    byText(listText.import).click()
    await vi.waitFor(() => expect(mocks.error).toHaveBeenCalledWith(languageEnglish.presetActionFailed))
    expect(mocks.toast).not.toHaveBeenCalled()
})
