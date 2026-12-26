import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../storage/database.svelte'

const runtimeMocks = vi.hoisted(() => ({
    updateColorScheme: vi.fn(),
    updateTextThemeAndCSS: vi.fn(),
    updateAnimationSpeed: vi.fn(),
    updateRadiusScale: vi.fn(),
    updateGuisize: vi.fn(),
    excluded: false,
}))

vi.mock('./colorscheme', () => ({
    updateColorScheme: runtimeMocks.updateColorScheme,
    updateTextThemeAndCSS: runtimeMocks.updateTextThemeAndCSS,
}))
vi.mock('./animation', () => ({
    updateAnimationSpeed: runtimeMocks.updateAnimationSpeed,
}))
vi.mock('./radius', () => ({
    updateRadiusScale: runtimeMocks.updateRadiusScale,
}))
vi.mock('./guisize', () => ({
    updateGuisize: runtimeMocks.updateGuisize,
}))
vi.mock('./receivedDisplaySettings', () => ({
    isThemeExcluded: () => runtimeMocks.excluded,
}))

import {
    APPEARANCE_PRESET_FILE_TYPE,
    APPEARANCE_PRESET_FILE_VERSION,
    addAppearancePreset,
    createAppearancePreset,
    duplicateAppearancePreset,
    ensureAppearancePresets,
    flushActiveAppearancePreset,
    getAppearancePresetDownloadName,
    moveAppearancePreset,
    normalizeAppearancePresetState,
    parseAppearancePresetImport,
    removeAppearancePreset,
    renameAppearancePreset,
    selectAppearancePreset,
    serializeAppearancePresetForExport,
} from './appearancePresets'

function makeDb(overrides: Partial<Database> = {}): Database {
    const db = {
        theme: '',
        guiHTML: '',
        customCSS: '',
        waifuWidth: 100,
        waifuWidth2: 100,
        colorSchemeName: 'default',
        colorScheme: {
            bgcolor: '#282a36',
            darkbg: '#21222c',
            borderc: '#6272a4',
            selected: '#44475a',
            draculared: '#ff5555',
            textcolor: '#f8f8f2',
            textcolor2: '#64748b',
            darkBorderc: '#4b5563',
            darkbutton: '#374151',
            type: 'dark' as const,
        },
        customColorScheme: {
            bgcolor: '#282a36',
            darkbg: '#21222c',
            borderc: '#6272a4',
            selected: '#44475a',
            draculared: '#ff5555',
            textcolor: '#f8f8f2',
            textcolor2: '#64748b',
            darkBorderc: '#4b5563',
            darkbutton: '#374151',
            type: 'dark' as const,
        },
        textTheme: 'standard',
        customTextTheme: {
            FontColorStandard: '#f8f8f2',
            FontColorBold: '#f8f8f2',
            FontColorItalic: '#8C8D93',
            FontColorItalicBold: '#8C8D93',
            FontColorQuote1: '#8BE9FD',
            FontColorQuote2: '#FFB86C',
        },
        font: 'default',
        customFont: '',
        radiusScale: 1,
        customBackground: '',
        roundIcons: false,
        textScreenColor: null,
        textBorder: false,
        textScreenRounded: false,
        textScreenBorder: null,
        unformatQuotes: false,
        blockquoteStyling: false,
        customQuotes: false,
        customQuotesData: ['\u201c', '\u201d', '\u2018', '\u2019'],
        zoomsize: 100,
        lineHeight: 1.25,
        iconsize: 100,
        textAreaSize: 0,
        textAreaTextSize: 0,
        sideBarSize: 0,
        assetWidth: -1,
        animationSpeed: 0.4,
        menuSideBar: false,
        betaMobileGUI: false,
        useLegacyGUI: false,
        ...overrides,
    } as unknown as Database
    normalizeAppearancePresetState(db)
    ensureAppearancePresets(db)
    return db
}

describe('appearancePresets', () => {
    beforeEach(() => {
        runtimeMocks.updateColorScheme.mockClear()
        runtimeMocks.updateTextThemeAndCSS.mockClear()
        runtimeMocks.updateAnimationSpeed.mockClear()
        runtimeMocks.updateRadiusScale.mockClear()
        runtimeMocks.updateGuisize.mockClear()
        runtimeMocks.excluded = false
    })

    it('keeps untouched databases lazy on normalize and captures existing settings on first materialization', () => {
        const legacyDb = {
            theme: 'customHTML',
            guiHTML: '<div class="shell">{{slot}}</div>',
            customCSS: '.chat { color: red; }',
            colorSchemeName: 'aurora',
            zoomsize: 115,
            customBackground: 'assets/bg-1.png',
        } as unknown as Database

        normalizeAppearancePresetState(legacyDb)
        expect(legacyDb.appearancePresetId).toBe(0)
        expect(legacyDb.appearancePresets).toEqual([])
        // Flushing before any preset is materialized is a no-op so untouched DBs avoid extra writes.
        expect(flushActiveAppearancePreset(legacyDb)).toBe(false)

        ensureAppearancePresets(legacyDb)
        expect(legacyDb.appearancePresets).toHaveLength(1)
        expect(legacyDb.appearancePresets[0]).toMatchObject({
            name: 'Default',
            theme: 'customHTML',
            guiHTML: '<div class="shell">{{slot}}</div>',
            customCSS: '.chat { color: red; }',
            colorSchemeName: 'aurora',
            zoomsize: 115,
            customBackground: 'assets/bg-1.png',
        })
        // Optional fields that were undefined on the legacy DB are left untouched.
        expect(legacyDb.roundIcons).toBeUndefined()
        expect(legacyDb.textScreenColor).toBeUndefined()
    })

    it('flushes live edits into the active preset only when an appearance field changes', () => {
        const db = makeDb()
        expect(flushActiveAppearancePreset(db)).toBe(false)

        db.theme = 'customHTML'
        db.guiHTML = '<section>Main</section>'
        db.customCSS = 'body { font-weight: 500; }'
        db.radiusScale = 0.5
        db.roundIcons = true
        db.textScreenColor = '#112233'

        expect(flushActiveAppearancePreset(db)).toBe(true)
        expect(db.appearancePresets[0]).toMatchObject({
            theme: 'customHTML',
            guiHTML: '<section>Main</section>',
            customCSS: 'body { font-weight: 500; }',
            radiusScale: 0.5,
            roundIcons: true,
            textScreenColor: '#112233',
        })
        expect(flushActiveAppearancePreset(db)).toBe(false)
    })

    it('preserves live edits on the outgoing preset and applies incoming fields + runtime effects when switching', async () => {
        const db = makeDb({
            theme: 'customHTML',
            guiHTML: '<div>First</div>',
            customCSS: '.first {}',
            customBackground: 'assets/first.png',
        })
        const secondIndex = addAppearancePreset(db, 'Aurora Compact')
        db.appearancePresets[secondIndex] = createAppearancePreset('Aurora Compact', {
            theme: 'aurora',
            guiHTML: '',
            customCSS: '.second {}',
            colorSchemeName: 'aurora',
            zoomsize: 90,
            radiusScale: 1.25,
            animationSpeed: 0.2,
            customBackground: 'assets/second.png',
            menuSideBar: true,
        })

        // Edit the active (first) preset live before switching.
        db.customCSS = '.first-edited {}'
        db.guiHTML = '<div>First Edited</div>'

        const switched = await selectAppearancePreset(db, secondIndex)
        expect(switched).toBe(true)
        expect(db.appearancePresetId).toBe(1)
        expect(db.appearancePresets[0].customCSS).toBe('.first-edited {}')
        expect(db.appearancePresets[0].guiHTML).toBe('<div>First Edited</div>')

        expect(db.theme).toBe('aurora')
        expect(db.guiHTML).toBe('')
        expect(db.customCSS).toBe('.second {}')
        expect(db.colorSchemeName).toBe('aurora')
        expect(db.zoomsize).toBe(90)
        expect(db.radiusScale).toBe(1.25)
        expect(db.animationSpeed).toBe(0.2)
        expect(db.customBackground).toBe('assets/second.png')
        expect(db.menuSideBar).toBe(true)

        expect(runtimeMocks.updateColorScheme).toHaveBeenCalledOnce()
        expect(runtimeMocks.updateTextThemeAndCSS).toHaveBeenCalledOnce()
        expect(runtimeMocks.updateAnimationSpeed).toHaveBeenCalledOnce()
        expect(runtimeMocks.updateRadiusScale).toHaveBeenCalledOnce()
        expect(runtimeMocks.updateGuisize).toHaveBeenCalledOnce()

        // Switch back and verify the live edit was retained.
        await selectAppearancePreset(db, 0)
        expect(db.theme).toBe('customHTML')
        expect(db.guiHTML).toBe('<div>First Edited</div>')
        expect(db.customCSS).toBe('.first-edited {}')
        expect(db.customBackground).toBe('assets/first.png')
    })

    it('keeps text theme and CSS off during preset switch when recovery excludes the theme', async () => {
        runtimeMocks.excluded = true
        const db = makeDb()
        addAppearancePreset(db, 'Second')

        await selectAppearancePreset(db, 1)

        expect(runtimeMocks.updateColorScheme).toHaveBeenCalledOnce()
        expect(runtimeMocks.updateTextThemeAndCSS).not.toHaveBeenCalled()
    })

    it('tracks active preset index across duplicate, move, rename, and remove', async () => {
        const db = makeDb()
        addAppearancePreset(db, 'Second')
        addAppearancePreset(db, 'Third')
        await selectAppearancePreset(db, 1)

        expect(renameAppearancePreset(db, 1, 'Second Renamed')).toBe(true)
        expect(db.appearancePresets[1].name).toBe('Second Renamed')

        // Duplicating an earlier entry shifts active index forward.
        const copyIdx = duplicateAppearancePreset(db, 0)
        expect(copyIdx).toBe(1)
        expect(db.appearancePresetId).toBe(2)
        expect(db.appearancePresets[db.appearancePresetId].name).toBe('Second Renamed')

        // Moving active entry updates appearancePresetId to its destination.
        expect(moveAppearancePreset(db, 2, 0)).toBe(true)
        expect(db.appearancePresetId).toBe(0)
        expect(db.appearancePresets[0].name).toBe('Second Renamed')

        // Removing the active preset switches to the next remaining preset and applies it.
        db.appearancePresets[1].customCSS = '.fallback {}'
        expect(await removeAppearancePreset(db, 0)).toBe(true)
        expect(db.appearancePresetId).toBe(0)
        expect(db.customCSS).toBe('.fallback {}')

        // Removing the final remaining preset is rejected.
        await removeAppearancePreset(db, 1)
        await removeAppearancePreset(db, 1)
        expect(db.appearancePresets).toHaveLength(1)
        expect(await removeAppearancePreset(db, 0)).toBe(false)
    })

    it('round-trips JSON export and import without background image and strips untrusted asset paths', async () => {
        const preset = createAppearancePreset('Minimal Dark', {
            theme: 'customHTML',
            guiHTML: '<main>{{slot}}</main>',
            customCSS: '.card { border-radius: 8px; }',
            colorSchemeName: 'custom',
            customColorScheme: {
                bgcolor: '#101010',
                darkbg: '#080808',
                borderc: '#333333',
                selected: '#222222',
                draculared: '#ff0000',
                textcolor: '#ffffff',
                textcolor2: '#aaaaaa',
                darkBorderc: '#444444',
                darkbutton: '#1f1f1f',
                type: 'dark',
            },
            radiusScale: 0.75,
            zoomsize: 110,
            textScreenColor: '#121212',
            roundIcons: true,
        })

        const json = await serializeAppearancePresetForExport(preset)
        const parsed = JSON.parse(json)
        expect(parsed.type).toBe(APPEARANCE_PRESET_FILE_TYPE)
        expect(parsed.version).toBe(APPEARANCE_PRESET_FILE_VERSION)
        expect(parsed.backgroundImage).toBeUndefined()

        // Even if someone hand-edits an internal asset path into the JSON, import clears it.
        parsed.preset.customBackground = 'assets/stolen-local.png'
        const imported = await parseAppearancePresetImport(JSON.stringify(parsed))
        expect(imported.name).toBe('Minimal Dark')
        expect(imported.theme).toBe('customHTML')
        expect(imported.guiHTML).toBe('<main>{{slot}}</main>')
        expect(imported.customCSS).toBe('.card { border-radius: 8px; }')
        expect(imported.customColorScheme.bgcolor).toBe('#101010')
        expect(imported.radiusScale).toBe(0.75)
        expect(imported.textScreenColor).toBe('#121212')
        expect(imported.roundIcons).toBe(true)
        expect(imported.customBackground).toBe('')
    })

    it('embeds customBackground image bytes on export and restores them via saveBackgroundBytes on import', async () => {
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
        const preset = createAppearancePreset('Wallpaper Theme', {
            customBackground: 'assets/source-wallpaper.png',
        })

        const json = await serializeAppearancePresetForExport(preset, async (assetPath) => {
            expect(assetPath).toBe('assets/source-wallpaper.png')
            return pngBytes
        })
        const parsed = JSON.parse(json)
        expect(parsed.preset.customBackground).toBe('')
        expect(parsed.backgroundImage).toEqual({
            mime: 'image/png',
            dataBase64: expect.any(String),
        })

        let savedBytes: Uint8Array | null = null
        const imported = await parseAppearancePresetImport(json, async (bytes) => {
            savedBytes = bytes
            return 'assets/restored-wallpaper.png'
        })
        expect(savedBytes).toEqual(pngBytes)
        expect(imported.customBackground).toBe('assets/restored-wallpaper.png')
    })

    it('rejects malformed JSON or unsupported export types and sanitizes download filenames', async () => {
        await expect(parseAppearancePresetImport('not json')).rejects.toThrow()
        await expect(parseAppearancePresetImport(JSON.stringify({ type: 'other', version: 1, preset: {} }))).rejects.toThrow()
        await expect(parseAppearancePresetImport(JSON.stringify({
            type: APPEARANCE_PRESET_FILE_TYPE,
            version: APPEARANCE_PRESET_FILE_VERSION,
            preset: { name: 'Bad BG' },
            backgroundImage: { mime: 'image/png', dataBase64: '!!!invalid!!!' },
        }))).rejects.toThrow()

        expect(getAppearancePresetDownloadName('My / Theme: v1?')).toBe('My _ Theme_ v1_.json')
        expect(getAppearancePresetDownloadName('   ')).toBe('appearance-preset.json')
    })
})
