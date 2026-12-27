import { vi } from 'vitest'
import type { Database } from '../storage/database.svelte'
import type * as GlobalApi from '../globalApi.svelte'
import type * as Util from '../util'
import type * as ColorSchemeModule from './colorscheme'
import type * as DatabaseModule from '../storage/database.svelte'
import type * as ReceivedDisplayModule from './receivedDisplaySettings'

export interface AppearancePresetBoundaryMocks {
    readonly updateColorScheme: ReturnType<typeof vi.fn<typeof ColorSchemeModule.updateColorScheme>>
    readonly updateTextThemeAndCSS: ReturnType<typeof vi.fn<typeof ColorSchemeModule.updateTextThemeAndCSS>>
    readonly downloadFile: ReturnType<typeof vi.fn<typeof GlobalApi.downloadFile>>
    readonly readImage: ReturnType<typeof vi.fn<typeof GlobalApi.readImage>>
    readonly selectSingleFile: ReturnType<typeof vi.fn<typeof Util.selectSingleFile>>
    readonly saveImage: ReturnType<typeof vi.fn<typeof DatabaseModule.saveImage>>
    excluded: boolean
    currentDb: Database | null
}

export function createAppearancePresetBoundaryMocks(): AppearancePresetBoundaryMocks {
    return {
        updateColorScheme: vi.fn(),
        updateTextThemeAndCSS: vi.fn(),
        downloadFile: vi.fn(async () => true),
        readImage: vi.fn(async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])),
        selectSingleFile: vi.fn(async () => null),
        saveImage: vi.fn(async () => 'assets/imported-bg.png'),
        excluded: false,
        currentDb: null,
    }
}

export const appearancePresetBoundaryMocks = createAppearancePresetBoundaryMocks()

export function resetAppearancePresetBoundaryMocks(mocks: AppearancePresetBoundaryMocks): void {
    mocks.updateColorScheme.mockReset()
    mocks.updateTextThemeAndCSS.mockReset()
    mocks.downloadFile.mockReset().mockResolvedValue(true)
    mocks.readImage.mockReset().mockResolvedValue(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]))
    mocks.selectSingleFile.mockReset().mockResolvedValue(null)
    mocks.saveImage.mockReset().mockResolvedValue('assets/imported-bg.png')
    mocks.excluded = false
    mocks.currentDb = null
    document.documentElement.removeAttribute('style')
}

export function appearanceGlobalApiStub(mocks: AppearancePresetBoundaryMocks) {
    return {
        downloadFile: mocks.downloadFile,
        readImage: mocks.readImage,
    } satisfies Partial<typeof GlobalApi>
}

export function appearanceUtilStub(mocks: AppearancePresetBoundaryMocks) {
    return {
        BufferToText: (bytes: Uint8Array) => new TextDecoder().decode(bytes),
        selectSingleFile: mocks.selectSingleFile,
    } satisfies Partial<typeof Util>
}

export function appearanceDatabaseStub(
    mocks: AppearancePresetBoundaryMocks,
    getDatabase: () => Database = () => mocks.currentDb as Database,
) {
    return {
        getDatabase,
        saveImage: mocks.saveImage,
    } satisfies Partial<typeof DatabaseModule>
}

export function appearanceReceivedDisplayStub(mocks: AppearancePresetBoundaryMocks) {
    return {
        isThemeExcluded: () => mocks.excluded,
    } satisfies Partial<typeof ReceivedDisplayModule>
}
