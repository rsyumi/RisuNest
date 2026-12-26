import type { Database } from '../storage/database.svelte'
import type { ColorScheme } from './colorscheme'
import { safeStructuredClone } from '../safeStructuredClone'

export interface AppearanceCustomTextTheme {
    FontColorStandard: string
    FontColorBold: string
    FontColorItalic: string
    FontColorItalicBold: string
    FontColorQuote1: string
    FontColorQuote2: string
}

export interface AppearancePreset {
    name: string
    theme: string
    guiHTML: string
    customCSS: string
    waifuWidth: number
    waifuWidth2: number
    colorSchemeName: string
    colorScheme: ColorScheme
    customColorScheme: ColorScheme
    textTheme: string
    customTextTheme: AppearanceCustomTextTheme
    font: string
    customFont: string
    radiusScale: number
    customBackground: string
    roundIcons: boolean
    textScreenColor: string | null
    textBorder: boolean
    textScreenRounded: boolean
    textScreenBorder: string | null
    unformatQuotes: boolean
    blockquoteStyling: boolean
    customQuotes: boolean
    customQuotesData: [string, string, string, string]
    zoomsize: number
    lineHeight: number
    iconsize: number
    textAreaSize: number
    textAreaTextSize: number
    sideBarSize: number
    assetWidth: number
    animationSpeed: number
    menuSideBar: boolean
    betaMobileGUI: boolean
    useLegacyGUI: boolean
}

export type AppearancePresetField = Exclude<keyof AppearancePreset, 'name'>

export const APPEARANCE_PRESET_FIELDS: readonly AppearancePresetField[] = [
    'theme',
    'guiHTML',
    'customCSS',
    'waifuWidth',
    'waifuWidth2',
    'colorSchemeName',
    'colorScheme',
    'customColorScheme',
    'textTheme',
    'customTextTheme',
    'font',
    'customFont',
    'radiusScale',
    'customBackground',
    'roundIcons',
    'textScreenColor',
    'textBorder',
    'textScreenRounded',
    'textScreenBorder',
    'unformatQuotes',
    'blockquoteStyling',
    'customQuotes',
    'customQuotesData',
    'zoomsize',
    'lineHeight',
    'iconsize',
    'textAreaSize',
    'textAreaTextSize',
    'sideBarSize',
    'assetWidth',
    'animationSpeed',
    'menuSideBar',
    'betaMobileGUI',
    'useLegacyGUI',
] as const

export const APPEARANCE_PRESET_FIELD_SET: ReadonlySet<string> = new Set(APPEARANCE_PRESET_FIELDS)

export const APPEARANCE_PRESET_FILE_VERSION = 1
export const APPEARANCE_PRESET_FILE_TYPE = 'risunest-appearance-preset'
const MAX_IMPORTED_BACKGROUND_BYTES = 25 * 1024 * 1024
const RADIUS_MIN = 0
const RADIUS_MAX = 1.5

export interface ExportedAppearanceBackground {
    mime: string
    dataBase64: string
}

export interface AppearancePresetExportFile {
    version: typeof APPEARANCE_PRESET_FILE_VERSION
    type: typeof APPEARANCE_PRESET_FILE_TYPE
    preset: AppearancePreset
    backgroundImage?: ExportedAppearanceBackground
}

export interface AppearancePresetStateLike {
    appearancePresets?: unknown[]
    appearancePresetId?: number
    theme?: string
    guiHTML?: string
    customCSS?: string
    waifuWidth?: number
    waifuWidth2?: number
    colorSchemeName?: string
    colorScheme?: ColorScheme
    customColorScheme?: ColorScheme
    textTheme?: string
    customTextTheme?: Partial<AppearanceCustomTextTheme>
    font?: string
    customFont?: string
    radiusScale?: number
    customBackground?: string
    roundIcons?: boolean
    textScreenColor?: string | null
    textBorder?: boolean
    textScreenRounded?: boolean
    textScreenBorder?: string | null
    unformatQuotes?: boolean
    blockquoteStyling?: boolean
    customQuotes?: boolean
    customQuotesData?: [string, string, string, string] | string[]
    zoomsize?: number
    lineHeight?: number
    iconsize?: number
    textAreaSize?: number
    textAreaTextSize?: number
    sideBarSize?: number
    assetWidth?: number
    animationSpeed?: number
    menuSideBar?: boolean
    betaMobileGUI?: boolean
    useLegacyGUI?: boolean
}

export const DEFAULT_APPEARANCE_COLOR_SCHEME: ColorScheme = {
    bgcolor: '#282a36',
    darkbg: '#21222c',
    borderc: '#6272a4',
    selected: '#44475a',
    draculared: '#ff5555',
    textcolor: '#f8f8f2',
    textcolor2: '#64748b',
    darkBorderc: '#4b5563',
    darkbutton: '#374151',
    type: 'dark',
}

const DEFAULT_COLOR_SCHEME = DEFAULT_APPEARANCE_COLOR_SCHEME

const DEFAULT_CUSTOM_TEXT_THEME: AppearanceCustomTextTheme = {
    FontColorStandard: '#f8f8f2',
    FontColorBold: '#f8f8f2',
    FontColorItalic: '#8C8D93',
    FontColorItalicBold: '#8C8D93',
    FontColorQuote1: '#8BE9FD',
    FontColorQuote2: '#FFB86C',
}

const DEFAULT_QUOTES_DATA: readonly [string, string, string, string] = ['\u201c', '\u201d', '\u2018', '\u2019']

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown, fallback: string): string {
    return typeof value === 'string' ? value : fallback
}

function asNullableColor(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null
}

function asBoolean(value: unknown, fallback: boolean): boolean {
    return typeof value === 'boolean' ? value : fallback
}

function asFiniteNumber(value: unknown, fallback: number, min?: number, max?: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
    let next = value
    if (min !== undefined && next < min) next = min
    if (max !== undefined && next > max) next = max
    return next
}

function normalizeColorScheme(value: unknown, fallback: ColorScheme = DEFAULT_COLOR_SCHEME): ColorScheme {
    if (!isRecord(value)) return safeStructuredClone(fallback)
    return {
        bgcolor: asString(value.bgcolor, fallback.bgcolor),
        darkbg: asString(value.darkbg, fallback.darkbg),
        borderc: asString(value.borderc, fallback.borderc),
        selected: asString(value.selected, fallback.selected),
        draculared: asString(value.draculared, fallback.draculared),
        textcolor: asString(value.textcolor, fallback.textcolor),
        textcolor2: asString(value.textcolor2, fallback.textcolor2),
        darkBorderc: asString(value.darkBorderc, fallback.darkBorderc),
        darkbutton: asString(value.darkbutton, fallback.darkbutton),
        type: value.type === 'light' ? 'light' : value.type === 'dark' ? 'dark' : fallback.type,
    }
}

function normalizeCustomTextTheme(value: unknown): AppearanceCustomTextTheme {
    if (!isRecord(value)) return { ...DEFAULT_CUSTOM_TEXT_THEME }
    return {
        FontColorStandard: asString(value.FontColorStandard, DEFAULT_CUSTOM_TEXT_THEME.FontColorStandard),
        FontColorBold: asString(value.FontColorBold, DEFAULT_CUSTOM_TEXT_THEME.FontColorBold),
        FontColorItalic: asString(value.FontColorItalic, DEFAULT_CUSTOM_TEXT_THEME.FontColorItalic),
        FontColorItalicBold: asString(value.FontColorItalicBold, DEFAULT_CUSTOM_TEXT_THEME.FontColorItalicBold),
        FontColorQuote1: asString(value.FontColorQuote1, DEFAULT_CUSTOM_TEXT_THEME.FontColorQuote1),
        FontColorQuote2: asString(value.FontColorQuote2, DEFAULT_CUSTOM_TEXT_THEME.FontColorQuote2),
    }
}

function normalizeQuotesData(value: unknown): [string, string, string, string] {
    if (!Array.isArray(value)) return [...DEFAULT_QUOTES_DATA] as [string, string, string, string]
    return [
        asString(value[0], DEFAULT_QUOTES_DATA[0]),
        asString(value[1], DEFAULT_QUOTES_DATA[1]),
        asString(value[2], DEFAULT_QUOTES_DATA[2]),
        asString(value[3], DEFAULT_QUOTES_DATA[3]),
    ]
}

function normalizedPresetName(name: unknown, fallback: string): string {
    if (typeof name === 'string' && name.trim().length > 0) return name
    return fallback
}

export function createAppearancePreset(
    name = 'Default',
    source: Partial<AppearancePresetStateLike> = {},
): AppearancePreset {
    const colorSchemeName = asString(source.colorSchemeName, 'default')
    const colorScheme = normalizeColorScheme(source.colorScheme, DEFAULT_COLOR_SCHEME)
    const customColorScheme = normalizeColorScheme(
        source.customColorScheme,
        colorSchemeName === 'custom' ? colorScheme : DEFAULT_COLOR_SCHEME,
    )
    return {
        name: normalizedPresetName(name, 'Default'),
        theme: asString(source.theme, ''),
        guiHTML: asString(source.guiHTML, ''),
        customCSS: asString(source.customCSS, ''),
        waifuWidth: asFiniteNumber(source.waifuWidth, 100),
        waifuWidth2: asFiniteNumber(source.waifuWidth2, 100),
        colorSchemeName,
        colorScheme: colorSchemeName === 'custom' ? safeStructuredClone(customColorScheme) : colorScheme,
        customColorScheme,
        textTheme: asString(source.textTheme, 'standard'),
        customTextTheme: normalizeCustomTextTheme(source.customTextTheme),
        font: asString(source.font, 'default'),
        customFont: asString(source.customFont, ''),
        radiusScale: asFiniteNumber(source.radiusScale, 1, RADIUS_MIN, RADIUS_MAX),
        customBackground: asString(source.customBackground, ''),
        roundIcons: asBoolean(source.roundIcons, false),
        textScreenColor: asNullableColor(source.textScreenColor),
        textBorder: asBoolean(source.textBorder, false),
        textScreenRounded: asBoolean(source.textScreenRounded, false),
        textScreenBorder: asNullableColor(source.textScreenBorder),
        unformatQuotes: asBoolean(source.unformatQuotes, false),
        blockquoteStyling: asBoolean(source.blockquoteStyling, false),
        customQuotes: asBoolean(source.customQuotes, false),
        customQuotesData: normalizeQuotesData(source.customQuotesData),
        zoomsize: asFiniteNumber(source.zoomsize, 100),
        lineHeight: asFiniteNumber(source.lineHeight, 1.25),
        iconsize: asFiniteNumber(source.iconsize, 100),
        textAreaSize: asFiniteNumber(source.textAreaSize, 0),
        textAreaTextSize: asFiniteNumber(source.textAreaTextSize, 0),
        sideBarSize: asFiniteNumber(source.sideBarSize, 0),
        assetWidth: asFiniteNumber(source.assetWidth, -1),
        animationSpeed: asFiniteNumber(source.animationSpeed, 0.4),
        menuSideBar: asBoolean(source.menuSideBar, false),
        betaMobileGUI: asBoolean(source.betaMobileGUI, false),
        useLegacyGUI: asBoolean(source.useLegacyGUI, false),
    }
}

export function captureAppearancePresetFromDatabase(
    db: AppearancePresetStateLike,
    name = 'Default',
): AppearancePreset {
    return createAppearancePreset(name, db)
}

function appearancePresetsEqual(left: AppearancePreset, right: AppearancePreset): boolean {
    return JSON.stringify(left) === JSON.stringify(right)
}

/**
 * Ensures `appearancePresets` is a normalized array and `appearancePresetId` is in range.
 * An empty array stays empty (lazy initialization) so untouched databases incur no cross-field
 * writes or extra storage until the user creates, renames, duplicates, or imports a preset.
 */
export function normalizeAppearancePresetState<T extends AppearancePresetStateLike>(state: T): T {
    if (!Array.isArray(state.appearancePresets) || state.appearancePresets.length === 0) {
        state.appearancePresets = []
        state.appearancePresetId = 0
        return state
    }

    state.appearancePresets = state.appearancePresets.map((preset, index) => {
        const record = isRecord(preset) ? (preset as Partial<AppearancePresetStateLike> & { name?: unknown }) : {}
        const fallbackName = index === 0 ? 'Default' : `Preset ${index + 1}`
        return createAppearancePreset(normalizedPresetName(record.name, fallbackName), record)
    })

    const requested =
        typeof state.appearancePresetId === 'number' && Number.isInteger(state.appearancePresetId)
            ? state.appearancePresetId
            : 0
    state.appearancePresetId = Math.min(Math.max(requested, 0), state.appearancePresets.length - 1)
    return state
}

/**
 * Materializes the initial `Default` preset from the current database display fields when the
 * preset list is still empty.
 */
export function ensureAppearancePresets<T extends AppearancePresetStateLike>(state: T): AppearancePreset[] {
    normalizeAppearancePresetState(state)
    const list = state.appearancePresets as AppearancePreset[]
    if (list.length === 0) {
        list.push(captureAppearancePresetFromDatabase(state, 'Default'))
        state.appearancePresetId = 0
    }
    return list
}

/**
 * Flushes live edits made on `db`'s appearance fields back into the active preset.
 * No-ops when no presets have been materialized yet so unused databases avoid extra root writes.
 * Returns true if the active preset changed.
 */
export function flushActiveAppearancePreset(db: AppearancePresetStateLike): boolean {
    if (!Array.isArray(db.appearancePresets) || db.appearancePresets.length === 0) {
        return false
    }
    const index =
        typeof db.appearancePresetId === 'number' && Number.isInteger(db.appearancePresetId)
            ? Math.min(Math.max(db.appearancePresetId, 0), db.appearancePresets.length - 1)
            : 0
    if (db.appearancePresetId !== index) {
        db.appearancePresetId = index
    }
    const current = db.appearancePresets[index]
    const currentName = isRecord(current) ? normalizedPresetName(current.name, index === 0 ? 'Default' : `Preset ${index + 1}`) : 'Default'
    const normalizedCurrent = createAppearancePreset(currentName, isRecord(current) ? (current as Partial<AppearancePresetStateLike>) : {})
    const captured = captureAppearancePresetFromDatabase(db, currentName)
    if (appearancePresetsEqual(normalizedCurrent, captured)) {
        return false
    }
    db.appearancePresets[index] = captured
    return true
}

/**
 * Applies a preset's appearance fields onto `db` in place.
 */
export function applyAppearancePresetToDatabase(db: AppearancePresetStateLike, preset: AppearancePreset): void {
    const normalized = createAppearancePreset(preset.name, preset)
    db.theme = normalized.theme
    db.guiHTML = normalized.guiHTML
    db.customCSS = normalized.customCSS
    db.waifuWidth = normalized.waifuWidth
    db.waifuWidth2 = normalized.waifuWidth2
    db.colorSchemeName = normalized.colorSchemeName
    db.colorScheme = safeStructuredClone(normalized.colorScheme)
    db.customColorScheme = safeStructuredClone(normalized.customColorScheme)
    db.textTheme = normalized.textTheme
    db.customTextTheme = safeStructuredClone(normalized.customTextTheme)
    db.font = normalized.font
    db.customFont = normalized.customFont
    db.radiusScale = normalized.radiusScale
    db.customBackground = normalized.customBackground
    db.roundIcons = normalized.roundIcons
    db.textScreenColor = normalized.textScreenColor
    db.textBorder = normalized.textBorder
    db.textScreenRounded = normalized.textScreenRounded
    db.textScreenBorder = normalized.textScreenBorder
    db.unformatQuotes = normalized.unformatQuotes
    db.blockquoteStyling = normalized.blockquoteStyling
    db.customQuotes = normalized.customQuotes
    db.customQuotesData = [...normalized.customQuotesData] as [string, string, string, string]
    db.zoomsize = normalized.zoomsize
    db.lineHeight = normalized.lineHeight
    db.iconsize = normalized.iconsize
    db.textAreaSize = normalized.textAreaSize
    db.textAreaTextSize = normalized.textAreaTextSize
    db.sideBarSize = normalized.sideBarSize
    db.assetWidth = normalized.assetWidth
    db.animationSpeed = normalized.animationSpeed
    db.menuSideBar = normalized.menuSideBar
    db.betaMobileGUI = normalized.betaMobileGUI
    db.useLegacyGUI = normalized.useLegacyGUI
}

/**
 * Reapplies every runtime DOM/CSS effect driven by appearance settings.
 */
export async function applyAppearanceRuntimeEffects(): Promise<void> {
    const [
        { updateColorScheme, updateTextThemeAndCSS },
        { updateAnimationSpeed },
        { updateRadiusScale },
        { updateGuisize },
        { isThemeExcluded },
    ] = await Promise.all([
        import('./colorscheme'),
        import('./animation'),
        import('./radius'),
        import('./guisize'),
        import('./receivedDisplaySettings'),
    ])
    updateColorScheme()
    if (!isThemeExcluded()) {
        updateTextThemeAndCSS()
    }
    updateAnimationSpeed()
    updateRadiusScale()
    updateGuisize()
}

function getPresets(db: Database): AppearancePreset[] {
    return ensureAppearancePresets(db)
}

export async function selectAppearancePreset(db: Database, index: number): Promise<boolean> {
    const presets = getPresets(db)
    if (!Number.isInteger(index) || index < 0 || index >= presets.length) return false
    flushActiveAppearancePreset(db)
    const target = presets[index]
    if (!target) return false
    db.appearancePresetId = index
    applyAppearancePresetToDatabase(db, target)
    await applyAppearanceRuntimeEffects()
    return true
}

export function addAppearancePreset(db: Database, name = 'New Preset'): number {
    flushActiveAppearancePreset(db)
    const presets = getPresets(db)
    const created = createAppearancePreset(name)
    presets.push(created)
    return presets.length - 1
}

export function duplicateAppearancePreset(db: Database, index: number, copySuffix = ' (Copy)'): number {
    flushActiveAppearancePreset(db)
    const presets = getPresets(db)
    const source = presets[index]
    if (!source) return -1
    const duplicated = createAppearancePreset(`${source.name}${copySuffix}`, source)
    const insertAt = index + 1
    presets.splice(insertAt, 0, duplicated)
    if (db.appearancePresetId >= insertAt) {
        db.appearancePresetId += 1
    }
    return insertAt
}

export function renameAppearancePreset(db: Database, index: number, name: string): boolean {
    const trimmed = name.trim()
    if (!trimmed) return false
    const presets = getPresets(db)
    const target = presets[index]
    if (!target || target.name === trimmed) return false
    target.name = trimmed
    return true
}

export function moveAppearancePreset(db: Database, from: number, to: number): boolean {
    flushActiveAppearancePreset(db)
    const presets = getPresets(db)
    if (
        !Number.isInteger(from) ||
        !Number.isInteger(to) ||
        from < 0 ||
        from >= presets.length ||
        to < 0 ||
        to > presets.length ||
        to === from ||
        to === from + 1
    ) {
        return false
    }
    const activeIndex = db.appearancePresetId
    const [moved] = presets.splice(from, 1)
    const dest = to > from ? to - 1 : to
    presets.splice(dest, 0, moved)
    if (activeIndex === from) {
        db.appearancePresetId = dest
    } else if (activeIndex > from && activeIndex <= dest) {
        db.appearancePresetId = activeIndex - 1
    } else if (activeIndex < from && activeIndex >= dest) {
        db.appearancePresetId = activeIndex + 1
    }
    return true
}

export async function removeAppearancePreset(db: Database, index: number): Promise<boolean> {
    flushActiveAppearancePreset(db)
    const presets = getPresets(db)
    if (presets.length <= 1 || !Number.isInteger(index) || index < 0 || index >= presets.length) {
        return false
    }
    const removingActive = index === db.appearancePresetId
    presets.splice(index, 1)
    if (removingActive) {
        const nextIndex = Math.min(index, presets.length - 1)
        db.appearancePresetId = nextIndex
        applyAppearancePresetToDatabase(db, presets[nextIndex])
        await applyAppearanceRuntimeEffects()
    } else if (index < db.appearancePresetId) {
        db.appearancePresetId -= 1
    }
    return true
}

function bytesToBase64(bytes: Uint8Array): string {
    const chunkSize = 0x8000
    const parts: string[] = []
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const slice = bytes.subarray(offset, offset + chunkSize)
        parts.push(String.fromCharCode(...slice))
    }
    return btoa(parts.join(''))
}

function base64ToBytes(encoded: string): Uint8Array {
    const normalized = encoded.replace(/\s+/g, '')
    if (!normalized || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
        throw new Error('Invalid base64 background image data.')
    }
    const estimatedBytes = Math.floor((normalized.length * 3) / 4)
    if (estimatedBytes > MAX_IMPORTED_BACKGROUND_BYTES) {
        throw new Error('Background image exceeds maximum allowed size.')
    }
    const binary = atob(normalized)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i)
    }
    return bytes
}

function detectImageMime(bytes: Uint8Array): string {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
        return 'image/png'
    }
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return 'image/jpeg'
    }
    if (
        bytes.length >= 12 &&
        bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
        return 'image/webp'
    }
    if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
        return 'image/gif'
    }
    if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
        return 'image/avif'
    }
    return 'application/octet-stream'
}

export function getAppearancePresetDownloadName(name: string): string {
    const sanitized = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim()
    return `${sanitized.length > 0 ? sanitized : 'appearance-preset'}.json`
}

export async function serializeAppearancePresetForExport(
    preset: AppearancePreset,
    readBackgroundBytes?: (assetPath: string) => Promise<Uint8Array | null | undefined>,
): Promise<string> {
    const normalized = createAppearancePreset(preset.name, preset)
    const backgroundPath = normalized.customBackground
    normalized.customBackground = ''

    const payload: AppearancePresetExportFile = {
        version: APPEARANCE_PRESET_FILE_VERSION,
        type: APPEARANCE_PRESET_FILE_TYPE,
        preset: normalized,
    }

    if (backgroundPath && readBackgroundBytes) {
        const bytes = await readBackgroundBytes(backgroundPath)
        if (bytes && bytes.byteLength > 0) {
            payload.backgroundImage = {
                mime: detectImageMime(bytes),
                dataBase64: bytesToBase64(bytes),
            }
        }
    }

    return JSON.stringify(payload, null, 2)
}

export async function parseAppearancePresetImport(
    rawText: string,
    saveBackgroundBytes?: (bytes: Uint8Array) => Promise<string>,
): Promise<AppearancePreset> {
    let parsed: unknown
    try {
        parsed = JSON.parse(rawText)
    } catch {
        throw new Error('Invalid appearance preset file.')
    }

    if (
        !isRecord(parsed) ||
        parsed.type !== APPEARANCE_PRESET_FILE_TYPE ||
        parsed.version !== APPEARANCE_PRESET_FILE_VERSION ||
        !isRecord(parsed.preset)
    ) {
        throw new Error('Invalid appearance preset file.')
    }

    const rawPreset = parsed.preset as Partial<AppearancePresetStateLike> & { name?: unknown }
    const imported = createAppearancePreset(
        normalizedPresetName(rawPreset.name, 'Imported Preset'),
        rawPreset,
    )
    // Never accept an unverified internal asset path from an external file.
    imported.customBackground = ''

    if (parsed.backgroundImage !== undefined) {
        if (!isRecord(parsed.backgroundImage) || typeof parsed.backgroundImage.dataBase64 !== 'string') {
            throw new Error('Invalid background image in appearance preset file.')
        }
        const bytes = base64ToBytes(parsed.backgroundImage.dataBase64)
        if (bytes.byteLength > 0 && saveBackgroundBytes) {
            imported.customBackground = await saveBackgroundBytes(bytes)
        }
    }

    return imported
}

export async function downloadAppearancePreset(db: Database, index: number): Promise<string | null> {
    flushActiveAppearancePreset(db)
    const preset =
        Array.isArray(db.appearancePresets) && db.appearancePresets.length > 0
            ? db.appearancePresets[index]
            : index === 0
              ? captureAppearancePresetFromDatabase(db, 'Default')
              : undefined
    if (!preset) return null
    const [{ downloadFile, readImage }] = await Promise.all([import('../globalApi.svelte')])
    const json = await serializeAppearancePresetForExport(preset, async (assetPath) => {
        try {
            return await readImage(assetPath)
        } catch {
            return null
        }
    })
    await downloadFile(getAppearancePresetDownloadName(preset.name), json)
    return preset.name
}

export async function importAppearancePresetFile(db: Database): Promise<AppearancePreset | null> {
    const [{ BufferToText, selectSingleFile }, { saveImage }] = await Promise.all([
        import('../util'),
        import('../storage/database.svelte'),
    ])
    const selected = await selectSingleFile(['json'])
    if (!selected) return null
    const imported = await parseAppearancePresetImport(BufferToText(selected.data), (bytes) => saveImage(bytes))
    flushActiveAppearancePreset(db)
    const presets = getPresets(db)
    presets.push(imported)
    return imported
}
