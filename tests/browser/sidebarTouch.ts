import { mountSidebarTouchFixture } from '../../benchmarks/sidebar-touch/fixture'
if (new URLSearchParams(location.search).has('product')) {
    const { mount } = await import('svelte')
    const { default: Sidebar } = await import('../../src/lib/SideBars/Sidebar.svelte')
    const { DBState, additionalHamburgerMenu, DynamicGUI, sideBarStore, selectedCharID, QuickSettings } = await import('./sidebarProductAdapters.svelte')
    const { updateDeviceSettings } = await import('../../src/ts/storage/deviceSettings')
    // The chat list, which expands itself, is not part of this page.
    const { chatListExpansion } = await import('../../src/lib/SideBars/chatListExpansion.svelte')
    DynamicGUI.set(new URLSearchParams(location.search).has('drawer'))
    Object.assign(window, { updateDeviceSettings, sideBarStore, selectedCharID, QuickSettings, chatListExpansion })
    const { polyfill } = await import('mobile-drag-drop')
    polyfill({ forceApply: true })
    const { readRepresentativeImagePriority } = await import('../../src/ts/ui/representativeImagePriority')
    Object.assign(window, { sidebarModel: DBState, sidebarMenus: additionalHamburgerMenu, sidebarImagePriority: readRepresentativeImagePriority })
    document.body.style.cssText = 'display:flex;height:640px;margin:0'
    mount(Sidebar, { target: document.body })
} else {
    mountSidebarTouchFixture(document.body)
}
