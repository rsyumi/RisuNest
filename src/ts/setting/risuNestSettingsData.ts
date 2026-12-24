import type { SettingItem } from './types'
import { getDeviceSettings, subscribeDeviceSettings, updateDeviceSettings, type MessageSendKey, type SidebarColumns } from '../storage/deviceSettings'
import { get } from 'svelte/store'
import { MobileGUI } from '../gui/mobileGui'
import { isTauri } from '../platform'

export const risuNestUiSettingsItems: SettingItem[] = [
    {
        id: 'risunest.ui.header',
        type: 'header',
        labelKey: 'risuNest.ui.title',
        options: { level: 'h2' },
    },
    {
        id: 'risunest.ui.messageSendKey',
        type: 'segmented',
        labelKey: 'risuNest.ui.messageSendKey',
        helpKey: 'risuNest.ui.messageSendKeyHelp',
        getValue: () => getDeviceSettings().messageSendKey,
        setValue: (_db, value: MessageSendKey) => { updateDeviceSettings({ messageSendKey: value }) },
        subscribeValue: subscribeDeviceSettings,
        options: {
            segmentOptions: [
                { value: 'enter', label: 'Enter' },
                { value: 'ctrl-shift-enter', label: 'Ctrl/Shift+Enter' },
                { value: 'button', labelKey: 'risuNest.ui.messageSendKeyButton' },
            ],
        },
        keywords: ['send', 'enter', 'keyboard', 'submit'],
    },
    {
        id: 'risunest.ui.sidebarColumns',
        type: 'segmented',
        labelKey: 'risuNest.ui.sidebarColumns',
        helpKey: 'risuNest.ui.sidebarColumnsHelp',
        condition: ({ db }) => !db.menuSideBar && !get(MobileGUI),
        getValue: () => getDeviceSettings().sidebarColumns,
        setValue: (_db, sidebarColumns: SidebarColumns) => { updateDeviceSettings({ sidebarColumns }) },
        subscribeValue: subscribeDeviceSettings,
        options: {
            segmentOptions: [
                { value: 1, labelKey: 'risuNest.ui.oneColumn' },
                { value: 2, labelKey: 'risuNest.ui.twoColumns' },
                { value: 3, labelKey: 'risuNest.ui.threeColumns' },
            ],
        },
        keywords: ['sidebar', 'columns', 'characters', 'folders', '사이드바', '폴더'],
    },
    {
        id: 'risunest.ui.chatEditPopup',
        type: 'check',
        labelKey: 'risuNest.ui.chatEditPopup',
        helpKey: 'risuNest.ui.chatEditPopupHelp',
        bindKey: 'risunestChatEditPopup',
    },
    {
        id: 'risunest.ui.scrollNavigation',
        type: 'check',
        labelKey: 'risuNest.ui.scrollNavigation',
        helpKey: 'risuNest.ui.scrollNavigationHelp',
        bindKey: 'risunestScrollNavigation',
    },
    {
        id: 'risunest.ui.syncStatusUi',
        type: 'check',
        labelKey: 'risuNest.ui.syncStatusUi',
        helpKey: 'risuNest.ui.syncStatusUiHelp',
        bindKey: 'risunestSyncStatusUi',
        condition: () => isTauri,
    },
]

export const risuNestStreamingSettingsItems: SettingItem[] = [
    {
        id: 'risunest.streaming.header',
        type: 'header',
        labelKey: 'risuNest.streaming.title',
        options: { level: 'h2' },
    },
    {
        id: 'risunest.streaming.thoughtMode',
        type: 'segmented',
        labelKey: 'risuNest.streaming.thoughtMode',
        helpKey: 'risuNest.streaming.thoughtModeHelp',
        bindKey: 'streamingThoughtMode',
        options: {
            segmentOptions: [
                { value: 'recent', labelKey: 'risuNest.streaming.recent' },
                {
                    value: 'collapsed',
                    labelKey: 'risuNest.streaming.collapsed',
                },
                { value: 'off', labelKey: 'risuNest.streaming.off' },
            ],
        },
    },
    {
        id: 'risunest.streaming.deferEffects',
        type: 'check',
        labelKey: 'risuNest.streaming.deferEffects',
        helpKey: 'risuNest.streaming.deferEffectsHelp',
        bindKey: 'streamingDeferDisplayProcessing',
    },
]

export const risuNestSettingsItems: SettingItem[] = [...risuNestUiSettingsItems, ...risuNestStreamingSettingsItems]
