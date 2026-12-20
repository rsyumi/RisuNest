import {
    setRuntimePerformanceProfile,
    type RuntimePerformanceProfile,
} from '../runtimePerformanceProfile'
import {
    RECOVERY_EXCLUSIONS,
    type RecoveryExclusion,
} from './startupExclusions'
import { getDeviceMarkers, type DeviceMarkerStorage } from './deviceMarkers'

export type MessageSendKey = 'enter' | 'ctrl-shift-enter' | 'button'
export type PersonaListView = 'list' | 'grid'
export type SidebarColumns = 1 | 2 | 3

export interface RisuNestDeviceSettings {
    schema: 'risunest.device-settings/v1'
    performanceProfile: RuntimePerformanceProfile
    androidKeepAliveDuringGeneration: boolean
    nativeFileLogEnabled: boolean
    generationHistoryLimitEnabled: boolean
    generationHistoryLimitMultiplier: number
    messageSendKey: MessageSendKey
    sidebarColumns: SidebarColumns
    pluginOutputCurrentChatOnly: boolean
    automaticSnapshotsEnabled: boolean
    /** Sent with every snapshot request; see `KeepCount` in Rust. */
    snapshotKeepCount: number
    personaListView: PersonaListView
    androidKeepRunningInBackground: boolean
    iosKeepAliveDuringTasks: boolean
    iosKeepRunningInBackground: boolean
    iosLiveActivity: boolean
    iosPreventFocusZoom: boolean
    iosAllowPinchZoom: boolean
}

/** The most snapshots this device keeps, matching the native rotation limit. */
export const MAX_SNAPSHOT_KEEP_COUNT = 8

const storageKey = 'risuNestDeviceSettings'
const exclusionsKey = 'risuNestStartupExclusions'

const defaults: RisuNestDeviceSettings = {
    schema: 'risunest.device-settings/v1',
    performanceProfile: 'normal',
    androidKeepAliveDuringGeneration: true,
    nativeFileLogEnabled: true,
    generationHistoryLimitEnabled: false,
    generationHistoryLimitMultiplier: 2,
    messageSendKey: 'enter',
    sidebarColumns: 1,
    pluginOutputCurrentChatOnly: false,
    automaticSnapshotsEnabled: true,
    snapshotKeepCount: MAX_SNAPSHOT_KEEP_COUNT,
    personaListView: 'list',
    androidKeepRunningInBackground: false,
    iosKeepAliveDuringTasks: true,
    iosKeepRunningInBackground: false,
    iosLiveActivity: true,
    iosPreventFocusZoom: false,
    iosAllowPinchZoom: true,
}

const addedFields = [
    'pluginOutputCurrentChatOnly', 'automaticSnapshotsEnabled', 'snapshotKeepCount', 'personaListView',
    'androidKeepRunningInBackground', 'iosKeepAliveDuringTasks', 'iosKeepRunningInBackground', 'iosLiveActivity',
    'iosPreventFocusZoom', 'iosAllowPinchZoom',
    'sidebarColumns',
] as const

function snapshot(settings: RisuNestDeviceSettings): RisuNestDeviceSettings {
    return { ...settings }
}

function isExclusionList(value: unknown): value is RecoveryExclusion[] {
    return (
        Array.isArray(value) &&
        value.every((item) =>
            RECOVERY_EXCLUSIONS.includes(item as RecoveryExclusion),
        )
    )
}

function validColumns(value: unknown): value is SidebarColumns {
    return value === 1 || value === 2 || value === 3
}

function isValidSettings(value: unknown): value is RisuNestDeviceSettings {
    if (!value || typeof value !== 'object') return false
    const settings = value as Record<string, unknown>
    return (
        Object.keys(settings).length === Object.keys(defaults).length &&
        settings.schema === defaults.schema &&
        (settings.performanceProfile === 'normal' ||
            settings.performanceProfile === 'low-spec') &&
        typeof settings.androidKeepAliveDuringGeneration === 'boolean' &&
        typeof settings.nativeFileLogEnabled === 'boolean' &&
        typeof settings.generationHistoryLimitEnabled === 'boolean' &&
        typeof settings.generationHistoryLimitMultiplier === 'number' &&
        Number.isFinite(settings.generationHistoryLimitMultiplier) &&
        settings.generationHistoryLimitMultiplier >= 1 &&
        (settings.messageSendKey === 'enter' ||
            settings.messageSendKey === 'ctrl-shift-enter' ||
            settings.messageSendKey === 'button') &&
        validColumns(settings.sidebarColumns) &&
        typeof settings.pluginOutputCurrentChatOnly === 'boolean' &&
        typeof settings.automaticSnapshotsEnabled === 'boolean' &&
        Number.isInteger(settings.snapshotKeepCount) &&
        (settings.snapshotKeepCount as number) >= 1 &&
        (settings.snapshotKeepCount as number) <= MAX_SNAPSHOT_KEEP_COUNT &&
        (settings.personaListView === 'list' || settings.personaListView === 'grid') &&
        typeof settings.androidKeepRunningInBackground === 'boolean' &&
        typeof settings.iosKeepAliveDuringTasks === 'boolean' &&
        typeof settings.iosKeepRunningInBackground === 'boolean' &&
        typeof settings.iosLiveActivity === 'boolean' &&
        typeof settings.iosPreventFocusZoom === 'boolean' &&
        typeof settings.iosAllowPinchZoom === 'boolean'
    )
}

// Settings stored before a field existed keep their values and take the
// field's default.
function withAddedDefaults(value: unknown): unknown {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    const missing = addedFields.filter((field) => !(field in value))
    if ('sidebarColumns' in value && !validColumns(value.sidebarColumns)) missing.push('sidebarColumns')
    if (missing.length === 0) return value
    return { ...value, ...Object.fromEntries(missing.map((field) => [field, defaults[field]])) }
}

function readSettings(markers: DeviceMarkerStorage): RisuNestDeviceSettings {
    let stored: string | null
    try {
        stored = markers.getItem(storageKey)
    } catch {
        return snapshot(defaults)
    }

    if (!stored) return snapshot(defaults)

    let parsed: unknown
    try {
        parsed = JSON.parse(stored)
    } catch {
        return snapshot(defaults)
    }

    const normalized = withAddedDefaults(parsed)
    return isValidSettings(normalized)
        ? snapshot(normalized)
        : snapshot(defaults)
}

let settings: RisuNestDeviceSettings | undefined
let storage: DeviceMarkerStorage | undefined
const listeners = new Set<(settings: RisuNestDeviceSettings) => void>()

function initializeSettings(): RisuNestDeviceSettings {
    if (settings) return settings
    return loadDeviceSettings(getDeviceMarkers())
}

/** Reads the stored settings once and keeps them in memory from then on. */
export function loadDeviceSettings(markers: DeviceMarkerStorage): RisuNestDeviceSettings {
    if (settings && storage === markers) return settings
    storage = markers
    settings = readSettings(markers)
    setRuntimePerformanceProfile(settings.performanceProfile)
    return settings
}

export function reloadDeviceSettings(): RisuNestDeviceSettings {
    storage = getDeviceMarkers()
    settings = readSettings(storage)
    setRuntimePerformanceProfile(settings.performanceProfile)
    for (const listener of listeners) listener(snapshot(settings))
    return snapshot(settings)
}

export function getDeviceSettings(): RisuNestDeviceSettings {
    return snapshot(initializeSettings())
}

export function updateDeviceSettings(
    partial: Partial<Omit<RisuNestDeviceSettings, 'schema'>>,
): RisuNestDeviceSettings {
    const { schema: _schema, ...updates } = partial as Partial<RisuNestDeviceSettings>
    const currentSettings = initializeSettings()
    const next = { ...currentSettings, ...updates }
    if (!isValidSettings(next)) throw new Error('Invalid device settings')
    const previousPerformanceProfile = currentSettings.performanceProfile
    settings = next
    if (settings.performanceProfile !== previousPerformanceProfile) {
        setRuntimePerformanceProfile(settings.performanceProfile)
    }
    try {
        storage?.setItem(storageKey, JSON.stringify(settings))
        // The change is durable only once its transaction commits, so a commit
        // that fails is reported rather than left in memory unnoticed.
        void flushDeviceSettings().catch(reportStoreFailure)
    } catch (error) {
        reportStoreFailure(error)
    }
    for (const listener of listeners) {
        listener(snapshot(settings))
    }
    return snapshot(settings)
}

/** Only publish a restart setting after the next WebView can read it from disk. */
export async function commitIOSZoomSetting(key: 'iosPreventFocusZoom' | 'iosAllowPinchZoom', checked: boolean): Promise<void> {
    let current = initializeSettings()
    const markers = storage
    if (!markers?.commitItem) throw new Error('Zoom settings require durable device markers')
    while (current[key] !== checked) {
        const next = { ...current, [key]: checked }
        await markers.commitItem(storageKey, JSON.stringify(next))
        if (storage !== markers) return
        if (settings === current) {
            settings = next
            for (const listener of listeners) listener(snapshot(next))
            return
        }
        // Another setting queued a newer copy of the whole record during this write.
        current = initializeSettings()
    }
}

function reportStoreFailure(error: unknown): void {
    // The settings stay available in memory for this run.
    console.error('A device setting could not be stored', error)
}

/** Resolves once every stored change has committed. */
export async function flushDeviceSettings(): Promise<void> {
    await storage?.flush()
}

export function subscribeDeviceSettings(
    listener: (settings: RisuNestDeviceSettings) => void,
): () => void {
    initializeSettings()
    listeners.add(listener)
    return () => listeners.delete(listener)
}

/** Recovery exclusions remain on this installation when portable settings are restored. */
export function getStartupExclusions(): RecoveryExclusion[] {
    initializeSettings()
    try {
        const value: unknown = JSON.parse(storage?.getItem(exclusionsKey) ?? '[]')
        return isExclusionList(value) ? [...value] : []
    } catch { return [] }
}

export function updateStartupExclusions(exclusions: readonly RecoveryExclusion[]): void {
    initializeSettings()
    if (!isExclusionList(exclusions)) throw new Error('Invalid startup exclusions')
    storage?.setItem(exclusionsKey, JSON.stringify([...new Set(exclusions)]))
    void flushDeviceSettings().catch(reportStoreFailure)
}
