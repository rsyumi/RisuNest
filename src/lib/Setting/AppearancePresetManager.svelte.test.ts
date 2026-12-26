import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount, settled as domSettled, unmount } from 'svelte'
import { languageEnglish } from '../../lang/en'
import { DBState } from 'src/ts/stores.svelte'
import { createAppearancePreset } from 'src/ts/gui/appearancePresets'
import { stubDragEvent, touch } from 'src/ts/gui/htmlTouchDrag.testSupport'
import AppearancePresetHeader from './Pages/Display/AppearancePresetHeader.svelte'

const listText = languageEnglish.risuNest.presetList
const appearanceText = languageEnglish.risuNest.appearancePresets

const mocks = vi.hoisted(() => ({
    confirm: vi.fn(async (_message: string) => true),
    input: vi.fn(async (): Promise<string | null> => null),
    error: vi.fn(),
    toast: vi.fn(),
    downloadFile: vi.fn(async () => true),
    readImage: vi.fn(async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])),
    selectSingleFile: vi.fn(async (): Promise<{ name: string; data: Uint8Array } | null> => null),
    saveImage: vi.fn(async () => 'assets/imported-bg.png'),
    updateColorScheme: vi.fn(),
    updateTextThemeAndCSS: vi.fn(),
    updateAnimationSpeed: vi.fn(),
    updateRadiusScale: vi.fn(),
    updateGuisize: vi.fn(),
}))

vi.mock('src/ts/stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    const DBState = $state({ db: {} })
    return { DBState, alertStore: writable({ type: 'none', msg: '' }) }
})
vi.mock('src/ts/alert', () => ({
    alertConfirm: mocks.confirm,
    alertError: mocks.error,
    alertInput: mocks.input,
    alertToast: mocks.toast,
}))
vi.mock('src/ts/globalApi.svelte', () => ({
    downloadFile: mocks.downloadFile,
    readImage: mocks.readImage,
}))
vi.mock('src/ts/util', () => ({
    BufferToText: (bytes: Uint8Array) => new TextDecoder().decode(bytes),
    selectSingleFile: mocks.selectSingleFile,
}))
vi.mock('src/ts/storage/database.svelte', () => ({
    saveImage: mocks.saveImage,
}))
vi.mock('src/ts/gui/colorscheme', async (importOriginal) => {
    const actual = await importOriginal<typeof import('src/ts/gui/colorscheme')>()
    return {
        ...actual,
        updateColorScheme: mocks.updateColorScheme,
        updateTextThemeAndCSS: mocks.updateTextThemeAndCSS,
    }
})
vi.mock('src/ts/gui/animation', () => ({ updateAnimationSpeed: mocks.updateAnimationSpeed }))
vi.mock('src/ts/gui/radius', () => ({ updateRadiusScale: mocks.updateRadiusScale }))
vi.mock('src/ts/gui/guisize', () => ({ updateGuisize: mocks.updateGuisize }))
vi.mock('src/ts/gui/receivedDisplaySettings', () => ({ isThemeExcluded: () => false }))

let instance: ReturnType<typeof mount> | undefined
let hit: Element | null = null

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
    hit = null
    mocks.confirm.mockResolvedValue(true)
    mocks.input.mockResolvedValue(null)
    mocks.downloadFile.mockResolvedValue(true)
    mocks.readImage.mockResolvedValue(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]))
    mocks.selectSingleFile.mockResolvedValue(null)
})

afterEach(async () => {
    if (instance) {
        await unmount(instance)
        instance = undefined
    }
    document.body.innerHTML = ''
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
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
        expect(order()).toEqual([
            'Only One',
            'Neon HTML',
            'Neon HTML (Copy)',
        ])
    })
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

it('reorders presets via touch drag-and-drop without losing preset identity or closing the dialog', async () => {
    vi.useFakeTimers()
    stubDragEvent()
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
    vi.spyOn(document, 'elementFromPoint').mockImplementation(() => hit)

    await mountHeader([
        createAppearancePreset('Alpha'),
        createAppearancePreset('Beta'),
        createAppearancePreset('Gamma'),
        createAppearancePreset('Delta'),
    ])
    byText(listText.change).click()
    await domSettled()

    await openActions('Gamma')
    const alpha = [...document.querySelectorAll('button[draggable="true"] span')].find(
        (span) => span.textContent === 'Alpha',
    )!
    const end = rows().at(-1)!
    touch(alpha, 'touchstart', 30, 60)
    vi.advanceTimersByTime(450)
    hit = end
    touch(alpha, 'touchmove', 30, 160)
    touch(alpha, 'touchend', 30, 160)
    alpha.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))

    await vi.waitFor(() => expect(order()).toEqual(['Beta', 'Gamma', 'Delta', 'Alpha']))
    // Active index follows Alpha to its new position, and the open action menu stays with Gamma.
    expect(DBState.db.appearancePresetId).toBe(3)
    await vi.waitFor(() => {
        expect(row('Gamma').querySelector(`button[title="${languageEnglish.movePresetDown}"]`)).not.toBeNull()
    })
    expect(row('Delta').querySelector(`button[title="${languageEnglish.movePresetDown}"]`)).toBeNull()
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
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
