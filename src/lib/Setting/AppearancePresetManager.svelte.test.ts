import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount, settled as domSettled, unmount } from 'svelte'
import { languageEnglish } from '../../lang/en'
import { DBState } from 'src/ts/stores.svelte'
import { createAppearancePreset } from 'src/ts/gui/appearancePresets'
import AppearancePresetHeader from './Pages/Display/AppearancePresetHeader.svelte'

const listText = languageEnglish.risuNest.presetList
const appearanceText = languageEnglish.risuNest.appearancePresets

const mocks = vi.hoisted(() => ({
    confirm: vi.fn(async (_message: string) => true),
    input: vi.fn(async (): Promise<string | null> => null),
    error: vi.fn(),
    toast: vi.fn(),
    downloadFile: vi.fn(async () => {}),
    readImage: vi.fn(async () => new Uint8Array()),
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
    DBState.db = {
        ...presets[0],
        appearancePresets: presets,
        appearancePresetId: 0,
    } as any
    instance = mount(AppearancePresetHeader, { target: document.body })
    await domSettled()
}

beforeEach(() => {
    vi.clearAllMocks()
    mocks.confirm.mockResolvedValue(true)
    mocks.input.mockResolvedValue(null)
    mocks.selectSingleFile.mockResolvedValue(null)
})

afterEach(async () => {
    if (instance) {
        await unmount(instance)
        instance = undefined
    }
    document.body.innerHTML = ''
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
    expect(mocks.error).toHaveBeenCalledWith(languageEnglish.errors.onlyOneChat)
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
        expect(DBState.db.appearancePresets.map((p) => p.name)).toEqual([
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
