import { v4 } from 'uuid'
import type { Database } from '../storage/database.svelte'
import type { ColorScheme } from './colorscheme'
import { safeStructuredClone } from '../safeStructuredClone'
import { canonicalClone, canonicalValuesEqual } from '../storage/saveCoordinatorHelpers'
import {
    LastPresetRemovalError,
    assertPresetNames,
    type PresetListExpectation,
} from '../storage/presetWorkingSetOperations'

export interface AppearanceCustomTextTheme {
    FontColorStandard: string
    FontColorBold: string
    FontColorItalic: string
    FontColorItalicBold: string
    FontColorQuote1: string
    FontColorQuote2: string
}

export interface AppearancePreset {
    id: string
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

export type AppearancePresetField = Exclude<keyof AppearancePreset, 'id' | 'name'>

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
export const MAX_APPEARANCE_BACKGROUND_BYTES = 25 * 1024 * 1024
const RADIUS_MIN = 0
const RADIUS_MAX = 1.5

export type AppearancePresetImportErrorCode =
    | 'invalid-file'
    | 'background-too-large'
    | 'background-save-failed'

export class AppearancePresetImportError extends Error {
    readonly code: AppearancePresetImportErrorCode

    constructor(code: AppearancePresetImportErrorCode, message: string, options?: { cause?: unknown }) {
        super(message, options)
        this.name = 'AppearancePresetImportError'
        this.code = code
    }
}

export interface AppearanceBackgroundSizeOptions {
    maxBackgroundBytes?: number
}

export interface ExportedAppearanceBackground {
    mime: string
    dataBase64: string
}

export interface AppearancePresetExportFile {
    version: typeof APPEARANCE_PRESET_FILE_VERSION
    type: typeof APPEARANCE_PRESET_FILE_TYPE
    preset: Omit<AppearancePreset, 'id'>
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

type Snapshot = Record<string, unknown>

interface AppearanceIdentityState {
    /** Stable ID of the appearance preset currently mirrored onto `db`'s display fields. */
    presetId: string | undefined
    /** Last flushed or derived mirror field values for `presetId`. */
    snapshot: Snapshot
    /** Copy of the inputs the mirrors were last derived from. */
    applied: unknown
}

const appearanceIdentityStates = new WeakMap<AppearancePresetStateLike, AppearanceIdentityState>()

const clone = <T>(value: T): T => (value === undefined ? value : safeStructuredClone(value))
const asRecord = (value: AppearancePresetStateLike): Snapshot => value as unknown as Snapshot
const equal = (left: unknown, right: unknown): boolean =>
    left === undefined || right === undefined ? left === right : canonicalValuesEqual(left, right)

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

function normalizedPresetId(id: unknown): string {
    return typeof id === 'string' && id.trim().length > 0 ? id : v4()
}

function snapshotPresetFields(source: AppearancePreset): Snapshot {
    const record = source as unknown as Snapshot
    return Object.fromEntries(APPEARANCE_PRESET_FIELDS.map((field) => [field, clone(record[field])]))
}

function snapshotLiveFields(db: AppearancePresetStateLike, fallback?: AppearancePreset): Snapshot {
    const normalized = createAppearancePreset('Default', db)
    const live = asRecord(db)
    const fallbackRecord = fallback as unknown as Snapshot | undefined
    const normalizedRecord = normalized as unknown as Snapshot
    return Object.fromEntries(
        APPEARANCE_PRESET_FIELDS.map((field) => {
            if (Object.hasOwn(live, field) && live[field] !== undefined) {
                return [field, clone(normalizedRecord[field])]
            }
            return [field, clone(fallbackRecord ? fallbackRecord[field] : normalizedRecord[field])]
        }),
    )
}

export function createAppearancePreset(
    name = 'Default',
    source: Partial<AppearancePresetStateLike> & { id?: unknown } = {},
): AppearancePreset {
    const colorSchemeName = asString(source.colorSchemeName, 'default')
    const colorScheme = normalizeColorScheme(
        colorSchemeName === 'custom' && !isRecord(source.colorScheme) ? source.customColorScheme : source.colorScheme,
    )
    const customColorScheme = normalizeColorScheme(
        source.customColorScheme,
        colorSchemeName === 'custom' ? colorScheme : DEFAULT_COLOR_SCHEME,
    )
    return {
        id: normalizedPresetId(source.id),
        name: normalizedPresetName(name, 'Default'),
        theme: asString(source.theme, ''),
        guiHTML: asString(source.guiHTML, ''),
        customCSS: asString(source.customCSS, ''),
        waifuWidth: asFiniteNumber(source.waifuWidth, 100),
        waifuWidth2: asFiniteNumber(source.waifuWidth2, 100),
        colorSchemeName,
        colorScheme,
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

/**
 * Ensures `appearancePresets` is a normalized array and `appearancePresetId` is in range.
 * Mutates valid preset entries in place to preserve object references for reactive views and
 * drag-and-drop identity checks. An empty array stays empty (lazy initialization) so untouched
 * databases incur no cross-field writes or extra storage until the user creates, renames,
 * duplicates, or imports a preset.
 */
export function normalizeAppearancePresetState<T extends AppearancePresetStateLike>(state: T): T {
    if (!Array.isArray(state.appearancePresets) || state.appearancePresets.length === 0) {
        if (!Array.isArray(state.appearancePresets) || state.appearancePresets.length !== 0) {
            state.appearancePresets = []
        }
        if (state.appearancePresetId !== 0) {
            state.appearancePresetId = 0
        }
        return state
    }

    const usedIds = new Set<string>()
    for (let index = 0; index < state.appearancePresets.length; index++) {
        const raw = state.appearancePresets[index]
        const fallbackName = index === 0 ? 'Default' : `Preset ${index + 1}`
        const record = isRecord(raw) ? (raw as Partial<AppearancePresetStateLike> & { id?: unknown; name?: unknown }) : {}
        const normalized = createAppearancePreset(normalizedPresetName(record.name, fallbackName), record)
        if (usedIds.has(normalized.id)) {
            normalized.id = v4()
        }
        usedIds.add(normalized.id)

        if (!isRecord(raw)) {
            state.appearancePresets[index] = normalized
            continue
        }

        if (raw.id !== normalized.id) raw.id = normalized.id
        if (raw.name !== normalized.name) raw.name = normalized.name
        const normalizedRecord = normalized as unknown as Snapshot
        for (const field of APPEARANCE_PRESET_FIELDS) {
            if (!equal(raw[field], normalizedRecord[field])) {
                raw[field] = clone(normalizedRecord[field])
            }
        }
    }

    const presets = state.appearancePresets as AppearancePreset[]
    const rawSelection: unknown = state.appearancePresetId
    let requested = 0
    if (typeof rawSelection === 'string') {
        requested = Math.max(0, presets.findIndex((preset) => preset.id === rawSelection))
    } else if (typeof rawSelection === 'number' && Number.isInteger(rawSelection)) {
        requested = rawSelection
    }
    const clamped = Math.min(Math.max(requested, 0), presets.length - 1)
    if (state.appearancePresetId !== clamped) {
        state.appearancePresetId = clamped
    }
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
        const created = captureAppearancePresetFromDatabase(state, 'Default')
        list.push(created)
        state.appearancePresetId = 0
        const presetFields = snapshotPresetFields(created)
        appearanceIdentityStates.set(state, {
            presetId: created.id,
            snapshot: presetFields,
            applied: canonicalClone({ id: created.id, preset: presetFields }),
        })
    }
    return list
}

function getOrCreateAppearanceIdentityState(
    db: AppearancePresetStateLike,
    activePreset: AppearancePreset,
    initializeSnapshotFromPreset: boolean,
): AppearanceIdentityState {
    let current = appearanceIdentityStates.get(db)
    if (!current) {
        current = {
            presetId: activePreset.id,
            snapshot: initializeSnapshotFromPreset
                ? snapshotPresetFields(activePreset)
                : snapshotLiveFields(db, activePreset),
            applied: undefined,
        }
        appearanceIdentityStates.set(db, current)
    }
    return current
}

/**
 * Flushes only locally edited appearance fields on `db` back into the preset tracked as currently
 * mirrored (by stable ID, not blindly by `appearancePresetId`), mutating fields in place.
 * No-ops when no presets have been materialized yet so unused databases avoid extra root writes.
 * Returns true if the tracked preset changed.
 */
export function flushActiveAppearancePreset(db: AppearancePresetStateLike): boolean {
    if (!Array.isArray(db.appearancePresets) || db.appearancePresets.length === 0) {
        return false
    }
    normalizeAppearancePresetState(db)
    const presets = db.appearancePresets as AppearancePreset[]
    const activePreset = presets[db.appearancePresetId ?? 0]
    if (!activePreset) return false

    const current = getOrCreateAppearanceIdentityState(db, activePreset, true)
    const target = current.presetId ? presets.find((preset) => preset.id === current.presetId) : undefined
    if (!target) return false

    const liveFields = snapshotLiveFields(db, target)
    const targetRecord = target as unknown as Snapshot
    let changed = false
    for (const field of APPEARANCE_PRESET_FIELDS) {
        const value = liveFields[field]
        if (!equal(value, current.snapshot[field])) {
            targetRecord[field] = clone(value)
            current.snapshot[field] = clone(value)
            changed = true
        }
    }
    if (changed) {
        current.applied = canonicalClone({ id: target.id, preset: snapshotPresetFields(target) })
    }
    return changed
}

/**
 * Derives `db`'s display mirror fields from the currently selected appearance preset when presets
 * are materialized, matching how `deriveEffectivePresetMirrors` prevents remote or out-of-band
 * preset changes from being overwritten by stale local mirrors on the next capture.
 * Returns true if any mirror field on `db` changed.
 */
export function deriveEffectiveAppearanceMirrors(db: AppearancePresetStateLike): boolean {
    normalizeAppearancePresetState(db)
    if (!Array.isArray(db.appearancePresets) || db.appearancePresets.length === 0) {
        appearanceIdentityStates.delete(db)
        return false
    }

    const presets = db.appearancePresets as AppearancePreset[]
    const preset = presets[db.appearancePresetId ?? 0]
    if (!preset) {
        appearanceIdentityStates.delete(db)
        return false
    }

    const current = getOrCreateAppearanceIdentityState(db, preset, false)
    const presetFields = snapshotPresetFields(preset)
    const applied = { id: preset.id, preset: presetFields }
    const live = asRecord(db)

    if (
        equal(applied, current.applied) &&
        APPEARANCE_PRESET_FIELDS.every((field) => equal(live[field], current.snapshot[field]))
    ) {
        current.presetId = preset.id
        return false
    }

    let changed = false
    for (const field of APPEARANCE_PRESET_FIELDS) {
        const nextValue = presetFields[field]
        if (!equal(live[field], nextValue)) {
            live[field] = clone(nextValue)
            changed = true
        }
    }
    current.presetId = preset.id
    current.applied = canonicalClone(applied)
    current.snapshot = presetFields
    return changed
}

/**
 * Returns the stable ID of the currently tracked or selected appearance preset when presets are
 * materialized, or `undefined` when no presets exist yet.
 */
export function getTrackedAppearancePresetId(db: AppearancePresetStateLike): string | undefined {
    if (!Array.isArray(db.appearancePresets) || db.appearancePresets.length === 0) {
        return undefined
    }
    const presets = db.appearancePresets as AppearancePreset[]
    const trackedId = appearanceIdentityStates.get(db)?.presetId
    if (trackedId && presets.some((preset) => preset?.id === trackedId)) {
        return trackedId
    }
    const rawSelection: unknown = db.appearancePresetId
    if (typeof rawSelection === 'string') {
        return presets.find((preset) => preset?.id === rawSelection)?.id ?? presets[0]?.id
    }
    const index =
        typeof rawSelection === 'number' && Number.isInteger(rawSelection)
            ? Math.min(Math.max(rawSelection, 0), presets.length - 1)
            : 0
    return presets[index]?.id
}

/** Upstream clients edit root display settings. Only an import adopts those edits into a preset. */
export function prepareImportedAppearanceState(db: AppearancePresetStateLike): void {
    appearanceIdentityStates.delete(db)
    if (!Array.isArray(db.appearancePresets)) return
    normalizeAppearancePresetState(db)
    const selected = db.appearancePresets[db.appearancePresetId ?? 0] as AppearancePreset | undefined
    if (selected) Object.assign(selected, snapshotLiveFields(db, selected))
}

/**
 * Applies a preset's appearance fields onto `db` in place.
 */
export function applyAppearancePresetToDatabase(db: AppearancePresetStateLike, preset: AppearancePreset): void {
    const normalized = createAppearancePreset(preset.name, preset)
    const live = asRecord(db)
    const record = normalized as unknown as Snapshot
    for (const field of APPEARANCE_PRESET_FIELDS) {
        live[field] = clone(record[field])
    }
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

function assertExpectedPresets(db: AppearancePresetStateLike, expectedNames?: PresetListExpectation): void {
    if (!expectedNames) return
    const current = Array.isArray(db.appearancePresets) ? (db.appearancePresets as AppearancePreset[]) : []
    assertPresetNames(current, expectedNames)
}

function getPresets(db: Database): AppearancePreset[] {
    return ensureAppearancePresets(db)
}

export async function selectAppearancePreset(
    db: Database,
    index: number,
    expectedNames?: PresetListExpectation,
): Promise<boolean> {
    assertExpectedPresets(db, expectedNames)
    flushActiveAppearancePreset(db)
    const presets = getPresets(db)
    if (!Number.isInteger(index) || index < 0 || index >= presets.length) return false
    const target = presets[index]
    if (!target) return false
    db.appearancePresetId = index
    deriveEffectiveAppearanceMirrors(db)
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

export function duplicateAppearancePreset(
    db: Database,
    index: number,
    copySuffix = ' (Copy)',
    expectedNames?: PresetListExpectation,
): number {
    assertExpectedPresets(db, expectedNames)
    flushActiveAppearancePreset(db)
    const presets = getPresets(db)
    const source = presets[index]
    if (!source) return -1
    const duplicated = createAppearancePreset(`${source.name}${copySuffix}`, { ...source, id: v4() })
    const insertAt = index + 1
    presets.splice(insertAt, 0, duplicated)
    if (db.appearancePresetId >= insertAt) {
        db.appearancePresetId += 1
    }
    return insertAt
}

export function renameAppearancePreset(
    db: Database,
    index: number,
    name: string,
    expectedNames?: PresetListExpectation,
): boolean {
    assertExpectedPresets(db, expectedNames)
    const trimmed = name.trim()
    if (!trimmed) return false
    const presets = getPresets(db)
    const target = presets[index]
    if (!target || target.name === trimmed) return false
    target.name = trimmed
    return true
}

export function moveAppearancePreset(
    db: Database,
    from: number,
    to: number,
    expectedNames?: PresetListExpectation,
): boolean {
    assertExpectedPresets(db, expectedNames)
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

export async function removeAppearancePreset(
    db: Database,
    index: number,
    expectedNames?: PresetListExpectation,
): Promise<boolean> {
    assertExpectedPresets(db, expectedNames)
    flushActiveAppearancePreset(db)
    const presets = getPresets(db)
    if (presets.length <= 1) {
        throw new LastPresetRemovalError()
    }
    if (!Number.isInteger(index) || index < 0 || index >= presets.length) {
        throw new Error(`Appearance preset index ${index} is out of bounds`)
    }
    const removingActive = index === db.appearancePresetId
    presets.splice(index, 1)
    if (removingActive) {
        const nextIndex = Math.min(index, presets.length - 1)
        db.appearancePresetId = nextIndex
        deriveEffectiveAppearanceMirrors(db)
        await applyAppearanceRuntimeEffects()
    } else if (index < db.appearancePresetId) {
        db.appearancePresetId -= 1
    }
    return true
}

async function defaultPersistAppearancePreset(reason: string): Promise<void> {
    const { flushPendingDataLocally } = await import('../storage/persistentDataRuntime.svelte')
    await flushPendingDataLocally(reason)
}

/**
 * Runs an appearance preset mutation and waits for local persistence to commit before resolving.
 * If persistence fails, restores the in-memory preset list, active selection, mirror fields,
 * and runtime display effects so the UI never diverges from stored state or claims a false save.
 */
export async function commitAppearancePresetMutation<T>(
    db: Database,
    reason: string,
    mutate: () => T | Promise<T>,
    persist: (reason: string) => Promise<void> = defaultPersistAppearancePreset,
): Promise<T> {
    const hadPresets = Array.isArray(db.appearancePresets)
    const prevPresets = hadPresets ? safeStructuredClone(db.appearancePresets) : undefined
    const prevIndex = db.appearancePresetId
    const prevLive = asRecord(db)
    const prevMirrors: Snapshot = {}
    for (const field of APPEARANCE_PRESET_FIELDS) {
        if (Object.hasOwn(prevLive, field)) {
            prevMirrors[field] = clone(prevLive[field])
        }
    }
    const prevIdentity = appearanceIdentityStates.get(db)
    const prevIdentityClone = prevIdentity ? canonicalClone(prevIdentity) : undefined

    const result = await mutate()
    if (result === false || result === -1 || result === null) {
        return result
    }

    try {
        await persist(reason)
        return result
    } catch (error) {
        db.appearancePresets = prevPresets ?? []
        db.appearancePresetId = prevIndex
        const live = asRecord(db)
        let mirrorsChanged = false
        for (const field of APPEARANCE_PRESET_FIELDS) {
            const hadBefore = Object.hasOwn(prevMirrors, field)
            if (hadBefore) {
                if (!equal(live[field], prevMirrors[field])) {
                    live[field] = clone(prevMirrors[field])
                    mirrorsChanged = true
                }
            } else if (Object.hasOwn(live, field)) {
                delete live[field]
                mirrorsChanged = true
            }
        }
        if (prevIdentityClone) {
            appearanceIdentityStates.set(db, prevIdentityClone)
        } else {
            appearanceIdentityStates.delete(db)
        }
        if (mirrorsChanged) {
            await applyAppearanceRuntimeEffects().catch(() => undefined)
        }
        throw error
    }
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

function base64ToBytes(encoded: string, maxBackgroundBytes = MAX_APPEARANCE_BACKGROUND_BYTES): Uint8Array {
    const normalized = encoded.replace(/\s+/g, '')
    if (!normalized || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
        throw new AppearancePresetImportError('invalid-file', 'Invalid base64 background image data.')
    }
    const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0
    const decodedBytes = (normalized.length / 4) * 3 - padding
    if (decodedBytes <= 0) {
        throw new AppearancePresetImportError('invalid-file', 'Invalid base64 background image data.')
    }
    if (decodedBytes > maxBackgroundBytes) {
        throw new AppearancePresetImportError('background-too-large', 'Background image exceeds maximum allowed size.')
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
    options: AppearanceBackgroundSizeOptions = {},
): Promise<string> {
    const maxBackgroundBytes = options.maxBackgroundBytes ?? MAX_APPEARANCE_BACKGROUND_BYTES
    const { id: _id, ...normalized } = createAppearancePreset(preset.name, preset)
    const backgroundPath = normalized.customBackground
    normalized.customBackground = ''

    const payload: AppearancePresetExportFile = {
        version: APPEARANCE_PRESET_FILE_VERSION,
        type: APPEARANCE_PRESET_FILE_TYPE,
        preset: normalized,
    }

    if (backgroundPath) {
        if (!readBackgroundBytes) {
            throw new Error('Background image reader is required to export a preset with a custom background.')
        }
        const bytes = await readBackgroundBytes(backgroundPath)
        if (!bytes || bytes.byteLength === 0) {
            throw new Error('Background image asset could not be read.')
        }
        if (bytes.byteLength > maxBackgroundBytes) {
            throw new Error('Background image exceeds maximum allowed size.')
        }
        payload.backgroundImage = {
            mime: detectImageMime(bytes),
            dataBase64: bytesToBase64(bytes),
        }
    }

    return JSON.stringify(payload, null, 2)
}

export async function parseAppearancePresetImport(
    rawText: string,
    saveBackgroundBytes?: (bytes: Uint8Array) => Promise<string>,
    options: AppearanceBackgroundSizeOptions = {},
): Promise<AppearancePreset> {
    const maxBackgroundBytes = options.maxBackgroundBytes ?? MAX_APPEARANCE_BACKGROUND_BYTES
    let parsed: unknown
    try {
        parsed = JSON.parse(rawText)
    } catch (error) {
        throw new AppearancePresetImportError('invalid-file', 'Invalid appearance preset file.', { cause: error })
    }

    if (
        !isRecord(parsed) ||
        parsed.type !== APPEARANCE_PRESET_FILE_TYPE ||
        parsed.version !== APPEARANCE_PRESET_FILE_VERSION ||
        !isRecord(parsed.preset)
    ) {
        throw new AppearancePresetImportError('invalid-file', 'Invalid appearance preset file.')
    }

    const rawPreset = parsed.preset as Partial<AppearancePresetStateLike> & { name?: unknown }
    const imported = createAppearancePreset(
        normalizedPresetName(rawPreset.name, 'Imported Preset'),
        { ...rawPreset, id: v4() },
    )
    // Never accept an unverified internal asset path from an external file.
    imported.customBackground = ''

    if (parsed.backgroundImage !== undefined) {
        if (!isRecord(parsed.backgroundImage) || typeof parsed.backgroundImage.dataBase64 !== 'string') {
            throw new AppearancePresetImportError('invalid-file', 'Invalid background image in appearance preset file.')
        }
        const bytes = base64ToBytes(parsed.backgroundImage.dataBase64, maxBackgroundBytes)
        if (!saveBackgroundBytes) {
            throw new AppearancePresetImportError(
                'background-save-failed',
                'Background image writer is required to import a preset with a background image.',
            )
        }
        let savedPath: string
        try {
            savedPath = await saveBackgroundBytes(bytes)
        } catch (error) {
            throw new AppearancePresetImportError('background-save-failed', 'Failed to save background image.', {
                cause: error,
            })
        }
        if (typeof savedPath !== 'string' || savedPath.trim().length === 0) {
            throw new AppearancePresetImportError('background-save-failed', 'Failed to save background image.')
        }
        imported.customBackground = savedPath
    }

    return imported
}

export async function downloadAppearancePreset(
    db: Database,
    index: number,
    expectedNames?: PresetListExpectation,
): Promise<string | null> {
    assertExpectedPresets(db, expectedNames)
    flushActiveAppearancePreset(db)
    const preset =
        Array.isArray(db.appearancePresets) && db.appearancePresets.length > 0
            ? db.appearancePresets[index]
            : index === 0
              ? captureAppearancePresetFromDatabase(db, 'Default')
              : undefined
    if (!preset) return null
    const [{ downloadFile, readImage }] = await Promise.all([import('../globalApi.svelte')])
    const json = await serializeAppearancePresetForExport(preset, (assetPath) => readImage(assetPath))
    const saved = await downloadFile(getAppearancePresetDownloadName(preset.name), json)
    return saved ? preset.name : null
}

export async function importAppearancePresetFile(
    dbOrGetter: Database | (() => Database),
    persist?: (reason: string) => Promise<void>,
): Promise<AppearancePreset | null> {
    const [{ BufferToText, selectSingleFile }, { saveImage }] = await Promise.all([
        import('../util'),
        import('../storage/database.svelte'),
    ])
    const selected = await selectSingleFile(['json'])
    if (!selected) return null
    const imported = await parseAppearancePresetImport(BufferToText(selected.data), (bytes) => saveImage(bytes))
    // Re-read the live database after awaiting file selection and image persistence so a
    // concurrent replaceDatabase() cannot leave the import mutating a stale reference.
    const db = typeof dbOrGetter === 'function' ? dbOrGetter() : dbOrGetter
    return commitAppearancePresetMutation(
        db,
        'appearance-preset-import',
        () => {
            flushActiveAppearancePreset(db)
            const presets = getPresets(db)
            presets.push(imported)
            return imported
        },
        persist,
    )
}
