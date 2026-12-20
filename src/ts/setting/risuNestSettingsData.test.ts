import { describe, expect, it } from 'vitest'
import { risuNestSettingsItems, risuNestInlaySettingsItems, risuNestStreamingSettingsItems, risuNestUiSettingsItems } from './risuNestSettingsData'
import type { Database } from '../storage/database.svelte'
import { MobileGUI } from '../gui/mobileGui'

describe('RisuNest inlay settings data', () => {
    it('bounds maximum dimension to the native u32 range', () => {
        const item = risuNestSettingsItems.find(({ id }) => id === 'risunest.inlay.maxDimension')

        expect(item?.options).toMatchObject({ min: 0, max: 4_294_967_295, step: 1 })
    })

    it.each([
        [-1, 0],
        [12.6, 13],
        [4_294_967_296, 4_294_967_295],
    ])('normalizes manually entered maximum dimension %s before writing live settings', (input, expected) => {
        const item = risuNestSettingsItems.find(({ id }) => id === 'risunest.inlay.maxDimension')
        const database = { risunestInlayMaxDimension: 0 } as Database

        item?.setValue?.(database, input)

        expect(database.risunestInlayMaxDimension).toBe(expected)
    })
})

it('renders every aggregate control in a settings group', () => {
    expect(risuNestSettingsItems).toEqual([...risuNestUiSettingsItems, ...risuNestStreamingSettingsItems, ...risuNestInlaySettingsItems])
    const fps = risuNestInlaySettingsItems.find(item => item.id === 'risunest.inlay.animationFps')!
    const still = risuNestInlaySettingsItems.find(item => item.id === 'risunest.inlay.animationStillFrame')!
    expect(still).toBeDefined()
    expect(still.condition).toBeUndefined()
    for (const format of ['webp', 'png', 'original']) expect(fps.condition?.({ db: { risunestInlayFormat: format } } as any)).toBe(format !== 'original')
    // The sync status components read this field; the web build has no sync to show.
    const syncUi = risuNestUiSettingsItems.find(item => item.id === 'risunest.ui.syncStatusUi')!
    expect(syncUi).toMatchObject({ type: 'check', bindKey: 'risunestSyncStatusUi' })
    expect(syncUi.condition?.({ db: {} } as any)).toBe(false)
    const columns = risuNestUiSettingsItems.find(item => item.id === 'risunest.ui.sidebarColumns')!
    expect(columns.condition?.({ db: {} } as any)).toBe(true)
    expect(columns.condition?.({ db: { menuSideBar: true } } as any)).toBe(false)
    MobileGUI.set(true)
    try {
        expect(columns.condition?.({ db: {} } as any)).toBe(false)
    } finally {
        MobileGUI.set(false)
    }
})
