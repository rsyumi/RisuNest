import { expect, it } from 'vitest'
import { risuNestSettingsItems, risuNestStreamingSettingsItems, risuNestUiSettingsItems } from './risuNestSettingsData'
import { MobileGUI } from '../gui/mobileGui'

it('renders every aggregate control in a settings group', () => {
    expect(risuNestSettingsItems).toEqual([...risuNestUiSettingsItems, ...risuNestStreamingSettingsItems])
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
