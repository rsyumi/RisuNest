import { createFloatingPluginWindow } from '../../src/ts/plugins/floatingPluginWindow'
import { createRisunestElementInspector } from '../../src/ts/plugins/risunestElementInspector'
import { DBState } from '../../src/ts/stores.svelte'

// The inspector over the live page, called as the host calls it for a plugin whose frame is `callerFrame`.
// A SafeElement argument is stood in for by the element itself.

function pluginFrame() {
    const frame = document.createElement('iframe')
    frame.setAttribute('data-risu-plugin-frame', '')
    frame.style.display = 'none'
    document.body.append(frame)
    return frame
}

const callerFrame = pluginFrame()
const otherFrame = pluginFrame()
const lifetime = new AbortController()
let granted = true
const inspector = createRisunestElementInspector({
    pluginName: 'inspector',
    iframe: callerFrame,
    resolveElement: value => value instanceof HTMLElement ? value : null,
    hasMainDomPermission: async () => granted,
    hasScreenCapturePermission: async () => false,
    hasFetchLogsPermission: async () => false,
    lifetimeSignal: lifetime.signal,
})
const floating = createFloatingPluginWindow({ iframe: callerFrame, lifetimeSignal: lifetime.signal })

export const elementInspection = {
    /** Inspects inside the element the selector names, or inside the root element as `getRootDocument` gives it. */
    inspect: (target: string | null, query: object) =>
        inspector.inspectElements(target ? document.querySelector(target) : document.documentElement, query),
    setPermission(value: boolean) { granted = value },
    setDisplaySettings(settings: Record<string, unknown>) { Object.assign(DBState.db, settings) },
    showFloating: (bounds: { x: number; y: number; width: number; height: number }) => floating.show({ bounds }, () => {}),
    setDragRegion: (region: { x: number; y: number; width: number; height: number }) => floating.setDragRegion(region),
}
declare global { interface Window { elementInspection: typeof elementInspection } }
window.elementInspection = elementInspection
