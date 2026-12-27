import { get } from 'svelte/store'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../storage/database.svelte'
import {
    appearancePresetBoundaryMocks as runtimeMocks,
    resetAppearancePresetBoundaryMocks,
} from './appearancePresets.testSupport'

vi.mock('./colorscheme', async () => {
    const { appearancePresetBoundaryMocks } = await import('./appearancePresets.testSupport')
    return {
        updateColorScheme: appearancePresetBoundaryMocks.updateColorScheme,
        updateTextThemeAndCSS: appearancePresetBoundaryMocks.updateTextThemeAndCSS,
    }
})
vi.mock('./receivedDisplaySettings', async () => {
    const support = await import('./appearancePresets.testSupport')
    return support.appearanceReceivedDisplayStub(support.appearancePresetBoundaryMocks)
})
vi.mock('../globalApi.svelte', async () => {
    const support = await import('./appearancePresets.testSupport')
    return support.appearanceGlobalApiStub(support.appearancePresetBoundaryMocks)
})
vi.mock('../util', async () => {
    const support = await import('./appearancePresets.testSupport')
    return support.appearanceUtilStub(support.appearancePresetBoundaryMocks)
})
vi.mock('../storage/database.svelte', async () => {
    const support = await import('./appearancePresets.testSupport')
    return support.appearanceDatabaseStub(support.appearancePresetBoundaryMocks)
})

import { sideBarSize } from './guisize'
import {
    APPEARANCE_PRESET_FILE_TYPE,
    APPEARANCE_PRESET_FILE_VERSION,
    AppearancePresetImportError,
    MAX_APPEARANCE_BACKGROUND_BYTES,
    addAppearancePreset,
    commitAppearancePresetMutation,
    createAppearancePreset,
    deriveEffectiveAppearanceMirrors,
    downloadAppearancePreset,
    duplicateAppearancePreset,
    ensureAppearancePresets,
    flushActiveAppearancePreset,
    getAppearancePresetDownloadName,
    importAppearancePresetFile,
    moveAppearancePreset,
    normalizeAppearancePresetState,
    parseAppearancePresetImport,
    prepareImportedAppearanceState,
    removeAppearancePreset,
    renameAppearancePreset,
    selectAppearancePreset,
    serializeAppearancePresetForExport,
} from './appearancePresets'
import {
    LastPresetRemovalError,
    PresetListChangedError,
    capturePresetNames,
} from '../storage/presetWorkingSetOperations'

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
    runtimeMocks.currentDb = db
    return db
}

describe('appearancePresets', () => {
    beforeEach(() => {
        resetAppearancePresetBoundaryMocks(runtimeMocks)
        sideBarSize.set(0)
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
        expect(createAppearancePreset('ClampedLow', { radiusScale: -1 }).radiusScale).toBe(0)
        expect(createAppearancePreset('ClampedHigh', { radiusScale: 5 }).radiusScale).toBe(1.5)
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
            sideBarSize: 2,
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
        expect(document.documentElement.style.getPropertyValue('--risu-animation-speed')).toBe('0.2s')
        expect(document.documentElement.style.getPropertyValue('--risu-radius-scale')).toBe('1.25')
        expect(document.documentElement.style.getPropertyValue('--sidebar-size')).toBe('32rem')
        expect(get(sideBarSize)).toBe(2)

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

        // Moving an inactive entry from after active to before active shifts active index forward.
        expect(moveAppearancePreset(db, 3, 0)).toBe(true)
        expect(db.appearancePresetId).toBe(1)
        expect(db.appearancePresets[1].name).toBe('Second Renamed')

        // Moving an inactive entry from before active to after active shifts active index backward.
        expect(moveAppearancePreset(db, 0, 4)).toBe(true)
        expect(db.appearancePresetId).toBe(0)
        expect(db.appearancePresets[0].name).toBe('Second Renamed')

        // Removing an inactive entry before active shifts active index backward without changing mirrors.
        expect(moveAppearancePreset(db, 0, 2)).toBe(true)
        expect(db.appearancePresetId).toBe(1)
        expect(await removeAppearancePreset(db, 0)).toBe(true)
        expect(db.appearancePresetId).toBe(0)
        expect(db.appearancePresets[0].name).toBe('Second Renamed')

        // Removing the active preset switches to the next remaining preset and applies it.
        db.appearancePresets[1].customCSS = '.fallback {}'
        expect(await removeAppearancePreset(db, 0)).toBe(true)
        expect(db.appearancePresetId).toBe(0)
        expect(db.customCSS).toBe('.fallback {}')

        // Removing the final remaining preset is rejected with LastPresetRemovalError.
        await removeAppearancePreset(db, 1)
        expect(db.appearancePresets).toHaveLength(1)
        await expect(removeAppearancePreset(db, 0)).rejects.toBeInstanceOf(LastPresetRemovalError)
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
        expect(imported.colorScheme.bgcolor).toBe('#101010')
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

    it('derives remote preset updates onto mirrors so the next flush does not overwrite them with stale local fields', () => {
        const db = makeDb({ theme: 'waifu', customCSS: '.local {}' })
        addAppearancePreset(db, 'Remote Night')
        db.appearancePresets[1].theme = 'aurora'
        db.appearancePresets[1].customCSS = '.remote-night {}'
        deriveEffectiveAppearanceMirrors(db)

        // Simulate a remote LWW sync switching selection and editing preset fields without flushing stale local mirrors over it.
        db.appearancePresetId = 1
        deriveEffectiveAppearanceMirrors(db)

        expect(db.theme).toBe('aurora')
        expect(db.customCSS).toBe('.remote-night {}')
        expect(flushActiveAppearancePreset(db)).toBe(false)
        expect(db.appearancePresets[1].theme).toBe('aurora')
        expect(db.appearancePresets[1].customCSS).toBe('.remote-night {}')

        // Remote edit to the active preset itself is kept when local mirrors were untouched.
        db.appearancePresets[1].customCSS = '.remote-v2 {}'
        expect(flushActiveAppearancePreset(db)).toBe(false)
        expect(deriveEffectiveAppearanceMirrors(db)).toBe(true)
        expect(db.customCSS).toBe('.remote-v2 {}')
    })

    it('attributes preceding local edits to the previously mirrored preset when appearancePresetId changes out of band', () => {
        const db = makeDb({ theme: 'waifu', customCSS: '.first {}' })
        addAppearancePreset(db, 'Second')
        db.appearancePresets[1].theme = 'aurora'
        db.appearancePresets[1].customCSS = '.second {}'
        deriveEffectiveAppearanceMirrors(db)

        // Local edit on preset 0, followed by an out-of-band selection change to preset 1.
        db.customCSS = '.first-edited {}'
        db.appearancePresetId = 1

        // Flushing attributes the edit to preset 0 (tracked by ID), never clobbering preset 1.
        expect(flushActiveAppearancePreset(db)).toBe(true)
        expect(db.appearancePresets[0].customCSS).toBe('.first-edited {}')
        expect(db.appearancePresets[1].customCSS).toBe('.second {}')

        deriveEffectiveAppearanceMirrors(db)
        expect(db.theme).toBe('aurora')
        expect(db.customCSS).toBe('.second {}')
    })

    it('preserves preset object identity across normalize and flush and prepares imported identity state', () => {
        const db = makeDb({ customCSS: '.before {}' })
        const originalRef = db.appearancePresets[0]
        const originalId = originalRef.id

        normalizeAppearancePresetState(db)
        expect(db.appearancePresets[0]).toBe(originalRef)
        expect(db.appearancePresets[0].id).toBe(originalId)

        db.customCSS = '.after {}'
        expect(flushActiveAppearancePreset(db)).toBe(true)
        expect(db.appearancePresets[0]).toBe(originalRef)
        expect(db.appearancePresets[0].customCSS).toBe('.after {}')

        // Imported backups assign unique IDs, resolve UUID selection, and keep materialized presets
        // authoritative over loose root display fields (Option 2).
        const imported = {
            ...db,
            customCSS: '.from-legacy-save {}',
            appearancePresets: [
                { id: 'dup', name: 'A', customCSS: '.preset-a {}' },
                { id: 'dup', name: 'B', customCSS: '.preset-b {}' },
            ],
            appearancePresetId: 0,
        } as unknown as Database
        prepareImportedAppearanceState(imported)
        expect(imported.appearancePresets[0].id).not.toBe(imported.appearancePresets[1].id)
        expect(imported.appearancePresets[0].customCSS).toBe('.preset-a {}')

        const importedByUuid = {
            ...db,
            appearancePresets: [
                { id: 'preset-a', name: 'A', customCSS: '.preset-a {}' },
                { id: 'preset-b', name: 'B', customCSS: '.preset-b {}' },
            ],
            appearancePresetId: 'preset-b',
        } as unknown as Database
        prepareImportedAppearanceState(importedByUuid)
        expect(importedByUuid.appearancePresetId).toBe(1)

        // Calling prepareImportedAppearanceState on a previously tracked db clears stale tracking
        // so a subsequent flush does not write pre-import root values into the previously tracked preset.
        db.appearancePresets = [
            createAppearancePreset('TrackedA', { id: originalId, customCSS: '.imported-a {}' }),
            createAppearancePreset('TrackedB', { id: 'preset-b', customCSS: '.imported-b {}' }),
        ]
        ;(db as unknown as { appearancePresetId: unknown }).appearancePresetId = 'preset-b'
        db.customCSS = '.stale-before-import {}'
        prepareImportedAppearanceState(db)
        expect(db.appearancePresetId).toBe(1)
        flushActiveAppearancePreset(db)
        expect(db.appearancePresets[0].customCSS).toBe('.imported-a {}')
    })

    it('rejects preset mutations when expectedNames no longer matches the list', async () => {
        const db = makeDb()
        addAppearancePreset(db, 'Second')
        const stale = capturePresetNames(db.appearancePresets)
        db.appearancePresets[1].name = 'Changed Remotely'

        expect(() => renameAppearancePreset(db, 1, 'Mine', stale)).toThrow(PresetListChangedError)
        expect(() => duplicateAppearancePreset(db, 1, ' (Copy)', stale)).toThrow(PresetListChangedError)
        expect(() => moveAppearancePreset(db, 0, 2, stale)).toThrow(PresetListChangedError)
        await expect(selectAppearancePreset(db, 1, stale)).rejects.toBeInstanceOf(PresetListChangedError)
        await expect(removeAppearancePreset(db, 1, stale)).rejects.toBeInstanceOf(PresetListChangedError)
        await expect(downloadAppearancePreset(db, 1, stale)).rejects.toBeInstanceOf(PresetListChangedError)
    })

    it('fails export when customBackground cannot be read or exceeds the size limit, and honors save cancel', async () => {
        expect(MAX_APPEARANCE_BACKGROUND_BYTES).toBe(25 * 1024 * 1024)
        const db = makeDb({ customBackground: 'assets/missing.png' })

        await expect(serializeAppearancePresetForExport(db.appearancePresets[0])).rejects.toThrow()
        await expect(serializeAppearancePresetForExport(db.appearancePresets[0], async () => null)).rejects.toThrow()
        await expect(serializeAppearancePresetForExport(db.appearancePresets[0], async () => new Uint8Array())).rejects.toThrow()

        runtimeMocks.readImage.mockRejectedValueOnce(new Error('ENOENT'))
        await expect(downloadAppearancePreset(db, 0)).rejects.toThrow('ENOENT')

        const smallLimit = 16 // 16 % 3 === 1, exercises `==` base64 padding like 25 MiB.
        const tooLarge = new Uint8Array(smallLimit + 1)
        tooLarge.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
        await expect(
            serializeAppearancePresetForExport(db.appearancePresets[0], async () => tooLarge, {
                maxBackgroundBytes: smallLimit,
            }),
        ).rejects.toThrow(/maximum allowed size/i)

        runtimeMocks.downloadFile.mockResolvedValueOnce(false)
        await expect(downloadAppearancePreset(db, 0)).resolves.toBeNull()

        runtimeMocks.downloadFile.mockResolvedValueOnce(true)
        await expect(downloadAppearancePreset(db, 0)).resolves.toBe('Default')
    })

    it('rejects oversized or unsavable background images on import with typed error codes and maps messages', async () => {
        const db = makeDb({ customBackground: 'assets/exact.png' })
        const smallLimit = 16
        const exactLimit = new Uint8Array(smallLimit)
        exactLimit.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
        const exportedExact = await serializeAppearancePresetForExport(db.appearancePresets[0], async () => exactLimit, {
            maxBackgroundBytes: smallLimit,
        })
        const restoredExact = await parseAppearancePresetImport(
            exportedExact,
            async (bytes) => {
                expect(bytes.byteLength).toBe(smallLimit)
                return 'assets/exact.png'
            },
            { maxBackgroundBytes: smallLimit },
        )
        expect(restoredExact.customBackground).toBe('assets/exact.png')

        await expect(
            parseAppearancePresetImport(exportedExact, async () => 'assets/x.png', {
                maxBackgroundBytes: smallLimit - 1,
            }),
        ).rejects.toMatchObject({ code: 'background-too-large' })
        await expect(parseAppearancePresetImport(exportedExact)).rejects.toMatchObject({
            code: 'background-save-failed',
        })
        await expect(parseAppearancePresetImport(exportedExact, async () => '')).rejects.toMatchObject({
            code: 'background-save-failed',
        })
        await expect(
            parseAppearancePresetImport(exportedExact, async () => {
                throw new Error('disk full')
            }),
        ).rejects.toBeInstanceOf(AppearancePresetImportError)
        await expect(parseAppearancePresetImport('{not-json')).rejects.toMatchObject({ code: 'invalid-file' })
    })

    it('rolls back in-memory preset state and runtime effects when persistence commit fails, and re-reads live db after async import', async () => {
        const db = makeDb({ theme: 'waifu', customCSS: '.original {}', radiusScale: 0.75, animationSpeed: 0.4, sideBarSize: 0 })
        addAppearancePreset(db, 'Second')
        db.appearancePresets[1].theme = 'aurora'
        db.appearancePresets[1].customCSS = '.second {}'
        db.appearancePresets[1].radiusScale = 1.5
        db.appearancePresets[1].animationSpeed = 0.1
        db.appearancePresets[1].sideBarSize = 3

        await expect(
            commitAppearancePresetMutation(
                db,
                'appearance-preset-select',
                () => selectAppearancePreset(db, 1),
                async () => {
                    throw new Error('commit failed')
                },
            ),
        ).rejects.toThrow('commit failed')

        expect(db.appearancePresetId).toBe(0)
        expect(db.theme).toBe('waifu')
        expect(db.customCSS).toBe('.original {}')
        expect(document.documentElement.style.getPropertyValue('--risu-radius-scale')).toBe('0.75')
        expect(document.documentElement.style.getPropertyValue('--risu-animation-speed')).toBe('0.4s')
        expect(document.documentElement.style.getPropertyValue('--sidebar-size')).toBe('24rem')
        expect(get(sideBarSize)).toBe(0)

        // Tracking identity state must also roll back to preset 0 so subsequent edits flush into First, not Second.
        db.customCSS = '.edited-after-rollback {}'
        flushActiveAppearancePreset(db)
        expect(db.appearancePresets[0].customCSS).toBe('.edited-after-rollback {}')
        expect(db.appearancePresets[1].customCSS).toBe('.second {}')

        // Re-reads live database after awaiting file selection so a replaced DB receives the import.
        let liveDb = makeDb({ customCSS: '.stale-db {}' })
        const replacementDb = makeDb({ customCSS: '.fresh-db {}' })
        const payload = await serializeAppearancePresetForExport(
            createAppearancePreset('Imported Live', { customCSS: '.imported {}' }),
        )
        runtimeMocks.selectSingleFile.mockImplementationOnce(async () => {
            liveDb = replacementDb
            runtimeMocks.currentDb = replacementDb
            return { name: 'preset.json', data: new TextEncoder().encode(payload) }
        })
        const imported = await importAppearancePresetFile(
            () => liveDb,
            async () => undefined,
        )
        expect(imported?.name).toBe('Imported Live')
        expect(replacementDb.appearancePresets.map((p) => p.name)).toContain('Imported Live')
    })
})
